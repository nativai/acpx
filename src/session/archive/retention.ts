import fs from "node:fs/promises";
import path from "node:path";
import { SPAWN_STATE_SUFFIX } from "../../pod/spawn-state.js";
import { SEAT_STORE_FILE, seatFromStore, type SeatStore } from "../persistence/seat-store.js";
import {
  isNonSessionRecordFile,
  isSessionRecordFileName,
} from "../persistence/session-dir-files.js";
import { deliveryBlockIn } from "./delivery-file.js";
import {
  claimFileSets,
  claimOrphanFileSets,
  encodeSessionSafeId,
  findRecordFile,
  hasActiveSidecar,
  isDeliveryFamilyFile,
  isHostileFileName,
  isRecordWriteArtifact,
  recordFileNameFor,
} from "./identity.js";
import { evaluateLiveness, type LivenessGateOptions } from "./liveness.js";
import {
  effectiveEndedAt,
  holdsStarredSeat,
  projectArchiveRecord,
  type ArchiveRecordView,
  type ManifestEndOfLifeAnchor,
} from "./record-view.js";

/**
 * The retention predicate and the plan it produces — BRIEF §6.
 */

export type ArchiveTier = "closed" | "subagent" | "stale" | "orphan" | "companion" | "manual";

export type ArchiveBlocker =
  | "template"
  | "favorite"
  | "active-delivery-sidecar"
  | "record-unparseable"
  | "touched-recently"
  | "hostile-filename"
  | "live"
  | "recently-restored"
  | "anchor-of-blocked-companion";

/**
 * What retention needs from `MANIFEST.tsv`, pre-folded.
 *
 * ⚠️ ON A NEVER-ARCHIVED BOX THIS IS EMPTY AND NO FOLD RUNS — the manifest does
 * not exist, so the common path keeps no manifest read in front of it: candidates
 * come from the hot dir, and the end-of-life anchor comes from the record.
 */
export type ManifestRetentionView = {
  /** FIRST `archive` row per id — the immutable end-of-life anchor (A1). */
  endOfLifeById: ReadonlyMap<string, ManifestEndOfLifeAnchor>;
  /** LAST `restore` row per id — drives the restore grace period. */
  lastRestoredAtById: ReadonlyMap<string, string>;
};

export const EMPTY_MANIFEST_VIEW: ManifestRetentionView = {
  endOfLifeById: new Map(),
  lastRestoredAtById: new Map(),
};

/** A never-populated seat store — the default for a caller (or a test) that does
 * not care about seat-aware protection. `fileState: "absent"` mirrors what
 * `readSeatStore` itself returns for a box with no `seats.json` yet, so this is a
 * real, valid `SeatStore` value and not a special case `seatFromStore` has to
 * know about. */
export const EMPTY_SEAT_STORE: SeatStore = {
  seats: new Map(),
  malformedSeatIds: [],
  unparsedRows: new Map(),
  fileState: "absent",
  // Never read: `fileState: "absent"` builds no refusal, so no path is ever named from it.
  storePath: SEAT_STORE_FILE,
};

export type ArchiveCandidate = {
  /** `$.acpx_record_id` when a record exists; the filename token otherwise. */
  id: string;
  /** `encodeURIComponent(id)` — what the files are actually named after. */
  safeId: string;
  files: string[];
  bytes: number;
  /** Per-file mtimes, so the age anchor can CHOOSE which files count. */
  fileMtimes: ReadonlyMap<string, number>;
  /** `max(mtime)` over the WHOLE file set — the QUIET-WINDOW signal (see below). */
  newestMtimeMs: number;
  /**
   * What `deliveryBlockIn` said about the delivery files in `files`: why they block, or `null` for "read, nothing does".
   * Absent = nobody read them, and then their presence blocks (`undeliveredWork`).
   */
  deliveryBlock?: string | null;
  record?: ArchiveRecordView;
  recordStatus: "ok" | "absent" | "unreadable";
  recordDetail?: string;
};

export type PlannedArchive = {
  candidate: ArchiveCandidate;
  tier: ArchiveTier;
  reason: string;
};

export type BlockedArchive = {
  candidate: ArchiveCandidate;
  blocker: ArchiveBlocker;
  detail?: string;
};

export type DroppedAnchor = {
  anchorId: string;
  companionId: string;
  companionBlocker: ArchiveBlocker;
};

/** A `<id>.spawn-state` with no record and no other file in the hot dir (O1), as the scan saw it. */
export type LoneSpawnState = { file: string; safeId: string; mtimeMs: number };

/**
 * Which lone spawn-state files the plan may remove: ones that have been QUIET as long as a record must
 * be before it moves (`quietMs`) — a reservation's fresh file exists before its record does, and
 * atrium republishes it at every transition — and, when ids were NAMED (`--ids`, the pod pass-through
 * form), only the named ones. A file that fails either is kept, not reported.
 */
export function removableLoneSpawnStates(
  lone: readonly LoneSpawnState[],
  boundaries: Pick<RetentionBoundaries, "quietMs" | "nowMs">,
  explicitIds?: readonly string[],
): string[] {
  const named = explicitIds ? new Set(explicitIds) : undefined;
  return lone
    .filter(
      (entry) =>
        boundaries.nowMs - entry.mtimeMs >= boundaries.quietMs &&
        (named === undefined || named.has(entry.safeId) || named.has(safeDecode(entry.safeId))),
    )
    .map((entry) => entry.file);
}

function safeDecode(safeId: string): string {
  try {
    return decodeURIComponent(safeId);
  } catch {
    return safeId;
  }
}

/** A session with a live record of which the manifest says that some files are in the archive. */
export type HalfArchived = { id: string; safeId: string; files: string[] };

