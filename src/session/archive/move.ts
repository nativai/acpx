import fs from "node:fs/promises";
import path from "node:path";
import { assertOwnFolders, inOwnFolder, NotOwnFileError } from "../packed/own-files.js";
import { withSessionIndexLock } from "../persistence/index-lock.js";
import { reconcileSessionIndex, writeSessionIndex } from "../persistence/index.js";
import { readSeatStore, seatFromStore } from "../persistence/seat-store.js";
import { deliveryBlockIn, deliveryFileNameFor } from "./delivery-file.js";
import { recordFileNameFor } from "./identity.js";
import type { ArchiveManifestRow, ArchiveManifestWriter } from "./manifest.js";
import { archiveIndexDir } from "./paths.js";
import { holdsStarredSeat, readArchiveRecord, type ArchiveRecordView } from "./record-view.js";

/**
 * The move primitives. Nothing here deletes, ever — `rename(2)` in both
 * directions. Deletion stays `acpx sessions prune`'s separate, explicitly-invoked
 * act with its own manifest.
 */

export class ArchiveRefusal extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ArchiveRefusal";
  }
}

/** A name inside one folder. For a held folder (`inHeldFolder`): a path through the open folder itself. */
export type At = (name: string) => string;

export const inDir =
  (dir: string): At =>
  (name) =>
    path.join(dir, name);

/** A message without the `/proc/self/fd` paths of held folders: their ordinary paths instead. */
export type Named = (text: string) => string;

/**
 * `inOwnFolder` for what moves files: whoever exchanges the folder meanwhile exchanges nothing for us, and no
 * error that leaves here carries the path of the open handle.
 */
export async function inHeldFolder<T>(
  dir: string,
  action: (at: At, named: Named) => Promise<T>,
): Promise<T> {
  return await inOwnFolder(dir, async (at) => {
    const held = new RegExp(`${at(".")}(?![0-9])`, "g");
    const named: Named = (text) => text.replace(held, () => dir);
    try {
      return await action(at, named);
    } catch (error) {
      if (error instanceof Error) {
        error.message = named(error.message);
      }
      throw error;
    }
  });
}

/** The two folders of one session, both held open. */
export type SessionFolders = { atHot: At; atArchive: At; named: Named };

/**
 * ⚠️ THE LOOK FOR NAMES AND THE MOVE OF A SESSION GO THROUGH THE SAME TWO OPEN FOLDERS (brick fb0c577c). Every
 * agent of the box can exchange `sessions` or `sessions-archive` for a link; by path, a `rename` then overwrites
 * a file of the same name wherever that link leads. Opened per session, so the next one after an exchange is
 * refused: `refused` gets the reason, and nothing of that session has moved.
 */
export async function inSessionFolders<T>(
  dirs: { hotDir: string; archiveDir: string },
  refused: (why: string) => T,
  action: (folders: SessionFolders) => Promise<T>,
): Promise<T> {
  let entered = false;
  try {
    return await inHeldFolder(dirs.hotDir, (atHot, namedHot) =>
      inHeldFolder(dirs.archiveDir, async (atArchive, namedArchive) => {
        entered = true;
        const named: Named = (text) => namedHot(namedArchive(text));
        return await action({ atHot, atArchive, named });
      }),
    );
  } catch (error) {
    // Renamed away and nothing put there yet: also not to be had.
    const gone = !entered && (error as NodeJS.ErrnoException).code === "ENOENT";
    if (error instanceof NotOwnFileError || gone) {
      return refused((error as Error).message);
    }
    throw error;
  }
}

/**
 * The archive and its index, each itself. Asked before a session file moves: a linked archive would take the
 * files elsewhere, and a linked index would leave a moved session without its entry.
 */
export async function assertOwnArchiveIndex(archiveDir: string): Promise<void> {
  await assertOwnFolders([archiveDir, archiveIndexDir(archiveDir)]).catch((error: unknown) => {
    throw error instanceof NotOwnFileError
      ? new ArchiveRefusal(error.message, "not-own-file")
      : error;
  });
}

