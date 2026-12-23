import { randomUUID } from "node:crypto";
import path from "node:path";
import { AcpClient } from "../../acp/client.js";
import { normalizeOutputError } from "../../acp/error-normalization.js";
import { extractAcpError, isAcpResourceNotFoundError } from "../../acp/error-shapes.js";
import { withTimeout } from "../../async-control.js";
import { effectiveCreateCwd } from "../../config/session-root.js";
import { textPrompt, type PromptInput } from "../../prompt-content.js";
import { persistAndApplyRequestedEffort } from "../../session/config-option-application.js";
import { applyConfigOptionsToRecord } from "../../session/config-options.js";
import {
  cloneSessionAcpxState,
  cloneSessionConversation,
  createSessionConversation,
  recordClientOperation,
  recordPromptSubmission,
  recordSessionUpdate,
  trimConversationForRuntime,
} from "../../session/conversation-model.js";
import {
  codexDefaultSource,
  withAppliedDefault,
  withDefaultModelForNewSession,
} from "../../session/default-model.js";
import { defaultSessionEventLog } from "../../session/event-log.js";
import { LiveSessionCheckpoint } from "../../session/live-checkpoint.js";
import {
  mergeLatestDurableAcpxPreferences,
  setCurrentModelId,
  setDesiredConfigOption,
  setDesiredModeId,
  syncAdvertisedModelState,
} from "../../session/mode-preference.js";
import {
  advertisedAfterModelApply,
  applyRequestedModelIfAdvertised,
  modesAfterModelApply,
} from "../../session/model-application.js";
import {
  stampAppliedOutputStyle,
  withSupportedOutputStyleOnly,
} from "../../session/output-style.js";
import { persistSessionOwnerOptions } from "../../session/owner-options.js";
import type { ClientOperation, SessionRecord, SessionResumePolicy } from "../../types.js";
import type {
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeOptions,
  AcpRuntimePromptMode,
  AcpRuntimeSessionModels,
  AcpRuntimeStatus,
  AcpRuntimeTurnAttachment,
  AcpRuntimeTurn,
  AcpRuntimeTurnResult,
} from "../public/contract.js";
import { AcpRuntimeError } from "../public/errors.js";
import { parsePromptEventLine } from "../public/events.js";
import { withConnectedSession } from "./connected-session.js";
import {
  applyConversation,
  applyLifecycleSnapshotToRecord,
  reconcileAgentSessionId,
} from "./lifecycle.js";
import { runPromptTurn } from "./prompt-turn.js";
import { connectAndLoadSession, type ConnectAndLoadSessionResult } from "./reconnect.js";
import { shouldReuseExistingRecord } from "./reuse-policy.js";
import { persistSessionOptions, type SessionAgentOptions } from "./session-options.js";

export type AcpRuntimeManagerDeps = {
  clientFactory?: (options: ConstructorParameters<typeof AcpClient>[0]) => AcpClient;
};

type ActiveSessionController = {
  hasActivePrompt: () => boolean;
  requestCancelActivePrompt: () => Promise<boolean>;
  setSessionMode: (modeId: string) => Promise<void>;
  setSessionModel: (modelId: string) => Promise<void>;
  setSessionConfigOption: (
    configId: string,
    value: string,
  ) => ReturnType<AcpClient["setSessionConfigOption"]>;
  setResolvedSessionConfigOption: (
    configId: string,
    value: string,
  ) => Promise<{
    configId: string;
    response: Awaited<ReturnType<AcpClient["setSessionConfigOption"]>>;
  }>;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class AsyncEventQueue {
  private readonly items: AcpRuntimeEvent[] = [];
  private readonly waits: Deferred<AcpRuntimeEvent | null>[] = [];
  private closed = false;

  push(item: AcpRuntimeEvent): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waits.shift();
    if (waiter) {
      waiter.resolve(item);
      return;
    }
    this.items.push(item);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.waits.splice(0)) {
      waiter.resolve(null);
    }
  }

  clear(): void {
    this.items.length = 0;
  }

  async next(): Promise<AcpRuntimeEvent | null> {
    if (this.items.length > 0) {
      return this.items.shift() ?? null;
    }
    if (this.closed) {
      return null;
    }
    const waiter = createDeferred<AcpRuntimeEvent | null>();
    this.waits.push(waiter);
    return await waiter.promise;
  }

  async *iterate(): AsyncIterable<AcpRuntimeEvent> {
    while (true) {
      const next = await this.next();
      if (!next) {
        return;
      }
      yield next;
    }
  }
}

function isoNow(): string {
  return new Date().toISOString();
}

function isUnsupportedSessionCloseError(error: unknown): boolean {
  const acp = extractAcpError(error);
  if (!acp) {
    return false;
  }
  if (acp.code === -32601 || acp.code === -32602) {
    return true;
  }
  if (acp.code !== -32603 || !acp.data || typeof acp.data !== "object") {
    return false;
  }
  const details = (acp.data as { details?: unknown }).details;
  return typeof details === "string" && details.toLowerCase().includes("invalid params");
}

function toPromptInput(
  text: string,
  attachments?: AcpRuntimeTurnAttachment[],
): PromptInput | string {
  if (!attachments || attachments.length === 0) {
    return text;
  }
  const blocks: PromptInput = [];
  if (text) {
    blocks.push({ type: "text", text });
  }
  for (const attachment of attachments) {
    if (attachment.mediaType.startsWith("image/")) {
      blocks.push({
        type: "image",
        mimeType: attachment.mediaType,
        data: attachment.data,
      });
      continue;
    }
    if (attachment.mediaType.startsWith("audio/")) {
      blocks.push({
        type: "audio",
        mimeType: attachment.mediaType,
        data: attachment.data,
      });
      continue;
    }
    throw new AcpRuntimeError(
      "ACP_TURN_FAILED",
      `Unsupported ACP runtime attachment media type: ${attachment.mediaType}`,
    );
  }
  return blocks.length > 0 ? blocks : textPrompt(text);
}

function createInitialRecord(params: {
  recordId: string;
  sessionId: string;
  agentCommand: string;
  cwd: string;
  agentSessionId?: string;
}): SessionRecord {
  const now = isoNow();
  return {
    schema: "acpx.session.v1",
    acpxRecordId: params.recordId,
    acpSessionId: params.sessionId,
    agentSessionId: params.agentSessionId,
    agentCommand: params.agentCommand,
    cwd: params.cwd,
    createdAt: now,
    lastUsedAt: now,
    lastSeq: 0,
    eventLog: defaultSessionEventLog(params.recordId),
    closed: false,
    closedAt: undefined,
    ...createSessionConversation(now),
    acpx: {},
  };
}

