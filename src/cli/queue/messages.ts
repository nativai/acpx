import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk";
import type { EffectiveAccountMetadata } from "../../acp/auth-env.js";
import { effectiveAccountMetadataFromValue } from "../../acp/error-normalization.js";
import { toAcpErrorPayload } from "../../acp/error-shapes.js";
import { isAcpJsonRpcMessage } from "../../acp/jsonrpc.js";
import type { AdmissionClass } from "../../capacity/ledger.js";
import { isPromptInput, textPrompt } from "../../prompt-content.js";
import {
  OUTPUT_ERROR_CODES,
  OUTPUT_ERROR_ORIGINS,
  type AcpClientOptions,
  type OutputErrorAcpPayload,
  type OutputErrorCode,
  type OutputErrorOrigin,
  type PermissionEscalationEvent,
  type PermissionPolicy,
} from "../../types.js";
import type {
  AcpJsonRpcMessage,
  AutomationCapacityReservedDetail,
  CodexSubscriptionCapDetail,
  NonInteractivePermissionPolicy,
  PermissionMode,
  PromptInput,
  SessionResumePolicy,
  SessionSendResult,
} from "../../types.js";
import type {
  BackgroundTaskSource,
  LiveBackgroundTask,
} from "../session/background-task-tracker.js";
import { JOB_ID, type EndJobsResult } from "../session/session-jobs.js";

type QueueSessionOptions = NonNullable<AcpClientOptions["sessionOptions"]>;

export type QueueSubmitRequest = {
  type: "submit_prompt";
  requestId: string;
  ownerGeneration?: number;
  messageId?: string;
  message: string;
  prompt?: PromptInput;
  permissionMode: PermissionMode;
  resumePolicy?: SessionResumePolicy;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: PermissionPolicy;
  timeoutMs?: number;
  suppressSdkConsoleErrors?: boolean;
  promptRetries?: number;
  codexSubscriptionCapWeeklyPercent?: number;
  waitForCompletion: boolean;
  sessionOptions?: QueueSessionOptions;
  // Keep-warm-while-engaged: when set, the running owner adopts this as its new
  // idle TTL (ms; 0 = keep alive forever). Absent => leave the owner's TTL as-is.
  ttlMs?: number;
  // The caller's declared admission class (`declaredAdmissionClass()`), carried so the OWNER can
  // tell a person's turn from an agent's (the person keep, order 1). Absent = none declared. An
  // owner of an older build ignores the field.
  admissionClass?: AdmissionClass;
};

/**
 * UMQ K3/K6 (CONTRACTS §6.3) — the per-task fields of `submit_prompt`, nothing else: what a batch
 * member may carry of its own. A member's options win over the call's; members whose options differ
 * are different turns (`nextBatch`).
 */
export type MemberTaskOptions = {
  permissionMode?: PermissionMode;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: PermissionPolicy;
  timeoutMs?: number;
  promptRetries?: number;
  codexSubscriptionCapWeeklyPercent?: number;
  sessionOptions?: QueueSessionOptions;
};

export type QueueBatchMember = {
  messageId: string;
  /** The members' text join, for logs. */
  message: string;
  prompt: PromptInput;
  options?: MemberTaskOptions;
};

/**
 * UMQ K3 (CONTRACTS §1.3) — ONE submission for N messages. Sent ONLY to an owner whose lease lists
 * `submit_prompt_batch` in `protocolFeatures` (`ownerSupportsBatchSubmit`): an older owner answers an
 * unknown type under requestId "unknown", which the client reads as a stale protocol and kills it.
 * The call's turn options apply to every member without options of its own.
 */
export type QueueSubmitPromptBatchRequest = {
  type: "submit_prompt_batch";
  requestId: string;
  ownerGeneration?: number;
  members: QueueBatchMember[];
  permissionMode: PermissionMode;
  resumePolicy?: SessionResumePolicy;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: PermissionPolicy;
  timeoutMs?: number;
  suppressSdkConsoleErrors?: boolean;
  promptRetries?: number;
  codexSubscriptionCapWeeklyPercent?: number;
  sessionOptions?: QueueSessionOptions;
  ttlMs?: number;
  /** One class for the whole call (one acpx process declares one): the members' highest. */
  admissionClass?: AdmissionClass;
  /** Always false: a batch has no caller streaming its turn. */
  waitForCompletion: false;
};

export type QueueCancelRequest = {
  type: "cancel_prompt";
  requestId: string;
  ownerGeneration?: number;
};

export type QueueSetModeRequest = {
  type: "set_mode";
  requestId: string;
  ownerGeneration?: number;
  modeId: string;
  timeoutMs?: number;
};

export type QueueSetModelRequest = {
  type: "set_model";
  requestId: string;
  ownerGeneration?: number;
  modelId: string;
  timeoutMs?: number;
};

export type QueueSetConfigOptionRequest = {
  type: "set_config_option";
  requestId: string;
  ownerGeneration?: number;
  configId: string;
  value: string;
  timeoutMs?: number;
};

/**
 * Live thinking-DEPTH change on a `mode`-mechanism harness (brick a3c65f0f).
 *
 * The payload is the CANONICAL rung (`low` / `high` / `max` / …), never a mode id:
 * the projection onto the harness's advertised ladder happens OWNER-SIDE, because
 * the owner's live client holds the only CURRENT advertisement — the record's
 * `session/new` snapshot describes whichever model was default at creation, and a
 * session re-pinned to another model must project onto the model it runs now
 * (measured: glm-5.3-flash advertises `thought_level` values `["low","high"]` while
 * its creation snapshot said `off…high`). The owner answers with the full
 * projection outcome so the CLI can record it verbatim.
 */
export type QueueSetDepthRequest = {
  type: "set_depth";
  requestId: string;
  ownerGeneration?: number;
  requested: string;
  timeoutMs?: number;
};

export type QueueCloseSessionRequest = {
  type: "close_session";
  requestId: string;
  ownerGeneration?: number;
  timeoutMs?: number;
};

// Read-only query: is a turn currently in flight on the live owner? Used by the
// manual `set subscription` CLI to refuse a mid-turn switch (turn-in-flight).
export type QueueQueryActiveTurnRequest = {
  type: "query_active_turn";
  requestId: string;
  ownerGeneration?: number;
};

// brick ad6ba1c2 (Contract C4) — read-only: the background tasks the owner's
// adapter still holds. A `sessions close` asks this BEFORE touching anything, and
// refuses while any is live unless the caller passed --kill-background-tasks.
export type QueueQueryBackgroundTasksRequest = {
  type: "query_background_tasks";
  requestId: string;
  ownerGeneration?: number;
};

