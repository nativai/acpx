import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { mapWithConcurrency } from "../../async-control.js";
import {
  AcpxOperationalError,
  SessionArchivedError,
  SessionLookupError,
  SessionNotFoundError,
  SessionResolutionError,
} from "../../errors.js";
import { incrementPerfCounter, measurePerf } from "../../perf-metrics.js";
import { isBoxWideFileInAgentPod } from "../../pod/foreign-write-guard.js";
import { SPAWN_STATE_SUFFIX } from "../../pod/spawn-state.js";
import {
  armedTargetVerdict,
  tellParent,
  toldEvents,
  type TargetVerdict,
} from "../../pod/target-verdict.js";
import {
  openSpawnLedgerForRecord,
  type DiskRecord,
  type SpawnRecordWriter,
} from "../../spawn-ledger.js";
import type {
  PersistedActor,
  RecordPersistFailure,
  SessionAcpxState,
  SessionListing,
  SessionMessage,
  SessionRecord,
} from "../../types.js";
import { UNKNOWN_TOP_LEVEL_FIELDS } from "../../types.js";
import {
  isArchivedFileCorrupt,
  readArchivedFileVerified,
  resolveArchivedFile,
  ZstdUnavailable,
} from "../archive/compressed.js";
import { sessionArchiveDirFor } from "../archive/paths.js";
import { mergeForkCompactionForPersist } from "../fork-compaction.js";
import {
  getLoggedMessageCount,
  getOwnInlinePublished,
  isForeignInlineEntry,
  setLoggedMessageCount,
  setOwnInlinePublished,
} from "../messages-log-bookkeeping.js";
import { inlineEntriesNotLogged } from "../messages-log-same-entry.js";
import {
  appendAtMeasuredEnd,
  clearMissingMessagesLogPointerForWrite,
  compactMessagesLog,
  hydrateSessionMessagesFromBuffer,
  hydrateSessionMessagesFromLog,
  initializeEmptyMessagesLog,
  messagesLogFileName,
  messagesLogPath,
  messagesLogStalePath,
  prepareMessagesLogForBoundary,
  resolveMessagesLogCompactBytes,
  warnDoubtfulInlineEntries,
} from "../messages-log.js";
import { appendDeletionManifest, type DeletionManifestEntry } from "./deletion-manifest.js";
import {
  mergeRecordDurableOptionsForPersist,
  rememberSessionDurableOptionsBaseline,
} from "./durable-options-merge.js";
import { LOCK_LOST_CODE, type HeldLock } from "./identity-file-lock.js";
import { withSessionIndexLock } from "./index-lock.js";
import {
  flushPendingSessionIndexUpdates,
  updateSessionIndexForRecordWrite,
} from "./index-update-queue.js";
import {
  loadOrRebuildSessionIndex,
  rebuildSessionIndex,
  sessionIndexPath,
  toSessionIndexEntry,
  type SessionIndexEntry,
} from "./index.js";
import {
  mergeRecordMetadataForPersist,
  rememberSessionMetadataBaseline,
} from "./metadata-merge.js";
import { mergeRecordPinnedModelForPersist, rememberSessionModelBaseline } from "./model-merge.js";
import { parseSessionRecord } from "./parse.js";
import { mergeRecordPersistFailure, parseRecordPersistFailure } from "./persist-failure.js";
import {
  hasRecordPersistAuthority,
  noteRecordPersistFailure,
  noteRecordPersistSuccess,
} from "./persist-health.js";
import {
  RECORD_LOCK_LOST_ATTEMPTS,
  RecordLockLostError,
  withRecordFileLock,
} from "./record-file-lock.js";
import { copySeatHolderFields, copySeatLinkageFields } from "./seat-fields.js";
import { findHolderlessSeats, reapHolderlessSeats } from "./seat-holderless.js";
import { serializeSessionRecordForDisk } from "./serialize.js";
import { sessionBaseDir } from "./session-base-dir.js";
import { isSessionRecordFileName } from "./session-dir-files.js";
import { dropStaleSleepingForPersist } from "./sleeping-merge.js";
import {
  canonicalMarkBase,
  isQualifiedTemplateName,
  planMarkKey,
  resolveQualifiedTemplateKey,
} from "./template-owner.js";
import { pickLatestTemplate, type TemplateOrderKey } from "./template-slug.js";

export const DEFAULT_HISTORY_LIMIT = 20;

/**
 * The record's file name as the index knows it — `index.files` and every entry's
 * `file` are basenames, so a caller keying anything by file (an index overlay, a
 * pending map) must derive it HERE rather than rebuilding the `encodeURIComponent`
 * by hand. One definition, so a key cannot drift from what the writer uses.
 */
export function sessionRecordFileName(acpxRecordId: string): string {
  return `${encodeURIComponent(acpxRecordId)}.json`;
}

function sessionFilePath(acpxRecordId: string): string {
  return path.join(sessionBaseDir(), sessionRecordFileName(acpxRecordId));
}

export { sessionBaseDir };

/**
 * Records this process loaded from the COLD ARCHIVE rather than the hot dir.
 *
 * ⚠️ A `WeakSet`, NOT A FIELD ON `SessionRecord`, AND THAT IS DELIBERATE. A new
 * top-level record field would have to survive `serializeSessionRecord`,
 * `parseSessionRecord` and every allowlist-style rebuild in the codebase — and
 * acpx has lost THREE fields exactly that way already (`applied_output_style`,
 * `served`, `depth_projection`), each silently, each with the whole unit suite
 * green. A field that must never reach disk has no business being on the shape
 * that gets written to disk. This also means an archived record cannot
 * accidentally be persisted WITH an `archived: true` marker on it.
 */
const archivedRecords = new WeakSet<SessionRecord>();

/** True when this record was resolved out of the archive dir (read-only). */
export function isArchivedRecord(record: SessionRecord): boolean {
  return archivedRecords.has(record);
}

/**
 * The archive fallback leg — the fix for `acpx sessions show --session-id
 * <archived>` answering "Session not found".
 *
 * ⚠️ EXACT ID ONLY, AND SUFFIX RESOLUTION IS DELIBERATELY NOT EXTENDED HERE.
 * The index-entry searches (`resolveSessionRecord`'s suffix leg) must not gain a
 * cold-dir scan: an O(archive) readdir — 13,944 files today — would land on
 * ORDINARY CLI PATHS that have nothing to do with the archive. Browsing is served
 * by the shard index instead (`acpx sessions archive --list`).
 */
async function loadArchivedSessionBody(sessionId: string): Promise<SessionRecord | undefined> {
  const archiveDir = sessionArchiveDirFor(sessionBaseDir());
  const filePath = path.join(archiveDir, `${encodeURIComponent(sessionId)}.json`);
  let payload: string;
  try {
    payload = await fs.readFile(filePath, "utf8");
  } catch (error) {
    // The file name is derived from the operand, so an over-long one (ENAMETOOLONG) is a miss like ENOENT.
    if (isAbsentFile(error, OPERAND_ABSENCE_CODES)) {
      return undefined;
    }
    throw new SessionLookupError(sessionId, filePath, error);
  }
  const record = parseRecordPayload(payload);
  if (!record) {
    return undefined;
  }
  archivedRecords.add(record);
  return record;
}

/** Hydrate, in place, a body `loadArchivedSessionBody` found: its log lies in the archive, plain or compressed. */
async function hydrateArchivedSessionRecord(
  record: SessionRecord,
  sessionId: string,
): Promise<SessionRecord> {
  const archiveDir = sessionArchiveDirFor(sessionBaseDir());
  const logName = messagesLogFileName(record.acpxRecordId);
  try {
    // The log may be plain or `<log>.zst` (brick 1861b06d): read its VERIFIED logical
    // bytes, never the plain path alone — that path is ENOENT once compressed, and
    // ENOENT here used to mean "using inline messages only", i.e. silent empty history.
    const log = await readArchivedFileVerified(archiveDir, logName);
    return await hydrateSessionMessagesFromBuffer(record, log?.bytes);
  } catch (error) {
    // 🛑 RETHROW, OR A CORRUPT LOG READS AS "Session not found": an integrity failure of the log is a loud error
    // naming the file (AC-2), and any other failure to hydrate a record that exists is a lookup failure (A-52).
    if (isArchivedFileCorrupt(error) || error instanceof ZstdUnavailable) {
      throw error;
    }
    throw new SessionLookupError(sessionId, await archivedLogPathFor(archiveDir, logName), error);
  }
}

/** The archived log file that was read: `<log>` or `<log>.zst` — only the archive's resolver knows which is on disk. */
async function archivedLogPathFor(archiveDir: string, logName: string): Promise<string> {
  const resolved = await resolveArchivedFile(archiveDir, logName).catch(() => undefined);
  return resolved !== undefined && resolved.form !== "absent"
    ? resolved.path
    : path.join(archiveDir, logName);
}

/**
 * A-52 (brick d6cc6af3): which read errors mean "there is no such file" — a miss, so the resolver may try its next leg
 * or answer not-found. EVERY OTHER error (EACCES, EIO, EMFILE, EISDIR …) is on a file that may well exist, and becomes
 * a `SessionLookupError`: never widen these lists to "any error", which is the defect this fixes
 * (`test/resolver-lookup-failure.test.ts`). A path derived from the OPERAND also counts ENAMETOOLONG / ENOTDIR as a
 * miss — a garbage or over-long id must stay a plain not-found; a path read from the index counts ENOENT alone.
 */
const INDEXED_ABSENCE_CODES: readonly string[] = ["ENOENT"];
const OPERAND_ABSENCE_CODES: readonly string[] = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

function isAbsentFile(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && codes.includes(code);
}

/** A record file's text as a record; `undefined` when it is not JSON or not a record (a parse failure, not I/O). */
function parseRecordPayload(payload: string): SessionRecord | undefined {
  try {
    return parseSessionRecord(JSON.parse(payload)) ?? undefined;
  } catch {
    return undefined;
  }
}

async function ensureSessionDir(): Promise<void> {
  // A stat first, because `mkdir -p` on a directory that EXISTS is still a write to a permission-checked runtime —
  // and the pod's read-only verdict child (`pod/target-verdict.ts`) must be able to resolve. A missing directory is
  // created exactly as before; a path that is not a directory still fails in `mkdir`.
  const exists = await fs.stat(sessionBaseDir()).then(
    (stat) => stat.isDirectory(),
    () => false,
  );
  if (!exists) {
    await fs.mkdir(sessionBaseDir(), { recursive: true });
  }
}

/**
 * The record an index entry names, WITH its messages log hydrated (up to `MAX_RUNTIME_MESSAGES`
 * messages). For one record, or a handful. Never map it over the whole store: that is what
 * OOM-killed labidio's control pod from `sessions list --local` (brick 38465e2c). A scan reads
 * bodies (`loadSessionRecordBodyFromIndexEntry`, `listSessionRecordBodies`) and hydrates only the
 * records it goes on to need the conversation of, or to write back.
 */