/**
 * ⚠️ REFUSE THE RUN ON A DEVICE MISMATCH — DO NOT FALL BACK TO COPY-THEN-UNLINK.
 * `rename(2)` across devices fails `EXDEV`, and a copy fallback is not atomic and
 * doubles peak disk. A half-copied multi-MB transcript that a crash leaves behind
 * is exactly the state the write-ahead journal exists to make impossible.
 *
 * ⚠️ AND THE ARCHIVE FREES ZERO BYTES BECAUSE OF THIS RULE, BY CONSTRUCTION. On
 * devbox `~/.acpx`, `~/.acpx/sessions`, `~/.acpx/sessions-archive` and
 * `/workspace` are all device 2048 on ONE 133 GB PVC. Every move is a same-device
 * rename, so not one byte is reclaimed. "We archived 8.2 GB" reads as a disk win
 * and is not one — this feature bounds MEMORY AND CPU ONLY, and must never be
 * reported as if it did otherwise.
 */
export async function assertSameDevice(hotDir: string, archiveDir: string): Promise<void> {
  await assertOwnArchiveIndex(archiveDir);
  await fs.mkdir(archiveDir, { recursive: true });
  const [hot, archive] = await Promise.all([fs.stat(hotDir), fs.stat(archiveDir)]);
  if (hot.dev !== archive.dev) {
    throw new ArchiveRefusal(
      `archive dir ${archiveDir} (device ${archive.dev}) is not on the same filesystem as ${hotDir} (device ${hot.dev}) — rename(2) cannot cross devices and a copy fallback is not permitted`,
      "cross-device",
    );
  }
}

export type FileStat = { file: string; bytes: number; mtimeMs: number };

export async function statFileSet(dir: string, files: readonly string[]): Promise<FileStat[]> {
  const stats: FileStat[] = [];
  for (const file of files) {
    try {
      const stat = await fs.lstat(path.join(dir, file)); // a link is moved as it is, never followed
      stats.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Vanished between plan and apply. Not an error: the file is simply not
      // part of this move, and the no-clobber check below decides the rest.
    }
  }
  return stats;
}

/**
 * ⚠️ NO-CLOBBER, BOTH DIRECTIONS. An id whose files already exist at the
 * destination is SKIPPED, never overwritten. This is what makes a restore racing
 * the retention job safe even when the apply-time re-validation loses the race:
 * renames are atomic and the two directions move disjoint sets, so the worst
 * outcome is a PARTIAL move, which `--repair` folds back to a consistent side.
 */
export async function findClobbers(atDest: At, files: readonly string[]): Promise<string[]> {
  const clobbers: string[] = [];
  for (const file of files) {
    try {
      await fs.access(atDest(file));
      clobbers.push(file);
    } catch {
      // ENOENT is the happy path.
    }
  }
  return clobbers;
}

function isoOrEmpty(value: string | undefined): string {
  return value ?? "";
}

/**
 * Manifest columns 6-11, derived from the record ONCE per id rather than per row —
 * those columns are properties of the RECORD, and one id's rows must not be able
 * to disagree about them.
 *
 * ⚠️ EVERY READ HERE IS snake_case, VIA THE RECORD VIEW. Reading them off the
 * camelCase `SessionRecord` type produces six empty columns that typecheck, on
 * every row, forever — the failure this module's sibling `record-view.ts` exists
 * to prevent.
 */
function recordColumnsFor(
  view: ArchiveRecordView | undefined,
  seatName: string | undefined,
): Pick<ArchiveManifestRow, "closed" | "closedAt" | "lastUsedAt" | "kind" | "name" | "brick"> {
  if (!view) {
    // An orphan has no record: columns 6-11 are empty, by contract.
    return { closed: "", closedAt: "", lastUsedAt: "", kind: "", name: "", brick: "" };
  }
  return {
    closed: String(view.closed),
    closedAt: isoOrEmpty(view.closedAt),
    lastUsedAt: isoOrEmpty(view.lastUsedAt ?? view.updatedAt ?? view.createdAt),
    kind: isoOrEmpty(view.kind),
    // D3: the SEAT's display name, captured at archive time — the record has none.
    name: isoOrEmpty(seatName),
    brick: isoOrEmpty(view.brick),
  };
}