function createRecordId(sessionKey: string, mode: "persistent" | "oneshot"): string {
  if (mode === "persistent") {
    return sessionKey;
  }
  return `${sessionKey}:oneshot:${randomUUID()}`;
}

function resumePolicyForSessionMode(mode: "persistent" | "oneshot"): SessionResumePolicy {
  return mode === "persistent" ? "same-session-only" : "allow-new";
}

// The durable session_options fields carryForwardPinnedFloor seeds from a prior
// record when the fresh-create spawn flags omit them (brick://07dd62c9 §8).
type PersistedSessionOptions = NonNullable<NonNullable<SessionRecord["acpx"]>["session_options"]>;
type SeedableSessionOptionField =
  | "auto_failover"
  | "floor_hard"
  | "auto_subscription"
  | "fable_degrade_ok"
  | "model"
  | "effort"
  // brick://874fee67: output_style is a durable per-session pin — same seeding
  // rule as model/effort (seed only when the spawn flag omits it AND the record
  // carries no pin of its own).
  | "output_style";

// Which durable fields the incoming spawn options DON'T carry (so a prior value
// must be seeded). model/effort are seeded ONLY when the record has no pin of its
// own — the live-applied model/effort already wrote session_options when a flag
// carried them; policy flags (auto_failover/floor_hard) are absent from the
// live-apply path, so they seed whenever the spawn flag omits them.
function pinnedFloorFieldsToSeed(
  record: SessionRecord,
  opts: SessionAgentOptions | undefined,
): SeedableSessionOptionField[] {
  return [...policyFieldsToSeed(opts), ...pinFieldsToSeed(record, opts)];
}

function policyFieldsToSeed(opts: SessionAgentOptions | undefined): SeedableSessionOptionField[] {
  const provided = opts ?? {};
  const fields: SeedableSessionOptionField[] = [];
  if (provided.autoFailover === undefined) {
    fields.push("auto_failover");
  }
  if (provided.floorHard === undefined) {
    fields.push("floor_hard");
  }
  if (provided.autoSubscription === undefined) {
    fields.push("auto_subscription");
  }
  if (provided.fableDegradeOk === undefined) {
    fields.push("fable_degrade_ok");
  }
  return fields;
}

function pinFieldsToSeed(
  record: SessionRecord,
  opts: SessionAgentOptions | undefined,
): SeedableSessionOptionField[] {
  const stored = record.acpx?.session_options ?? {};
  const provided = opts ?? {};
  // Each row pairs the persisted key with the spawn-option that would supersede
  // it. Table-driven so adding a pin is one row rather than another branch — and
  // so the "seed only when BOTH are absent" rule is stated once instead of
  // re-typed per field, where one copy could drift.
  const pins = [
    ["model", provided.model, stored.model],
    ["effort", provided.reasoningEffort, stored.effort],
    // brick://874fee67
    ["output_style", provided.outputStyle, stored.output_style],
  ] as const satisfies ReadonlyArray<readonly [SeedableSessionOptionField, unknown, unknown]>;
  return pins.flatMap(([field, fromFlag, fromRecord]) =>
    fromFlag === undefined && fromRecord === undefined ? [field] : [],
  );
}

// Copy one durable field from the prior options onto the carried options. Returns
// true when a value was actually seeded (empty string / undefined are skipped).
function seedSessionOptionField(
  target: PersistedSessionOptions,
  prior: PersistedSessionOptions,
  field: SeedableSessionOptionField,
): boolean {
  const value = prior[field];
  if (value === undefined || value === "") {
    return false;
  }
  // `field` is a known key; the value's runtime type matches the target slot. The
  // heterogeneous field union defeats a direct typed assignment, so index via an
  // unknown-valued view (not `any`).
  (target as Record<string, unknown>)[field] = value;
  return true;
}

// brick://874fee67 — record what this query was BUILT with, unconditionally and
// after success, exactly as the CLI create path does. Without it a
// manager-created session that HAS a style leaves `applied` absent, which
// normalizes to "default", which makes outputStyleChangePending true — a
// spurious owner recycle on the session's very first turn.
//
// The value is already strip-filtered at its declaration, so an agent that does
// not advertise the option stamps the default rather than a style it will never
// honour (F3).
function stampCreatedRuntimeOutputStyle(
  record: SessionRecord,
  effectiveSessionOptions: SessionAgentOptions | undefined,
): void {
  stampAppliedOutputStyle(record, effectiveSessionOptions?.outputStyle);
}

function legacyTerminalEventFromTurnResult(result: AcpRuntimeTurnResult): AcpRuntimeEvent {
  if (result.status === "failed") {
    return {
      type: "error",
      message: result.error.message,
      ...(result.error.code ? { code: result.error.code } : {}),
      ...(result.error.detailCode ? { detailCode: result.error.detailCode } : {}),
      ...(result.error.retryable === undefined ? {} : { retryable: result.error.retryable }),
    };
  }
  return {
    type: "done",
    ...(result.stopReason ? { stopReason: result.stopReason } : {}),
  };
}

function statusSummary(record: SessionRecord): string {
  const parts = [
    `session=${record.acpxRecordId}`,
    `backendSessionId=${record.acpSessionId}`,
    record.agentSessionId ? `agentSessionId=${record.agentSessionId}` : null,
    record.pid != null ? `pid=${record.pid}` : null,
    record.closed ? "closed" : "open",
  ].filter(Boolean);
  return parts.join(" ");
}

function buildModelsField(record: SessionRecord): { models?: AcpRuntimeSessionModels } {
  const available = record.acpx?.available_models;
  const currentModelId = record.acpx?.current_model_id;
  if (!available || available.length === 0) {
    return currentModelId === undefined
      ? {}
      : { models: { currentModelId, availableModelIds: [] } };
  }
  return {
    models: {
      ...(currentModelId !== undefined ? { currentModelId } : {}),
      availableModelIds: [...available],
    },
  };
}

function advertisedConfigOptionIds(record: SessionRecord): Set<string> | undefined {
  const configOptions = record.acpx?.config_options;
  if (!configOptions) {
    return undefined;
  }

  return new Set(
    configOptions
      .map((option) => option.id)
      .filter((id): id is string => typeof id === "string" && id.trim().length > 0),
  );
}

