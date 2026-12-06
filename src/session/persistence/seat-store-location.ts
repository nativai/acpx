import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sessionBaseDir } from "./session-base-dir.js";
import { CONTROL_DIR_NAME, controlStateDir, SEAT_STORE_FILE } from "./session-dir-files.js";

export { controlStateDir };

/**
 * WHERE THE SEAT STORE LIVES, and how a reader decides which file to believe (brick 201a9307).
 *
 * ## The move, and WHERE it lives
 *
 * The seat store is the authority for who holds each seat. Agent pods mount `~/.acpx` read-write, so a pod could take over any
 * seat by writing the store. A FILE overmount cannot follow temp + rename, so the store moves into a DIRECTORY that infra binds
 * READ-ONLY in agent pods: **`<acpx home>/control/`** (`~/.acpx/control/`, on disk `acpx-data/control`), a DIRECT CHILD of the
 * `~/.acpx` mount root, never deeper (conception 8dd840d6 §7.2, D8). Why it holds against renaming the path away on the
 * share (V7): the only ancestor on the share is the `~/.acpx` mount root, which is a mount point in a pod (EBUSY), and
 * `control/` is itself a read-only bind (EBUSY / EROFS). It holds ONLY if every read-write client of that volume carries the bind.
 * It must NOT be nested under `sessions/` (an ancestor a pod can rename).
 *
 * The store file is `control/seats.json`, its lock `seats.json.lock` and the stamp `.migrated-by-acpx` beside it. The directory
 * is generic: phase 2's per-session sidecars go to `control/sidecars/`, behind the same bind.
 *
 * Derivation: the sibling `control` of the sessions directory (`<acpx home>/sessions` → `<acpx home>/control`). For a sessions
 * directory not named `sessions` (tests), the sibling `<sessionDir>.control`, so every test's store is private.
 *
 * **Past the infra step:** in pod placement (`ACPX_OWNER_PLACEMENT=pod`) `control/` is provisioned by infra (created empty on the
 * control pod, read-only bind in agent pods) and acpx NEVER creates it: a seat write with it missing is a loud error
 * (`SEAT_STORE_CONTROL_DIR_MISSING`), so a pre-infra box can never get a pod-writable `control/` made by acpx. Elsewhere (dev
 * boxes, tests) it is created on demand.
 *
 * The legacy `~/.acpx/sessions/seats.json` becomes a TOMBSTONE at migration (below).
 *
 * ## The transition rules (a reader and a writer both follow them)
 *
 * The stamp has two phases. `migrating` is written first by the migration and by the first write on a fresh box; once the
 * store file exists and the legacy file has been tombstoned, the stamp is rewritten as `migrated`.
 *
 * 1. The store file exists AND the stamp is valid (either phase)  ⇒ it is THE store. Nothing else is read.
 * 2. The store file does NOT exist (ENOENT, and only ENOENT) AND the stamp is not `migrated` AND the legacy file is not a
 *    tombstone  ⇒ read the legacy file. This is the PRE-MIGRATION world only (no `control/` stamp yet, or a migration that
 *    crashed before it finished).
 * 3. **FAIL CLOSED, loudly (`SEAT_STORE_FAILED_CLOSED`):** the store file does not exist but the stamp says `migrated`, or
 *    the legacy file is a TOMBSTONE. After a migration the legacy file stays where an agent pod can write it, so an
 *    ENOENT of the store file (a pod without the read-only mount that renamed or removed `control/`; a transient NFS/ESTALE
 *    surfacing as ENOENT) must never fall back to it. The read answers `unreadable`; a write refuses.
 * 4. The store file exists WITHOUT a valid stamp  ⇒ REFUSED, loudly: `SEAT_STORE_UNSTAMPED_REFUSED`, and the legacy
 *    file is used (unless it is a tombstone, then rule 3). acpx writes the stamp before it creates the file.
 * 5. The store file is unreadable / malformed  ⇒ NEVER a fallback.
 *
 * ## The tombstone (migration step b)
 *
 * At migration the legacy `sessions/seats.json` is replaced by a TOMBSTONE: a JSON ARRAY holding one marker object
 * (`kind: "seat-store-tombstone"`). Every new reader refuses it (rule 3). An array is not a store to any parser, so a
 * PRE-UPDATE acpx or atrium that still reads that path sees a malformed store and refuses to write it, instead of splitting
 * the brain. The pre-migration bytes are kept under a name no reader reads, `sessions/seats.json.pre-control-<ts>-<hex>`
 * (rollback: copy it back over `sessions/seats.json`, stop the new code first; see ROLL-ORDER.md).
 *
 * ## What the stamp is, and what it is NOT
 *
 * `control/.migrated-by-acpx` — JSON `{ by: "acpx", ... }`, written by the control pod's first
 * seat write before the store file exists. **It is a belt, not a lock.** While the directory is
 * writable by an agent pod, an agent that reads this source can write the stamp too, so NO
 * in-code test can make a planted file unforgeable. The guarantee is the ORDER: infra creates
 * `control/` (empty) and mounts it read-only in agent pods BEFORE this code deploys, so no
 * agent pod could have planted anything. The stamp catches the cases the order does not: a file
 * left by an earlier agent-pod write, a copy restored from elsewhere, an operator mistake.
 */