// brick 43f79392 — what of the agent still runs. With `jobIds`: end those first (a person's End).
export type QueueSessionJobsRequest = {
  type: "session_jobs";
  requestId: string;
  ownerGeneration?: number;
  jobIds?: string[];
};

// D1 (brick://53437107) — the close-drain barrier's control verb. Asks a live
// owner to quiesce (reject new submissions from that instant) and terminalize
// everything it holds but has NOT handed to the agent, WITHOUT injecting any of
// it (KD-2 / corollary C-2: injecting then killing the turn converts a
// recoverable `not_delivered` into an unrecoverable `outcome_unknown`).
//
// `reason` is what lets the owner pick the right owner-exit detail code (KD-3):
// a drain for close mints the definitive `SESSION_CLOSED_UNDELIVERED`, while
// every other owner death keeps the retryable `QUEUE_OWNER_SHUTDOWN`.
export type QueueDrainReason = "session-close";

export type QueueDrainDeliveriesRequest = {
  type: "drain_deliveries";
  requestId: string;
  ownerGeneration?: number;
  reason: QueueDrainReason;
  timeoutMs?: number;
  /**
   * brick ad6ba1c2 v3.1 (§6.4) — an UNFORCED close: drain in two phases, re-checking for live background
   * tasks on every poll; a live task ABORTS the close (`taskCheck:"refused"`) and the owner resumes.
   */
  checkBackgroundTasks?: boolean;
};

// brick 9d34a178 — register a close the owner performs ITSELF when the turn in flight ends, so the
// agent that asked for it (a self-close) keeps every word it writes after the request. The owner
// answers at once and kills nothing; the request lives in its memory only (an owner that dies first
// leaves the session open — fail open). `onlyIfActiveTurn` is the `--after-turn` form for a caller
// outside the session: an idle owner records nothing and the caller closes now.
export type QueueScheduleCloseRequest = {
  type: "schedule_close";
  requestId: string;
  ownerGeneration?: number;
  killBackgroundTasks?: boolean;
  onlyIfActiveTurn?: boolean;
};

// brick 7312b7d5 K3.2 — a person's consent to end the named live background tasks so that the owner
// binds a settings change the verb has ALREADY written to the record. The consent lives in the
// owner's memory only (an owner that exits drops it: a new owner has no tasks); the rebuild that
// uses it consumes it. `slots` are binding-slot names (settings-binding.ts) → the consented value.
export type BindSettingsConsent = {
  taskIds: string[];
  slots: Record<string, unknown>;
};

export type QueueBindSettingsRequest = {
  type: "bind_settings";
  requestId: string;
  ownerGeneration?: number;
  consent: BindSettingsConsent;
};

export type QueueRequest =
  | QueueSubmitRequest
  | QueueSubmitPromptBatchRequest
  | QueueCancelRequest
  | QueueSetModeRequest
  | QueueSetModelRequest
  | QueueSetConfigOptionRequest
  | QueueSetDepthRequest
  | QueueCloseSessionRequest
  | QueueQueryActiveTurnRequest
  | QueueQueryBackgroundTasksRequest
  | QueueSessionJobsRequest
  | QueueDrainDeliveriesRequest
  | QueueScheduleCloseRequest
  | QueueBindSettingsRequest;

export type QueueOwnerAcceptedMessage = {
  type: "accepted";
  requestId: string;
  ownerGeneration?: number;
};

export type QueueOwnerEventMessage = {
  type: "event";
  requestId: string;
  ownerGeneration?: number;
  message: AcpJsonRpcMessage;
};

export type QueueOwnerPermissionEscalationMessage = {
  type: "permission_escalation";
  requestId: string;
  ownerGeneration?: number;
  event: PermissionEscalationEvent;
};

export type QueueOwnerResultMessage = {
  type: "result";
  requestId: string;
  ownerGeneration?: number;
  result: SessionSendResult;
};

export type QueueOwnerCancelResultMessage = {
  type: "cancel_result";
  requestId: string;
  ownerGeneration?: number;
  cancelled: boolean;
};

export type QueueOwnerSetModeResultMessage = {
  type: "set_mode_result";
  requestId: string;
  ownerGeneration?: number;
  modeId: string;
};

export type QueueOwnerSetModelResultMessage = {
  type: "set_model_result";
  requestId: string;
  ownerGeneration?: number;
  modelId: string;
};

export type QueueOwnerSetConfigOptionResultMessage = {
  type: "set_config_option_result";
  requestId: string;
  ownerGeneration?: number;
  response: SetSessionConfigOptionResponse;
};

/**
 * The owner's answer to a live depth change: the projection OUTCOME, verbatim.
 * `kind`/`value`/`appliedId`/`reason` mirror {@link DepthProjection} so the CLI can
 * persist (`applyDepthOutcomeToRecord`) and print without re-deriving anything —
 * one projection, computed once, at the only seat holding the live ladder.
 */
export type QueueOwnerSetDepthResultMessage = {
  type: "set_depth_result";
  requestId: string;
  ownerGeneration?: number;
  projection: {
    kind: string;
    value?: string;
    appliedId?: string;
    requested: string;
    reason?: string;
  };
};

export type QueueOwnerCloseSessionResultMessage = {
  type: "close_session_result";
  requestId: string;
  ownerGeneration?: number;
  closed: boolean;
};

export type QueueOwnerActiveTurnResultMessage = {
  type: "query_active_turn_result";
  requestId: string;
  ownerGeneration?: number;
  active: boolean;
};

export type QueueOwnerSessionJobsResultMessage = {
  type: "session_jobs_result";
  requestId: string;
  ownerGeneration?: number;
} & EndJobsResult;

export type QueueOwnerBackgroundTasksResultMessage = {
  type: "query_background_tasks_result";
  requestId: string;
  ownerGeneration?: number;
  source: BackgroundTaskSource;
  tasks: LiveBackgroundTask[];
  /** v3: match-only input to the closer's Proof M. Never printed, logged or put in any JSON. */
  monitorCommands: Array<{ taskId: string; command: string }>;
};

// One item of custody the drain took off the owner and terminalized. `messageId`
// is absent for a plain CLI `prompt` submission, which has no acpx-ui delivery
// counterpart (DESIGN §12 E10) — the drain still reports it, because the closing
// agent lost custody of it either way.
export type QueueDrainedDelivery = {
  requestId: string;
  messageId?: string;
};

export type DrainTaskCheck = "passed" | "refused";

export type QueueOwnerDrainResultMessage = {
  type: "drain_deliveries_result";
  requestId: string;
  ownerGeneration?: number;
  drained: number;
  undelivered: QueueDrainedDelivery[];
  turnSettled: boolean;
  activeTurnAtEntry: boolean;
  /** v3.1: present only when the request asked for the check. */
  taskCheck?: DrainTaskCheck;
  tasks?: LiveBackgroundTask[];
};