function resolveSupportedConfigOptionId(record: SessionRecord, configId: string): string {
  const advertisedIds = advertisedConfigOptionIds(record);
  if (!advertisedIds) {
    return configId;
  }

  if (advertisedIds.has(configId)) {
    return configId;
  }

  if (configId === "thinking" && advertisedIds.has("effort")) {
    return "effort";
  }

  const supported = [...advertisedIds].toSorted();
  const supportedText = supported.length > 0 ? supported.join(", ") : "none";
  throw new AcpRuntimeError(
    "ACP_BACKEND_UNSUPPORTED_CONTROL",
    `ACP session ${record.acpxRecordId} does not advertise config option '${configId}'. Supported config options: ${supportedText}.`,
  );
}

type CreatedRuntimeSession = {
  sessionId: string;
  agentSessionId: string | undefined;
  sessionResult:
    | Awaited<ReturnType<AcpClient["createSession"]>>
    | Awaited<ReturnType<AcpClient["loadSession"]>>;
  created: boolean;
};

type RuntimeTurnTaskState = {
  pendingCancel: boolean;
  turnActive: boolean;
  activeController: ActiveSessionController | null;
};

type RuntimeTurnTask = {
  input: {
    handle: AcpRuntimeHandle;
    text: string;
    attachments?: AcpRuntimeTurnAttachment[];
    mode: AcpRuntimePromptMode;
    sessionMode: "persistent" | "oneshot";
    requestId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  };
  promptInput: PromptInput | string;
  queue: AsyncEventQueue;
  sessionReady: Deferred<void>;
  state: RuntimeTurnTaskState;
  settleResult: (next: AcpRuntimeTurnResult) => void;
  abortHandler: () => void;
};

type RunningRuntimeTurn = {
  record: SessionRecord;
  conversation: ReturnType<typeof cloneSessionConversation>;
  acpxState: ReturnType<typeof cloneSessionAcpxState>;
  liveCheckpoint: LiveSessionCheckpoint;
  client: AcpClient;
  pendingClient: AcpClient | undefined;
  promptMessageId: string | undefined;
  activeSessionId: string;
};

async function createOrLoadRuntimeSession(
  client: AcpClient,
  resumeSessionId: string | undefined,
  cwd: string,
): Promise<CreatedRuntimeSession> {
  if (resumeSessionId) {
    if (client.supportsResumeSession()) {
      const resumed = await client.resumeSession(resumeSessionId, cwd);
      return {
        sessionId: resumeSessionId,
        agentSessionId: resumed.agentSessionId,
        sessionResult: resumed,
        created: false,
      };
    }
    if (!client.supportsLoadSession()) {
      throw new Error(
        `Agent does not support session/resume or session/load; cannot resume session ${resumeSessionId}`,
      );
    }
    const loaded = await client.loadSession(resumeSessionId, cwd);
    return {
      sessionId: resumeSessionId,
      agentSessionId: loaded.agentSessionId,
      sessionResult: loaded,
      created: false,
    };
  }

  const created = await client.createSession(cwd);
  return {
    sessionId: created.sessionId,
    agentSessionId: created.agentSessionId,
    sessionResult: created,
    created: true,
  };
}

// brick 45917618 §5.2 E4: a FRESH session starts at the session root; a resume/load keeps the cwd
// it was given (the agent's own transcript is keyed by it).
function ensureSessionCwd(
  input: { cwd?: string; resumeSessionId?: string },
  defaultCwd: string,
): string {
  const requestedCwd = path.resolve(input.cwd?.trim() || defaultCwd);
  return input.resumeSessionId ? requestedCwd : effectiveCreateCwd(requestedCwd);
}

function sessionOptionsForCreatedRuntimeSession(
  agentCommand: string,
  sessionOptions: SessionAgentOptions | undefined,
  session: CreatedRuntimeSession,
): SessionAgentOptions | undefined {
  if (!session.created) {
    return sessionOptions;
  }
  return withDefaultModelForNewSession(agentCommand, sessionOptions);
}

export class AcpRuntimeManager {
  private readonly activeControllers = new Map<string, ActiveSessionController>();
  private readonly pendingPersistentClients = new Map<string, AcpClient>();
  private readonly closingActiveRecords = new Set<string>();

  constructor(
    private readonly options: AcpRuntimeOptions,
    private readonly deps: AcpRuntimeManagerDeps = {},
  ) {}

  private createClient(options: ConstructorParameters<typeof AcpClient>[0]): AcpClient {
    return this.deps.clientFactory?.(options) ?? new AcpClient(options);
  }

  private async readPendingPersistentClient(
    record: SessionRecord,
    options: { consume: boolean },
  ): Promise<AcpClient | undefined> {
    const pendingClient = this.pendingPersistentClients.get(record.acpxRecordId);
    if (!pendingClient) {
      return undefined;
    }
    if (!pendingClient.hasReusableSession(record.acpSessionId)) {
      this.pendingPersistentClients.delete(record.acpxRecordId);
      await pendingClient.close().catch(() => {});
      return undefined;
    }
    if (options.consume) {
      this.pendingPersistentClients.delete(record.acpxRecordId);
    }
    return pendingClient;
  }

  private async closePendingPersistentClient(recordId: string): Promise<void> {
    const pendingClient = this.pendingPersistentClients.get(recordId);
    if (!pendingClient) {
      return;
    }
    this.pendingPersistentClients.delete(recordId);
    await pendingClient.close().catch(() => {});
  }

  private async refreshClosedState(record: SessionRecord): Promise<boolean> {
    if (!this.closingActiveRecords.has(record.acpxRecordId)) {
      return record.closed === true;
    }
    const latest = await this.options.sessionStore.load(record.acpxRecordId).catch(() => undefined);
    record.closed = true;
    record.closedAt = latest?.closedAt ?? record.closedAt ?? isoNow();
    if (latest?.acpx) {
      record.acpx = {
        ...record.acpx,
        ...latest.acpx,
      };
    }
    return true;
  }

  private async retainPersistentClientAfterTurn(input: {
    record: SessionRecord;
    client: AcpClient;
  }): Promise<boolean> {
    const { record, client } = input;
    const isPersistentRecord = !record.acpxRecordId.includes(":oneshot:");
    if (!isPersistentRecord || record.closed || !client.hasReusableSession(record.acpSessionId)) {
      return false;
    }
    const previousClient = this.pendingPersistentClients.get(record.acpxRecordId);
    this.pendingPersistentClients.set(record.acpxRecordId, client);
    if (previousClient && previousClient !== client) {
      await previousClient.close().catch(() => {});
    }
    return true;
  }

