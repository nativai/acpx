import fs from "node:fs";
import path from "node:path";
import type { AdmissionBusyLeg } from "./pod-refusal.js";

/**
 * brick 9c316c74 F4, second half — the leg of a pod-plane `admission_busy` must be recoverable from the box's own log
 * AFTER the call. The JSON `detail` is printed only under `--format json`, and atrium delivers with a text-mode prompt,
 * so on atrium's path nothing printed names it; atrium logs only the reason. So every such refusal also appends ONE JSON
 * line to `routed-calls.log` — the file the dispatched calls already use (`routed-call.ts` `appendDroppedStderr`) — on
 * the pod's own home disk, not NFS.
 *
 * Best effort and silent: a log that cannot be written never changes the refusal, its exit code or what it prints.
 */

/** `dirname(ROUTED_PAYLOAD_DIR)/routed-calls.log`, written out so this module imports nothing heavy. */
export const ROUTED_CALLS_LOG_FILE = "/home/node/.acpx/routed-calls.log";

/**
 * Where the box's log is. Under `node --test` (`NODE_TEST_CONTEXT`) it is ONLY the file a row names in
 * `ACPX_ROUTED_CALLS_LOG` — no row writes to the real home by accident; `undefined` means "write nothing".
 */
export function routedCallsLogFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.NODE_TEST_CONTEXT !== undefined) {
    return env.ACPX_ROUTED_CALLS_LOG?.trim() || undefined;
  }
  return ROUTED_CALLS_LOG_FILE;
}

export type AdmissionBusyLogEntry = {
  readonly leg: AdmissionBusyLeg;
  /** What was being asked: the routed command's verb, `capacity admit-wake`, `capacity --need`. */
  readonly verb: string;
  readonly key?: string;
  readonly sessionId?: string;
};

/** One line: `{at, outcome:"refused", reason:"admission_busy", detail:<leg>, verb, key?, session_id?}`. */
export function appendAdmissionBusyLine(
  file: string | undefined,
  entry: AdmissionBusyLogEntry,
): void {
  if (file === undefined) {
    return;
  }
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      outcome: "refused",
      reason: "admission_busy",
      detail: entry.leg,
      verb: entry.verb,
      ...(entry.key === undefined ? {} : { key: entry.key }),
      ...(entry.sessionId === undefined || entry.sessionId === ""
        ? {}
        : { session_id: entry.sessionId }),
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {
    // A log that cannot be written must not change the refusal.
  }
}