/** The stamp's filename, inside the store directory. */
export const SEAT_STORE_STAMP_FILE = ".migrated-by-acpx";

/** Greppable token on the loud refusal line (stderr), for a person or L4. */
export const SEAT_STORE_UNSTAMPED_TOKEN = "SEAT_STORE_UNSTAMPED_REFUSED";

/** Greppable token on the loud FAIL-CLOSED line (stderr): the store is missing after migration, or the legacy file is a tombstone. */
export const SEAT_STORE_FAILED_CLOSED_TOKEN = "SEAT_STORE_FAILED_CLOSED";

/** Greppable token when the tombstone / stamp-upgrade step of a migration failed (it is retried by the next seat write). */
export const SEAT_STORE_FINISH_FAILED_TOKEN = "SEAT_STORE_MIGRATION_FINISH_FAILED";

/** Greppable token on the loud line when pod placement has no provisioned `control/`. */
export const SEAT_STORE_CONTROL_DIR_MISSING_TOKEN = "SEAT_STORE_CONTROL_DIR_MISSING";

/** Pod placement: `control/` is provisioned by infra and acpx does not create it. */
export function controlDirIsProvisioned(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ACPX_OWNER_PLACEMENT === "pod";
}

/** The store file — `<acpx home>/control/seats.json`. */
export function seatStorePath(sessionDir: string): string {
  return path.join(controlStateDir(sessionDir), SEAT_STORE_FILE);
}

/** The sessions directory a store path belongs to, for messages that name the records beside it (inverse of the derivation). */
export function sessionDirOfSeatStorePath(storePath: string): string {
  const dir = path.dirname(storePath);
  if (path.basename(dir) === CONTROL_DIR_NAME) {
    return path.join(path.dirname(dir), "sessions");
  }
  if (dir.endsWith(`.${CONTROL_DIR_NAME}`)) {
    return dir.slice(0, -`.${CONTROL_DIR_NAME}`.length);
  }
  return sessionBaseDir();
}

/** The pre-move file — `<sessionDir>/seats.json`. Read as a fallback and as the migration source only. */
export function legacySeatStorePath(sessionDir: string): string {
  return path.join(sessionDir, SEAT_STORE_FILE);
}

/** The legacy lock — used by seat writes only while the box is PRE-INIT in pod placement (before `acpx seats control-init`). */
export function legacySeatStoreLockPath(sessionDir: string): string {
  return `${legacySeatStorePath(sessionDir)}.lock`;
}

