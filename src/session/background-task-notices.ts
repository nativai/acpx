/**
 * brick 7312b7d5 K5-3(b) — the reason the agent is given at the top of its next turn when its own
 * owner ended its background tasks (a rebind at turn start, at idle or at turn end) or holds a
 * setting back for them. IN MEMORY of the owner process only: an owner that exits takes its notices
 * with it, and the agent then has Claude Code's own `<task-notification> … stopped` notice (K5-3a).
 * Consumed on read, so each is delivered once; several arm in order and arrive together.
 */
const pending = new Map<string, string[]>();

export function armBackgroundTaskNotice(recordId: string, line: string): void {
  pending.set(recordId, [...(pending.get(recordId) ?? []), line]);
}

/** The armed lines for this session as one turn-context block, removed (delivered once). */
export function takeBackgroundTaskNotices(recordId: string | undefined): string | undefined {
  if (recordId === undefined) {
    return undefined;
  }
  const lines = pending.get(recordId);
  pending.delete(recordId);
  return lines && lines.length > 0 ? lines.join("\n") : undefined;
}
