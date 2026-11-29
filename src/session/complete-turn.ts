import type { SessionRecord } from "../types.js";
import { getLoggedMessageCount } from "./messages-log-bookkeeping.js";

/**
 * Brick 2def626e (W6 §5b) — WHERE THE LAST COMPLETE TURN ENDS, recorded when a turn completes.
 *
 * ⚠️ THE ENTRIES CANNOT TELL A COMPLETE TURN FROM A RUNNING ONE. An Agent entry carries no completion flag, and a
 * steer's User entry looks exactly like a turn's own prompt. Worse, a steer makes the owner LOG the running
 * turn's first Agent entry (`writeMemberRows` → `logThrough`), so "the last logged Agent entry" is not a turn end
 * either: a copy cut there inherited the running turn's prompt and its partial reply. So the end is stamped at
 * the one place a turn is known to have completed (`savePromptSuccess`), as an ABSOLUTE position in the source's
 * history (`messages_log.base_index` + logged entries + the inline tail), which survives log compaction.
 */
export function absoluteHistoryEnd(
  record: Pick<SessionRecord, "messages" | "messagesLog">,
): number {
  const inline = record.messages.length - getLoggedMessageCount(record);
  return (record.messagesLog?.base_index ?? 0) + (record.messagesLog?.count ?? 0) + inline;
}

/** At the end of a COMPLETED turn: `acpx.last_complete_turn_end` = the history's end now. */
export function stampLastCompleteTurnEnd(record: SessionRecord): void {
  (record.acpx ??= {}).last_complete_turn_end = absoluteHistoryEnd(record);
}