export type QueueOwnerScheduleCloseResultMessage = {
  type: "schedule_close_result";
  requestId: string;
  ownerGeneration?: number;
  /** false only for `onlyIfActiveTurn` with no turn in flight: nothing was recorded. */
  scheduled: boolean;
  activeTurn: boolean;
};

/**
 * brick 7312b7d5 K3.2 — `now`: the owner was idle and has bound (rebuilt, tasks ended);
 * `backgroundTasks` is C2's object with the reap. `turn-end`: a turn is running; the owner binds when
 * it ends and reports through K5. `backgroundTasks` is opaque here: built by the owner, printed by the
 * CLI, never interpreted on the way.
 */
export type QueueOwnerBindSettingsResultMessage = {
  type: "bind_settings_result";
  requestId: string;
  ownerGeneration?: number;
  bound: "now" | "turn-end";
  backgroundTasks?: Record<string, unknown>;
};

export type QueueOwnerErrorMessage = {
  type: "error";
  requestId: string;
  ownerGeneration?: number;
  code?: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  message: string;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
  effectiveAccount?: EffectiveAccountMetadata;
  automationCapacityReserved?: AutomationCapacityReservedDetail;
  codexSubscriptionCap?: CodexSubscriptionCapDetail;
  outputAlreadyEmitted?: boolean;
};

export type QueueOwnerMessage =
  | QueueOwnerAcceptedMessage
  | QueueOwnerEventMessage
  | QueueOwnerPermissionEscalationMessage
  | QueueOwnerResultMessage
  | QueueOwnerCancelResultMessage
  | QueueOwnerSetModeResultMessage
  | QueueOwnerSetModelResultMessage
  | QueueOwnerSetConfigOptionResultMessage
  | QueueOwnerSetDepthResultMessage
  | QueueOwnerCloseSessionResultMessage
  | QueueOwnerActiveTurnResultMessage
  | QueueOwnerBackgroundTasksResultMessage
  | QueueOwnerSessionJobsResultMessage
  | QueueOwnerDrainResultMessage
  | QueueOwnerScheduleCloseResultMessage
  | QueueOwnerBindSettingsResultMessage
  | QueueOwnerErrorMessage;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "approve-all" || value === "approve-reads" || value === "deny-all";
}

function isSessionResumePolicy(value: unknown): value is SessionResumePolicy {
  return value === "allow-new" || value === "same-session-only";
}

function isNonInteractivePermissionPolicy(value: unknown): value is NonInteractivePermissionPolicy {
  return value === "deny" || value === "fail";
}

function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  return hasValidPermissionRuleLists(record) && hasValidPermissionDefaultAction(record);
}

function hasValidPermissionRuleLists(record: Record<string, unknown>): boolean {
  const stringListKeys = ["autoApprove", "autoDeny", "escalate"] as const;
  for (const key of stringListKeys) {
    if (!isOptionalStringList(record[key])) {
      return false;
    }
  }
  return true;
}

function isOptionalStringList(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

function hasValidPermissionDefaultAction(record: Record<string, unknown>): boolean {
  return (
    record.defaultAction == null ||
    record.defaultAction === "approve" ||
    record.defaultAction === "deny" ||
    record.defaultAction === "escalate"
  );
}

function isOutputErrorCode(value: unknown): value is OutputErrorCode {
  return typeof value === "string" && OUTPUT_ERROR_CODES.includes(value as OutputErrorCode);
}

function isOutputErrorOrigin(value: unknown): value is OutputErrorOrigin {
  return typeof value === "string" && OUTPUT_ERROR_ORIGINS.includes(value as OutputErrorOrigin);
}

function isPermissionEscalationEvent(value: unknown): value is PermissionEscalationEvent {
  const event = asRecord(value);
  return (
    !!event &&
    hasRequiredPermissionEscalationFields(event) &&
    hasOptionalStringFields(event, ["toolName", "toolKind", "matchedRule"])
  );
}

function hasRequiredPermissionEscalationFields(event: Record<string, unknown>): boolean {
  return (
    event.type === "permission_escalation" &&
    typeof event.sessionId === "string" &&
    typeof event.toolCallId === "string" &&
    typeof event.toolTitle === "string" &&
    event.action === "escalate" &&
    typeof event.message === "string" &&
    typeof event.timestamp === "string"
  );
}

function hasOptionalStringFields(
  record: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.every((key) => record[key] == null || typeof record[key] === "string");
}

// ONE list, so a field is carried across the IPC enqueue boundary by being named
// here and nowhere else. brick://ab3bf660 (W7-L12): `modelSource` is on this list
// because a pin whose PROVENANCE does not travel with it is the silent-override
// defect — the owner would pair an explicit `--model` with the record's stale
// source and the Fable belt would block it. Keep `model` and `modelSource`
// ADJACENT: they are a pair, and the whole bug was them being separable.
const SESSION_OPTION_PARSERS: ReadonlyArray<
  readonly [string, (options: QueueSessionOptions, value: unknown) => boolean]
> = [
  ["model", assignSessionModel],
  ["modelSource", assignSessionModelSource],
  ["allowedTools", assignSessionAllowedTools],
  ["disallowedTools", assignSessionDisallowedTools],
  ["skills", assignSessionSkills],
  ["maxTurns", assignSessionMaxTurns],
  ["systemPrompt", assignSessionSystemPrompt],
  ["subscription", assignSessionSubscription],
];

function parseSessionOptions(value: unknown): QueueSessionOptions | null | undefined {
  if (value == null) {
    return undefined;
  }
  const record = asRecord(value);
  if (!record) {
    return null;
  }

  const sessionOptions: QueueSessionOptions = {};
  for (const [key, assign] of SESSION_OPTION_PARSERS) {
    if (!assign(sessionOptions, record[key])) {
      return null;
    }
  }

  return sessionOptions;
}

function assignSessionSubscription(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  options.subscription = value;
  return true;
}

function assignSessionModel(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  options.model = value;
  return true;
}

function assignSessionModelSource(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  options.modelSource = value;
  return true;
}

function assignSessionAllowedTools(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (!Array.isArray(value) || value.some((tool) => typeof tool !== "string")) {
    return false;
  }
  options.allowedTools = value;
  return true;
}

function assignSessionDisallowedTools(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (!Array.isArray(value) || value.some((tool) => typeof tool !== "string")) {
    return false;
  }
  options.disallowedTools = value;
  return true;
}

function assignSessionSkills(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (!Array.isArray(value) || value.some((skill) => typeof skill !== "string")) {
    return false;
  }
  options.skills = value;
  return true;
}

function assignSessionMaxTurns(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return false;
  }
  options.maxTurns = Math.max(1, Math.round(value));
  return true;
}