async function loadRecordFromIndexEntry(
  entry: SessionIndexEntry,
): Promise<SessionRecord | undefined> {
  const record = await loadSessionRecordBodyFromIndexEntry(entry);
  try {
    return record ? await hydrateSessionRecordMessages(record) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hydrate, in place, a record loaded as a BODY: its messages become the log's tail plus what the
 * body carries inline, exactly as `loadRecordFromIndexEntry` would have loaded it. Throws when the
 * log exists but cannot be read.
 */
async function hydrateSessionRecordMessages(record: SessionRecord): Promise<SessionRecord> {
  return await hydrateSessionMessagesFromLog(
    record,
    messagesLogPath(sessionBaseDir(), record.acpxRecordId),
  );
}

/**
 * The cap on concurrent record-body reads in a whole-store scan. A body is small at the median
 * (~5 KB on devbox, 2026-11-06) but reaches ~1.7 MB, so a scan reads 16 at a time rather than
 * opening every file in the store at once.
 */
const SESSION_SCAN_CONCURRENCY = 16;

/**
 * The record an index entry names, parsed from `<id>.json` alone. The messages log is NOT
 * hydrated, so `messages` holds only what the record carries inline. `undefined` when the
 * file is missing or unparseable, which matches `loadRecordFromIndexEntry`.
 *
 * Use this for a scan that needs record FIELDS and no conversation. Hydration reads up to
 * `MAX_RUNTIME_MESSAGES` messages per record. Done for every entry in the store, that cost
 * `sessions owner-status --all` ~1.6 MB of heap per record and OOMed at ~5.7 GB on a
 * 3,540-record store (brick ac0be75e).
 */
export async function loadSessionRecordBodyFromIndexEntry(
  entry: SessionIndexEntry,
): Promise<SessionRecord | undefined> {
  try {
    const payload = await fs.readFile(path.join(sessionBaseDir(), entry.file), "utf8");
    return parseSessionRecord(JSON.parse(payload)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The RESOLVER's body read (A-52, brick d6cc6af3): like `loadSessionRecordBodyFromIndexEntry`, but a record file that
 * cannot be READ throws `SessionLookupError` instead of dropping the entry — dropped, the lookup answered "Session not
 * found" for a session that exists. ENOENT stays `undefined` (a stale entry, or a concurrent delete: a miss), and so
 * does a body that is not JSON or not a record.
 * ⚠️ DO NOT route the whole-store scans through this one: one unreadable record must not hide the rest of a listing
 * (`test/resolver-lookup-failure.test.ts`, the whole-store scan control).
 */
async function loadSessionRecordBodyForLookup(
  entry: SessionIndexEntry,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  const file = path.join(sessionBaseDir(), entry.file);
  let payload: string;
  try {
    payload = await fs.readFile(file, "utf8");
  } catch (error) {
    if (isAbsentFile(error, INDEXED_ABSENCE_CODES)) {
      return undefined;
    }
    throw new SessionLookupError(sessionId, file, error);
  }
  return parseRecordPayload(payload);
}

async function loadSessionIndexEntries(): Promise<SessionIndexEntry[]> {
  await ensureSessionDir();
  // Read-your-writes within the process: drain any coalesced scalar updates
  // before serving index entries.
  await flushPendingSessionIndexUpdates(sessionBaseDir());
  const index = await measurePerf("session.index_load", async () => {
    return await loadOrRebuildSessionIndex(sessionBaseDir());
  });
  return index.entries;
}

/**
 * The index entries as they stand on disk — MEMBERSHIP AND ENTRY FIELDS, not the
 * hydrated records `listSessions()` returns.
 *
 * Exported additively for `sessions set-parent`, whose `--children-of` selection has
 * to compare the record's parent against the INDEX ENTRY's parent to notice a session
 * torn across the two stores (brick c99f9994 F4). `listSessions()` cannot serve that:
 * it is a hybrid — membership from the index, every FIELD from the record — so the
 * entry's own `parentSessionId` is discarded before any caller sees it.
 */
export async function listSessionIndexEntries(): Promise<SessionIndexEntry[]> {
  return await loadSessionIndexEntries();
}

/** A session-record file the reader could not turn into a record, and why — see `listUnlistedRecordFiles`. */
export type UnlistedRecordFile = { file: string; reason: string };

function describeRejectedRecord(raw: unknown): string {
  const metadata = (raw as { metadata?: unknown } | null)?.metadata;
  if (typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)) {
    for (const [key, value] of Object.entries(metadata)) {
      if (typeof value !== "string") {
        return `metadata.${key} is ${value === null ? "null" : typeof value}, not a string (metadata is Record<string,string> only)`;
      }
    }
  }
  return "the session-record reader rejected it";
}

/** Why `<file>` in the session dir cannot be loaded as a record — read again at the moment of reporting (a rare, one-file read). */
async function explainUnloadableRecordFile(file: string): Promise<string> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(path.join(sessionBaseDir(), file), "utf8"));
  } catch (error) {
    return `unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
  return parseSessionRecord(raw)
    ? "its messages log could not be loaded"
    : describeRejectedRecord(raw);
}

/**
 * The record files the store holds that have NO index entry — the half of REG-2 where the file never got one.
 *
 * ⚠️ WHY THIS EXISTS (brick 929670fc, REG-2). `parseSessionRecord` returns null for a record with ONE
 * non-string `metadata` value, `readIndexEntryFromDisk` then gives a NEW file no index entry, and every listing
 * is built from entries — so the whole record vanished from `sessions list --local` with no trace anywhere. A
 * reader that drops what it cannot read must at least SAY so. Listing still succeeds (one bad record must not hide
 * the rest of the store), so the report is the listing's to make, not a thrown error.
 *
 * The OTHER half — a record that already HAS an entry and later becomes unloadable (an external writer puts a number
 * into its metadata) — keeps a stale entry and is dropped when its body is read: `listSessionsForAgent`'s
 * `onUnloadable` reports that one. Together they cover every way a record leaves the listing unannounced.
 */
export async function listUnlistedRecordFiles(): Promise<UnlistedRecordFile[]> {
  await ensureSessionDir();
  await flushPendingSessionIndexUpdates(sessionBaseDir());
  const index = await loadOrRebuildSessionIndex(sessionBaseDir());
  const indexed = new Set(index.entries.map((entry) => entry.file));
  const unlisted: UnlistedRecordFile[] = [];
  for (const file of index.files) {
    // Only a record-file NAME can be "a record that went missing": sidecars never get an index entry.
    if (isSessionRecordFileName(file) && !indexed.has(file)) {
      unlisted.push({ file, reason: await explainUnloadableRecordFile(file) });
    }
  }
  return unlisted;
}

function matchesAgentIdentity(
  session: Pick<SessionIndexEntry, "agentCommand" | "agentName">,
  agentCommand: string,
  agentName: string | undefined,
): boolean {
  if (agentName && session.agentName) {
    return session.agentName === agentName;
  }
  return session.agentCommand === agentCommand;
}

export type PersistedSessionLifecycle = {
  /** The record's unknown top-level keys as they stand on disk (A-65, C3.5 (iv)); see `unknownFieldsForWrite`. */
  unknownTopLevelFields?: Readonly<Record<string, unknown>>;
  /** Brick dce67687 — the `persist_failure` mark on disk; a non-owner write carries it (`markForWrite`). */
  persistFailure?: RecordPersistFailure;
  closed: boolean | undefined;
  closedAt: string | undefined;
  /** The monotonicity guard's warrant for a closed:true->false transition —
   * read-preserved like its sibling `closedAt` so a stale in-memory flush
   * cannot clobber a NEWER reopen's timestamp with an older one it happened
   * to be holding (brick 1bfb95ed deliverable 3). */
  reopenedAt: string | undefined;
  favorite: boolean | undefined;
  favoritedAt: string | undefined;
  /** acpx-ui-owned template marker — read-preserved like closed/favorite so a
   * stale agent-exit checkpoint flush can't clobber an externally-set template (FW-16). */
  template: SessionRecord["template"];
  /** The parent linkage — read-preserved as a group so an externally-set parent
   * (`sessions set-parent`, acpx-ui's PATCH) survives a live owner's next
   * checkpoint. See `preserveParentLinkageForPersist`. (brick c99f9994) */
  parentSessionId: string | undefined;
  parentSessionUrl: string | undefined;
  parentSetAt: string | undefined;
  spawnedBySessionId: string | undefined;
  /** Last on-disk updated_at — lets the flush keep updated_at monotonic (no stale regress). */
  updatedAt: string | undefined;
  /** Current on-disk metadata; merged at write time so stale owner records do
   * not clobber concurrent UI/CLI metadata patches. */
  metadata: SessionRecord["metadata"];
  /** Extra fields the live-checkpoint closed-state merge needs — carried so
   * one read can serve both the preserve step and that merge (W2.4). */
  pid: number | undefined;
  /** Travels with `pid` on every leg (brick ae547131 §4.2). */
  pidIdentity: SessionRecord["pidIdentity"];
  acpx: SessionRecord["acpx"];
  /** The messages log's pointer and the inline entries as they stand on disk — what a write under
   * the record's lock measures against (C3.5 (i)). */
  messagesLog: SessionRecord["messagesLog"];
  inlineMessages: SessionRecord["messages"];
  /** THE SEAT GROUP — all four fields, read-preserved as TWO independently
   * authorised halves (D1, brick b64dfbb3). They are on this type for one
   * blunt reason: without them here there is nothing for either preserve to
   * read. Before B2 this type carried NO seat field at all, which meant
   * `applyPersistedLifecycleForWrite` could not have preserved one even on a
   * `preserveLifecycle: true` write — the seat group was unprotected on EVERY
   * write path, not merely the privileged one. See
   * `preserveSeatHolderFieldsForPersist` for which half each field is in and
   * why the halves are separate. */
  seatId: string | undefined;
  holderOrdinal: number | undefined;
  holderActive: boolean | undefined;
  parentSeatId: string | undefined;
};

/**
 * Read the current on-disk <id>.json (if present) and return the persisted
 * lifecycle fields, UI-owned scalar state, and metadata snapshot. Returns
 * undefined if the file is missing or unreadable — callers should treat that
 * as "no prior state to preserve."
 */
export async function readPersistedLifecycle(
  acpxRecordId: string,
): Promise<PersistedSessionLifecycle | undefined> {
  try {
    const payload = await fs.readFile(sessionFilePath(acpxRecordId), "utf8");
    const parsed = parseSessionRecord(JSON.parse(payload));
    if (!parsed) {
      return undefined;
    }
    return {
      unknownTopLevelFields: parsed[UNKNOWN_TOP_LEVEL_FIELDS],
      persistFailure: parsed.persistFailure,
      closed: parsed.closed,
      closedAt: parsed.closedAt,
      reopenedAt: parsed.reopenedAt,
      favorite: parsed.favorite,
      favoritedAt: parsed.favoritedAt,
      template: parsed.template,
      parentSessionId: parsed.parentSessionId,
      parentSessionUrl: parsed.parentSessionUrl,
      parentSetAt: parsed.parentSetAt,
      spawnedBySessionId: parsed.spawnedBySessionId,
      updatedAt: parsed.updated_at,
      metadata: parsed.metadata,
      pid: parsed.pid,
      pidIdentity: parsed.pidIdentity,
      acpx: parsed.acpx,
      messagesLog: parsed.messagesLog,
      inlineMessages: parsed.messages,
      seatId: parsed.seatId,
      holderOrdinal: parsed.holderOrdinal,
      holderActive: parsed.holderActive,
      parentSeatId: parsed.parentSeatId,
    };
  } catch {
    return undefined;
  }
}

/** Whether a raw-JSON field was present on disk at all — `parseSessionRecord`
 * collapses an absent `closed` into `false` (brick 1bfb95ed), which is exactly
 * the distinction a post-write verification needs back. */
export type RawRecordFieldState = { present: false } | { present: true; value: unknown };

export type RawRecordClosedState = {
  closed: RawRecordFieldState;
  closedAt: RawRecordFieldState;
};

/**
 * The record's `closed` / `closed_at` keys exactly as they sit in `<id>.json`
 * right now — read directly off the raw parsed JSON, bypassing
 * `parseSessionRecord`'s normalization so presence survives. For verifying a
 * write actually landed (brick 1bfb95ed deliverable 4): the caller needs to
 * tell "never explicitly closed" (absent) from "closed:false" from
 * "closed:true", and a `SessionRecord.closed` (always a `boolean`) cannot
 * make that distinction once parsed.
 *
 * Throws on a missing file or invalid JSON — the caller's problem to report,
 * never silently downgraded to "unclosed" the way `readPersistedLifecycle`'s
 * `undefined` return is for its own (different) purpose.
 */
export async function readRawRecordClosedState(
  acpxRecordId: string,
): Promise<RawRecordClosedState> {
  const payload = await fs.readFile(sessionFilePath(acpxRecordId), "utf8");
  const raw = JSON.parse(payload) as Record<string, unknown>;
  return {
    closed: Object.hasOwn(raw, "closed")
      ? { present: true, value: raw.closed }
      : { present: false },
    closedAt: Object.hasOwn(raw, "closed_at")
      ? { present: true, value: raw.closed_at }
      : { present: false },
  };
}

/**
 * Write a session record to `<id>.json` and update the index cache.
 *
 * ## Session-lifecycle-state ownership (see DESIGN.md)
 *
 * UI-authored lifecycle fields (`closed`, `closed_at`), the UI-owned favorite
 * state (`favorite`, `favorited_at`) are **read-preserved** on every daemon
 * write: before serializing, we read the current on-disk `<id>.json` and
 * overwrite the in-memory record's lifecycle / favorite fields with the
 * on-disk values. This means a UI PATCH that flipped `closed=true` or
 * `favorite=true` survives the next daemon checkpoint — the daemon can never
 * silently revert user intent. (A session has no name to preserve: D-IDENTITY.)
 *
 * The **one authorized daemon writer** of these fields is `closeSession`
 * (and its privileged helper variants): it bypasses the preserve step so it
 * can write `closed: true` from the daemon side. Finalization sites use the
 * boundary variants, which append finalized messages before writing the slim
 * record; periodic checkpoints and scalar edits use the non-boundary variants,
 * which never touch the messages log.
 */
export async function writeSessionRecord(record: SessionRecord): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "checkpoint",
    preserveLifecycle: true,
  });
}

/**
 * `logThrough` bounds the messages-log append to entries up to and including that entry
 * (found by identity), for a boundary written while the turn still streams — see
 * `publishMessagesUnderLock`.
 */
export async function writeSessionRecordAtBoundary(
  record: SessionRecord,
  options: { logThrough?: SessionMessage } = {},
): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "boundary",
    preserveLifecycle: true,
    logThrough: options.logThrough,
  });
}

/**
 * UMQ K7 — the write that ENDS a sleeping record's sleep (`runtime/engine/sleeping-materialisation.ts`):
 * a boundary write (a forked record's inherited history must reach the messages sidecar) whose index
 * entry is written IMMEDIATELY. The general rule throttles scalar index updates for a long-lived
 * writer, and "sleeping" is a state a person reads off the session list: a row that kept saying so
 * for seconds after the agent started would be the one stale thing on a live page.
 */
export async function writeSessionRecordAtBoundaryNow(record: SessionRecord): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "boundary",
    preserveLifecycle: true,
    immediateIndexUpdate: true,
  });
}

/**
 * Privileged write path — bypasses the read-preserve-lifecycle step so the
 * daemon's authorized closer (`closeSession`) can persist `closed: true` /
 * `closed_at`. All other daemon paths must use plain `writeSessionRecord`.
 */
export async function writeSessionRecordWithLifecycle(record: SessionRecord): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "checkpoint",
    preserveLifecycle: false,
  });
}

export async function writeSessionRecordAtBoundaryWithLifecycle(
  record: SessionRecord,
  options: { messageWrite?: MessageWriteMode } = {},
): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "boundary",
    preserveLifecycle: false,
    ...(options.messageWrite === undefined ? {} : { messageWrite: options.messageWrite }),
  });
}

/**
 * The field groups a write may declare itself AUTHORITATIVE for: every other
 * preserved field still read-preserves from disk, these are taken from the
 * in-memory record. Mirrors `closeSession`'s privilege, scoped to one group
 * instead of all of them. (brick c99f9994)
 */
type WriteAuthoritativeFields = { parent?: true; seatHolder?: true };

/**
 * The ONE authorised writer of the parent linkage — `sessions set-parent` and any
 * future in-process caller that deliberately re-parents a session.
 *
 * ⚠️ WITHOUT THIS THE VERB IS A SILENT NO-OP, and that is not obvious from the
 * call site. `writeSessionRecordInternal` re-reads `<id>.json` and
 * `preserveParentLinkageForPersist` puts the OLD parent straight back, so a
 * `set-parent` that mutates the record and calls plain `writeSessionRecord` writes
 * the record it started from — exit 0, correct-looking output, nothing changed.
 *
 * The index half is written IMMEDIATELY rather than through the coalescing queue.
 * That is not an optimisation: `immediate: !preserveLifecycle` classifies this as an
 * ordinary throttled write, when a re-parent is squarely the human-frequency,
 * freshness-sensitive class the close/favorite comment at the call site
 * describes — and acceptance criterion 2 asks the board to follow within ~1 s. It is
 * prompt today only BY ACCIDENT, because a fresh CLI process has no `lastWrittenAt`
 * for the file (`elapsed = Infinity`) and takes the immediate branch anyway; any
 * long-lived in-process caller would get the real throttle and a
 * record/index split window the width of the flush interval (brick c99f9994 F4).
 *
 * ⚠️ Scoped to THIS write. Do not express it by flipping the general
 * `!preserveLifecycle` rule, which would silently make every lifecycle-preserving
 * write in the repo immediate.
 *
 * ⚠️ DO NOT "simplify" this to `writeSessionRecordWithLifecycle`. That bypass
 * disables preservation for EVERY lifecycle field, so a concurrent rename, close or
 * favourite-toggle landing in the read→write window is lost — a bigger hole than
 * the one this closes.
 */
export async function writeSessionRecordAuthorizingParent(record: SessionRecord): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "checkpoint",
    preserveLifecycle: true,
    authoritative: { parent: true },
    immediateIndexUpdate: true,
  });
}

/**
 * The same authorized parent write, with the index update left to the CALLER.
 *
 * For a batch re-parent (`set-parent --children-of`), which writes N records and
 * then brings the index level once through `overlaySessionIndexEntries` — the
 * whole index is rewritten per index update, every term of it O(index size), so
 * doing that once per child is O(N × index). ⚠️ NOT A SPEED CLAIM at handover
 * sizes: measured at N=20 the end-to-end difference sits under the instrument's
 * ±2× noise floor (brick 2f6f9951 §7). It ships because a single locked overlay is
 * the shape that CANNOT revert a concurrent close, which the per-child path's
 * whole-entry replacement can.
 *
 * 🛑 SKIPS, IT DOES NOT DEFER — and the difference is not pedantic. Expressing
 * this as `immediate: false` would NOT defer anything: a fresh CLI process is
 * membership-unknown AND has `elapsed = Infinity`, so both fallthroughs in
 * `updateSessionIndexForRecordWrite` flush anyway (the trap this file's own
 * `writeSessionRecordAuthorizingParent` comment warns about). Worse, a deferred
 * write leaves a whole-entry SNAPSHOT in the pending map, and any later flush —
 * `beforeExit`, an owner exit, or any same-process index read's read-your-writes —
 * writes that snapshot and reverts whatever changed in the meantime. Nothing is
 * enqueued here, so there is nothing for a later flush to write.
 *
 * ⚠️ THE CALLER NOW OWNS THE INDEX HALF. Write the records, then flush the overlay
 * in a `finally` — do not rely on `beforeExit`, which `SIGKILL` and
 * `process.exit()` skip. Until that flush, each written child is torn
 * `record=NEW, index=OLD`, which is the direction the `set-parent` heal branch
 * repairs on a re-run. Forget the flush entirely and the run leaves a store that
 * only a re-run fixes.
 */
export async function writeSessionRecordAuthorizingParentWithoutIndex(
  record: SessionRecord,
): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "checkpoint",
    preserveLifecycle: true,
    authoritative: { parent: true },
    skipIndexUpdate: true,
  });
}

/**
/**
 * THE ONE AUTHORISED WRITER OF THE SEAT HOLDER HALF — B2's activation
 * (succession) write, and nothing else (D1, `ACTIVATION-PROTOCOL.md` §2.7).
 *
 * ⚠️ WITHOUT `authoritative.seatHolder` THE FLIP IS A SILENT NO-OP, exactly as
 * `writeSessionRecordAuthorizingParent` warns for its own group:
 * `writeSessionRecordInternal` re-reads `<id>.json` and
 * `preserveSeatHolderFieldsForPersist` puts the OLD `holderActive` straight
 * back, so a succession that mutates the record and calls plain
 * `writeSessionRecord` writes the record it started from — exit 0,
 * correct-looking output, the seat still mirroring the retired holder.
 *
 * ⚠️ NO INDEX UPDATE — THE CALLER OWNS THE INDEX HALF, and here that is
 * structural rather than an optimisation. An activation is TWO record writes
 * (retire the predecessor, activate the successor) that must reach the index as
 * ONE atomic projection: a per-record index update between them publishes an
 * index with two active holders or none. So both writes skip, and phase 4 brings
 * the index level with a single `overlaySessionIndexEntries` call carrying both
 * entries — one lock, one index write.
 *
 * 🛑 SKIPS, IT DOES NOT DEFER — the distinction `writeSessionRecordAuthorizingParentWithoutIndex`
 * documents at length applies verbatim: a deferred write would leave a
 * whole-entry SNAPSHOT in the pending map, and any later flush would write that
 * snapshot and revert whatever changed meanwhile. For an active-holder pointer
 * that is a routing failure, not a cosmetic one. Nothing is enqueued here, so
 * there is nothing for a later flush to write.
 *
 * ⚠️ FLUSH THE OVERLAY IN A `finally`, never relying on `beforeExit`, which
 * `SIGKILL` and `process.exit()` skip. Until that flush each written record is
 * torn `record=NEW, index=OLD` — the direction the succession heal repairs on a
 * re-run, and never one that routes to the retired holder.
 *
 * ⚠️ DO NOT "simplify" this to `writeSessionRecordWithLifecycle`. That bypass
 * disables preservation for EVERY lifecycle field, so a concurrent rename, close
 * or favourite-toggle landing in the read→write window is lost — a bigger hole
 * than the one this closes. This write is authoritative for THREE FIELDS and
 * ordinary for all the rest, which is the entire point of the flag.
 */
export async function writeSessionRecordAuthorizingSeatHolderWithoutIndex(
  record: SessionRecord,
): Promise<void> {
  await writeSessionRecordInternal(record, {
    messagePersistence: "checkpoint",
    preserveLifecycle: true,
    authoritative: { seatHolder: true },
    skipIndexUpdate: true,
  });
}

/**
 * Read-preserve the four parent-linkage fields — the group `sessions set-parent`
 * and acpx-ui's `PATCH /api/sessions/:id/parent` own (brick c99f9994).
 *
 * Kept a NAMED function, like `preserveLastTurnProviderForPersist` below, so the
 * write path reads as a list of the properties it protects and a refactor tidying
 * the block above cannot quietly drop it.
 *
 * 🛑 CALLED OUTSIDE THE `preserveLifecycle` BRANCH, AND THAT PLACEMENT IS THE FIX —
 * exactly as `preserveLastTurnProviderForPersist` documents one field over. It sat
 * INSIDE that branch when this shipped, which looked right and left the real
 * clobberer untouched: `session-control.ts`'s `closeSession` reads the record at
 * entry, then runs the whole owner-termination sequence (drain → ask the owner to
 * close → SIGTERM, grace, SIGKILL, grace → terminate the adapter) and only THEN
 * writes that now-multi-second-stale record through
 * `writeSessionRecordAtBoundaryWithLifecycle`, i.e. `preserveLifecycle: false`. A
 * `set-parent` landing inside that window was completely undone — record, index
 * entry and derived edge — while the CLI exited 0 reporting the child under
 * `moved[]`. (Found by the test-engineer with a positive control, brick c99f9994
 * F2; the window is ≥2 s and GROWS with how long the owner takes to die, i.e. it
 * is widest exactly when a handover is most likely.)
 *
 * ⚠️ `repository.ts` used to have its OWN `closeSession` too, which read and wrote
 * adjacently and never was stale — reasoning about the wrong one of the two is what
 * let this ship. That one is DELETED (brick ae547131 §8.1; it also SIGKILLed
 * `record.pid` with no identity guard at all), so `session-control.ts`'s is the only one.
 *
 * ⚠️ UNCONDITIONAL — disk wins, it does NOT merely fill an absence. The
 * `last_turn_provider` style ("disk only fills an absence") is wrong here: the
 * lost update being closed IS a stale in-memory record carrying the OLD parent,
 * which a fill-an-absence preserve would let through unchanged.
 *
 * ⚠️ And that is safe only because NOTHING assigns a parent outside record
 * CONSTRUCTION (`session-management.ts:254-263,629,909`,
 * `command-handlers.ts:855-856,3047-3048`, `runtime.ts:2421`) — at which point no
 * `<id>.json` exists yet, `readPersistedLifecycle` returns undefined, and this is a
 * no-op. There is no legitimate daemon write for it to suppress. **Add a parent
 * write anywhere else and this analysis expires — re-run that grep.**
 *
 * The one authorised writer bypasses it through `authoritative.parent`; see
 * `writeSessionRecordAuthorizingParent`.
 */
function preserveParentLinkageForPersist(
  record: SessionRecord,
  persistedLifecycle: PersistedSessionLifecycle | undefined,
  authoritative: WriteAuthoritativeFields | undefined,
): void {
  // The gates live INSIDE the named function, not at the call site, so the write
  // path carries one unconditional call that a refactor cannot quietly re-gate on
  // `preserveLifecycle` — which is precisely how F2 shipped.
  if (!persistedLifecycle || authoritative?.parent === true) {
    return;
  }
  record.parentSessionId = persistedLifecycle.parentSessionId;
  record.parentSessionUrl = persistedLifecycle.parentSessionUrl;
  record.parentSetAt = persistedLifecycle.parentSetAt;
  record.spawnedBySessionId = persistedLifecycle.spawnedBySessionId;
  // `parentSeatId` is the LINKAGE half of the seat group (D1) and it belongs
  // here rather than in its own preserve, because its writer is already here:
  // `applyParentToRecord` sets it on the line after `parentSessionId`, one
  // writer, one call site, one fact ("who is my parent"). It therefore rides
  // the SAME `authoritative.parent` gate above — `set-parent` declares that
  // flag today and gains nothing new. Derived from the partition in
  // `seat-fields.ts`, never hand-listed here.
  copySeatLinkageFields(record, persistedLifecycle);
}

/**
 * Read-preserve the HOLDER half of the seat group — `seatId`, `holderOrdinal`
 * and `holderActive` — across every write, including the privileged ones
 * (D1, brick b64dfbb3, `ACTIVATION-PROTOCOL.md` §3.5).
 *
 * THE DEFECT THIS CLOSES IS `c99f9994` F2's, ONE FIELD GROUP OVER, and it was
 * latent rather than absent: `PersistedSessionLifecycle` carried no seat field
 * at all, so nothing preserved one on ANY path. `session-control.ts`'s
 * `closeSession` reads the record at entry, then drains → asks the owner to
 * close → SIGTERM, grace, SIGKILL, grace → kills the adapter, and only THEN
 * writes that now-multi-second-stale record through
 * `writeSessionRecordAtBoundaryWithLifecycle` (`preserveLifecycle: false`).
 * An activation flip landing in that window was silently undone on the record,
 * and then faithfully projected into the index by `overlaySessionIndexEntries`
 * doing exactly what it promises. The close exits 0.
 *
 * ⚠️ NOBODY HAD HIT IT YET, AND B2 IS PRECISELY WHEN THEY WOULD. `seatId` and
 * `holderOrdinal` are write-once at creation, so a stale copy carries the SAME
 * value and the clobber is real but unobservable. `holderActive` is the first
 * seat field that ever changes after creation — and the succession write is the
 * thing that changes it. Measured on devbox 2026-09-28: 388 seats, 388 distinct
 * ids, 388 `holderActive === true`, every seat single-holder. No succession had
 * ever run, so no state had ever existed in which the mirror could disagree.
 *
 * 🛑 CALLED OUTSIDE THE `preserveLifecycle` BRANCH, AND THAT PLACEMENT IS THE
 * FIX — the same placement, for the same reason, as
 * `preserveParentLinkageForPersist` above, whose own comment records that it
 * *"sat INSIDE that branch when this shipped, which looked right and left the
 * real clobberer untouched."* The clobberer here is the PRIVILEGED write, which
 * bypasses that branch by design. A preserve scoped to "the close path" would
 * repeat the same mistake a third time: the close is the WIDEST window, not the
 * only one — a live owner's ordinary checkpoint flush of a stale in-memory
 * record is a second, permanent one that needs no crash at all.
 *
 * ⚠️ UNCONDITIONAL — DISK WINS. It does NOT merely fill an absence. The
 * `last_turn_provider` style below would be the NO-OP FORM OF THIS FIX:
 * `holderActive` is exactly the field that changes, so the lost update being
 * defended IS a stale in-memory record carrying the OLD `true`, which a
 * fill-an-absence preserve lets through unchanged. Same argument
 * `preserveParentLinkageForPersist` already makes for its own group.
 *
 * ⚠️ AND THAT IS SAFE ONLY WHILE THIS ENUMERATION HOLDS — IT EXPIRES.
 * Nothing assigns `seatId`, `holderOrdinal` or `holderActive` outside record
 * CONSTRUCTION (`session-management.ts:258-260` for normal-create and
 * fork/copy, `runtime.ts:2502-2504` for the subagent shadow path) — at which
 * point no `<id>.json` exists yet, `readPersistedLifecycle` returns undefined,
 * and this is a no-op — and the ONE authorised writer, B2's activation, which
 * bypasses by NAME through `authoritative.seatHolder`. Re-verified at this
 * branch point (acpx db49b08b): zero property assignments to any of the three
 * anywhere in `src/`, with `parentSeatId` 12 files / `writeSessionRecordInternal`
 * 3 as positive controls and a fresh negative control at 0.
 * **ADD A `holderActive` (or `seatId` / `holderOrdinal`) WRITE ANYWHERE ELSE AND
 * THIS ANALYSIS EXPIRES — re-run that grep:**
 *     git grep -n -E 'holderActive|holderOrdinal|seatId' -- 'src/**\/*.ts'
 * and classify every hit as writer / carrier / type / read before trusting this
 * preserve again. A correct enumeration with no expiry note is correct once.
 *
 * ⚠️ `repository.ts` once had a same-named `closeSession` of its own (deleted,
 * brick ae547131 §8.1); reasoning about the wrong one of the two is what let the
 * original defect ship. `session-control.ts`'s is the one meant here.
 */
function preserveSeatHolderFieldsForPersist(
  record: SessionRecord,
  persistedLifecycle: PersistedSessionLifecycle | undefined,
  authoritative: WriteAuthoritativeFields | undefined,
): void {
  // The gates live INSIDE the named function, not at the call site, for the
  // reason the sibling preserve states: the write path then carries one
  // unconditional call that a refactor cannot quietly re-gate on
  // `preserveLifecycle` — which is precisely how F2 shipped.
  if (!persistedLifecycle || authoritative?.seatHolder === true) {
    return;
  }
  copySeatHolderFields(record, persistedLifecycle);
}

function applyPersistedLifecycleForWrite(
  record: SessionRecord,
  persistedLifecycle: PersistedSessionLifecycle | undefined,
): void {
  if (!persistedLifecycle) {
    return;
  }
  record.closed = persistedLifecycle.closed;
  record.closedAt = persistedLifecycle.closedAt;
  record.reopenedAt = persistedLifecycle.reopenedAt;
  record.favorite = persistedLifecycle.favorite;
  record.favoritedAt = persistedLifecycle.favoritedAt;
  // `template` is an acpx-ui-owned marker the daemon/agent never authors, so the
  // agent-exit checkpoint flush of a (possibly stale) in-memory record must adopt
  // the on-disk value rather than overwrite it — same read-preserve contract as
  // closed/favorite. Without this, marking a template while its agent is live
  // then letting the agent gracefully disconnect (connection_close) clobbers the
  // marker and the template silently vanishes from ?view=templates (FW-16).
  record.template = persistedLifecycle.template;
  // Keep updated_at monotonic: a stale in-memory flush must not roll it back below
  // what is already on disk (e.g. the template-mark write). A genuinely newer
  // in-memory value still wins.
  if (
    persistedLifecycle.updatedAt !== undefined &&
    persistedLifecycle.updatedAt > record.updated_at
  ) {
    record.updated_at = persistedLifecycle.updatedAt;
  }
}

/** Counter name for a blocked `closed:true->false` regression. Read it via
 * `getPerfMetricsSnapshot()` — mirrors `REENTRANT_RECORD_WRITE_COUNTER`'s
 * shape, the nearest existing precedent for "this must never happen in
 * product, make it both loud and countable." */
export const CLOSED_REGRESSION_BLOCKED_COUNTER = "session.closed_regression_blocked";

function reportClosedRegressionBlocked(acpxRecordId: string, mechanism: string): void {
  incrementPerfCounter(CLOSED_REGRESSION_BLOCKED_COUNTER);
  // Always loud, deliberately NOT deduped like the reentrant-write warning:
  // this guard refusing is itself the finding every time it happens, not a
  // single-shot notice of a condition that then persists for the process's
  // lifetime.
  process.stderr.write(
    `[acpx] 🛑 refused a closed:true->false write for session ${acpxRecordId} — the ` +
      `in-memory record carried no valid, fresh reopen warrant (${mechanism}). The ` +
      `disk's closed:true was restored instead of being overwritten, and the rest of ` +
      `this write still landed. If this session was genuinely meant to reopen, use ` +
      `'acpx sessions reopen ${acpxRecordId}' (brick 1bfb95ed deliverable 3).\n`,
  );
}

// EXACTLY the shape `isoNow()` (a few hundred lines below) produces —
// `new Date().toISOString()`. Round II of this guard (Lane C / test-engineer,
// brick 1bfb95ed) measured that an UNVALIDATED warrant string sorts as
// "newer than any real timestamp" whenever it starts with a letter ('z' >
// any digit, lexicographically) — so a stale in-memory copy carrying garbage
// in `reopenedAt` defeated the first version of this check outright. A
// non-UTC offset (`+02:00`) is a second, subtler failure of the same root
// cause: it is a VALID timestamp but sorts WRONG against its own UTC
// equivalent as a bare string. Requiring the exact `toISOString()` shape
// removes both classes at once, not merely the specific strings that
// exposed them.
const WARRANT_FORMAT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * A validated warrant: present, exactly `toISOString()`-shaped, and not
 * claiming a moment in the future. The future-bound guards against
 * ACCIDENTAL clock skew in a writer-supplied timestamp, not a determined
 * writer — `now` is computed by this same process evaluating the warrant, so
 * a writer willing to lie about `reopenedAt` can lie about its own clock
 * identically. This is a type GUARD, not just a boolean check, so a caller
 * that narrows on it gets `reopenedAt: string` back without re-asserting it.
 */
function isValidBoundedWarrant(reopenedAt: string | undefined): reopenedAt is string {
  return reopenedAt !== undefined && WARRANT_FORMAT_RE.test(reopenedAt) && reopenedAt <= isoNow();
}

/**
 * THE warrant check, against a PRE-WRITE disk basis.
 *
 * `comparisonBasis` is `undefined` only when disk could not be stat'd AT ALL
 * — the totally-blind case, where a validated/bounded warrant is the best
 * authorization available because there is nothing else to compare it
 * against. Every other caller resolves a concrete basis first — `closed_at`
 * when present, else the file's own pre-write mtime (Lane C's A5/A6
 * findings) — via {@link resolveMonotonicityBasis}.
 *
 * Strict `>`: an EXACT match is refused, not accepted — equality is not
 * evidence of a NEWER authorization (ruled explicitly; granularity is not a
 * concern on this filesystem — mtimes measured sub-second).
 */
function warrantAuthorizesReopen(
  reopenedAt: string | undefined,
  comparisonBasis: string | undefined,
): boolean {
  if (!isValidBoundedWarrant(reopenedAt)) {
    return false;
  }
  return comparisonBasis === undefined || reopenedAt > comparisonBasis;
}

/**
 * `closed_at` when it is a genuine string — no I/O. Otherwise (absent, or a
 * non-string value — Lane C's A5 and A6, the same degradation via two
 * corruption vectors) falls back to the file's own pre-write mtime, via
 * `fs.stat` — NEVER `fs.readFile`, deliberately: this runs on every write
 * whose in-memory `closed` is `false`, which is most writes in the system,
 * and `fs.stat` alone keeps that path outside any budget keyed on record
 * reads (measured: `session-reparent.test.ts`'s `--children-of` read-count
 * budget, which an earlier version of this function broke by reading the
 * whole file unconditionally).
 */
async function resolveMonotonicityBasis(
  acpxRecordId: string,
  diskClosedAt: string | undefined,
): Promise<string | undefined> {
  if (diskClosedAt !== undefined) {
    return diskClosedAt;
  }
  try {
    const mtimeMs = (await fs.stat(sessionFilePath(acpxRecordId))).mtimeMs;
    return new Date(mtimeMs).toISOString();
  } catch {
    return undefined;
  }
}

function applyMonotonicityDecision(
  record: SessionRecord,
  diskClosedAt: string | undefined,
  comparisonBasis: string | undefined,
  mechanism: string,
): void {
  if (warrantAuthorizesReopen(record.reopenedAt, comparisonBasis)) {
    return;
  }
  record.closed = true;
  record.closedAt = diskClosedAt;
  reportClosedRegressionBlocked(record.acpxRecordId, mechanism);
}

type RecordClosedStateWithMtime =
  | {
      contentReadable: true;
      closed: RawRecordFieldState;
      closedAt: RawRecordFieldState;
      mtimeMs: number;
    }
  | { contentReadable: false; mtimeMs: number };

/**
 * Content AND mtime, read in the SAME STEP so they cannot drift apart — a
 * later edit that moves the `stat` to a different line, or splits it into a
 * separate function, silently reintroduces the exact race this closes (Lane
 * C: `reopenSession` stamps its warrant and THEN writes, so stat-ing the file
 * AFTER a write always trivially passes; the comparison basis must be the
 * disk state as it stood BEFORE this write, which is what calling this
 * ahead of the actual `fs.writeFile`/rename gives for free).
 *
 * Used ONLY by the monotonicity guard below. Deliverable (4)'s own
 * post-close read-back keeps using {@link readRawRecordClosedState}
 * unchanged — this is a sibling, not a replacement.
 *
 * `contentReadable:false` on anything short of ENOENT (a schema-invalid body
 * — Lane A's R2 — a truncated read racing a concurrent rename, EACCES,
 * EISDIR, …) rather than throwing: `stat` succeeds in every one of those
 * cases (measured), so the guard still has a usable pre-write mtime even
 * when the content itself cannot be trusted. ENOENT is the one failure this
 * lets propagate — the guard's own legitimately-new-record case.
 *
 * ⚠️ A DANGLING SYMLINK ALSO GIVES ENOENT HERE (`fs.stat` follows symlinks by
 * default), so it reads as legitimately-new rather than unreadable. Measured
 * dead on this store (0 symlinks found; a freshly created one WAS found by
 * the identical check, so the probe discriminates) — named so a later reader
 * does not have to rediscover it before trusting this function near one.
 */
async function readRecordClosedStateWithMtime(
  acpxRecordId: string,
): Promise<RecordClosedStateWithMtime> {
  const filePath = sessionFilePath(acpxRecordId);
  // `stat` FIRST, unconditionally, and let ENOENT propagate from HERE — never
  // reorder this below the content read, which would attempt to parse a
  // nonexistent file first and throw a different, misleading error instead.
  const mtimeMs = (await fs.stat(filePath)).mtimeMs;
  try {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
    return {
      contentReadable: true,
      closed: Object.hasOwn(raw, "closed")
        ? { present: true, value: raw.closed }
        : { present: false },
      closedAt: Object.hasOwn(raw, "closed_at")
        ? { present: true, value: raw.closed_at }
        : { present: false },
      mtimeMs,
    };
  } catch {
    return { contentReadable: false, mtimeMs };
  }
}

/**
 * THE MONOTONICITY GUARD (brick 1bfb95ed deliverable 3). Despite the name,
 * READ THIS FIRST: on the measured evidence (Lane C / test-engineer, round
 * II), the FORMAT-VALIDATION half ({@link WARRANT_FORMAT_RE},
 * {@link isValidBoundedWarrant}) is doing more work than the ORDERING half.
 * The live defects that actually reached disk were malformed input (a bare
 * string beating any timestamp lexicographically; a non-UTC offset sorting
 * wrong against its own UTC equivalent), not mis-ordered input — a reader
 * who assumes "monotonicity" means "just a comparison" will reach for the
 * wrong half when this ever needs touching again.
 *
 * A write may clear `closed:true` only when the record carries a WARRANT
 * RECORDED ON THE RECORD ITSELF — `reopenedAt`, validated (see
 * {@link isValidBoundedWarrant}) and strictly newer than a pre-write disk
 * basis — never merely because some caller intended it. An exemption keyed
 * on WHICH VERB called this is not an exemption at all: Lane A's forensics
 * (brick 1bfb95ed FINDINGS.md §1f)
 * found the specimen's own write went through the sanctioned reopen ROUTE,
 * so a verb-keyed guard would not have caught it. This guard does not try
 * to — see the brick for why that is a defensible, disclosed scope limit,
 * not an oversight.
 *
 * 🛑 ROUND II (test-engineer / Lane C): the first version of this guard
 * compared an UNVALIDATED `reopenedAt` against `closed_at` ALONE, and was
 * silently defeated three ways — see {@link WARRANT_FORMAT_RE} and
 * {@link warrantAuthorizesReopen}'s docs for the mechanisms and the fix.
 *
 * 🛑 CALLED UNCONDITIONALLY, OUTSIDE THE `preserveLifecycle` BRANCH — same
 * placement, same reason, as `preserveParentLinkageForPersist` /
 * `preserveSeatHolderFieldsForPersist` above: the clobberer this closes is
 * reachable from the PRIVILEGED path, which bypasses that branch by design.
 *
 * On refusal: forces `record.closed`/`record.closedAt` back to what the disk
 * genuinely holds (or, when disk itself is unreadable, to `true` with
 * whatever `closedAt` is already in memory — there is no prior value to
 * restore) and reports loudly via {@link reportClosedRegressionBlocked},
 * EVERY refusal path, including the two that were silent in round I. It does
 * NOT throw: the rest of the record this write carries is real, unrelated
 * state (per the sub-HoD's ruling) — discarding the whole write to punish
 * one field would be strictly worse than correcting that field alone.
 *
 * Takes `persistedLifecycle` — the SAME read `writeSessionRecordInternal`
 * already performed — and reuses it whenever available
 * ({@link applyMonotonicityVerdictFromPersisted}): this runs on every write
 * whose in-memory `closed` is `false` (most writes), so an UNCONDITIONAL
 * extra `fs.readFile` here would double that cost for every ordinary open
 * session. Measured: an earlier version that always re-read the file broke
 * `session-reparent.test.ts`'s "--children-of reads a FIXED number of
 * records" budget. Only falls back to its own independent read
 * ({@link readRecordClosedStateWithMtime}) when `persistedLifecycle` is
 * itself `undefined` — i.e. the ordinary read already failed, which is
 * exactly Lane A's R2/§1d mechanism and genuinely needs a second look the
 * raw way.
 */
async function enforceClosedMonotonicityForWrite(
  record: SessionRecord,
  persistedLifecycle: PersistedSessionLifecycle | undefined,
): Promise<void> {
  if (record.closed !== false) {
    return;
  }
  if (persistedLifecycle !== undefined) {
    await applyMonotonicityVerdictFromPersisted(record, persistedLifecycle);
    return;
  }

  let state: RecordClosedStateWithMtime;
  try {
    state = await readRecordClosedStateWithMtime(record.acpxRecordId);
  } catch (error) {
    handleUnstattableRecordDuringMonotonicityCheck(record, error);
    return;
  }
  applyMonotonicityVerdict(record, state);
}

// THE FAST PATH — reuses the read `writeSessionRecordInternal` already
// performed. No I/O at all unless disk genuinely says `closed:true` AND
// `closed_at` is missing/non-string (Lane C's A5/A6 — see
// `resolveMonotonicityBasis`), in which case the ONE fallback is a stat, not
// a read.
async function applyMonotonicityVerdictFromPersisted(
  record: SessionRecord,
  persistedLifecycle: PersistedSessionLifecycle,
): Promise<void> {
  if (persistedLifecycle.closed !== true) {
    return;
  }
  const basis = await resolveMonotonicityBasis(record.acpxRecordId, persistedLifecycle.closedAt);
  applyMonotonicityDecision(record, persistedLifecycle.closedAt, basis, "no valid warrant");
}

// Split out of `enforceClosedMonotonicityForWrite` to keep that function's
// own complexity under the lint ceiling — same tactic as `applyCloseExitCode`
// in command-handlers.ts (deliverable 4).
function handleUnstattableRecordDuringMonotonicityCheck(
  record: SessionRecord,
  error: unknown,
): void {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return; // legitimately no record yet (a fresh session being created)
  }
  // Cannot even stat the file — the totally-blind case. No basis to compare
  // against at all; a validated, non-future warrant is the only thing that
  // can authorize a regression here.
  if (!warrantAuthorizesReopen(record.reopenedAt, undefined)) {
    record.closed = true;
    reportClosedRegressionBlocked(record.acpxRecordId, "disk unreadable (cannot stat)");
  }
}

