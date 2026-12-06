import fsSync from "node:fs";
import path from "node:path";
import {
  legacySeatStorePath,
  seatStorePath,
  seatStoreStampPath,
  seatStoreStampPayload,
  seatStoreTombstonePayload,
} from "../src/session/persistence/seat-store-location.js";

/**
 * The seat store's PATH in a test, in one place (brick 201a9307): `<acpx home>/control/seats.json`,
 * not the pre-move `<sessionsDir>/seats.json`. A test that hard-codes either spelling breaks the next time the
 * store moves — and 41 files did.
 */

/** Where acpx reads and writes the store file. A pure path: nothing is created. */
export function seatStoreFileIn(sessionsDir: string): string {
  return seatStorePath(sessionsDir);
}

/** The pre-move file — a fallback READ source, and the migration's source. */
export function legacySeatStoreFileIn(sessionsDir: string): string {
  return legacySeatStorePath(sessionsDir);
}

/**
 * The store file's path, ready to be PLANTED: creates `control/` and the acpx stamp beside it, and returns the
 * file's path. A file at the store path without the stamp is refused by the reader (`seat-store-location.ts`
 * rule 3), so a test that plants a store through plain `fs.writeFile(seatStoreFileIn(..))` would test the refusal
 * instead of what it means to. The file itself is left to the caller (it may be a FIFO, a symlink, malformed).
 */
export function stampedSeatStoreFileIn(sessionsDir: string): string {
  fsSync.mkdirSync(path.dirname(seatStorePath(sessionsDir)), {
    recursive: true,
  });
  fsSync.writeFileSync(seatStoreStampPath(sessionsDir), seatStoreStampPayload("migrating"), "utf8");
  return seatStorePath(sessionsDir);
}

/**
 * Like {@link stampedSeatStoreFileIn} but for a store that is a SETTLED, finished migration: the stamp says `migrated`, so
 * the next seat write owes no closing steps (no tombstone, no stamp rewrite) and a missing file would fail closed. Use it when
 * the test counts the I/O of a write, or plants the store file itself and wants the post-migration rules.
 */
export function settledSeatStoreFileIn(sessionsDir: string): string {
  fsSync.mkdirSync(path.dirname(seatStorePath(sessionsDir)), { recursive: true });
  fsSync.writeFileSync(seatStoreStampPath(sessionsDir), seatStoreStampPayload("migrated"), "utf8");
  // a finished init also left the tombstone where the legacy file was
  fsSync.mkdirSync(sessionsDir, { recursive: true });
  fsSync.writeFileSync(legacySeatStorePath(sessionsDir), seatStoreTombstonePayload(null), "utf8");
  return seatStorePath(sessionsDir);
}
