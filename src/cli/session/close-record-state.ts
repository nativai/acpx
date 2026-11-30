import type { SessionCloseRecordState } from "./terminal-close.js";

/**
 * brick b10cf6a3 — THE ONE QUESTION A CLOSE'S EXIT CODE ANSWERS: did the record, read back after the write, say
 * `closed: true`? Only the boolean `true` counts — `false`, an absent key and a non-boolean raw value all mean the
 * session is NOT closed, and `read_failed` means nobody could verify it. ⚠️ A read-back that merely READS (status
 * `read`) is not a closed session: `applyCloseExitCode` once gated on `read_failed` alone, so `closed:false` exited 0.
 */
export function recordReadsClosed(state: SessionCloseRecordState): boolean {
  return state.status === "read" && state.closed.present && state.closed.value === true;
}
