/**
 * Brick dce67687 D2 — the `persist_failure` mark: its lenient parse and its merge. Kept in a module of
 * its own with NO runtime import, because both index legs need the parse and `index.ts` sits in the
 * atrium-loaded projection graph (`src/index-projection.ts`: no heavy import anywhere in it).
 */
import type { RecordPersistFailure, RecordPersistFailureCause } from "../../types.js";

/**
 * One window of failed writes (brick dce67687 D2). Lives here, not in `persist-health.ts`, so this module keeps
 * no runtime import: both index legs parse through it and `index.ts` is in atrium's projection graph.
 */
export const RECORD_PERSIST_FAILURE_WINDOW_MS = 5_000;

const RECORD_PERSIST_FAILURE_CAUSES: ReadonlySet<string> = new Set<RecordPersistFailureCause>([
  "key_policy",
  "spawn_ledger",
  "record_lock",
  "other",
]);

/**
 * The mark as read from a record or an index entry. LENIENT: a wrong shape reads as no mark and never
 * rejects the record or the entry that carries it (a malformed optional field must not make a session
 * unreadable — `reference/change-hazards.md`, the metadata hazard).
 */
export function parseRecordPersistFailure(raw: unknown): RecordPersistFailure | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const {
    since,
    last_failure_at: lastFailureAt,
    failures,
    cause,
    detail,
  } = raw as Record<string, unknown>;
  if (
    !allStrings(since, lastFailureAt, detail) ||
    !isFailureCount(failures) ||
    !isRecordPersistFailureCause(cause)
  ) {
    return undefined;
  }
  return {
    since: since as string,
    last_failure_at: lastFailureAt as string,
    failures,
    cause,
    detail: detail as string,
  };
}

function allStrings(...values: unknown[]): boolean {
  return values.every((value) => typeof value === "string");
}

function isFailureCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isRecordPersistFailureCause(value: unknown): value is RecordPersistFailureCause {
  return typeof value === "string" && RECORD_PERSIST_FAILURE_CAUSES.has(value);
}

function isEarlier(left: string, right: string): boolean {
  return Date.parse(left) < Date.parse(right);
}

/**
 * The mark to write over one already on disk (another process's, or an earlier write of ours): the
 * EARLIEST `since`, the LARGEST `failures`, and the NEWEST `last_failure_at` together with that failure's
 * own cause and detail. So two writers of one episode never move its start forward or its count down.
 */
export function mergeRecordPersistFailure(
  onDisk: RecordPersistFailure | undefined,
  ours: RecordPersistFailure,
): RecordPersistFailure {
  if (onDisk === undefined) {
    return ours;
  }
  const newest = isEarlier(ours.last_failure_at, onDisk.last_failure_at) ? onDisk : ours;
  // F1 (TE M9/M12): the window count must survive a NEW owner, whose episode restarts at 1 — so a failure at
  // least one window after the disk mark's last failure is a new window on top of the disk's count. It cannot
  // double-count within one process: that process writes the mark only when a window opens (or on a refresh
  // failure, which opens one), so its own count is already >= disk + 1 then. G6 pins the in-process side.
  const newWindow =
    Date.parse(ours.last_failure_at) - Date.parse(onDisk.last_failure_at) >=
    RECORD_PERSIST_FAILURE_WINDOW_MS;
  return {
    since: isEarlier(onDisk.since, ours.since) ? onDisk.since : ours.since,
    last_failure_at: newest.last_failure_at,
    failures: Math.max(ours.failures, onDisk.failures + (newWindow ? 1 : 0)),
    cause: newest.cause,
    detail: newest.detail,
  };
}