  private async withRuntimeControlSession<T>(
    record: SessionRecord,
    sessionMode: "persistent" | "oneshot",
    run: (context: { client: AcpClient; sessionId: string; record: SessionRecord }) => Promise<T>,
  ): Promise<{ value: T; record: SessionRecord }> {
    const pendingClient = await this.readPendingPersistentClient(record, { consume: false });
    if (pendingClient) {
      const value = await run({
        client: pendingClient,
        sessionId: record.acpSessionId,
        record,
      });
      record.lastUsedAt = isoNow();
      record.closed = false;
      record.closedAt = undefined;
      record.protocolVersion = pendingClient.initializeResult?.protocolVersion;
      record.agentCapabilities = pendingClient.initializeResult?.agentCapabilities;
      applyLifecycleSnapshotToRecord(record, pendingClient.getAgentLifecycleSnapshot());
      return { value, record };
    }

    const result = await withConnectedSession({
      sessionRecordId: record.acpxRecordId,
      loadRecord: async (sessionRecordId) => await this.requireRecord(sessionRecordId),
      saveRecord: async (connectedRecord) => await this.options.sessionStore.save(connectedRecord),
      createClient: (options) => this.createClient(options),
      mcpServers: [...(this.options.mcpServers ?? [])],
      permissionMode: this.options.permissionMode,
      nonInteractivePermissions: this.options.nonInteractivePermissions,
      onPermissionRequest: this.options.onPermissionRequest,
      verbose: this.options.verbose,
      timeoutMs: this.options.timeoutMs,
      resumePolicy: resumePolicyForSessionMode(sessionMode),
      run,
    });
    return {
      value: result.value,
      record: result.record,
    };
  }
  async ensureSession(input: {
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
    sessionOptions?: SessionAgentOptions;
  }): Promise<SessionRecord> {
    const cwd = ensureSessionCwd(input, this.options.cwd);
    const agentCommand = this.options.agentRegistry.resolve(input.agent);
    const existing = await this.options.sessionStore.load(input.sessionKey);
    if (
      input.mode === "persistent" &&
      existing &&
      shouldReuseExistingRecord(existing, {
        cwd,
        agentCommand,
        resumeSessionId: input.resumeSessionId,
      })
    ) {
      // sessionOptions on a reused record are intentionally ignored: system
      // prompts are fixed at newSession time; callers who need a different
      // prompt must use a distinct sessionKey or close the prior record.
      existing.closed = false;
      existing.closedAt = undefined;
      this.closingActiveRecords.delete(existing.acpxRecordId);
      await this.options.sessionStore.save(existing);
      return existing;
    }

    const client = this.createClient({
      agentCommand,
      cwd,
      mcpServers: [...(this.options.mcpServers ?? [])],
      permissionMode: this.options.permissionMode,
      nonInteractivePermissions: this.options.nonInteractivePermissions,
      onPermissionRequest: this.options.onPermissionRequest,
      verbose: this.options.verbose,
      sessionOptions: input.sessionOptions,
    });
    let keepClientOpen = false;

    try {
      await client.start();
      const session = await createOrLoadRuntimeSession(client, input.resumeSessionId, cwd);
      const record = await this.createAndSaveRuntimeRecord({
        input,
        client,
        agentCommand,
        cwd,
        session,
      });
      keepClientOpen = await this.keepPersistentClient(input.mode, record.acpxRecordId, client);
      return record;
    } finally {
      if (!keepClientOpen) {
        await client.close();
      }
    }
  }

  private async createAndSaveRuntimeRecord(params: {
    input: {
      sessionKey: string;
      mode: "persistent" | "oneshot";
      sessionOptions?: SessionAgentOptions;
    };
    client: AcpClient;
    agentCommand: string;
    cwd: string;
    session: CreatedRuntimeSession;
  }): Promise<SessionRecord> {
    const { input, client, agentCommand, cwd, session } = params;
    const record = createInitialRecord({
      recordId: createRecordId(input.sessionKey, input.mode),
      sessionId: session.sessionId,
      agentCommand,
      cwd,
      agentSessionId: session.agentSessionId,
    });
    this.closingActiveRecords.delete(record.acpxRecordId);
    record.protocolVersion = client.initializeResult?.protocolVersion;
    record.agentCapabilities = client.initializeResult?.agentCapabilities;
    applyConfigOptionsToRecord(record, session.sessionResult);
    // brick://874fee67 F3 — strip a style this agent does not advertise at the
    // DECLARATION, so every read below is already filtered rather than only the
    // ones that happen to sit after a strip. A style the agent cannot honour
    // must not reach the record from ANY entry point.
    const requestedSessionOptions = withSupportedOutputStyleOnly(
      sessionOptionsForCreatedRuntimeSession(agentCommand, input.sessionOptions, session),
      session.sessionResult.configOptions,
    );
    const modelApply = await applyRequestedModelIfAdvertised({
      client,
      sessionId: session.sessionId,
      requestedModel: requestedSessionOptions?.model,
      modelSource: codexDefaultSource(agentCommand, requestedSessionOptions?.modelSource),
      models: session.sessionResult.models,
      advertisedConfigOptions: session.sessionResult.configOptions,
      agentCommand,
      timeoutMs: this.options.timeoutMs,
    });
    const effectiveSessionOptions = withAppliedDefault(
      agentCommand,
      requestedSessionOptions,
      modelApply.effectiveModelId,
    );
    // The post-model re-read, same rule as the CLI creation path
    // (src/cli/session/session-management.ts): a config-option harness answers
    // `session/set_config_option` with a REFRESHED advertisement, and a
    // per-model ladder advertises `effort` only once the selected model reasons.
    // `undefined` means "this mechanism had nothing to re-read" — keep the
    // session/new snapshot, never treat it as an empty advertisement.
    const advertisedAfterModel = advertisedAfterModelApply(
      modelApply,
      session.sessionResult.configOptions,
    );
    applyConfigOptionsToRecord(record, { configOptions: advertisedAfterModel });
    await persistAndApplyRequestedEffort({
      client,
      sessionId: session.sessionId,
      record,
      reasoningEffort: effectiveSessionOptions?.reasoningEffort,
      advertised: advertisedAfterModel,
      // POST-model, same rule and same reason as the advertisement above: for a
      // `mode`-mechanism harness the mode advertisement IS the per-model depth
      // ladder. See `modesAfterModelApply`.
      modes: modesAfterModelApply(session.sessionResult.modes, advertisedAfterModel),
      agentCommand,
      modelId: effectiveSessionOptions?.model,
      timeoutMs: this.options.timeoutMs,
      verbose: this.options.verbose,
    });
    syncAdvertisedModelState(record, session.sessionResult.models);
    // ⚠️ `.applied`, NOT the outcome object. `applyRequestedModelIfAdvertised`
    // returned a bare boolean before B3; a bare `if (modelApply)` on the widened
    // return is ALWAYS TRUE and would stamp `current_model_id` on every session
    // whose model was never applied — on claude and codex too. The compiler
    // cannot catch it (an inferred `const` in a truthiness test is legal), so it
    // is called out here rather than left to a reader.
    if (modelApply.applied) {
      setCurrentModelId(record, effectiveSessionOptions?.model);
    }
    applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
    await this.carryForwardPinnedFloor(record, effectiveSessionOptions);
    stampCreatedRuntimeOutputStyle(record, effectiveSessionOptions);
    persistSessionOptions(record, effectiveSessionOptions);
    persistSessionOwnerOptions(record, this.options);
    await this.options.sessionStore.save(record);
    return record;
  }