export type ArchivePlan = {
  /** Left by a killed run; the apply step makes those whole again that hold undelivered work. Set by `planArchiveRun`. */
  halfArchived?: HalfArchived[];
  /** Ordered: COMPANIONS BEFORE THEIR ANCHORS. See `orderForApply`. */
  selected: PlannedArchive[];
  blocked: BlockedArchive[];
  droppedAnchors: DroppedAnchor[];
  /** Files that are not session files at all (reserved names, non-session JSON). */
  ignoredFiles: string[];
  /** Lone `<id>.spawn-state` files (no record, nothing else): removed on apply, with one line (O1). */
  loneSpawnStates: string[];
  /** Orphans are reported in AGGREGATE, never listed individually (BRIEF §6.7). */
  orphanAggregate: { ids: number; files: number; bytes: number };
  boundaries: RetentionBoundaries;
  /** True when the wakeups store exists but could not be read — every id is LIVE. */
  livenessDegraded: boolean;
  /** The reader's own words for why liveness is degraded ("not found at <path>", the open error); absent otherwise. */
  livenessDetail?: string;
  /**
   * Ids blocked by `touched-recently` this run.
   *
   * ⚠️ REPORTED, NOT TRACKED — AND THAT SPLIT IS DELIBERATE. Conception wants a
   * tripwire on an id blocked here on THREE CONSECUTIVE DAILY RUNS, as the
   * detector if a future periodic record-rewrite reintroduces the bug class that
   * killed the 45-day mtime leg. "Consecutive daily runs" is knowledge the CLI does
   * not have and must not invent: a run is stateless, and the only place to persist
   * a counter would be the archive dir, whose contents are a FROZEN contract both
   * lanes fork off (formats §1 R1.4 enumerates every legal name). So the CLI emits
   * the list and acpx-ui — which owns the schedule, and therefore owns the meaning
   * of "consecutive" — correlates it.
   */
  touchedRecentlyIds: string[];
};

export type RetentionBoundaries = {
  closedBeforeMs: number;
  subagentsBeforeMs: number;
  staleBeforeMs: number;
  orphansBeforeMs: number;
  quietMs: number;
  /** A1: how long a just-restored id is protected from being re-archived. */
  restoreGraceMs: number;
  nowMs: number;
};

export const DEFAULT_CLOSED_DAYS = 14;
export const DEFAULT_SUBAGENT_DAYS = 14;
/**
 * ⚠️ 45, NOT 14, AND THE TWO ARE NOT INTERCHANGEABLE. The not-closed histogram has
 * a cliff: `[30,45)` = 47 sessions, then `[45,60)` = 385. 45 sits exactly at it —
 * below the mass of dead sessions, above anything plausibly live. Wiring this tier
 * to the 14 d closed boundary is caught by exactly two rig cohorts
 * (`NOTCLOSED-minus10d`, `NOTCLOSED-minus25d`) and by nothing else.
 */
export const DEFAULT_STALE_DAYS = 45;
export const DEFAULT_ORPHAN_DAYS = 14;
export const DEFAULT_QUIET_MINUTES = 60;
export const DEFAULT_RESTORE_GRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

export function resolveBoundaries(
  nowMs: number,
  overrides: {
    closedBefore?: number | string;
    subagentsBefore?: number | string;
    staleBefore?: number | string;
    orphansBefore?: number | string;
    quietMinutes?: number;
    restoreGraceDays?: number;
  } = {},
): RetentionBoundaries {
  return {
    nowMs,
    closedBeforeMs: resolveBoundary(nowMs, overrides.closedBefore, DEFAULT_CLOSED_DAYS),
    subagentsBeforeMs: resolveBoundary(nowMs, overrides.subagentsBefore, DEFAULT_SUBAGENT_DAYS),
    staleBeforeMs: resolveBoundary(nowMs, overrides.staleBefore, DEFAULT_STALE_DAYS),
    orphansBeforeMs: resolveBoundary(nowMs, overrides.orphansBefore, DEFAULT_ORPHAN_DAYS),
    quietMs: (overrides.quietMinutes ?? DEFAULT_QUIET_MINUTES) * 60 * 1000,
    restoreGraceMs: (overrides.restoreGraceDays ?? DEFAULT_RESTORE_GRACE_DAYS) * DAY_MS,
  };
}