function assignSessionSystemPrompt(options: QueueSessionOptions, value: unknown): boolean {
  if (value == null) {
    return true;
  }
  if (typeof value === "string") {
    options.systemPrompt = value;
    return true;
  }
  const systemPrompt = asRecord(value);
  if (!systemPrompt || typeof systemPrompt.append !== "string") {
    return false;
  }
  options.systemPrompt = { append: systemPrompt.append };
  return true;
}

function parseOwnerGeneration(value: unknown): number | undefined | null {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function parseNonNegativeInteger(value: unknown): number | undefined | null {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

export function parseQueueRequest(raw: unknown): QueueRequest | null {
  const request = asRecord(raw);
  if (!request || typeof request.type !== "string" || typeof request.requestId !== "string") {
    return null;
  }

  const ownerGeneration = parseOwnerGeneration(request.ownerGeneration);
  if (ownerGeneration === null) {
    return null;
  }

  return parseTypedQueueRequest(
    request,
    parseQueueRequestContext(request.requestId, ownerGeneration, request.timeoutMs),
  );
}

type QueueRequestContext = {
  requestId: string;
  ownerGeneration: number | undefined;
  timeoutMs: number | undefined;
};

function parseQueueRequestContext(
  requestId: string,
  ownerGeneration: number | undefined,
  timeoutRaw: unknown,
): QueueRequestContext {
  return {
    requestId,
    ownerGeneration,
    timeoutMs: parsePositiveTimeout(timeoutRaw),
  };
}

function parsePositiveTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

// eslint-disable-next-line complexity -- flat type dispatcher; one case per request type (7312b7d5 added bind_settings)
function parseTypedQueueRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueRequest | null {
  const submit = parseSubmitFamilyRequest(request, context);
  if (submit !== undefined) {
    return submit;
  }
  switch (request.type) {
    case "drain_deliveries":
      return parseDrainDeliveriesRequest(request, context);
    case "set_mode":
      return parseStringFieldRequest(request, context, "set_mode", "modeId");
    case "set_model":
      return parseStringFieldRequest(request, context, "set_model", "modelId");
    case "set_config_option":
      return parseSetConfigOptionRequest(request, context);
    case "set_depth":
      return parseSetDepthRequest(request, context);
    case "schedule_close":
      return parseScheduleCloseRequest(request, context);
    case "bind_settings":
      return parseBindSettingsRequest(request, context);
    case "session_jobs":
      return parseSessionJobsRequest(request, context);
    default:
      return parsePayloadlessQueueRequest(request.type, context);
  }
}

// The two submissions; `undefined` = not a submission type.
function parseSubmitFamilyRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueRequest | null | undefined {
  if (request.type === "submit_prompt") {
    return parseSubmitRequest(request, context);
  }
  if (request.type === "submit_prompt_batch") {
    return parseSubmitPromptBatchRequest(request, context);
  }
  return undefined;
}

// Control verbs whose whole payload is the envelope. Split out purely to keep
// the dispatcher above inside the complexity budget.
function parsePayloadlessQueueRequest(
  type: unknown,
  context: QueueRequestContext,
): QueueRequest | null {
  switch (type) {
    case "cancel_prompt":
      return {
        type: "cancel_prompt",
        requestId: context.requestId,
        ownerGeneration: context.ownerGeneration,
      };
    case "close_session":
      return { type: "close_session", ...context };
    case "query_active_turn":
    case "query_background_tasks":
      return {
        type,
        requestId: context.requestId,
        ownerGeneration: context.ownerGeneration,
      };
    default:
      return null;
  }
}

// eslint-disable-next-line complexity -- one more optional passthrough field (ttlMs) than the budget allows in this flat submit-request builder
function parseSubmitRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueSubmitRequest | null {
  const parsed = parseSubmitRequestFields(request);
  if (!parsed) {
    return null;
  }

  return {
    type: "submit_prompt",
    requestId: context.requestId,
    ownerGeneration: context.ownerGeneration,
    ...(parsed.messageId !== undefined ? { messageId: parsed.messageId } : {}),
    message: parsed.message,
    prompt: parsed.prompt ?? textPrompt(parsed.message),
    permissionMode: parsed.permissionMode,
    ...(parsed.resumePolicy !== undefined ? { resumePolicy: parsed.resumePolicy } : {}),
    nonInteractivePermissions: parsed.nonInteractivePermissions,
    ...(parsed.permissionPolicy !== undefined ? { permissionPolicy: parsed.permissionPolicy } : {}),
    timeoutMs: context.timeoutMs,
    ...(parsed.suppressSdkConsoleErrors !== undefined
      ? { suppressSdkConsoleErrors: parsed.suppressSdkConsoleErrors }
      : {}),
    ...(parsed.promptRetries !== undefined ? { promptRetries: parsed.promptRetries } : {}),
    ...(parsed.codexSubscriptionCapWeeklyPercent !== undefined
      ? { codexSubscriptionCapWeeklyPercent: parsed.codexSubscriptionCapWeeklyPercent }
      : {}),
    waitForCompletion: parsed.waitForCompletion,
    ...(parsed.sessionOptions !== undefined ? { sessionOptions: parsed.sessionOptions } : {}),
    ...(parsed.ttlMs !== undefined ? { ttlMs: parsed.ttlMs } : {}),
    ...definedFields({ admissionClass: parsed.admissionClass }),
  };
}

type ParsedSubmitRequestFields = Pick<
  QueueSubmitRequest,
  | "message"
  | "messageId"
  | "prompt"
  | "permissionMode"
  | "resumePolicy"
  | "nonInteractivePermissions"
  | "permissionPolicy"
  | "suppressSdkConsoleErrors"
  | "promptRetries"
  | "codexSubscriptionCapWeeklyPercent"
  | "waitForCompletion"
  | "sessionOptions"
  | "ttlMs"
  | "admissionClass"
>;

/**
 * The declared admission class, or undefined. LENIENT on purpose, unlike every field around it: an
 * unknown or malformed value is "no class", never `QUEUE_REQUEST_INVALID` — a class the owner does not
 * understand must not cost the caller its prompt, and "no class" is the side that gets no keep.
 */
function parseAdmissionClass(value: unknown): AdmissionClass | undefined {
  return typeof value === "string" && Object.hasOwn(KNOWN_ADMISSION_CLASSES, value)
    ? (value as AdmissionClass)
    : undefined;
}

// A Record over the type, so a class added to `AdmissionClass` is a compile error here until listed.
// ⚠️ Not exported from the ledger or admission modules on purpose: pod-admission-guard's CONFORMANCE row
// holds every value those modules export to a ledger-entry classification.
const KNOWN_ADMISSION_CLASSES: Record<AdmissionClass, true> = {
  interactive: true,
  delivery: true,
  automation: true,
  spawn: true,
};

function parseSubmitRequestFields(
  request: Record<string, unknown>,
): ParsedSubmitRequestFields | null {
  const parsed = {
    message: typeof request.message === "string" ? request.message : null,
    messageId: parseOptionalValue(request.messageId, isNonEmptyString),
    prompt: parseOptionalValue(request.prompt, isPromptInput),
    permissionMode: parseRequiredValue(request.permissionMode, isPermissionMode),
    resumePolicy: parseOptionalValue(request.resumePolicy, isSessionResumePolicy),
    nonInteractivePermissions: parseOptionalValue(
      request.nonInteractivePermissions,
      isNonInteractivePermissionPolicy,
    ),
    permissionPolicy: parseOptionalValue(request.permissionPolicy, isPermissionPolicy),
    suppressSdkConsoleErrors: parseOptionalBoolean(request.suppressSdkConsoleErrors),
    promptRetries: parseNonNegativeInteger(request.promptRetries),
    codexSubscriptionCapWeeklyPercent: parseCapWeeklyPercent(
      request.codexSubscriptionCapWeeklyPercent,
    ),
    waitForCompletion:
      typeof request.waitForCompletion === "boolean" ? request.waitForCompletion : null,
    sessionOptions: parseSessionOptions(request.sessionOptions),
    ttlMs: parseNonNegativeInteger(request.ttlMs),
    admissionClass: parseAdmissionClass(request.admissionClass),
  };
  if (Object.values(parsed).some((value) => value === null)) {
    return null;
  }
  return parsed as ParsedSubmitRequestFields;
}

// UMQ K3 — one parser for the batch, built from the SAME field parsers `submit_prompt` uses; any
// member failing validation fails the whole request (`QUEUE_REQUEST_INVALID`, nothing enqueued).
function parseSubmitPromptBatchRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueSubmitPromptBatchRequest | null {
  if (request.waitForCompletion !== false) {
    return null;
  }
  const members = parseBatchMembers(request.members);
  const call = parseSubmitRequestFields({ ...request, message: "", waitForCompletion: false });
  if (!members || !call) {
    return null;
  }
  return {
    type: "submit_prompt_batch",
    requestId: context.requestId,
    ownerGeneration: context.ownerGeneration,
    members,
    permissionMode: call.permissionMode,
    nonInteractivePermissions: call.nonInteractivePermissions,
    timeoutMs: context.timeoutMs,
    ...definedFields({
      resumePolicy: call.resumePolicy,
      permissionPolicy: call.permissionPolicy,
      suppressSdkConsoleErrors: call.suppressSdkConsoleErrors,
      promptRetries: call.promptRetries,
      codexSubscriptionCapWeeklyPercent: call.codexSubscriptionCapWeeklyPercent,
      sessionOptions: call.sessionOptions,
      ttlMs: call.ttlMs,
      admissionClass: call.admissionClass,
    }),
    waitForCompletion: false,
  };
}

/** The entries whose value is set — an absent option stays absent on the parsed request. */
function definedFields<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

function parseBatchMembers(value: unknown): QueueBatchMember[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const members: QueueBatchMember[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const member = parseBatchMember(raw);
    if (!member || seen.has(member.messageId)) {
      return null;
    }
    seen.add(member.messageId);
    members.push(member);
  }
  return members;
}

function parseBatchMember(raw: unknown): QueueBatchMember | null {
  const member = asRecord(raw);
  if (
    !member ||
    !isNonEmptyString(member.messageId) ||
    typeof member.message !== "string" ||
    !isPromptInput(member.prompt) ||
    member.prompt.length === 0
  ) {
    return null;
  }
  const options = parseMemberTaskOptions(member.options);
  if (options === null) {
    return null;
  }
  return {
    messageId: member.messageId,
    message: member.message,
    prompt: member.prompt,
    ...(options !== undefined ? { options } : {}),
  };
}

/** UMQ K6 — `MemberTaskOptions`, validated by `submit_prompt`'s own field parsers. `null` = invalid. */
export function parseMemberTaskOptions(value: unknown): MemberTaskOptions | undefined | null {
  if (value == null) {
    return undefined;
  }
  const raw = asRecord(value);
  if (!raw) {
    return null;
  }
  const parsed = {
    permissionMode: parseOptionalValue(raw.permissionMode, isPermissionMode),
    nonInteractivePermissions: parseOptionalValue(
      raw.nonInteractivePermissions,
      isNonInteractivePermissionPolicy,
    ),
    permissionPolicy: parseOptionalValue(raw.permissionPolicy, isPermissionPolicy),
    timeoutMs: raw.timeoutMs == null ? undefined : (parsePositiveTimeout(raw.timeoutMs) ?? null),
    promptRetries: parseNonNegativeInteger(raw.promptRetries),
    codexSubscriptionCapWeeklyPercent: parseCapWeeklyPercent(raw.codexSubscriptionCapWeeklyPercent),
    sessionOptions: parseSessionOptions(raw.sessionOptions),
  };
  if (Object.values(parsed).some((field) => field === null)) {
    return null;
  }
  return definedFields(parsed) as MemberTaskOptions;
}

function parseCapWeeklyPercent(value: unknown): number | undefined | null {
  if (value == null) {
    return undefined;
  }
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100
    ? value
    : null;
}

function parseOptionalValue<T>(
  value: unknown,
  guard: (value: unknown) => value is T,
): T | undefined | null {
  if (value == null) {
    return undefined;
  }
  return guard(value) ? value : null;
}

function parseRequiredValue<T>(value: unknown, guard: (value: unknown) => value is T): T | null {
  return guard(value) ? value : null;
}

function parseOptionalBoolean(value: unknown): boolean | undefined | null {
  if (value == null) {
    return undefined;
  }
  return typeof value === "boolean" ? value : null;
}

function parseStringFieldRequest<TType extends "set_mode" | "set_model">(
  request: Record<string, unknown>,
  context: QueueRequestContext,
  type: TType,
  field: "modeId" | "modelId",
): Extract<QueueRequest, { type: TType }> | null {
  const value = parseNonEmptyString(request[field]);
  if (!value) {
    return null;
  }
  return { type, ...context, [field]: value } as Extract<QueueRequest, { type: TType }>;
}

/** brick a3c65f0f — the whole payload is the canonical rung string. */
function parseSetDepthRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueSetDepthRequest | null {
  const requested = parseNonEmptyString(request.requested);
  if (!requested) {
    return null;
  }
  return { type: "set_depth", ...context, requested };
}

function parseDrainDeliveriesRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueDrainDeliveriesRequest | null {
  if (request.reason !== "session-close") {
    return null;
  }
  return {
    type: "drain_deliveries",
    ...context,
    reason: "session-close",
    ...(request.checkBackgroundTasks === true ? { checkBackgroundTasks: true } : {}),
  };
}

function parseScheduleCloseRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueScheduleCloseRequest {
  return {
    type: "schedule_close",
    requestId: context.requestId,
    ownerGeneration: context.ownerGeneration,
    ...(request.killBackgroundTasks === true ? { killBackgroundTasks: true } : {}),
    ...(request.onlyIfActiveTurn === true ? { onlyIfActiveTurn: true } : {}),
  };
}

function parseBindSettingsRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueBindSettingsRequest | null {
  const consent = asRecord(request.consent);
  const slots = asRecord(consent?.slots);
  if (
    !consent ||
    !slots ||
    !Array.isArray(consent.taskIds) ||
    !consent.taskIds.every((id) => typeof id === "string" && id.length > 0)
  ) {
    return null;
  }
  return {
    type: "bind_settings",
    requestId: context.requestId,
    ownerGeneration: context.ownerGeneration,
    consent: { taskIds: consent.taskIds as string[], slots: { ...slots } },
  };
}

function parseSessionJobsRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueSessionJobsRequest | null {
  const { jobIds } = request;
  if (jobIds !== undefined && !(Array.isArray(jobIds) && jobIds.every(isJobId))) {
    return null;
  }
  return {
    type: "session_jobs",
    requestId: context.requestId,
    ownerGeneration: context.ownerGeneration,
    ...(jobIds === undefined ? {} : { jobIds: jobIds as string[] }),
  };
}

function isJobId(value: unknown): boolean {
  return typeof value === "string" && JOB_ID.test(value);
}

function parseSessionJobsResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerSessionJobsResultMessage | null {
  const jobs = asRecord(message.jobs);
  if (!Array.isArray(message.results) || !jobs || !Array.isArray(jobs.jobs)) {
    return null;
  }
  // Written by the owner of the same session a moment ago: carried, not rebuilt field by field.
  const { results } = message as unknown as EndJobsResult;
  return {
    type: "session_jobs_result",
    ...context,
    results,
    jobs: jobs as unknown as EndJobsResult["jobs"],
  };
}

function parseSetConfigOptionRequest(
  request: Record<string, unknown>,
  context: QueueRequestContext,
): QueueSetConfigOptionRequest | null {
  const configId = parseNonEmptyString(request.configId);
  const value = parseNonEmptyString(request.value);
  if (!configId || !value) {
    return null;
  }
  return { type: "set_config_option", ...context, configId, value };
}

function parseNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  return value.trim();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseSessionSendResult(raw: unknown): SessionSendResult | null {
  const result = asRecord(raw);
  if (!result || !hasValidSessionSendResultCore(result)) {
    return null;
  }

  const permissionStats = asRecord(result.permissionStats);
  const record = asRecord(result.record);
  if (!permissionStats || !record) {
    return null;
  }

  if (!hasValidPermissionStats(permissionStats)) {
    return null;
  }

  if (!hasValidSessionRecordShape(record)) {
    return null;
  }

  return result as SessionSendResult;
}

function hasValidSessionSendResultCore(result: Record<string, unknown>): boolean {
  return (
    typeof result.stopReason === "string" &&
    typeof result.sessionId === "string" &&
    typeof result.resumed === "boolean"
  );
}

function hasValidPermissionStats(permissionStats: Record<string, unknown>): boolean {
  return ["requested", "approved", "denied", "cancelled"].every(
    (key) => typeof permissionStats[key] === "number",
  );
}

function hasValidSessionRecordShape(record: Record<string, unknown>): boolean {
  return (
    hasStringFields(record, [
      "acpxRecordId",
      "acpSessionId",
      "agentCommand",
      "cwd",
      "createdAt",
      "lastUsedAt",
      "updated_at",
    ]) &&
    Array.isArray(record.messages) &&
    typeof record.lastSeq === "number" &&
    Number.isInteger(record.lastSeq) &&
    !!record.eventLog &&
    typeof record.eventLog === "object"
  );
}

function hasStringFields(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof record[key] === "string");
}

export function parseQueueOwnerMessage(raw: unknown): QueueOwnerMessage | null {
  const message = asRecord(raw);
  if (!message || typeof message.type !== "string" || typeof message.requestId !== "string") {
    return null;
  }
  const ownerGeneration = parseOwnerGeneration(message.ownerGeneration);
  if (ownerGeneration === null) {
    return null;
  }

  return parseTypedQueueOwnerMessage(message as TypedQueueOwnerRecord, {
    requestId: message.requestId,
    ownerGeneration,
  });
}

type QueueOwnerMessageContext = {
  requestId: string;
  ownerGeneration: number | undefined;
};

type TypedQueueOwnerRecord = Record<string, unknown> & { type: string };

function parseTypedQueueOwnerMessage(
  message: TypedQueueOwnerRecord,
  context: QueueOwnerMessageContext,
): QueueOwnerMessage | null {
  const parser = queueOwnerMessageParser(message.type);
  return parser ? parser(message, context) : null;
}

type QueueOwnerMessageParser = (
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
) => QueueOwnerMessage | null;

const QUEUE_OWNER_MESSAGE_PARSERS: Record<string, QueueOwnerMessageParser> = {
  accepted: (_message, context) => ({ type: "accepted", ...context }),
  event: parseEventOwnerMessage,
  permission_escalation: parsePermissionEscalationOwnerMessage,
  result: parseResultOwnerMessage,
  cancel_result: (message, context) =>
    parseBooleanResultOwnerMessage(message, context, "cancel_result", "cancelled"),
  close_session_result: (message, context) =>
    parseBooleanResultOwnerMessage(message, context, "close_session_result", "closed"),
  query_active_turn_result: (message, context) => {
    if (typeof message.active !== "boolean") {
      return null;
    }
    return { type: "query_active_turn_result", ...context, active: message.active };
  },
  query_background_tasks_result: parseBackgroundTasksResultOwnerMessage,
  set_mode_result: (message, context) =>
    parseStringResultOwnerMessage(message, context, "set_mode_result", "modeId"),
  set_model_result: (message, context) =>
    parseStringResultOwnerMessage(message, context, "set_model_result", "modelId"),
  set_config_option_result: parseSetConfigOptionOwnerMessage,
  set_depth_result: parseSetDepthResultOwnerMessage,
  drain_deliveries_result: parseDrainResultOwnerMessage,
  schedule_close_result: parseScheduleCloseResultOwnerMessage,
  bind_settings_result: parseBindSettingsResultOwnerMessage,
  session_jobs_result: parseSessionJobsResultOwnerMessage,
  error: parseErrorOwnerMessage,
};

function queueOwnerMessageParser(type: string): QueueOwnerMessageParser | undefined {
  return Object.hasOwn(QUEUE_OWNER_MESSAGE_PARSERS, type)
    ? QUEUE_OWNER_MESSAGE_PARSERS[type]
    : undefined;
}

function parseBindSettingsResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerBindSettingsResultMessage | null {
  if (message.bound !== "now" && message.bound !== "turn-end") {
    return null;
  }
  const backgroundTasks = asRecord(message.backgroundTasks);
  return {
    type: "bind_settings_result",
    ...context,
    bound: message.bound,
    ...(backgroundTasks ? { backgroundTasks } : {}),
  };
}

function parseScheduleCloseResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerScheduleCloseResultMessage | null {
  if (typeof message.scheduled !== "boolean" || typeof message.activeTurn !== "boolean") {
    return null;
  }
  return {
    type: "schedule_close_result",
    ...context,
    scheduled: message.scheduled,
    activeTurn: message.activeTurn,
  };
}

const BACKGROUND_TASK_SOURCES: ReadonlySet<string> = new Set(["adapter", "derived", "none"]);

function parseLiveBackgroundTask(value: unknown): LiveBackgroundTask | undefined {
  const task = asRecord(value);
  if (
    !task ||
    typeof task.taskId !== "string" ||
    task.taskId.length === 0 ||
    typeof task.taskType !== "string" ||
    typeof task.description !== "string"
  ) {
    return undefined;
  }
  return {
    taskId: task.taskId,
    taskType: task.taskType,
    description: task.description,
    ...(typeof task.startedAt === "string" ? { startedAt: task.startedAt } : {}),
    ...(typeof task.toolName === "string" ? { toolName: task.toolName } : {}),
  };
}

function parseMonitorCommands(value: unknown): Array<{ taskId: string; command: string }> {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry) => {
    const record = asRecord(entry);
    return typeof record?.taskId === "string" && typeof record.command === "string"
      ? [{ taskId: record.taskId, command: record.command }]
      : [];
  });
}

function parseBackgroundTasksResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerBackgroundTasksResultMessage | null {
  if (
    typeof message.source !== "string" ||
    !BACKGROUND_TASK_SOURCES.has(message.source) ||
    !Array.isArray(message.tasks)
  ) {
    return null;
  }
  const tasks = message.tasks.map(parseLiveBackgroundTask);
  if (tasks.some((task) => task === undefined)) {
    return null;
  }
  return {
    type: "query_background_tasks_result",
    ...context,
    source: message.source as BackgroundTaskSource,
    tasks: tasks as LiveBackgroundTask[],
    // An owner built before v3 sends none: its Monitors are then unprovable from the closer side,
    // which loses coverage, never correctness.
    monitorCommands: parseMonitorCommands(message.monitorCommands),
  };
}

function parseEventOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerEventMessage | null {
  if (!isAcpJsonRpcMessage(message.message)) {
    return null;
  }
  return { type: "event", ...context, message: message.message };
}

function parsePermissionEscalationOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerPermissionEscalationMessage | null {
  if (!isPermissionEscalationEvent(message.event)) {
    return null;
  }
  return { type: "permission_escalation", ...context, event: message.event };
}

function parseResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerResultMessage | null {
  const result = parseSessionSendResult(message.result);
  if (!result) {
    return null;
  }
  return { type: "result", ...context, result };
}

