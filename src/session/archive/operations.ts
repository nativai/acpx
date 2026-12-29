import fs from "node:fs/promises";
import path from "node:path";
import { SPAWN_STATE_SUFFIX } from "../../pod/spawn-state.js";
import { assertOwnFolders, NotOwnFileError, readExisting } from "../packed/own-files.js";
import {
  reconcileSeatArchive,
  type SeatArchiveReconcileResult,
} from "../persistence/seat-archive.js";
import { readSeatStore, type SeatStore } from "../persistence/seat-store.js";
import { isSessionRecordFileName } from "../persistence/session-dir-files.js";
import { seatNameFromStore } from "../seat-display-name.js";
import {
  buildArchiveIndexEntry,
  listArchiveIndexShardKeys,
  mutateArchiveIndexShard,
  readArchiveIndexShard,
  shardKeyForArchivedAt,
  withArchiveIndexLock,
  type ArchiveIndexEntry,
} from "./archive-index.js";
import { quarantineZst } from "./compress-sweep.js";
import {
  archivedFileExists,
  commitStagedPlain,
  decodeArchiveZst,
  discardStaged,
  isArchivedFileCorrupt,
  logicalFileSet,
  resolveArchivedFile,
  sha256Hex,
  stageDecompressed,
  statArchivedFile,
  zstNameFor,
  type ArchivedFileStat,
  type StagedPlain,
} from "./compressed.js";
import { CompressionJournalWriter } from "./compression-journal.js";
import { deliveryBlockIn, deliveryFileNameFor } from "./delivery-file.js";
import { claimArchiveFileSets, findRecordFile, recordFileNameFor } from "./identity.js";
import {
  ArchiveManifestWriter,
  foldArchiveManifest,
  type ManifestFold,
  type ManifestFoldEntry,
} from "./manifest.js";
import {
  ArchiveRefusal,
  assertOwnArchiveIndex,
  assertSameDevice,
  buildArchiveRows,
  buildRestoreRows,
  findClobbers,
  inDir,
  inHeldFolder,
  inSessionFolders,
  moveFileSet,
  moveSessionToArchive,
  reconcileHotIndex,
  revalidateBeforeApply,
  statFileSet,
  type At,
  type FileStat,
  type Named,
  type SessionFolders,
  type SessionMove,
} from "./move.js";
import {
  archiveIndexDir,
  archiveManifestPath,
  compressionStagingDir,
  sessionArchiveDirFor,
} from "./paths.js";
import { readArchiveRecord, type ArchiveRecordView } from "./record-view.js";
import {
  anchorIdFor,
  isRetentionCompanion,
  buildArchivePlan,
  encodeSessionSafeId,
  EMPTY_MANIFEST_VIEW,
  scanSessionDir,
  type ArchivePlan,
  type HalfArchived,
  type ManifestRetentionView,
  type PlannedArchive,
  type RetentionBoundaries,
} from "./retention.js";

/**
 * The verbs: archive, restore, status, list, verify, repair, reindex.
 *
 * ⚠️ NOTHING HERE DELETES. Every move is a `rename(2)`. `acpx sessions prune` is a
 * separate, explicitly-invoked destructive act with its own manifest
 * (`deletions.ndjson`); archiving MOVES, and the two verbs never share a path.
 */

export type ArchiveContext = {
  hotDir: string;
  archiveDir: string;
  nowMs: number;
  at: string;
  wave: string;
};

export function waveToken(prefix: string, nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").slice(0, 13);
  return `${prefix}-${stamp}Z`;
}

export function createContext(
  hotDir: string,
  wavePrefix: string,
  nowMs = Date.now(),
): ArchiveContext {
  return {
    hotDir,
    archiveDir: sessionArchiveDirFor(hotDir),
    nowMs,
    // ⚠️ ONE `at` FOR THE WHOLE RUN, taken once here (formats §3.2 column 1). It
    // is also the `archivedAt` every shard entry of this run carries, which is
    // what makes the shard's sort a total order only once `id` is the tiebreak.
    at: new Date(nowMs).toISOString(),
    wave: waveToken(wavePrefix, nowMs),
  };
}