// THE RAW-FALLBACK PATH — the ordinary read already failed, so this is the
// one legitimate place an extra readFile+stat belongs (Lane A's R2/§1d).
// Content unreadable (schema-invalid, truncated, …) but stat succeeded — we
// cannot PROVE disk is not `closed:true`, so treat it as if it were (the
// conservative, fail-closed read). Content readable but genuinely not
// `closed:true` returns `undefined` — nothing to protect against either way.
function diskClosedAtOrAssumedClosed(
  state: RecordClosedStateWithMtime,
): { closedAt: string | undefined } | undefined {
  if (!state.contentReadable) {
    return { closedAt: undefined };
  }
  if (!state.closed.present || state.closed.value !== true) {
    return undefined;
  }
  const closedAt =
    state.closedAt.present && typeof state.closedAt.value === "string"
      ? state.closedAt.value
      : undefined;
  return { closedAt };
}

function applyMonotonicityVerdict(record: SessionRecord, state: RecordClosedStateWithMtime): void {
  const diskState = diskClosedAtOrAssumedClosed(state);
  if (diskState === undefined) {
    return;
  }
  const basis = diskState.closedAt ?? new Date(state.mtimeMs).toISOString();
  applyMonotonicityDecision(
    record,
    diskState.closedAt,
    basis,
    state.contentReadable ? "no valid warrant" : "content unreadable, no valid warrant",
  );
}

/**
 * Fill an ABSENT `acpx.last_turn_provider` from what is already on disk.
 *
 * Kept a named function rather than three inline lines so the write path reads as
 * a list of the properties it protects — and so this one cannot be dropped by a
 * refactor that tidies the block above it.
 */
function preserveLastTurnProviderForPersist(
  record: SessionRecord,
  persistedAcpx: SessionAcpxState | undefined,
): void {
  const onDisk = persistedAcpx?.last_turn_provider;
  if (onDisk && !record.acpx?.last_turn_provider) {
    record.acpx = { ...record.acpx, last_turn_provider: onDisk };
  }
}

/** Membership-immediate / scalar-throttled (W2.3), plus the per-write opt-in a
 *  re-parent needs — see `writeSessionRecordAuthorizingParent`. Named rather than
 *  inlined so the opt-in cannot be mistaken for a tweak of the general rule. */
function indexWriteIsImmediate(options: {
  preserveLifecycle: boolean;
  immediateIndexUpdate?: true;
}): boolean {
  return options.immediateIndexUpdate === true || !options.preserveLifecycle;
}