export function seatStoreStampPath(sessionDir: string): string {
  return path.join(controlStateDir(sessionDir), SEAT_STORE_STAMP_FILE);
}

export type SeatStoreStampPhase = "migrating" | "migrated";

/** What the stamp holds. Anything that does not parse to `by: "acpx"` is not a stamp. A stamp with no `phase` reads as `migrated`. */
export function seatStoreStampPayload(phase: SeatStoreStampPhase = "migrated"): string {
  return `${JSON.stringify({
    by: "acpx",
    kind: "seat-store-stamp",
    version: 1,
    phase,
    writtenAt: new Date().toISOString(),
    pid: process.pid,
    host: os.hostname(),
  })}\n`;
}

export function isSeatStoreStamp(payload: string): boolean {
  try {
    const parsed = JSON.parse(payload) as {
      by?: unknown;
      kind?: unknown;
    } | null;
    return parsed?.by === "acpx" && parsed.kind === "seat-store-stamp";
  } catch {
    return false;
  }
}

export type SeatStoreStampState = SeatStoreStampPhase | "absent" | "invalid" | "error";

export function seatStoreStampStateOf(payload: string): SeatStoreStampState {
  if (!isSeatStoreStamp(payload)) {
    return "invalid";
  }
  const phase = (JSON.parse(payload) as { phase?: unknown }).phase;
  return phase === "migrating" ? "migrating" : "migrated";
}

/** The tombstone that replaces the legacy file at migration. A JSON ARRAY, so no store parser accepts it. */
export function seatStoreTombstonePayload(rollbackCopy: string | null): string {
  return `${JSON.stringify([
    {
      kind: "seat-store-tombstone",
      by: "acpx",
      version: 1,
      movedTo: `${CONTROL_DIR_NAME}/${SEAT_STORE_FILE}`,
      rollbackCopy,
      writtenAt: new Date().toISOString(),
      note: "The seat store moved. This file is NOT a store and is refused by every reader.",
    },
  ])}\n`;
}

export function isSeatStoreTombstone(payload: string): boolean {
  try {
    const parsed = JSON.parse(payload) as unknown;
    return (
      Array.isArray(parsed) &&
      (parsed[0] as { kind?: unknown } | undefined)?.kind === "seat-store-tombstone"
    );
  } catch {
    return false;
  }
}

/**
 * Which file a read should go to.
 *  - `store`            the stamped store file (also when it exists but cannot be stat-ed for another reason
 *                       than ENOENT: the read reports it unreadable, never falls back — rule 5).
 *  - `legacy-fallback`  the PRE-MIGRATION world: no store file, stamp not `migrated`, legacy not a tombstone (rule 2).
 *  - `legacy-refused`   the store file exists without a valid stamp, legacy is not a tombstone (rule 4).
 *  - `closed`           rule 3: nothing is trusted. `file` is the store file (which does not exist); a reader that
 *                       reads it sees ENOENT and must treat it as unreadable, never as an empty store.
 */
export type SeatStoreLocationKind = "store" | "legacy-fallback" | "legacy-refused" | "closed";

export type SeatStoreLocation = {
  readonly kind: SeatStoreLocationKind;
  /** The file to read: the store file for `store` and `closed`, the legacy file otherwise. */
  readonly file: string;
};

const warnedRefusals = new Set<string>();
const lastClosedWarning = new Map<string, number>();
const CLOSED_WARNING_EVERY_MS = 60_000;

export function warnSeatStoreUnstamped(sessionDir: string): void {
  const file = seatStorePath(sessionDir);
  if (warnedRefusals.has(file)) {
    return;
  }
  warnedRefusals.add(file);
  process.stderr.write(
    `[acpx] ERROR ${SEAT_STORE_UNSTAMPED_TOKEN}: ${file} exists but ${SEAT_STORE_STAMP_FILE} is missing or ` +
      `invalid beside it, so acpx did not write it. It is NOT used; the legacy ${legacySeatStorePath(sessionDir)} ` +
      `is read and written instead until an operator removes the unrecognised file (or confirms it and stamps it).\n`,
  );
}

