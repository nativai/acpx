import { randomUUID } from "node:crypto";
import { formatErrorMessage } from "../../acp/error-normalization.js";
import { textPrompt } from "../../prompt-content.js";
import { composeForkCompactionPrompt } from "../../session/fork-compaction.js";
import { resolveSessionRecord, writeSessionRecord } from "../../session/persistence.js";
import type { SessionRecord } from "../../types.js";
import type { QueueTask } from "../queue/ipc-server.js";

/** Takes the text off `record`, when a compaction is due and the session is open. */
function takeDueText(record: SessionRecord): string | undefined {
  const compaction = record.acpx?.fork_compaction;
  if (compaction?.due !== true || record.closed === true) {
    return undefined;
  }
  delete record.acpx?.fork_compaction;
  return compaction.keep;
}

/**
 * The turn a `sessions copy --compact` fork gives itself (brick 5d9051df): asked by its queue owner at start and
 * after every turn, before the next queued prompt is taken. Undefined = nothing is due.
 *
 * ⚠️ THE FIELD IS REMOVED HERE, BEFORE THE TURN RUNS, and a removal that cannot be saved means no compaction:
 * otherwise an owner that dies in the middle would compact the fork a second time.
 *
 * The task has no message id, because no message stands behind it: nothing in atrium waits for its delivery.
 */
export async function takeDueForkCompaction(sessionId: string): Promise<QueueTask | undefined> {
  try {
    const record = await resolveSessionRecord(sessionId);
    const keep = takeDueText(record);
    if (keep === undefined) {
      return undefined;
    }
    await writeSessionRecord(record);
    const message = composeForkCompactionPrompt(record, keep);
    process.stderr.write(
      `[acpx] fork ${sessionId}: first turn over, compacting its copied memory\n`,
    );
    return {
      requestId: randomUUID(),
      message,
      prompt: textPrompt(message),
      bareCommand: true,
      permissionMode: record.acpx?.owner_options?.permission_mode ?? "approve-reads",
      waitForCompletion: false,
      enqueuedAt: Date.now(),
      send: () => {},
      close: () => {},
    };
  } catch (error) {
    process.stderr.write(
      `[acpx] fork ${sessionId}: the compaction after its first turn was not started: ${formatErrorMessage(error)}\n`,
    );
    return undefined;
  }
}