/**
 * The index half of a record write. Membership-immediate / scalar-throttled
 * (W2.3); the privileged lifecycle path (close/favorite) always writes
 * immediately — human-frequency and freshness-sensitive.
 *
 * ⚠️ `skipIndexUpdate` writes NOTHING and ENQUEUES NOTHING — it is not a defer.
 * The caller owns the index half; see
 * `writeSessionRecordAuthorizingParentWithoutIndex` for why that distinction is
 * the whole point and what a deferred snapshot would do instead.
 */
async function updateIndexForWrittenRecord(
  sessionDir: string,
  record: SessionRecord,
  fileName: string,
  options: {
    preserveLifecycle: boolean;
    immediateIndexUpdate?: true;
    skipIndexUpdate?: true;
  },
): Promise<void> {
  if (options.skipIndexUpdate === true) {
    return;
  }
  // C10 / block A8: NO INDEX HALF in an agent pod's record write. The index is the control pod's
  // file (K7 rule 1); the atrium server projects this record into it (`src/index-projection.ts`).
  if (isBoxWideFileInAgentPod(sessionIndexPath(sessionDir))) {
    return;
  }
  await updateSessionIndexForRecordWrite(sessionDir, toSessionIndexEntry(record, fileName), {
    immediate: indexWriteIsImmediate(options),
  });
}

/**
 * A-65 / C3.5 (iv) — THE UNKNOWN TOP-LEVEL KEYS A LOCKED WRITE PUTS BACK: those of the record as it stands on
 * disk NOW, read under the record's lock like every merge above — DISK WINS, and the caller's carrier is used
 * only when there is no readable record on disk (a new file). Two cases need the disk and not the copy: a
 * writer that rebuilt its record without the parsed original, and a copy the owner loaded at the start of a
 * long turn, before a newer release added the field.
 *
 * ⚠️ DO NOT NARROW THIS TO THE COPY'S CARRIER ALONE: that is the stale-copy loss (row 65.4 of
 * `test/unknown-top-level-fields.test.ts`). ⚠️ AND DO NOT UNION THE TWO: a key a newer release deliberately
 * removed from disk would come back from an older writer's stale carrier (row 65.5).
 */
function unknownFieldsForWrite(
  record: SessionRecord,
  fresh: PersistedSessionLifecycle | undefined,
): Readonly<Record<string, unknown>> | undefined {
  return fresh === undefined ? record[UNKNOWN_TOP_LEVEL_FIELDS] : fresh.unknownTopLevelFields;
}

/** Brick dce67687, HoD call B: a turn's own write clears the mark; every other write carries the disk's. */
function markForWrite(
  authoritative: boolean,
  fresh: PersistedSessionLifecycle | undefined,
): RecordPersistFailure | undefined {
  return authoritative ? undefined : fresh?.persistFailure;
}

/** The carried mark back on the serialized record (the serializer never emits `persist_failure` itself). */
function withCarriedMark(
  persisted: Record<string, unknown>,
  mark: RecordPersistFailure | undefined,
): Record<string, unknown> {
  if (mark !== undefined) {
    persisted.persist_failure = mark;
  }
  return persisted;
}

async function writeSessionRecordInternal(
  record: SessionRecord,
  options: {
    messagePersistence: "checkpoint" | "boundary";
    preserveLifecycle: boolean;
    /** Field groups this write is AUTHORITATIVE for — preserved for every other
     * field, taken from the in-memory record for these. See
     * `writeSessionRecordAuthorizingParent`. */
    authoritative?: WriteAuthoritativeFields;
    /** Bypass the coalescing index queue for this write only. See
     * `writeSessionRecordAuthorizingParent` for why a re-parent needs it and why
     * it is NOT expressed by changing the general rule below. */
    immediateIndexUpdate?: true;
    /** Write NO index update at all — the caller updates the index itself. See
     * `writeSessionRecordAuthorizingParentWithoutIndex`; a skip, never a defer. */
    skipIndexUpdate?: true;
    /** Boundary writes only: see `writeSessionRecordAtBoundary`. */
    logThrough?: SessionMessage;
    /** How the write treats the messages log and the inline entries (C3.5 (ii)): see `MessageWriteMode`. */
    messageWrite?: MessageWriteMode;
  },
): Promise<void> {
  // ⚠️ THE ARCHIVED-RECORD WRITE GUARD, PLACED HERE **BY CONSTRUCTION**. All four
  // exported write entrypoints (`writeSessionRecord`, `...AtBoundary`,
  // `...WithLifecycle`, `...AtBoundaryWithLifecycle`) funnel through this one
  // function, so guarding it covers every mutating path without enumerating them —
  // and a fifth entrypoint added later inherits the guard instead of forgetting it.
  //
  // Without it the failure is silent and wrong rather than loud: every write path
  // computes its target from `sessionFilePath()`, which is the HOT dir, so writing
  // a record resolved out of the archive would RE-CREATE it hot while its sidecars
  // stayed archived — a session listed with a truncated transcript, and no error.
  if (isArchivedRecord(record)) {
    throw new SessionArchivedError(record.acpxRecordId);
  }
  await measurePerf("session.write_record", async () => {
    await ensureSessionDir();

    const sessionDir = sessionBaseDir();
    const logPath = messagesLogPath(sessionDir, record.acpxRecordId);

    const file = sessionFilePath(record.acpxRecordId);
    // 🛑 READ -> MERGE -> RENAME RUNS UNDER THE RECORD'S OWN LOCK FILE (`record-file-lock.ts`), and
    // ONLY that span: never the messages-log flush above, never the index update below. The
    // re-read alone still lost 3-4 of 20 cross-process ops per pair under load; the lock is what
    // takes that to zero for every writer that goes through this function.
    // C3.2 A-4: a publish that finds its lock broken under it publishes nothing and starts again.
    const sidecar: SidecarOptions = {
      boundary: options.messagePersistence === "boundary",
      logThrough: options.logThrough,
      mode: options.messageWrite ?? "own",
    };
    // 🛑 BRICK dce67687 D1 — this write's outcome is NOTED by `noteLockedWriteOutcome` below, the one
    // place every record write passes: a throw from this locked region schedules the session's
    // `persist_failure` mark (D2) and marks the error for the delivery mapper (D4), then the SAME error
    // object is rethrown. Do not wrap it, and do not move the noting into a caller.
    const authoritative = hasRecordPersistAuthority(record);
    const lockedWrite = retryOnLostRecordLock(file, () =>
      withRecordFileLock(file, async (lock) => {
        // 🛑 THE DISK READ THAT EVERY MERGE BELOW USES IS TAKEN HERE — AFTER THE MESSAGES-LOG FLUSH,
        // IMMEDIATELY BEFORE THE TEMP-WRITE + RENAME — AND THAT PLACEMENT IS THE FIX (brick eb4c8d06).
        // Session writes no longer go through any lock, so two processes writing one record are
        // ordered only by these merges. Read before the flush (as it was, or from a snapshot the
        // CALLER read even earlier, which the live checkpoint passed in until 2026-10-05), a close,
        // re-parent, favourite or metadata patch landing during the flush was overwritten by this
        // write: measured 1-13 lost updates per 20 cross-process ops per pair
        // (`test/outbox-writer-pairs.test.ts`). Moving the read here shrinks the window to
        // read -> rename. Do not hoist it back above the flush, and do not feed it a caller's snapshot.
        const freshPersisted = await readPersistedLifecycle(record.acpxRecordId);
        const persistedMetadata = freshPersisted?.metadata;
        // 🛑 C3.5 (i), A-60: THE MESSAGES-LOG WORK RUNS HERE, INSIDE THE RECORD'S LOCK, ON THE LOG AS IT
        // IS NOW — never before the lock from a copy read earlier. The old flush ran above the lock and
        // truncated the log to this writer's remembered watermark, which erased whatever another writer
        // appended after the read (the c917d9c9 probe: a default close of a mid-turn session replaced
        // the turn's final reply with the partial the close had read). Do not hoist it back out.
        const inlineMessages = await publishMessagesUnderLock(
          record,
          logPath,
          freshPersisted,
          sidecar,
        );

        if (options.preserveLifecycle) {
          applyPersistedLifecycleForWrite(record, freshPersisted);
        }
        // 🛑 THE PARENT LINKAGE, PRESERVED UNCONDITIONALLY — OUTSIDE the branch above,
        // and that placement IS the fix (see `preserveParentLinkageForPersist`). The
        // write that clobbers a re-parent is the PRIVILEGED one — `session-control.ts`'s
        // `closeSession`, which bypasses that branch by design and writes a record it
        // read seconds earlier, before the owner-termination wait. `freshPersisted`, not
        // the caller's snapshot: disk is the authority for who the parent is, and a
        // caller-supplied lifecycle can predate the re-parent by a whole turn.
        //
        // ⚠️ The ONE writer that must beat this is `set-parent` itself, and it does so
        // by NAME through `authoritative.parent` — not by being privileged. Remove that
        // gate and the verb becomes a silent no-op (§1.2 leg b); remove this call and a
        // close in flight silently undoes a re-parent (F2). One test pins BOTH
        // directions together, because fixing either one alone still looks green.
        preserveParentLinkageForPersist(record, freshPersisted, options.authoritative);
        // 🛑 THE SEAT HOLDER HALF, PRESERVED UNCONDITIONALLY — same placement and
        // the same reason as the parent linkage immediately above, and `freshPersisted`
        // for the same reason too: disk is the authority for which holder is active,
        // and a caller-supplied lifecycle can predate the succession by a whole turn.
        //
        // ⚠️ The ONE writer that must beat this is B2's activation, and it does so by
        // NAME through `authoritative.seatHolder` — not by being privileged. Remove
        // that gate and the succession verb becomes a silent no-op; remove this call
        // and a close in flight silently undoes the flip, leaving the active-holder
        // mirror pointing at the retired holder. One test pins BOTH directions,
        // because fixing either one alone still looks green.
        preserveSeatHolderFieldsForPersist(record, freshPersisted, options.authoritative);
        mergeRecordMetadataForPersist(record, persistedMetadata);
        // Same baseline-diff protection metadata gets (2c848d3), extended to the
        // pinned model: a stale/dropped write can't regress a record-pinned model,
        // while a deliberate set-model/subscription-switch/new --model still wins.
        mergeRecordPinnedModelForPersist(record, freshPersisted?.acpx);
        // 🛑 THE DURABLE OPTIONS (output style, effort, mode, policy toggles), SAME BASELINE-DIFF
        // PROTECTION, UNCONDITIONAL — brick://34f5f588. The turn's prompt-start write put back the
        // `record.acpx` it had cloned at load, reverting an `acpx set outputStyle` accepted in
        // between; only the live checkpoint merged these, no other writer did.
        mergeRecordDurableOptionsForPersist(record, freshPersisted?.acpx);
        // 🛑 `acpx.sleeping` ONLY GOES ONE WAY — brick://56d160be. The turn's live checkpoint put
        // back the pre-wake `record.acpx` it held, flag included, after the materialisation had
        // cleared it: `acp_session_id` set AND `sleeping` present, shown as "Sleeping" for a session
        // that ran. Disk wins (not a baseline diff: the materialisation's own write re-captures the
        // baseline, so the stale copy would read as deliberate). UNCONDITIONAL, like its neighbours.
        dropStaleSleepingForPersist(record, freshPersisted);
        mergeForkCompactionForPersist(record, freshPersisted);
        // 🛑 SAME BASELINE-DIFF PROTECTION, FOR WHO SERVED THE TURN (brick 4c272cab,
        // finding PM-1). UNCONDITIONAL — outside the `preserveLifecycle` branch above —
        // and that placement IS the fix: the write that clobbers this field is the
        // PRIVILEGED one (`closeSession`), which bypasses that branch by design. A
        // preserve inside it looked right, shipped, and changed nothing; measured on a
        // live turn, the two final writes still landed `null`.
        //
        // MEASURED with per-object identity on every serialize, fresh session, one turn:
        //   13:15:23.748  rec-5   provider="Wafer"   ← the turn's record, correct
        //   13:15:24.365  rec-5   provider="Wafer"   ← on disk, correct
        //   13:15:24.373  rec-11  provider=null      ← a DIFFERENT record object …
        //   13:15:24.380  rec-13  provider=null      ← … clobbers it 8 ms later
        // A LOST UPDATE, not a race: in the post-merge smoke the shim's line was on
        // disk 3.1 s before the clobbering write. The earlier F-3 ordering fix was
        // therefore treating the wrong cause, and this is why its 3/3 held only in a
        // rig where no late writer happened to run.
        //
        // ⚠️ ONE-DIRECTIONAL: an in-memory value WINS (a later turn changes the
        // provider), disk only fills an ABSENCE. The field is historical — "who served
        // the last turn" — and like `served_via_shim` is never legitimately cleared,
        // so there is no write this can wrongly suppress.
        preserveLastTurnProviderForPersist(record, freshPersisted?.acpx);
        // 🛑 THE MONOTONICITY GUARD (brick 1bfb95ed deliverable 3) — UNCONDITIONAL,
        // same placement/reason as the two preserves above: the clobberer it closes
        // is reachable from the PRIVILEGED path, which bypasses `preserveLifecycle`
        // by design. `freshPersisted` is the read taken INSIDE the record lock, so the
        // guard needs no extra I/O on the common path (see the guard's own doc comment
        // for the budget this protects).
        await enforceClosedMonotonicityForWrite(record, freshPersisted);

        // Only a spawn-owned record (metadata.spawn_key) opens the spawn ledger; every other
        // record write stays off SQLite entirely.
        const ledger = openSpawnLedgerForRecord(record.metadata, sessionDir);
        // Brick dce67687 D2 (amended, HoD call B) ⚠️ — ONLY A TURN'S OWN RECORD WRITE CLEARS THE MARK (the
        // record `runSessionPrompt` loaded, `markRecordPersistAuthority`); every other write — another
        // process's, or the owner's idle drain writing back a copy it read from disk — carries it over, set on THIS object because the index entry below
        // is projected from memory, not disk. Do not "simplify" this into clear-always: atrium's CLI
        // pre-submit write is a healthy process, so it would erase the mark before the owner loads it (no
        // ⟦RECORD-NOT-SAVED⟧ after a recycle) and the row would read healthy while the owner still fails.
        // `test/record-persist-failure-cli.test.ts` holds both. Harmless when this write fails: the mark's
        // writer reads the disk, never this object.
        record.persistFailure = markForWrite(authoritative, freshPersisted);
        try {
          // The snake_case key policy is asserted INSIDE serializeSessionRecordForDisk
          // (brick://48aca560) so test fixtures cannot bypass it; do not re-walk here.
          const persistedRecord = withCarriedMark(
            serializeSessionRecordForDisk(record, {
              messages: "split-tail",
              inlineMessages,
              unknownTopLevelFields: unknownFieldsForWrite(record, freshPersisted),
            }),
            record.persistFailure,
          );

          // The temp name must be unique PER CALL, not per millisecond: two writes
          // from this process in the same millisecond used to build the identical
          // path, so the first rename won and the second hit ENOENT — turning a
          // concurrent record write into a thrown error. Reachable on the normal
          // mid-turn injection path (queue-owner-runtime drains the whole
          // midTurnBuffer synchronously, so several injections start in one tick and
          // race each other's recordPromptStart). Uniqueness, not serialization:
          // this is a filename collision, and ordering here is deliberately free.
          // Same shape already used by src/flows/store.ts.
          // Compact JSON: parses identically everywhere, saves ~30-40% of bytes and
          // stringify CPU on every checkpoint of a multi-MB record.
          record.metadata = (
            await persistRecordFile(file, persistedRecord as DiskRecord, ledger, lock)
          ).metadata;
        } finally {
          ledger?.close();
        }
      }),
    );
    // Before the index half: an index failure is not a record failure.
    await noteLockedWriteOutcome(record.acpxRecordId, lockedWrite, authoritative);

    await updateIndexForWrittenRecord(sessionDir, record, path.basename(file), options);
    rememberSessionMetadataBaseline(record);
    rememberSessionModelBaseline(record);
    rememberSessionDurableOptionsBaseline(record);
  });
}

/**
 * The adapter a close dealt with and PROVED GONE (A-64): the pid and identity of the close's first read,
 * handed over only when its kill ended it (`signalled`) or found it gone (`gone`, `foreign`).
 */
export type CloseProvedGoneAdapter = {
  pid: number;
  pidIdentity: SessionRecord["pidIdentity"];
};

/**
 * C3.5 (ii), A-60 (TE L1), A-64 — THE CLOSE OF A SESSION WHOSE OWNER IS NOT PROVEN STOPPED WRITES THE
 * SCALARS ONLY: `closed`, `closed_at` and, for an adapter the close proved gone, its pid cleared (with its
 * identity, which travels with it). The record is read FRESH under the record's lock and every other field
 * goes back as it stands on disk: the live owner's later title, token usage, event log, acpx state,
 * messages pointer and inline entries are not the close's to write. The early copy the close read at its
 * start is never serialized here — writing it back (even with the merged fields kept) reverted whatever
 * the owner wrote after that read.
 *
 * COMPARE-AND-CLEAR (A-64): the pid and `pid_identity` are cleared only when `provedGone` is given AND the
 * record read here still names that adapter, the same pid with the same identity. A successor's adapter
 * (the close never signals it) or any pid the close could not prove gone keeps both. The caller passes
 * `provedGone` only for a kill outcome of `signalled`, `gone` or `foreign` — never `no-identity`,
 * `unverified` or `no-pid`.
 * Returns the written record, hydrated, for the caller's result.
 *
 * ⚠️ DO NOT ROUTE THIS THROUGH `writeSessionRecordInternal` WITH AN EARLY COPY. It serializes every field
 * of the copy it is given; only the merged ones survive. Row 60.10 (test/writer-rules-a60.test.ts) goes
 * red on a title, a usage counter or an acpx field the owner changed after the close's read.
 * ⚠️ DO NOT "TIDY" THE COMPARE AWAY INTO `delete raw.pid`. That is the defect A-64 closed: the record's
 * pid on disk is the successor's adapter, and clearing it blinds the archive's `pid-alive` signal,
 * reconnect, export and transcript dedup while that adapter runs. Rows 64.1 and 64.2 go red on it.
 */
export async function writeCloseScalarsOnFreshRecord(
  acpxRecordId: string,
  closedAt: string,
  provedGone?: CloseProvedGoneAdapter,
): Promise<SessionRecord> {
  const sessionDir = sessionBaseDir();
  const file = sessionFilePath(acpxRecordId);
  let written: SessionRecord | undefined;
  await retryOnLostRecordLock(file, () =>
    withRecordFileLock(file, async (lock) => {
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as DiskRecord;
      const current = parseSessionRecord(raw);
      if (!current) {
        throw new Error(`session record ${acpxRecordId} is not readable; nothing was closed`);
      }
      raw.closed = true;
      raw.closed_at = closedAt;
      if (
        provedGone !== undefined &&
        current.pid === provedGone.pid &&
        isDeepStrictEqual(current.pidIdentity, provedGone.pidIdentity)
      ) {
        delete raw.pid;
        delete raw.pid_identity;
      }
      const parsed = parseSessionRecord(raw);
      if (!parsed) {
        throw new Error(`session record ${acpxRecordId} is not readable; nothing was closed`);
      }
      const ledger = openSpawnLedgerForRecord(parsed.metadata, sessionDir);
      try {
        await persistRecordFile(file, raw, ledger, lock);
      } finally {
        ledger?.close();
      }
      written = parsed;
    }),
  );
  if (!written) {
    throw new Error(`session record ${acpxRecordId}: the close wrote nothing`);
  }
  const hydrated = await hydrateSessionRecordMessages(written);
  await updateIndexForWrittenRecord(sessionDir, hydrated, path.basename(file), {
    preserveLifecycle: false,
  });
  return hydrated;
}