export async function directoryExists(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// archive
// ────────────────────────────────────────────────────────────────────────────────

export type ArchiveRunResult = {
  plan: ArchivePlan;
  applied: boolean;
  /** Set when D2 first-run gating forced a dry run. */
  firstRunGated: boolean;
  moved: { id: string; reason: string; files: string[]; bytes: number }[];
  skippedAtApply: { id: string; reason: string; detail?: string }[];
  failures: { id: string; file: string; error: string }[];
  indexReconciled: boolean;
  /** Brick 87497c17: the seats archived with their holders (and any restored). Absent only
   * when the run was gated before reading anything. */
  seatArchive?: SeatArchiveReconcileResult;
  warnings: string[];
};

export type ArchiveRunOptions = {
  context: ArchiveContext;
  boundaries: RetentionBoundaries;
  plan: ArchivePlan;
  dryRun: boolean;
  /**
   * D2: the explicit opt-in that lets a FIRST run on a box apply.
   * ⚠️ A PRODUCT BEHAVIOUR, NOT AN OPERATIONAL COURTESY — see `isFirstRun`.
   */
  allowFirstRun: boolean;
  /**
   * How the warnings name the plan: text output says "the plan above"; a JSON document has no "above" (brick eadfe315,
   * TE-1e13-2), so the caller passes "the `plan` field".
   */
  planRef?: string;
};

/**
 * ⚠️ D2 — FIRST-RUN GATING IS A PRODUCT BEHAVIOUR AND MUST REFUSE TO APPLY.
 *
 * On any box where the archive dir does not yet exist, the first run is DRY-RUN
 * ONLY until an explicit opt-in. A first run on an unarchived box may move
 * thousands of ids, and the blast radius of a wrong tier boundary is maximal
 * exactly once. devbox is no longer a first-run box (the one-off created the dir),
 * so this protects THE REST OF THE FLEET — where nobody will be watching.
 *
 * ⚠️ MUST BE ASKED BEFORE ANYTHING CREATES THE DIRECTORY. `assertSameDevice`
 * mkdir's the archive dir, so calling it first would make every box look like a
 * second run and this gate would never fire anywhere.
 */
export async function isFirstRun(archiveDir: string): Promise<boolean> {
  return !(await directoryExists(archiveDir));
}

export async function planArchiveRun(
  context: ArchiveContext,
  boundaries: RetentionBoundaries,
  options: {
    includeOrphans: boolean;
    explicitIds?: readonly string[];
    limit?: number;
    liveness: Parameters<typeof buildArchivePlan>[0]["liveness"];
  },
): Promise<ArchivePlan> {
  const [scan, fold, seatStore] = await Promise.all([
    scanSessionDir(context.hotDir),
    foldArchiveManifest(context.archiveDir),
    // D-STAR: loaded ONCE per plan, same as the manifest fold — cheap (seat-store.ts:
    // 113 KB / 0.83 ms measured at 389 seats) and the store's own "no cache, read
    // fresh" rule is about mutual exclusion during a WRITE, not about a read-only
    // planning pass over a snapshot it already takes of everything else.
    readSeatStore(context.hotDir),
  ]);
  const plan = await buildArchivePlan({
    candidates: scan.candidates,
    orphans: scan.orphans,
    ignoredFiles: scan.ignoredFiles,
    loneSpawnStates: scan.loneSpawnStates,
    boundaries,
    includeOrphans: options.includeOrphans,
    explicitIds: options.explicitIds,
    limit: options.limit,
    liveness: options.liveness,
    manifest: manifestRetentionView(fold),
    seatStore,
  });
  const live = new Set(scan.candidates.map((candidate) => candidate.safeId));
  return { ...plan, halfArchived: halfArchivedSessions(fold, live) };
}

/**
 * The A1 end-of-life anchors and restore timestamps, folded once per run.
 *
 * ⚠️ THE COMMON CASE PAYS NOTHING. On a box that has never archived, the manifest
 * does not exist and this returns empty without reading anything — so a first run
 * has no manifest read in front of it at all. Where one does exist it is ONE fold
 * per run (measured today: 14 ms read + 26 ms fold; ~300 ms at a three-year
 * projection), not one per id.
 */
function manifestRetentionView(fold: ManifestFold): ManifestRetentionView {
  if (fold.absent) {
    return EMPTY_MANIFEST_VIEW;
  }
  return {
    endOfLifeById: fold.firstArchiveById,
    lastRestoredAtById: fold.lastRestoredAtById,
  };
}

// ⚠️ AN OPERATOR WHO STATED `--apply` AND GOT A DRY RUN WILL REASONABLY THINK THE FLAG IS BROKEN. D2 is doing exactly its job
// here, but the output has to say SO, and name the second opt-in — otherwise closing one confident-wrong-impression opens
// another. And an operator who stated `--dry-run` never stated `--apply`: the dry run must not claim a flag nobody gave
// (brick 1e13eb2f) — it says what a real apply would meet on this box's first run.
export function firstRunApplyWarning(archiveDir: string, planRef = "the plan above"): string {
  return `--apply was honoured, but D2 first-run gating held it: no archive directory exists yet at ${archiveDir}, so this is this box's FIRST run and nothing was moved. ${planRef[0]?.toUpperCase()}${planRef.slice(1)} is what WOULD move. Re-run with --apply --allow-first-run (or set ACPX_ARCHIVE_ALLOW_FIRST_RUN=1) to apply it.`;
}

export function firstRunDryRunWarning(archiveDir: string, planRef = "the plan above"): string {
  return `First run: no archive directory exists yet at ${archiveDir}, so a real --apply would be held by D2 first-run gating and move nothing. Nothing was moved by this dry run either. ${planRef[0]?.toUpperCase()}${planRef.slice(1)} is what WOULD move once the first run is allowed: --apply --allow-first-run (or set ACPX_ARCHIVE_ALLOW_FIRST_RUN=1).`;
}

/** D2: a first run without the opt-in is HELD — the result says so, with the warning for the intent that was stated. */
async function holdFirstRun(
  options: ArchiveRunOptions,
  result: ArchiveRunResult,
): Promise<boolean> {
  const { archiveDir } = options.context;
  if (!(await isFirstRun(archiveDir)) || options.allowFirstRun) {
    return false;
  }
  result.firstRunGated = true;
  result.warnings.push(
    options.dryRun
      ? firstRunDryRunWarning(archiveDir, options.planRef)
      : firstRunApplyWarning(archiveDir, options.planRef),
  );
  return true;
}

export async function applyArchiveRun(options: ArchiveRunOptions): Promise<ArchiveRunResult> {
  const { context, plan } = options;
  const result: ArchiveRunResult = {
    plan,
    applied: false,
    firstRunGated: false,
    moved: [],
    skippedAtApply: [],
    failures: [],
    indexReconciled: false,
    warnings: [],
  };

  const gated = await holdFirstRun(options, result);
  // A held first run is a dry run — and a dry run LISTS EVERYTHING the allowed apply would do: the lone spawn-state
  // removals and the seat folds too, not only the moves (brick eadfe315, TE-1e13-1).
  if (gated || options.dryRun) {
    for (const file of plan.loneSpawnStates) {
      result.warnings.push(`lone spawn-state ${file} (no record) would be removed on apply`);
    }
    await healHalfArchived(context, undefined, plan.halfArchived ?? [], result);
    // Predicts THIS wave too: its selected holders are read as archived.
    result.seatArchive = await reconcileSeatsAfter(context, undefined, result.warnings, {
      dryRun: true,
      assumeArchived: new Set(plan.selected.map((entry) => entry.candidate.id)),
    });
    return result;
  }

  await assertSameDevice(context.hotDir, context.archiveDir);

  await removeLoneSpawnStates(context, plan.loneSpawnStates, options.boundaries, result.warnings);
  const seatStore = await readSeatStoreForNames(context, result.warnings);
  // The list of the archived goes where the files go: the archive as it is now, held for the whole run.
  await inHeldFolder(context.archiveDir, async (atRun, named) => {
    const writer = await ArchiveManifestWriter.open(context.archiveDir, context.at, context.wave);
    const shardEntries: ArchiveIndexEntry[] = [];
    try {
      const healed = await healHalfArchived(context, writer, plan.halfArchived ?? [], result);
      for (const planned of plan.selected.filter((entry) => !healed.has(entry.candidate.id))) {
        const entry = await archiveOneId(
          context,
          writer,
          planned,
          options.boundaries,
          seatStore,
          result,
        );
        if (entry) {
          shardEntries.push(entry);
        }
      }
    } finally {
      await writer.close();
    }
    await writeShardEntries(context, atRun("."), shardEntries, result.warnings, named);
  });

  const own = await reconcileOwnHotIndex(context, result);
  // Every seat, not only this run's: the next wave also folds a backlog left by an earlier one.
  if (own) {
    result.seatArchive = await reconcileSeatsAfter(context, undefined, result.warnings);
  }
  result.applied = true;
  return result;
}

async function isOwnNow(dir: string): Promise<boolean> {
  try {
    await assertOwnFolders([dir]);
    return true;
  } catch (error) {
    if (error instanceof NotOwnFileError) {
      return false;
    }
    throw error;
  }
}

/**
 * The hot index and the seats are written by path: not into a folder that was exchanged for a link during the
 * run. True when the seats may be written too (they read the archive).
 */
async function reconcileOwnHotIndex(
  context: ArchiveContext,
  result: { indexReconciled: boolean; warnings: string[] },
): Promise<boolean> {
  const [hot, archive] = await Promise.all([
    isOwnNow(context.hotDir),
    isOwnNow(context.archiveDir),
  ]);
  if (hot) {
    result.indexReconciled = (await reconcileHotIndex(context.hotDir)).drift;
  }
  if (!hot || !archive) {
    const which = hot ? context.archiveDir : context.hotDir;
    result.warnings.push(
      `${which} is a link or no folder of acpx's own: ${hot ? "the seats" : "the session index and the seats"} were left as they are`,
    );
  }
  return hot && archive;
}

/**
 * O1 (atrium S7, brick 9289d7c4): a `<id>.spawn-state` file whose id has no record — hot OR archived —
 * is residue; it is removed and ONE line says so (`result.warnings`, which the command prints). The
 * checks are re-made right before each removal (a record may have appeared since the scan), and a
 * failure to remove is a warning, never a failed run. Atrium does not backfill archived attempts, so
 * a spawn-state whose record IS archived is left where it is: restore brings the pair together.
 */
async function removeLoneSpawnStates(
  context: ArchiveContext,
  files: readonly string[],
  boundaries: RetentionBoundaries,
  warnings: string[],
): Promise<void> {
  for (const file of files) {
    const recordFile = recordFileNameFor(file.slice(0, -SPAWN_STATE_SUFFIX.length));
    const couldNot = (why: string): void => {
      warnings.push(`could not remove orphan spawn-state ${file}: ${why}`);
    };
    try {
      await inSessionFolders(context, couldNot, async ({ atHot, atArchive }) => {
        // The quiet window is judged again here: atrium may have republished it since the plan.
        const { mtimeMs } = await fs.stat(atHot(file));
        if (
          boundaries.nowMs - mtimeMs < boundaries.quietMs ||
          (await pathExists(atHot(recordFile))) ||
          (await pathExists(atArchive(recordFile)))
        ) {
          return;
        }
        await fs.rm(atHot(file), { force: true });
        warnings.push(`removed orphan spawn-state ${file}: no record, hot or archived`);
      });
    } catch (error) {
      couldNot((error as Error).message);
    }
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Brick 87497c17 — a seat is archived with its active holder, and restored with it.
 *
 * ⚠️ A SEAT FAILURE NEVER FAILS THE MOVE THAT PRECEDED IT. The files have already moved; a
 * reconcile that could not run leaves seats exactly as they were (or in both places, which
 * the next run finishes), and says so in the warnings.
 */
async function reconcileSeatsAfter(
  context: ArchiveContext,
  holderIds: ReadonlySet<string> | undefined,
  warnings: string[],
  preview?: { dryRun: true; assumeArchived: ReadonlySet<string> },
): Promise<SeatArchiveReconcileResult | undefined> {
  try {
    return await reconcileSeatArchive({
      sessionDir: context.hotDir,
      archiveDir: context.archiveDir,
      holderIds,
      dryRun: preview?.dryRun ?? false,
      assumeArchived: preview?.assumeArchived,
      at: context.at,
      wave: context.wave,
    });
  } catch (error) {
    warnings.push(
      `seat archive reconcile failed (${(error as Error).message}); the next wave or restore re-runs it`,
    );
    return undefined;
  }
}

/**
 * D3: the seat store, read ONCE per apply run, for the archive-time name capture.
 *
 * ⚠️ A NAME IS DISPLAY-ONLY AND MUST NEVER STOP AN ARCHIVE. An unreadable store
 * archives every row nameless — and says so, loudly, so the gap is not silent.
 */
async function readSeatStoreForNames(
  context: ArchiveContext,
  warnings: string[],
): Promise<SeatStore | undefined> {
  try {
    return await readSeatStore(context.hotDir);
  } catch (error) {
    warnings.push(
      `seat store unreadable (${(error as Error).message}): this run's archived rows carry NO seat name`,
    );
    return undefined;
  }
}

async function archiveOneId(
  context: ArchiveContext,
  writer: ArchiveManifestWriter,
  planned: PlannedArchive,
  boundaries: RetentionBoundaries,
  seatStore: SeatStore | undefined,
  result: ArchiveRunResult,
): Promise<ArchiveIndexEntry | undefined> {
  const refused = (why: string): undefined => {
    result.skippedAtApply.push({ id: planned.candidate.id, reason: "not-own-file", detail: why });
  };
  return await inSessionFolders(context, refused, async (folders) =>
    archiveInFolders(context, folders, writer, planned, boundaries, seatStore, result),
  );
}

async function archiveInFolders(
  context: ArchiveContext,
  folders: SessionFolders,
  writer: ArchiveManifestWriter,
  planned: PlannedArchive,
  boundaries: RetentionBoundaries,
  seatStore: SeatStore | undefined,
  result: ArchiveRunResult,
): Promise<ArchiveIndexEntry | undefined> {
  const { candidate } = planned;

  // Steps 1-2 of formats §6: stat, then re-validate against the LIVE record.
  const revalidated = await revalidateBeforeApply(
    folders.atHot("."),
    candidate.safeId,
    candidate.files,
    candidate.recordStatus === "ok",
    boundaries.quietMs,
    Date.now(),
    context.hotDir,
  );
  if (!revalidated.ok) {
    result.skippedAtApply.push({
      id: candidate.id,
      reason: revalidated.reason,
      detail: revalidated.detail && folders.named(revalidated.detail),
    });
    return undefined;
  }

  // Step 3: no-clobber. Never overwrite; skip instead.
  // ⚠️ A11: probe the `.zst` form too. Re-archiving a restored id whose `.zst` still
  // lingers in the archive would otherwise create two diverging forms of one file.
  const names = revalidated.stats.map((stat) => stat.file);
  const clobbers = await findClobbers(folders.atArchive, [...names, ...names.map(zstNameFor)]);
  if (clobbers.length > 0) {
    result.skippedAtApply.push({
      id: candidate.id,
      reason: "already-at-destination",
      detail: clobbers.slice(0, 3).join(", "),
    });
    return undefined;
  }

  // Step 4: WRITE-AHEAD. The row block is on disk before the first rename.
  const seatName =
    seatStore && revalidated.view
      ? seatNameFromStore(seatStore, revalidated.view.seatId)
      : undefined;
  const rows = buildArchiveRows(
    writer,
    candidate.id,
    planned.reason,
    revalidated.view,
    seatName,
    revalidated.stats,
  );
  await writer.appendIdBlock(rows);

  // Steps 5-6: sidecars, then the record LAST.
  const outcome = await moveOrUndo(context, folders, writer, candidate, revalidated, result);
  if (!outcome) {
    return undefined;
  }
  const bytes = revalidated.stats.reduce((sum, stat) => sum + stat.bytes, 0);
  result.moved.push({
    id: candidate.id,
    reason: planned.reason,
    files: outcome.moved,
    bytes,
  });

  // ⚠️ ORPHANS GET NO INDEX ENTRY — there is no record to project. They are
  // auditable via MANIFEST.tsv and restorable by id, and surfaced only in
  // aggregate; 1,792 meaningless rows in the archived list is not a list.
  if (!revalidated.view) {
    return undefined;
  }
  return indexEntryFor(context, planned, revalidated.view, seatName, outcome.moved.length, bytes);
}

/** Steps 5-6; `undefined` when undelivered work turned up during the move and the session went back. */
async function moveOrUndo(
  context: ArchiveContext,
  folders: SessionFolders,
  writer: ArchiveManifestWriter,
  candidate: PlannedArchive["candidate"],
  revalidated: { view: ArchiveRecordView | undefined; stats: FileStat[] },
  result: ArchiveRunResult,
): Promise<SessionMove | undefined> {
  const files = revalidated.stats.map((stat) => stat.file);
  // An orphan's delivery files never block, so its move is the plain one.
  const outcome: SessionMove = revalidated.view
    ? await moveSessionToArchive(folders, candidate.safeId, files)
    : await moveFileSet(folders.atHot, folders.atArchive, candidate.safeId, files);
  for (const failure of outcome.failed) {
    result.failures.push({ id: candidate.id, ...failure });
  }
  if (!outcome.undelivered) {
    return outcome;
  }
  await undoMove(context, folders, writer, candidate, revalidated.stats, outcome, result);
  return undefined;
}

/** The session goes back whole and is tried again another night. */
async function undoMove(
  context: ArchiveContext,
  folders: SessionFolders,
  writer: ArchiveManifestWriter,
  candidate: PlannedArchive["candidate"],
  stats: readonly FileStat[],
  outcome: SessionMove,
  result: ArchiveRunResult,
): Promise<void> {
  const { stayed } = await bringBack(context, folders, writer, {
    id: candidate.id,
    safeId: candidate.safeId,
    files: stats.map((stat) => stat.file),
  });
  for (const failure of stayed) {
    result.failures.push({ id: candidate.id, ...failure });
  }
  result.skippedAtApply.push({
    id: candidate.id,
    reason: "active-delivery-sidecar",
    detail: outcome.undelivered,
  });
}

/**
 * EVERY file of a session with a live record that lies in the archive goes back, whichever run moved it.
 *
 * ⚠️ THE ROWS COME AFTER THE FILES, unlike everywhere else. Killed in between, the last rows still say "archive" beside a
 * live record, which is what the next night heals (`halfArchivedSessions`); written ahead, they would say "restored" about
 * files that are not. A file that stays gets no row at all: `--repair` would rename it over the live one.
 */
async function bringBack(
  context: ArchiveContext,
  folders: SessionFolders,
  writer: ArchiveManifestWriter,
  session: HalfArchived,
): Promise<{ back: string[]; stayed: { file: string; error: string }[] }> {
  const archived = await archivedFilesOf(folders.atArchive("."), session.safeId);
  const stayed = await putBackFiles(context, folders, session.safeId, archived);
  const staying = new Set(stayed.map((entry) => entry.file));
  const settled = [...new Set([...session.files, ...archived])].filter(
    (file) => !staying.has(file),
  );
  const live = await statFileSet(folders.atHot("."), settled);
  if (live.length > 0) {
    await writer.appendIdBlock(buildRestoreRows(writer, session.id, live));
  }
  return { back: archived.filter((file) => !staying.has(file)), stayed };
}

/** The logical names of the id's files in the archive. Lists the folder: for the rare case only. */
async function archivedFilesOf(archiveDir: string, safeId: string): Promise<string[]> {
  const names = await fs.readdir(archiveDir);
  // The record is named although it is live, so that an id with a dot in it claims its own files.
  const recordFile = recordFileNameFor(safeId);
  const claimed = claimArchiveFileSets([...new Set([...names, recordFile])]).get(safeId) ?? [];
  return logicalFileSet(
    safeId,
    claimed.filter((file) => file !== recordFile || names.includes(recordFile)),
  );
}

/** Record last, a name that is taken stays in the archive. */
async function putBackFiles(
  context: ArchiveContext,
  folders: SessionFolders,
  safeId: string,
  files: readonly string[],
): Promise<{ file: string; error: string }[]> {
  const recordFile = recordFileNameFor(safeId);
  const stayed: { file: string; error: string }[] = [];
  for (const file of [
    ...files.filter((name) => name !== recordFile),
    ...files.filter((name) => name === recordFile),
  ]) {
    try {
      await putBackOne(context, folders, file);
    } catch (error) {
      stayed.push({ file, error: (error as NodeJS.ErrnoException).code ?? "put-back-failed" });
    }
  }
  return stayed;
}

/** ⚠️ `link` + `unlink`, NOT `rename`: a rename would overwrite a file atrium has written in the meantime. */
async function putBackOne(
  context: ArchiveContext,
  folders: SessionFolders,
  file: string,
): Promise<void> {
  const { atHot, atArchive } = folders;
  const archived = await resolveArchivedFile(atArchive("."), file);
  if (archived.form === "absent") {
    return;
  }
  if (archived.form === "zst") {
    await inStagingFolder(context, folders, async (stagingDir) => {
      const staged = await stageDecompressed(archived.path, file, stagingDir);
      await commitStagedPlain(staged, atHot(file), archived.path);
    });
    return;
  }
  try {
    await fs.link(atArchive(file), atHot(file));
  } catch (error) {
    const [a, b] = await Promise.all([fs.lstat(atArchive(file)), fs.lstat(atHot(file))]);
    // The same file under both names: killed between `link` and `unlink`.
    if (a.ino !== b.ino || a.dev !== b.dev) {
      throw error;
    }
  }
  await fs.unlink(atArchive(file));
}

/**
 * The archive's staging folder, made if need be and held open. Reached through the held archive, one level at a
 * time: a link at either level is refused before anything is made or written behind it.
 */
async function inStagingFolder<T>(
  context: ArchiveContext,
  folders: SessionFolders,
  action: (stagingDir: string, named: Named) => Promise<T>,
): Promise<T> {
  const ordinary = compressionStagingDir(context.archiveDir);
  const compression = folders.atArchive(path.basename(path.dirname(ordinary)));
  await fs.mkdir(compression, { recursive: true });
  return await inHeldFolder(compression, async (atCompression, namedCompression) => {
    const staging = atCompression(path.basename(ordinary));
    await fs.mkdir(staging, { recursive: true });
    return await inHeldFolder(staging, async (at, named) =>
      action(at("."), (text) => folders.named(namedCompression(named(text)))),
    );
  });
}

/**
 * Sessions whose record is LIVE although the last manifest row of some of their files says "archive": a move that was
 * killed, or a file that stayed behind on purpose. By id, not by what the run selected: a message to a closed session
 * reopens it, and a reopened session is not selected. Costs no read; on devbox 0 of 17,853 archived ids (2026-12-28).
 */
function halfArchivedSessions(fold: ManifestFold, live: ReadonlySet<string>): HalfArchived[] {
  const found = new Map<string, HalfArchived>();
  for (const { action, id, file } of fold.lastByFile.values()) {
    const safeId = encodeSessionSafeId(id);
    if (action !== "archive" || !live.has(safeId)) {
      continue;
    }
    const session = found.get(id) ?? { id, safeId, files: [] };
    session.files.push(file);
    found.set(id, session);
  }
  return [...found.values()];
}

type HeldWork = { block: string; archived: string[]; taken: string[]; toldBefore: boolean };

/** Does a half-archived session hold undelivered work, live OR in the archive? `undefined`: no, its move may be finished. */
async function heldWorkOf(
  dirs: { hotDir: string; archiveDir: string },
  session: HalfArchived,
): Promise<HeldWork | undefined> {
  const waiting = await deliveryBlockIn(dirs.archiveDir, session.safeId);
  const block = waiting ?? (await deliveryBlockIn(dirs.hotDir, session.safeId));
  if (block === undefined) {
    return undefined;
  }
  const archived = await archivedFilesOf(dirs.archiveDir, session.safeId);
  const taken = await findClobbers(inDir(dirs.hotDir), archived);
  // A finished delivery file that stayed behind a newer one, reported when it happened: nothing left to do or to say.
  const toldBefore =
    waiting === undefined && archived.length > 0 && taken.length === archived.length;
  return { block, archived, taken, toldBefore };
}

/** Make every such session whole again; without a writer (a dry run) only say so. Returns the ids this run leaves alone. */
async function healHalfArchived(
  context: ArchiveContext,
  writer: ArchiveManifestWriter | undefined,
  sessions: readonly HalfArchived[],
  result: ArchiveRunResult,
): Promise<Set<string>> {
  const healed = new Set<string>();
  for (const session of sessions) {
    const refused = (why: string): void => {
      healed.add(session.id);
      result.skippedAtApply.push({ id: session.id, reason: "not-own-file", detail: why });
    };
    await inSessionFolders(context, refused, async (folders) => {
      const dirs = { hotDir: folders.atHot("."), archiveDir: folders.atArchive(".") };
      const work = await heldWorkOf(dirs, session);
      if (!work) {
        return;
      }
      healed.add(session.id);
      if (work.toldBefore) {
        return;
      }
      const why = `${session.id}: an earlier run was interrupted, and ${work.block}`;
      if (!writer) {
        result.warnings.push(`${why}; its archived files would be brought back on apply`);
        return;
      }
      const { back, stayed } = await bringBack(context, folders, writer, session);
      if (back.length + stayed.length > 0) {
        result.warnings.push(`${why}; ${back.length} archived file(s) brought back`);
      }
      for (const { file, error } of stayed) {
        result.failures.push({ id: session.id, file, error });
      }
    });
  }
  return healed;
}

function indexEntryFor(
  context: ArchiveContext,
  planned: PlannedArchive,
  view: ArchiveRecordView,
  seatName: string | undefined,
  files: number,
  bytes: number,
): ArchiveIndexEntry {
  return buildArchiveIndexEntry({
    ...projectIndexFields(view),
    name: seatName,
    id: planned.candidate.id,
    archivedAt: context.at,
    reason: planned.reason,
    wave: context.wave,
    files,
    bytes,
  });
}

/** `withArchiveIndexLock` replaces a link put there during the run by an empty folder: say what is gone. */
async function warnIfIndexWasLinked(archiveDir: string, warnings: string[]): Promise<void> {
  if ((await fs.lstat(archiveIndexDir(archiveDir)).catch(() => undefined))?.isSymbolicLink()) {
    warnings.push(
      "ARCHIVE-INDEX was exchanged for a link during the run and is made anew: earlier months are missing from the list of archived sessions, `acpx sessions archive --reindex` brings them back",
    );
  }
}

async function writeShardEntries(
  context: ArchiveContext,
  archiveDir: string,
  entries: readonly ArchiveIndexEntry[],
  warnings: string[],
  named: Named,
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  const byShard = groupByShard(entries);
  await warnIfIndexWasLinked(archiveDir, warnings);
  await withArchiveIndexLock(archiveDir, async () => {
    for (const [shardKey, shardEntries] of byShard) {
      await mutateArchiveIndexShard(
        archiveDir,
        shardKey,
        { upsert: shardEntries },
        context.at,
        (message) => warnings.push(named(message)),
      );
    }
  });
}

function groupByShard(entries: readonly ArchiveIndexEntry[]): Map<string, ArchiveIndexEntry[]> {
  const byShard = new Map<string, ArchiveIndexEntry[]>();
  for (const entry of entries) {
    const key = shardKeyForArchivedAt(entry.archivedAt);
    const bucket = byShard.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      byShard.set(key, [entry]);
    }
  }
  return byShard;
}

// ────────────────────────────────────────────────────────────────────────────────
// restore
// ────────────────────────────────────────────────────────────────────────────────

export type RestoreResult = {
  /** `files` are LOGICAL names placed in the hot dir (record last); `decompressed` the subset that came from `.zst`. */
  restored: { id: string; files: string[]; bytes: number; decompressed: string[] }[];
  skipped: { id: string; reason: string; detail?: string; file?: string; check?: string }[];
  /** A file that could not be placed AFTER the id's moves began (`missing`, or an errno code). */
  failures: { id: string; file: string; error: string }[];
  warnings: string[];
  indexReconciled: boolean;
  /** Brick 87497c17: the seats of the restored holders, put back in `seats.json`. */
  seatArchive?: SeatArchiveReconcileResult;
};

export async function runRestore(
  context: ArchiveContext,
  ids: readonly string[],
): Promise<RestoreResult> {
  const result: RestoreResult = {
    restored: [],
    skipped: [],
    failures: [],
    warnings: [],
    indexReconciled: false,
  };
  if (!(await directoryExists(context.archiveDir))) {
    throw new ArchiveRefusal(
      `no archive directory at ${context.archiveDir} — nothing has been archived on this box`,
      "no-archive",
    );
  }
  await assertSameDevice(context.hotDir, context.archiveDir);

  const archiveFiles = await fs.readdir(context.archiveDir);
  const fileSets = claimArchiveFileSets(archiveFiles);
  const ordered = await orderRestoreSet(context, ids, fileSets, result.warnings);

  // As in the archive direction: the list of the archived is taken from where the files were.
  await inHeldFolder(context.archiveDir, async (atRun, named) => {
    const writer = await ArchiveManifestWriter.open(context.archiveDir, context.at, context.wave);
    try {
      for (const safeId of ordered) {
        await restoreOneId(context, writer, safeId, fileSets.get(safeId) ?? [], result);
      }
    } finally {
      await writer.close();
    }
    const ids = result.restored.map((entry) => entry.id);
    await removeShardEntries(context, atRun("."), ids, result.warnings, named);
  });

  if (!(await reconcileOwnHotIndex(context, result))) {
    return result;
  }
  // Every REQUESTED holder, not only the ones moved now: a holder already back in the hot dir
  // (restored by acpx-ui, whose seat call then failed) gets its seat back here too.
  result.seatArchive = await reconcileSeatsAfter(
    context,
    new Set([...ids, ...result.restored.map((entry) => entry.id)]),
    result.warnings,
  );
  return result;
}

/**
 * ⚠️ ON RESTORE, ANCHORS GO FIRST — THE EXACT REVERSE OF THE ARCHIVE ORDERING, AND
 * FOR THE SAME REASON.
 *
 * Companions are subagents only since brick 16732ad6 (by-the-way threads stopped
 * being companions when acpx-ui removed its orphan sweep). A subagent restored ahead
 * of its parent would sit hot beside a parent still in the archive, so the anchor
 * arrives first.
 *
 * 🛑 SPEC GAP, REPORTED UPSTREAM, NOT SILENTLY REINTERPRETED: conception §6.2 and
 * §9.2 specify companion handling for the ARCHIVE direction only. This ordering
 * and the warning below are the conservative mirror. The residual it cannot fix:
 * restoring a byway while deliberately leaving its anchor archived is a request
 * this code cannot make safe, so it warns loudly rather than refusing — refusing
 * would block a legitimate operator, and silence would destroy the byway.
 */
async function orderRestoreSet(
  context: ArchiveContext,
  ids: readonly string[],
  fileSets: ReadonlyMap<string, string[]>,
  warnings: string[],
): Promise<string[]> {
  const safeIds = ids.map((id) => encodeSessionSafeId(id));
  const requested = new Set(safeIds);
  const anchors = new Map<string, string>();

  for (const safeId of safeIds) {
    const files = fileSets.get(safeId);
    if (!files) {
      continue;
    }
    const recordFile = findRecordFile(safeId, files);
    if (!recordFile) {
      continue;
    }
    const read = await readArchiveRecord(context.archiveDir, recordFile);
    if (read.status !== "ok") {
      continue;
    }
    const anchorId = companionAnchorOf(read.view);
    if (anchorId == null) {
      continue;
    }
    anchors.set(safeId, encodeSessionSafeId(anchorId));
    await warnIfAnchorStaysArchived(context, anchorId, requested, warnings, read.view.id ?? safeId);
  }

  return safeIds.toSorted((a, b) => {
    if (anchors.get(b) === a) {
      return -1;
    }
    return anchors.get(a) === b ? 1 : 0;
  });
}

function companionAnchorOf(view: ArchiveRecordView): string | undefined {
  // Subagents only — a by-the-way thread is restored on its own (brick 16732ad6).
  if (!isRetentionCompanion(view)) {
    return undefined;
  }
  return anchorIdFor(view);
}

async function warnIfAnchorStaysArchived(
  context: ArchiveContext,
  anchorId: string,
  requested: ReadonlySet<string>,
  warnings: string[],
  companionId: string,
): Promise<void> {
  const anchorSafeId = encodeSessionSafeId(anchorId);
  if (requested.has(anchorSafeId)) {
    return;
  }
  const anchorHot = await fileExists(path.join(context.hotDir, recordFileNameFor(anchorSafeId)));
  if (anchorHot) {
    return;
  }
  warnings.push(
    `${companionId} is a subagent of ${anchorId}, which is NOT being restored and is not in the hot dir. Restore ${anchorId} as well, or ${companionId} comes back without its parent.`,
  );
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

const RESTORE_SPACE_HEADROOM_BYTES = 1024 ** 3;

type RestorePlanEntry = ArchivedFileStat & { file: string };

/** Resolve every logical file of the id (plain wins); absent ones drop out, like `statFileSet`. */
async function planRestoreFiles(
  archiveDir: string,
  logical: readonly string[],
): Promise<RestorePlanEntry[]> {
  const planned: RestorePlanEntry[] = [];
  for (const file of logical) {
    const stat = await statArchivedFile(archiveDir, file);
    if (stat) {
      planned.push({ ...stat, file });
    }
  }
  return planned;
}

/**
 * Decompress-and-verify every `.zst` of the id into staging BEFORE anything moves.
 * ⚠️ THIS IS WHAT MAKES A CORRUPT ID RESTORE "WHOLE OR NOT AT ALL": a corrupt `.zst`
 * is found here, nothing of the id has moved yet, so no hot file is created and the
 * `.zst` stays byte-identical (AC-2).
 */
async function stageRestoreZsts(
  stagingDir: string,
  planned: readonly RestorePlanEntry[],
): Promise<Map<string, StagedPlain>> {
  const staged = new Map<string, StagedPlain>();
  try {
    for (const entry of planned.filter((one) => one.form === "zst")) {
      staged.set(entry.file, await stageDecompressed(entry.path, entry.file, stagingDir));
    }
  } catch (error) {
    for (const temp of staged.values()) {
      await discardStaged(temp);
    }
    throw error;
  }
  return staged;
}

async function hasRestoreSpace(
  hotDir: string,
  planned: readonly RestorePlanEntry[],
): Promise<string | undefined> {
  const toDecompress = planned
    .filter((entry) => entry.form === "zst")
    .reduce((sum, entry) => sum + entry.logicalBytes, 0);
  if (toDecompress === 0) {
    return undefined;
  }
  const stat = await fs.statfs(hotDir);
  const free = stat.bavail * stat.bsize;
  const needed = toDecompress + RESTORE_SPACE_HEADROOM_BYTES;
  return free < needed
    ? `free ${free} B < ${needed} B (logical bytes to decompress + 1 GiB)`
    : undefined;
}

type RestoreSkip = RestoreResult["skipped"][number];

/**
 * The id's files by logical name. A delivery file that atrium wrote for the archived id meanwhile is the newer one and
 * stays in place: the archived one is left in the archive, and the session comes back all the same.
 */
async function logicalFilesToRestore(
  context: ArchiveContext,
  atHot: At,
  safeId: string,
  files: readonly string[],
  warnings: string[],
): Promise<string[]> {
  const logical = logicalFileSet(safeId, files);
  const deliveryFile = deliveryFileNameFor(safeId);
  const isNewer =
    files.includes(recordFileNameFor(safeId)) &&
    files.includes(deliveryFile) &&
    (await fileExists(atHot(deliveryFile)));
  if (!isNewer) {
    return logical;
  }
  warnings.push(
    `${deliveryFile} exists in the hot dir and is kept; the archived one stays in ${context.archiveDir}, nothing was overwritten.`,
  );
  return logical.filter((file) => file !== deliveryFile);
}

/** Everything decidable before a single byte moves: no-clobber, residency, space. */
async function planRestoreOrSkip(
  context: ArchiveContext,
  { atHot, atArchive }: SessionFolders,
  safeId: string,
  files: readonly string[],
  warnings: string[],
): Promise<{ planned: RestorePlanEntry[] } | { skip: RestoreSkip }> {
  if (files.length === 0) {
    return { skip: { id: safeId, reason: "not-in-archive" } };
  }
  // No-clobber against LOGICAL names: the hot dir only ever holds plain files.
  const logical = await logicalFilesToRestore(context, atHot, safeId, files, warnings);
  const clobbers = await findClobbers(atHot, logical);
  if (clobbers.length > 0) {
    const detail = clobbers.slice(0, 3).join(", ");
    return { skip: { id: safeId, reason: "already-in-hot-dir", detail } };
  }
  // ⚠️ PLANNING CAN ALREADY MEET CORRUPTION: a `.zst` whose footer is gone (truncated,
  // 0-byte) fails `statArchivedFile`. Unhandled, that aborted the WHOLE restore with a
  // bare error and no `skipped` row — found by the self-test, pinned by the
  // "truncated .zst" restore test.
  let planned: RestorePlanEntry[];
  try {
    planned = await planRestoreFiles(atArchive("."), logical);
  } catch (error) {
    return { skip: corruptSkipOrThrow(safeId, error) };
  }
  if (planned.length === 0) {
    return { skip: { id: safeId, reason: "nothing-to-move" } };
  }
  const noSpace = await hasRestoreSpace(atHot("."), planned);
  return noSpace
    ? { skip: { id: safeId, reason: "insufficient-space", detail: noSpace } }
    : { planned };
}

async function stageOrSkip(
  stagingDir: string,
  safeId: string,
  planned: readonly RestorePlanEntry[],
): Promise<{ staged: Map<string, StagedPlain> } | { skip: RestoreSkip }> {
  try {
    return { staged: await stageRestoreZsts(stagingDir, planned) };
  } catch (error) {
    return { skip: corruptSkipOrThrow(safeId, error) };
  }
}

/** A corrupt `.zst` skips THIS id (cli-contract §2); anything else is a real error. */
function corruptSkipOrThrow(safeId: string, error: unknown): RestoreSkip {
  if (error instanceof NotOwnFileError) {
    return { id: safeId, reason: "not-own-file", detail: error.message };
  }
  if (!isArchivedFileCorrupt(error)) {
    throw error;
  }
  const file = path.basename(error.file).replace(/\.zst$/, "");
  const detail = `${file} (${error.check})`;
  return { id: safeId, reason: "ARCHIVED_FILE_CORRUPT", detail, file, check: error.check };
}

async function restoreOneId(
  context: ArchiveContext,
  writer: ArchiveManifestWriter,
  safeId: string,
  files: readonly string[],
  result: RestoreResult,
): Promise<void> {
  const refused = (why: string): void => {
    result.skipped.push({ id: safeId, reason: "not-own-file", detail: why });
  };
  await inSessionFolders(context, refused, async (folders) => {
    const skip = (entry: RestoreSkip, named: Named): void => {
      result.skipped.push(entry.detail ? { ...entry, detail: named(entry.detail) } : entry);
    };
    const plan = await planRestoreOrSkip(context, folders, safeId, files, result.warnings);
    if ("skip" in plan) {
      skip(plan.skip, folders.named);
      return;
    }
    const move = async (staged: Map<string, StagedPlain>): Promise<void> => {
      const id = await resolveRestoredId(folders.atArchive("."), safeId, files);
      // Write-ahead, same contract as the archive direction — LOGICAL names and bytes.
      const stats = plan.planned.map((entry) => ({
        file: entry.file,
        bytes: entry.logicalBytes,
        mtimeMs: entry.mtimeMs,
      }));
      // A record that never left (a killed archive move) gets its row too. Its last one says "archive", and
      // `--repair` would go by it and move the record away from the files that come back here.
      const recordFile = recordFileNameFor(safeId);
      const liveRecord = files.includes(recordFile)
        ? []
        : await statFileSet(folders.atHot("."), [recordFile]);
      await writer.appendIdBlock(buildRestoreRows(writer, id, [...stats, ...liveRecord]));
      result.restored.push(
        await moveRestorePlan(context, folders, id, safeId, plan.planned, staged, result),
      );
    };
    if (!plan.planned.some((entry) => entry.form === "zst")) {
      await move(new Map());
      return;
    }
    await inStagingFolder(context, folders, async (stagingDir, named) => {
      const staging = await stageOrSkip(stagingDir, safeId, plan.planned);
      if ("skip" in staging) {
        skip(staging.skip, named);
        return;
      }
      await move(staging.staged);
    });
  });
}

/**
 * ⚠️ RECORD LAST HERE TOO. The id becomes visible to every reader the instant
 * `<id>.json` lands, so it must land only once its transcript is already beside
 * it — otherwise the restore has its own truncated-transcript window.
 */
async function moveRestorePlan(
  context: ArchiveContext,
  folders: SessionFolders,
  id: string,
  safeId: string,
  planned: readonly RestorePlanEntry[],
  staged: Map<string, StagedPlain>,
  result: RestoreResult,
): Promise<RestoreResult["restored"][number]> {
  const recordFile = recordFileNameFor(safeId);
  const ordered = [
    ...planned.filter((entry) => entry.file !== recordFile),
    ...planned.filter((entry) => entry.file === recordFile),
  ];
  const restored = { id, files: [] as string[], bytes: 0, decompressed: [] as string[] };
  for (const entry of ordered) {
    try {
      const how = await placeInHot(
        context,
        folders,
        entry.file,
        staged.get(entry.file),
        result.warnings,
      );
      restored.files.push(entry.file);
      restored.bytes += entry.logicalBytes;
      if (how === "decompressed") {
        restored.decompressed.push(entry.file);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "restore-failed";
      result.failures.push({ id, file: entry.file, error: code });
    } finally {
      staged.delete(entry.file);
    }
  }
  for (const leftover of staged.values()) {
    await discardStaged(leftover);
  }
  return restored;
}

class MissingInBothForms extends Error {
  readonly code = "missing";
}

/**
 * Place ONE logical file in the hot dir, re-resolving at move time (CONCEPTION §3.6
 * races): plain → `rename(2)`; `.zst` → link the verified staged plain, then unlink the
 * `.zst`; neither → loud `missing`. ⚠️ ENOENT RE-RESOLVES ONCE: a sweep may have just
 * replaced the plain by its `.zst`, and treating that as "already moved" — the old
 * `moveFileSet` rule — would silently restore a session without its transcript.
 */
async function placeInHot(
  context: ArchiveContext,
  folders: SessionFolders,
  file: string,
  staged: StagedPlain | undefined,
  warnings: string[],
): Promise<"renamed" | "decompressed"> {
  try {
    return await placeOnce(context, folders, file, staged, warnings);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    if (staged) {
      await discardStaged(staged);
    }
    return await placeOnce(context, folders, file, undefined, warnings);
  }
}

async function placeOnce(
  context: ArchiveContext,
  folders: SessionFolders,
  file: string,
  staged: StagedPlain | undefined,
  warnings: string[],
): Promise<"renamed" | "decompressed"> {
  const { atHot, atArchive } = folders;
  const resolved = await resolveArchivedFile(atArchive("."), file);
  if (resolved.form === "absent") {
    throw new MissingInBothForms(`${file} is absent from the archive in both forms`);
  }
  if (resolved.form === "plain") {
    await fs.rename(atArchive(file), atHot(file));
    if (staged) {
      await discardStaged(staged);
    }
    await settleLeftoverZst(context, folders, file, warnings);
    return "renamed";
  }
  if (staged) {
    await commitStagedPlain(staged, atHot(file), resolved.path);
  } else {
    await inStagingFolder(context, folders, async (stagingDir) => {
      const plain = await stageDecompressed(resolved.path, file, stagingDir);
      await commitStagedPlain(plain, atHot(file), resolved.path);
    });
  }
  return "decompressed";
}

/**
 * Both forms existed and the plain won: the `.zst` left in the archive is identical
 * (an interrupted commit) ⇒ unlink it; it differs or is corrupt ⇒ move it to
 * `COMPRESSION/quarantine/` (NEVER deleted) with a journal row, and say so.
 *
 * ⚠️ NOT "LEAVE IT FOR --repair". A divergent `.zst` left beside a restored session is
 * resolved by no tool, and it makes the id un-re-archivable forever (A11 rightly treats
 * it as a clobber) — the TE's finding, 2026-10-29.
 */
async function settleLeftoverZst(
  context: ArchiveContext,
  { atHot, atArchive, named }: SessionFolders,
  file: string,
  warnings: string[],
): Promise<void> {
  const zstPath = atArchive(zstNameFor(file));
  let zst: Buffer;
  let verdict: string;
  try {
    zst = await readExisting(zstPath);
    verdict = await leftoverVerdict(zst, zstPath, atHot(file));
  } catch (error) {
    if (error instanceof NotOwnFileError) {
      warnings.push(`left out: ${named(error.message)}`);
    }
    return;
  }
  if (verdict === "identical") {
    await fs.unlink(atArchive(zstNameFor(file)));
    return;
  }
  const target = await quarantineZst(context.archiveDir, file);
  const journal = await CompressionJournalWriter.open(context.archiveDir, context.at, context.wave);
  try {
    await journal.append({
      action: "quarantine",
      file,
      verified: false,
      detail: `restore: the plain won and was restored; the leftover .zst ${verdict}; -> ${path.basename(target)}`,
    });
  } finally {
    await journal.close();
  }
  warnings.push(
    `${zstNameFor(file)} ${verdict} the restored plain ${file}; moved to COMPRESSION/quarantine/${path.basename(target)} (never deleted)`,
  );
}

async function leftoverVerdict(zst: Buffer, zstPath: string, hotPath: string): Promise<string> {
  try {
    const decoded = decodeArchiveZst(zst, zstPath);
    return sha256Hex(decoded) === sha256Hex(await readExisting(hotPath))
      ? "identical"
      : "differs from";
  } catch (error) {
    if (!isArchivedFileCorrupt(error)) {
      throw error;
    }
    return `is corrupt (${error.check}), unlike`;
  }
}

async function resolveRestoredId(
  archiveDir: string,
  safeId: string,
  files: readonly string[],
): Promise<string> {
  const recordFile = findRecordFile(safeId, files);
  if (!recordFile) {
    return safeId;
  }
  const read = await readArchiveRecord(archiveDir, recordFile);
  return read.status === "ok" ? (read.view.id ?? safeId) : safeId;
}

async function removeShardEntries(
  context: ArchiveContext,
  archiveDir: string,
  ids: readonly string[],
  warnings: string[],
  named: Named,
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await warnIfIndexWasLinked(archiveDir, warnings);
  const shardKeys = await listArchiveIndexShardKeys(archiveDir);
  await withArchiveIndexLock(archiveDir, async () => {
    for (const shardKey of shardKeys) {
      await mutateArchiveIndexShard(archiveDir, shardKey, { remove: ids }, context.at, (message) =>
        warnings.push(named(message)),
      );
    }
  });
}

// ────────────────────────────────────────────────────────────────────────────────
// status / list
// ────────────────────────────────────────────────────────────────────────────────

export type ArchiveStatus = {
  hotDir: string;
  archiveDir: string;
  archiveExists: boolean;
  hot: { files: number; bytes: number };
  archive: { files: number; bytes: number; ids: number };
  orphans: { ids: number };
  manifest: { rows: number; skippedRows: number; absent: boolean };
  shards: string[];
};

export async function archiveStatus(context: ArchiveContext): Promise<ArchiveStatus> {
  const archiveExists = await directoryExists(context.archiveDir);
  const [hot, archive] = await Promise.all([
    measureDir(context.hotDir),
    archiveExists ? measureDir(context.archiveDir) : Promise.resolve({ files: 0, bytes: 0 }),
  ]);
  const fold = archiveExists
    ? await foldArchiveManifest(context.archiveDir)
    : { totalRows: 0, skippedRows: 0, absent: true };
  const fileSets = archiveExists
    ? claimArchiveFileSets(await fs.readdir(context.archiveDir))
    : new Map<string, string[]>();

  const orphanIds = collectOrphanFileSets(fileSets).length;

  return {
    hotDir: context.hotDir,
    archiveDir: context.archiveDir,
    archiveExists,
    hot,
    archive: { ...archive, ids: fileSets.size },
    // ⚠️ AGGREGATE ONLY, NEVER A LIST. An orphan has no record, so no name, cwd,
    // agent or brick — nothing a user could act on. `--list-orphans` exists for an
    // operator who genuinely wants the ids.
    orphans: { ids: orphanIds },
    manifest: { rows: fold.totalRows, skippedRows: fold.skippedRows, absent: fold.absent },
    shards: archiveExists ? await listArchiveIndexShardKeys(context.archiveDir) : [],
  };
}

export type ArchivedOrphan = { id: string; files: string[] };

/**
 * THE orphan test on the archive side: an archived id with NO record file.
 *
 * ⚠️ ONE FUNCTION, TWO CALLERS, ON PURPOSE. `--status` reports the orphan COUNT
 * and `--list-orphans` reports the IDS; if those two derived the population
 * separately they could disagree, and the count is exactly what sends an operator
 * looking for the ids. Orphan membership goes through `findRecordFile` — the same
 * single record-presence predicate the ingest path uses.
 */
function collectOrphanFileSets(fileSets: ReadonlyMap<string, string[]>): ArchivedOrphan[] {
  const orphans: ArchivedOrphan[] = [];
  for (const [safeId, files] of fileSets) {
    if (findRecordFile(safeId, files) == null) {
      orphans.push({ id: safeId, files });
    }
  }
  return orphans.toSorted((a, b) => a.id.localeCompare(b.id));
}

/**
 * The ids behind `--status`'s orphan count.
 *
 * 🛑 THIS CANNOT BE SERVED FROM THE SHARD INDEX, AND THAT IS WHY THE FLAG WAS DEAD.
 * An orphan has no record to project, so by design it gets NO `ARCHIVE-INDEX`
 * entry (formats §4.3). `listArchived` reads the shards — so routing
 * `--list-orphans` through it returned the list of everything that is NOT an
 * orphan, exited 0, and named no orphan ever. It has to read the DIRECTORY.
 *
 * Ids only, deliberately: there is no record, therefore no name, kind, cwd or
 * closed state to table. The one thing an operator can do with an orphan is
 * restore it by exact id, and `acpx sessions restore` takes exactly that — so
 * this output pipes straight into it.
 */
export async function listArchivedOrphans(
  context: ArchiveContext,
  options: { limit?: number } = {},
): Promise<{ orphans: ArchivedOrphan[]; totalIds: number; files: number; bytes: number }> {
  const fileSets = claimArchiveFileSets(await fs.readdir(context.archiveDir));
  const all = collectOrphanFileSets(fileSets);
  const stats = await Promise.all(
    all.map(async (orphan) => await statFileSet(context.archiveDir, orphan.files)),
  );
  return {
    orphans: options.limit == null ? all : all.slice(0, options.limit),
    // ⚠️ The totals cover EVERY orphan, not just the page `--limit` returned —
    // otherwise `--limit 10` would silently redefine what the archive contains.
    totalIds: all.length,
    files: stats.reduce((sum, fileStats) => sum + fileStats.length, 0),
    bytes: stats.reduce(
      (sum, fileStats) => sum + fileStats.reduce((inner, stat) => inner + stat.bytes, 0),
      0,
    ),
  };
}

async function measureDir(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const dirents = await fs.readdir(dir, { withFileTypes: true });
  await Promise.all(
    dirents
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        try {
          const stat = await fs.stat(path.join(dir, entry.name));
          files += 1;
          bytes += stat.size;
        } catch {
          // vanished mid-scan
        }
      }),
  );
  return { files, bytes };
}

export async function listArchived(
  context: ArchiveContext,
  options: { month?: string; limit?: number } = {},
): Promise<{ entries: ArchiveIndexEntry[]; shards: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const shardKeys = options.month
    ? [options.month]
    : await listArchiveIndexShardKeys(context.archiveDir);
  const entries: ArchiveIndexEntry[] = [];
  for (const shardKey of shardKeys) {
    const read = await readArchiveIndexShard(context.archiveDir, shardKey);
    if (read.status === "ok") {
      entries.push(...read.shard.entries);
      continue;
    }
    if (read.status === "corrupt") {
      // ⚠️ DEGRADED, NEVER WRONG. A bad shard costs its own month and nothing
      // else; the other months still serve. The index is a cache — the files are
      // truth — so `--reindex` rebuilds this without data loss.
      warnings.push(
        `shard ${shardKey} unreadable (${read.detail}) — run 'acpx sessions archive --reindex --month ${shardKey}'`,
      );
    }
  }
  const limited = options.limit == null ? entries : entries.slice(0, options.limit);
  return { entries: limited, shards: shardKeys, warnings };
}

// ────────────────────────────────────────────────────────────────────────────────
// verify / repair
// ────────────────────────────────────────────────────────────────────────────────

export type VerifyProblem = {
  file: string;
  id: string;
  expected: "archive" | "hot";
  found: "archive" | "hot" | "neither";
};

export async function verifyArchive(
  context: ArchiveContext,
  options: { deep?: boolean } = {},
): Promise<{
  checked: number;
  problems: VerifyProblem[];
  fold: ManifestFold;
  corrupt: VerifyCorrupt[];
  deepChecked: number;
}> {
  const fold = await foldArchiveManifest(context.archiveDir);
  const problems: VerifyProblem[] = [];
  for (const entry of fold.lastByFile.values()) {
    const found = await locateFile(context, entry.file);
    const expected = entry.action === "archive" ? "archive" : "hot";
    if (found !== expected) {
      problems.push({ file: entry.file, id: entry.id, expected, found });
    }
  }
  const deep = options.deep
    ? await verifyEveryZst(context.archiveDir)
    : { checked: 0, corrupt: [] };
  return {
    checked: fold.lastByFile.size,
    problems,
    fold,
    corrupt: deep.corrupt,
    deepChecked: deep.checked,
  };
}

export type VerifyCorrupt = { file: string; check: string };

/** `--verify --deep`: decode and check EVERY `.zst` in the archive, one at a time. */
async function verifyEveryZst(
  archiveDir: string,
): Promise<{ checked: number; corrupt: VerifyCorrupt[] }> {
  const corrupt: VerifyCorrupt[] = [];
  let checked = 0;
  for (const name of (await fs.readdir(archiveDir)).toSorted()) {
    if (!name.endsWith(".zst")) {
      continue;
    }
    const zstPath = path.join(archiveDir, name);
    try {
      decodeArchiveZst(await readExisting(zstPath), zstPath);
    } catch (error) {
      if (error instanceof NotOwnFileError) {
        corrupt.push({ file: name.slice(0, -".zst".length), check: "not-own-file" });
      } else if (isArchivedFileCorrupt(error)) {
        corrupt.push({ file: name.slice(0, -".zst".length), check: error.check });
      } else if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    checked += 1;
  }
  return { checked, corrupt };
}

/**
 * ⚠️ UNAMBIGUOUS BY CONSTRUCTION: filenames are unique across the two
 * directories, so a file named in an `archive` row is in the archive (done), in
 * the hot dir (interrupted), or in neither (LOST — report loudly). No state has to
 * be reconstructed, which is exactly what write-ahead journalling buys.
 *
 * ⚠️ RESIDENCY IS `<file>` OR `<file>.zst` (amendment §D). An exact-name test here
 * reports every compressed file as LOST.
 */
async function locateFile(
  context: ArchiveContext,
  file: string,
): Promise<"archive" | "hot" | "neither"> {
  if (await archivedFileExists(context.archiveDir, file)) {
    return "archive";
  }
  return (await fileExists(path.join(context.hotDir, file))) ? "hot" : "neither";
}

export type RepairResult = {
  completed: { file: string; direction: "to-archive" | "to-hot" }[];
  lost: string[];
  indexReconciled: boolean;
  reindexedMonths: string[];
  warnings: string[];
};

/**
 * `--repair` — IDEMPOTENT, AND SAFE TO RUN AT ANY TIME INCLUDING CONCURRENTLY WITH
 * A NORMAL RUN. The per-id no-clobber check and the per-id journal block make the
 * two commute.
 *
 * ⚠️ RUN IT AT ARCHIVER STARTUP, BEFORE ANY NEW WORK. A crash between a companion
 * and its anchor is the one path with real data-loss exposure, and the 5-minute
 * sweep cadence is the window this closes. It is a mitigation, not the primary
 * defence — that is the companions-before-anchors ordering.
 */
export async function repairArchive(context: ArchiveContext): Promise<RepairResult> {
  const result: RepairResult = {
    completed: [],
    lost: [],
    indexReconciled: false,
    reindexedMonths: [],
    warnings: [],
  };
  const fold = await foldArchiveManifest(context.archiveDir);
  if (fold.absent) {
    return result;
  }
  await assertSameDevice(context.hotDir, context.archiveDir);

  const touchedMonths = new Set<string>();
  const held = await holdHalfArchived(context, fold, result);
  await inHeldFolder(context.archiveDir, async (atRun, named) => {
    for (const entry of fold.lastByFile.values()) {
      const found = await locateFile(context, entry.file);
      if (found === "neither") {
        result.lost.push(entry.file);
        continue;
      }
      const target = entry.action === "archive" ? "archive" : "hot";
      if (found === target || isHeld(held, entry)) {
        continue;
      }
      await completeRename(context, entry.file, target, result);
      touchedMonths.add(shardKeyForArchivedAt(entry.at));
    }

    await reconcileOwnHotIndex(context, result);
    for (const month of touchedMonths) {
      const warnings: string[] = [];
      await reindexArchive({ ...context, archiveDir: atRun(".") }, { month, warnings });
      result.warnings.push(...warnings.map(named));
      result.reindexedMonths.push(month);
    }
  });
  return result;
}

/**
 * The ids whose interrupted move must NOT be completed, because the session holds undelivered work, live or already in the
 * archive. ⚠️ Asked before the rows are walked, and said even when every file is where its row says: a waiting message in
 * the archive beside a live record is never "nothing to do".
 */
async function holdHalfArchived(
  context: ArchiveContext,
  fold: ManifestFold,
  result: RepairResult,
): Promise<Set<string>> {
  const live = new Set(
    (await fs.readdir(context.hotDir))
      .filter(isSessionRecordFileName)
      .map((file) => file.slice(0, -".json".length)),
  );
  const held = new Set<string>();
  for (const session of halfArchivedSessions(fold, live)) {
    const work = await heldWorkOf(context, session);
    if (!work) {
      continue;
    }
    held.add(session.id);
    if (!work.toldBefore) {
      result.warnings.push(heldWarning(context, session.id, work));
    }
  }
  return held;
}

function isHeld(held: ReadonlySet<string>, entry: ManifestFoldEntry): boolean {
  return entry.action === "archive" && held.has(entry.id);
}

function heldWarning(context: ArchiveContext, id: string, work: HeldWork): string {
  const start = `${id} is live and not archived: ${work.block}`;
  if (work.archived.length === 0) {
    return `${start}.`;
  }
  const count = `${start}, and ${work.archived.length} of its files lie in ${context.archiveDir}`;
  return work.taken.length === 0
    ? `${count}. Bring them back with \`acpx sessions restore ${id}\`.`
    : `${count}. \`acpx sessions restore\` would refuse, because ${work.taken.join(", ")} exists live too. The next archive run brings the others back and leaves that one where it is; nothing is overwritten.`;
}

async function completeRename(
  context: ArchiveContext,
  file: string,
  target: "archive" | "hot",
  result: RepairResult,
): Promise<void> {
  const couldNot = (why: string): void => {
    result.warnings.push(`could not complete ${file} -> ${target}: ${why}`);
  };
  await inSessionFolders(context, couldNot, async (folders) => {
    const { atHot, atArchive } = folders;
    // Looked at again through the two open folders that the move then goes through.
    const dirs = { ...context, hotDir: atHot("."), archiveDir: atArchive(".") };
    if ((await locateFile(dirs, file)) === target) {
      return;
    }
    if (target === "hot" && (await resolveArchivedFile(dirs.archiveDir, file)).form === "zst") {
      await completeZstToHot(context, folders, file, result);
      return;
    }
    const [atFrom, atTo] = target === "archive" ? [atHot, atArchive] : [atArchive, atHot];
    try {
      await fs.rename(atFrom(file), atTo(file));
      result.completed.push({ file, direction: target === "archive" ? "to-archive" : "to-hot" });
    } catch (error) {
      couldNot((error as NodeJS.ErrnoException).code ?? "rename-failed");
    }
  });
}

/**
 * A `restore` row whose file still sits in the archive as `.zst` (CONCEPTION §3.10):
 * hot plain present → verify identical → unlink the `.zst` (finishing a crash between
 * the hot link and the archive unlink); hot plain absent → decompress-to-hot; a hot
 * plain that DIFFERS, or a corrupt `.zst` → report, touch nothing.
 */
async function completeZstToHot(
  context: ArchiveContext,
  folders: SessionFolders,
  file: string,
  result: RepairResult,
): Promise<void> {
  const { atHot, atArchive } = folders;
  const zstPath = atArchive(zstNameFor(file));
  try {
    if (await fileExists(atHot(file))) {
      const decoded = decodeArchiveZst(await readExisting(zstPath), zstPath);
      if (sha256Hex(decoded) !== sha256Hex(await readExisting(atHot(file)))) {
        result.warnings.push(
          `conflict: ${file} is in the hot dir and as a DIFFERENT ${zstNameFor(file)} in the archive; touched nothing`,
        );
        return;
      }
      await fs.unlink(atArchive(zstNameFor(file)));
    } else {
      await inStagingFolder(context, folders, async (stagingDir) => {
        const staged = await stageDecompressed(zstPath, file, stagingDir);
        await commitStagedPlain(staged, atHot(file), zstPath);
      });
    }
    result.completed.push({ file, direction: "to-hot" });
  } catch (error) {
    const reason = isArchivedFileCorrupt(error)
      ? `ARCHIVED_FILE_CORRUPT (${error.check})`
      : ((error as NodeJS.ErrnoException).code ?? "decompress-failed");
    result.warnings.push(`could not complete ${file} -> hot: ${reason}; touched nothing`);
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// reindex
// ────────────────────────────────────────────────────────────────────────────────

/**
 * Rebuild shards from the archive dir itself.
 *
 * ⚠️ THIS IS ALSO THE MIGRATION, AND THAT IS THE POINT (formats §4.6). The one-off
 * left an archive with files and a manifest and NO index. The rebuild path has to
 * exist anyway for corruption recovery, so the first run simply runs it — ONE code
 * path, not a migration plus a recovery path.
 */
export async function reindexArchive(
  context: ArchiveContext,
  options: { month?: string; warnings?: string[] } = {},
): Promise<{ months: string[]; entries: number }> {
  const warnings = options.warnings ?? [];
  await assertOwnArchiveIndex(context.archiveDir);
  const files = await fs.readdir(context.archiveDir);
  const fileSets = claimArchiveFileSets(files);
  const fold = await foldArchiveManifest(context.archiveDir);

  const byShard = new Map<string, ArchiveIndexEntry[]>();
  for (const [safeId, fileSet] of fileSets) {
    const entry = await rebuildEntry(context, safeId, fileSet, fold);
    if (!entry) {
      continue;
    }
    const shardKey = shardKeyForArchivedAt(entry.archivedAt);
    if (options.month != null && shardKey !== options.month) {
      continue;
    }
    const bucket = byShard.get(shardKey);
    if (bucket) {
      bucket.push(entry);
    } else {
      byShard.set(shardKey, [entry]);
    }
  }

  await withArchiveIndexLock(context.archiveDir, async () => {
    for (const [shardKey, entries] of byShard) {
      // A full rebuild REPLACES the shard: remove-then-upsert is not enough,
      // because an entry that should no longer exist must not survive.
      await replaceShard(context, shardKey, entries, warnings);
    }
  });

  return {
    months: [...byShard.keys()],
    entries: [...byShard.values()].reduce((sum, entries) => sum + entries.length, 0),
  };
}

async function replaceShard(
  context: ArchiveContext,
  shardKey: string,
  entries: readonly ArchiveIndexEntry[],
  warnings: string[],
): Promise<void> {
  const existing = await readArchiveIndexShard(context.archiveDir, shardKey);
  if (existing.status === "ok") {
    await mutateArchiveIndexShard(
      context.archiveDir,
      shardKey,
      { remove: existing.shard.entries.map((entry) => entry.id), upsert: entries },
      context.at,
      (message) => warnings.push(message),
    );
    return;
  }
  await mutateArchiveIndexShard(
    context.archiveDir,
    shardKey,
    { upsert: entries },
    context.at,
    (message) => warnings.push(message),
  );
}

/**
 * ⚠️ `archivedAt` COMES FROM THE LAST `archive` ROW FOR THIS ID IN `MANIFEST.tsv`,
 * FALLING BACK TO THE RECORD FILE'S MTIME when the manifest has no row — the
 * pre-manifest era, or a file an operator hand-moved. WITHOUT THE FALLBACK THOSE
 * IDS SILENTLY VANISH FROM EVERY LIST: no `archivedAt` means no shard, and a
 * session sitting in the archive that no list can show is indistinguishable from
 * one that was lost.
 *
 * `rename(2)` preserves mtime, so the fallback is meaningful: a file that moved
 * into the archive still carries the mtime it had in the hot dir.
 */
function resolveArchivedAt(
  context: ArchiveContext,
  id: string,
  recordFile: string,
  stats: readonly { file: string; mtimeMs: number }[],
  fold: ManifestFold,
): string {
  const fromManifest = fold.lastArchivedAtById.get(id) ?? fold.lastByFile.get(recordFile)?.at;
  if (fromManifest != null && fromManifest.length > 0) {
    return fromManifest;
  }
  const mtimeMs = stats.find((stat) => stat.file === recordFile)?.mtimeMs ?? context.nowMs;
  return new Date(mtimeMs).toISOString();
}

function archivedNameFrom(row: ManifestFoldEntry | undefined): string | undefined {
  return row?.name ? row.name : undefined;
}

async function rebuildEntry(
  context: ArchiveContext,
  safeId: string,
  fileSet: readonly string[],
  fold: ManifestFold,
): Promise<ArchiveIndexEntry | undefined> {
  const recordFile = findRecordFile(safeId, fileSet);
  if (!recordFile) {
    // Orphan: no record to project, so no entry — same rule as a live run.
    return undefined;
  }
  const read = await readArchiveRecord(context.archiveDir, recordFile);
  if (read.status !== "ok") {
    return undefined;
  }
  const stats = await statFileSet(context.archiveDir, fileSet);
  const id = read.view.id ?? safeId;
  const manifestRow = fold.lastByFile.get(recordFile);

  return buildArchiveIndexEntry({
    ...projectIndexFields(read.view),
    // D3: the name captured at archive time — the seat may have been renamed or deleted since,
    // and the archived record has no name of its own. The manifest column is the only copy.
    name: archivedNameFrom(manifestRow),
    id,
    archivedAt: resolveArchivedAt(context, id, recordFile, stats, fold),
    reason: manifestRow?.reason ?? "unknown",
    wave: manifestRow?.wave ?? "reindex",
    files: stats.length,
    bytes: stats.reduce((sum, stat) => sum + stat.bytes, 0),
  });
}

/**
 * The record-derived half of a shard entry — shared by the live archive path and
 * the reindex path so the two cannot drift.
 *
 * ⚠️ A REBUILT SHARD MUST BE BYTE-IDENTICAL TO THE ONE THE LIVE RUN WROTE
 * (AC-11), which is only true if both sides project the same fields from the same
 * record. Two independent field lists is exactly how that silently stops holding.
 */
function projectIndexFields(view: ArchiveRecordView): Partial<ArchiveIndexEntry> {
  return {
    kind: view.kind,
    cwd: view.cwd,
    agentName: view.agentName,
    brick: view.brick,
    // ⚠️ FAITHFUL, INCLUDING FOR A NOT-CLOSED (T3) ENTRY: archive-in-place means
    // `closed` is whatever it was at archive time, so a T3 entry is archived with
    // `closed:false` and an EMPTY `closedAt`. That is what lets the UI badge it
    // distinctly and warn that restoring returns it open-but-ownerless.
    closed: view.closed,
    closedAt: view.closedAt,
    lastUsedAt: view.lastUsedAt ?? view.updatedAt ?? view.createdAt,
    createdAt: view.createdAt,
    // ⚠️ `lastSeq` IS AN EVENT SEQUENCE, NOT A MESSAGE COUNT — never label it as
    // one. There is deliberately no messageCount: producing one means reading every
    // <id>.messages.ndjson in full (1,668 files, multi-MB each) at archive time.
    lastSeq: view.lastSeq,
  };
}

export { archiveManifestPath, sessionArchiveDirFor };