  // A persistent session that is re-created here (reset_on_next_ensure, recover,
  // or a resume-id/cwd/agent mismatch) is rebuilt from a FRESH record, so the
  // persistSessionOptions breadcrumb carry-forward has no prior session_options
  // to read — an explicit `auto-failover off` (or `--floor-hard`, or the pinned
  // model/effort) would silently revert across the respawn (brick://71af1351 for
  // auto_failover; generalized here for the pinned FLOOR — brick://07dd62c9, and
  // the model/effort record-loss gap brick://dda08023's fresh-create attribution
  // trace flags). These are durable per-session POLICY/PIN fields, not
  // conversation state, so seed each from the prior on-disk record when the
  // incoming spawn options omit it (an explicit option still wins). This is the
  // SINGLE shared fresh-create carry-forward write-site — the breadcrumb layer of
  // persistSessionOptions then preserves the seeded values on persist.
  private async carryForwardPinnedFloor(
    record: SessionRecord,
    effectiveSessionOptions: SessionAgentOptions | undefined,
  ): Promise<void> {
    const fields = pinnedFloorFieldsToSeed(record, effectiveSessionOptions);
    if (fields.length === 0) {
      return;
    }
    const priorOptions = await this.loadPriorSessionOptions(record.acpxRecordId);
    if (!priorOptions) {
      return;
    }
    const carried: PersistedSessionOptions = { ...record.acpx?.session_options };
    let changed = false;
    for (const field of fields) {
      if (seedSessionOptionField(carried, priorOptions, field)) {
        changed = true;
      }
    }
    if (changed) {
      record.acpx = { ...record.acpx, session_options: carried };
    }
  }

  private async loadPriorSessionOptions(
    recordId: string,
  ): Promise<PersistedSessionOptions | undefined> {
    const prior = await this.options.sessionStore.load(recordId).catch(() => undefined);
    return prior?.acpx?.session_options;
  }

  private async keepPersistentClient(
    mode: "persistent" | "oneshot",
    recordId: string,
    client: AcpClient,
  ): Promise<boolean> {
    if (mode !== "persistent") {
      return false;
    }
    const previousClient = this.pendingPersistentClients.get(recordId);
    this.pendingPersistentClients.set(recordId, client);
    await previousClient?.close().catch(() => {});
    return true;
  }

  startTurn(input: {
    handle: AcpRuntimeHandle;
    text: string;
    attachments?: AcpRuntimeTurnAttachment[];
    mode: AcpRuntimePromptMode;
    sessionMode: "persistent" | "oneshot";
    requestId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): AcpRuntimeTurn {
    const promptInput = toPromptInput(input.text, input.attachments);
    const queue = new AsyncEventQueue();
    const result = createDeferred<AcpRuntimeTurnResult>();
    const sessionReady = createDeferred<void>();
    void sessionReady.promise.catch(() => {});
    let resultSettled = false;
    const state: RuntimeTurnTaskState = {
      pendingCancel: false,
      turnActive: true,
      activeController: null,
    };
    let streamClosed = false;

    const settleResult = (next: AcpRuntimeTurnResult): void => {
      if (resultSettled) {
        return;
      }
      resultSettled = true;
      result.resolve(next);
    };

    const closeStream = (): void => {
      if (streamClosed) {
        return;
      }
      streamClosed = true;
      queue.clear();
      queue.close();
    };

    const requestCancel = async (): Promise<boolean> => {
      if (state.activeController) {
        return await state.activeController.requestCancelActivePrompt();
      }
      if (!state.turnActive) {
        return false;
      }
      state.pendingCancel = true;
      return true;
    };

    const abortHandler = () => {
      void requestCancel();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        closeStream();
        settleResult({
          status: "cancelled",
          stopReason: "cancelled",
        });
        return {
          requestId: input.requestId,
          events: queue.iterate(),
          result: result.promise,
          cancel: async () => {},
          closeStream: async () => {},
        };
      }
      input.signal.addEventListener("abort", abortHandler, { once: true });
    }

    void this.runRuntimeTurnTask({
      input,
      promptInput,
      queue,
      sessionReady,
      state,
      settleResult,
      abortHandler,
    });

    return {
      requestId: input.requestId,
      events: queue.iterate(),
      result: result.promise,
      cancel: async () => {
        await requestCancel();
      },
      closeStream: async () => {
        closeStream();
      },
    };
  }

  private async runRuntimeTurnTask(task: RuntimeTurnTask): Promise<void> {
    let turn: RunningRuntimeTurn | undefined;
    try {
      turn = await this.prepareRuntimeTurn(task);
      const { sessionId, resumed, loadError } = await this.connectRuntimeTurn(task, turn);
      await this.resolveRuntimeTurnReady(task, turn, resumed, loadError);
      if (this.cancelRuntimeTurnBeforePrompt(task)) {
        return;
      }
      await this.applyPendingRuntimeTurnCancel(task, turn);
      const response = await runPromptTurn({
        client: turn.client,
        sessionId,
        prompt: task.promptInput,
        timeoutMs: task.input.timeoutMs ?? this.options.timeoutMs,
        conversation: turn.conversation,
        promptMessageId: turn.promptMessageId,
      });
      await this.saveCompletedRuntimeTurn(turn, response.stopReason);
      task.settleResult({
        status: response.stopReason === "cancelled" ? "cancelled" : "completed",
        ...(response.stopReason ? { stopReason: response.stopReason } : {}),
      });
    } catch (error) {
      this.failRuntimeTurn(task, error);
    } finally {
      await this.finalizeRuntimeTurn(task, turn);
    }
  }