/**
 * Brick dce67687 D1 — THE ONE PLACE A RECORD WRITE'S OUTCOME IS NOTED (`writeSessionRecordInternal`'s locked
 * region, which every exported write entry point funnels through). A throw schedules the `persist_failure`
 * mark and marks the error for the delivery mapper, then rethrows the SAME object — `instanceof
 * SpawnLedgerError`, `code` and message checks downstream keep matching; a success closes any open episode.
 * Every silent miss so far was a call site that forgot to report (`live-checkpoint.ts`): none is asked to.
 */
async function noteLockedWriteOutcome(
  recordId: string,
  lockedWrite: Promise<void>,
  authoritative: boolean,
): Promise<void> {
  try {
    await lockedWrite;
  } catch (error) {
    noteRecordPersistFailure(recordId, error, writePersistFailureOnFreshRecord);
    throw error;
  }
  // HoD call B, as measured: a non-turn write succeeding proves nothing about the turn — the owner's idle
  // drain re-writes a copy it read from disk while every turn write still fails — so only a turn's write
  // closes the episode.
  if (authoritative) {
    noteRecordPersistSuccess(recordId);
  }
}

/**
 * Brick dce67687 D2 — PUT THE `persist_failure` MARK ON THE RECORD AS IT STANDS ON DISK, by a raw patch:
 * read the raw JSON under the record's lock, set (merge) the one key, write it back. Every other field
 * goes back exactly as it is on disk — the last good state.
 *
 * ⚠️ NEVER ROUTE THIS THROUGH `serializeSessionRecordForDisk` / `writeSessionRecordInternal`. Re-serializing
 * the in-memory record is precisely what is failing (a key-policy poison throws there every time); the raw
 * patch skips the policy walk, and the ledger does not re-check it, so the mark lands for that class.
 *
 * Skips, and writes nothing, when: this process recorded a successful write after the failure the mark
 * was scheduled for (`isSuperseded`, asked under the lock — a slow mark must not land on a healthy
 * record); there is no hot record file (archived or deleted — never re-create one); or the file is not a
 * record acpx parses. Called fire-and-forget by `persist-health.ts`, at most one in flight per session.
 */
export async function writePersistFailureOnFreshRecord(
  acpxRecordId: string,
  failure: RecordPersistFailure,
  isSuperseded: () => boolean,
): Promise<void> {
  const sessionDir = sessionBaseDir();
  const file = sessionFilePath(acpxRecordId);
  let written: SessionRecord | undefined;
  await retryOnLostRecordLock(file, () =>
    withRecordFileLock(file, async (lock) => {
      written = undefined;
      if (isSuperseded()) {
        return;
      }
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return;
        }
        throw error;
      }
      const raw = JSON.parse(text) as DiskRecord & { persist_failure?: unknown };
      raw.persist_failure = mergeRecordPersistFailure(
        parseRecordPersistFailure(raw.persist_failure),
        failure,
      );
      const parsed = parseSessionRecord(raw);
      if (!parsed) {
        return;
      }
      const ledger = openSpawnLedgerForRecord(parsed.metadata, sessionDir);
      try {
        await persistRecordFile(file, raw, ledger, lock);
      } finally {
        ledger?.close();
      }
      written = parsed;
    }),
  );
  if (written !== undefined) {
    await updateIndexForWrittenRecord(sessionDir, written, path.basename(file), {
      preserveLifecycle: false,
    });
  }
}

/**
 * Brick 24023bc1 — `acpx sessions set-metadata <key> <value>`: SET ONE METADATA KEY ON THE RECORD AS IT STANDS ON
 * DISK, by a raw patch read under the record's lock. Every other field — every other metadata key, the title, the
 * usage counters, acpx state, unknown keys — goes back exactly as it is on disk at write time. Returns the written
 * record, hydrated.
 *
 * ⚠️ DO NOT ROUTE THIS THROUGH `writeSessionRecord` WITH THE CLI'S EARLY READ (`{ ...record, metadata: {...} }`).
 * That was the defect: the copy is a new object, so the metadata merge has no baseline and runs "disk ∪ copy, copy
 * winning", and every field the write path does not merge is serialized from the copy. A key another writer changed
 * or deleted between the CLI's read and its lock went back to the copy's value, and so did the title. Rows 1-3 of
 * `test/set-metadata-fresh-record.test.ts` go red on it.
 *
 * `record` is the CLI's resolved record, used ONLY for its id and its archive status: an archived record is
 * refused (`SessionArchivedError`, as the write guard in `writeSessionRecordInternal` refuses it), and a record with
 * no hot file under the lock is refused with nothing written — never re-created.
 */
export async function writeMetadataKeyOnFreshRecord(
  record: SessionRecord,
  key: string,
  value: string,
): Promise<SessionRecord> {
  const acpxRecordId = record.acpxRecordId;
  if (isArchivedRecord(record)) {
    throw new SessionArchivedError(acpxRecordId);
  }
  const sessionDir = sessionBaseDir();
  const file = sessionFilePath(acpxRecordId);
  let written: SessionRecord | undefined;
  await retryOnLostRecordLock(file, () =>
    withRecordFileLock(file, async (lock) => {
      written = undefined;
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new AcpxOperationalError(
            `session ${acpxRecordId} is no longer in the session store (archived or removed); nothing was written`,
            { outputCode: "RUNTIME", detailCode: "SESSION_NOT_FOUND", origin: "runtime" },
          );
        }
        throw error;
      }
      let raw: DiskRecord;
      try {
        raw = JSON.parse(text) as DiskRecord;
      } catch (error) {
        throw new Error(
          `session record ${acpxRecordId} is not readable (${(error as Error).message}); nothing was written`,
          { cause: error },
        );
      }
      raw.metadata = { ...raw.metadata, [key]: value };
      const parsed = parseSessionRecord(raw);
      if (!parsed) {
        throw new Error(`session record ${acpxRecordId} is not readable; nothing was written`);
      }
      const ledger = openSpawnLedgerForRecord(parsed.metadata, sessionDir);
      try {
        await persistRecordFile(file, raw, ledger, lock);
      } finally {
        ledger?.close();
      }
      written = parsed;
    }),
  );
  if (!written) {
    throw new Error(`session record ${acpxRecordId}: set-metadata wrote nothing`);
  }
  const hydrated = await hydrateSessionRecordMessages(written);
  await updateIndexForWrittenRecord(sessionDir, hydrated, path.basename(file), {
    preserveLifecycle: false,
  });
  return hydrated;
}