/** Loud, and repeated (at most once a minute per store): the box is routing without its seat store. */
export function warnSeatStoreClosed(sessionDir: string, reason: string): void {
  const file = seatStorePath(sessionDir);
  const now = Date.now();
  const last = lastClosedWarning.get(file);
  if (last !== undefined && now - last < CLOSED_WARNING_EVERY_MS) {
    return;
  }
  lastClosedWarning.set(file, now);
  process.stderr.write(
    `[acpx] ERROR ${SEAT_STORE_FAILED_CLOSED_TOKEN}: ${reason}. The seat store ${file} is treated as UNREADABLE: ` +
      `the legacy ${legacySeatStorePath(sessionDir)} is NOT consulted (an agent pod can write it). ` +
      `Restore ${file}, or follow the rollback in the roll order; check that every pod template carries the read-only ` +
      `control-state mount.\n`,
  );
}

/** Test seam: forget which refusals were already announced in this process. */
export function resetSeatStoreRefusalWarnings(): void {
  warnedRefusals.clear();
  lastClosedWarning.clear();
}

export const CLOSED_AFTER_MIGRATION =
  "the store file is missing but the migration stamp says it was migrated";
export const CLOSED_BY_TOMBSTONE =
  "the store file is missing and the legacy file is a migration tombstone";
export const CLOSED_STAMP_UNREADABLE = "the migration stamp could not be read";
export const CLOSED_HARDLINK =
  "SEAT_STORE_HARDLINK_REFUSED: the store file has more than one hard link (st_nlink != 1), so it may share an inode with a file an agent can write";
export const CLOSED_NOT_REGULAR =
  "SEAT_STORE_NOT_REGULAR_REFUSED: the store path is a symbolic link or not a regular file";
export const CLOSED_CONTROL_SYMLINK =
  "SEAT_STORE_NOT_REGULAR_REFUSED: the control directory is a symbolic link, not a real directory";

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

const TOMBSTONE_PEEK_BYTES = 4096;

export async function seatStoreStampState(sessionDir: string): Promise<SeatStoreStampState> {
  try {
    return seatStoreStampStateOf(await fs.readFile(seatStoreStampPath(sessionDir), "utf8"));
  } catch (error) {
    return isEnoent(error) ? "absent" : "error";
  }
}

export function seatStoreStampStateSync(sessionDir: string): SeatStoreStampState {
  try {
    return seatStoreStampStateOf(fsSync.readFileSync(seatStoreStampPath(sessionDir), "utf8"));
  } catch (error) {
    return isEnoent(error) ? "absent" : "error";
  }
}