  private async prepareRuntimeTurn(task: RuntimeTurnTask): Promise<RunningRuntimeTurn> {
    const record = await this.requireRecord(
      task.input.handle.acpxRecordId ?? task.input.handle.sessionKey,
    );
    const conversation = cloneSessionConversation(record);
    let acpxState = cloneSessionAcpxState(record.acpx);
    const promptStartedAt = isoNow();
    const promptMessageId = recordPromptSubmission(conversation, task.promptInput, promptStartedAt);
    trimConversationForRuntime(conversation);
    record.lastPromptAt = promptStartedAt;
    record.lastUsedAt = promptStartedAt;
    record.acpx = acpxState;
    applyConversation(record, conversation);
    await this.options.sessionStore.save(record);

    const pendingClient = await this.readPendingPersistentClient(record, { consume: true });
    const client = pendingClient ?? this.createTurnClient(record);
    const turn: RunningRuntimeTurn = {
      record,
      conversation,
      acpxState,
      liveCheckpoint: this.createRuntimeTurnCheckpoint(record, conversation, () => turn.acpxState),
      client,
      pendingClient,
      promptMessageId,
      activeSessionId: record.acpSessionId,
    };
    task.state.activeController = this.buildRuntimeTurnController(task, turn);
    this.activeControllers.set(record.acpxRecordId, task.state.activeController);
    this.installRuntimeTurnEventHandlers(task, turn);
    return turn;
  }

  private createTurnClient(record: SessionRecord): AcpClient {
    return this.createClient({
      agentCommand: record.agentCommand,
      cwd: record.cwd,
      mcpServers: [...(this.options.mcpServers ?? [])],
      permissionMode: this.options.permissionMode,
      nonInteractivePermissions: this.options.nonInteractivePermissions,
      onPermissionRequest: this.options.onPermissionRequest,
      verbose: this.options.verbose,
    });
  }

  private createRuntimeTurnCheckpoint(
    record: SessionRecord,
    conversation: ReturnType<typeof cloneSessionConversation>,
    readAcpxState: () => ReturnType<typeof cloneSessionAcpxState>,
  ): LiveSessionCheckpoint {
    return new LiveSessionCheckpoint({
      save: async () => {
        record.lastUsedAt = isoNow();
        const latest = await this.options.sessionStore.load(record.acpxRecordId).catch(() => {
          return undefined;
        });
        record.acpx = mergeLatestDurableAcpxPreferences(readAcpxState(), latest?.acpx);
        applyConversation(record, conversation);
        await this.refreshClosedState(record);
        await this.options.sessionStore.save(record);
      },
    });
  }

  private buildRuntimeTurnController(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): ActiveSessionController {
    return {
      hasActivePrompt: () => turn.client.hasActivePrompt(),
      requestCancelActivePrompt: async () => await this.requestRuntimeTurnCancel(task, turn),
      setSessionMode: async (modeId: string) => {
        await this.waitForRuntimeControlSession(task, turn);
        await turn.client.setSessionMode(turn.activeSessionId, modeId);
        const nextState = cloneSessionAcpxState(turn.acpxState) ?? {};
        nextState.desired_mode_id = modeId;
        turn.acpxState = nextState;
      },
      setSessionModel: async (modelId: string) => {
        await this.waitForRuntimeControlSession(task, turn);
        await turn.client.setSessionModel(turn.activeSessionId, modelId);
      },
      setSessionConfigOption: async (configId: string, value: string) => {
        const result = await task.state.activeController!.setResolvedSessionConfigOption(
          configId,
          value,
        );
        return result.response;
      },
      setResolvedSessionConfigOption: async (configId: string, value: string) =>
        await this.setRuntimeResolvedSessionConfigOption(task, turn, configId, value),
    };
  }

  private async waitForRuntimeControlSession(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): Promise<void> {
    if (turn.client.hasActivePrompt()) {
      return;
    }
    await task.sessionReady.promise;
  }

  private async requestRuntimeTurnCancel(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): Promise<boolean> {
    if (turn.client.hasActivePrompt()) {
      return await turn.client.requestCancelActivePrompt();
    }
    if (!task.state.turnActive) {
      return false;
    }
    task.state.pendingCancel = true;
    return true;
  }

  private async setRuntimeResolvedSessionConfigOption(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
    configId: string,
    value: string,
  ): Promise<{
    configId: string;
    response: Awaited<ReturnType<AcpClient["setSessionConfigOption"]>>;
  }> {
    await this.waitForRuntimeControlSession(task, turn);
    const resolvedConfigId = resolveSupportedConfigOptionId(
      {
        ...turn.record,
        acpx: turn.acpxState ?? undefined,
      },
      configId,
    );
    const response = await turn.client.setSessionConfigOption(
      turn.activeSessionId,
      resolvedConfigId,
      value,
    );
    this.applyRuntimeConfigOptionState(turn, resolvedConfigId, value, response);
    return { configId: resolvedConfigId, response };
  }

  private applyRuntimeConfigOptionState(
    turn: RunningRuntimeTurn,
    configId: string,
    value: string,
    response: Awaited<ReturnType<AcpClient["setSessionConfigOption"]>>,
  ): void {
    if (response?.configOptions) {
      const nextState = cloneSessionAcpxState(turn.acpxState) ?? {};
      nextState.config_options = structuredClone(response.configOptions);
      turn.acpxState = nextState;
    }
    if (configId === "mode") {
      const nextState = cloneSessionAcpxState(turn.acpxState) ?? {};
      nextState.desired_mode_id = value;
      turn.acpxState = nextState;
      return;
    }
    if (configId !== "model") {
      const nextRecord: SessionRecord = {
        ...turn.record,
        acpx: cloneSessionAcpxState(turn.acpxState),
      };
      setDesiredConfigOption(nextRecord, configId, value);
      turn.acpxState = cloneSessionAcpxState(nextRecord.acpx);
    }
  }

