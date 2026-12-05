import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CONTROL_DIR, SEAT_STORE_FILE } from "./session-dir-files.js";

/**
 * WHERE THE SEAT STORE LIVES, and how a reader decides which file to believe (brick 201a9307).
 *
 * ## The move
 *
 * The directory has a GENERIC name, `control/` — not `seat-store/` — on purpose: it is the CONTROL-OWNED, agent-pod-read-only
 * directory under `sessions/`. The seat store and its lock are its first tenants; the per-session delivery sidecars that a pod
 * can forge today (`.delivery.json` and its siblings) are meant to follow, so infra needs ONE read-only mount, not two.
 *
 * `~/.acpx/sessions/seats.json` (the LEGACY file) became `~/.acpx/sessions/control/seats.json`
 * (the STORE FILE), with its lock `seats.json.lock` in the same directory. Reason: agent pods mount
 * `~/.acpx` read-write and could take over any seat by writing the store directly. Every seat write
 * is temp + rename, which a single-FILE read-only mount cannot follow (it pins the inode that
 * existed at pod start), so infra mounts the DIRECTORY read-only in agent pods instead. The control
 * pod keeps the directory read-write.
 *
 * ## The transition rules (a reader and a writer both follow them)
 *
 * 1. The store file exists AND carries the stamp  ⇒ it is THE store. Nothing else is read.
 * 2. The store file does NOT exist (ENOENT, and only ENOENT)  ⇒ read the legacy file instead. A box
 *    that has not yet taken its first seat write after the deploy has its data only there.
 * 3. The store file exists WITHOUT the stamp  ⇒ REFUSED, loudly: it is read as if absent (the legacy
 *    file is used) and `SEAT_STORE_UNSTAMPED_REFUSED` goes to stderr. Acpx writes the stamp before
 *    it creates the file, so an unstamped file is one that acpx did not create: planted.
 * 4. The store file is unreadable / malformed  ⇒ NEVER a fallback. It is the store and it is
 *    broken; reading the legacy file would hand control to a file an agent pod can still write.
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

/** The store file — `<sessionDir>/control/seats.json`. */
export function seatStorePath(sessionDir: string): string {
  return path.join(sessionDir, CONTROL_DIR, SEAT_STORE_FILE);
}

/** The sessions directory a store path belongs to — the store file's directory, one level up when the file sits in
 * `control/` (callers that hold only a `SeatStore.storePath` and want the records beside it). */
export function sessionDirOfSeatStorePath(storePath: string): string {
  const dir = path.dirname(storePath);
  return path.basename(dir) === CONTROL_DIR ? path.dirname(dir) : dir;
}

/** The pre-move file — `<sessionDir>/seats.json`. Read as a fallback and as the migration source only. */
export function legacySeatStorePath(sessionDir: string): string {
  return path.join(sessionDir, SEAT_STORE_FILE);
}

export function seatStoreStampPath(sessionDir: string): string {
  return path.join(sessionDir, CONTROL_DIR, SEAT_STORE_STAMP_FILE);
}

/** What the stamp holds. Anything that does not parse to `by: "acpx"` is not a stamp. */
export function seatStoreStampPayload(): string {
  return `${JSON.stringify({
    by: "acpx",
    kind: "seat-store-stamp",
    version: 1,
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

/**
 * Which file a read should go to.
 *  - `store`            the stamped store file (also when it exists but cannot be stat-ed for another reason
 *                       than ENOENT: the read reports it unreadable, never falls back — rule 4).
 *  - `legacy-fallback`  the store file does not exist — the legacy file is read (rule 2). A WRITE here migrates.
 *  - `legacy-refused`   the store file exists without a valid stamp (rule 3).
 */
export type SeatStoreLocationKind = "store" | "legacy-fallback" | "legacy-refused";

export type SeatStoreLocation = {
  readonly kind: SeatStoreLocationKind;
  /** The file to read: the store file for `store`, the legacy file otherwise. */
  readonly file: string;
};

/** Is the store file's stamp present and acpx's? Warns (once per process) when it is not — the caller then refuses the file. */
export async function seatStoreIsStamped(sessionDir: string): Promise<boolean> {
  let stamp: string;
  try {
    stamp = await fs.readFile(seatStoreStampPath(sessionDir), "utf8");
  } catch {
    stamp = "";
  }
  if (!isSeatStoreStamp(stamp)) {
    warnRefused(sessionDir);
    return false;
  }
  return true;
}

const warnedRefusals = new Set<string>();

function warnRefused(sessionDir: string): void {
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

/** Test seam: forget which refusals were already announced in this process. */
export function resetSeatStoreRefusalWarnings(): void {
  warnedRefusals.clear();
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export async function locateSeatStore(sessionDir: string): Promise<SeatStoreLocation> {
  const store = seatStorePath(sessionDir);
  try {
    await fs.stat(store);
  } catch (error) {
    return isEnoent(error)
      ? { kind: "legacy-fallback", file: legacySeatStorePath(sessionDir) }
      : { kind: "store", file: store };
  }
  let stamp: string;
  try {
    stamp = await fs.readFile(seatStoreStampPath(sessionDir), "utf8");
  } catch {
    stamp = "";
  }
  if (!isSeatStoreStamp(stamp)) {
    warnRefused(sessionDir);
    return { kind: "legacy-refused", file: legacySeatStorePath(sessionDir) };
  }
  return { kind: "store", file: store };
}

/** The synchronous twin, for the call sites that cannot await (`pod/own-target.ts`). Same rules. */
export function locateSeatStoreSync(sessionDir: string): SeatStoreLocation {
  const store = seatStorePath(sessionDir);
  try {
    fsSync.statSync(store);
  } catch (error) {
    return isEnoent(error)
      ? { kind: "legacy-fallback", file: legacySeatStorePath(sessionDir) }
      : { kind: "store", file: store };
  }
  let stamp: string;
  try {
    stamp = fsSync.readFileSync(seatStoreStampPath(sessionDir), "utf8");
  } catch {
    stamp = "";
  }
  if (!isSeatStoreStamp(stamp)) {
    warnRefused(sessionDir);
    return { kind: "legacy-refused", file: legacySeatStorePath(sessionDir) };
  }
  return { kind: "store", file: store };
}