/** Is the legacy file a tombstone? Peeks at the head only (the real legacy store can be ~1 MB); a tombstone is small. */
export async function legacyIsTombstone(sessionDir: string): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(
      legacySeatStorePath(sessionDir),
      fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK,
    );
    const buffer = Buffer.alloc(TOMBSTONE_PEEK_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TOMBSTONE_PEEK_BYTES, 0);
    return (
      bytesRead < TOMBSTONE_PEEK_BYTES &&
      isSeatStoreTombstone(buffer.toString("utf8", 0, bytesRead))
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function legacyIsTombstoneSync(sessionDir: string): boolean {
  let fd: number | undefined;
  try {
    fd = fsSync.openSync(
      legacySeatStorePath(sessionDir),
      fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK,
    );
    const buffer = Buffer.alloc(TOMBSTONE_PEEK_BYTES);
    const bytesRead = fsSync.readSync(fd, buffer, 0, TOMBSTONE_PEEK_BYTES, 0);
    return (
      bytesRead < TOMBSTONE_PEEK_BYTES &&
      isSeatStoreTombstone(buffer.toString("utf8", 0, bytesRead))
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function problemOfControlDir(st: fsSync.Stats | undefined): string | undefined {
  return st?.isSymbolicLink() ? CLOSED_CONTROL_SYMLINK : undefined;
}

function problemOfStoreFile(st: fsSync.Stats | undefined): string | undefined {
  if (st === undefined) {
    return undefined;
  }
  if (!st.isFile()) {
    return CLOSED_NOT_REGULAR;
  }
  return st.nlink === 1 ? undefined : CLOSED_HARDLINK;
}

async function lstatOrUndefined(file: string): Promise<fsSync.Stats | undefined> {
  try {
    return await fs.lstat(file);
  } catch {
    return undefined;
  }
}

function lstatOrUndefinedSync(file: string): fsSync.Stats | undefined {
  try {
    return fsSync.lstatSync(file);
  } catch {
    return undefined;
  }
}

/**
 * What is wrong with the control directory or the store file ITSELF, once a stamp says acpx owns them (condition 4 and the
 * symlink rule): a symlinked control directory, a store path that is a symlink or not a regular file, or a store file with
 * `st_nlink != 1`. A hard link can carry agent-writable content into `control/` (an agent can `ln` the legacy file today, and
 * a write through its other name would change the store until the next temp + rename replaces the inode); the read-only bind
 * cannot stop that. Never a fallback: the read answers `unreadable`, loudly.
 */
export async function seatStoreFileProblem(sessionDir: string): Promise<string | undefined> {
  return (
    problemOfControlDir(await lstatOrUndefined(controlStateDir(sessionDir))) ??
    problemOfStoreFile(await lstatOrUndefined(seatStorePath(sessionDir)))
  );
}

export function seatStoreFileProblemSync(sessionDir: string): string | undefined {
  return (
    problemOfControlDir(lstatOrUndefinedSync(controlStateDir(sessionDir))) ??
    problemOfStoreFile(lstatOrUndefinedSync(seatStorePath(sessionDir)))
  );
}

export const CLOSED_NO_TOMBSTONE =
  "the stamp says migrated but the legacy file is not the migration tombstone (a stamp planted before init, or the tombstone was overwritten)";

/** Everything a reader knows when it decides which file to believe. */
export type LocationFacts = {
  readonly storeExists: boolean;
  readonly stamp: SeatStoreStampState;
  /** The legacy `sessions/seats.json` is the tombstone control wrote at migration. */
  readonly tombstoned: boolean;
  /** Pod placement: pods may have planted `control/`, so ONLY a tombstone (written by control, in `sessions/`) proves init. */
  readonly strict: boolean;
  /** The control directory or the store file is a symlink, not a regular file, or has st_nlink != 1. */
  readonly problem: string | undefined;
};

export type LocationDecision =
  | { readonly kind: "store" | "legacy-fallback" | "legacy-refused" }
  | { readonly kind: "closed"; readonly reason: string };

const decided = (kind: "store" | "legacy-fallback" | "legacy-refused"): LocationDecision => ({
  kind,
});
const refused = (reason: string): LocationDecision => ({ kind: "closed", reason });

/** STRICT (pod placement): the stamp alone proves nothing. An initialised box has the tombstone AND a valid stamp AND the store
 * file; a stamp or a `control/seats.json` planted before the read-only bind never satisfies it. */
function decideStrict(f: LocationFacts): LocationDecision {
  if (f.stamp === "migrated") {
    return strictAfterInit(f, CLOSED_NO_TOMBSTONE, CLOSED_AFTER_MIGRATION);
  }
  if (f.stamp === "migrating") {
    return f.tombstoned
      ? strictAfterInit(f, CLOSED_NO_TOMBSTONE, CLOSED_BY_TOMBSTONE)
      : decided("legacy-fallback");
  }
  if (f.tombstoned) {
    return refused(CLOSED_BY_TOMBSTONE);
  }
  return decided(f.storeExists ? "legacy-refused" : "legacy-fallback");
}

/** Past the point where the stamp claims an init: the tombstone AND the store file must both be there. */
function strictAfterInit(f: LocationFacts, noTombstone: string, noStore: string): LocationDecision {
  if (!f.tombstoned) {
    return refused(noTombstone);
  }
  return f.storeExists ? decided("store") : refused(noStore);
}

/** LENIENT (a dev box or a test — no pod can plant): the stamp is the proof, and the first write initialises inline. */
function decideLenient(f: LocationFacts): LocationDecision {
  const stamped = f.stamp === "migrated" || f.stamp === "migrating";
  if (f.storeExists) {
    if (stamped) {
      return decided("store");
    }
    return f.tombstoned ? refused(CLOSED_BY_TOMBSTONE) : decided("legacy-refused");
  }
  if (f.stamp === "migrated") {
    return refused(CLOSED_AFTER_MIGRATION);
  }
  return f.tombstoned ? refused(CLOSED_BY_TOMBSTONE) : decided("legacy-fallback");
}

/** THE decision, pure. Both locators and acpx's own reader go through it. */
export function decideSeatStoreLocation(f: LocationFacts): LocationDecision {
  if (f.stamp === "error") {
    return refused(CLOSED_STAMP_UNREADABLE);
  }
  const owned = f.stamp === "migrated" || f.stamp === "migrating";
  if (owned && f.problem !== undefined) {
    return refused(f.problem);
  }
  return f.strict ? decideStrict(f) : decideLenient(f);
}

/** Apply a decision: the warnings, and the `SeatStoreLocation` a caller reads from. */
export function locationOf(sessionDir: string, decision: LocationDecision): SeatStoreLocation {
  if (decision.kind === "closed") {
    warnSeatStoreClosed(sessionDir, decision.reason);
    return { kind: "closed", file: seatStorePath(sessionDir) };
  }
  if (decision.kind === "store") {
    return { kind: "store", file: seatStorePath(sessionDir) };
  }
  if (decision.kind === "legacy-refused") {
    warnSeatStoreUnstamped(sessionDir);
  }
  return { kind: decision.kind, file: legacySeatStorePath(sessionDir) };
}

export async function locateSeatStore(sessionDir: string): Promise<SeatStoreLocation> {
  const store = seatStorePath(sessionDir);
  let storeExists = true;
  try {
    await fs.stat(store);
  } catch (error) {
    if (!isEnoent(error)) {
      return { kind: "store", file: store };
    }
    storeExists = false;
  }
  const stamp = await seatStoreStampState(sessionDir);
  const owned = stamp === "migrated" || stamp === "migrating";
  return locationOf(
    sessionDir,
    decideSeatStoreLocation({
      storeExists,
      stamp,
      tombstoned: await legacyIsTombstone(sessionDir),
      strict: controlDirIsProvisioned(),
      problem: owned ? await seatStoreFileProblem(sessionDir) : undefined,
    }),
  );
}

/** The synchronous twin, for the call sites that cannot await (`pod/own-target.ts`). Same rules. */
export function locateSeatStoreSync(sessionDir: string): SeatStoreLocation {
  const store = seatStorePath(sessionDir);
  let storeExists = true;
  try {
    fsSync.statSync(store);
  } catch (error) {
    if (!isEnoent(error)) {
      return { kind: "store", file: store };
    }
    storeExists = false;
  }
  const stamp = seatStoreStampStateSync(sessionDir);
  const owned = stamp === "migrated" || stamp === "migrating";
  return locationOf(
    sessionDir,
    decideSeatStoreLocation({
      storeExists,
      stamp,
      tombstoned: legacyIsTombstoneSync(sessionDir),
      strict: controlDirIsProvisioned(),
      problem: owned ? seatStoreFileProblemSync(sessionDir) : undefined,
    }),
  );
}