function resolveBoundary(
  nowMs: number,
  value: number | string | undefined,
  defaultDays: number,
): number {
  if (typeof value === "string") {
    const parsed = Date.parse(`${value}T00:00:00.000Z`);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const days = typeof value === "number" ? value : defaultDays;
  return nowMs - days * DAY_MS;
}

export function boundaryDateToken(boundaryMs: number): string {
  return new Date(boundaryMs).toISOString().slice(0, 10);
}

// ────────────────────────────────────────────────────────────────────────────────
// Scanning
// ────────────────────────────────────────────────────────────────────────────────

type ScanTables = {
  files: string[];
  stats: Map<string, { bytes: number; mtimeMs: number }>;
  recordViews: Map<string, ArchiveRecordView>;
  unreadableRecords: Map<string, string>;
};

async function statAllFiles(
  hotDir: string,
  files: readonly string[],
): Promise<Map<string, { bytes: number; mtimeMs: number }>> {
  const stats = new Map<string, { bytes: number; mtimeMs: number }>();
  await Promise.all(
    files.map(async (file) => {
      try {
        const stat = await fs.stat(path.join(hotDir, file));
        stats.set(file, { bytes: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // Vanished between readdir and stat — a live session churning its own
        // sidecars. Absent from `stats` means it contributes no bytes and no
        // mtime; the apply-time re-stat is what actually decides.
      }
    }),
  );
  return stats;
}

/**
 * ⚠️ ENUMERATE IDS FROM RECORDS, NOT FROM FILENAMES (formats §2 C2.3 rule 1).
 * Every `<x>.json` that parses as a session record contributes its filename token
 * as a candidate; nothing else does. This is what gives the longest-prefix
 * claiming rule something authoritative to be longest against — without it the
 * `ID-PREFIX-*` case (one real id a strict prefix of another) has no correct
 * answer available at all, and the longer id's files are archived under the
 * shorter session.
 */
async function readRecordCandidates(
  hotDir: string,
  files: readonly string[],
): Promise<Pick<ScanTables, "recordViews" | "unreadableRecords">> {
  const recordViews = new Map<string, ArchiveRecordView>();
  const unreadableRecords = new Map<string, string>();
  await Promise.all(
    files
      // The ONE predicate: a `<id>.delivery.json` sidecar is not read as a record candidate (brick 99bf1c0d).
      .filter(isSessionRecordFileName)
      .map(async (file) => {
        const token = file.slice(0, -".json".length);
        if (token.length === 0) {
          return;
        }
        const outcome = await readRecordToken(hotDir, file);
        if (outcome.view) {
          recordViews.set(token, outcome.view);
        } else if (outcome.detail) {
          unreadableRecords.set(token, outcome.detail);
        }
      }),
  );
  return { recordViews, unreadableRecords };
}

async function readRecordToken(
  hotDir: string,
  file: string,
): Promise<{ view?: ArchiveRecordView; detail?: string }> {
  let payload: string;
  try {
    payload = await fs.readFile(path.join(hotDir, file), "utf8");
  } catch (error) {
    return { detail: (error as NodeJS.ErrnoException).code ?? "read-failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return { detail: "invalid-json" };
  }
  const view = projectArchiveRecord(parsed);
  // Not a session record (`<id>.delivery.json`, `brick-remote-links.json`): not a
  // candidate id, and not an unreadable record either — it is simply a file that
  // some other id's prefix will claim, or that the reserved rule will ignore.
  return view ? { view } : {};
}

/**
 * A `<token>.json` that is present but unreadable must become a candidate so it
 * can be BLOCKED as `record-unparseable`. Left out, its sidecars fall through to
 * the orphan policy and a session whose record merely failed to parse gets swept
 * as residue — the worst outcome this feature can produce. The ingest shape guard
 * is applied here and ONLY here, because this is the one branch where nothing can
 * tell us whether the file was ever a session record.
 */
function candidateIdsFrom(
  tables: Pick<ScanTables, "recordViews" | "unreadableRecords">,
): Set<string> {
  const candidates = new Set(tables.recordViews.keys());
  for (const token of tables.unreadableRecords.keys()) {
    if (candidates.has(token)) {
      continue;
    }
    const { orphans } = claimOrphanFileSets([recordFileNameFor(token)]);
    if (orphans.has(token)) {
      candidates.add(token);
    }
  }
  return candidates;
}

function makeCandidate(
  safeId: string,
  fileSet: string[],
  view: ArchiveRecordView | undefined,
  status: ArchiveCandidate["recordStatus"],
  stats: ReadonlyMap<string, { bytes: number; mtimeMs: number }>,
  detail?: string,
): ArchiveCandidate {
  let bytes = 0;
  let newestMtimeMs = 0;
  const fileMtimes = new Map<string, number>();
  for (const file of fileSet) {
    const stat = stats.get(file);
    if (!stat) {
      continue;
    }
    bytes += stat.bytes;
    fileMtimes.set(file, stat.mtimeMs);
    newestMtimeMs = Math.max(newestMtimeMs, stat.mtimeMs);
  }
  return {
    id: view?.id ?? decodeSafeIdForDisplay(safeId),
    safeId,
    files: fileSet,
    bytes,
    fileMtimes,
    newestMtimeMs,
    record: view,
    recordStatus: status,
    recordDetail: detail,
  };
}

function decodeSafeIdForDisplay(safeId: string): string {
  try {
    return decodeURIComponent(safeId);
  } catch {
    return safeId;
  }
}

/**
 * O1 (atrium S7): a spawn-state file with no record and nothing else is residue of an attempt whose
 * record never was, or is gone — it is neither archived nor swept as an orphan id (it has no history
 * to keep); the apply step removes it, when quiet, after checking the archive has no record either.
 */
function loneSpawnStateOf(
  safeId: string,
  fileSet: readonly string[],
  stats: ReadonlyMap<string, { bytes: number; mtimeMs: number }>,
): LoneSpawnState | undefined {
  const file = fileSet[0];
  return fileSet.length === 1 && file === `${safeId}${SPAWN_STATE_SUFFIX}`
    ? { file, safeId, mtimeMs: stats.get(file)?.mtimeMs ?? 0 }
    : undefined;
}

/** Scan a hot dir into candidates, orphans and non-session files. */
export async function scanSessionDir(hotDir: string): Promise<{
  candidates: ArchiveCandidate[];
  orphans: ArchiveCandidate[];
  ignoredFiles: string[];
  /** `<id>.spawn-state` files whose id has no record in the hot dir and no other file here (O1). */
  loneSpawnStates: LoneSpawnState[];
}> {
  const dirents = await fs.readdir(hotDir, { withFileTypes: true });
  // 🛑 acpx'S OWN STORES ARE EXCLUDED BEFORE CLASSIFICATION, not left to a downstream
  // guard (brick b64dfbb3 / B2). This scan applies no name filter at all, so a store
  // file enters as UNCLAIMED and reaches the ORPHAN path — and the orphan path's only
  // protection is `INGEST_ORPHAN_ID_SHAPE` rejecting a stem that does not look like a
  // minted id. That is precisely the incidental escape `RESERVED_ID_PARTS`'s own header
  // says must not be relied on ("each is one rename away from eligibility"), and the
  // archive side applies no shape guard at all by design. `seats` is named in that list
  // as well; this is the other half, and it keeps the store out of the classifier
  // rather than trusting the classifier to let it go.
  //
  // ⚠️ THE STAKES: the seat store is the one artefact here that cannot be rebuilt from
  // a projection — it holds each seat's active holder and next ordinal, nothing else
  // holds either, and re-minting a counter RE-ISSUES ordinals that must never repeat.
  const files = dirents
    .filter((entry) => entry.isFile() && !isNonSessionRecordFile(entry.name))
    .map((entry) => entry.name);

  const [stats, recordTables] = await Promise.all([
    statAllFiles(hotDir, files),
    readRecordCandidates(hotDir, files),
  ]);

  const { claimed, unclaimed } = claimFileSets(files, candidateIdsFrom(recordTables));
  const { orphans: orphanSets, ignored } = claimOrphanFileSets(unclaimed);

  // Only beside a record: an orphan's delivery files never block (see `dynamicBlockerFor`).
  const deliveryBlocks = new Map<string, string | null>();
  await Promise.all(
    [...claimed].map(async ([safeId, fileSet]) => {
      if (hasActiveSidecar(safeId, fileSet)) {
        deliveryBlocks.set(safeId, (await deliveryBlockIn(hotDir, safeId)) ?? null);
      }
    }),
  );

  const candidates: ArchiveCandidate[] = [];
  for (const [safeId, fileSet] of claimed) {
    const view = recordTables.recordViews.get(safeId);
    candidates.push(
      view
        ? {
            ...makeCandidate(safeId, fileSet, view, "ok", stats),
            deliveryBlock: deliveryBlocks.get(safeId),
          }
        : makeCandidate(
            safeId,
            fileSet,
            undefined,
            "unreadable",
            stats,
            recordTables.unreadableRecords.get(safeId) ?? "unreadable",
          ),
    );
  }

  const orphans: ArchiveCandidate[] = [];
  const loneSpawnStates: LoneSpawnState[] = [];
  for (const [safeId, fileSet] of orphanSets) {
    const lone = loneSpawnStateOf(safeId, fileSet, stats);
    if (lone) {
      loneSpawnStates.push(lone);
      continue;
    }
    // Belt and braces with the claim phase: an orphan is an id with NO record
    // file, and that judgement goes through the one record-presence helper.
    if (findRecordFile(safeId, fileSet) == null) {
      orphans.push(makeCandidate(safeId, fileSet, undefined, "absent", stats));
    } else {
      candidates.push(makeCandidate(safeId, fileSet, undefined, "unreadable", stats, "unreadable"));
    }
  }

  return { candidates, orphans, ignoredFiles: ignored, loneSpawnStates };
}

// ────────────────────────────────────────────────────────────────────────────────
// Blockers and tiers
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Blockers that need no I/O beyond the scan. NEVER archived, at any age
 * (BRIEF §6.3). Order matters only for which reason is reported.
 */
export function staticBlockerFor(
  candidate: ArchiveCandidate,
  boundaries: RetentionBoundaries,
  manifest: ManifestRetentionView = EMPTY_MANIFEST_VIEW,
  seatStore: SeatStore = EMPTY_SEAT_STORE,
): { blocker: ArchiveBlocker; detail?: string } | undefined {
  if (candidate.files.some(isHostileFileName)) {
    // ⚠️ REFUSE, DO NOT ESCAPE. `MANIFEST.tsv`'s `file` column is the one column
    // that must survive round-trip UNESCAPED, because a restore reads it back as
    // a path. ext4 permits TAB/CR/LF in filenames; escaping them would silently
    // break restore, while refusing is correct and checkable.
    return { blocker: "hostile-filename" };
  }
  if (candidate.recordStatus === "unreadable") {
    // ⚠️ FAIL CLOSED TOWARD PRESERVATION. acpx's own prune doctrine, verbatim:
    // "for a destruction guard the error path IS the guard". A transient EIO
    // reads as "possibly protected, skip this run", never as "safe to move".
    return { blocker: "record-unparseable", detail: candidate.recordDetail };
  }
  const recordBlocker = recordBlockerFor(candidate.record, seatStore);
  if (recordBlocker) {
    return { blocker: recordBlocker };
  }
  return dynamicBlockerFor(candidate, boundaries, manifest);
}

/** Why the candidate's delivery files block it, as the scan read them; `undefined` when nothing does. */
export function undeliveredWork(candidate: ArchiveCandidate): string | undefined {
  if (!hasActiveSidecar(candidate.safeId, candidate.files)) {
    return undefined;
  }
  return candidate.deliveryBlock === undefined
    ? "delivery file not read"
    : (candidate.deliveryBlock ?? undefined);
}

function dynamicBlockerFor(
  candidate: ArchiveCandidate,
  boundaries: RetentionBoundaries,
  manifest: ManifestRetentionView,
): { blocker: ArchiveBlocker; detail?: string } | undefined {
  // ⚠️ THE DELIVERY FAMILY BLOCKS T1-T3 AND **NEVER T4**, AND THE GATE IS RECORD
  // PRESENCE. An orphan has no record, so NOTHING CAN EVER DELIVER to it — a
  // `.delivery.json` there is reseeding something unresumable. Blocking on it
  // (the natural implementation, and what §6.3 originally said) makes those ids
  // PERMANENTLY UNARCHIVABLE: measured, **113 orphans carry one**. This is the
  // case where the old spec text and the obvious code agree with each other and
  // are both wrong. The liveness gate carries the same carve-out — fixing only
  // one of the two sites leaves the ids blocked by the other.
  const undelivered = undeliveredWork(candidate);
  if (candidate.record != null && undelivered !== undefined) {
    return { blocker: "active-delivery-sidecar", detail: undelivered };
  }
  const restoreBlocker = restoreGraceBlockerFor(candidate, boundaries, manifest);
  if (restoreBlocker) {
    return restoreBlocker;
  }
  // ⚠️ THE QUIET WINDOW IS A DIFFERENT QUESTION FROM AGE, and it legitimately
  // counts EVERY file including the record: "has anything at all touched this id
  // in the last hour" is exactly what a pre-move quiet period should ask. Do NOT
  // fold it into `retentionMtimeAnchorMs` — that answers "was this session USED",
  // a claim about the user rather than about the process. It is safe at this
  // timescale where the 45-day version was not: measured, 122 of 1,433 hot ids
  // have a file touched in the last hour, 103 of them record/delivery-only, so
  // contamination costs a 60-MINUTE DEFERRAL RE-EVALUATED NEXT RUN, never a
  // permanent one.
  if (boundaries.nowMs - candidate.newestMtimeMs < boundaries.quietMs) {
    return { blocker: "touched-recently" };
  }
  return undefined;
}

/**
 * ⚠️ WITHOUT THIS, A RESTORE IS UNDONE 60 MINUTES LATER. A restored session is
 * still `closed:true` and its end-of-life anchor is the manifest's immutable
 * original, so the moment its files fall out of the quiet window it qualifies for
 * the closed tier again. The grace period is what makes "restore to consult"
 * actually usable.
 */
function restoreGraceBlockerFor(
  candidate: ArchiveCandidate,
  boundaries: RetentionBoundaries,
  manifest: ManifestRetentionView,
): { blocker: ArchiveBlocker; detail?: string } | undefined {
  const restoredAt = manifest.lastRestoredAtById.get(candidate.id);
  if (restoredAt == null) {
    return undefined;
  }
  const restoredMs = Date.parse(restoredAt);
  if (!Number.isFinite(restoredMs) || boundaries.nowMs - restoredMs >= boundaries.restoreGraceMs) {
    return undefined;
  }
  return { blocker: "recently-restored", detail: restoredAt };
}

/**
 * ⚠️ SEAT-AWARE, PER D-STAR (2026-09-30) — the star belongs to the SEAT, not the
 * session. Only the seat's ACTIVE holder is protected; a RETIRED holder of the
 * same starred seat is archivable. That is what dissolves the old cold-tier
 * question outright: there is no "what if the only starred holder gets archived",
 * because the star is not a property any holder carries any more — ONCE THE SEAT
 * HAS AN AUTHORITATIVE ANSWER.
 *
 * 🛑 **AND THAT "ONCE" IS LOAD-BEARING — THIS GUARD MUST NEVER GET LOOSER DURING
 * THE MIGRATION.** A first cut of this function read the seat ALONE and coerced a
 * not-yet-migrated seat's `favorite` to `false` (`seat-store.ts`'s old behaviour),
 * which silently unprotects every currently-starred record for two real windows:
 * (A) any box between deploying this code and running `seats backfill`'s
 * migration leg, where an already-starred seat's row exists but has not been
 * corrected yet; (B) any record with NO seat at all, which on this codebase is
 * ALL of production until the seat backfill has run — not a hypothetical, the
 * steady state until then, with a scheduled destruction sweep live throughout
 * (`archive-command.ts`'s `--exclude-ids` is the scheduler's channel into this
 * gate). Caught by the L0, 2026-09-30T23:39Z, on brick `6adabe72`.
 *
 * THE FIX: consult the seat ONLY WHEN IT CAN ANSWER (`seat.favorite !== undefined`
 * — the tri-state `seat-store.ts` field). Everywhere else — no seat, or a seat row
 * that has not been through the migration — fall back to the record's own LEGACY
 * `favorite`, EXACTLY the base behaviour before this block existed (`favorite`
 * blocks at ANY holder state, migrated or not).
 *
 * 🛑 **THE LEGACY FALLBACK ARM BELOW IS NOT DEAD CODE, AND MUST NOT BE DELETED ON
 * THE ASSUMPTION THAT EVERY SEAT HAS MIGRATED.** It is unreachable BY DATA on a
 * box where the migration has run for every seat — but that is a fact about ONE
 * box's data at one moment, never provable by reading this source file, and a
 * fleet is many boxes at once. Deleting it re-opens windows (A) and (B) for any
 * box that has not (yet, or ever, for a seat this box never gets a fresh record
 * for) run the migration. If you believe this arm is provably dead, the proof is
 * a positive count of "every seat has an explicit favorite" taken ON THE BOX in
 * question, not a code read — and even then it stays, because the NEXT `--apply`
 * on a box that has not migrated needs it.
 *
 * `seatFromStore` is used DELIBERATELY rather than a precomputed id set: it throws
 * `MalformedSeatRowError` / `SeatStoreUnhealthyError` for a row or a whole store
 * that is present and unreadable, and letting that propagate here is the correct
 * failure direction for a destruction guard — silently treating "cannot tell if
 * this seat is starred" as "not starred" is the one misclassification that could
 * archive a record that should have stayed hot.
 */
function recordBlockerFor(
  record: ArchiveRecordView | undefined,
  seatStore: SeatStore,
): ArchiveBlocker | undefined {
  if (!record) {
    return undefined;
  }
  if (record.hasTemplate) {
    // ⚠️ PRESENCE, NOT `.enabled`. A soft-retracted blueprint keeps
    // `enabled:false` precisely so it can be rolled back, so testing truthiness
    // archives every retracted template. And `template` is NOT projected into
    // `index.json` at all (0 index entries carry it while the records do), so an
    // implementation reading exclusions from the index misses EVERY blueprint —
    // which is why this reads the record.
    return record.hasTemplate ? "template" : undefined;
  }
  return favoriteBlockerFor(record, seatStore);
}

/** Split out of `recordBlockerFor` to keep each function's complexity readable —
 * the tri-state seat-vs-legacy decision is the doc comment above; this is only
 * its control flow. */
function favoriteBlockerFor(
  record: ArchiveRecordView,
  seatStore: SeatStore,
): ArchiveBlocker | undefined {
  const seat = record.seatId === undefined ? undefined : seatFromStore(seatStore, record.seatId);
  if (seat?.favorite !== undefined) {
    // MIGRATED: the seat is authoritative and OVERRIDES any stale legacy value on
    // the record. A starred seat protects its holder — the one its own
    // `activeHolderId` names, OR one whose `holder_active` mirror says active
    // (either source suffices; `holdsStarredSeat`, brick `42ee6cb4`). A retired
    // holder, or any holder of an explicitly un-starred seat, is not protected.
    return holdsStarredSeat(seat, record) ? "favorite" : undefined;
  }
  // LEGACY FALLBACK — see `recordBlockerFor`'s doc comment for why this is
  // required, not dead code. No seat yet, or a seat row that predates the
  // migration: the record's own `favorite` is the only signal that exists, and it
  // blocks at ANY holder state, exactly as it did before this block existed.
  return record.favorite ? "favorite" : undefined;
}

/**
 * 🛑 THE FILE-MTIME LEG OF THE AGE PREDICATE — **T4 (ORPHANS) ONLY**. T1, T2 and
 * T3 HAVE NO MTIME LEG AT ALL. This is settled (amendment A3), not configurable,
 * and the leg is REMOVED from the record tiers rather than left switched off: a
 * removed leg a build can still carry is a leg that comes back.
 *
 * ⚠️ WHY IT WAS DROPPED, MEASURED OFF THE REAL MANIFEST. BRIEF §6.4 as first
 * written made age `now − max(mtime over the id's ENTIRE file set)` AND the record
 * field. Of wave 2's 275 not-closed ids, 170 had a file newer than the cutoff —
 * the young file being the RECORD `<id>.json` in 167 cases, `.delivery.json` in 7,
 * and a stream/messages/timestamps sidecar in **ZERO**. Wave 1's closed tier: 122
 * of 1,060 young, 114 via `<id>.json`, again zero via a transcript sidecar. So
 * `max(mtime)` is dominated by PRODUCT-SIDE RECORD REWRITES — index projections,
 * cost/usage fields, `served`, favorites, close cascades — on sessions nobody has
 * used for 45-90 days. Taken literally it would have kept 62% of wave 2 and 12%
 * of wave 1 hot for no user-facing reason, and since those records keep being
 * rewritten they would NEVER age out. It measured "did acpx-ui touch this record",
 * not "was this session used".
 *
 * ⚠️ T4 KEEPS A LEG BECAUSE IT HAS NO ALTERNATIVE. An orphan has no record by
 * definition, so there is no record field to read instead — and by the same
 * definition the contaminating file class is absent by construction: of the 1,792
 * `orphan-sidecars` ids in the manifest, **0 carry a bare `<id>.json`**.
 *
 * ⚠️ AND THE RULE IS AN **EXCLUSION**, NOT AN ALLOWLIST — see
 * `isRecordWriteArtifact` for the 49 orphan ids carrying `.json.<pid>.<ts>.tmp`
 * record temps that a transcript-sidecar allowlist would miss.
 *
 * ⚠️ DO NOT VALIDATE THIS AGAINST THE RIG'S `AGE-AND-mtime-young` FIXTURE AS IT
 * STANDS: it is built from the RECORD's mtime, i.e. from exactly the signal this
 * note says is invalid, and it is being rebuilt.
 */
export function retentionMtimeAnchorMs(candidate: ArchiveCandidate): number | undefined {
  // Never consulted for a record tier. Guarded here as well as at the call site so
  // a future caller cannot reintroduce the leg by reaching for this function.
  if (candidate.record != null) {
    return undefined;
  }
  let newest = 0;
  for (const [file, mtimeMs] of candidate.fileMtimes) {
    if (
      isDeliveryFamilyFile(candidate.safeId, file) ||
      isRecordWriteArtifact(candidate.safeId, file)
    ) {
      continue;
    }
    newest = Math.max(newest, mtimeMs);
  }
  return newest === 0 ? undefined : newest;
}

/**
 * The four-tier retention predicate (BRIEF §6.4).
 *
 * ⚠️ AGE IS AN **AND** OVER TWO INDEPENDENT SIGNALS: the file-mtime anchor above,
 * AND — when a record exists — `now − (closed_at ?? last_used_at)`. BOTH must be
 * past the boundary. The rig's `AGE-AND-mtime-young` / `AGE-AND-record-young`
 * cohorts are the only fixtures that isolate the two halves; everywhere else the
 * signals agree by construction, so everywhere else cannot tell a one-signal
 * implementation from a two-signal one.
 */
export function tierFor(
  candidate: ArchiveCandidate,
  boundaries: RetentionBoundaries,
  includeOrphans: boolean,
  manifest: ManifestRetentionView = EMPTY_MANIFEST_VIEW,
): { tier: ArchiveTier; reason: string } | undefined {
  const record = candidate.record;
  if (!record) {
    return orphanTierFor(candidate, boundaries, includeOrphans);
  }
  // ⚠️ `effectiveEndedAt`, NOT `recordAgeAnchor`: the manifest's FIRST archive row
  // wins over the record's current `closed_at`, which a restore-and-re-close
  // re-stamps. See `record-view.ts` for why that distinction is the whole of A1.
  const anchor = effectiveEndedAt(record, manifest.endOfLifeById.get(candidate.id));
  if (record.closed) {
    return isOldEnough(candidate, anchor, boundaries.closedBeforeMs)
      ? { tier: "closed", reason: `closed-before-${boundaryDateToken(boundaries.closedBeforeMs)}` }
      : undefined;
  }
  if (record.kind === "subagent") {
    return isOldEnough(candidate, anchor, boundaries.subagentsBeforeMs)
      ? {
          tier: "subagent",
          reason: `subagent-unused-before-${boundaryDateToken(boundaries.subagentsBeforeMs)}`,
        }
      : undefined;
  }
  return isOldEnough(candidate, anchor, boundaries.staleBeforeMs)
    ? { tier: "stale", reason: `stale-before-${boundaryDateToken(boundaries.staleBeforeMs)}` }
    : undefined;
}

function orphanTierFor(
  candidate: ArchiveCandidate,
  boundaries: RetentionBoundaries,
  includeOrphans: boolean,
): { tier: ArchiveTier; reason: string } | undefined {
  if (!includeOrphans) {
    return undefined;
  }
  return isOldEnough(candidate, undefined, boundaries.orphansBeforeMs)
    ? { tier: "orphan", reason: "orphan-sidecars" }
    : undefined;
}

/**
 * ⚠️ TWO DISJOINT PATHS, NOT AN `AND`. A record tier (T1/T2/T3) is decided by the
 * end-of-life anchor ALONE; an orphan (T4) by the mtime anchor ALONE. The
 * `max(mtime)` AND that BRIEF §6.4 originally specified is gone — see
 * `retentionMtimeAnchorMs` for the measurement that removed it.
 */
function isOldEnough(
  candidate: ArchiveCandidate,
  anchor: string | undefined,
  boundaryMs: number,
): boolean {
  if (candidate.record == null) {
    const mtimeAnchorMs = retentionMtimeAnchorMs(candidate);
    return mtimeAnchorMs != null && mtimeAnchorMs < boundaryMs;
  }
  if (anchor == null) {
    // A record with no usable timestamp at all cannot have its age established.
    // Same direction as `record-unparseable`: unknown age is not old age.
    return false;
  }
  const anchorMs = Date.parse(anchor);
  return Number.isFinite(anchorMs) && anchorMs < boundaryMs;
}

/**
 * Anchor resolution for a companion — `metadata.byway_parent` FIRST, then
 * `forked_from_session_id`.
 *
 * The order matched acpx-ui's former `isOrphanByway` (removed with its sweep in
 * brick 16732ad6); a byway is no longer a companion, so for byways this is now
 * provenance only, and companions (subagents) resolve via `parentSessionId`. In every live specimen the
 * two fields AGREE, so production cannot discriminate the order at all — the rig's
 * `BYWAY-DISAGREE-byway` cohort points them at different parents on purpose, and
 * it is the only thing that can catch a reversed order.
 */
export function anchorIdFor(record: ArchiveRecordView): string | undefined {
  if (record.kind === "subagent") {
    return record.parentSessionId;
  }
  return record.bywayParent ?? record.forkedFromSessionId;
}

// ────────────────────────────────────────────────────────────────────────────────
// Plan
// ────────────────────────────────────────────────────────────────────────────────

export type PlanInput = {
  candidates: ArchiveCandidate[];
  orphans: ArchiveCandidate[];
  ignoredFiles: string[];
  loneSpawnStates?: LoneSpawnState[];
  boundaries: RetentionBoundaries;
  includeOrphans: boolean;
  explicitIds?: readonly string[];
  limit?: number;
  liveness: LivenessGateOptions;
  manifest?: ManifestRetentionView;
  /** D-STAR: which seats are starred, for the seat-aware `favorite` blocker. Loaded
   * ONCE per run by the caller (`planArchiveRun`), the same shape `manifest` is. */
  seatStore?: SeatStore;
};

type PlanState = {
  selected: Map<string, PlannedArchive>;
  blocked: BlockedArchive[];
  blockedIds: Map<string, ArchiveBlocker>;
  byId: Map<string, ArchiveCandidate>;
  companionsOf: Map<string, string[]>;
  droppedAnchors: DroppedAnchor[];
};

function block(
  state: PlanState,
  candidate: ArchiveCandidate,
  blocker: ArchiveBlocker,
  detail?: string,
): void {
  state.blocked.push({ candidate, blocker, detail });
  state.blockedIds.set(candidate.id, blocker);
}

function selectByTier(state: PlanState, input: PlanInput, all: readonly ArchiveCandidate[]): void {
  const explicit = input.explicitIds ? new Set(input.explicitIds) : undefined;
  const requested = explicit
    ? all.filter((candidate) => explicit.has(candidate.id) || explicit.has(candidate.safeId))
    : all;
  for (const candidate of requested) {
    considerCandidate(state, input, candidate, explicit != null);
  }
}

function considerCandidate(
  state: PlanState,
  input: PlanInput,
  candidate: ArchiveCandidate,
  isExplicit: boolean,
): void {
  const manifest = input.manifest ?? EMPTY_MANIFEST_VIEW;
  const staticBlocker = staticBlockerFor(candidate, input.boundaries, manifest, input.seatStore);
  if (staticBlocker) {
    block(state, candidate, staticBlocker.blocker, staticBlocker.detail);
    return;
  }
  const tier = tierFor(candidate, input.boundaries, input.includeOrphans || isExplicit, manifest);
  if (tier) {
    state.selected.set(candidate.id, { candidate, ...tier });
    return;
  }
  if (isExplicit) {
    // ⚠️ An operator naming ids explicitly has asked for THOSE IDS: the TIER
    // predicate is POLICY and is bypassed here. Every BLOCKER above is SAFETY and
    // is NOT bypassed — `--ids` must never be a way to archive a template, a
    // favorite, a live session or an id with an unreadable record. `manual` is not
    // in the reason vocabulary, and readers pass unknown reasons through by
    // contract (formats §3.5).
    state.selected.set(candidate.id, { candidate, tier: "manual", reason: "manual" });
  }
}

/**
 * A retention COMPANION moves with its anchor: a SUBAGENT, and only a subagent.
 *
 * ⚠️ A by-the-way thread is NOT a companion any more (brick 16732ad6, Daniel
 * 2026-11-08). It used to ride along so that acpx-ui's 5-minute orphan sweep never saw
 * a thread whose source session had left the hot dir — that sweep hard-deleted it.
 * The sweep is removed, and a thread now belongs to its parent SEAT: it is listed
 * under the seat whatever became of the holder it was copied from. Pulling it into
 * the archive with a retired holder would drop a live seat's thread out of that list.
 * A thread therefore ages out on its OWN record (the closed / stale tiers), and a
 * holder with an un-archivable thread is no longer held back by the reverse guard.
 * Skew-safe: an older acpx-ui's sweep spares a thread whose anchor sits in the archive.
 */
export function isRetentionCompanion(record: ArchiveRecordView): boolean {
  return record.kind === "subagent" && !record.isByway;
}

function buildCompanionGraph(all: readonly ArchiveCandidate[]): Map<string, string[]> {
  const companionsOf = new Map<string, string[]>();
  for (const candidate of all) {
    const record = candidate.record;
    if (!record || !isRetentionCompanion(record)) {
      continue;
    }
    const anchor = anchorIdFor(record);
    if (anchor == null || anchor === candidate.id) {
      continue;
    }
    const bucket = companionsOf.get(anchor);
    if (bucket) {
      bucket.push(candidate.id);
    } else {
      companionsOf.set(anchor, [candidate.id]);
    }
  }
  return companionsOf;
}

/**
 * Pull a selected id's companions into the same run, to a FIXED POINT — a
 * companion may itself have companions.
 *
 * Subagents only (`isRetentionCompanion`): by-the-way threads stopped being
 * companions when acpx-ui dropped its orphan sweep (brick 16732ad6).
 */
function closeCompanions(state: PlanState, input: PlanInput): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const [anchorId, companionIds] of state.companionsOf) {
      if (!state.selected.has(anchorId)) {
        continue;
      }
      for (const companionId of companionIds) {
        if (pullCompanion(state, input, anchorId, companionId)) {
          changed = true;
        }
      }
    }
  }
}

function pullCompanion(
  state: PlanState,
  input: PlanInput,
  anchorId: string,
  companionId: string,
): boolean {
  if (state.selected.has(companionId) || state.blockedIds.has(companionId)) {
    return false;
  }
  const companion = state.byId.get(companionId);
  if (!companion) {
    return false;
  }
  const staticBlocker = staticBlockerFor(
    companion,
    input.boundaries,
    input.manifest,
    input.seatStore,
  );
  if (staticBlocker) {
    block(state, companion, staticBlocker.blocker, staticBlocker.detail);
    return false;
  }
  state.selected.set(companionId, {
    candidate: companion,
    tier: "companion",
    reason: `subagent-of-${anchorId.slice(0, 8)}`,
  });
  return true;
}

/**
 * ⚠️ THE REVERSE GUARD — THE ONE THAT PREVENTS DATA LOSS. If a selected id anchors
 * a companion that CANNOT move, the ANCHOR is dropped from the run and reported.
 * Archiving it alone would make acpx-ui hard-delete the byway within 5 minutes.
 *
 * Runs to a fixed point, because dropping an anchor can strand ITS anchor.
 */
function applyReverseGuard(state: PlanState): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const [anchorId, companionIds] of state.companionsOf) {
      if (!state.selected.has(anchorId)) {
        continue;
      }
      const stranded = companionIds.find(
        (companionId) => !state.selected.has(companionId) && state.byId.has(companionId),
      );
      if (stranded == null) {
        continue;
      }
      const anchor = state.byId.get(anchorId);
      if (!anchor) {
        continue;
      }
      const companionBlocker = state.blockedIds.get(stranded) ?? "live";
      state.selected.delete(anchorId);
      block(state, anchor, "anchor-of-blocked-companion", `${stranded} (${companionBlocker})`);
      state.droppedAnchors.push({ anchorId, companionId: stranded, companionBlocker });
      changed = true;
    }
  }
}