async function persistRecordFile(
  file: string,
  raw: DiskRecord,
  ledger: SpawnRecordWriter | undefined,
  lock: HeldLock,
): Promise<DiskRecord> {
  if (ledger) {
    // The ledger renames inside its own transaction: it runs the check right before that rename.
    return await ledger.saveRecordAsync(raw, { beforePublish: lock.assertHeldSync });
  }
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(raw)}\n`, "utf8");
  // C3.2 A-4 — THE HOLDER CHECKS BEFORE IT PUBLISHES: immediately before the rename, the lock must
  // still carry our token; else nothing is published and the write starts again.
  try {
    await lock.assertHeld();
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
  await fs.rename(temporary, file);
  return raw;
}

/** Runs a locked record write again when its lock was broken under it (C3.2 A-4), then gives up. */
async function retryOnLostRecordLock(file: string, write: () => Promise<void>): Promise<void> {
  for (let attempt = 1; attempt <= RECORD_LOCK_LOST_ATTEMPTS; attempt += 1) {
    try {
      await write();
      return;
    } catch (error) {
      if ((error as { code?: unknown })?.code !== LOCK_LOST_CODE) {
        throw error;
      }
    }
  }
  throw new RecordLockLostError(file, RECORD_LOCK_LOST_ATTEMPTS);
}

/**
 * How a write treats the messages log and the inline entries (C3.5):
 * - `own` (the default): it appends only the entries it created, at the log's measured end, and
 *   keeps every other writer's inline entry as it finds it on disk.
 * - `adopt`: the writer is the ONLY one left — a close after the owner was proven stopped — so the
 *   inline entries its fresh read loaded are the dead owner's last output, and it logs them too.
 * (A close whose owner was NOT proven stopped writes none of this: `writeCloseScalarsOnFreshRecord`.)
 */
export type MessageWriteMode = "own" | "adopt";

// One boundary append per log file at a time in this process (brick://5b608eaa). Two
// overlapping boundary writes of one record — two injections drained in one tick — would
// each slice from the same logged count before either advanced it and append the same entries
// twice. The slice is taken INSIDE the critical section. Since A-60 the whole span also sits inside
// the record's lock, which orders two processes; this chain keeps the order inside one.
const messagesLogBoundaryChains = new Map<string, Promise<void>>();

async function inMessagesLogBoundaryChain<T>(logPath: string, work: () => Promise<T>): Promise<T> {
  const previous = messagesLogBoundaryChains.get(logPath) ?? Promise.resolve();
  const current = previous.then(work);
  const settled = current.then(
    () => {},
    () => {},
  );
  messagesLogBoundaryChains.set(logPath, settled);
  try {
    return await current;
  } finally {
    if (messagesLogBoundaryChains.get(logPath) === settled) {
      messagesLogBoundaryChains.delete(logPath);
    }
  }
}

// End of a boundary append. A bounded write (`logThrough`) stops at that entry, found by
// IDENTITY here, inside the critical section, so the in-place runtime trim cannot shift it
// (brick://5b608eaa amendment 1). Not found — trimmed off the head — appends nothing.
function boundaryLogEnd(
  messages: readonly SessionMessage[],
  loggedCount: number,
  logThrough: SessionMessage | undefined,
): number {
  if (!logThrough) {
    return messages.length;
  }
  return Math.max(loggedCount, messages.lastIndexOf(logThrough) + 1);
}

type SidecarOptions = {
  boundary: boolean;
  logThrough: SessionMessage | undefined;
  mode: MessageWriteMode;
};

/**
 * The messages-log half of a record write, INSIDE the record's lock (C3.5 (i)). The disk's pointer and
 * inline entries (`fresh`) are the authority; the writer's memory only says which entries it created.
 * Returns the inline entries to publish — `undefined` when the record has no split log and every
 * message is serialized inline as before.
 *
 * 1. The pointer is the disk's. A log moved aside or a missing one reset is decided from the disk
 *    record, never from the writer's memory.
 * 2. A boundary append adds only this writer's own entries, at the log's MEASURED end, adopting
 *    complete lines past the watermark and cutting only an incomplete tail. Compaction runs here too.
 * 3. The published pointer is the measured one; a write that appends nothing republishes the disk's.
 * 4. The inline entries published are this writer's own unfinished ones, plus every other writer's
 *    inline entry as it stands on disk (the way `closed` and the parent linkage are kept).
 */
async function publishMessagesUnderLock(
  record: SessionRecord,
  logPath: string,
  fresh: PersistedSessionLifecycle | undefined,
  options: SidecarOptions,
): Promise<readonly SessionMessage[] | undefined> {
  if (fresh) {
    record.messagesLog = fresh.messagesLog;
  }
  return await inMessagesLogBoundaryChain(logPath, async () => {
    if (options.boundary) {
      await prepareMessagesLogForBoundary(record, logPath);
    } else {
      await clearMissingMessagesLogPointerForWrite(record, logPath);
    }
    const everythingIsOwn = options.mode === "adopt" || record.messagesLog === undefined;
    const isOwn = (entry: SessionMessage): boolean =>
      everythingIsOwn || !isForeignInlineEntry(record, entry);

    const others = options.mode === "adopt" ? [] : othersInline(record, fresh);
    const landed = await appendOwnEntries(record, logPath, isOwn, {
      ...options,
      measure: others.length > 0,
    });
    if (options.boundary && !options.logThrough) {
      await finishBoundaryLog(record, logPath);
    }
    if (!record.messagesLog) {
      setOwnInlinePublished(record, new Set());
      return undefined;
    }
    return inlineEntriesToPublish(record, others, { isOwn, landed });
  });
}

/** What this write found in the log past the pointer (`adopted`) and what it added (`appended`). */
type LandedEntries = {
  adopted: readonly SessionMessage[];
  appended: readonly SessionMessage[];
};

/**
 * Appends this writer's own entries up to the boundary's end, at the measured end.
 *
 * ⚠️ An unbounded boundary measures the log even with NOTHING to append: the compaction behind it keeps
 * only what stands before the pointer, so entries past an unmeasured one were cut off for good
 * (brick f67f8d57; test/messages-log-keep-turn.test.ts, the compaction rows). `measure`: so does a write that finds
 * other writers' inline entries, or it would hold their old state against its own copy, loaded past the pointer.
 */
async function appendOwnEntries(
  record: SessionRecord,
  logPath: string,
  isOwn: (entry: SessionMessage) => boolean,
  options: SidecarOptions & { measure: boolean },
): Promise<LandedEntries> {
  const loggedBefore = getLoggedMessageCount(record);
  const end = options.boundary
    ? boundaryLogEnd(record.messages, loggedBefore, options.logThrough)
    : loggedBefore;
  const toAppend = record.messages.slice(loggedBefore, end).filter(isOwn);
  const compactsNext = options.boundary && !options.logThrough;
  const measures = record.messagesLog !== undefined && (compactsNext || options.measure);
  let adopted: readonly SessionMessage[] = [];
  if (toAppend.length > 0 || measures) {
    const measured = await appendAtMeasuredEnd(logPath, record.messagesLog, toAppend);
    record.messagesLog = measured.state;
    adopted = measured.adoptedMessages;
  }
  // ⚠️ COUNT WHAT WAS HANDLED — DO NOT "SIMPLIFY" THIS TO markAllMessagesLogged.
  // The record is live: the sub-agent tailer pushes onto it while this append
  // awaits, and marking everything logged would skip those pushes in the log
  // and in the split tail, for good (brick://5e7c2a85;
  // test/messages-log-boundary-concurrent-push.test.ts). The range up to `end`
  // is handled: logged, or another writer's inline entry that stays on disk.
  setLoggedMessageCount(record, getLoggedMessageCount(record) + (end - loggedBefore));
  return { adopted, appended: toAppend };
}

/** The unbounded boundary's last steps: converge a zero-message record, then compact. */
async function finishBoundaryLog(record: SessionRecord, logPath: string): Promise<void> {
  // Converge the zero-message case. Guarded on `messages.length` rather than on
  // "did the append set a pointer", so it cannot mis-fire on a record that has
  // messages: with messages present there is always something to append here
  // (a cleared pointer always resets the logged count to 0 alongside), so the
  // append owns that case and this branch is unreachable for it.
  if (!record.messagesLog && record.messages.length === 0) {
    await initializeEmptyMessagesLog(record, logPath);
  }
  // Never on a bounded write: the bound holds the in-progress tail back, and the next unbounded
  // boundary (the turn's close) compacts.
  if (record.messagesLog) {
    await compactMessagesLog(record, logPath, resolveMessagesLogCompactBytes());
  }
}

/**
 * This writer's own unfinished entries, and every other writer's inline entry as it stands on disk.
 * What this writer published inline last time is replaced, not kept. Of the others', an entry goes only
 * when it IS one that is in the log now, by the comparison a reader uses (`hydrateFromLogReader`): one
 * found past the watermark (a writer that died after its append), or one this write logged itself (the
 * turn after a crash works on a clone of the loaded conversation, so it logs the dead owner's partial).
 */
function inlineEntriesToPublish(
  record: SessionRecord,
  others: readonly SessionMessage[],
  how: { isOwn: (entry: SessionMessage) => boolean; landed: LandedEntries },
): readonly SessionMessage[] {
  const heldBack = record.messages.slice(getLoggedMessageCount(record)).filter(how.isOwn);
  setOwnInlinePublished(record, new Set(heldBack.map((entry) => JSON.stringify(entry))));
  const notAdopted = inlineEntriesNotLogged(others, how.landed.adopted).kept;
  const notLogged = inlineEntriesNotLogged(notAdopted, how.landed.appended, false).kept;
  // The dead owner's entry and the clone of it that this writer still holds back go once: the one that holds more.
  const theirs = inlineEntriesNotLogged(notLogged, heldBack, false).kept;
  const own = inlineEntriesNotLogged(heldBack, theirs, false);
  warnDoubtfulInlineEntries(record.acpxRecordId, own.doubtful);
  return [...theirs, ...own.kept];
}

/**
 * The inline entries on disk that this writer did not publish itself. Those of a record with NO split log are the whole
 * conversation of a pre-split record, not another writer's unfinished ones: a conversion logs them all.
 */
function othersInline(
  record: SessionRecord,
  fresh: PersistedSessionLifecycle | undefined,
): readonly SessionMessage[] {
  if (!fresh?.messagesLog) {
    return [];
  }
  const mine = getOwnInlinePublished(record);
  return fresh.inlineMessages.filter((entry) => !mine.has(JSON.stringify(entry)));
}

/**
 * The one record among `entries` whose body loads; `undefined` when no body loads (every
 * entry's file absent or unparseable). Throws `ambiguous()` when more than one body loads, and
 * `SessionLookupError` when an entry's file cannot be read (A-52, brick d6cc6af3): the record
 * exists, so it is never a miss — nor can the lookup claim a unique match while a matching entry is
 * unreadable.
 *
 * Bodies only, and the caller hydrates the winner: a short suffix can match hundreds of entries, and
 * the old leg hydrated every one of them before it could say "ambiguous" (brick 38465e2c).
 */
async function loadUniqueBodyFromIndexEntries(
  entries: SessionIndexEntry[],
  sessionId: string,
  ambiguous: () => Error,
): Promise<SessionRecord | undefined> {
  const bodies = (
    await mapWithConcurrency(entries, SESSION_SCAN_CONCURRENCY, (entry) =>
      loadSessionRecordBodyForLookup(entry, sessionId),
    )
  ).filter((record) => record !== undefined);
  if (bodies.length > 1) {
    throw ambiguous();
  }
  return bodies[0];
}

/**
 * K5 (brick 46b827ba): in a pod's verdict child (`pod/target-verdict.ts`) atrium has said this value names no session
 * (or names two). The lookup is run FOR REAL, read-only, and must agree: it fails with the resolver's OWN error, which is
 * the control pod's answer by construction, and the command never goes further. If the pod's own view DISAGREES —
 * the record is there, two records became one, the read failed otherwise — the parent is told (`differs`) and keeps the
 * door's refusal: never a "not found" the pod's own disk contradicts. Inert in every ordinary process (nothing armed).
 */
/**
 * K5 round 4 (brick 46b827ba) — the armed verdict child's lookup. Atrium said this value names no session (or two). Every
 * not-found the child could print goes through here, whatever id it is (the verdict's own, a seat's holder, a set-parent
 * parent, `people`'s session …): the lookup runs FOR REAL, read-only, and the evidence is taken AT ITS READS — an unreadable
 * record, index or seat file tells `differs` from `pod/armed-guards.ts`, the instant the read returns, never in a later
 * scan (TE F2: a scan made after the lookup cannot prove what the lookup saw; the record can be whole by then).
 *
 * A lookup that found the record, or whose answer differs from atrium's, or that read anything unreadable, throws THIS —
 * never a not-found about a session the pod's own disk contradicts (TE F3): the parent keeps the door's refusal.
 */
function podViewDiffers(): never {
  tellParent("differs");
  throw new AcpxOperationalError(
    "acpx: this pod's own read of the session store differs from atrium's answer (a record that exists, or one that cannot be read right now); nothing was answered.",
    { outputCode: "RUNTIME", origin: "cli" },
  );
}

type ArmedLookup = { record: SessionRecord | undefined; own: unknown };

async function lookUpArmed(sessionId: string): Promise<ArmedLookup> {
  try {
    return { record: await resolveSessionRecordFromDisk(sessionId), own: undefined };
  } catch (own) {
    return { record: undefined, own };
  }
}

const isRefusedLookup = (own: unknown): boolean =>
  own instanceof SessionNotFoundError || own instanceof SessionResolutionError;

/** Does the pod's own answer for the id atrium judged AGREE with atrium's (not-found, or the same ambiguity sentence)? */
function agreesWithVerdict(verdict: TargetVerdict, own: unknown): boolean {
  return verdict.kind === "ambiguous"
    ? own instanceof SessionResolutionError && own.message === verdict.message
    : own instanceof SessionNotFoundError;
}

async function resolveSessionRecordArmed(
  verdict: TargetVerdict,
  sessionId: string,
): Promise<SessionRecord> {
  const { record, own } = await lookUpArmed(sessionId);
  const tainted = toldEvents().has("differs");
  if (verdict.values.includes(sessionId)) {
    if (record !== undefined || !agreesWithVerdict(verdict, own) || tainted) {
      return podViewDiffers();
    }
    tellParent("verdict");
    throw own;
  }
  // not the id atrium judged (a seat's holder, a parent): the pod's own answer, unless it cannot be trusted
  if (isRefusedLookup(own) && tainted) {
    return podViewDiffers();
  }
  if (own !== undefined) {
    throw own;
  }
  return record as SessionRecord;
}

export async function resolveSessionRecord(sessionId: string): Promise<SessionRecord> {
  const verdict = armedTargetVerdict();
  return verdict === undefined
    ? await resolveSessionRecordFromDisk(sessionId)
    : await resolveSessionRecordArmed(verdict, sessionId);
}

/**
 * The direct leg: the body of `<operand>.json`. `undefined` (fall back to the indexed search) only when the file is
 * absent or does not parse as a record; an existing record that cannot be READ throws
 * `SessionLookupError` (A-52, brick d6cc6af3) — it used to fall through and end as "Session not found".
 */
async function loadDirectSessionBody(sessionId: string): Promise<SessionRecord | undefined> {
  const directPath = sessionFilePath(sessionId);
  let directPayload: string | undefined;
  try {
    directPayload = await measurePerf("session.resolve_direct", async () => {
      return await fs.readFile(directPath, "utf8");
    });
  } catch (error) {
    // The name is derived from the operand, so ENAMETOOLONG / ENOTDIR are absence too; EACCES, EIO, EMFILE,
    // EISDIR … are an existing record we cannot read.
    if (!isAbsentFile(error, OPERAND_ABSENCE_CODES)) {
      throw new SessionLookupError(sessionId, directPath, error);
    }
  }
  // An unparseable record still falls back to the indexed search, as before: a parse failure is not an I/O error.
  return directPayload === undefined ? undefined : parseRecordPayload(directPayload);
}

async function resolveSessionRecordFromDisk(sessionId: string): Promise<SessionRecord> {
  await ensureSessionDir();
  const record = await locateSessionBody(sessionId, loadSessionIndexEntries);
  if (isArchivedRecord(record)) {
    return await hydrateArchivedSessionRecord(record, sessionId);
  }
  try {
    return await hydrateSessionRecordMessages(record);
  } catch (error) {
    throw new SessionLookupError(
      sessionId,
      messagesLogPath(sessionBaseDir(), record.acpxRecordId),
      error,
    );
  }
}

/**
 * `resolveSessionRecord` for a caller that needs record FIELDS of many sessions and no conversation: the same record,
 * found by the same legs, with the same not-found and lookup errors, but its messages log is not read (`messages` is only
 * the inline tail: never write it back at a boundary, see `listSessionRecordBodies`). `entries` is the index the caller
 * has read once; without it every id that is not in the hot folder would read the index again (brick 40fcb96b).
 */
export async function resolveSessionRecordBody(
  sessionId: string,
  entries: SessionIndexEntry[],
): Promise<SessionRecord> {
  return armedTargetVerdict() === undefined
    ? await locateSessionBody(sessionId, async () => entries)
    : await resolveSessionRecord(sessionId);
}

/** The resolver's legs, in order: `<id>.json`, the index (exact id, then suffix), the archive. Not hydrated. */
async function locateSessionBody(
  sessionId: string,
  loadEntries: () => Promise<SessionIndexEntry[]>,
): Promise<SessionRecord> {
  const directRecord = await loadDirectSessionBody(sessionId);
  if (directRecord) {
    return directRecord;
  }

  const entries = await loadEntries();
  const exactEntries = entries.filter(
    (entry) => entry.acpxRecordId === sessionId || entry.acpSessionId === sessionId,
  );
  const exactRecord = await loadUniqueBodyFromIndexEntries(
    exactEntries,
    sessionId,
    () => new SessionResolutionError(`Multiple sessions match id: ${sessionId}`),
  );
  if (exactRecord) {
    return exactRecord;
  }

  const suffixEntries = entries.filter(
    (entry) => entry.acpxRecordId.endsWith(sessionId) || entry.acpSessionId.endsWith(sessionId),
  );
  const suffixRecord = await loadUniqueBodyFromIndexEntries(
    suffixEntries,
    sessionId,
    () => new SessionResolutionError(`Session id is ambiguous: ${sessionId}`),
  );
  if (suffixRecord) {
    return suffixRecord;
  }

  // LAST leg, tried only after every hot-dir leg above has failed. Ordering
  // matters: an id present in both directories must resolve to the HOT one, and
  // the archiver's record-moves-last rule guarantees that window never exists.
  const archived = await loadArchivedSessionBody(sessionId);
  if (archived) {
    return archived;
  }

  incrementPerfCounter("session.resolve_miss");
  throw new SessionNotFoundError(sessionId);
}

export function absolutePath(value: string): string {
  return path.resolve(value);
}

export function normalizeName(value: string | undefined): string | undefined {
  if (value == null) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isoNow(): string {
  return new Date().toISOString();
}

/**
 * ⚠️ EVERY record in the store, each HYDRATED, all retained at once. On a production store that is
 * gigabytes of heap: no CLI path may call this (brick 38465e2c; the same load OOMed `prompt` in
 * brick d1e12500 and `sessions owner-status --all` in brick ac0be75e). A scan uses
 * `listSessionRecordBodies` and hydrates only what it writes back.
 */
export async function listSessions(): Promise<SessionRecord[]> {
  await ensureSessionDir();
  const entries = await loadSessionIndexEntries();
  const records: SessionRecord[] = [];

  for (const entry of entries) {
    const parsed = await loadRecordFromIndexEntry(entry);
    if (parsed) {
      records.push(parsed);
    }
  }

  records.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  return records;
}

/**
 * Every record BODY in the store that passes `keep`, newest first. Membership comes from the index
 * and every field from the record, as in `listSessions`; an entry whose body is missing or does not
 * parse is dropped. No messages log is read, and a body `keep` rejects is released at once, so peak
 * heap is the pool width plus what `keep` retains.
 *
 * A body's `messages` are only its inline (not yet logged) tail. Writing a body back with
 * `writeSessionRecord` round-trips it: that checkpoint write never touches the log and serializes
 * exactly that tail. ⚠️ Never write a body with a BOUNDARY write (`writeSessionRecordAtBoundary*`):
 * a boundary compacts the log from `record.messages`, and from a body that erases the conversation.
 * test/session-scan-no-hydration.test.ts pins both.
 */
export async function listSessionRecordBodies(
  keep: (record: SessionRecord) => boolean = () => true,
): Promise<SessionRecord[]> {
  const entries = await loadSessionIndexEntries();
  const bodies = await mapWithConcurrency(entries, SESSION_SCAN_CONCURRENCY, async (entry) => {
    const record = await loadSessionRecordBodyFromIndexEntry(entry);
    return record && keep(record) ? record : undefined;
  });
  return bodies
    .filter((record) => record !== undefined)
    .toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

function withoutMessages(record: SessionRecord): SessionListing {
  const { messages: _messages, ...listing } = record;
  return listing;
}

/**
 * The agent's sessions (subagents excluded), newest first, as LISTINGS: every record field except
 * `messages`. This backs `sessions list --local` and `sessions templates`, whose `--format json`
 * therefore carries no `messages` key (brick 38465e2c).
 *
 * ⚠️ DO NOT LOAD THESE THROUGH `loadRecordFromIndexEntry`. It looks like the same record with more
 * in it; it hydrates up to 200 messages per record, for every session the agent ever had. That
 * listing reached 1682 MiB RSS on a 224-record store and OOM-killed labidio's control pod, every
 * agent on it included. test/sessions-list-local-bound.test.ts (the 128 MB row) goes red.
 */
export async function listSessionsForAgent(
  agentCommand: string,
  agentName?: string,
  /** Called once for each indexed entry whose record cannot be loaded and is therefore left out of the result (REG-2). */
  onUnloadable?: (dropped: UnlistedRecordFile) => void,
): Promise<SessionListing[]> {
  const entries = (await loadSessionIndexEntries()).filter(
    (session) =>
      matchesAgentIdentity(session, agentCommand, agentName) && session.kind !== "subagent",
  );
  const listings = await mapWithConcurrency(entries, SESSION_SCAN_CONCURRENCY, async (entry) => {
    const record = await loadSessionRecordBodyFromIndexEntry(entry);
    return record ? withoutMessages(record) : undefined;
  });
  if (onUnloadable) {
    for (const [at, listing] of listings.entries()) {
      const file = entries[at]?.file;
      if (!listing && file) {
        onUnloadable({ file, reason: await explainUnloadableRecordFile(file) });
      }
    }
  }
  return listings
    .filter((listing) => listing !== undefined)
    .toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

/**
 * A session is a reusable template when acpx-ui has flagged it via the top-level
 * `template` block (an acpx-ui-owned marker the daemon parses + re-serializes
 * untouched). Centralized so the CLI template verbs and acpx-ui agree on exactly
 * one predicate; if the marker representation ever changes, change it only here.
 */
export function isTemplateRecord(record: Pick<SessionRecord, "template">): boolean {
  return record.template?.enabled === true;
}

// ===========================================================================
// Template slug + version primitive (W13-01). acpx is the SOLE author of
// `template.slug` / `template.version`. The two algorithms it leans on
// (slugify, the "latest" comparator) live in template-slug.ts and are a frozen
// cross-repo contract mirrored byte-for-byte by acpx-ui.
// ===========================================================================

function indexEntryTemplateOrderKey(entry: SessionIndexEntry): TemplateOrderKey {
  return {
    version: entry.templateVersion,
    created_at: entry.templateCreatedAt,
    acpxRecordId: entry.acpxRecordId,
  };
}

// Index entries for the ENABLED templates that resolve/group under `slug`
// (effectiveSlug === slug). Subagents are never templates. Used by slug
// resolution and rollback (both enabled-gated, so a soft-retract drops a
// record from both at once).
async function enabledTemplateEntriesForSlug(slug: string): Promise<SessionIndexEntry[]> {
  const entries = await loadSessionIndexEntries();
  return entries.filter(
    (entry) =>
      entry.templateEnabled === true && entry.kind !== "subagent" && entry.templateSlug === slug,
  );
}

export type TemplateSelectorKind = "id" | "slug";
export type TemplateSelectorResult = {
  record: SessionRecord;
  selectorKind: TemplateSelectorKind;
};

/**
 * Resolve a `--from-template <arg>` selector: id-first, then slug. ONLY for the
 * --from-template path — the global `resolveSessionRecord` (which backs many
 * verbs) is deliberately NOT widened.
 *
 * 1. id semantics via `resolveSessionRecord` (direct file → exact id → unique
 *    suffix). A known id / unique suffix is a SNAPSHOT and is NEVER silently
 *    redirected to a slug. An AMBIGUOUS id is rethrown (surfaced), not fallen
 *    through. Only a true miss continues to (2).
 * 2. slug: among ENABLED templates whose effectiveSlug === arg, the Appendix-B
 *    latest. Runs off the index, then loads the single winner.
 * 3. miss: one clear error naming both attempts.
 *
 * Documented edge (E4): a slug made only of [0-9a-f] could in theory suffix-
 * match a record's UUID. Because step 1 is id-first and we only reach step 2 on
 * an id MISS, the id always wins when it exists — there is nothing to special-
 * case. Real slugs come from display names (letters g/i/n/r/s/t/x…) that a
 * hex+dash UUID suffix can't match, so the clash is theoretical.
 */
export async function resolveTemplateSelector(arg: string): Promise<TemplateSelectorResult> {
  if (isQualifiedTemplateName(arg)) {
    return await resolveQualifiedTemplateSelector(arg);
  }
  try {
    const record = await resolveSessionRecord(arg);
    return { record, selectorKind: "id" };
  } catch (error) {
    if (error instanceof SessionResolutionError) {
      throw error; // ambiguous id — surface it, do NOT fall through to slug
    }
    if (!(error instanceof SessionNotFoundError)) {
      throw error; // unexpected failure — propagate
    }
    // SessionNotFoundError ⇒ id miss, fall through to slug resolution
  }

  const winner = pickLatestTemplate(
    await enabledTemplateEntriesForSlug(arg),
    indexEntryTemplateOrderKey,
  );
  if (winner) {
    const record = await loadRecordFromIndexEntry(winner);
    if (record) {
      return { record, selectorKind: "slug" };
    }
  }

  throw new SessionNotFoundError(`no template matches '${arg}' (tried session id, then slug)`);
}

/**
 * `--from-template <ref>/<base>` (TEMPLATES CONCEPTION §6.1): the stored key is `<person-id>/<base>`, found
 * by exact equality, latest enabled version wins. Ids never contain `/`, so the id leg is SKIPPED, and
 * ⚠️ NOTHING HERE FALLS BACK — a qualified name that names nobody, or nobody's template, throws; it is
 * never answered by the plain `<base>` (that would be a hijack in reverse) or by an id. The answer does
 * not depend on who asks: no principal is read.
 */
async function resolveQualifiedTemplateSelector(arg: string): Promise<TemplateSelectorResult> {
  const key = await resolveQualifiedTemplateKey(arg);
  const winner = pickLatestTemplate(
    await enabledTemplateEntriesForSlug(key),
    indexEntryTemplateOrderKey,
  );
  const record = winner ? await loadRecordFromIndexEntry(winner) : undefined;
  if (!record) {
    throw new SessionNotFoundError(`no template matches '${arg}'`);
  }
  return { record, selectorKind: "slug" };
}

// An index entry counts toward a slug's version-max when it IS or WAS a template
// (templateEnabled present: enabled OR soft-retracted — never a plain session or a
// subagent), it is not the record being marked, and its stored slug matches.
function entryIsVersionPeer(entry: SessionIndexEntry, slug: string, selfRecordId: string): boolean {
  return (
    entry.templateEnabled !== undefined &&
    entry.kind !== "subagent" &&
    entry.acpxRecordId !== selfRecordId &&
    entry.templateSlug === slug
  );
}

// version = max(version ?? 0) + 1 over the effectiveSlug group, read from the
// INDEX (nuance #1). So a refresh always sorts latest even over prior versions
// that predate this feature. An idempotent re-mark under the SAME slug preserves
// the existing version (re-enabling an old version must not bump it to latest) —
// mirroring the created_at/source_session_id preserve idiom.
function markVersionForSlug(
  record: SessionRecord,
  slug: string,
  entries: SessionIndexEntry[],
): number {
  if (record.template?.slug === slug && typeof record.template.version === "number") {
    return record.template.version;
  }
  let max = 0;
  for (const entry of entries) {
    if (entryIsVersionPeer(entry, slug, record.acpxRecordId)) {
      max = Math.max(max, entry.templateVersion ?? 0);
    }
  }
  return max + 1;
}

/**
 * Persist a template mark, assigning slug + version under a single hold of the
 * index lock (E6): the max+1 read and the record write happen atomically, so two
 * concurrent marks under the same slug can't both read the same max. The lock is
 * re-entrant, so the privileged write's own immediate index update runs inline.
 * `record.template` must already carry the enabled/created_at/source/auto_prompt
 * block (built by the caller); this only adds slug/version then writes.
 *
 * `slug` is a BASE (`--slug`, canonicalized here; a `/` is refused). `owner` is a person id the caller
 * resolved. The stored key is composed by `planMarkKey`, which also enforces "a template's owner is fixed".
 * `actor` attributes the write (`template-actor.ts`). A NEW version (a key this record did not carry)
 * starts with `created_actor` = the actor, or none when the writer is unnamed (the carried one named the
 * previous version). A re-mark under the same key and version keeps `created_actor`. `updated_actor` is set
 * only when an actor is given — an unnamed writer never erases a recorded one.
 */
export async function persistTemplateMark(
  record: SessionRecord,
  options: { slug?: string; owner?: string; actor?: PersistedActor } = {},
): Promise<void> {
  await ensureSessionDir();
  await withSessionIndexLock(sessionBaseDir(), async () => {
    const base = options.slug === undefined ? undefined : canonicalMarkBase(options.slug);
    const key = planMarkKey(record.template?.slug, options.owner, base);
    if (key !== undefined && record.template) {
      assignMarkKeyAndVersion(record, record.template, key, await loadSessionIndexEntries());
    }
    stampTemplateActor(record.template, options.actor);
    await writeSessionRecordWithLifecycle(record);
  });
}

// A key this record did not carry is a NEW version: it starts with no `created_actor` (the carried one
// named the previous version) and `stampTemplateActor` fills it from the writer.
function assignMarkKeyAndVersion(
  record: SessionRecord,
  template: NonNullable<SessionRecord["template"]>,
  key: string,
  entries: SessionIndexEntry[],
): void {
  const sameVersion = template.slug === key && typeof template.version === "number";
  template.version = markVersionForSlug(record, key, entries);
  template.slug = key;
  if (!sameVersion) {
    template.created_actor = undefined;
  }
}

function stampTemplateActor(
  template: SessionRecord["template"],
  actor: PersistedActor | undefined,
): void {
  if (template === undefined || actor === undefined) {
    return;
  }
  template.created_actor ??= actor;
  template.updated_actor = actor;
}

export type TemplateRollbackOutcome = "soft-retract" | "delete" | "noop";
export type TemplateRollbackTarget = {
  acpxRecordId: string;
  version: number | undefined;
};
export type TemplateRollbackResult = {
  slug: string;
  outcome: TemplateRollbackOutcome;
  retracted?: TemplateRollbackTarget;
  newLatest?: TemplateRollbackTarget;
};

/**
 * Retract the current latest version of `slug`. Default is a SOFT retract (flip
 * `template.enabled = false`, keeping slug/version/created_at/auto_prompt) so it
 * drops from both slug resolution and ?view=templates (both enabled-gated) and
 * re-enable restores it. `--delete` HARD-deletes the record + sidecars + index
 * entry (loses the version). The whole find→retract→find-new-latest runs under
 * one lock hold so it's atomic against a concurrent mark.
 */
export async function rollbackTemplateSlug(
  slug: string,
  options: { delete?: boolean } = {},
): Promise<TemplateRollbackResult> {
  await ensureSessionDir();
  return await withSessionIndexLock(sessionBaseDir(), async () => {
    const target = pickLatestTemplate(
      await enabledTemplateEntriesForSlug(slug),
      indexEntryTemplateOrderKey,
    );
    if (!target) {
      return { slug, outcome: "noop" };
    }
    if (options.delete === true) {
      await hardDeleteSessionRecord(target);
    } else {
      await softRetractTemplateRecord(target.acpxRecordId);
    }
    const newLatest = pickLatestTemplate(
      await enabledTemplateEntriesForSlug(slug),
      indexEntryTemplateOrderKey,
    );
    return {
      slug,
      outcome: options.delete === true ? "delete" : "soft-retract",
      retracted: { acpxRecordId: target.acpxRecordId, version: target.templateVersion },
      newLatest: newLatest
        ? { acpxRecordId: newLatest.acpxRecordId, version: newLatest.templateVersion }
        : undefined,
    };
  });
}

// Soft retract: keep the whole template block, only flip enabled:false. Distinct
// from `--disable`/unmark, which clears the block entirely (losing slug/version).
async function softRetractTemplateRecord(acpxRecordId: string): Promise<void> {
  const record = await resolveSessionRecord(acpxRecordId);
  if (record.template) {
    record.template = { ...record.template, enabled: false };
  }
  await writeSessionRecordWithLifecycle(record);
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch {
    // already absent — nothing to remove
  }
}

/**
 * Hard delete: record JSON + messages-log sidecars + owner log + stream sidecars
 * + the stream's timestamps index, then a rebuild to drop the now-missing index
 * entry (the same teardown prune uses).
 *
 * ⚠️ THIS IS THE SECOND OF THE acpx CLI's ONLY TWO record-deleting paths, and it
 * is the one that motivated the manifest. The `29eaff14` RCA's three baker
 * nights were destroyed HERE, not by a prune — a manifest written only by
 * `sessions prune` would have recorded nothing about any of them and that RCA
 * would have been exactly as hard. If you add a further record-deleting path TO
 * THE CLI, it needs a manifest write too, and `MANIFEST_COVERS` needs its name.
 *
 * Takes the INDEX ENTRY rather than a bare id because the manifest records the
 * session's identity and `SessionIndexEntry` carries no `createdAt`/`closedAt` —
 * `pickLatestTemplate` already has the entry in hand, so the record is loaded
 * from it. One ~2.7 KB read for a record that is about to be unlinked anyway,
 * and it keeps the entry schema uniform across both `op` values.
 *
 * A throw from the manifest write is safe under the index lock, verified rather
 * than assumed: `withSessionIndexLock` wraps `fn()` in nested `try/finally`, so
 * the lock file is released in the inner one and the in-process queue gate in
 * the outer. The failure propagates having deleted nothing — the same
 * fail-closed shape as the prune path, for free.
 */
async function hardDeleteSessionRecord(entry: SessionIndexEntry): Promise<void> {
  const sessionDir = sessionBaseDir();
  const acpxRecordId = entry.acpxRecordId;
  const safeId = encodeURIComponent(acpxRecordId);

  // Loaded BEFORE anything is unlinked, for the manifest. If it cannot be read,
  // fall back to the index entry's own projection — `cwd` is there, and
  // `createdAt`/`closedAt` are then ABSENT from the entry, which per the schema
  // means "we could not read it", never "it had none". The body is enough: the
  // manifest takes no messages, and the log is about to be unlinked.
  const record = await loadSessionRecordBodyFromIndexEntry(entry);

  // Write-ahead, exactly as the prune path: a failure here aborts having
  // destroyed nothing.
  await appendDeletionManifest(sessionDir, [
    {
      op: "templates_rollback_delete",
      at: isoNow(),
      id: acpxRecordId,
      cwd: record?.cwd ?? entry.cwd,
      createdAt: record?.createdAt,
      closedAt: record?.closedAt,
      // This path has no --include-history: it always takes everything.
      classes: deletedFileClasses(true),
    },
  ]);

  await unlinkHardDeletedFiles(sessionDir, acpxRecordId, safeId);
  await rebuildSessionIndex(sessionDir, "template-rollback-delete").catch(() => {
    // best-effort cache rebuild; the record files are already gone
  });
}

/**
 * Every file class a hard delete takes — the same set `pruneSessionFiles` takes
 * with history included, because this path has no `--include-history` to opt out
 * of. It must stay in step with `deletedFileClasses(true)`, which is what the
 * manifest entry above claims was destroyed.
 */
async function unlinkHardDeletedFiles(
  sessionDir: string,
  acpxRecordId: string,
  safeId: string,
): Promise<void> {
  await unlinkIfPresent(path.join(sessionDir, `${safeId}.json`));
  await unlinkIfPresent(spawnStateFilePath(sessionDir, safeId));
  const logPath = path.join(sessionDir, messagesLogFileName(acpxRecordId));
  await unlinkIfPresent(logPath);
  await unlinkIfPresent(messagesLogStalePath(logPath));
  for (const ownerLog of ownerLogPaths(sessionDir, safeId)) {
    await unlinkIfPresent(ownerLog);
  }
  await unlinkIfPresent(timestampsSidecarPath(sessionDir, safeId));
  await unlinkIfPresent(markersSidecarPath(sessionDir, safeId));
  try {
    const dirEntries = await fs.readdir(sessionDir);
    for (const name of dirEntries.filter((entry) => isSessionStreamFile(entry, safeId))) {
      await unlinkIfPresent(path.join(sessionDir, name));
    }
  } catch {
    // dir vanished between operations — nothing left to clean
  }
}

export type TemplateSlugAssignment = {
  acpxRecordId: string;
  slug: string;
  version: number;
};
export type MigrateSlugsResult = {
  scanned: number;
  assigned: number;
  skipped: number;
  degenerate: number;
  failed: number;
  dryRun: boolean;
  assignments: TemplateSlugAssignment[];
};

// Deterministic created_at-asc, then acpxRecordId-asc, via a single composite key
// (NUL separator keeps the created_at boundary clean — neither field contains NUL).
function templateCreatedAtSortKey(record: SessionRecord): string {
  return `${record.template?.created_at ?? record.createdAt ?? ""}\u0000${record.acpxRecordId}`;
}

function byTemplateCreatedAtThenId(a: SessionRecord, b: SessionRecord): number {
  const aKey = templateCreatedAtSortKey(a);
  const bKey = templateCreatedAtSortKey(b);
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

type TemplateSlugPlan =
  | { kind: "assign"; slug: string; version: number }
  | { kind: "skipped" }
  | { kind: "degenerate" };

// The slug a record keeps (already-slugged). A slug-less record has NO name to
// derive one from — the session record carries none (D-NAME-HARD-MIGRATION), the
// seat does, and a template's slug is not the seat's to supply — so it stays
// slug-less (reported `degenerate`; it groups by id). DEBT SITE: the verb used to
// slugify the record's own name; whether to retire it or derive from the seat's
// name is the owner's call, not this change's.
function migrationSlugFor(record: SessionRecord): string | undefined {
  return record.template?.slug;
}

// Decide the slug+version for one template record during migration. Skips an
// already slug+version-bearing record (idempotency); otherwise assigns the
// migration slug + the next version for that slug. Updates the in-memory state.
function planTemplateSlugMigration(
  record: SessionRecord,
  maxVersionBySlug: Map<string, number>,
): TemplateSlugPlan {
  const { slug: existingSlug, version: existingVersion } = record.template ?? {};
  if (existingSlug !== undefined && typeof existingVersion === "number") {
    return { kind: "skipped" };
  }
  const slug = migrationSlugFor(record);
  if (slug === undefined) {
    return { kind: "degenerate" };
  }
  const currentMax = maxVersionBySlug.get(slug) ?? 0;
  const version = typeof existingVersion === "number" ? existingVersion : currentMax + 1;
  maxVersionBySlug.set(slug, Math.max(currentMax, version));
  return { kind: "assign", slug, version };
}

// Anchor idempotency on versions already persisted.
function seedTemplateSlugState(records: readonly SessionRecord[]): {
  maxVersionBySlug: Map<string, number>;
} {
  const maxVersionBySlug = new Map<string, number>();
  for (const record of records) {
    const slug = record.template?.slug;
    if (slug !== undefined) {
      maxVersionBySlug.set(
        slug,
        Math.max(maxVersionBySlug.get(slug) ?? 0, record.template?.version ?? 0),
      );
    }
  }
  return { maxVersionBySlug };
}

async function loadEnabledTemplateRecordsSorted(): Promise<SessionRecord[]> {
  const entries = (await loadSessionIndexEntries()).filter(
    (entry) => entry.templateEnabled === true && entry.kind !== "subagent",
  );
  // Hydrated, because the migration writes each record back; bounded by the templates alone.
  const records = (
    await Promise.all(entries.map((entry) => loadRecordFromIndexEntry(entry)))
  ).filter((record): record is SessionRecord => Boolean(record));
  // created_at asc so the EARLIEST collision gets the bare slug (D3).
  records.sort(byTemplateCreatedAtThenId);
  return records;
}

// Apply one record's migration plan: record the assignment, then (unless dry-run)
// write slug+version via the privileged writer. Tallies the outcome onto `result`.
async function migrateOneTemplateRecord(
  record: SessionRecord,
  plan: TemplateSlugPlan,
  dryRun: boolean,
  result: MigrateSlugsResult,
): Promise<void> {
  if (plan.kind === "skipped") {
    result.skipped += 1;
    return;
  }
  if (plan.kind === "degenerate") {
    result.degenerate += 1; // emoji-only/empty name — leave slug-less (groups by id)
    return;
  }
  result.assignments.push({
    acpxRecordId: record.acpxRecordId,
    slug: plan.slug,
    version: plan.version,
  });
  if (dryRun) {
    result.assigned += 1;
    return;
  }
  try {
    record.template = { ...record.template, enabled: true, slug: plan.slug, version: plan.version };
    await writeSessionRecordWithLifecycle(record);
    result.assigned += 1;
  } catch {
    result.failed += 1;
  }
}

/**
 * Idempotent one-shot backfill of slug + version onto existing (enabled)
 * templates. Only fills where ABSENT — never renumbers an already-versioned
 * record (re-runnable as a no-op). Collisions (two distinct templates slugifying
 * to the same base, D3) get DISTINCT slugs (`-2`, `-3` by created_at), never
 * merged. Runs under the index lock; in-memory bookkeeping keeps the assignment
 * consistent across the batch without re-reading the index per record.
 */
export async function migrateTemplateSlugs(
  options: { dryRun?: boolean } = {},
): Promise<MigrateSlugsResult> {
  await ensureSessionDir();
  return await withSessionIndexLock(sessionBaseDir(), async () => {
    const records = await loadEnabledTemplateRecordsSorted();
    const { maxVersionBySlug } = seedTemplateSlugState(records);
    const result: MigrateSlugsResult = {
      scanned: records.length,
      assigned: 0,
      skipped: 0,
      degenerate: 0,
      failed: 0,
      dryRun: options.dryRun === true,
      assignments: [],
    };
    for (const record of records) {
      const plan = planTemplateSlugMigration(record, maxVersionBySlug);
      await migrateOneTemplateRecord(record, plan, options.dryRun === true, result);
    }
    return result;
  });
}

export async function listSubagentsForSession(
  parentAcpxRecordId: string,
): Promise<SessionRecord[]> {
  const entries = (await loadSessionIndexEntries()).filter(
    (session) => session.kind === "subagent",
  );
  // Bodies to find the children, then hydrate only those: every subagent in the store is
  // read, but only this parent's have their messages logs loaded (brick 38465e2c).
  const records = await mapWithConcurrency(entries, SESSION_SCAN_CONCURRENCY, async (entry) => {
    const record = await loadSessionRecordBodyFromIndexEntry(entry);
    if (record?.parentSessionId !== parentAcpxRecordId) {
      return undefined;
    }
    return await hydrateSessionRecordMessages(record).catch(() => undefined);
  });
  return records
    .filter((entry) => entry !== undefined)
    .toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

export type PruneOptions = {
  agentCommand?: string;
  agentName?: string;
  before?: Date;
  olderThanMs?: number;
  includeHistory?: boolean;
  /** Opt in to deleting template blueprints too. Off by default — see isTemplateMarkedOnDisk. */
  includeTemplates?: boolean;
  dryRun?: boolean;
  /** Exactly these sessions (acpx record id, ACP session id, or unique suffix). */
  sessionIds?: string[];
  /** Absolute, already-resolved. Exact equality against the record's cwd. */
  cwd?: string;
  /**
   * The resolved CLI scope (`PruneScope`), recorded verbatim in each deletion
   * manifest entry so an investigator sees what the operator actually asked for,
   * not just which sessions matched. Typed loosely on purpose: the shape is the
   * CLI's, and the core has no business depending on a CLI type. Absent =>
   * omitted from the entry.
   */
  auditScope?: unknown;
  /**
   * Invoked once after record loading and BEFORE both the dry-run early return
   * and the first unlink. Throwing aborts with nothing deleted.
   *
   * ⚠️ DO NOT move this call below the `if (options.dryRun)` early return. That
   * is the obvious reading of "before the delete loop" and it is the bug: it
   * would exempt --dry-run from the caller's all-or-nothing id contract, so
   * `prune --dry-run <good-id> <typo>` would preview 1 session and report
   * success while the real run it is previewing aborts. A preview that does not
   * fail where the real run fails is worse than no preview. The callback gets
   * `dryRun` and decides what to render.
   * test/sessions-prune.test.ts "onBeforeDelete runs on a dry run too" goes red
   * if this moves.
   */
  onBeforeDelete?: (plan: {
    records: SessionRecord[];
    strandedStreamFiles: number;
    strandedStreamBytes: number;
    dryRun: boolean;
  }) => void;
};

export type PruneResult = {
  pruned: SessionRecord[];
  /** Template blueprints that matched every prune criterion and were spared anyway. */
  skippedTemplates: SessionRecord[];
  bytesFreed: number;
  dryRun: boolean;
  /**
   * Stream files owned by the pruned records that were NOT deleted (no
   * --include-history). Nothing can ever match them again — prune selects off
   * the record index, so once the record is gone no later prune reclaims them.
   * Both are 0 when includeHistory is true.
   */
  strandedStreamFiles: number;
  strandedStreamBytes: number;
  /** Lines this run appended to the deletion manifest — 0 on a dry run, because
   *  a dry run destroys nothing and so records nothing. Lets a scripted consumer
   *  assert the audit actually happened rather than trusting that it did. */
  auditEntries: number;
};

/** Index-entry counts for the CLI's unscoped-prune refusal. Deliberately cheap:
 *  index entries only, never a record load — the refusal's whole job is to cost
 *  nothing on a path that deletes nothing. The numbers are therefore an upper
 *  bound (the template skip needs loaded records), which is why the refusal says
 *  "considers", not "deletes". */
export type PruneCandidateCounts = {
  total: number;
  inCwd: number;
};

/** One positional id, resolved against the index for the CLI's all-or-nothing
 *  contract. `openMatches` is what separates "no such session" from "close it
 *  first" — a distinction the prunable-record set alone cannot make. */
export type PruneIdResolution = {
  id: string;
  closedMatches: { acpxRecordId: string; lastUsedAt: string }[];
  openMatches: number;
};

/**
 * Deliberately BROADER than `isTemplateRecord` above, and the two must not be
 * merged. `isTemplateRecord` gates *resolution* (`enabled === true` — only a live
 * template resolves under its slug); this gates *destruction*, where the safe
 * answer is the wider one.
 *
 * ⚠️ DO NOT "unify" this with isTemplateRecord or narrow it to
 * `template?.enabled === true`. It looks like the obvious cleanup and it is the
 * bug: `softRetractTemplateRecord` retires a template by flipping `enabled:false`
 * while KEEPING the block, precisely so the blueprint survives for rollback — so
 * an enabled-gated test hands every soft-retracted blueprint straight back to
 * prune, and `templates rollback` then has nothing to roll back to. The mark is
 * the presence of the block, at any version, enabled or not. The disabled-template
 * case in test/sessions-prune.test.ts goes red if this is narrowed.
 *
 * ⚠️ Reads the RAW on-disk `template` field, not `record.template` (brick://bbaa1ef4).
 * `record.template` is `parseTemplateState`'s output (parse.ts) — LOSSY by design:
 * a `template` block the parser cannot recognize (unrecognized/mistyped fields, or
 * a non-object value) leniently parses to `undefined`, since the daemon only
 * round-trips the block and never authors it. That makes a check against the
 * PARSED value blind to a block that is present-but-malformed on disk from the
 * very first read — and a plain checkpoint write re-parses and re-serializes,
 * so the malformed block then vanishes from disk too, deleting the evidence it
 * was ever there. `raw.template != null` is a strict superset of
 * `parseTemplateState(raw) != null` in the destruction-safe direction: every
 * raw shape the parser accepts is also raw-non-null, so this only ever widens
 * what gets protected, never narrows it. Measured against a real prune run:
 * before this fix, a malformed-but-present block was NOT skipped and was
 * deleted with no warning (bbaa1ef4 probe/FINDINGS.md).
 */
async function isTemplateMarkedOnDisk(entry: SessionIndexEntry): Promise<boolean> {
  try {
    const payload = await fs.readFile(path.join(sessionBaseDir(), entry.file), "utf8");
    const raw = JSON.parse(payload) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return false;
    }
    return (raw as Record<string, unknown>).template != null;
  } catch {
    // TE-caught (bbaa1ef4 F1): fail CLOSED toward preservation. This read can
    // fail for reasons that have nothing to do with whether the record is a
    // template — a transient EIO, EMFILE under box load, or the file being
    // concurrently replaced or removed — and `false` here means "not
    // template-marked" -> prunable -> DELETED. For a destruction guard the
    // error path IS the guard: an unreadable file must read as "possibly a
    // protected blueprint, skip it this run" (it can be re-evaluated on the
    // next prune), never as "assume it's safe to delete." This is what makes
    // "only ever widens what gets protected, never narrows it" (above) true
    // of the function as implemented, not just of the raw!=null expression.
    return true;
  }
}

function closedAtOrLastUsedAt(record: SessionRecord): string {
  return record.closedAt ?? record.lastUsedAt;
}

function isSessionStreamFile(fileName: string, safeId: string): boolean {
  return (
    fileName === `${safeId}.stream.ndjson` ||
    fileName === `${safeId}.stream.lock` ||
    fileName.startsWith(`${safeId}.stream.`)
  );
}

const STREAM_FILE_INFIX = ".stream.";

/**
 * Inverse of `isSessionStreamFile`: safeId → the stream files that id owns, in
 * `dirEntries` order. Built ONCE per invocation and shared by every record,
 * replacing a per-record `dirEntries.filter(isSessionStreamFile)` over the whole
 * listing. On this box that filter was 2,362 records × 15,325 entries ≈ 36M
 * predicate calls, measured at +821 ms / 1.17x on a box-wide run
 * (brick://dd4cb0e8 verification/VERIFICATION.md §14) — and paid on EVERY prune,
 * because exactly one of measureStrandedStreams / pruneSessionFiles runs on any
 * given invocation.
 *
 * ⚠️ DO NOT narrow this to the FIRST `.stream.` in each filename. It looks like
 * the obvious loop and it is a silent data-loss bug: a safeId may itself contain
 * `.stream.`, and a first-occurrence-only index stops finding those sessions'
 * files entirely — so their streams survive a prune that reports having taken
 * them. The existing `stream-session.stream-neighbor` fixture CANNOT catch it
 * (it contains `.stream-`, not `.stream.`); the test "a session id containing
 * .stream. still owns its stream files" is the one that reds.
 *
 * The `at === 0` case (empty safeId) is kept rather than skipped so this is
 * byte-for-byte the inverse of the predicate above, which also matches it.
 */
function indexStreamFilesBySafeId(dirEntries: string[]): Map<string, string[]> {
  const bySafeId = new Map<string, string[]>();
  for (const name of dirEntries) {
    for (
      let at = name.indexOf(STREAM_FILE_INFIX);
      at !== -1;
      at = name.indexOf(STREAM_FILE_INFIX, at + 1)
    ) {
      const safeId = name.slice(0, at);
      const owned = bySafeId.get(safeId);
      if (owned) {
        owned.push(name);
      } else {
        bySafeId.set(safeId, [name]);
      }
    }
  }
  return bySafeId;
}

function streamFilesFor(streamFilesBySafeId: Map<string, string[]>, safeId: string): string[] {
  return streamFilesBySafeId.get(safeId) ?? [];
}

export async function pruneSessions(options: PruneOptions = {}): Promise<PruneResult> {
  await ensureSessionDir();
  const entries = await loadSessionIndexEntries();

  const eligible = filterPruneCandidates(
    entries,
    options.agentCommand,
    options.agentName,
    options.sessionIds,
    options.cwd,
  );

  const cutoff =
    options.before ??
    (options.olderThanMs != null ? new Date(Date.now() - options.olderThanMs) : undefined);

  const { prunable: records, skippedTemplates } = await loadPrunableRecords(
    eligible,
    cutoff,
    options.includeTemplates === true,
    options.cwd,
    options.sessionIds,
  );

  const sessionDir = sessionBaseDir();

  // Read the directory once upfront, then invert it once (indexStreamFilesBySafeId)
  // so stream-file matching costs a Map lookup per session instead of a scan of
  // the whole listing per session.
  //
  // Unconditional, and the justification is now TRUE where it used to overstate:
  // the stranded-stream total really is reported on every run, dry ones
  // included, in TEXT as well as JSON. It was not before — `printPrunePlan` is
  // suppressed on dry runs, so a text `--dry-run` computed the total and showed
  // the operator none of it, while this comment claimed otherwise and was the
  // load-bearing justification for a cost paid on every invocation. A preview
  // that does not say what it would strand is hiding the verb's single worst
  // measured behaviour.
  let dirEntries: string[] = [];
  try {
    dirEntries = await fs.readdir(sessionDir);
  } catch {
    // ignore
  }
  const streamFilesBySafeId = indexStreamFilesBySafeId(dirEntries);

  const { files: strandedStreamFiles, bytes: strandedStreamBytes } = await measureStrandedStreams(
    records,
    sessionDir,
    streamFilesBySafeId,
    options.includeHistory === true,
  );

  options.onBeforeDelete?.({
    records,
    strandedStreamFiles,
    strandedStreamBytes,
    dryRun: options.dryRun === true,
  });

  if (options.dryRun) {
    return {
      pruned: records,
      skippedTemplates,
      bytesFreed: 0,
      dryRun: true,
      strandedStreamFiles,
      strandedStreamBytes,
      auditEntries: 0,
    };
  }

  const includeHistory = options.includeHistory === true;

  // ⚠️ WRITE-AHEAD, and its position between the two lines above and below is
  // the whole design. Two ways to get it wrong, each of which type-checks:
  //
  //  - ABOVE the id-contract check in `onBeforeDelete` => `prune <good-id>
  //    <typo>` records deletions that then never happen.
  //  - ABOVE the `if (options.dryRun)` return => every `--dry-run` writes a
  //    false audit trail. This is the EXACT INVERSE of the ⚠️ on
  //    `onBeforeDelete` above, which forbids moving THAT call below the same
  //    return. The two calls sit either side of one line and their correct
  //    placements are opposite: the contract check must not be exempted from a
  //    preview, and the audit record must not be written for one.
  //
  // A throw here aborts with NOTHING deleted, on the abort path the
  // all-or-nothing id contract already depends on — so the failure mode is
  // "nothing happened", and there is no such thing as destroyed-but-unrecorded.
  // Abort costs zero new failure machinery; best-effort would cost a silently
  // missing audit record on exactly the box that is already unhealthy.
  const auditEntries = await appendDeletionManifest(
    sessionDir,
    records.map(
      (record): DeletionManifestEntry => ({
        op: "sessions_prune",
        at: isoNow(),
        agent: options.agentName,
        scope: options.auditScope,
        id: record.acpxRecordId,
        cwd: record.cwd,
        createdAt: record.createdAt,
        closedAt: record.closedAt,
        classes: deletedFileClasses(includeHistory),
      }),
    ),
  );

  let bytesFreed = 0;
  for (const record of records) {
    bytesFreed += await pruneSessionFiles(record, sessionDir, streamFilesBySafeId, includeHistory);
  }

  await rebuildSessionIndex(sessionDir, "prune").catch(() => {
    // best effort cache rebuild
  });

  await reapSeatsOfPrunedRecords(sessionDir, records);

  return {
    pruned: records,
    skippedTemplates,
    bytesFreed,
    dryRun: false,
    strandedStreamFiles,
    strandedStreamBytes,
    auditEntries,
  };
}