  private installRuntimeTurnEventHandlers(task: RuntimeTurnTask, turn: RunningRuntimeTurn): void {
    turn.client.setEventHandlers({
      onSessionUpdate: (notification) => {
        turn.acpxState = recordSessionUpdate(turn.conversation, turn.acpxState, notification);
        trimConversationForRuntime(turn.conversation);
        turn.liveCheckpoint.request();
        this.emitRuntimeTurnEvent(task, {
          jsonrpc: "2.0",
          method: "session/update",
          params: notification,
        });
      },
      onClientOperation: (operation: ClientOperation) => {
        turn.acpxState = recordClientOperation(turn.conversation, turn.acpxState, operation);
        trimConversationForRuntime(turn.conversation);
        turn.liveCheckpoint.request();
        this.emitRuntimeTurnEvent(task, {
          type: "client_operation",
          ...operation,
        });
      },
    });
  }

  private emitRuntimeTurnEvent(task: RuntimeTurnTask, payload: Record<string, unknown>): void {
    const parsed = parsePromptEventLine(JSON.stringify(payload));
    if (!parsed) {
      return;
    }
    task.queue.push(parsed);
  }

  private async connectRuntimeTurn(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): Promise<ConnectAndLoadSessionResult> {
    const loaded = turn.pendingClient
      ? { sessionId: turn.record.acpSessionId, resumed: false, loadError: undefined }
      : await this.connectRuntimeTurnClient(task, turn);
    turn.acpxState = cloneSessionAcpxState(turn.record.acpx);
    return loaded;
  }

  private async connectRuntimeTurnClient(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): Promise<ConnectAndLoadSessionResult> {
    return await connectAndLoadSession({
      client: turn.client,
      record: turn.record,
      resumePolicy: resumePolicyForSessionMode(task.input.sessionMode),
      timeoutMs: this.options.timeoutMs,
      activeController: task.state.activeController!,
      onClientAvailable: () => this.publishRuntimeTurnController(task, turn),
      onConnectedRecord: (connectedRecord) => {
        connectedRecord.lastPromptAt = isoNow();
      },
      onSessionIdResolved: (sessionIdValue) => {
        turn.activeSessionId = sessionIdValue;
      },
    });
  }

  private publishRuntimeTurnController(task: RuntimeTurnTask, turn: RunningRuntimeTurn): void {
    const controller = task.state.activeController;
    if (controller) {
      this.activeControllers.set(turn.record.acpxRecordId, controller);
    }
  }

  private async resolveRuntimeTurnReady(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
    resumed: boolean,
    loadError: string | undefined,
  ): Promise<void> {
    task.sessionReady.resolve();
    turn.record.lastRequestId = task.input.requestId;
    turn.record.lastPromptAt = isoNow();
    turn.record.closed = false;
    turn.record.closedAt = undefined;
    turn.record.lastUsedAt = isoNow();
    await turn.liveCheckpoint.checkpoint();
    this.emitRuntimeTurnLoadStatus(task, resumed, loadError);
  }

  private emitRuntimeTurnLoadStatus(
    task: RuntimeTurnTask,
    resumed: boolean,
    loadError: string | undefined,
  ): void {
    if (!resumed && !loadError) {
      return;
    }
    this.emitRuntimeTurnEvent(task, {
      type: "status",
      text: loadError ? `session reconnect fallback: ${loadError}` : "session resumed",
    });
  }

  private cancelRuntimeTurnBeforePrompt(task: RuntimeTurnTask): boolean {
    if (!task.state.pendingCancel && !task.input.signal?.aborted) {
      return false;
    }
    task.state.pendingCancel = false;
    task.settleResult({
      status: "cancelled",
      stopReason: "cancelled",
    });
    return true;
  }

  private async applyPendingRuntimeTurnCancel(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn,
  ): Promise<boolean> {
    if (!task.state.pendingCancel || !turn.client.hasActivePrompt()) {
      return false;
    }
    const cancelled = await turn.client.requestCancelActivePrompt();
    if (cancelled) {
      task.state.pendingCancel = false;
    }
    return cancelled;
  }

  private async saveCompletedRuntimeTurn(
    turn: RunningRuntimeTurn,
    _stopReason: string | undefined,
  ): Promise<void> {
    turn.record.acpSessionId = turn.activeSessionId;
    reconcileAgentSessionId(turn.record, turn.record.agentSessionId);
    turn.record.protocolVersion = turn.client.initializeResult?.protocolVersion;
    turn.record.agentCapabilities = turn.client.initializeResult?.agentCapabilities;
    turn.acpxState = await this.acpxStateForRuntimeSave(turn);
    turn.record.acpx = turn.acpxState;
    applyConversation(turn.record, turn.conversation);
    applyLifecycleSnapshotToRecord(turn.record, turn.client.getAgentLifecycleSnapshot());
    await this.options.sessionStore.save(turn.record);
  }

  private failRuntimeTurn(task: RuntimeTurnTask, error: unknown): void {
    task.sessionReady.reject(error);
    const normalized = normalizeOutputError(error, { origin: "runtime" });
    task.settleResult({
      status: "failed",
      error: {
        message: normalized.message,
        ...(normalized.code ? { code: normalized.code } : {}),
        ...(normalized.detailCode ? { detailCode: normalized.detailCode } : {}),
        ...(normalized.retryable !== undefined ? { retryable: normalized.retryable } : {}),
      },
    });
  }

  private async finalizeRuntimeTurn(
    task: RuntimeTurnTask,
    turn: RunningRuntimeTurn | undefined,
  ): Promise<void> {
    task.state.turnActive = false;
    task.input.signal?.removeEventListener("abort", task.abortHandler);
    turn?.client.clearEventHandlers();
    const pooled = turn ? await this.finalizeRuntimeTurnRecord(turn) : false;
    if (!pooled) {
      await turn?.client.close().catch(() => {});
    }
    if (turn) {
      this.activeControllers.delete(turn.record.acpxRecordId);
      this.closingActiveRecords.delete(turn.record.acpxRecordId);
    }
    task.queue.close();
  }

  private async finalizeRuntimeTurnRecord(turn: RunningRuntimeTurn): Promise<boolean> {
    applyLifecycleSnapshotToRecord(turn.record, turn.client.getAgentLifecycleSnapshot());
    turn.acpxState = await this.acpxStateForRuntimeSave(turn);
    turn.record.acpx = turn.acpxState;
    applyConversation(turn.record, turn.conversation);
    turn.record.lastUsedAt = isoNow();
    await turn.liveCheckpoint.flush().catch(() => {});
    turn.acpxState = await this.acpxStateForRuntimeSave(turn);
    turn.record.acpx = turn.acpxState;
    const closed = await this.refreshClosedState(turn.record);
    await this.options.sessionStore.save(turn.record).catch(() => {});
    if (closed) {
      return false;
    }
    return await this.retainPersistentClientAfterTurn({
      record: turn.record,
      client: turn.client,
    });
  }