function parseBooleanResultOwnerMessage<TType extends "cancel_result" | "close_session_result">(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
  type: TType,
  field: "cancelled" | "closed",
): Extract<QueueOwnerMessage, { type: TType }> | null {
  if (typeof message[field] !== "boolean") {
    return null;
  }
  return { type, ...context, [field]: message[field] } as Extract<
    QueueOwnerMessage,
    { type: TType }
  >;
}

function parseStringResultOwnerMessage<TType extends "set_mode_result" | "set_model_result">(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
  type: TType,
  field: "modeId" | "modelId",
): Extract<QueueOwnerMessage, { type: TType }> | null {
  if (typeof message[field] !== "string") {
    return null;
  }
  return { type, ...context, [field]: message[field] } as Extract<
    QueueOwnerMessage,
    { type: TType }
  >;
}

function parseSetConfigOptionOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerSetConfigOptionResultMessage | null {
  const response = asRecord(message.response);
  if (!response || !Array.isArray(response.configOptions)) {
    return null;
  }
  return {
    type: "set_config_option_result",
    ...context,
    response: response as SetSessionConfigOptionResponse,
  };
}

/**
 * brick a3c65f0f (TE red) — the owner's answer to a live depth change.
 *
 * ⚠️ THIS PARSER AND THE OWNER'S EMITTER ARE ONE CHANGE, BY CONSTRUCTION: the
 * emitter lives in `ipc-server.ts`'s `set_depth` branch and builds its payload
 * from `controlHandlers.setDepth` — the SAME shape this parser validates. The
 * first deploy shipped the emitter WITHOUT this parser, and the client-side
 * parse then failed every reply as malformed (`-32603 "Queue owner sent
 * malformed message"`) on exactly the normally-used case — a live owner — while
 * every socket-level test stayed green, because those assert the bytes the
 * OWNER writes, not the bytes the CLIENT can read. If you touch the payload
 * shape, touch both ends in the same commit.
 *
 * `kind` + `requested` are the required core (every DepthProjection carries
 * them); `value` / `appliedId` / `reason` are carried through only when string —
 * a projection that sent nothing legitimately omits them.
 */
function parseSetDepthResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerSetDepthResultMessage | null {
  const projection = asRecord(message.projection);
  if (
    !projection ||
    typeof projection.kind !== "string" ||
    typeof projection.requested !== "string"
  ) {
    return null;
  }
  return {
    type: "set_depth_result",
    ...context,
    projection: {
      kind: projection.kind,
      requested: projection.requested,
      ...(typeof projection.value === "string" ? { value: projection.value } : {}),
      ...(typeof projection.appliedId === "string" ? { appliedId: projection.appliedId } : {}),
      ...(typeof projection.reason === "string" ? { reason: projection.reason } : {}),
    },
  };
}

function parseDrainedDeliveries(value: unknown): QueueDrainedDelivery[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const drained: QueueDrainedDelivery[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record || typeof record.requestId !== "string") {
      return null;
    }
    drained.push({
      requestId: record.requestId,
      ...(typeof record.messageId === "string" ? { messageId: record.messageId } : {}),
    });
  }
  return drained;
}

function parseDrainResultOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerDrainResultMessage | null {
  const undelivered = parseDrainedDeliveries(message.undelivered);
  if (
    undelivered === null ||
    typeof message.drained !== "number" ||
    !Number.isInteger(message.drained) ||
    typeof message.turnSettled !== "boolean" ||
    typeof message.activeTurnAtEntry !== "boolean"
  ) {
    return null;
  }
  return {
    type: "drain_deliveries_result",
    ...context,
    drained: message.drained,
    undelivered,
    turnSettled: message.turnSettled,
    activeTurnAtEntry: message.activeTurnAtEntry,
    ...parseDrainTaskCheck(message),
  };
}

