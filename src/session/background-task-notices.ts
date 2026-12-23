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

export const SETTING_PENDING_MARK = "⟦SETTING-PENDING⟧";

/**
 * Forgets an undelivered ⟦SETTING-PENDING⟧ line: a rebuild has bound the setting, or a new check decides
 * again. Without it a lock switch at the same turn start told the agent both that its task is waited
 * for and that it was ended (TE F-7).
 */
export function dropSettingPendingNotice(recordId: string): void {
  const lines = (pending.get(recordId) ?? []).filter(
    (line) => !line.startsWith(SETTING_PENDING_MARK),
  );
  if (lines.length > 0) {
    pending.set(recordId, lines);
  } else {
    pending.delete(recordId);
  }
}