  private async acpxStateForRuntimeSave(
    turn: RunningRuntimeTurn,
  ): Promise<ReturnType<typeof cloneSessionAcpxState>> {
    const latest = await this.options.sessionStore.load(turn.record.acpxRecordId).catch(() => {
      return undefined;
    });
    return cloneSessionAcpxState(mergeLatestDurableAcpxPreferences(turn.acpxState, latest?.acpx));
  }

  async *runTurn(input: {
    handle: AcpRuntimeHandle;
    text: string;
    attachments?: AcpRuntimeTurnAttachment[];
    mode: AcpRuntimePromptMode;
    sessionMode: "persistent" | "oneshot";
    requestId: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): AsyncIterable<AcpRuntimeEvent> {
    const turn = this.startTurn(input);
    yield* turn.events;
    yield legacyTerminalEventFromTurnResult(await turn.result);
  }

  async getStatus(handle: AcpRuntimeHandle): Promise<AcpRuntimeStatus> {
    const record = await this.requireRecord(handle.acpxRecordId ?? handle.sessionKey);
    return {
      summary: statusSummary(record),
      acpxRecordId: record.acpxRecordId,
      backendSessionId: record.acpSessionId,
      agentSessionId: record.agentSessionId,
      ...buildModelsField(record),
      details: {
        cwd: record.cwd,
        lastUsedAt: record.lastUsedAt,
        closed: record.closed === true,
        ...(record.acpx?.config_options !== undefined
          ? { configOptions: structuredClone(record.acpx.config_options) }
          : {}),
      },
    };
  }

  async setMode(
    handle: AcpRuntimeHandle,
    mode: string,
    sessionMode: "persistent" | "oneshot" = "persistent",
  ): Promise<void> {
    const record = await this.requireRecord(handle.acpxRecordId ?? handle.sessionKey);
    const controller = this.activeControllers.get(record.acpxRecordId);
    let targetRecord = record;
    if (controller) {
      await controller.setSessionMode(mode);
    } else {
      const result = await this.withRuntimeControlSession(
        record,
        sessionMode,
        async ({ client, sessionId }) => {
          await client.setSessionMode(sessionId, mode);
        },
      );
      targetRecord = result.record;
    }
    setDesiredModeId(targetRecord, mode);
    await this.options.sessionStore.save(targetRecord);
  }

  async setConfigOption(
    handle: AcpRuntimeHandle,
    key: string,
    value: string,
    sessionMode: "persistent" | "oneshot" = "persistent",
  ): Promise<void> {
    const record = await this.requireRecord(handle.acpxRecordId ?? handle.sessionKey);
    const controller = this.activeControllers.get(record.acpxRecordId);
    if (controller) {
      const { configId, response } = await controller.setResolvedSessionConfigOption(key, value);
      applyConfigOptionsToRecord(record, response);
      if (configId === "mode") {
        setDesiredModeId(record, value);
      } else {
        setDesiredConfigOption(record, configId, value);
      }
      await this.options.sessionStore.save(record);
      return;
    }

    const result = await this.withRuntimeControlSession(
      record,
      sessionMode,
      async ({ client, sessionId, record: connectedRecord }) => {
        const configId = resolveSupportedConfigOptionId(connectedRecord, key);
        const response = await client.setSessionConfigOption(sessionId, configId, value);
        applyConfigOptionsToRecord(connectedRecord, response);
        if (configId === "mode") {
          setDesiredModeId(connectedRecord, value);
        } else {
          setDesiredConfigOption(connectedRecord, configId, value);
        }
      },
    );
    await this.options.sessionStore.save(result.record);
  }

  async cancel(handle: AcpRuntimeHandle): Promise<void> {
    const controller = this.activeControllers.get(handle.acpxRecordId ?? handle.sessionKey);
    await controller?.requestCancelActivePrompt();
  }

  async close(
    handle: AcpRuntimeHandle,
    options: { discardPersistentState?: boolean } = {},
  ): Promise<void> {
    const record = await this.requireRecord(handle.acpxRecordId ?? handle.sessionKey);
    if (this.activeControllers.has(record.acpxRecordId)) {
      this.closingActiveRecords.add(record.acpxRecordId);
    }
    await this.cancel(handle);
    if (options.discardPersistentState) {
      await this.closeBackendSession(record);
      record.acpx = {
        ...record.acpx,
        reset_on_next_ensure: true,
      };
    } else {
      await this.closePendingPersistentClient(record.acpxRecordId);
    }
    record.closed = true;
    record.closedAt = isoNow();
    await this.options.sessionStore.save(record);
  }

  private async closeBackendSession(record: SessionRecord): Promise<void> {
    const pendingClient = await this.readPendingPersistentClient(record, { consume: true });

    const client =
      pendingClient ??
      this.createClient({
        agentCommand: record.agentCommand,
        cwd: record.cwd,
        mcpServers: [...(this.options.mcpServers ?? [])],
        permissionMode: this.options.permissionMode,
        nonInteractivePermissions: this.options.nonInteractivePermissions,
        onPermissionRequest: this.options.onPermissionRequest,
        verbose: this.options.verbose,
      });

    try {
      if (!pendingClient) {
        await withTimeout(client.start(), this.options.timeoutMs);
      }
      if (!client.supportsCloseSession()) {
        throw new AcpRuntimeError(
          "ACP_BACKEND_UNSUPPORTED_CONTROL",
          `Agent does not support session/close for ${record.acpxRecordId}.`,
        );
      }
      await withTimeout(client.closeSession(record.acpSessionId), this.options.timeoutMs);
    } catch (error) {
      if (isUnsupportedSessionCloseError(error)) {
        throw new AcpRuntimeError(
          "ACP_BACKEND_UNSUPPORTED_CONTROL",
          `Agent does not support session/close for ${record.acpxRecordId}.`,
          { cause: error },
        );
      }
      if (isAcpResourceNotFoundError(error)) {
        return;
      }
      throw error;
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async requireRecord(sessionId: string): Promise<SessionRecord> {
    const record = await this.options.sessionStore.load(sessionId);
    if (!record) {
      throw new Error(`ACP session not found: ${sessionId}`);
    }
    return record;
  }
}
