import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z, ZodError } from "zod";
import { acpAdapterKind } from "../acp/agent-command.js";
import { effectiveCreateCwd } from "../config/session-root.js";
import { AcpxOperationalError } from "../errors.js";
import type { AcpJsonRpcMessage, SessionRecord } from "../types.js";
import { UNKNOWN_TOP_LEVEL_FIELDS } from "../types.js";
import { archivedRecordIdRefusal } from "./archive/record-id.js";
import { defaultSessionEventLog, sessionEventActivePath } from "./event-log.js";
import { setLoggedMessageCount } from "./messages-log-bookkeeping.js";
import { messagesLogPath } from "./messages-log.js";
import { listSessionRecordBodies, parseSessionRecord, writeSessionRecord } from "./persistence.js";
import { type PrincipalCreator, withRecordedPrincipal } from "./persistence/principal.js";
import { SEAT_FIELD_PARTITION } from "./persistence/seat-fields.js";
import { mintSeatRowBestEffort } from "./persistence/seat-store.js";
import { sessionBaseDir } from "./persistence/session-base-dir.js";
import { namesAgentSession } from "./sleeping.js";

const SUPPORTED_FORMAT_VERSION = 1;

const exportedMessagesLogSchema = z.object({
  path: z.literal(".messages.ndjson").optional(),
  state: z.object({
    v: z.literal(1),
    count: z.number().int().nonnegative(),
    base_index: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
  }),
  data: z.string(),
  inline_count: z.number().int().nonnegative(),
});

const exportedSessionSchema = z.object({
  format_version: z.literal(SUPPORTED_FORMAT_VERSION),
  exported_at: z.string(),
  exported_by: z.string(),
  messages_log: exportedMessagesLogSchema.optional(),
  session: z.object({
    record_id: z.string(),
    name: z.string().nullable(),
    agent: z.string(),
    agent_name: z.string().optional(),
    cwd_relative: z.string(),
    cwd_original: z.string().optional(),
    cwd_absolute_original: z.string().optional(),
    created_at: z.string(),
    updated_at: z.string(),
    state: z.unknown(),
  }),
  history: z.array(z.unknown()),
});

type ParsedExportedSession = z.infer<typeof exportedSessionSchema>;
type ParsedExportedMessagesLog = NonNullable<ParsedExportedSession["messages_log"]>;

export type ImportSessionOptions = {
  newCwd?: string;
  expectedAgentName?: string;
  expectedAgentCommand?: string;
  /** `--record-id`: the new record's id, chosen by the caller (C6.2); refused when it exists. */
  recordId?: string;
  /** Written into the new record's metadata in the import's own write (`created_by_call`, C6.2). */
  metadata?: Record<string, string>;
  /**
   * The IMPORTER, as a principal creator: the session running `sessions import`, or undefined from a bare
   * shell. The imported session's principal is recorded from it, never from the archive (brick d1d9710c).
   */
  principalCreator?: PrincipalCreator;
};

class SessionImportError extends AcpxOperationalError {
  readonly code: string;
  readonly exitCode = 2;

  constructor(message: string, code: string) {
    super(message, {
      outputCode: "USAGE",
      detailCode: code,
      origin: "cli",
    });
    this.code = code;
  }
}

function importError(message: string, code: string): SessionImportError {
  return new SessionImportError(message, code);
}

function parseArchiveJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw importError(
      `Invalid session export archive JSON: ${error instanceof Error ? error.message : String(error)}`,
      "invalid-archive",
    );
  }
}

function assertSupportedFormatVersion(parsed: unknown): void {
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  if (record.format_version !== SUPPORTED_FORMAT_VERSION) {
    throw importError(
      `Unsupported session export format_version ${String(record.format_version)}; supported version is ${SUPPORTED_FORMAT_VERSION}`,
      "unsupported-format-version",
    );
  }
}

function parseArchive(raw: string): ParsedExportedSession {
  const parsed = parseArchiveJson(raw);
  assertSupportedFormatVersion(parsed);

  try {
    return exportedSessionSchema.parse(parsed);
  } catch (error) {
    if (error instanceof ZodError) {
      throw importError(
        `Invalid session export archive: ${error.issues[0]?.message}`,
        "invalid-archive",
      );
    }
    throw error;
  }
}

/** The caller's `--record-id` (C6.2), refused when a record already has it — else a fresh one. */
async function importRecordId(sessionsDir: string, requested: string | undefined): Promise<string> {
  if (requested === undefined) {
    return await generateRecordId(sessionsDir);
  }
  if (await recordFileExists(sessionsDir, requested)) {
    throw importError(
      "record-id destination already exists; refusing to import another session",
      "record-exists",
    );
  }
  const archived = await archivedRecordIdRefusal(requested);
  if (archived) {
    throw importError(archived, "record-exists");
  }
  return requested;
}