export function buildArchiveRows(
  writer: ArchiveManifestWriter,
  id: string,
  reason: string,
  view: ArchiveRecordView | undefined,
  seatName: string | undefined,
  stats: readonly FileStat[],
): ArchiveManifestRow[] {
  const recordColumns = recordColumnsFor(view, seatName);
  return stats.map((stat) => ({
    at: writer.at,
    wave: writer.wave,
    action: "archive" as const,
    id,
    reason,
    ...recordColumns,
    file: stat.file,
    // ⚠️ Taken BEFORE the rename — after it, the source is gone.
    bytes: stat.bytes,
    mtime: new Date(stat.mtimeMs).toISOString(),
  }));
}

export function buildRestoreRows(
  writer: ArchiveManifestWriter,
  id: string,
  stats: readonly FileStat[],
): ArchiveManifestRow[] {
  // On a restore row, `reason` is the literal `restore` and columns 6-11 are
  // empty (formats §3.2).
  return stats.map((stat) => ({
    at: writer.at,
    wave: writer.wave,
    action: "restore" as const,
    id,
    reason: "restore",
    closed: "",
    closedAt: "",
    lastUsedAt: "",
    kind: "",
    name: "",
    brick: "",
    file: stat.file,
    bytes: stat.bytes,
    mtime: new Date(stat.mtimeMs).toISOString(),
  }));
}

export type MoveOutcome =
  | { status: "moved"; files: string[]; bytes: number }
  | { status: "skipped"; reason: string; detail?: string };

/**
 * Move one id's file set, in the order formats §6 fixes.
 *
 * ⚠️ THE RECORD MOVES **LAST**, AND THAT IS LOAD-BEARING. While `<id>.json` is in
 * the hot dir the session is coherent to every reader; the instant it leaves, the
 * id is archived. There is never a window in which both directories hold a record
 * for the same id — which is what lets `--repair` resolve any crash point from the
 * filesystem alone, with no state to reconstruct.
 *
 * A crash mid-sidecar leaves the visible bad state (session listed, transcript
 * truncated) rather than the invisible one (a record pointing at sidecars that
 * moved out from under it).
 */