async function applyLivenessGate(state: PlanState, input: PlanInput): Promise<void> {
  for (const [id, planned] of Array.from(state.selected)) {
    const verdict = await evaluateLiveness(
      id,
      undeliveredWork(planned.candidate),
      planned.candidate.record?.pid,
      input.liveness,
      planned.candidate.record != null,
      planned.candidate.record?.pidIdentity,
    );
    if (verdict.live) {
      state.selected.delete(id);
      block(state, planned.candidate, "live", verdict.signal);
    }
  }
}

export async function buildArchivePlan(input: PlanInput): Promise<ArchivePlan> {
  const all = [...input.candidates, ...input.orphans];
  const state: PlanState = {
    selected: new Map(),
    blocked: [],
    blockedIds: new Map(),
    byId: new Map(all.map((candidate) => [candidate.id, candidate])),
    companionsOf: buildCompanionGraph(all),
    droppedAnchors: [],
  };

  selectByTier(state, input, all);
  closeCompanions(state, input);
  applyReverseGuard(state);
  await applyLivenessGate(state, input);
  // A companion the liveness gate just removed re-arms the reverse guard, so it
  // runs again over the reduced set. Safe and terminating: the gate only ever
  // REMOVES ids, and the guard is idempotent on a set it has already settled.
  applyReverseGuard(state);

  const ordered = orderForApply(Array.from(state.selected.values()), state.companionsOf);
  const selected = input.limit == null ? ordered : ordered.slice(0, input.limit);

  return {
    selected,
    blocked: state.blocked,
    droppedAnchors: state.droppedAnchors,
    ignoredFiles: input.ignoredFiles,
    loneSpawnStates: removableLoneSpawnStates(
      input.loneSpawnStates ?? [],
      input.boundaries,
      input.explicitIds,
    ),
    orphanAggregate: aggregateOrphans(selected),
    boundaries: input.boundaries,
    livenessDegraded: input.liveness.wakeups.status === "unevaluable",
    ...(input.liveness.wakeups.status === "unevaluable"
      ? { livenessDetail: input.liveness.wakeups.detail }
      : {}),
    touchedRecentlyIds: state.blocked
      .filter((entry) => entry.blocker === "touched-recently")
      .map((entry) => entry.candidate.id),
  };
}