function parseDrainTaskCheck(
  message: Record<string, unknown>,
): Pick<QueueOwnerDrainResultMessage, "taskCheck" | "tasks"> {
  if (message.taskCheck !== "passed" && message.taskCheck !== "refused") {
    return {};
  }
  const tasks = Array.isArray(message.tasks)
    ? message.tasks.map(parseLiveBackgroundTask).filter((task) => task !== undefined)
    : [];
  return { taskCheck: message.taskCheck, tasks };
}

function parseErrorOwnerMessage(
  message: Record<string, unknown>,
  context: QueueOwnerMessageContext,
): QueueOwnerErrorMessage | null {
  if (!isValidOwnerErrorCore(message)) {
    return null;
  }

  const outputAlreadyEmitted =
    typeof message.outputAlreadyEmitted === "boolean" ? message.outputAlreadyEmitted : undefined;
  const effectiveAccount = effectiveAccountMetadataFromValue(message.effectiveAccount);
  const automationCapacityReserved = parseAutomationCapacityReservedDetail(
    message.automationCapacityReserved,
  );
  const codexSubscriptionCap = parseCodexSubscriptionCapDetail(message.codexSubscriptionCap);

  return {
    type: "error",
    ...context,
    code: message.code,
    detailCode: parseNonEmptyString(message.detailCode) ?? undefined,
    origin: message.origin,
    message: message.message,
    retryable: typeof message.retryable === "boolean" ? message.retryable : undefined,
    acp: toAcpErrorPayload(message.acp),
    ...optionalOwnerErrorDetails({
      effectiveAccount,
      automationCapacityReserved,
      codexSubscriptionCap,
      outputAlreadyEmitted,
    }),
  };
}

function optionalOwnerErrorDetails(params: {
  effectiveAccount: EffectiveAccountMetadata | undefined;
  automationCapacityReserved: AutomationCapacityReservedDetail | null | undefined;
  codexSubscriptionCap: CodexSubscriptionCapDetail | null | undefined;
  outputAlreadyEmitted: boolean | undefined;
}): Partial<QueueOwnerErrorMessage> {
  return {
    ...(params.effectiveAccount === undefined ? {} : { effectiveAccount: params.effectiveAccount }),
    ...(params.automationCapacityReserved == null
      ? {}
      : { automationCapacityReserved: params.automationCapacityReserved }),
    ...(params.codexSubscriptionCap == null
      ? {}
      : { codexSubscriptionCap: params.codexSubscriptionCap }),
    ...(params.outputAlreadyEmitted === undefined
      ? {}
      : { outputAlreadyEmitted: params.outputAlreadyEmitted }),
  };
}

function hasReservedCapacityRequiredFields(value: Record<string, unknown>): boolean {
  const strings = [value.accountId, value.accountLabel, value.lastCheckedAt];
  const numbers = [value.weeklyPercentUsed, value.effectiveWeeklyCeiling, value.reservedPercent];
  return (
    value.code === "automation-capacity-reserved" &&
    value.providerSubmitted === false &&
    strings.every((entry) => typeof entry === "string" && entry.length > 0) &&
    numbers.every((entry) => typeof entry === "number" && Number.isFinite(entry))
  );
}

function validNextEligibilitySource(value: unknown): boolean {
  return (
    value === undefined ||
    value === "five-hour-reset" ||
    value === "weekly-reset" ||
    value === "unlock" ||
    value === "policy-change"
  );
}

function parseAutomationCapacityReservedDetail(
  value: unknown,
): AutomationCapacityReservedDetail | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  const detail = asRecord(value);
  if (!detail || !hasReservedCapacityRequiredFields(detail)) {
    return null;
  }
  if (
    !hasOptionalStringFields(detail, [
      "weeklyResetAt",
      "nextAutomationEligibleAt",
      "nextEligibilityAccountId",
      "nextEligibilityAccountLabel",
    ]) ||
    !validNextEligibilitySource(detail.nextEligibilitySource)
  ) {
    return null;
  }
  return detail as AutomationCapacityReservedDetail;
}

function parseCodexSubscriptionCapDetail(
  value: unknown,
): CodexSubscriptionCapDetail | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  const detail = asRecord(value);
  if (!detail || !hasCodexSubscriptionCapRequiredFields(detail)) {
    return null;
  }
  if (!hasCodexSubscriptionCapOptionalFields(detail)) {
    return null;
  }
  return detail as CodexSubscriptionCapDetail;
}

function hasCodexSubscriptionCapRequiredFields(value: Record<string, unknown>): boolean {
  if (value.code !== "codex-subscription-cap" || value.providerSubmitted !== false) {
    return false;
  }
  if (typeof value.weeklyCapPercent !== "number" || !Number.isFinite(value.weeklyCapPercent)) {
    return false;
  }
  return ["at-cap", "stale", "elapsed", "absent", "read-failed"].includes(String(value.status));
}

function hasCodexSubscriptionCapOptionalFields(value: Record<string, unknown>): boolean {
  if (
    value.observedWeeklyPercent !== undefined &&
    (typeof value.observedWeeklyPercent !== "number" ||
      !Number.isFinite(value.observedWeeklyPercent))
  ) {
    return false;
  }
  return (
    value.capturedAt === undefined ||
    (typeof value.capturedAt === "string" && value.capturedAt.length > 0)
  );
}

function isValidOwnerErrorCore(message: Record<string, unknown>): message is Record<
  string,
  unknown
> & {
  code: OutputErrorCode;
  origin: OutputErrorOrigin;
  message: string;
} {
  return (
    typeof message.message === "string" &&
    isOutputErrorCode(message.code) &&
    isOutputErrorOrigin(message.origin) &&
    parseAutomationCapacityReservedDetail(message.automationCapacityReserved) !== null &&
    parseCodexSubscriptionCapDetail(message.codexSubscriptionCap) !== null
  );
}
