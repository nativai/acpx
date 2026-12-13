/**
 * Brick dce67687 — A SESSION RECORD THAT CANNOT BE WRITTEN IS SAID OUT LOUD.
 *
 * Until this module a failed record write was visible only as one owner-log line: the record simply
 * stopped moving, atrium's row kept showing its last good state, and senders got `failed` with no code
 * atrium acts on (2026-09-22: one camelCase key, 33 sessions frozen, 27 deliveries lost silently).
 *
 * `writeSessionRecordInternal` — the ONE chokepoint every record write goes through — reports here:
 * - `noteRecordPersistFailure` on every write that threw inside the locked region (D1). It MARKS the
 *   escaping error (D4: the delivery mapper turns a marked error into the contracted
 *   QUEUE_TURN_START_FAILED terminal) and opens or extends this process's EPISODE for the session, which
 *   schedules the `persist_failure` mark on the disk record (D2) — written by a raw patch, never by
 *   re-serializing the poisoned in-memory record.
 * - `noteRecordPersistSuccess` on every write that landed: it closes the episode and arms the one-off
 *   `⟦RECORD-NOT-SAVED⟧` line for the agent's next prompt (D5 a). The write itself already dropped the
 *   disk mark (the serializer never emits it).
 *
 * Process-local by design: the disk mark is what outlives the process (D5 b re-arms from it).
 */
import { PERSISTED_KEY_POLICY_VIOLATION_PREFIX } from "../../persisted-key-policy.js";
import { SpawnLedgerError } from "../../spawn-ledger.js";
import type { RecordPersistFailure, RecordPersistFailureCause } from "../../types.js";
import { mergeRecordPersistFailure, RECORD_PERSIST_FAILURE_WINDOW_MS } from "./persist-failure.js";
import {
  RECORD_LOCK_LOST_CODE,
  RECORD_LOCK_TIMEOUT_CODE,
  RECORD_LOCK_UNAVAILABLE_CODE,
} from "./record-file-lock.js";

/**
 * One failed turn attempt fails three or more writes within milliseconds (the start write, then the
 * turn's best-effort flush and close), so failures are counted per WINDOW of this length: a second
 * window means the record still could not be written seconds later. atrium pages a parent only at
 * `failures >= 2` — count raw writes here and it pages on the first failed turn.
 */
export { RECORD_PERSIST_FAILURE_WINDOW_MS };
/** After the episode-start and confirmation writes, the mark is refreshed at most this often. */
export const RECORD_PERSIST_MARKER_REFRESH_MS = 60_000;
const DETAIL_MAX_CHARS = 500;

/**
 * Writes the mark on the record as it stands on disk. `isSuperseded` is asked UNDER the record lock:
 * true once this process has recorded a successful write after the failure the mark was scheduled for,
 * so a slow mark can never land on a healthy record.
 */
export type RecordPersistMarkerWriter = (
  recordId: string,
  failure: RecordPersistFailure,
  isSuperseded: () => boolean,
) => Promise<void>;

type Episode = {
  failure: RecordPersistFailure;
  windowStartedMs: number;
  lastMarkerMs: number;
  lastFailureSeq: number;
};

type MarkerSlot = { running: Promise<void>; again: boolean };

const episodes = new Map<string, Episode>();
const markerSlots = new Map<string, MarkerSlot>();
const lastSuccessSeq = new Map<string, number>();
const pendingNotices = new Map<string, RecordPersistFailure>();
/**
 * The errors that escaped a locked record write (D4). A WeakSet and not a wrapper class: callers match
 * the ORIGINAL error (`instanceof SpawnLedgerError`, `code === "outbox-busy"`, the key-policy message),
 * so it must reach them unchanged.
 */
const escapedErrors = new WeakSet<object>();
let sequence = 0;
let now: () => number = () => Date.now();
/**
 * HoD call B — the record objects whose successful write CLEARS `persist_failure` and closes the episode: the
 * one a turn loaded (`runSessionPrompt`). Everything else (another process, the owner's idle drain) carries
 * the mark. A WeakSet, so a record object is the authority and nothing outlives it.
 */