function aggregateOrphans(selected: readonly PlannedArchive[]): {
  ids: number;
  files: number;
  bytes: number;
} {
  const aggregate = { ids: 0, files: 0, bytes: 0 };
  for (const planned of selected) {
    if (planned.tier !== "orphan") {
      continue;
    }
    aggregate.ids += 1;
    aggregate.files += planned.candidate.files.length;
    aggregate.bytes += planned.candidate.bytes;
  }
  return aggregate;
}

/**
 * ⚠️ COMPANIONS MOVE BEFORE THEIR ANCHORS, AND THIS ORDERING IS THE PRIMARY
 * DEFENCE, NOT `--repair`.
 *
 * The anchor leaves last, so a crash between a companion and its anchor leaves the
 * companion already in the archive beside nothing — inert and restorable. (This
 * once defended byways against acpx-ui's orphan sweep; byways are no longer
 * companions and that sweep is gone — brick 16732ad6. The ordering still keeps a
 * subagent from sitting hot beside an archived parent.) `--repair` widens the
 * window; only the ordering closes it.
 */
export function orderForApply(
  planned: readonly PlannedArchive[],
  companionsOf: ReadonlyMap<string, readonly string[]>,
): PlannedArchive[] {
  const byId = new Map(planned.map((entry) => [entry.candidate.id, entry]));
  const emitted = new Set<string>();
  const result: PlannedArchive[] = [];

  const emit = (id: string, seen: Set<string>): void => {
    if (emitted.has(id) || seen.has(id)) {
      return;
    }
    seen.add(id);
    for (const companionId of companionsOf.get(id) ?? []) {
      emit(companionId, seen);
    }
    const entry = byId.get(id);
    if (entry) {
      emitted.add(id);
      result.push(entry);
    }
  };

  for (const entry of planned) {
    emit(entry.candidate.id, new Set());
  }
  return result;
}

export { recordFileNameFor, encodeSessionSafeId };
