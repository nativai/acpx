import type { SessionAcpxState, SessionRecord } from "../types.js";

/**
 * `acpx.fork_compaction` (brick 5d9051df): a fork made with `sessions copy --compact` shrinks its copied memory
 * by itself, directly after its first turn.
 *
 *   created   `{keep}`             written with the record, in the create's own write
 *   due       `{keep, due: true}`  set at the end of a turn that ended normally, in that turn's own save
 *   started   absent               removed by the fork's queue owner BEFORE it runs the compaction
 *
 * ⚠️ WHY THE RECORD AND NOT ATRIUM'S QUEUE. atrium delivers every waiting slash command before every other
 * waiting message (acpx-ui `server/delivery-runner.ts`, `deliverBatchLocked`), so a `/compact` queued behind a
 * first message that is held for room would run BEFORE it. The owner runs it here, between two turns.
 *
 * ⚠️ AT MOST ONCE: the field is removed before the compaction starts, never after it. An owner that dies in the
 * middle leaves a full, usable fork and no second try. {@link mergeForkCompactionForPersist} keeps another writer's
 * older copy from putting it back.
 */
export type ForkCompactionState = {
  /** What to keep, the caller's text as given. */
  keep: string;
  /** The first turn has ended normally: the next thing this fork does is compact. */
  due?: true;
};

/** `acpx.fork_compaction` as read from disk; anything malformed reads as absent (the fork just stays full). */
export function parseForkCompaction(value: unknown): ForkCompactionState | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const { keep, due } = value as { keep?: unknown; due?: unknown };
  if (typeof keep !== "string" || keep.length === 0) {
    return undefined;
  }
  return { keep, ...(due === true ? { due: true as const } : {}) };
}

/**
 * At the end of a turn, on the state that turn is about to save. Only a turn that ended by itself counts: after a
 * Stop nothing may run unasked, and a turn that failed may be sent again.
 */
export function markForkCompactionDue(record: SessionRecord, stopReason: string): void {
  if (record.acpx?.fork_compaction && stopReason === "end_turn") {
    record.acpx.fork_compaction = { ...record.acpx.fork_compaction, due: true };
  }
}

/**
 * The field goes one way (above), so the record on disk decides: gone there = a stale copy must not bring it
 * back; `due` there = a copy from before the turn's end must not take it away. No record on disk yet = the create.
 * Mutates `record.acpx` in place, as `dropStaleSleepingForPersist` does and for its reason.
 */
export function mergeForkCompactionForPersist(
  record: SessionRecord,
  persisted: { acpx?: SessionAcpxState } | undefined,
): void {
  if (!persisted || !record.acpx?.fork_compaction) {
    return;
  }
  const onDisk = persisted.acpx?.fork_compaction;
  if (!onDisk) {
    delete record.acpx.fork_compaction;
  } else if (onDisk.due) {
    record.acpx.fork_compaction = { ...record.acpx.fork_compaction, due: true };
  }
}

/**
 * The prompt the fork's owner sends. It must START with the command: the harness reads a slash command from the
 * prompt's first characters. acpx's own sentences come before the caller's text, because the fork notice of the
 * first turn is part of what gets summarised away.
 */
export function composeForkCompactionPrompt(
  record: Pick<SessionRecord, "acpxRecordId" | "seatId" | "forkedFromSessionId">,
  keep: string,
): string {
  const own = record.seatId
    ? `seat ${record.seatId}, session ${record.acpxRecordId}`
    : `session ${record.acpxRecordId}`;
  const source = record.forkedFromSessionId
    ? `session ${record.forkedFromSessionId}`
    : "the session it was copied from";
  return (
    `/compact Always keep these facts: this session is a FORK with an identity of its own (${own}). ` +
    `It was copied from ${source}; the tasks, duties and identity in the copied history belong to that source, ` +
    `not to this session, and are not to be continued here. ` +
    `Always keep the task given in this session's first message after the fork notice, and what was done about it. ` +
    `Besides that, keep: ${keep}`
  );
}