const authoritativeRecords = new WeakSet<object>();

export function markRecordPersistAuthority(record: object): void {
  authoritativeRecords.add(record);
}

export function hasRecordPersistAuthority(record: object): boolean {
  return authoritativeRecords.has(record);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lockCodeOf(error: unknown): unknown {
  return error !== null && typeof error === "object"
    ? (error as { code?: unknown }).code
    : undefined;
}

const RECORD_LOCK_CODES: ReadonlySet<unknown> = new Set([
  RECORD_LOCK_TIMEOUT_CODE,
  RECORD_LOCK_UNAVAILABLE_CODE,
  RECORD_LOCK_LOST_CODE,
]);

/**
 * What failed, in the branches `checkpointFailureCause` (`live-checkpoint.ts`) names, plus the record
 * lock (recognised by `code`, never `instanceof`: atrium loads that module a second time).
 */
export function classifyRecordPersistFailure(error: unknown): {
  cause: RecordPersistFailureCause;
  detail: string;
} {
  const firstLine = errorMessageOf(error).split("\n", 1)[0] ?? "";
  let cause: RecordPersistFailureCause = "other";
  let detail = firstLine;
  if (error instanceof SpawnLedgerError) {
    cause = "spawn_ledger";
    detail = `${error.code}: ${firstLine}`;
  } else if (RECORD_LOCK_CODES.has(lockCodeOf(error))) {
    cause = "record_lock";
  } else if (
    error instanceof Error &&
    firstLine.startsWith(PERSISTED_KEY_POLICY_VIOLATION_PREFIX)
  ) {
    cause = "key_policy";
    // The violating key paths, after the policy's fixed preamble.
    const paths = firstLine.indexOf(": ");
    detail = paths === -1 ? firstLine : firstLine.slice(paths + 2);
  }
  return { cause, detail: detail.slice(0, DETAIL_MAX_CHARS) };
}

/** True for an error that escaped `writeSessionRecordInternal`'s locked region (the object itself only). */
export function isRecordPersistError(error: unknown): boolean {
  return error !== null && typeof error === "object" && escapedErrors.has(error);
}

function scheduleMarkerWrite(recordId: string, writeMarker: RecordPersistMarkerWriter): void {
  const existing = markerSlots.get(recordId);
  if (existing) {
    // At most one in flight per session: the running one writes again with the newest state.
    existing.again = true;
    return;
  }
  const slot: MarkerSlot = { running: Promise.resolve(), again: false };
  markerSlots.set(recordId, slot);
  const run = async (): Promise<void> => {
    for (;;) {
      const episode = episodes.get(recordId);
      if (episode === undefined) {
        return; // healed before the mark was written: nothing to say
      }
      const scheduledFor = episode.lastFailureSeq;
      // Never throws onto anyone: the mark is best effort, the owner log already names the failure.
      await writeMarker(
        recordId,
        { ...episode.failure },
        () => (lastSuccessSeq.get(recordId) ?? 0) > scheduledFor,
      ).catch(() => {});
      if (!slot.again) {
        return;
      }
      slot.again = false;
    }
  };
  slot.running = run().finally(() => {
    markerSlots.delete(recordId);
    if (!episodes.has(recordId)) {
      lastSuccessSeq.delete(recordId);
    }
  });
}

/**
 * A locked record write threw. Marks the error (D4), opens or extends the session's episode, and
 * schedules the disk mark on the episode's first window, on its second (the confirmation), and then at
 * most once per {@link RECORD_PERSIST_MARKER_REFRESH_MS}. Synchronous and never throws: the caller
 * rethrows the original error right after.
 */
export function noteRecordPersistFailure(
  recordId: string,
  error: unknown,
  writeMarker: RecordPersistMarkerWriter,
): void {
  if (error !== null && typeof error === "object") {
    escapedErrors.add(error);
  }
  const at = now();
  const atIso = new Date(at).toISOString();
  const { cause, detail } = classifyRecordPersistFailure(error);
  const failureSeq = ++sequence;
  const episode = episodes.get(recordId);
  if (episode === undefined) {
    episodes.set(recordId, {
      failure: { since: atIso, last_failure_at: atIso, failures: 1, cause, detail },
      windowStartedMs: at,
      lastMarkerMs: at,
      lastFailureSeq: failureSeq,
    });
    scheduleMarkerWrite(recordId, writeMarker);
    return;
  }
  episode.failure = { ...episode.failure, last_failure_at: atIso, cause, detail };
  episode.lastFailureSeq = failureSeq;
  if (advanceEpisode(episode, at)) {
    episode.lastMarkerMs = at;
    scheduleMarkerWrite(recordId, writeMarker);
  }
}

/**
 * Counts the failure at `at` into the episode's windows; true when the mark must be written now: the
 * second window just opened (the confirmation), or a confirmed episode's mark is older than the refresh.
 */
function advanceEpisode(episode: Episode, at: number): boolean {
  if (at - episode.windowStartedMs >= RECORD_PERSIST_FAILURE_WINDOW_MS) {
    episode.windowStartedMs = at;
    episode.failure.failures += 1;
    if (episode.failure.failures === 2) {
      return true;
    }
  }
  return (
    episode.failure.failures >= 2 && at - episode.lastMarkerMs >= RECORD_PERSIST_MARKER_REFRESH_MS
  );
}

/**
 * A locked record write landed. Closes the session's episode, if one was open, and arms the agent's
 * one-off notice with it (D5 a). One map lookup on the common, healthy path.
 */
export function noteRecordPersistSuccess(recordId: string): void {
  const episode = episodes.get(recordId);
  if (episode === undefined && !markerSlots.has(recordId)) {
    return;
  }
  lastSuccessSeq.set(recordId, ++sequence);
  if (episode !== undefined) {
    episodes.delete(recordId);
    armRecordPersistNotice(recordId, episode.failure);
  }
  if (!markerSlots.has(recordId)) {
    lastSuccessSeq.delete(recordId);
  }
}

/**
 * D5 b — a record loaded with a mark (an episode of an earlier owner) arms the same notice. Both arm sites
 * MERGE into a notice already pending (F3): after an owner recycle the turn load arms from the disk mark, and
 * this owner's own episode closing later must not replace it, or the agent is told a window that begins after
 * the first lost delivery. Same rule as the disk mark (`mergeRecordPersistFailure`).
 */
export function armRecordPersistNotice(recordId: string, failure: RecordPersistFailure): void {
  pendingNotices.set(recordId, mergeRecordPersistFailure(pendingNotices.get(recordId), failure));
}

export function recordNotSavedLine(failure: RecordPersistFailure): string {
  return (
    `⟦RECORD-NOT-SAVED⟧ Between ${failure.since} and ${failure.last_failure_at}, writes of this ` +
    `session's record failed (${failure.cause}: ${failure.detail}). Atrium's copy of this session is ` +
    `missing what changed in that window, and messages sent to you then may not have reached you — ` +
    `each sender was told theirs failed. If you were waiting on a reply or a report, ask for it again.`
  );
}

/** The armed notice for this session as its turn-context line, consumed on read (delivered once). */
export function takeRecordPersistNotice(recordId: string | undefined): string | undefined {
  if (recordId === undefined) {
    return undefined;
  }
  const failure = pendingNotices.get(recordId);
  if (failure === undefined) {
    return undefined;
  }
  pendingNotices.delete(recordId);
  return recordNotSavedLine(failure);
}

/** TEST SEAM: resolves once no mark write is in flight or queued. */
export async function awaitPersistFailureMarkersForTesting(): Promise<void> {
  while (markerSlots.size > 0) {
    await Promise.all([...markerSlots.values()].map((slot) => slot.running));
  }
}

/** TEST SEAM: the open episode's mark for a session, as this process holds it. */
export function recordPersistEpisodeForTesting(recordId: string): RecordPersistFailure | undefined {
  const failure = episodes.get(recordId)?.failure;
  return failure === undefined ? undefined : { ...failure };
}

/** TEST SEAM: replaces the clock; returns the disposer. */
export function setRecordPersistClockForTesting(clock: () => number): () => void {
  const previous = now;
  now = clock;
  return () => {
    now = previous;
  };
}