export async function moveFileSet(
  atFrom: At,
  atTo: At,
  safeId: string,
  files: readonly string[],
): Promise<{ moved: string[]; failed: { file: string; error: string }[] }> {
  const recordFile = recordFileNameFor(safeId);
  const sidecars = files.filter((file) => file !== recordFile);
  const record = files.filter((file) => file === recordFile);

  const moved: string[] = [];
  const failed: { file: string; error: string }[] = [];
  for (const file of [...sidecars, ...record]) {
    try {
      await fs.rename(atFrom(file), atTo(file));
      moved.push(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "rename-failed";
      if (code === "ENOENT") {
        // Already moved (a concurrent `--repair`, or a retry). Idempotent by
        // construction: the destination check is what decides, not this.
        continue;
      }
      failed.push({ file, error: code });
    }
  }
  return { moved, failed };
}

export type SessionMove = {
  moved: string[];
  failed: { file: string; error: string }[];
  /** Undelivered work turned up while the files moved: every file of the session must go back (`bringBack`). */
  undelivered?: string;
};

/**
 * Move a session WITH a record into the archive. atrium may write `<id>.delivery.json` at any moment, so the check that
 * counts is the one on what was really moved.
 *
 * ⚠️ THE ORDER IS THE GUARD: sidecars; the delivery file, judged right before its rename and again in the archive; the
 * record last. A delivery file in the hot dir AFTER that rename is a new one with a new message, so the hot dir is looked
 * at on both sides of the record's move. Moving the delivery file earlier only widens that window.
 */
export async function moveSessionToArchive(
  { atHot, atArchive }: SessionFolders,
  safeId: string,
  files: readonly string[],
): Promise<SessionMove> {
  const deliveryFile = deliveryFileNameFor(safeId);
  const recordFile = recordFileNameFor(safeId);
  const move: SessionMove = { moved: [], failed: [] };
  const take = async (some: readonly string[]): Promise<void> => {
    const step = await moveFileSet(atHot, atArchive, safeId, some);
    move.moved.push(...step.moved);
    move.failed.push(...step.failed);
  };

  await take(files.filter((file) => file !== deliveryFile && file !== recordFile));
  move.undelivered = await deliveryBlockIn(atHot("."), safeId);
  if (move.undelivered) {
    return move;
  }
  await take(files.filter((file) => file === deliveryFile));
  move.undelivered =
    (await deliveryBlockIn(atArchive("."), safeId)) ?? (await newDeliveryFileIn(atHot, safeId));
  if (move.undelivered) {
    return move;
  }
  await take(files.filter((file) => file === recordFile));
  move.undelivered = await newDeliveryFileIn(atHot, safeId);
  return move;
}

/** After the session's own delivery file has left, any other one is new: its content no longer matters, it needs its session. */
async function newDeliveryFileIn(atHot: At, safeId: string): Promise<string | undefined> {
  const block = await deliveryBlockIn(atHot("."), safeId);
  if (block) {
    return `${block}, written during the move`;
  }
  return (await findClobbers(atHot, [deliveryFileNameFor(safeId)])).length > 0
    ? "a delivery file was written during the move"
    : undefined;
}

export type ApplyRevalidation =
  | { ok: true; view: ArchiveRecordView | undefined; stats: FileStat[] }
  | { ok: false; reason: string; detail?: string };

/**
 * Re-validate ONE id against the LIVE filesystem, immediately before its renames.
 *
 * ⚠️ AGAINST THE LIVE RECORD, NOT AGAINST THE PLAN. This is the difference between
 * a safe run and one acting on a snapshot minutes old, and it is the primary
 * defence against a restore racing the retention job: a just-restored id has files
 * whose mtime is seconds old, so it reads as `touched-recently` here and is
 * skipped.
 *
 * ⚠️ HONEST BOUND ON WHAT THIS RE-READS: the record, the delivery files (by content),
 * and every file the plan named. It does NOT re-enumerate the directory per
 * id — that would be an O(hot-dir) readdir per id, ~9,000 entries × ~1,200 ids on
 * the measured corpus. The residual is a file with this id's prefix created after
 * the plan's scan and NOT named by the plan: it is not moved (so nothing is lost),
 * and it does not raise the touched-recently flag. The highest-value member of
 * that class — a delivery sidecar arriving mid-run — IS covered, by the explicit
 * re-read of the delivery files below and by `moveSessionToArchive`, which judges the
 * bytes it really moved.
 */
export async function revalidateBeforeApply(
  hotDir: string,
  safeId: string,
  files: readonly string[],
  hadRecord: boolean,
  quietMs: number,
  nowMs: number,
  /** ⚠️ The ORDINARY path of `hotDir`, when that one is a held folder: the seat store lies BESIDE it. */
  seatDir: string = hotDir,
): Promise<ApplyRevalidation> {
  const revalidatedRecord = hadRecord
    ? await revalidateRecord(hotDir, seatDir, safeId)
    : ({ ok: true, view: undefined } as const);
  if (!revalidatedRecord.ok) {
    return revalidatedRecord;
  }

  // ⚠️ GATED ON `hadRecord` — THE THIRD SITE OF THE SAME CARVE-OUT, AND THE ONE
  // THAT FAILS LATEST AND QUIETEST. The delivery family blocks T1-T3 and NEVER T4:
  // an orphan has no record, so nothing can ever deliver to it. Ungated, this line
  // lets an orphan be SELECTED by a correct plan and then silently skipped here at
  // apply time — so `--dry-run` reports it as archivable forever while no run ever
  // moves it. Measured against the rig: 3 of 3 `T4-ORPHAN-delivery-present`
  // fixtures (113 such ids in the real store) planned correctly and were dropped
  // at this line. Fixing the blocker and the liveness gate without this one leaves
  // the behaviour unchanged and the bug harder to see.
  const undelivered = hadRecord ? await deliveryBlockIn(hotDir, safeId) : undefined;
  if (undelivered) {
    return { ok: false, reason: "active-delivery-sidecar", detail: undelivered };
  }

  const view = revalidatedRecord.view;
  const stats = await statFileSet(hotDir, files);
  if (stats.length === 0) {
    return { ok: false, reason: "nothing-to-move" };
  }
  const newestMtimeMs = stats.reduce((max, stat) => Math.max(max, stat.mtimeMs), 0);
  if (nowMs - newestMtimeMs < quietMs) {
    return { ok: false, reason: "touched-recently" };
  }
  return { ok: true, view, stats };
}

async function revalidateRecord(
  hotDir: string,
  seatDir: string,
  safeId: string,
): Promise<{ ok: true; view: ArchiveRecordView } | { ok: false; reason: string; detail?: string }> {
  const read = await readArchiveRecord(hotDir, recordFileNameFor(safeId));
  if (read.status === "unreadable") {
    return { ok: false, reason: "record-unparseable", detail: read.detail };
  }
  if (read.status === "absent") {
    return { ok: false, reason: "record-vanished" };
  }
  if (read.view.hasTemplate) {
    return { ok: false, reason: "template" };
  }
  if (await favoriteBlocksArchival(seatDir, read.view)) {
    return { ok: false, reason: "favorite" };
  }
  return { ok: true, view: read.view };
}

/**
 * ⚠️ SEAT-AWARE, PER D-STAR (2026-09-30) — see `retention.ts`'s `recordBlockerFor`
 * for the FULL rationale (this is its APPLY-TIME twin, re-read fresh immediately
 * before the rename rather than from a plan taken minutes earlier, matching this
 * function's own "against the LIVE record, not the plan" discipline for every
 * other field it checks) — including why the LEGACY FALLBACK ARM below is
 * required and must not be deleted on the assumption every seat has migrated: a
 * first cut of this function consulted the seat alone and coerced a not-yet-
 * migrated seat to unstarred, silently unprotecting every currently-starred
 * record until the migration ran (caught by the L0, 2026-09-30T23:39Z, brick
 * `6adabe72`). The seat is authoritative ONLY once it can answer
 * (`seat.favorite !== undefined`); otherwise this falls back to the record's own
 * legacy `favorite`, at ANY holder state, exactly as before this block existed.
 *
 * `hotDir` doubles as the seat store's directory (`~/.acpx/sessions`) — the same
 * value `createContext` derives both from.
 */
async function favoriteBlocksArchival(hotDir: string, view: ArchiveRecordView): Promise<boolean> {
  const seat =
    view.seatId === undefined ? undefined : seatFromStore(await readSeatStore(hotDir), view.seatId);
  if (seat?.favorite !== undefined) {
    // Same rule as plan time: either the seat's `activeHolderId` or the record's
    // mirror naming this record protects it (`holdsStarredSeat`, brick `42ee6cb4`).
    return holdsStarredSeat(seat, view);
  }
  return view.favorite;
}

/**
 * THE GHOST-ROW FIX (formats §5, BRIEF §9.1). Run ONCE per run and once per
 * restore, after all renames — never per id.
 *
 * The one-off does not touch `index.json` at all and relies on acpx's next record
 * write to reconcile. That is why rows linger, and on an IDLE box — no record
 * writes at all — they linger INDEFINITELY, which is precisely the case today's
 * behaviour never heals.
 *
 * ⚠️ THIS IS `reconcileSessionIndex`'s DROP-WITHOUT-READ PATH: it is CALLED, not
 * reimplemented. It returns the reconciled index WITHOUT writing it (membership
 * changes normally persist via the caller's own index write), so the write here is
 * required, not redundant.
 *
 * ⚠️ AND THE ARCHIVER MUST NEVER WRITE ARCHIVED SESSIONS INTO `index.json` IN ANY
 * FORM. `readSessionIndex` rejects the ENTIRE index when any single entry fails
 * `parseIndexEntry`, so a novel entry shape there costs a full-store re-parse of
 * the hot dir — the exact cost this feature exists to remove.
 */
export async function reconcileHotIndex(hotDir: string): Promise<{ drift: boolean }> {
  return await withSessionIndexLock(hotDir, async () => {
    const { index, drift } = await reconcileSessionIndex(hotDir);
    if (drift) {
      await writeSessionIndex(hotDir, index);
    }
    return { drift };
  });
}