/** `created_by_call` (C6.2) rides the import's own write. */
function withCallerMetadata(
  record: SessionRecord,
  metadata: Record<string, string> | undefined,
): void {
  if (metadata && Object.keys(metadata).length > 0) {
    record.metadata = { ...record.metadata, ...metadata };
  }
}

async function recordFileExists(sessionsDir: string, recordId: string): Promise<boolean> {
  try {
    await fs.access(path.join(sessionsDir, `${encodeURIComponent(recordId)}.json`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function generateRecordId(sessionsDir: string): Promise<string> {
  for (;;) {
    const recordId = randomUUID();
    const filePath = path.join(sessionsDir, `${encodeURIComponent(recordId)}.json`);
    try {
      await fs.access(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return recordId;
      }
      throw error;
    }
  }
}

function resolveImportedCwd(cwdRelative: string, newCwd: string | undefined): string {
  if (newCwd) {
    return path.resolve(newCwd);
  }
  if (path.isAbsolute(cwdRelative)) {
    return cwdRelative;
  }
  return path.join(os.homedir(), cwdRelative);
}

function assertExpectedAgentCommand(
  parsed: ParsedExportedSession,
  sourceRecord: SessionRecord,
  options: Pick<ImportSessionOptions, "expectedAgentName" | "expectedAgentCommand">,
): void {
  const expectedAgentCommand = options.expectedAgentCommand;
  if (!expectedAgentCommand) {
    return;
  }
  const expectedAgentName = normalizeAgentIdentity(options.expectedAgentName);
  const archiveAgentName = normalizeAgentIdentity(parsed.session.agent_name);
  const archiveCommandMatches = agentCommandMatchesExpected(
    parsed.session.agent,
    expectedAgentCommand,
    expectedAgentName,
  );
  const stateCommandMatches = agentCommandMatchesExpected(
    sourceRecord.agentCommand,
    expectedAgentCommand,
    expectedAgentName,
  );

  if (
    archiveCommandMatches &&
    stateCommandMatches &&
    archiveAgentNameMatches({
      archiveAgentName,
      expectedAgentName,
      archiveCommand: parsed.session.agent,
      stateCommand: sourceRecord.agentCommand,
      expectedAgentCommand,
    })
  ) {
    sourceRecord.agentCommand = expectedAgentCommand;
    sourceRecord.agentName = expectedAgentName;
    return;
  }
  throw importError(
    "Session export archive agent does not match the requested agent",
    "agent-mismatch",
  );
}

function archiveAgentNameMatches(params: {
  archiveAgentName: string | undefined;
  expectedAgentName: string | undefined;
  archiveCommand: string;
  stateCommand: string;
  expectedAgentCommand: string;
}): boolean {
  if (
    params.archiveCommand === params.expectedAgentCommand &&
    params.stateCommand === params.expectedAgentCommand
  ) {
    return true;
  }
  return (
    params.archiveAgentName == null ||
    params.expectedAgentName == null ||
    params.archiveAgentName === params.expectedAgentName
  );
}

function normalizeAgentIdentity(agentName: string | undefined): string | undefined {
  const normalized = agentName?.trim().toLowerCase();
  if (!normalized || normalized.length === 0) {
    return undefined;
  }
  return normalized === "factory-droid" || normalized === "factorydroid" ? "droid" : normalized;
}

function agentCommandMatchesExpected(
  archivedCommand: string,
  expectedAgentCommand: string,
  expectedAgentName: string | undefined,
): boolean {
  if (archivedCommand === expectedAgentCommand) {
    return true;
  }
  return expectedAgentName
    ? commandLooksLikeBuiltInAgent(archivedCommand, expectedAgentName)
    : false;
}

/**
 * Does an ARCHIVED agent command name the same built-in adapter the import is
 * destined for? Asked only when the two command strings are not byte-identical
 * (see {@link agentCommandMatchesExpected}), i.e. the adapter's launch spelling
 * drifted between export and import.
 *
 * ⚠️ KEYED ON THE ADAPTER NAME, NEVER ON A LAUNCH PATH (brick 4d0cbdfa). This
 * shipped as three per-name regexes over the npm package specs, and **every
 * command the boxes actually run failed its own classifier**: the deployed
 * adapters are `/opt` forks —
 *
 *     node /opt/pi-acp/dist/index.js
 *     node /opt/codex-acp/dist/index.js
 *     node /opt/claude-agent-acp/dist/index.js
 *
 * — and the codex/claude patterns looked for `@agentclientprotocol/…`, a string
 * those commands do not contain **at all**. So widening a boundary class could
 * never have fixed them; they needed a predicate that asks *which adapter is
 * this*, and lets the answer come from whichever surface carries the name —
 * registry spec, `/opt` fork, or a dev checkout.
 *
 * {@link acpAdapterKind} is that predicate, and is already THE one classifier
 * behind `isClaudeFamilyAgent`, the capability descriptor's
 * `harnessIdForAgentCommand`, and the copy/fork agent-lock. Deriving from it
 * rather than from a fourth private table is the point: a new adapter, or a new
 * spelling of an existing one, is taught to acpx once. The next adapter that
 * moves to `/opt` must not reopen this.
 *
 * ⚠️ A WRONG **YES** IS THE DIRECTION TO FEAR — it accepts an archive from one
 * adapter into another adapter's session. An unrecognised command yields
 * `undefined`, which matches no agent name, so an unknown command is rejected
 * exactly as the old `default:` branch rejected it.
 */
function commandLooksLikeBuiltInAgent(command: string, agentName: string): boolean {
  const kind = acpAdapterKind(command);
  return kind !== undefined && kind === agentName.trim().toLowerCase();
}

async function assertProviderSessionAvailable(record: SessionRecord): Promise<void> {
  if (!namesAgentSession(record.acpSessionId)) {
    return; // UMQ K7: a sleeping record names no provider session, so it cannot collide with one
  }
  // Bodies only: the check needs one field, and it used to hydrate every record in the store.
  const existing = await listSessionRecordBodies(
    (session) => session.acpSessionId === record.acpSessionId,
  );
  if (existing.length === 0) {
    return;
  }
  throw importError(
    "A local session already uses this provider session id; prune or remove the existing record before importing this archive",
    "session-provider-exists",
  );
}

function buildImportedRecord(
  parsed: ParsedExportedSession,
  sourceRecord: SessionRecord,
  options: { newRecordId: string; cwd: string },
): SessionRecord {
  const eventLog = {
    ...defaultSessionEventLog(options.newRecordId),
    max_segment_bytes: sourceRecord.eventLog.max_segment_bytes,
    max_segments: sourceRecord.eventLog.max_segments,
    segment_count: parsed.history.length > 0 ? 1 : sourceRecord.eventLog.segment_count,
  };

  const imported: SessionRecord = {
    ...sourceRecord,
    acpxRecordId: options.newRecordId,
    agentName: sourceRecord.agentName ?? normalizeAgentIdentity(parsed.session.agent_name),
    cwd: options.cwd,
    closed: false,
    closedAt: undefined,
    pid: undefined,
    agentStartedAt: undefined,
    lastAgentExitCode: undefined,
    lastAgentExitSignal: undefined,
    lastAgentExitAt: undefined,
    lastAgentDisconnectReason: undefined,
    lastAgentUnexpectedDuringPrompt: undefined,
    eventLog,
    importedFrom: {
      recordId: parsed.session.record_id,
      cwdOriginal: parsed.session.cwd_original ?? parsed.session.cwd_relative,
      exportedBy: parsed.exported_by,
      exportedAt: parsed.exported_at,
    },
  };
  // A-65: an import is a NEW session. The top-level keys this release does not know belong to the exported
  // session and are not carried into it, as a fork's are not (the sub-HoD's call on the contract's silence).
  delete imported[UNKNOWN_TOP_LEVEL_FIELDS];
  withoutArchivedSeatAndLineage(imported);
  // An import is no fork that still has its first turn before it: the pending compaction stays behind.
  if (imported.acpx?.fork_compaction) {
    const { fork_compaction: _pending, ...acpx } = imported.acpx;
    imported.acpx = acpx;
  }
  return { ...imported, ...freshImportSeat() };
}

/**
 * The record fields an archive must NEVER place: every seat field and every graph edge to another
 * session. The seat fields come from `SEAT_FIELD_PARTITION`, so a newly classified seat field is
 * dropped here with no second list to update.
 *
 * WHY (brick d1d9710c, check c7cba87f): a pod exported its own session, edited the archive's
 * `session.state.seat_id` to a victim's seat with `holder_active: true`, and imported it. The spread
 * above landed the new record IN the victim's seat as its active holder: a seat takeover. An import is
 * a NEW session, so it mints its own seat exactly as a fresh create does (`freshImportSeat`).
 * Test: `test/import-seat-fields.test.ts`.
 */
const ARCHIVE_LINEAGE_FIELDS = [
  "kind",
  "parentSessionId",
  "parentSessionUrl",
  "parentSetAt",
  "spawnedBySessionId",
  "forkedFromSessionId",
  "forkedAtMessageIndex",
  "forkedAtMessageIndexRequested",
  "subagents",
] as const satisfies readonly (keyof SessionRecord)[];

/**
 * Provenance and ownership metadata an archive must NEVER place either. With these, a crafted archive
 * claimed a victim's person as its principal (`principal_*`), or "a person created/started this"
 * (`started_by_*`, `created_by_*`). The importer's principal is recorded instead (`importSession`).
 */
const ARCHIVE_PROVENANCE_METADATA_PREFIXES = ["principal_", "started_by_", "created_by_"] as const;

function withoutArchivedSeatAndLineage(record: SessionRecord): void {
  for (const field of [...Object.keys(SEAT_FIELD_PARTITION), ...ARCHIVE_LINEAGE_FIELDS]) {
    delete record[field as keyof SessionRecord];
  }
  if (record.metadata) {
    record.metadata = Object.fromEntries(
      Object.entries(record.metadata).filter(
        ([key]) => !ARCHIVE_PROVENANCE_METADATA_PREFIXES.some((prefix) => key.startsWith(prefix)),
      ),
    );
  }
}

/** The imported session's principal is the IMPORTER's, as a copy's is its maker's (C8.3). */
function withImporterPrincipal(
  record: SessionRecord,
  importer: PrincipalCreator | undefined,
): void {
  const metadata = withRecordedPrincipal(record.metadata, importer);
  if (metadata !== undefined) {
    record.metadata = metadata;
  }
}

/** A fresh create's seat (`seatFieldsForCreate` with no `--seat`): a new seat, holder 1, active. */
function freshImportSeat(): Pick<SessionRecord, "seatId" | "holderOrdinal" | "holderActive"> {
  return { seatId: randomUUID(), holderOrdinal: 1, holderActive: true };
}

async function restoreImportedMessagesLog(
  sessionsDir: string,
  record: SessionRecord,
  exportedLog: ParsedExportedMessagesLog,
): Promise<void> {
  const bytes = Buffer.byteLength(exportedLog.data);
  if (bytes !== exportedLog.state.bytes) {
    throw importError(
      "Invalid session export archive: messages_log byte count does not match data",
      "invalid-archive",
    );
  }
  if (exportedLog.inline_count > record.messages.length) {
    throw importError(
      "Invalid session export archive: messages_log inline_count exceeds session.state messages",
      "invalid-archive",
    );
  }

  await fs.writeFile(messagesLogPath(sessionsDir, record.acpxRecordId), exportedLog.data, "utf8");
  record.messagesLog = exportedLog.state;
  record.messages =
    exportedLog.inline_count === 0 ? [] : record.messages.slice(-exportedLog.inline_count);
  setLoggedMessageCount(record, 0);
}

export async function importSession(
  archivePath: string,
  options: ImportSessionOptions = {},
): Promise<{ record_id: string; cwd: string }> {
  const parsed = parseArchive(await fs.readFile(archivePath, "utf8"));
  const sourceRecord = parseSessionRecord(parsed.session.state);
  if (!sourceRecord) {
    throw importError(
      "Invalid session export archive: session.state is not a session record",
      "invalid-archive",
    );
  }
  assertExpectedAgentCommand(parsed, sourceRecord, options);

  const sessionsDir = path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });

  // brick 45917618 §5.2 E3: an imported session is a new agent session — it starts at the session
  // root; `importedFrom.cwdOriginal` keeps where it came from.
  const cwd = effectiveCreateCwd(resolveImportedCwd(parsed.session.cwd_relative, options.newCwd));
  const newRecordId = await importRecordId(sessionsDir, options.recordId);
  const newRecord = buildImportedRecord(parsed, sourceRecord, {
    newRecordId,
    cwd,
  });
  withCallerMetadata(newRecord, options.metadata);
  withImporterPrincipal(newRecord, options.principalCreator);

  await assertProviderSessionAvailable(newRecord);
  if (parsed.messages_log) {
    await restoreImportedMessagesLog(sessionsDir, newRecord, parsed.messages_log);
  }
  await writeSessionRecord(newRecord);
  // The new seat's row, as a fresh create mints it: best-effort and loud, never failing the import.
  if (newRecord.seatId !== undefined) {
    const minted = await mintSeatRowBestEffort(sessionBaseDir(), {
      seatId: newRecord.seatId,
      holderId: newRecord.acpxRecordId,
      name: undefined,
      createdAt: new Date().toISOString(),
      brickId: undefined,
    });
    if (!minted.minted) {
      process.stderr.write(`${minted.diagnostic}\n`);
    }
  }

  if (parsed.history.length > 0) {
    const history = parsed.history as AcpJsonRpcMessage[];
    await fs.writeFile(
      sessionEventActivePath(newRecordId),
      `${history.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );
  }

  return { record_id: newRecordId, cwd };
}