/**
 * A SEAT EXISTS ONLY FOR A SESSION THAT HAS A RECORD (brick `6cb4f4dc`): when prune
 * deletes the last record that held a seat, the row goes with it. Measured on
 * devbox-staging, acpx-ui's catalogue probe is `sessions new` → `close` → `prune`, and
 * the prune used to leave 28–29 rows whose holder no longer existed.
 *
 * Only the seats of the records JUST deleted are asked about, and only a seat with NO
 * remaining holder — hot or archived, parseable or not — is removed
 * (`persistence/seat-holderless.ts` carries the class).
 *
 * BEST-EFFORT, AND DELIBERATELY NOT A REASON FOR PRUNE TO FAIL: the records are already
 * deleted, so an unreadable or unwritable store here must not turn a completed prune
 * into an error. A row left behind is not lost — `acpx seats backfill` lists and reaps
 * the same class.
 */
async function reapSeatsOfPrunedRecords(
  sessionDir: string,
  records: readonly SessionRecord[],
): Promise<void> {
  const seatIds = new Set(
    records.flatMap((record) => (record.seatId === undefined ? [] : [record.seatId])),
  );
  if (seatIds.size === 0) {
    return;
  }
  try {
    await reapHolderlessSeats(sessionDir, await findHolderlessSeats(sessionDir, seatIds));
  } catch {
    // best effort — see above
  }
}

/**
 * The two deletion tiers, as the manifest records them.
 *
 * RECORD tier (always): the session record, its messages sidecar, and the queue
 * owner's log — acpx's own file, whose only reader takes a session id and is
 * unreachable once the record is gone.
 *
 * HISTORY tier (unless `--no-include-history`): the event streams and the
 * timestamps sidecar (and, counted with it, the marker sidecar — C5). The sidecar is acpx-ui's file, and acpx deletes it not as
 * a tidy-up in someone else's data but because it is an INDEX OF THE STREAM and
 * the stream is acpx's: acpx-ui derives its path from the stream path and only
 * ever opens it that way, so deleting the stream makes it unreachable to its own
 * owner in the same act. Keep the stream and the index stays with it — which is
 * exactly what the tiering encodes.
 */
function deletedFileClasses(includeHistory: boolean): string[] {
  return includeHistory
    ? ["record", "messages", "stream", "timestamps", "owner"]
    : ["record", "messages", "owner"];
}

async function measureStrandedStreams(
  records: SessionRecord[],
  sessionDir: string,
  streamFilesBySafeId: Map<string, string[]>,
  includeHistory: boolean,
): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  if (includeHistory) {
    // Nothing is stranded — the delete loop takes these files too.
    return { files, bytes };
  }
  for (const record of records) {
    const safeId = encodeURIComponent(record.acpxRecordId);
    for (const name of streamFilesFor(streamFilesBySafeId, safeId)) {
      files += 1;
      try {
        bytes += (await fs.stat(path.join(sessionDir, name))).size;
      } catch {
        // raced away between readdir and stat — it is not ours to strand
      }
    }
  }
  return { files, bytes };
}

/**
 * `sessionIds` and `cwd` are SELECTIVE predicates and so may read the index
 * entry, where the template check above must not. The direction of failure is
 * what separates them: a protective predicate that reads an absent projection
 * turns a missing field into a deleted blueprint, whereas a selective predicate
 * reading a stale one merely fails to select — nothing extra is deleted. Both
 * fields it reads (`cwd`, `acpxRecordId`/`acpSessionId`) are required on
 * SessionIndexEntry, not optional hot-path enrichment. `cwd` is re-confirmed on
 * the loaded record in loadPrunableRecords anyway, closing the one direction in
 * which a stale index could over-select.
 */
function filterPruneCandidates(
  entries: SessionIndexEntry[],
  agentCommand: string | undefined,
  agentName: string | undefined,
  sessionIds: string[] | undefined,
  cwd: string | undefined,
): SessionIndexEntry[] {
  return entries.filter(
    (entry) =>
      entry.closed &&
      (!agentCommand || matchesAgentIdentity(entry, agentCommand, agentName)) &&
      matchesPruneSelectors(entry, sessionIds, cwd),
  );
}

/**
 * Ids and `--cwd` are a UNION — "this directory's, plus the ones I name". Age
 * filters then intersect the result, which is why they are applied separately in
 * loadPrunableRecords rather than here.
 *
 * ⚠️ NOT an intersection. That looks like the obvious reading of "combine the
 * filters" and it silently drops every named session that lives outside the
 * invocation cwd — which, under the all-or-nothing id contract, turns a valid
 * `prune --cwd <id-from-elsewhere>` into a whole-run abort.
 * test/sessions-prune-scope.test.ts "binds the id as an id" goes red if this
 * becomes an intersection.
 */
function matchesPruneSelectors(
  entry: SessionIndexEntry,
  sessionIds: string[] | undefined,
  cwd: string | undefined,
): boolean {
  if (!sessionIds && cwd == null) {
    return true;
  }
  if (cwd != null && entry.cwd === cwd) {
    return true;
  }
  return sessionIds?.some((id) => matchesPruneSessionId(entry, id)) === true;
}

/**
 * Suffix — deliberately not `includes` and not `startsWith`. "acpx record id,
 * ACP session id, or unique SUFFIX" is the documented id contract everywhere
 * else in this CLI (`recover`, `prompt -s`), and a looser match on a destructive
 * verb selects sessions the operator did not name.
 *
 * Exported so the CLI's all-or-nothing contract check resolves ids by exactly the
 * same rule the core selected them with. Two copies of a matcher that decides what
 * gets deleted is one drift away from "I named four and it deleted three".
 */
export function matchesPruneSessionId(
  target: Pick<SessionIndexEntry, "acpxRecordId" | "acpSessionId">,
  id: string,
): boolean {
  return (
    target.acpxRecordId === id ||
    target.acpSessionId === id ||
    target.acpxRecordId.endsWith(id) ||
    target.acpSessionId.endsWith(id)
  );
}

export async function countPruneCandidates(options: {
  agentCommand?: string;
  agentName?: string;
  cwd: string;
}): Promise<PruneCandidateCounts> {
  await ensureSessionDir();
  const entries = await loadSessionIndexEntries();
  const eligible = filterPruneCandidates(
    entries,
    options.agentCommand,
    options.agentName,
    undefined,
    undefined,
  );
  return {
    total: eligible.length,
    inCwd: eligible.filter((entry) => entry.cwd === options.cwd).length,
  };
}

export async function resolvePruneSessionIds(
  ids: string[],
  options: { agentCommand?: string; agentName?: string },
): Promise<PruneIdResolution[]> {
  await ensureSessionDir();
  const entries = await loadSessionIndexEntries();
  const mine = entries.filter(
    (entry) =>
      !options.agentCommand || matchesAgentIdentity(entry, options.agentCommand, options.agentName),
  );
  return ids.map((id) => {
    const matches = mine.filter((entry) => matchesPruneSessionId(entry, id));
    return {
      id,
      closedMatches: matches
        .filter((entry) => entry.closed)
        .map((entry) => ({
          acpxRecordId: entry.acpxRecordId,
          lastUsedAt: entry.lastUsedAt,
        })),
      openMatches: matches.filter((entry) => !entry.closed).length,
    };
  });
}

/**
 * The template check deliberately runs HERE, on the fully-loaded record, and not
 * up in filterPruneCandidates on the index entry. SessionIndexEntry.templateSlug
 * & friends are optional hot-path enrichment: an old index, or an entry written
 * by acpx-ui, simply lacks them. Filtering on a field that may be absent turns a
 * missing projection into a deleted blueprint.
 *
 * The destruction guard itself (`isTemplateMarkedOnDisk`) re-reads the entry's
 * RAW on-disk JSON rather than trusting `record.template` — `record.template`
 * is `parseTemplateState`'s lossy parsed output and is NOT the authority for
 * this check (brick://bbaa1ef4; the loaded `record` is still the authority for
 * every other prune decision here — cutoff, cwd, sessionIds). The raw re-read
 * is deliberately scoped to prune's own load path, not threaded into
 * `loadRecordFromIndexEntry` or the shared parser — those have a dozen other
 * call sites this guard has no business widening into.
 */
async function loadPrunableRecords(
  entries: SessionIndexEntry[],
  cutoff: Date | undefined,
  includeTemplates: boolean,
  cwd: string | undefined,
  sessionIds: string[] | undefined,
): Promise<{ prunable: SessionRecord[]; skippedTemplates: SessionRecord[] }> {
  const prunable: SessionRecord[] = [];
  const skippedTemplates: SessionRecord[] = [];
  const cutoffIso = cutoff?.toISOString();
  for (const entry of entries) {
    // The BODY: prune deletes files and reports ids; it never reads a conversation, and
    // hydrating each candidate retained up to 200 messages per prunable record (brick 38465e2c).
    const record = await loadSessionRecordBodyFromIndexEntry(entry);
    if (!record || !isBeforeCutoff(record, cutoffIso)) {
      continue;
    }
    if (!includeTemplates && (await isTemplateMarkedOnDisk(entry))) {
      skippedTemplates.push(record);
      continue;
    }
    if (isPruneCwdMismatch(record, cwd, sessionIds)) {
      continue;
    }
    prunable.push(record);
  }
  return { prunable, skippedTemplates };
}

/**
 * Re-confirms `--cwd` on the LOADED record, which is the authority, exactly as
 * the template check is. filterPruneCandidates already narrowed on `entry.cwd`;
 * this is what stops a stale index entry pointing at the target directory from
 * getting a record that lives elsewhere deleted. Exact equality, never a
 * prefix/subtree match — `/w/p/sweep` must not select `/w/p/sweep-32002`.
 * test/sessions-prune.test.ts "cwd is not out-run by a stale index entry" goes red
 * if this is dropped.
 *
 * An explicitly NAMED session is exempt: ids and cwd are a union, so a named
 * session is selected on its own merit and its cwd is irrelevant. The stale-index
 * guard is unaffected — an id the operator did not type cannot reach this branch.
 */
function isPruneCwdMismatch(
  record: SessionRecord,
  cwd: string | undefined,
  sessionIds: string[] | undefined,
): boolean {
  if (cwd == null || record.cwd === cwd) {
    return false;
  }
  return sessionIds?.some((id) => matchesPruneSessionId(record, id)) !== true;
}

function isBeforeCutoff(record: SessionRecord, cutoffIso: string | undefined): boolean {
  return !cutoffIso || closedAtOrLastUsedAt(record) < cutoffIso;
}

async function pruneSessionFiles(
  record: SessionRecord,
  sessionDir: string,
  streamFilesBySafeId: Map<string, string[]>,
  includeHistory: boolean,
): Promise<number> {
  return unlinkPrunedSessionFiles(record, sessionDir, streamFilesBySafeId, includeHistory);
}

async function unlinkPrunedSessionFiles(
  record: SessionRecord,
  sessionDir: string,
  streamFilesBySafeId: Map<string, string[]>,
  includeHistory: boolean,
): Promise<number> {
  const safeId = encodeURIComponent(record.acpxRecordId);
  let bytesFreed = await unlinkCountingBytes(path.join(sessionDir, `${safeId}.json`));
  // A7: the spawn-state file goes with its record, RECORD tier — kept under `--no-include-history`.
  bytesFreed += await unlinkCountingBytes(spawnStateFilePath(sessionDir, safeId));
  const logPath = path.join(sessionDir, messagesLogFileName(record.acpxRecordId));
  bytesFreed += await unlinkCountingBytes(logPath);
  bytesFreed += await unlinkCountingBytes(messagesLogStalePath(logPath));
  for (const ownerLog of ownerLogPaths(sessionDir, safeId)) {
    bytesFreed += await unlinkCountingBytes(ownerLog);
  }
  if (includeHistory) {
    for (const name of streamFilesFor(streamFilesBySafeId, safeId)) {
      bytesFreed += await unlinkCountingBytes(path.join(sessionDir, name));
    }
    bytesFreed += await unlinkCountingBytes(timestampsSidecarPath(sessionDir, safeId));
    bytesFreed += await unlinkCountingBytes(markersSidecarPath(sessionDir, safeId));
  }
  return bytesFreed;
}

/**
 * The queue owner's log and its one rotated generation (`<id>.owner.log.1`,
 * written by `openOwnerLogFile` in `queue-owner-process.ts`) — RECORD tier, so both go even under
 * `--no-include-history`. acpx's own files, rotated at 1 MiB; their only reader
 * takes a session id and is unreachable once the record is gone.
 *
 * ⚠️ RESOLVED FROM `sessionDir`, NEVER FROM `homedir()`. The WRITER
 * (`queue-owner-process.ts` `openQueueOwnerLogFd`) builds this path from a bare
 * `homedir()` and its reader's comment records that as deliberate — *"the log is
 * intentionally not state-home-isolated"*. So "delete it where it was written"
 * is the obvious reading and it is FORBIDDEN: under `ACPX_STATE_HOME`
 * isolation it would make every prune test reach OUT of its temp store and
 * unlink real owner logs from the developer's `~/.acpx`. Deleting from
 * `sessionDir` is a harmless no-op inside the temp store instead.
 *
 * Residual, stated rather than hidden: in a deployment where
 * `ACPX_STATE_HOME !== HOME`, owner logs survive a prune. That fails SAFE
 * (nothing wrongly deleted) and is consistent with the writer's own stated
 * intent. Because the unlink is always ATTEMPTED, the manifest's `classes`
 * carries `"owner"` either way and never over-claims about a file that was
 * already absent — the same as every other class here, none of which is
 * stat-confirmed.
 *
 * Pinned by the T-ISO-4 decoy test, which is the ONE test allowed to diverge
 * `HOME` from `ACPX_STATE_HOME` (both to temp paths, neither ever the real `~`),
 * because the property does not exist while they are equal.
 */
function ownerLogPaths(sessionDir: string, safeId: string): string[] {
  const live = path.join(sessionDir, `${safeId}.owner.log`);
  return [live, `${live}.1`];
}

/**
 * acpx-ui's per-message `{offset, ts}` index for a session's event stream —
 * HISTORY tier, because it is a SIDECAR OF THE STREAM and follows it.
 *
 * acpx neither writes nor reads this file; acpx-ui derives its path from the
 * stream path by string replacement and only ever loads it with that derived
 * path. Delete the stream and acpx-ui never opens this file again — so deleting
 * it alongside is not acpx destroying another repo's data, it is acpx removing
 * an index it just made unreachable. Keep the stream
 * (`--no-include-history`) and the index stays with it.
 */
/**
 * C5 / block A8: atrium's marker sidecar `<id>.markers.ndjson` — another INDEX OF THE STREAM, so it is
 * history tier and goes wherever the timestamps sidecar goes (counted in the `"timestamps"` class of
 * `deletedFileClasses`). Not a stream segment: `isSessionStreamFile` must not match it.
 */
/** `<id>.spawn-state` (A7, C3.4) — record-tier machinery of a spawn-owned session; counted in `"record"`. */
function spawnStateFilePath(sessionDir: string, safeId: string): string {
  return path.join(sessionDir, `${safeId}${SPAWN_STATE_SUFFIX}`);
}

function markersSidecarPath(sessionDir: string, safeId: string): string {
  return path.join(sessionDir, `${safeId}.markers.ndjson`);
}

function timestampsSidecarPath(sessionDir: string, safeId: string): string {
  return path.join(sessionDir, `${safeId}.timestamps.ndjson`);
}

async function unlinkCountingBytes(filePath: string): Promise<number> {
  let bytes = 0;
  try {
    const stat = await fs.stat(filePath);
    bytes = stat.size;
  } catch {
    // file already gone
  }
  await fs.unlink(filePath).catch(() => undefined);
  return bytes;
}
