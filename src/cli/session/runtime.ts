import os from "node:os";
import path from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { isOsCompatLinkInPlace } from "../../acp/atrium-os.js";
import type { EffectiveAccountMetadata } from "../../acp/auth-env.js";
import type { AcpxBatchMeta, BatchSplitPart } from "../../acp/batch-meta.js";
import { splitCommandLine } from "../../acp/client-process.js";
import { AcpClient, type AcpPromptOptions } from "../../acp/client.js";
import { isCodexAcpCommand } from "../../acp/codex-compat.js";
import { assertControlAgentCommandAllowed } from "../../acp/control-agent-command-guard.js";
import {
  CONTEXT_OVERFLOW,
  formatErrorMessage,
  isCodexContextOverflowReply,
  isContextOverflowError,
  isContextOverflowText,
  isRetryablePromptError,
  normalizeOutputError,
} from "../../acp/error-normalization.js";
import { stampPiTranscriptWatermark } from "../../acp/harness-config-dir.js";
import {
  injectionAbsorbsIntoActiveTurn,
  injectionReturnsTerminalResponse,
  turnWatchdogArming,
} from "../../acp/mid-turn-injection-support.js";
import { assertRequestedModelSupported } from "../../acp/model-support.js";
import { explainTurnError, type RefusalProbeDeps } from "../../acp/openrouter-refusal-reason.js";
import { explainPiTurnError } from "../../acp/pi-turn-error.js";
import { InterruptedError, withInterrupt, withTimeout } from "../../async-control.js";
import { type SubagentTailer, tailClaudeSubagentJsonl } from "../../claude-jsonl.js";
import { effectiveCreateCwd } from "../../config/session-root.js";
import { transcriptCwdHash } from "../../config/subscription-transcript.js";
import {
  AllSubscriptionsExhaustedError,
  AutomationCapacityReservedError,
  CodexSubscriptionCapError,
  BridgeAuthGatedError,
  FableShareExhaustedError,
  isModelFloorUnmetError,
  ConversationNotOpenedError,
  isSessionResumeRequiredError,
  PermissionPromptUnavailableError,
  CodexStartRefusedError,
  PiSessionStoreUnwritableError,
  SessionClosedError,
  SessionCwdMissingError,
  SessionMaterialisationError,
  AgentCommandRefusedError,
} from "../../errors.js";
import {
  attemptFailoverAndRetry,
  classifyFailover,
  enforceAutomationWeeklyCeilingBeforeTurn,
  enforceModelFloorBeforeTurn,
  enforceSubscriptionLockBeforeTurn,
  failoverEnabled,
  failoverEnabledForRecord,
  isSubscriptionLockBlockError,
  selectSubscriptionBeforeTurn,
  stampLastTurnSubscription,
} from "../../runtime/engine/failover.js";
import { execSessionContext, sessionContextFromRecord } from "../../session/session-context.js";
import { assertSessionCwdExists } from "../../session/session-cwd.js";
import { SpawnLedgerError } from "../../spawn-ledger.js";
import {
  forgetMessageAccepted,
  noteMessageAccepted,
  noteMessageCancelled,
} from "../queue/accepted-message-ids.js";
import {
  registerAbsorbedDeliveries,
  unregisterAbsorbedDeliveries,
} from "./absorbed-delivery-registry.js";
export { InterruptedError, TimeoutError } from "../../async-control.js";
import { readFile } from "node:fs/promises";
import { isFableModel } from "../../config/subscription-usage.js";
import { formatPerfMetric, measurePerf, startPerfTimer } from "../../perf-metrics.js";
import { refuseFlowDirectSendOutsideItsPod } from "../../pod/direct-send-guard.js";
import { textPrompt } from "../../prompt-content.js";
import { admitCodexSubscriptionTurn } from "../../runtime/engine/codex-subscription-cap.js";
import {
  bindDefaultAccountToSessionOptionsAsync,
  bindRecordToDefaultAccount,
} from "../../runtime/engine/default-account-binding.js";
import {
  applyConversation,
  applyLifecycleSnapshotToRecord,
} from "../../runtime/engine/lifecycle.js";
import {
  runPromptTurn,
  steeredFromMeta,
  turnErrorFromMeta,
  withdrawnFromMeta,
} from "../../runtime/engine/prompt-turn.js";
import { connectAndLoadSession } from "../../runtime/engine/reconnect.js";
import {
  mergeSessionOptions,
  sessionOptionsFromRecord,
  type SessionAgentOptions,
} from "../../runtime/engine/session-options.js";
import { stampLastCompleteTurnEnd } from "../../session/complete-turn.js";
import { applyExecReasoningEffort } from "../../session/config-option-application.js";
import {
  ContextAlarmDetector,
  contextFillFromState,
  readSeatContextAlarmLevel,
  registerContextAlarmDetector,
} from "../../session/context-alarm-detector.js";
import {
  agentTextAfterPrompt,
  cloneSessionAcpxState,
  cloneSessionConversation,
  hasUserMessageId,
  lastUserMessageWithId,
  recordClientOperation as recordConversationClientOperation,
  recordPromptSubmission,
  recordSessionUpdate as recordConversationSessionUpdate,
  stampSteerBoundaryUuid,
  trimConversationForRuntime,
} from "../../session/conversation-model.js";
import {
  codexDefaultSource,
  requestedTurnModel,
  withDefaultModelForNewSession,
} from "../../session/default-model.js";
import { CONSUMED_BEFORE_CUT, ConsumptionTracker } from "../../session/delivery-consumption.js";
import {
  buildDeliveryEvent,
  cancelledDeliveryError,
  deliveryTerminalWarning,
  hasCompletedDeliveryFor,
  type DeliveryEventError,
  type DeliveryPhase,
  type DeliveryRecoveredBy,
  type DeliveryStopReason,
} from "../../session/delivery-events.js";
import { defaultSessionEventLog } from "../../session/event-log.js";
import {
  CLAUDE_PROMPT_LIFECYCLE_METHOD,
  listSessionEvents,
  SessionEventWriter,
  TURN_WATCHDOG_EVENT_METHOD,
} from "../../session/events.js";
import { markForkCompactionDue } from "../../session/fork-compaction.js";
import { LiveSessionCheckpoint } from "../../session/live-checkpoint.js";
import { copyLoggedMessageCount } from "../../session/messages-log-bookkeeping.js";
import {
  mergeLatestDurableAcpxPreferences,
  setCurrentModelId,
  setDesiredModelId,
  setDesiredModelSource,
} from "../../session/mode-preference.js";
import {
  advertisedAfterModelApply,
  applyRequestedModelIfAdvertised,
  modelServedOutOfBand,
} from "../../session/model-application.js";
import { enforceModelFloorPostServe } from "../../session/model-floor-enforce.js";
import {
  captureServedState,
  turnStartPins,
  type TurnStartPins,
} from "../../session/model-floor.js";
import { guardServedModel, stampModelGuardBreadcrumb } from "../../session/model-guard.js";
import { reportOperatorDiagnostic } from "../../session/operator-diagnostic.js";
import {
  ownerOptionsToInput,
  persistSessionOwnerOptions,
  resolveSessionOwnerOptions,
} from "../../session/owner-options.js";
import {
  isTerminalTurnError,
  mirrorTerminalTurnErrorToMessages,
  persistTerminalTurnError,
} from "../../session/persist-terminal-error.js";
import {
  absolutePath,
  isoNow,
  mintSeatRowBestEffort,
  readPersistedLifecycle,
  resolveSessionRecord,
  seatBrickLinkFromRef,
  sessionBaseDir,
  writeSessionRecord,
  writeSessionRecordAtBoundary,
  type PersistedSessionLifecycle,
} from "../../session/persistence.js";
import {
  armRecordPersistNotice,
  isRecordPersistError,
  markRecordPersistAuthority,
} from "../../session/persistence/persist-health.js";
import { refreshSeatNameTurnFlag } from "../../session/seat-display-name.js";
import { withoutSettingsFlags } from "../../session/settings-binding.js";
import { stoppedBeforeStart } from "../../session/stopped-messages.js";
import {
  SESSION_RECORD_SCHEMA,
  type AcpJsonRpcMessage,
  type AcpMessageDirection,
  type AutomationCapacityReservedDetail,
  type CodexSubscriptionCapDetail,
  type AuthPolicy,
  type McpServer,
  type NonInteractivePermissionPolicy,
  type OutputErrorAcpPayload,
  type OutputErrorCode,
  type OutputErrorOrigin,
  type OutputFormatter,
  type PermissionEscalationEvent,
  type PermissionPolicy,
  type PromptInput,
  type RunPromptResult,
  type SessionAcpxState,
  SessionRecord,
  type SessionNotification,
  SessionSendResult,
  SubagentRef,
} from "../../types.js";
import {
  ABSORBED_TURN_NEVER_ENDED_MESSAGE,
  SESSION_CLOSED_TURN_CANCELLED_DETAIL_CODE,
  SESSION_CLOSED_TURN_CANCELLED_MESSAGE,
  QUEUE_TURN_START_FAILED_DETAIL_CODE,
  QUEUE_TURN_START_FAILED_MESSAGE,
  SESSION_CLOSED_UNDELIVERED_DETAIL_CODE,
  SESSION_CLOSED_UNDELIVERED_MESSAGE,
  TURN_WATCHDOG_CANCELLED_DETAIL_CODE,
  TURN_WATCHDOG_CANCELLED_MESSAGE,
  DELIVERED_AT_CLOSE,
  closeDrainTerminal,
  consumedCutNote,
} from "../queue/delivery-terminals.js";
import {
  appendDeliveryStreamEventSync,
  appendRefusedStreamEventSync,
  type QueueOwnerMessage,
  type QueueTask,
  waitMs,
} from "../queue/ipc.js";
import {
  claimMainTurnDeliveryTerminal,
  type OpenMainTurnDelivery,
  registerOpenMainTurnDelivery,
  unregisterOpenMainTurnDelivery,
} from "../queue/main-turn-delivery.js";
import { type QueueOwnerActiveSessionController } from "../queue/owner-turn-controller.js";
import { isSessionCloseDrainActive } from "../queue/session-close-intent.js";
import { buildBatchPrompt } from "./batch-envelope.js";
import type { RunOnceOptions, SessionSendOptions } from "./contracts.js";
import { refuseWakeWhilePodNotGone } from "./pod-wake-guard.js";
import { createSubagentBoundaryWriteEnqueuer } from "./subagent-boundary-write.js";
import {
  finishSubagent,
  type FinishingSubagent,
  settleFinishingSubagents,
} from "./subagent-finish.js";
import { stopLineMessage, stopLineUpdate } from "./workbench-stop.js";

/**
 * `adapterConfigDir` is the config dir of the adapter serving the session
 * (`AcpClient.claudeConfigDir`). This process's own env is not that: an owner in
 * an agent pod has no CLAUDE_CONFIG_DIR while its Claude runs on a
 * subscription dir, and every sub-agent record stayed empty (brick 99464f8c).
 */
function claudeSubagentDir(
  adapterConfigDir: string | undefined,
  cwd: string,
  acpSessionId: string,
): string {
  const configDir =
    adapterConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
  // transcriptCwdHash is the single source of truth for the projects/<cwdHash>
  // layout (shared with subscription-transcript.ts's JSONL portability).
  //
  // ⚠️ NO legacy-slug fallback here, unlike the transcript JSONL lookups — and
  // that asymmetry is deliberate, not an oversight. This `subagents/` tree is
  // written by CLAUDE CODE and only ever read by acpx, so it has only ever
  // existed under the primary slug; a legacy probe would be dead code that
  // outlives the fallback it imitates. The JSONL lookups need the fallback
  // because acpx itself WROTE those files, under the wrong name (brick://ae715773).
  return path.join(configDir, "projects", transcriptCwdHash(cwd), acpSessionId, "subagents");
}

const INTERRUPT_CANCEL_WAIT_MS = 2_500;

type RunSessionPromptOptions = Omit<
  SessionSendOptions,
  "batch" | "errorEmissionPolicy" | "maxQueueDepth" | "sessionId" | "ttlMs" | "waitForCompletion"
> & {
  sessionRecordId: string;
  requestId?: string;
  /** See `QueueTask.bareCommand`. */
  bareCommand?: true;
  // brick://4d517be2: suppress proactive subscription selection on a failover-retry
  // re-entry — the failover loop is already selecting reactively; a second proactive
  // switch could fight its just-picked sibling. Set only on the retry runTurn closure.
  skipProactiveSelection?: boolean;
  // brick://3356183e: background tasks live on the queue owner's adapter. Proactive
  // selection defers a switch while it is non-zero (the switch would kill them).
  liveBackgroundTaskCount?: () => number;
  onClientAvailable?: (controller: ActiveSessionController) => void;
  onClientClosed?: () => void;
  // brick be6af6a4: after a person's Stop, holds this turn's end until the command the agent waited for in
  // its workbench has ended (bounded). Returns acpx's own lines to write before the idle marker.
  settleStoppedCommands?: () => Promise<string[]>;
  // brick 492f77e6: a Stop reached the owner while this turn was starting, before its prompt was sent.
  stopPending?: () => boolean;
  // brick 492f77e6: cancels the running turn exactly as atrium's Stop command does.
  cancelByStop?: () => Promise<boolean>;
  onPromptActive?: () => Promise<void> | void;
  // Called with a handler once the ACP prompt is in-flight; the handler
  // accepts ONE submission (a single task or a whole batch — UMQ §5.3: one injected prompt) and
  // concurrently calls client.prompt() for it so the agent sees the new message mid-turn via the
  // Pushable input. Pass undefined to clear the handler after the turn ends.
  setMidTurnHandler?: (handler: ((injected: QueueTask[]) => void) | undefined) => void;
  // UMQ §5.3 — the queue owner's batch: this turn's members, in delivery order (`prompt`,
  // `messageId`, `requestId` above are its head's). Mutable: gather appends to it (§5.2).
  batch?: QueueTask[];
  // UMQ §22.1 — set on a part of a batch split for context size: its place in the original batch.
  split?: BatchSplitPart;
  // UMQ §5.2 — what reached the capture buffer while the adapter connected, taken ONCE, at the
  // first prompt send of the turn, to join its ONE prompt.
  takeGatheredTasks?: () => QueueTask[];
  // brick a0182aed — a task carrying a message id ALREADY IN FLIGHT in this turn (a main member, or a
  // copy injected earlier) is not sent again: the owner keeps it in custody and requeues it when the turn
  // ends, where the message-id dedup settles it against the first copy's outcome (done → `deduplicated`;
  // a failed first copy → this one is the re-drive). Absent (no queue owner): no deferral.
  deferUntilTurnEnds?: (tasks: QueueTask[]) => void;
  // brick://b8e251eb: set on entering the region whose catch writes this
  // delivery's terminal itself. Still false on failure means NOTHING reached the
  // model and NO terminal was written — the queue owner then writes one.
  turnStart?: TurnStartProgress;
  // brick://7531ef5c: the queue owner's shared client, whose previous turn must
  // be ended before THIS turn starts — whether this turn runs on that client or
  // on a fresh one (subscription switch, failover).
  previousTurnClient?: AcpClient;
  // brick 901ecf75: set by the queue owner. An injected prompt the adapter rejects with a
  // failover-classified error (a subscription limit) is handed back here when the turn ends — in
  // arrival order, its delivery still OPEN — instead of being terminalized `failed`.
  onInjectedFailoverPending?: (deferred: DeferredInjectedPrompt[]) => void;
  // brick 901ecf75: set on the retry turn of such a deferred message (`HeldDeliveryTerminal`).
  heldDeliveryTerminal?: HeldDeliveryTerminal;
};

type TurnStartProgress = { turnOwnsTerminal: boolean };

// brick 901ecf75 — an injected prompt rejected by a subscription limit mid-turn. The Claude adapter
// had already handed the turn over to it (the turn's own prompt resolved `end_turn`), so the turn
// itself "succeeded" and the main-turn failover never ran: the session's work just stopped. The
// queue owner re-runs the message on a sibling subscription once the turn has drained
// (`settleDeferredInjectedPrompts`); only that retry settles the delivery's terminal.
type DeferredInjectedPrompt = {
  /** One submission: a single injected task, or a batch injected as one prompt (UMQ §5.3). */
  tasks: QueueTask[];
  error: unknown;
  /** The session's subscription when the prompt failed. A different one at retry time means the session already moved. */
  failedOnSelection: string | undefined;
};

// brick 901ecf75 — the retry turn of a deferred injected message. Its delivery terminal belongs to
// the failover driver until the retry settles, so a failover-classified failure writes NONE: a
// `failed` followed by the next sibling's `done` would let acpx-ui re-drive a limit-failed message
// the retry already delivered. `written` reports whether a turn wrote the terminal after all.
// brick 744f5d4e — every MAIN turn of the queue owner carries one too (`runQueuedTurnPart`), shared by
// the turn and each failover retry of it, so a chain writes ONE terminal per member.
type HeldDeliveryTerminal = {
  written: boolean;
  /** brick 744f5d4e — the first `failed` a turn of the chain held back, exactly as it would have written it. */
  suppressed?: DeliveryEventError;
  /** brick 744f5d4e — failover took the chain (`runQueuedTaskFailover` found it eligible). */
  failoverRan?: boolean;
};

/**
 * UMQ §22.1 — a batch turn of N >= 2 members failed because the recipient's context could not hold
 * it. No member got a terminal from that attempt: the queue owner splits the batch (older half
 * first) and each member's one terminal comes from the turn that finally carries it.
 */
export class BatchContextOverflowError extends Error {
  readonly members: number;
  constructor(cause: unknown, members: number) {
    super(formatErrorMessage(cause), { cause });
    this.name = "BatchContextOverflowError";
    this.members = members;
  }
}

function selectedSubscriptionOf(record: SessionRecord): string | undefined {
  const sessionOptions = record.acpx?.session_options;
  return sessionOptions?.profile?.trim() || sessionOptions?.subscription?.trim() || undefined;
}

type ActiveSessionController = QueueOwnerActiveSessionController;

class QueueTaskOutputFormatter implements OutputFormatter {
  private readonly requestId: string;
  private readonly send: (message: QueueOwnerMessage) => void;

  constructor(task: QueueTask) {
    this.requestId = task.requestId;
    this.send = task.send;
  }

  setContext(_context: { sessionId: string }): void {}

  onAcpMessage(message: AcpJsonRpcMessage): void {
    this.send({
      type: "event",
      requestId: this.requestId,
      message,
    });
  }

  onError(params: {
    code: OutputErrorCode;
    detailCode?: string;
    origin?: OutputErrorOrigin;
    message: string;
    retryable?: boolean;
    acp?: OutputErrorAcpPayload;
    automationCapacityReserved?: AutomationCapacityReservedDetail;
    codexSubscriptionCap?: CodexSubscriptionCapDetail;
    timestamp?: string;
  }): void {
    this.send({
      type: "error",
      requestId: this.requestId,
      code: params.code,
      detailCode: params.detailCode,
      origin: params.origin,
      message: params.message,
      retryable: params.retryable,
      acp: params.acp,
      automationCapacityReserved: params.automationCapacityReserved,
      codexSubscriptionCap: params.codexSubscriptionCap,
    });
  }

  onPermissionEscalation(event: PermissionEscalationEvent): void {
    this.send({
      type: "permission_escalation",
      requestId: this.requestId,
      event,
    });
  }

  flush(): void {}
}

const DISCARD_OUTPUT_FORMATTER: OutputFormatter = {
  setContext() {},
  onAcpMessage() {},
  onError() {},
  onPermissionEscalation() {},
  flush() {},
};

function toPromptResult(
  stopReason: RunPromptResult["stopReason"],
  sessionId: string,
  client: AcpClient,
): RunPromptResult {
  return {
    stopReason,
    sessionId,
    permissionStats: client.getPermissionStats(),
  };
}

type DeliveryContext = {
  messageId: string;
  requestId: string;
  /**
   * brick ddd76838 — the global session/update frame count at the moment this
   * delivery's `accepted` event was written. Read back at terminal time to
   * detect a delivery whose ENTIRE window observed zero frames. In-memory
   * only — never serialized; the terminal's `warning` field is the durable
   * residue. `undefined` = no accepted event was seen for this context (the
   * window is unknown and the zero-output detector must stay silent).
   */
  framesAtStart?: number;
};

type AbsorbedInjectedDelivery = {
  context: DeliveryContext;
  task: QueueTask;
  closed: boolean;
  terminalWritten: boolean;
  /** brick e09628a1 — the model consumed it (R-CONSUMED); the owner-exit sweep writes `done` for it. */
  consumed?: boolean;
};

// A tracked (awaited) mid-turn-injected prompt: its promise, its delivery
// context, and whether it has settled — so the C3 drain backstop can write a
// terminal for one still pending when the backstop fires.
type TrackedInjectedDelivery = {
  promise: Promise<void>;
  /** One per member of the injected submission (UMQ §5.3: a batch is one injected prompt). */
  contexts: DeliveryContext[];
  settled: boolean;
};

type PromptStartResult = {
  messageId: string | undefined;
  deduplicated: boolean;
  record?: SessionRecord;
};

// UMQ §5.3 — one member of a turn's ONE prompt: a direct prompt is a batch of one. Each keeps its
// own User row, `accepted`, open main delivery (`main-turn-delivery.ts`) and exactly one terminal.
type TurnMember = {
  task?: QueueTask;
  prompt: PromptInput;
  messageId?: string;
  requestId?: string;
  context: DeliveryContext | undefined;
  open: OpenMainTurnDelivery | undefined;
  /** Its User row's id (its messageId, or the one the row was given). */
  userMessageId?: string;
};

function turnMemberFor(input: {
  task?: QueueTask;
  prompt: PromptInput;
  messageId?: string;
  requestId?: string;
}): TurnMember {
  const context = deliveryContextFor(input);
  return {
    ...input,
    context,
    // brick 570d2570 — the main delivery as the owner's exit paths see it: registered once `accepted` is
    // written, unregistered in the `finally`, and claimed by whichever of `appendDeliveryTerminal` and the
    // owner's close-cut sweep writes its terminal first (`main-turn-delivery.ts`).
    open: context
      ? {
          context: { messageId: context.messageId, requestId: context.requestId },
          terminalClaimed: false,
        }
      : undefined,
  };
}

function turnMemberForTask(task: QueueTask): TurnMember {
  return turnMemberFor({
    task,
    prompt: task.prompt ?? textPrompt(task.message),
    messageId: task.messageId,
    requestId: task.requestId,
  });
}

// One read of the record and (only when needed) one of the event log for every member: the batch
// sibling of `resolveRecordIfPromptAlreadyPersisted`, with the same Defect-B rule per id.
async function resolveAlreadyDeliveredMessageIds(
  sessionRecordId: string,
  messageIds: readonly string[],
): Promise<{ ids: Set<string>; record?: SessionRecord }> {
  const latestRecord = await resolveSessionRecord(sessionRecordId);
  const latestConversation = cloneSessionConversation(latestRecord);
  const persisted = messageIds.filter((id) => hasUserMessageId(latestConversation, id));
  if (persisted.length === 0) {
    return { ids: new Set() };
  }
  const events = await listSessionEvents(latestRecord.acpxRecordId);
  return {
    ids: new Set(persisted.filter((id) => hasCompletedDeliveryFor(events, id))),
    record: latestRecord,
  };
}

function deliveryContextFor(params: {
  messageId?: string;
  requestId?: string;
}): DeliveryContext | undefined {
  if (!params.messageId || !params.requestId) {
    return undefined;
  }
  return {
    messageId: params.messageId,
    requestId: params.requestId,
  };
}

function deliveryKey(context: DeliveryContext): string {
  return `${context.messageId}\0${context.requestId}`;
}

function shouldSkipDeliveryEvent(params: {
  phase: DeliveryPhase;
  terminal: boolean;
  key: string;
  acceptedDeliveryKeys: Set<string>;
  terminalDeliveryKeys: Set<string>;
}): boolean {
  if (params.phase === "accepted" && params.acceptedDeliveryKeys.has(params.key)) {
    return true;
  }
  return params.terminal && params.terminalDeliveryKeys.has(params.key);
}

function markDeliveryEvent(params: {
  phase: DeliveryPhase;
  terminal: boolean;
  key: string;
  acceptedDeliveryKeys: Set<string>;
  terminalDeliveryKeys: Set<string>;
}): void {
  if (params.phase === "accepted") {
    params.acceptedDeliveryKeys.add(params.key);
  }
  if (params.terminal) {
    params.terminalDeliveryKeys.add(params.key);
  }
}

const DELIVERY_STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turns", "cancelled"]);

const EMPTY_PERMISSION_STATS: RunPromptResult["permissionStats"] = {
  requested: 0,
  approved: 0,
  denied: 0,
  cancelled: 0,
};

function toDeliveryStopReason(stopReason: RunPromptResult["stopReason"]): DeliveryStopReason {
  return DELIVERY_STOP_REASONS.has(stopReason) ? (stopReason as DeliveryStopReason) : null;
}

function deliveryPhaseForStopReason(
  stopReason: RunPromptResult["stopReason"],
): Exclude<DeliveryPhase, "accepted"> {
  return stopReason === "cancelled" ? "cancelled" : "done";
}

/**
 * The failure note the delivery terminal carries, or `undefined` for a turn that
 * did not fail.
 *
 * Two rules, and neither is tidiness:
 *
 *  - **A cancelled turn reports nothing** (brick 4ec33f59). `buildDeliveryEvent`
 *    substitutes `EMPTY_DELIVERY_ERROR` whenever `error` is absent, and acpx-ui
 *    treats a NON-EMPTY message as the failure note — so widening this would
 *    stamp "the turn reported an error" onto successful turns app-wide.
 *  - **An unexplained error passes through UNCHANGED** (brick 0095b715). A
 *    token-ceiling refusal reaches the user as the raw provider payload — JSON
 *    inside JSON, newlines escaped, naming no model — so it reads as "acpx is
 *    broken" rather than "this one model cannot serve a turn".
 *    `explainPiTurnError` authors acpx's own account of the causes it actually
 *    understands and keeps the provider's text verbatim beneath it; for anything
 *    else it returns `undefined` and the adapter's own wording survives, because
 *    burying it under acpx boilerplate is the same harm in the other direction.
 */
export async function turnErrorForDeliveryTerminal(
  terminalStopReason: RunPromptResult["stopReason"],
  turnError: string | undefined,
  currentModelId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  deps: RefusalProbeDeps = {},
): Promise<string | undefined> {
  if (terminalStopReason === "cancelled" || turnError === undefined) {
    return undefined;
  }
  // 🔑 FIRST CHECK WINS — Daniel's ruling, 2026-09-09:
  //   "My feeling is that those two error cases are mutually exclusive, so I don't
  //    see the judgment call here anyway. If you think that there is a way that
  //    somehow both can be true — that we have a rate limit error and also are above
  //    the output token limit — then let's do whatever we have checked first and this
  //    error is being outputted."
  // So the two explanations are NOT composed and there is no precedence design to
  // maintain: whichever check runs first and CLAIMS the error produces the message.
  //
  // ⚠️ NEITHER EXPLANATION MAY BE DROPPED — that is the failure mode this seam
  // invites. Both arrived here as a merge conflict (0095b715 vs bb23a7fa) and a
  // resolver that takes one side wholesale silently deletes a user-facing message
  // Daniel asked for by name: "the underlying message must be visible after the last
  // retry failed". `test/pi-max-tokens-cap.test.ts` fails if EITHER stops arriving.
  //
  // Measured, they cannot both match: a ceiling refusal is a 400 quoting two token
  // numbers, while `looksLikeSilentStall` fires only on "timed out"/"timeout". The
  // ordering below is therefore a tie-break that no observed input reaches — which is
  // exactly why it is written down rather than left to whichever call sat first.
  const ceilingExplanation = explainPiTurnError(turnError, currentModelId);
  if (ceilingExplanation !== undefined) {
    return ceilingExplanation;
  }
  // Not a ceiling refusal, so the rate-limit explainer gets its turn. It is TOTAL on
  // strings — it returns `turnError` unchanged when it has nothing better — so an
  // error neither one recognises still reaches the user as the adapter worded it,
  // which is the only account of the failure anyone gets. It probes the network only
  // when `looksLikeSilentStall` matches, so the pass-through costs nothing.
  return await explainTurnError(turnError, currentModelId, env, deps);
}

/**
 * Read the pre-steer transcript tail uuid the bridge stamps on a mid-turn steer
 * ack (`_meta.steerBoundaryUuid`). Used to stamp durable byway-fork provenance
 * onto the steer's User entry (A3).
 */
function readSteerBoundaryUuid(
  meta: { [key: string]: unknown } | null | undefined,
): string | undefined {
  if (!meta || typeof meta !== "object") {
    return undefined;
  }
  const value = (meta as Record<string, unknown>).steerBoundaryUuid;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function deliveryErrorFrom(error: unknown): DeliveryEventError {
  // P1 (brick e9f71106, ruling row (a), sub-HoD decision A 2026-11-28; O-7): the Pi owner refused to start
  // because the box's Pi session store cannot be written. pi was never spawned, so the prompt never reached the
  // model: that is the CONTRACTED turn-start terminal (`turnStartTerminals`, not delivered, resend-safe,
  // definitive, sender told), with the refusal named in its message — atrium shows the sender that message
  // (`senderNotify.ts`: "could not be delivered (<reason>)"). ⚠️ Its own detailCode would be a code atrium has
  // no outcome row for, i.e. "outcome unknown — resending may duplicate it". ⚠️ The SAME terminal at a
  // sleeping session's FIRST WAKE (O-7): there the refusal arrives wrapped in `SessionMaterialisationError`
  // (`reconnect.ts` `connectAndLoadSession`, which also restores the sleeping record — the wrap stays, it is
  // what keeps `wakeRefused` true). ONLY these two wrapped errors are looked through; every other materialisation
  // failure keeps `SESSION_MATERIALISATION_FAILED`. Rows: `test/pi-session-store-fail-closed.test.ts`.
  // `CodexStartRefusedError` (brick c216661f) is the same case for Codex in a pool pod.
  const startRefusal = harnessStartRefusalOf(error);
  if (startRefusal) {
    return {
      code: 0,
      message: `${QUEUE_TURN_START_FAILED_MESSAGE}: ${startRefusal.name}: ${startRefusal.message}`,
      detailCode: QUEUE_TURN_START_FAILED_DETAIL_CODE,
    };
  }
  // Brick dce67687 D4: the recipient could not WRITE ITS RECORD — the in-turn start write, or an injected
  // prompt's User row — so the prompt never reached the model. Same contracted terminal as the refusal
  // above: atrium tells the sender ("could not be delivered … NOT received"), where the plain `failed`
  // with `detailCode: ""` this used to be told nobody. ⚠️ It is the chokepoint's MARK that decides
  // (`persist-health.ts`), never the wording: a plain Error carrying the same text is not a failed write.
  const persistError = recordPersistErrorOf(error);
  if (persistError !== undefined) {
    return {
      code: 0,
      message: `${QUEUE_TURN_START_FAILED_MESSAGE}: ${describeTurnStartError(persistError)}`,
      detailCode: QUEUE_TURN_START_FAILED_DETAIL_CODE,
    };
  }
  const normalized = normalizeOutputError(error, { origin: "runtime" });
  return {
    code: normalized.acp?.code ?? 0,
    message: normalized.message,
    detailCode: normalized.detailCode ?? "",
    ...(normalized.effectiveAccount?.effectiveAccount !== undefined
      ? { effectiveAccount: normalized.effectiveAccount.effectiveAccount }
      : {}),
  };
}

/**
 * Brick dce67687 (HoD call A) — THE END-TO-END LEVER, TEST-ONLY: `ACPX_TEST_PERSIST_POISON_FILE` names a file of
 * record ids (whitespace-separated), re-read at EVERY turn load. A listed session's record is loaded with the
 * 2026-09-08 camelCase key IN MEMORY — the only form the real failure takes (the serializer can never write it to
 * disk), so every write of that turn throws. Unset, unreadable, or not listing this id: a no-op. Delist ⇒ the next
 * turn loads clean and heals. Never set it on a box. Rows: `test/record-persist-failure-cli.test.ts`.
 */
export async function applyTestPersistPoison(
  record: SessionRecord,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const file = env.ACPX_TEST_PERSIST_POISON_FILE;
  if (!file) {
    return;
  }
  const ids = await readFile(file, "utf8").then(
    (text) => text.split(/\s+/),
    (): string[] => [],
  );
  if (ids.includes(record.acpxRecordId)) {
    const poison = { cacheRead: 1 } as unknown as NonNullable<
      SessionAcpxState["cost_units"]
    >[number];
    record.acpx = { ...record.acpx, cost_units: [...(record.acpx?.cost_units ?? []), poison] };
  }
}

/**
 * The error that escaped a locked record write: the error itself, or its `.cause` one level down.
 * ⚠️ Never looked through `SessionMaterialisationError`: a failed wake keeps its own contracted code.
 */
function recordPersistErrorOf(error: unknown): unknown {
  if (isRecordPersistError(error)) {
    return error;
  }
  if (error instanceof SessionMaterialisationError || error === null || typeof error !== "object") {
    return undefined;
  }
  const cause = (error as { cause?: unknown }).cause;
  return isRecordPersistError(cause) ? cause : undefined;
}

/** A harness refused before its spawn: the error itself, or the one a first wake's materialisation wrapped. */
function harnessStartRefusalOf(
  error: unknown,
): PiSessionStoreUnwritableError | CodexStartRefusedError | ConversationNotOpenedError | undefined {
  const refusal = error instanceof SessionMaterialisationError ? error.wrapped : error;
  return refusal instanceof PiSessionStoreUnwritableError ||
    refusal instanceof CodexStartRefusedError ||
    refusal instanceof ConversationNotOpenedError // brick 234fb6c8: the stored conversation stayed shut
    ? refusal
    : undefined;
}

// brick a0182aed (TE F1, F3) — the owner's custody sweep settles a deferred copy of an id as delivered once ANOTHER
// copy of it was `accepted` here; a copy that ended `cancelled` stops a deferred sibling from running (F3); one that
// ended `failed` vouches for nothing (accepted-message-ids.ts).
function trackAcceptedCopy(
  sessionId: string,
  phase: DeliveryPhase,
  context: DeliveryContext,
): void {
  if (phase === "accepted") {
    noteMessageAccepted(sessionId, context.messageId, context.requestId);
  } else if (phase === "cancelled") {
    noteMessageCancelled(sessionId, context.messageId, context.requestId);
  } else if (phase === "failed") {
    forgetMessageAccepted(sessionId, context.messageId, context.requestId);
  }
}

async function resolveRecordIfPromptAlreadyPersisted(
  sessionRecordId: string,
  messageId: string,
): Promise<SessionRecord | undefined> {
  const latestRecord = await resolveSessionRecord(sessionRecordId);
  if (!hasUserMessageId(cloneSessionConversation(latestRecord), messageId)) {
    return undefined;
  }
  // Persistence alone is not proof of delivery: the User row is written at acceptance, just
  // before the prompt goes on the wire (brick 6f461fe4), so a turn that failed after it, or never
  // completed, leaves a row with no reply.
  // Only dedup when a real completion terminal exists for this messageId (Defect B, 182d241f).
  const events = await listSessionEvents(latestRecord.acpxRecordId);
  return hasCompletedDeliveryFor(events, messageId) ? latestRecord : undefined;
}

// The sentinel SessionEventWriter throws once closed (src/session/events.ts).
// C2 keys the standalone-writer fallback on it.
function isClosedEventWriterError(error: unknown): boolean {
  return error instanceof Error && error.message === "SessionEventWriter is closed";
}

async function appendDeduplicatedDeliveryTerminal(
  record: SessionRecord,
  context: DeliveryContext | undefined,
): Promise<void> {
  await appendSettledDeliveryTerminal(record, context, "done", "deduplicated");
}

/** The terminal of a message settled before its turn has a stream writer of its own. */
async function appendSettledDeliveryTerminal(
  record: SessionRecord,
  context: DeliveryContext | undefined,
  phase: "done" | "cancelled",
  stopReason: DeliveryStopReason,
): Promise<void> {
  if (!context) {
    return;
  }
  const eventWriter = await SessionEventWriter.open(record);
  try {
    await eventWriter.appendMessage(
      buildDeliveryEvent({
        messageId: context.messageId,
        requestId: context.requestId,
        phase,
        stopReason,
      }),
    );
  } finally {
    await eventWriter.close({ checkpoint: true });
  }
}

/** brick 492f77e6 — every message of this turn was stopped before its prompt went to the agent. */
class StoppedBeforePromptError extends Error {}

/** brick a0182aed F3 — what a WAITING deferred copy is answered when its sibling copy was cancelled: not run. */
export function cancelledDeferredCopyResult(record: SessionRecord): SessionSendResult {
  return {
    stopReason: "cancelled",
    sessionId: record.acpxRecordId,
    permissionStats: { ...EMPTY_PERMISSION_STATS },
    record,
    resumed: true,
  };
}

function deduplicatedSessionSendResult(record: SessionRecord): SessionSendResult {
  return {
    stopReason: "end_turn",
    sessionId: record.acpxRecordId,
    permissionStats: { ...EMPTY_PERMISSION_STATS },
    record,
    resumed: true,
  };
}

// Drain-backstop default: how long the turn waits for injected prompts to
// settle before finalizing anyway. Generous on purpose (30 min) so a normal
// long injected turn (the incident's was a normal ~10 min turn) is NEVER
// truncated — truncating is the very bug this fix removes. Override via
// ACPX_INJECTED_DRAIN_TIMEOUT_MS; explicit `0` ⇒ unbounded (rely on the
// injected IIFE's error-isolation + rejection-on-owner-death alone).
const DEFAULT_INJECTED_DRAIN_TIMEOUT_MS = 1_800_000;

function resolveInjectedDrainTimeoutMs(): number {
  const raw = process.env.ACPX_INJECTED_DRAIN_TIMEOUT_MS;
  if (raw == null || raw.trim() === "") {
    return DEFAULT_INJECTED_DRAIN_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  // Negative / NaN ⇒ fall back to the generous default rather than disabling
  // the backstop by accident; only an explicit `0` means unbounded.
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INJECTED_DRAIN_TIMEOUT_MS;
  }
  return parsed;
}

export type DrainInjectedPromptsResult = {
  timedOut: boolean;
  /** Injected prompts still unsettled when the backstop fired (0 if it didn't). */
  pending: number;
};

/**
 * Await a set of injected-prompt promises, bounded by a single shared backstop
 * deadline. On `timeoutMs <= 0` the wait is unbounded. On expiry it resolves
 * `{ timedOut: true, pending }` and invokes `onTimeout(pending)` once, leaving
 * the still-pending injected prompts running (they remain error-isolated) so
 * the turn can finalize instead of wedging the queue owner forever.
 *
 * The timer is cleared on normal settle (and `unref`'d while pending) so it can
 * never hold the event loop open. The injected promises never reject (the
 * injection IIFE wraps everything in try/catch/finally), but both settle paths
 * are counted defensively.
 */
export async function drainInjectedPromptsWithBackstop(
  injectedPromises: ReadonlyArray<Promise<void>>,
  timeoutMs: number,
  onTimeout: (pending: number) => void,
): Promise<DrainInjectedPromptsResult> {
  if (injectedPromises.length === 0) {
    return { timedOut: false, pending: 0 };
  }
  const total = injectedPromises.length;
  let settledCount = 0;
  const markSettled = () => {
    settledCount += 1;
  };
  const settleAll = Promise.allSettled(
    injectedPromises.map((promise) => promise.then(markSettled, markSettled)),
  );
  if (timeoutMs <= 0) {
    await settleAll;
    return { timedOut: false, pending: 0 };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
    timer.unref?.();
    void settleAll.then(() => resolve(false));
  });
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  const pending = total - settledCount;
  if (timedOut) {
    onTimeout(pending);
  }
  return { timedOut, pending };
}

// --- C1: turn-completion watchdog (G1; arming reworked by brick a147982f) ---
// The watchdog bounds a main-turn `client.prompt()` await whose response is
// WITHHELD after the adapter's turn has provably ended. What counts as "provably
// ended" is harness-specific (`turnWatchdogArming`):
//
//  - Claude: ONLY a `_claude/promptLifecycle` ext notification whose `promptId`
//    equals the guarded attempt's own `_claude/promptId`. `phase:"sdk_idle"` comes
//    from the adapter's reader when the SDK reports `session_state_changed: idle`
//    while that prompt owns the stream (so it survives a prompt-loop routing hole);
//    `phase:"completing"` comes from the prompt loop just before it returns and
//    carries the end reason.
//  - codex-acp: the `session_info_update` carrying `_meta._codex/lastTurnEndReason`
//    emitted on `turn/completed` (493729fc F1), unchanged.
//
// ⚠️ The Claude `usage_update` carrying `_meta._claude/lastTurnEndReason` does NOT
// arm, and must not be made to "for older adapters". It rides on an SDK `result`,
// which ends ONE model loop, not the ACP prompt: a background Agent re-drives the
// model inside the same prompt after it, the adapter re-stamps it on later results,
// and it carries no prompt identity. The old claim here — that the marker proves the
// turn ended, so long-running work can never be truncated — was false, and the
// watchdog cut live work in at least 34 of 39 Claude firings (brick a147982f
// CONCEPTION §2.3). With today's adapter (no lifecycle signal) the Claude watchdog
// is therefore dormant. `test/turn-watchdog-lifecycle.test.ts` N1/N3 pin this.
const CODEX_TURN_END_MARKER_META_KEY = "_codex/lastTurnEndReason";

const TURN_END_MARKER_UPDATE_TYPES = new Set(["usage_update", "session_info_update"]);

function readCodexTurnEndReason(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object") {
    return undefined;
  }
  const value = (meta as Record<string, unknown>)[CODEX_TURN_END_MARKER_META_KEY];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function codexTurnEndReasonFromNotification(notification: SessionNotification): string | undefined {
  const update = (notification as { update?: unknown }).update as
    | Record<string, unknown>
    | undefined;
  if (!update || !TURN_END_MARKER_UPDATE_TYPES.has(update.sessionUpdate as string)) {
    return undefined;
  }
  return (
    readCodexTurnEndReason((notification as { _meta?: unknown })._meta) ??
    readCodexTurnEndReason(update._meta)
  );
}

type PromptLifecycleSignal = {
  promptId: string;
  phase: "sdk_idle" | "completing";
  lastTurnEndReason?: string;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function promptLifecycleParams(message: AcpJsonRpcMessage): Record<string, unknown> {
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== CLAUDE_PROMPT_LIFECYCLE_METHOD || !params || typeof params !== "object") {
    return {};
  }
  return params as Record<string, unknown>;
}

// A `_claude/promptLifecycle` notification's signal, or `undefined` for any other
// message or a malformed one — which then simply does not arm.
function readPromptLifecycleSignal(message: AcpJsonRpcMessage): PromptLifecycleSignal | undefined {
  const params = promptLifecycleParams(message);
  const promptId = nonEmptyString(params.promptId);
  const phase = params.phase;
  if (promptId === undefined || (phase !== "sdk_idle" && phase !== "completing")) {
    return undefined;
  }
  const lastTurnEndReason = nonEmptyString(params.lastTurnEndReason);
  return { promptId, phase, ...(lastTurnEndReason !== undefined ? { lastTurnEndReason } : {}) };
}

type TurnWatchdogArmedBy = "sdk_idle" | "completing" | "codex_marker";

// Genuine completions the arming signal can report.
const COMPLETION_TURN_END_REASONS = new Set(["end_turn", "max_tokens", "max_turns"]);

export type TurnWatchdogReconciliation =
  // Not the watchdog's doing: report the raw stop reason exactly as before.
  | { kind: "unchanged" }
  // The tier-1 cancel settled a turn that had already ended — nothing arrived after
  // the arming signal. `stopReason` is the signal's reason, or `null` when it carried
  // none (armed by `sdk_idle` alone).
  | { kind: "recovered"; stopReason: DeliveryStopReason }
  // The tier-1 cancel stopped a turn that was still producing output.
  | { kind: "cut" };

/**
 * Q2, made honest (brick a147982f X3). Only a cancel the WATCHDOG sent can be
 * reconciled, and only when no `session/update` arrived after the signal that armed
 * it. A user or owner cancel is never rewritten, whatever marker preceded it — it
 * used to be, whenever any marker had been seen, which reported cut work as
 * `end_turn`.
 */
export function reconcileStopReasonWithMarker(
  rawStopReason: RunPromptResult["stopReason"],
  endMarkerReason: string | undefined,
  watchdog: { watchdogCancelSent: boolean; updatesAfterArm: number },
): TurnWatchdogReconciliation {
  if (rawStopReason !== "cancelled" || !watchdog.watchdogCancelSent) {
    return { kind: "unchanged" };
  }
  if (watchdog.updatesAfterArm > 0) {
    return { kind: "cut" };
  }
  if (endMarkerReason === "cancelled") {
    return { kind: "recovered", stopReason: "cancelled" };
  }
  return {
    kind: "recovered",
    stopReason:
      endMarkerReason !== undefined && COMPLETION_TURN_END_REASONS.has(endMarkerReason)
        ? (endMarkerReason as DeliveryStopReason)
        : null,
  };
}

// The delivery phase of a recovered terminal: `done`, unless the arming signal itself
// said the turn ended cancelled.
function recoveredDeliveryPhase(
  reconciliation: TurnWatchdogReconciliation,
): Exclude<DeliveryPhase, "accepted"> | undefined {
  if (reconciliation.kind !== "recovered") {
    return undefined;
  }
  return reconciliation.stopReason === "cancelled" ? "cancelled" : "done";
}

// brick 570d2570 — a main turn ENDED ON ITS OWN when the terminal its own path will write is `done`: neither a
// cancel nor a watchdog cut. The owner's close-cut sweep never gives such a turn the close's code, even when the
// SIGTERM lands in the awaits between the prompt resolving and that terminal being written — the close did not
// cause how it ended. The same reconciliation `appendMainTurnTerminals` applies, so the two cannot disagree.
function mainTurnEndedOnItsOwn(
  stopReason: RunPromptResult["stopReason"],
  reconciliation: TurnWatchdogReconciliation,
): boolean {
  if (reconciliation.kind === "cut") {
    return false;
  }
  return (
    (recoveredDeliveryPhase(reconciliation) ?? deliveryPhaseForStopReason(stopReason)) === "done"
  );
}

// Tier-2 turn-response timeout: retryable + a stable detailCode the UI (D-lane)
// keys on. `normalizeOutputError` reads `detailCode`/`retryable` straight off the
// error instance.
export class TurnResponseTimeoutError extends Error {
  readonly detailCode = "TURN_RESPONSE_TIMEOUT";
  readonly retryable = true;
  constructor(sessionId: string, totalMs: number) {
    super(
      `Turn response overdue for session ${sessionId}: end-of-turn marker seen but no response after ${totalMs}ms`,
    );
    this.name = "TurnResponseTimeoutError";
  }
}

// Per-tier response-overdue bound (Q1 default 120 s ⇒ ~4 min worst case to a
// tier-2 failure). Override via ACPX_TURN_RESPONSE_TIMEOUT_MS; a non-positive /
// NaN value falls back to the default rather than disabling the watchdog.
const DEFAULT_TURN_RESPONSE_TIMEOUT_MS = 120_000;

function resolveTurnResponseTimeoutMs(): number {
  const raw = process.env.ACPX_TURN_RESPONSE_TIMEOUT_MS;
  if (raw == null || raw.trim() === "") {
    return DEFAULT_TURN_RESPONSE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TURN_RESPONSE_TIMEOUT_MS;
  }
  return parsed;
}

type TurnWatchdogOptions = {
  timeoutMs: number;
  sessionId: string;
  // Tier 1 (nudge): an attributed signal said the adapter's turn ended but the
  // response is overdue — cancel the active prompt so the withheld response/cancel
  // result settles through the adapter's existing cancel path. Whether work was cut
  // is decided afterwards from what arrived since arming
  // (`reconcileStopReasonWithMarker`), never assumed here.
  onTier1: () => void;
  // Tier 2 (bound): still unsettled a second interval later — abandon the turn.
  // Runs just before the guarded turn promise is rejected so late continuations
  // can be suppressed.
  onTier2Abandon: () => void;
  log: (tier: 1 | 2, elapsedMs: number) => void;
};

/**
 * Bounds a main-turn `client.prompt()` await once an arming signal says the
 * adapter's turn ended (`turnWatchdogArming`). Two tiers, each `timeoutMs` apart:
 * tier 1 nudges (cancel), tier 2 rejects the guarded promise with a retryable
 * {@link TurnResponseTimeoutError}. The clock starts at the FIRST
 * {@link noteEndMarker} call and never re-arms; no signal, no timers. That bounds
 * live work only as well as the signal is true, which is why Claude arms on the
 * attributed prompt-lifecycle signal alone.
 */
class TurnWatchdog {
  private endMarkerSeenAt: number | undefined;
  private tier1Timer: ReturnType<typeof setTimeout> | undefined;
  private tier2Timer: ReturnType<typeof setTimeout> | undefined;
  private rejectTurn: ((error: unknown) => void) | undefined;
  private disposed = false;

  constructor(private readonly options: TurnWatchdogOptions) {}

  /** Starts the clock. True only for the call that armed it. */
  noteEndMarker(): boolean {
    if (this.disposed || this.endMarkerSeenAt !== undefined) {
      return false;
    }
    this.endMarkerSeenAt = Date.now();
    const { timeoutMs } = this.options;
    this.tier1Timer = setTimeout(() => {
      this.options.log(1, timeoutMs);
      this.options.onTier1();
    }, timeoutMs);
    this.tier1Timer.unref?.();
    this.tier2Timer = setTimeout(() => {
      this.options.log(2, timeoutMs * 2);
      this.options.onTier2Abandon();
      this.rejectTurn?.(new TurnResponseTimeoutError(this.options.sessionId, timeoutMs * 2));
    }, timeoutMs * 2);
    this.tier2Timer.unref?.();
    return true;
  }

  async guard<T>(turnPromise: Promise<T>): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      this.rejectTurn = reject;
      turnPromise.then(
        (value) => {
          this.dispose();
          resolve(value);
        },
        (error) => {
          this.dispose();
          reject(error);
        },
      );
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.tier1Timer) {
      clearTimeout(this.tier1Timer);
      this.tier1Timer = undefined;
    }
    if (this.tier2Timer) {
      clearTimeout(this.tier2Timer);
      this.tier2Timer = undefined;
    }
    this.rejectTurn = undefined;
  }
}

function attachEffectiveAccountMetadata(
  error: unknown,
  metadata: EffectiveAccountMetadata | undefined,
): unknown {
  if (metadata === undefined || !error || typeof error !== "object") {
    return error;
  }
  const target = error as { effectiveAccountMetadata?: EffectiveAccountMetadata };
  target.effectiveAccountMetadata ??= metadata;
  return error;
}

function requestedModelId(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function advertisedModelsForRecord(record: SessionRecord):
  | {
      currentModelId: string;
      availableModels: Array<{ modelId: string; name: string }>;
    }
  | undefined {
  const availableModels = record.acpx?.available_models;
  if (!Array.isArray(availableModels)) {
    return undefined;
  }
  return {
    currentModelId: record.acpx?.current_model_id ?? "",
    availableModels: availableModels.map((modelId) => ({ modelId, name: modelId })),
  };
}

// brick://5bac5564 Layer B belt (grandfather legacy, HoD Q4): if the pin to serve
// is Fable-family but its provenance says it was NOT explicitly requested, force
// the non-Fable default. Absent provenance = legacy ⇒ NOT forced (a deliberate
// legacy Fable pin is indistinguishable → left alone). Post the resolution-tier
// guard this rarely fires; it defends a Fable pin that slipped through non-explicit.
//
// brick://ab3bf660 (W7-L12): the provenance to judge by is THIS INVOCATION'S
// (`requestedModelSource`, threaded from the merged sessionOptions — "explicit"
// whenever `--model` was on the command line), NOT the record's stored value. The
// record's value describes how the pin arrived AT CREATION, so on a prompt to an
// existing session it is stale by construction: an operator naming `--model fable`
// was judged "inherited" and silently force-redirected to opus. The pair
// (model, modelSource) travels together through mergeSessionOptions, so a
// flagless prompt still falls back to the stored pin AND its stored source, and
// the Fable downgrade keeps applying to every model that arrived IMPLICITLY.
//
// ⚠️ DO NOT "simplify" this back to reading only `record.acpx.session_options
// .model_source`. It looks equivalent — the flagless case reaches the same value
// via the merge — and it is exactly the defect. The W7-L12 (c) test is the guard.
function resolveGuardedApplyModel(
  record: SessionRecord,
  rawRequested: string,
  requestedModelSource: string | undefined,
): { model: string; forced: boolean; blocked?: string } {
  const guarded = guardServedModel({
    requestedModel: rawRequested,
    modelSource: requestedModelSource ?? record.acpx?.session_options?.model_source,
    availableModels: record.acpx?.available_models,
  });
  return { model: guarded.model ?? rawRequested, forced: guarded.forced, blocked: guarded.blocked };
}

// brick://5bac5564 Layer A (M2): current_model_id is adapter-live-synced by
// connectAndLoadSession right before the apply, so the equality skip is normally an
// adapter-live compare. Force-apply (do NOT skip) when the belt rewrote the model,
// or (defensive) when a cold adapter advertises a Fable current under a non-Fable
// pin — never serve a cold config-default Fable for a non-Fable pin.
function shouldSkipModelApply(
  record: SessionRecord,
  requestedModel: string,
  forced: boolean,
): boolean {
  const coldFableMismatch =
    isFableModel(record.acpx?.current_model_id) && !isFableModel(requestedModel);
  return !forced && !coldFableMismatch && record.acpx?.current_model_id === requestedModel;
}

function recordApplyBeltGuardForced(
  record: SessionRecord,
  blocked: string,
  forcedTo: string,
  verbose: boolean | undefined,
): void {
  setDesiredModelSource(record, "guard-forced");
  stampModelGuardBreadcrumb(record, { blocked, forcedTo, source: "apply-belt" });
  if (verbose) {
    process.stderr.write(
      `[acpx] model-guard session=${record.acpxRecordId} apply-belt blocked implicit Fable "${blocked}" → forced ${forcedTo}\n`,
    );
  }
}

/**
 * ⚠️ EXPORTED FOR THE TURN-PATH REGRESSION TEST (brick 007eaac8), and the reason
 * is worth the export. This function is THE prompt path — it runs on every turn,
 * right after `connectForPrompt()` — and it is where a picker-route session broke
 * on its FIRST prompt while create-time tests were green. A create-time green plus
 * a four-route accept/refuse table was 4/4 correct while this was failing, so the
 * only test that could have caught it is one that drives THIS function.
 */
export async function applyPromptModelIfAdvertised(params: {
  client: AcpClient;
  sessionId: string;
  requestedModel: string | undefined;
  /** brick://ab3bf660: provenance of THIS invocation's pin — "explicit" iff
   *  `--model` was on the command line. See resolveGuardedApplyModel. */
  requestedModelSource: string | undefined;
  record: SessionRecord;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<void> {
  const rawRequested = requestedModelId(params.requestedModel);
  if (!rawRequested) {
    return;
  }
  const before = modelPinSnapshot(params.record);
  const guarded = resolveGuardedApplyModel(
    params.record,
    rawRequested,
    params.requestedModelSource,
  );
  const requestedModel = guarded.model;

  const models = advertisedModelsForRecord(params.record);

  // 🛑 SERVED OUT OF BAND — SUPPRESS THE WHOLE ACP-SIDE APPLY (brick 007eaac8).
  //
  // ⚠️ THIS IS THE F-9 FAMILY'S FOURTH MEMBER, AND OMITTING IT WAS A LIVE
  // USER-VISIBLE OUTAGE, not a missing nicety. On claude's OpenRouter picker route
  // the shim serves the slug and the adapter advertises only its own aliases. The
  // CREATE path suppresses the apply (it goes through
  // `applyRequestedModelIfAdvertised`); this path does not go through that
  // dispatcher, so without this branch a picker-route session CREATED cleanly, took
  // the user's first prompt, and failed the turn with "the ACP agent did not
  // advertise that model" — while the picker advertised those rows as selectable.
  // Measured on session cd93c99f (2026-09-07): the shim WAS engaged (its isolated
  // `or-<id>` config dir exists and `current_model_id` carries the slug) and the
  // turn still threw, three lines below.
  //
  // The model is genuinely applied, so the pin is persisted exactly as the
  // `shouldSkipModelApply` arm does — what is skipped is only the wire call and
  // the advertised-models check, both of which are meaningless for a model acpx
  // serves itself.
  if (modelServedOutOfBand(params.client, requestedModel)) {
    setDesiredModelId(params.record, requestedModel);
    setCurrentModelId(params.record, requestedModel);
    persistExplicitPromptModelSource(params.record, params.requestedModelSource);
    await persistChangedModelPin(params.record, before);
    return;
  }

  assertRequestedModelSupported({
    requestedModel,
    models,
    agentCommand: params.record.agentCommand,
    context: "apply",
  });
  if (!models) {
    return;
  }
  if (shouldSkipModelApply(params.record, requestedModel, guarded.forced)) {
    setDesiredModelId(params.record, requestedModel);
    persistExplicitPromptModelSource(params.record, params.requestedModelSource);
    await persistChangedModelPin(params.record, before);
    return;
  }

  await withTimeout(
    params.client.setSessionModel(params.sessionId, requestedModel),
    params.timeoutMs,
  );
  setDesiredModelId(params.record, requestedModel);
  setCurrentModelId(params.record, requestedModel);
  if (guarded.forced && guarded.blocked) {
    recordApplyBeltGuardForced(params.record, guarded.blocked, requestedModel, params.verbose);
  } else {
    persistExplicitPromptModelSource(params.record, params.requestedModelSource);
  }
  await persistChangedModelPin(params.record, before);
}

type ModelPinSnapshot = {
  model: string | undefined;
  source: string | undefined;
  current: string | undefined;
};

function modelPinSnapshot(record: SessionRecord): ModelPinSnapshot {
  return {
    model: record.acpx?.session_options?.model,
    source: record.acpx?.session_options?.model_source,
    current: record.acpx?.current_model_id,
  };
}

/**
 * brick://ab3bf660 (W7-L12): FLUSH a changed pin to disk the moment it is applied.
 *
 * ⚠️ DO NOT DELETE THIS AS A REDUNDANT WRITE — the turn's own checkpoint does NOT
 * save it. `mergeLatestDurableAcpxPreferences` overlays the DISK copy of `model` /
 * `model_source` over the in-flight snapshot (brick://07dd62c9, so an external
 * `set model` beats a stale turn), and the disk copy here is the pre-turn record
 * `recordPromptStart` wrote BEFORE this apply ran. Without this flush the overlay
 * reverts the pin we just applied and the caller silently gets the old model back
 * on the next turn. Measured on the specimen: apply wrote `fable`/`explicit`, the
 * first checkpoint read `opus`/`inherited` off disk and overwrote it.
 *
 * This is the SECOND defect superimposed on brick://732816c8: the apply-belt's own
 * `guard-forced` write was reverted the same way — the record showed
 * `model_source: "inherited"` while its `model_guard` breadcrumb (not a durable-
 * overlay field, so not clobbered) said the belt had forced `opus[1m]`. That
 * surviving breadcrumb is the only reason either defect was visible at all.
 *
 * Writing here makes disk and memory agree, so the overlay becomes a no-op for
 * this turn and keeps winning for genuine external writes. Skipped when nothing
 * changed, so a flagless prompt costs no extra IO.
 */
async function persistChangedModelPin(
  record: SessionRecord,
  before: ModelPinSnapshot,
): Promise<void> {
  const after = modelPinSnapshot(record);
  if (
    after.model === before.model &&
    after.source === before.source &&
    after.current === before.current
  ) {
    return;
  }
  await writeSessionRecordAtBoundary(record);
}

// brick://ab3bf660 (W7-L12): an explicit prompt-time pin must OUTLIVE its turn.
// The record still carries the creation-time provenance ("inherited"), so without
// this the very next turn would read the stale source and the belt would block the
// same pin again — the flag would work once and then silently stop working. Only
// "explicit" is stamped: every other source already lives on the record.
function persistExplicitPromptModelSource(
  record: SessionRecord,
  requestedModelSource: string | undefined,
): void {
  if (requestedModelSource === "explicit") {
    setDesiredModelSource(record, "explicit");
  }
}

function jsonRpcIdKey(value: unknown): string | undefined {
  if (typeof value === "string") {
    return `s:${value}`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return `n:${value}`;
  }
  return undefined;
}

function extractJsonRpcRequestInfo(
  message: AcpJsonRpcMessage,
): { idKey: string; method: string } | undefined {
  const candidate = message as { method?: unknown; id?: unknown };
  if (typeof candidate.method !== "string") {
    return undefined;
  }
  const idKey = jsonRpcIdKey(candidate.id);
  if (!idKey) {
    return undefined;
  }
  return {
    idKey,
    method: candidate.method,
  };
}

function extractJsonRpcResponseInfo(
  message: AcpJsonRpcMessage,
): { idKey: string; hasError: boolean } | undefined {
  const candidate = message as { id?: unknown; error?: unknown; result?: unknown };
  const idKey = jsonRpcIdKey(candidate.id);
  if (!idKey) {
    return undefined;
  }
  const hasError = Object.hasOwn(candidate, "error");
  const hasResult = Object.hasOwn(candidate, "result");
  if (!hasError && !hasResult) {
    return undefined;
  }
  return {
    idKey,
    hasError,
  };
}

const SESSION_RECONNECT_METHODS = new Set(["session/load", "session/resume"]);

function filterRecoverableLoadFallbackOutput(messages: AcpJsonRpcMessage[]): AcpJsonRpcMessage[] {
  const requestMethodById = new Map<string, string>();
  const failedLoadRequestIds = new Set<string>();

  for (const message of messages) {
    const request = extractJsonRpcRequestInfo(message);
    if (request) {
      requestMethodById.set(request.idKey, request.method);
      continue;
    }

    const response = extractJsonRpcResponseInfo(message);
    if (!response || !response.hasError) {
      continue;
    }

    const requestMethod = requestMethodById.get(response.idKey);
    if (requestMethod && SESSION_RECONNECT_METHODS.has(requestMethod)) {
      failedLoadRequestIds.add(response.idKey);
    }
  }

  if (failedLoadRequestIds.size === 0) {
    return messages;
  }

  return messages.filter((message) => {
    const request = extractJsonRpcRequestInfo(message);
    if (
      request &&
      SESSION_RECONNECT_METHODS.has(request.method) &&
      failedLoadRequestIds.has(request.idKey)
    ) {
      return false;
    }

    const response = extractJsonRpcResponseInfo(message);
    if (response && failedLoadRequestIds.has(response.idKey)) {
      return false;
    }

    return true;
  });
}

function emitPromptRetryNotice(params: {
  error: unknown;
  delayMs: number;
  attempt: number;
  maxRetries: number;
  suppressSdkConsoleErrors?: boolean;
}): void {
  if (params.suppressSdkConsoleErrors) {
    return;
  }

  process.stderr.write(
    `[acpx] prompt failed (${formatErrorMessage(params.error)}), retrying in ${params.delayMs}ms ` +
      `(attempt ${params.attempt}/${params.maxRetries})\n`,
  );
}

function emitConnectPerfMetric(startedAt: number, verbose?: boolean): void {
  if (!verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] ${formatPerfMetric("prompt.connect_and_load", Date.now() - startedAt)}\n`,
  );
}

function emitPromptPerfMetric(startedAt: number, verbose?: boolean): void {
  if (!verbose) {
    return;
  }
  process.stderr.write(`[acpx] ${formatPerfMetric("prompt.agent_turn", Date.now() - startedAt)}\n`);
}

function emitPromptHookError(error: unknown, verbose?: boolean): void {
  if (!verbose) {
    return;
  }
  process.stderr.write("[acpx] onPromptActive hook failed: " + formatErrorMessage(error) + "\n");
}

function emitPromptDisconnectNotice(
  snapshot: ReturnType<AcpClient["getAgentLifecycleSnapshot"]>,
  verbose?: boolean,
): void {
  const lastExit = snapshot.lastExit;
  if (!lastExit?.unexpectedDuringPrompt || !verbose) {
    return;
  }
  process.stderr.write(
    "[acpx] agent disconnected during prompt (" +
      lastExit.reason +
      ", exit=" +
      lastExit.exitCode +
      ", signal=" +
      (lastExit.signal ?? "none") +
      ")\n",
  );
}

function shouldRetryRuntimePrompt(
  error: unknown,
  attempt: number,
  maxRetries: number,
  snapshot: ReturnType<AcpClient["getAgentLifecycleSnapshot"]>,
  hasSideEffects: () => boolean,
): boolean {
  if (!shouldRetryPromptAttempt(error, attempt, maxRetries, hasSideEffects)) {
    return false;
  }
  return snapshot.lastExit?.unexpectedDuringPrompt !== true;
}

function shouldRetryPromptAttempt(
  error: unknown,
  attempt: number,
  maxRetries: number,
  hasSideEffects: () => boolean,
): boolean {
  return attempt < maxRetries && !hasSideEffects() && isRetryablePromptError(error);
}

async function waitBeforePromptRetry(
  error: unknown,
  attempt: number,
  maxRetries: number,
  suppressSdkConsoleErrors?: boolean,
): Promise<void> {
  const delayMs = Math.min(1_000 * 2 ** attempt, 10_000);
  emitPromptRetryNotice({
    error,
    delayMs,
    attempt: attempt + 1,
    maxRetries,
    suppressSdkConsoleErrors,
  });
  await waitMs(delayMs);
}

type QueuedTaskRuntimeOptions = Parameters<typeof runQueuedTask>[2] &
  Pick<RunSessionPromptOptions, "onInjectedFailoverPending" | "heldDeliveryTerminal">;

function buildQueuedTaskRunOptions(
  sessionRecordId: string,
  members: QueueTask[],
  options: QueuedTaskRuntimeOptions,
  outputFormatter: OutputFormatter,
  turnStart: TurnStartProgress,
  split?: BatchSplitPart,
): RunSessionPromptOptions {
  // The head's turn options are every member's: `nextBatch` batches only equal ones (§5.2).
  const task = members[0];
  return {
    batch: members,
    ...(split ? { split } : {}),
    takeGatheredTasks: options.takeGatheredTasks,
    deferUntilTurnEnds: options.deferUntilTurnEnds,
    sessionRecordId,
    turnStart,
    previousTurnClient: options.sharedClient,
    mcpServers: options.mcpServers,
    requestId: task.requestId,
    messageId: task.messageId,
    prompt: task.prompt ?? textPrompt(task.message),
    bareCommand: task.bareCommand,
    permissionMode: task.permissionMode,
    resumePolicy: task.resumePolicy,
    nonInteractivePermissions: task.nonInteractivePermissions ?? options.nonInteractivePermissions,
    permissionPolicy: task.permissionPolicy,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    outputFormatter,
    timeoutMs: task.timeoutMs,
    suppressSdkConsoleErrors: task.suppressSdkConsoleErrors ?? options.suppressSdkConsoleErrors,
    verbose: options.verbose,
    promptRetries: task.promptRetries ?? options.promptRetries ?? 0,
    codexSubscriptionCapWeeklyPercent: task.codexSubscriptionCapWeeklyPercent,
    sessionOptions: mergeSessionOptions(task.sessionOptions, options.sessionOptions),
    onClientAvailable: options.onClientAvailable,
    onClientClosed: options.onClientClosed,
    onPromptActive: options.onPromptActive,
    settleStoppedCommands: options.settleStoppedCommands,
    stopPending: options.stopPending,
    cancelByStop: options.cancelByStop,
    // Fork: thread the queue-owner mid-turn-injection hooks through the
    // extracted helper so concurrent in-turn prompts still reach runSessionPrompt.
    onAcpMessage: options.onAcpMessage,
    setMidTurnHandler: options.setMidTurnHandler,
    liveBackgroundTaskCount: options.liveBackgroundTaskCount,
    onInjectedFailoverPending: options.onInjectedFailoverPending,
    heldDeliveryTerminal: options.heldDeliveryTerminal,
    client: options.sharedClient,
  };
}

function sendQueuedTaskResult(task: QueueTask, result: SessionSendResult): void {
  if (!task.waitForCompletion) {
    return;
  }
  task.send({
    type: "result",
    requestId: task.requestId,
    result,
  });
}

// A11 (brick://53437107 §G2b, §12 E13): the acpx-ui Close button flips
// `closed:true` on the record and never touches the queue owner, so a live owner
// still pulls the pending deliver-now task and `runSessionPrompt` refuses it with
// SessionClosedError — deliberately, per brick://8f3aaa73's no-auto-reopen rule.
// That refusal stays. What did not exist was any record of it: `sendQueuedTaskError`
// below returns immediately when there is no waiter, and every inter-agent
// `/message` delivery is `waitForCompletion:false`, so the owner dropped the message
// having written nothing at all. This is the same hole C4/G3 closed for the
// owner-*close* path (ipc-server.ts close()), on the task-refused path.
//
// The wording is load-bearing, not decorative: deployed acpx-ui does not yet know
// the SESSION_CLOSED_UNDELIVERED detail code, and its `isDefinitiveGiveUp`
// (acpx-ui `server/senderNotify.ts`) falls back to a case-insensitive
// `reason.includes('session closed')` substring rule. Drop that substring and the
// sender is never notified — the fix would silently under-deliver. Pinned by the
// classification gate in test/queue-closed-record-terminal.test.ts, which asserts
// the property against the string read back off disk, never against a copy.
//
// A1-A10 rebase: this used to be a SECOND local copy of the text, which is the
// very defect this programme exists to fix — one detail code must not have two
// wordings. It now comes from the single source both the emitters and the
// cross-repo fixture read. The old local copy also opened with
// "session closed before delivery completed", byte-identical to acpx-ui's
// INVENTED fallback (delivery-terminal-fallback.ts) — which would have made an
// owner-WITNESSED terminal indistinguishable from an acpx-ui-INFERRED one by
// prefix, breaking corollary C-3's forensic separability.

function terminalizeDeliveryRefusedByClosedRecord(
  sessionRecordId: string,
  task: QueueTask,
  error: unknown,
): void {
  // Scoped to the `record.closed` refusal only: the other pre-turn refusals
  // (subscription lock, model floor) already call persistTerminalTurnError and
  // mirror into `.messages.ndjson`, so they are not part of this defect.
  if (!(error instanceof SessionClosedError) || task.waitForCompletion || task.terminalWritten) {
    return;
  }
  task.terminalWritten = true;
  // SYNC (A4): an owner-exit-class terminal must not be handed to libuv. This
  // particular write is not structurally losable today — runQueuedTask has one
  // caller and several awaits follow it — but stage 6 (KD-8) widens it, because a
  // UI close will start delegating to `acpx sessions close`, so a closed-record
  // refusal can then coincide with a terminate. Sync is the destination
  // regardless; the cost is a sub-millisecond local append.
  const terminalError = {
    code: 0,
    message: SESSION_CLOSED_UNDELIVERED_MESSAGE,
    detailCode: SESSION_CLOSED_UNDELIVERED_DETAIL_CODE,
  };
  appendDeliveryStreamEventSync(sessionRecordId, task, "failed", terminalError);
  // B3 (RCA b2ca4bd0 §B.6): the line above writes nothing when the task has no
  // messageId, which is every bare CLI `prompt --no-wait` — so this refusal used
  // to leave the record, the stream and the message log all untouched.
  //
  // A CLI prompt to an ALREADY-closed session is now refused synchronously at
  // the enqueue boundary (`sendSession`), before `[queued]` is ever printed,
  // because with `--no-wait` this process is gone by the time we get here and no
  // asynchronous terminal can reach it. What reaches here instead is the
  // RESIDUAL RACE — a record that closed between that check and this pull. That
  // one cannot be prevented from the CLI side, so it is made honest rather than
  // silent: the same error, on the surface a messageId-less task does have.
  //
  // The two writers are mutually exclusive by construction (one requires a
  // messageId, the other requires its absence), so exactly one line is written
  // and `terminalWritten` still means one terminal per task.
  appendRefusedStreamEventSync(sessionRecordId, task, terminalError);
}

function terminalizeDeliveryRefusedByReservedCapacity(
  sessionRecordId: string,
  task: QueueTask,
  error: unknown,
): void {
  // The top-level JSON-RPC terminal is persisted by runSessionPrompt's
  // pre-submit catch and remains the session's structured lastError. A queued
  // no-wait delivery also needs its own correlated terminal, though: there is no
  // socket waiter to receive sendQueuedTaskError, and the UI folds delivery
  // state exclusively by messageId. Mark the task first so owner shutdown cannot
  // append a second terminal for the same delivery.
  if (
    !(
      error instanceof AutomationCapacityReservedError || error instanceof CodexSubscriptionCapError
    ) ||
    !task.messageId ||
    task.terminalWritten
  ) {
    return;
  }
  task.terminalWritten = true;
  appendDeliveryStreamEventSync(sessionRecordId, task, "failed", deliveryErrorFrom(error));
}

function describeTurnStartError(error: unknown): string {
  if (error instanceof SpawnLedgerError) {
    return `SpawnLedgerError ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : formatErrorMessage(error);
}

// brick://b8e251eb — the silent wedge. A no-wait task that fails BEFORE its turn
// starts used to reach `sendQueuedTaskError`, which returns at once without a
// waiter, so the owner closed the task having written nothing: acpx-ui held the
// item `delivering` behind a healthy lease for as long as the owner lived (14 min
// on devbox, 2026-10-05, an outbox-busy). Every failure in that window now
// leaves exactly one DEFINITIVE terminal (QUEUE_TURN_START_FAILED: never reached
// the model, resend-safe, not auto-retried — see the delivery contract fixture)
// and one owner.log line naming the error.
// Scope: the pre-submit refusals (`isPreSubmitTerminalError`) keep the surfacing
// they already have, and the two refusals above already wrote their terminal.
function terminalizeTurnThatNeverStarted(
  sessionRecordId: string,
  task: QueueTask,
  error: unknown,
  turnStart: TurnStartProgress,
): void {
  if (!isUnterminalizedTurnStartFailure(task, error, turnStart)) {
    return;
  }
  task.terminalWritten = true;
  const terminalError: DeliveryEventError = {
    code: 0,
    message: `${QUEUE_TURN_START_FAILED_MESSAGE}: ${describeTurnStartError(error)}`,
    detailCode: QUEUE_TURN_START_FAILED_DETAIL_CODE,
  };
  appendDeliveryStreamEventSync(sessionRecordId, task, "failed", terminalError);
  appendRefusedStreamEventSync(sessionRecordId, task, terminalError);
  // NOT verbose-gated: this line is the whole point. The owner's stderr is its
  // own owner.log fd.
  process.stderr.write(
    `[acpx] queue owner could not start the turn for session ${sessionRecordId} ` +
      `(messageId=${task.messageId ?? "-"} requestId=${task.requestId}): ` +
      `${describeTurnStartError(error)}; wrote a ${terminalError.detailCode} terminal\n`,
  );
}

function isUnterminalizedTurnStartFailure(
  task: QueueTask,
  error: unknown,
  turnStart: TurnStartProgress,
): boolean {
  return !(
    turnStart.turnOwnsTerminal ||
    task.waitForCompletion ||
    task.terminalWritten ||
    error instanceof InterruptedError ||
    isPreSubmitTerminalError(error)
  );
}

function sendQueuedTaskError(task: QueueTask, error: unknown): void {
  if (!task.waitForCompletion) {
    return;
  }
  const normalizedError = normalizeOutputError(error, {
    origin: "runtime",
    detailCode: "QUEUE_RUNTIME_PROMPT_FAILED",
  });
  const alreadyEmitted =
    (error as { outputAlreadyEmitted?: unknown }).outputAlreadyEmitted === true;
  task.send({
    type: "error",
    requestId: task.requestId,
    code: normalizedError.code,
    detailCode: normalizedError.detailCode,
    origin: normalizedError.origin,
    message: normalizedError.message,
    retryable: normalizedError.retryable,
    acp: normalizedError.acp,
    effectiveAccount: normalizedError.effectiveAccount,
    automationCapacityReserved: normalizedError.automationCapacityReserved,
    codexSubscriptionCap: normalizedError.codexSubscriptionCap,
    outputAlreadyEmitted: alreadyEmitted,
  });
}

/**
 * brick://7531ef5c F1 — keep `open` equal to the tool calls that have started and
 * not yet finished: add on `tool_call` (unless it already arrives finished),
 * remove on any `completed`/`failed` status. Updates for an id never seen open
 * are ignored, so a stray late update cannot open a call that never started.
 */
function trackOpenToolCall(open: Set<string>, notification: SessionNotification): void {
  const update = notification.update as {
    sessionUpdate?: unknown;
    toolCallId?: unknown;
    status?: unknown;
  };
  const kind = update.sessionUpdate;
  if (
    (kind !== "tool_call" && kind !== "tool_call_update") ||
    typeof update.toolCallId !== "string"
  ) {
    return;
  }
  if (update.status === "completed" || update.status === "failed") {
    open.delete(update.toolCallId);
  } else if (kind === "tool_call") {
    open.add(update.toolCallId);
  }
}

// How long a still-live previous turn gets to honour `session/cancel` before its
// adapter is stopped outright.
const PREVIOUS_TURN_CANCEL_WAIT_MS = 2_500;

/**
 * brick://7531ef5c — AT MOST ONE LIVE AGENT TURN PER SESSION.
 *
 * The owner's shared client can still be running a turn when the next one
 * starts: an injected prompt the drain backstop gave up on keeps running on the
 * adapter after the turn was finalized. When the next turn re-picked a
 * subscription (sub5→sub8) it spawned a SECOND adapter beside the live one: two
 * agent loops in one session, committing to one worktree (lane A, 2026-10-05).
 *
 * So before a turn starts on a FRESH client (a subscription switch or a
 * failover), a previous turn still live on the shared client is cancelled, and
 * if it does not end, its adapter is stopped. Never two adapters running turns.
 * Loud, because a turn ended this way may have been mid-work. Called from
 * runSessionPrompt only once the new turn is past every refusal.
 */
export async function endPreviousLiveTurn(
  client: AcpClient | undefined,
  nextTurnClient: AcpClient,
  sessionRecordId: string,
): Promise<void> {
  // ⚠️ SAME CLIENT ⇒ DO NOTHING. One adapter cannot run two agent loops:
  // claude-agent-acp QUEUES a new prompt behind the live one, so the old turn
  // finishes and the new message runs after it (te-7531 round 2, baseline
  // 79fe7835 loses nothing). Cancelling there was all cost (B1): the old turn's
  // remaining work never ran, and the adapter's late `cancelled` ending was
  // attributed to the NEW prompt — its delivery `failed` with an empty detail
  // code while the agent then ran it, reply missing from messages.ndjson.
  if (client === undefined || client === nextTurnClient || !client.hasActivePrompt()) {
    return;
  }
  process.stderr.write(
    `[acpx] a previous turn is still live on session ${sessionRecordId}'s adapter; ` +
      `cancelling it before the next turn starts\n`,
  );
  await client.cancelActivePrompt(PREVIOUS_TURN_CANCEL_WAIT_MS);
  if (!client.hasActivePrompt()) {
    return;
  }
  process.stderr.write(
    `[acpx] the previous turn on session ${sessionRecordId} did not end on cancel; ` +
      `stopping its adapter\n`,
  );
  await client.close();
}

// The refusal is a pre-submit terminal (`isPreSubmitTerminalError`): it is persisted as the record's
// turn error, the delivery gets its own SESSION_CWD_MISSING terminal, and the owner is told so it
// releases its (possibly warm) adapter and the session goes cold.
//
// ⚠️ It runs on the record the turn ALREADY loads (`applyQueuedTaskSubscriptionLockPolicy`): one
// synchronous `stat`, no extra read and no extra `await` on the success path. A separate read before
// the turn shifted turn timing enough to raise the overlap rate of the documented outbox race in
// `test/seat-creation-paths.test.ts` (path 3, bricks 6b1e0038 / 7c339fda) on every gate it ran in.
async function refuseTurnWhenSessionCwdMissing(
  record: SessionRecord,
  members: QueueTask[],
  onSessionCwdMissing: (() => void) | undefined,
): Promise<void> {
  await refuseTurnBeforeSubmit(record, members, onSessionCwdMissing, () =>
    assertSessionCwdExists({
      cwd: record.cwd,
      sessionId: record.acpxRecordId,
      agentCommand: record.agentCommand,
    }),
  );
}

// brick d1d9710c (check C6): on a control-role host, a record whose `agent_command` is not a built-in's
// is refused at EVERY turn start, from the record this turn just read, the same way. The owner is told,
// so it EXITS after the turn: a warm owner kept its stale in-memory record, and on the next prompt it
// wrote the bad `agent_command` back over a repaired record. Test: `test/control-global-agents-guard.test.ts`.
async function refuseTurnWhenAgentCommandRefused(
  record: SessionRecord,
  members: QueueTask[],
  onAgentCommandRefused: (() => void) | undefined,
): Promise<void> {
  await refuseTurnBeforeSubmit(record, members, onAgentCommandRefused, () =>
    assertControlAgentCommandAllowed(record.agentCommand, record),
  );
}

async function refuseTurnBeforeSubmit(
  record: SessionRecord,
  members: QueueTask[],
  onRefused: (() => void) | undefined,
  check: () => void,
): Promise<void> {
  try {
    check();
  } catch (error) {
    await persistPreSubmitTerminalError(record, error);
    for (const task of members) {
      if (task.messageId && !task.terminalWritten) {
        task.terminalWritten = true;
        appendDeliveryStreamEventSync(
          record.acpxRecordId,
          task,
          "failed",
          deliveryErrorFrom(error),
        );
      }
    }
    onRefused?.();
    throw error;
  }
}

export async function runQueuedTask(
  sessionRecordId: string,
  members: QueueTask[],
  options: {
    sharedClient?: AcpClient;
    verbose?: boolean;
    mcpServers?: McpServer[];
    nonInteractivePermissions?: NonInteractivePermissionPolicy;
    permissionPolicy?: PermissionPolicy;
    authCredentials?: Record<string, string>;
    authPolicy?: AuthPolicy;
    suppressSdkConsoleErrors?: boolean;
    promptRetries?: number;
    sessionOptions?: SessionAgentOptions;
    onClientAvailable?: (controller: ActiveSessionController) => void;
    onClientClosed?: () => void;
    settleStoppedCommands?: () => Promise<string[]>;
    stopPending?: () => boolean;
    cancelByStop?: () => Promise<boolean>;
    onPromptActive?: () => Promise<void> | void;
    onAcpMessage?: (direction: AcpMessageDirection, message: AcpJsonRpcMessage) => void;
    setMidTurnHandler?: (handler: ((injected: QueueTask[]) => void) | undefined) => void;
    // UMQ §5.2 — the owner's capture buffer, taken once at the turn's first prompt send.
    takeGatheredTasks?: () => QueueTask[];
    // brick a0182aed — a task carrying a message id ALREADY IN FLIGHT in this turn (a main member, or a
    // copy injected earlier) is not sent again: the owner keeps it in custody and requeues it when the turn
    // ends, where the message-id dedup settles it against the first copy's outcome (done → `deduplicated`;
    // a failed first copy → this one is the re-drive). Absent (no queue owner): no deferral.
    deferUntilTurnEnds?: (tasks: QueueTask[]) => void;
    // UMQ §22.1 — the members a context split holds back while their older half runs, put where the
    // owner's close drain and signal sweep can terminalize them (custody, corollary C-1). Returns
    // the release, called before those members run.
    holdSplitCustody?: (tasks: QueueTask[]) => () => void;
    // Failover: signaled after a turn auto-switched the session to a new
    // profile/account. The owner uses it to recycle its stale shared client so
    // subsequent turns cold-spawn on the new transcript anchor.
    onFailoverSwitched?: (newProfileId: string, trigger: AccountSwitchTrigger) => void;
    onLockBlocked?: () => void;
    // brick 45917618 §5.6: the session's folder is gone — release the adapter after this task.
    onSessionCwdMissing?: () => void;
    // brick d1d9710c (C6): the record's agent command is refused here — the owner exits after this task.
    onAgentCommandRefused?: () => void;
    // brick://3356183e: a switch decided BEFORE the turn (lock or selection) asks the
    // owner to replace its shared client with one built from the switched record, and
    // the turn runs on it: no throwaway client closed at turn end, no owner recycle.
    // `undefined` back (or no hook) falls back to a fresh client + recycle.
    // brick 6e27669f: a settings change (`{kind:"settings"}`) asks for the same
    // replacement; `undefined` back keeps the old client and recycles nothing.
    replaceSharedClient?: (reason: SharedClientRebindReason) => Promise<AcpClient | undefined>;
    // brick 6e27669f: whether a record's settings differ from those the owner's
    // shared client was built from (settings-binding.ts).
    /**
     * brick 6e27669f / 7312b7d5 K3.1 — `true`: rebuild the client (the record moved and nothing holds
     * the change back); `"folded"`: the record moved but the client keeps serving — bound without a
     * rebuild, or deferred for live background tasks — so only the spawn-time settings flags are
     * dropped; `false`: nothing moved.
     */
    settingsBindingDiffers?: (
      record: SessionRecord,
    ) => boolean | "folded" | Promise<boolean | "folded">;
    liveBackgroundTaskCount?: () => number;
  },
): Promise<void> {
  // UMQ §5.3 — `members` is the turn's batch (>= 1, delivery order). A waiting caller's task is
  // always a batch of one (`nextBatch`), so only the head can have a caller to answer.
  const head = members[0];
  const outputFormatter = head.waitForCompletion
    ? new QueueTaskOutputFormatter(head)
    : DISCARD_OUTPUT_FORMATTER;
  // brick 901ecf75 — injected prompts a subscription limit rejected during this task's turns. They
  // are re-run once this task's own outcome is settled, before the owner takes its next task.
  const deferredInjected: DeferredInjectedPrompt[] = [];
  const runtimeOptions: QueuedTaskRuntimeOptions = {
    ...options,
    // §5.2 — gather happens ONCE, at the first turn's first prompt send; a retry, a failover
    // re-run or a split part folds nothing more in.
    takeGatheredTasks: oneShot(options.takeGatheredTasks),
    onInjectedFailoverPending: (deferred) => {
      deferredInjected.push(...deferred);
    },
  };
  const deferredState: DeferredInjectedFailoverState = { interrupted: false };

  try {
    const result = await runSplittingOnContextOverflow(
      {
        sessionRecordId,
        runPart: async (part, split) =>
          await runQueuedTurnPart(sessionRecordId, part, runtimeOptions, outputFormatter, split),
        holdCustody: options.holdSplitCustody,
      },
      members,
      undefined,
    );
    sendQueuedTaskResult(head, result);
  } catch (error) {
    if (isSubscriptionLockBlockError(error)) {
      options.onLockBlocked?.();
    }
    sendQueuedTaskError(head, error);
    rememberDeferredFailoverOutcome(deferredState, error);
    if (error instanceof InterruptedError) {
      throw error;
    }
  } finally {
    for (const task of members) {
      task.close();
    }
    await settleDeferredInjectedPrompts(
      sessionRecordId,
      deferredInjected,
      runtimeOptions,
      deferredState,
    );
  }
}

function oneShot<T>(take: (() => T[]) | undefined): (() => T[]) | undefined {
  if (!take) {
    return undefined;
  }
  let open = true;
  return () => {
    if (!open) {
      return [];
    }
    open = false;
    return take();
  };
}

/**
 * ONE turn of the queue owner: `part` is the whole batch, or one part of a batch split for context
 * size. Every member a failure leaves without a terminal gets one here — except on a context
 * overflow of N >= 2 members (`BatchContextOverflowError`), where nothing is written: the splitter
 * re-runs them.
 */
async function runQueuedTurnPart(
  sessionRecordId: string,
  part: QueueTask[],
  options: QueuedTaskRuntimeOptions,
  outputFormatter: OutputFormatter,
  split: BatchSplitPart | undefined,
): Promise<SessionSendResult> {
  const turnStart: TurnStartProgress = { turnOwnsTerminal: false };
  // brick 744f5d4e — this part's delivery terminal belongs to THIS driver across the whole failover
  // chain: the turn and every retry of it hold back a failover-classified `failed`
  // (`appendMainFailedTerminal`), so a message the retry delivers reads `accepted, accepted, done`,
  // never `accepted, failed, accepted, done` — a `failed` atrium could re-drive.
  const held: HeldDeliveryTerminal = { written: false };
  const chainOptions: QueuedTaskRuntimeOptions = { ...options, heldDeliveryTerminal: held };
  try {
    try {
      const lockPolicy = await applyQueuedTaskSubscriptionLockPolicy(
        sessionRecordId,
        chainOptions,
        part,
      );
      return await runSessionPrompt({
        ...buildQueuedTaskRunOptions(
          sessionRecordId,
          part,
          turnRuntimeOptions(chainOptions, lockPolicy),
          outputFormatter,
          turnStart,
          split,
        ),
        ...clientForQueuedTurn(lockPolicy),
      });
    } catch (error) {
      if (error instanceof BatchContextOverflowError) {
        throw error;
      }
      return await runQueuedTaskFailover(
        sessionRecordId,
        part,
        chainOptions,
        outputFormatter,
        error,
        turnStart,
        split,
      );
    }
  } catch (error) {
    if (!(error instanceof BatchContextOverflowError)) {
      for (const task of part) {
        terminalizeDeliveryRefusedByReservedCapacity(sessionRecordId, task, error);
        terminalizeDeliveryRefusedByClosedRecord(sessionRecordId, task, error);
        // After the two above, so a task they already terminalized is skipped here.
        terminalizeTurnThatNeverStarted(sessionRecordId, task, error, turnStart);
      }
      // Last, so every member a writer above terminalized is skipped.
      writeHeldFailedTerminal(sessionRecordId, part, held, error);
    }
    throw error;
  }
}

// brick 744f5d4e — the ONE `failed` of a failover chain no turn of which wrote a terminal. Written only
// when a turn held its `failed` back (`suppressed`): every other failure keeps whatever terminal it got
// before. Its content: the turn's own held-back error if failover never ran (byte-identical to what the
// turn would have written), else the error the chain ended on (`AllSubscriptionsExhaustedError`, a
// lock block, a retry that never started …), its message and detailCode verbatim, its code -32603.
// ⚠️ DO NOT DROP THE `suppressed` GATE to "make sure every failure gets a terminal": a pre-submit refusal
// (`isPreSubmitTerminalError`) deliberately writes none, and this would invent one for it.
function writeHeldFailedTerminal(
  sessionRecordId: string,
  part: QueueTask[],
  held: HeldDeliveryTerminal,
  error: unknown,
): void {
  if (held.written || held.suppressed === undefined) {
    return;
  }
  const terminalError = held.failoverRan ? failoverEndedDeliveryError(error) : held.suppressed;
  for (const task of part) {
    if (task.terminalWritten) {
      continue;
    }
    task.terminalWritten = true;
    appendDeliveryStreamEventSync(sessionRecordId, task, "failed", terminalError);
  }
}

// brick 744f5d4e (HoD decision, 2026-12-13) — a failover-ended main-turn `failed` carries code -32603, for EVERY
// error the chain can end on. Before this fix each of them reached atrium as the refused turn's -32603 limit
// `failed`, and atrium re-queues a failed delivery only on -32603 (acpx-ui `delivery-store.ts` limitFailoverRetry,
// `delivery-runner.ts` isTransientTurnFailure). With it, a true exhaustion behaves there as before: held until the
// reset when its statuses name one, terminal (sender told) when they do not.
// ⚠️ DO NOT "ALIGN" THIS WITH `retryDeferredInjectedPrompt`, which writes `deliveryErrorFrom` as is (code 0 for
// the exhaustion): changing that changes atrium's behaviour for injected messages, which is its own brick.
// Rows: test/injected-limit-failover.test.ts, the exhausted MAIN-turn rows (code -32603 pinned).
function failoverEndedDeliveryError(error: unknown): DeliveryEventError {
  return { ...deliveryErrorFrom(error), code: -32603 };
}

/**
 * UMQ §22.1 (HoD Q3) — deliver the batch whole; ONLY when that turn fails for context size, split
 * it into its older and newer half (an odd member goes to the older half) and run them in that
 * order, recursively. Never pre-emptive. A member already settled (deduplicated) is not re-run.
 */
type SplitRunner = {
  sessionRecordId: string;
  runPart: (part: QueueTask[], split: BatchSplitPart | undefined) => Promise<SessionSendResult>;
  holdCustody?: (tasks: QueueTask[]) => () => void;
};

async function runSplittingOnContextOverflow(
  runner: SplitRunner,
  members: QueueTask[],
  split: BatchSplitPart | undefined,
): Promise<SessionSendResult> {
  try {
    return await runner.runPart(members, split);
  } catch (error) {
    if (!(error instanceof BatchContextOverflowError)) {
      throw error;
    }
    return await runSplitHalves(runner, members, split);
  }
}

async function runSplitHalves(
  runner: SplitRunner,
  members: QueueTask[],
  split: BatchSplitPart | undefined,
): Promise<SessionSendResult> {
  const halves = splitInHalves(runner.sessionRecordId, members, split);
  // While the older half runs, the newer one is in the owner's custody: a close drain or a signal
  // sweep in that window terminalizes it (and it then does not run).
  const releaseNewer = runner.holdCustody?.(halves.newer) ?? (() => {});
  const older = await runOlderHalf(runner, halves, releaseNewer);
  releaseNewer();
  // A failure of the older half is its own members' (each already has its terminal); the newer
  // half is still delivered — unless the owner's custody sweep already settled it.
  const newerLive = halves.newer.filter((task) => !task.terminalWritten);
  if (newerLive.length === 0) {
    if (older.result === undefined) {
      throw older.error;
    }
    return older.result;
  }
  const result = await runSplittingOnContextOverflow(runner, newerLive, halves.newerPart);
  if (older.error !== undefined) {
    throw older.error;
  }
  return result;
}

type SplitHalves = {
  older: QueueTask[];
  newer: QueueTask[];
  olderPart: BatchSplitPart;
  newerPart: BatchSplitPart;
};

// The older and newer half (an odd member goes to the older half), positioned in the ORIGINAL
// batch, and the one owner.log line this split gets (NOT verbose-gated).
function splitInHalves(
  sessionRecordId: string,
  members: QueueTask[],
  split: BatchSplitPart | undefined,
): SplitHalves {
  const live = members.filter((task) => !task.terminalWritten);
  const whole = split ?? { total: live.length, from: 1, to: live.length };
  const olderCount = Math.ceil(live.length / 2);
  const olderPart = { total: whole.total, from: whole.from, to: whole.from + olderCount - 1 };
  const halves = {
    older: live.slice(0, olderCount),
    newer: live.slice(olderCount),
    olderPart,
    newerPart: { total: whole.total, from: olderPart.to + 1, to: whole.to },
  };
  process.stderr.write(
    `[acpx] batch of ${live.length} message(s) for session ${sessionRecordId} did not fit the ` +
      `recipient's context (${CONTEXT_OVERFLOW}); splitting into ${halves.older.length} + ` +
      `${halves.newer.length} (messages ${whole.from}–${whole.to} of ${whole.total}), older half first\n`,
  );
  return halves;
}

// An interrupt stops the split: the newer half gets the never-reached-the-model terminal.
async function runOlderHalf(
  runner: SplitRunner,
  halves: SplitHalves,
  releaseNewer: () => void,
): Promise<{ result?: SessionSendResult; error?: unknown }> {
  try {
    return { result: await runSplittingOnContextOverflow(runner, halves.older, halves.olderPart) };
  } catch (error) {
    if (error instanceof InterruptedError) {
      releaseNewer();
      terminalizeUnstartedMembers(runner.sessionRecordId, halves.newer, error);
      throw error;
    }
    return { error };
  }
}

/** The never-reached-the-model terminal for split members an interrupt kept from their turn. */
function terminalizeUnstartedMembers(
  sessionRecordId: string,
  members: QueueTask[],
  error: unknown,
): void {
  for (const task of members) {
    if (task.terminalWritten) {
      continue;
    }
    task.terminalWritten = true;
    const terminalError: DeliveryEventError = {
      code: 0,
      message: `${QUEUE_TURN_START_FAILED_MESSAGE}: ${describeTurnStartError(error)}`,
      detailCode: QUEUE_TURN_START_FAILED_DETAIL_CODE,
    };
    appendDeliveryStreamEventSync(sessionRecordId, task, "failed", terminalError);
    appendRefusedStreamEventSync(sessionRecordId, task, terminalError);
  }
}

function isPreSubmitTerminalError(error: unknown): boolean {
  return (
    isSubscriptionLockBlockError(error) ||
    isModelFloorUnmetError(error) ||
    error instanceof AutomationCapacityReservedError ||
    error instanceof CodexSubscriptionCapError ||
    error instanceof AllSubscriptionsExhaustedError ||
    error instanceof SessionCwdMissingError ||
    error instanceof AgentCommandRefusedError
  );
}

async function persistPreSubmitTerminalError(record: SessionRecord, error: unknown): Promise<void> {
  if (!isPreSubmitTerminalError(error)) {
    return;
  }
  await persistTerminalTurnError(record, error).catch(() => {});
  await mirrorTerminalTurnErrorToMessages(record, error).catch(() => {});
}

export type AccountSwitchTrigger = "lock" | "selection" | "failover";

/** Why the owner is asked to rebuild its shared client before a turn. */
export type SharedClientRebindReason =
  | { kind: "account"; profile: string; trigger: AccountSwitchTrigger }
  | { kind: "settings" };

export type QueuedTaskClientPolicy = {
  useFreshClient: boolean;
  replacementClient?: AcpClient;
  /** The record's settings differ from the owner client's binding (brick 6e27669f). */
  settingsChanged?: boolean;
};

// brick 6e27669f: once the record's settings moved, the owner drops its spawn-time
// settings flags (withoutSettingsFlags) — they are PREFERRED over the record at every
// merge, and this turn's merge (the warm model re-assert included) must not win the
// old value back either. Per-task flags still win for their own task.
function turnRuntimeOptions(
  options: QueuedTaskRuntimeOptions,
  policy: QueuedTaskClientPolicy,
): QueuedTaskRuntimeOptions {
  return policy.settingsChanged
    ? { ...options, sessionOptions: withoutSettingsFlags(options.sessionOptions) }
    : options;
}

// A switch before the turn means the turn must run on a client built for the new
// subscription's config dir. brick://3356183e: the owner REPLACES its shared client
// with one, so the adapter (and the background tasks the turn starts) survives turn
// end. Only without that replacement does the turn take a throwaway client, which
// runSessionPrompt closes at turn end, and the owner recycles after it.
async function queuedSwitchResult(
  profile: string,
  trigger: AccountSwitchTrigger,
  options: QueuedTaskRuntimeOptions,
): Promise<QueuedTaskClientPolicy> {
  const replacementClient = await options.replaceSharedClient?.({
    kind: "account",
    profile,
    trigger,
  });
  if (replacementClient) {
    return { useFreshClient: false, replacementClient };
  }
  options.onFailoverSwitched?.(profile, trigger);
  return { useFreshClient: true };
}

/**
 * brick 6e27669f — a settings verb changed the record since the owner's client was built. The
 * owner rebuilds that client in place and the turn runs on it; its connect cold-resumes WITH
 * context and replays the record, exactly as a freshly spawned owner's would. No replacement
 * (a failed build) keeps the old client and recycles NOTHING: no `onFailoverSwitched`, because a
 * settings change never makes an owner exit (GA1). The owner retries at the next turn.
 */
async function queuedSettingsRebindResult(
  options: QueuedTaskRuntimeOptions,
): Promise<QueuedTaskClientPolicy> {
  const replacementClient = await options.replaceSharedClient?.({ kind: "settings" });
  return replacementClient
    ? { useFreshClient: false, replacementClient, settingsChanged: true }
    : { useFreshClient: false, settingsChanged: true };
}

// The replacement is the owner's NEW shared client; the old one it replaced is
// already closed, so there is no previous turn left to end on it.
function clientForQueuedTurn(
  policy: QueuedTaskClientPolicy,
): Pick<RunSessionPromptOptions, "client" | "previousTurnClient"> | Record<string, never> {
  if (policy.replacementClient) {
    return { client: policy.replacementClient, previousTurnClient: undefined };
  }
  return policy.useFreshClient ? { client: undefined } : {};
}

export async function applyQueuedTaskSubscriptionLockPolicy(
  sessionRecordId: string,
  options: QueuedTaskRuntimeOptions,
  members: QueueTask[],
): Promise<QueuedTaskClientPolicy> {
  const record = await resolveSessionRecord(sessionRecordId);
  // brick 45917618 §5.6 (HoD ruling 2026-11-06): refused at EVERY turn start, not only at a spawn —
  // a warm owner's adapter would otherwise run the turn in a folder that no longer exists.
  await refuseTurnWhenSessionCwdMissing(record, members, options.onSessionCwdMissing);
  await refuseTurnWhenAgentCommandRefused(record, members, options.onAgentCommandRefused);
  if (bindRecordToDefaultAccount(record)) {
    await writeSessionRecord(record);
  }
  // Read before any switch below moves the account: this is the change made from OUTSIDE.
  // brick 7312b7d5 K3.1 — `"folded"`: the record moved, the client stays; only the spawn-time flags
  // are dropped, so a spawn-time `--model` cannot win a live-bound value back (row T6).
  const binding = (await options.settingsBindingDiffers?.(record)) ?? false;
  try {
    const outcome = await enforceSubscriptionLockBeforeTurn(record);
    if (outcome.switchedTo) {
      return withSettingsChanged(
        await queuedSwitchResult(outcome.switchedTo, "lock", options),
        binding !== false,
      );
    }
    // brick://4d517be2: proactive selection runs after lock enforcement (skipped
    // above when the lock hook already switched). Best-effort / never-throws; a
    // switch means the turn needs a client built for the new dir.
    const selection = await selectSubscriptionBeforeTurn(record, undefined, {
      liveBackgroundTasks: options.liveBackgroundTaskCount?.(),
    });
    if (selection.switchedTo) {
      return withSettingsChanged(
        await queuedSwitchResult(selection.switchedTo, "selection", options),
        binding !== false,
      );
    }
    await enforceAutomationWeeklyCeilingBeforeTurn(record);
  } catch (error) {
    await persistPreSubmitTerminalError(record, error);
    throw error;
  }
  return await settingsBindingPolicy(binding, options);
}

async function settingsBindingPolicy(
  binding: boolean | "folded",
  options: QueuedTaskRuntimeOptions,
): Promise<QueuedTaskClientPolicy> {
  if (binding === true) {
    return await queuedSettingsRebindResult(options);
  }
  return binding === "folded"
    ? { useFreshClient: false, settingsChanged: true }
    : { useFreshClient: false };
}

function withSettingsChanged(
  policy: QueuedTaskClientPolicy,
  settingsChanged: boolean,
): QueuedTaskClientPolicy {
  return settingsChanged ? { ...policy, settingsChanged } : policy;
}

// Failover eligibility gate: returns the session record when this turn error
// should attempt account failover, or null to rethrow the original error.
// Null when the error is not failover-classified, the box has no provider
// registry, or the selected/default profile has no portable transcript anchor.
async function resolveFailoverRecord(
  sessionRecordId: string,
  error: unknown,
): Promise<SessionRecord | null> {
  if (!classifyFailover(error) || !failoverEnabled()) {
    return null;
  }
  const record = await resolveSessionRecord(sessionRecordId);
  if (!failoverEnabledForRecord(record)) {
    return null;
  }
  return record;
}

// FIX-A: mirror a turn-ending failover-classified error that failover can't
// recover HERE (disabled / no provider registry / no portable transcript anchor)
// into `.messages.ndjson`, so the child + spawner are TOLD instead of reading the
// prompt then silence. Mirror-ONLY: unlike the acpx-synthesized exhaustion /
// auth-gated errors, an adapter-surfaced rate_limit already reaches
// `.stream.ndjson` via the onAcpMessage tap, so re-writing the stream here would
// duplicate the UI's terminal line. Gated on `classifyFailover` (the exact
// rate_limit / billing / auth classifier the surrounding failover code uses) so
// interrupts and ordinary turn failures are NOT mirrored. Best-effort.
async function mirrorUnrecoveredTerminalTurnError(
  sessionRecordId: string,
  error: unknown,
): Promise<void> {
  // A ModelFloorUnmetError from the reconnect/failover model-replay (brick://07dd62c9
  // C4) is a loud terminal that must reach BOTH sinks even when it is not a
  // failover-classified error — surface its stream banner + messages mirror here.
  if (isModelFloorUnmetError(error)) {
    const record = await resolveSessionRecord(sessionRecordId).catch(() => undefined);
    if (record) {
      await persistTerminalTurnError(record, error).catch(() => {});
      await mirrorTerminalTurnErrorToMessages(record, error).catch(() => {});
    }
    return;
  }
  // A SessionResumeRequiredError means the turn died BEFORE any agent output —
  // the session could not be resumed and there was nothing to fall back to
  // (a genuinely-missing transcript on a session with real history). It is not
  // failover-classified, so without this branch it went SILENT: the turn ended
  // idle, nothing marked the session errored on the board, and the spawner only
  // ever saw status:"queued" (brick://de3645c6). Surface it to BOTH sinks so the
  // board renders lastError (SESSION_RESUME_REQUIRED) and the parent/spawner is
  // TOLD via messages.ndjson — reusing the exact terminal-error plumbing above.
  if (isSessionResumeRequiredError(error) || error instanceof ConversationNotOpenedError) {
    const record = await resolveSessionRecord(sessionRecordId).catch(() => undefined);
    if (record) {
      await persistTerminalTurnError(record, error).catch(() => {});
      await mirrorTerminalTurnErrorToMessages(record, error).catch(() => {});
    }
    return;
  }
  if (!classifyFailover(error)) {
    return;
  }
  const record = await resolveSessionRecord(sessionRecordId).catch(() => undefined);
  if (record) {
    await mirrorTerminalTurnErrorToMessages(record, error).catch(() => {});
  }
}

// FIX-A: surface a terminal error thrown by the failover attempt to BOTH sinks.
// The stream write (acpx-ui banner) stays NARROWLY gated to the acpx-synthesized
// terminal errors that never reach the stream via the onAcpMessage tap — writing
// them explicitly so streamTail surfaces their detailCode (`all-subscriptions-
// exhausted` → exhausted banner; `auth-gated` → AuthGatedBanner). The
// `.messages.ndjson` mirror is CLASS-AGNOSTIC, gated on `isTerminalTurnError` (ANY
// error that normalizes to a detailCode), so future terminal kinds surface with
// zero changes here.
// ← EXTENSION POINT for w-fableshare: its forthcoming FableShareExhaustedError
//   (detailCode 'fable-share-exhausted') mirrors to messages.ndjson automatically
//   once it normalizes to that detailCode; to ALSO get the acpx-ui stream banner it
//   must be added to the narrow stream-write condition below (or subclass an error
//   already listed there).
// Best-effort on each leg — a persistence failure must not swallow the turn error,
// which still reaches the CLI output layer via sendQueuedTaskError.
async function surfaceFailoverTerminalError(
  record: SessionRecord,
  failoverError: unknown,
): Promise<void> {
  if (
    failoverError instanceof AllSubscriptionsExhaustedError ||
    failoverError instanceof AutomationCapacityReservedError ||
    failoverError instanceof BridgeAuthGatedError ||
    failoverError instanceof FableShareExhaustedError ||
    isModelFloorUnmetError(failoverError) ||
    isSubscriptionLockBlockError(failoverError)
  ) {
    await persistTerminalTurnError(record, failoverError).catch(() => {});
  }
  if (isTerminalTurnError(failoverError)) {
    await mirrorTerminalTurnErrorToMessages(record, failoverError).catch(() => {});
  }
}

// On a failover-classified turn error (401/429/billing), switch the session to a
// usable subscription and re-run the turn on a FRESH client (built from the
// updated record → new CLAUDE_CONFIG_DIR, resuming the ported transcript). Not a
// failover trigger, no registry, or exhausted → rethrow (the original error, or
// AllSubscriptionsExhaustedError) for the normal failure path.
async function runQueuedTaskFailover(
  sessionRecordId: string,
  members: QueueTask[],
  options: QueuedTaskRuntimeOptions,
  outputFormatter: OutputFormatter,
  error: unknown,
  turnStart: TurnStartProgress,
  split?: BatchSplitPart,
): Promise<SessionSendResult> {
  const record = await resolveFailoverRecord(sessionRecordId, error);
  if (!record) {
    await mirrorUnrecoveredTerminalTurnError(sessionRecordId, error);
    throw error;
  }
  if (options.heldDeliveryTerminal) {
    options.heldDeliveryTerminal.failoverRan = true;
  }
  let outcome: { result: SessionSendResult; switchedTo: string };
  try {
    outcome = await attemptFailoverAndRetry<SessionSendResult>({
      record,
      triggerError: error,
      verbose: options.verbose,
      runTurn: async () =>
        // Fresh client (omit sharedClient) so the retry resolves the new dir. UMQ §5.3: the batch
        // is carried WHOLE — its User rows are kept by id, so the retry adds none.
        await runSessionPrompt({
          ...buildQueuedTaskRunOptions(
            sessionRecordId,
            members,
            options,
            outputFormatter,
            turnStart,
            split,
          ),
          client: undefined,
          // brick://4d517be2: the failover loop is already selecting reactively —
          // suppress proactive selection on the retry so the two don't fight.
          skipProactiveSelection: true,
        }),
    });
  } catch (failoverError) {
    await surfaceFailoverTerminalError(record, failoverError);
    throw failoverError;
  }
  options.onFailoverSwitched?.(outcome.switchedTo, "failover");
  return outcome.result;
}

// brick 901ecf75 — what one queued task's deferred injected retries share: whether the task was
// interrupted (a Stop never re-runs anything), and the failover terminal (all subscriptions
// exhausted, Fable share exhausted) once one is known — every later message fails with it instead
// of probing every subscription again.
type DeferredInjectedFailoverState = { interrupted: boolean; terminalError?: unknown };

function rememberDeferredFailoverOutcome(
  state: DeferredInjectedFailoverState,
  error: unknown,
): void {
  if (error instanceof InterruptedError) {
    state.interrupted = true;
  } else if (
    error instanceof AllSubscriptionsExhaustedError ||
    error instanceof FableShareExhaustedError
  ) {
    state.terminalError = error;
  }
}

// brick 901ecf75 — re-run each deferred injected message ONCE, in arrival order, as a turn of its
// own. A message deferred during one of these retries joins the end of the list.
async function settleDeferredInjectedPrompts(
  sessionRecordId: string,
  deferred: DeferredInjectedPrompt[],
  options: QueuedTaskRuntimeOptions,
  state: DeferredInjectedFailoverState,
): Promise<void> {
  for (let entry = deferred.shift(); entry !== undefined; entry = deferred.shift()) {
    await retryDeferredInjectedPrompt(sessionRecordId, entry, options, state);
  }
}

async function retryDeferredInjectedPrompt(
  sessionRecordId: string,
  entry: DeferredInjectedPrompt,
  options: QueuedTaskRuntimeOptions,
  state: DeferredInjectedFailoverState,
): Promise<void> {
  const { tasks } = entry;
  const task = tasks[0];
  const held: HeldDeliveryTerminal = { written: false };
  try {
    if (state.interrupted) {
      throw entry.error;
    }
    if (state.terminalError !== undefined) {
      throw state.terminalError;
    }
    const result = await runDeferredInjectedTurn(sessionRecordId, entry, {
      ...options,
      heldDeliveryTerminal: held,
    });
    process.stderr.write(
      `[acpx] deferred injected prompt for session ${sessionRecordId} ` +
        `(messageId=${messageIdsOf(tasks)}) re-run on ${selectedSubscriptionOf(result.record) ?? "-"} ` +
        `after failover; stopReason=${result.stopReason}\n`,
    );
    sendQueuedTaskResult(task, result);
  } catch (error) {
    rememberDeferredFailoverOutcome(state, error);
    // The one terminal this delivery gets when no turn wrote it: the retry never started, or every
    // turn it ran failed over (`HeldDeliveryTerminal`) until failover itself gave up.
    if (!held.written) {
      for (const member of tasks) {
        appendDeliveryStreamEventSync(sessionRecordId, member, "failed", deliveryErrorFrom(error));
      }
    }
    sendQueuedTaskError(task, error);
  } finally {
    for (const member of tasks) {
      member.close();
    }
  }
}

function messageIdsOf(tasks: readonly QueueTask[]): string {
  return tasks.map((task) => task.messageId ?? "-").join(",");
}

async function runDeferredInjectedTurn(
  sessionRecordId: string,
  entry: DeferredInjectedPrompt,
  options: QueuedTaskRuntimeOptions,
): Promise<SessionSendResult> {
  const { tasks } = entry;
  const task = tasks[0];
  const outputFormatter = task.waitForCompletion
    ? new QueueTaskOutputFormatter(task)
    : DISCARD_OUTPUT_FORMATTER;
  const turnStart: TurnStartProgress = { turnOwnsTerminal: false };
  const record = await resolveSessionRecord(sessionRecordId);
  if (selectedSubscriptionOf(record) === entry.failedOnSelection) {
    // Still on the subscription that refused it: fail over now. Re-sending it there would only hit
    // the limit again — and a pre-turn selection switch would hide that this was a failover.
    return await runQueuedTaskFailover(
      sessionRecordId,
      tasks,
      options,
      outputFormatter,
      entry.error,
      turnStart,
    );
  }
  // The session already moved off it — the main turn's own failover, or an earlier deferred
  // message's. Run the message where the session is now, on a fresh client (the shared one is bound
  // to the old subscription), and fail over again only if that fails over.
  try {
    return await runSessionPrompt({
      ...buildQueuedTaskRunOptions(sessionRecordId, tasks, options, outputFormatter, turnStart),
      client: undefined,
      skipProactiveSelection: true,
    });
  } catch (error) {
    return await runQueuedTaskFailover(
      sessionRecordId,
      tasks,
      options,
      outputFormatter,
      error,
      turnStart,
    );
  }
}

// brick 570d2570 — the `done` a close sweep writes for a main turn that had already answered on its own.
function mainTurnOwnEnd(
  answer: { stopReason: RunPromptResult["stopReason"]; turnError?: string; steered?: boolean },
  reconciliation: TurnWatchdogReconciliation,
): NonNullable<OpenMainTurnDelivery["ownEnd"]> {
  const recovered = reconciliation.kind === "recovered";
  return {
    stopReason: recovered ? reconciliation.stopReason : toDeliveryStopReason(answer.stopReason),
    ...(answer.steered ? { steered: true } : {}),
    ...(recovered ? { recoveredBy: "turn-watchdog" as const } : {}),
    ...(answer.turnError ? { error: { code: 0, message: answer.turnError, detailCode: "" } } : {}),
  };
}

// eslint-disable-next-line complexity -- fork integration function; intentionally over budget, refactor would risk verified merge semantics
async function runSessionPrompt(options: RunSessionPromptOptions): Promise<SessionSendResult> {
  const stopTotalTimer = startPerfTimer("runtime.prompt.total");
  const output = options.outputFormatter;
  const record = await measurePerf("session.resolve_prompt_record", async () => {
    return await resolveSessionRecord(options.sessionRecordId);
  });
  // HoD call B: this turn's record is the one whose successful write clears `persist_failure`.
  markRecordPersistAuthority(record);
  await applyTestPersistPoison(record);
  // Brick dce67687 D5 b — a record that still carries the `persist_failure` mark (an earlier owner's
  // episode) arms the agent's one-off ⟦RECORD-NOT-SAVED⟧ line. HERE, before this turn's first write
  // clears the mark; if the writes still fail, no prompt goes out and the line waits for the one that does.
  if (record.persistFailure !== undefined) {
    armRecordPersistNotice(record.acpxRecordId, record.persistFailure);
  }

  // Fail-loud on send-to-closed. `closed` is user intent (UI-authored); once
  // set, prompts are rejected until the user explicitly reopens the session
  // (via `PATCH /api/sessions/:id/closed {closed:false}` in the UI, or the
  // corresponding CLI surface). See DESIGN.md §4 "reopen question" for why
  // we don't auto-reopen on a successful turn.
  if (record.closed) {
    throw new SessionClosedError(record.acpxRecordId);
  }
  if (bindRecordToDefaultAccount(record)) {
    await writeSessionRecord(record);
  }
  try {
    const lockOutcome = await enforceSubscriptionLockBeforeTurn(record);
    // brick://4d517be2: DEFAULT-ON proactive subscription selection runs between the
    // lock and floor hooks. Skipped when the lock hook already switched this turn
    // (avoid double-porting the transcript) or on a failover-retry re-entry
    // (skipProactiveSelection). Best-effort / never-throws.
    let selectionSwitched = false;
    if (!options.skipProactiveSelection && !lockOutcome.switchedTo) {
      selectionSwitched =
        (
          await selectSubscriptionBeforeTurn(record, undefined, {
            liveBackgroundTasks: options.liveBackgroundTaskCount?.(),
          })
        ).switchedTo !== undefined;
    }
    if (!lockOutcome.switchedTo && !selectionSwitched && !options.skipProactiveSelection) {
      await enforceAutomationWeeklyCeilingBeforeTurn(record);
    }
    const command = splitCommandLine(record.agentCommand);
    if (isCodexAcpCommand(command.command, command.args)) {
      await admitCodexSubscriptionTurn({
        weeklyCapPercent: options.codexSubscriptionCapWeeklyPercent ?? 90,
      });
    }
    // Pre-turn model-floor gate (brick://07dd62c9 §5b.a): under --floor-hard,
    // refuse UPFRONT (no prompt submitted) when the pinned model is knowably
    // unservable, so no work is done at a knowably-down moment. No-op otherwise.
    await enforceModelFloorBeforeTurn(record);
  } catch (error) {
    await persistPreSubmitTerminalError(record, error);
    throw error;
  }

  const conversation = cloneSessionConversation(record);
  let acpxState = cloneSessionAcpxState(record.acpx);
  // brick a0182aed — THE SEND DEDUP: the message ids this turn has in flight (its main members, the
  // copies it gathered, the copies it injected). A second copy of one of them is NOT sent: it goes back to
  // the owner (`deferUntilTurnEnds`), which holds it in custody and requeues it when this turn ends, where
  // the message-id dedup settles it against the first copy's terminal. The row dedup alone (F2) was not
  // enough: it only sees a COMPLETED first copy, so a copy arriving during the first copy's connect was sent
  // too, and the model read it twice (routed-prompt fallback vs atrium's own hand-off).
  // ⚠️ DO NOT "SETTLE" THE DEFERRED COPY HERE AS done/deduplicated. Its first copy may still fail, and
  // then the deferred copy is the legitimate re-drive. test/same-id-during-connect.test.ts.
  const inFlightMessageIds = new Set<string>(
    options.batch === undefined && options.messageId !== undefined ? [options.messageId] : [],
  );
  const deferInFlightCopies = (tasks: QueueTask[]): QueueTask[] => {
    const kept: QueueTask[] = [];
    const deferred: QueueTask[] = [];
    for (const task of tasks) {
      const id = task.messageId;
      if (id !== undefined && options.deferUntilTurnEnds && inFlightMessageIds.has(id)) {
        deferred.push(task);
        continue;
      }
      if (id !== undefined) {
        inFlightMessageIds.add(id);
      }
      kept.push(task);
    }
    if (deferred.length > 0) {
      options.deferUntilTurnEnds?.(deferred);
    }
    return kept;
  };
  if (options.batch) {
    // In place: the owner reads this array as the turn's members; a deferred copy is no longer one.
    options.batch.splice(0, options.batch.length, ...deferInFlightCopies(options.batch));
  }
  // UMQ §5.3 — the turn's members: the queue owner's batch, or this direct prompt alone. Gather
  // (§5.2) appends to it; members already delivered (dedup) leave it before the turn runs.
  const mainMembers: TurnMember[] = options.batch
    ? options.batch.map(turnMemberForTask)
    : [
        turnMemberFor({
          prompt: options.prompt,
          messageId: options.messageId,
          requestId: options.requestId,
        }),
      ];
  const mainMemberFor = (context: DeliveryContext | undefined): TurnMember | undefined =>
    context === undefined ? undefined : mainMembers.find((member) => member.context === context);
  // §22.1 — a context overflow of a batch of N >= 2 leaves every member without a terminal: the
  // queue owner splits it. A single message (or a part of one) fails exactly as today.
  const splitsOnOverflow = (error: unknown): boolean =>
    options.batch !== undefined &&
    mainMembers.length >= 2 &&
    (error instanceof BatchContextOverflowError || isContextOverflowError(error));

  const recordPromptStart = async (
    prompt: PromptInput | string,
    messageId?: string,
  ): Promise<PromptStartResult> => {
    if (messageId !== undefined) {
      const deduplicatedRecord = await resolveRecordIfPromptAlreadyPersisted(
        options.sessionRecordId,
        messageId,
      );
      if (deduplicatedRecord) {
        return { messageId, deduplicated: true, record: deduplicatedRecord };
      }
    }

    const promptStartedAt = isoNow();
    // brick://b8e251eb F2: ONE User row per message id. A turn that failed before
    // completing (an in-owner turn-start retry, or acpx-ui's re-drive of the same
    // message) already persisted this row; appending it again showed the message
    // twice in history while the model saw it once.
    const promptMessageId =
      messageId !== undefined && hasUserMessageId(conversation, messageId)
        ? messageId
        : recordPromptSubmission(conversation, prompt, promptStartedAt, messageId);
    record.lastPromptAt = promptStartedAt;
    record.lastUsedAt = promptStartedAt;
    applyConversation(record, conversation);
    record.acpx = acpxState;
    // Log THROUGH this prompt's own User entry, never past it: mid-turn, output arriving
    // while the write awaits opens a new Agent entry still being streamed into (brick://5b608eaa
    // amendment 1, test/messages-log-injection-dup.test.ts, the pre-slice row).
    await writeSessionRecordAtBoundary(record, {
      logThrough:
        promptMessageId === undefined
          ? undefined // a prompt with no content pushed no entry
          : lastUserMessageWithId(conversation.messages, promptMessageId),
    });
    // A no-op: `record` and `conversation` share one messages array, and the logged count is
    // keyed by the array, so the write's advance is already visible here (brick://5b608eaa).
    // (A bounded write never compacts, so nothing re-bases `record.messages` under it.)
    // ⚠️ Never turn this into a copy that wins over a shared count — a per-carrier copy-back
    // is the bug: the turn's checkpoint copied a pre-append count over the fresh one and the
    // next boundary write re-appended the tail (test/messages-log-injection-dup.test.ts).
    copyLoggedMessageCount(record, conversation);
    return { messageId: promptMessageId, deduplicated: false };
  };

  // UMQ §5.3 — a member whose message already completed leaves (its `done / deduplicated`); the
  // rest run. Writes no User row: see `recordBatchStart` and the turn's main members (brick 6f461fe4).
  const settleBatch = async (
    members: TurnMember[],
  ): Promise<{ delivered: TurnMember[]; deduplicated: TurnMember[]; record?: SessionRecord }> => {
    const settled = await resolveAlreadyDeliveredMessageIds(
      options.sessionRecordId,
      members.flatMap((member) => (member.messageId !== undefined ? [member.messageId] : [])),
    );
    const deduplicated = members.filter(
      (member) => member.messageId !== undefined && settled.ids.has(member.messageId),
    );
    const delivered = members.filter((member) => !deduplicated.includes(member));
    for (const member of deduplicated) {
      if (member.task) {
        member.task.terminalWritten = true;
      }
    }
    return { delivered, deduplicated, record: settled.record };
  };

  // UMQ §5.3 — N User rows, one per member, written in ONE boundary write; a member whose message
  // already completed leaves (its `done / deduplicated`), and the rest keep their rows by id. Only
  // for members whose prompt goes on the wire right after (gathered and injected members).
  const recordBatchStart = async (
    members: TurnMember[],
  ): Promise<{ delivered: TurnMember[]; deduplicated: TurnMember[]; record?: SessionRecord }> => {
    const started = await settleBatch(members);
    if (started.delivered.length > 0) {
      await writeMemberRows(started.delivered);
    }
    return started;
  };

  // One User row per member (kept by id when it already exists — F2), then ONE boundary write that
  // logs through the last of them.
  const writeMemberRows = async (members: TurnMember[]): Promise<void> => {
    const promptStartedAt = isoNow();
    for (const member of members) {
      member.userMessageId =
        member.messageId !== undefined && hasUserMessageId(conversation, member.messageId)
          ? member.messageId
          : recordPromptSubmission(conversation, member.prompt, promptStartedAt, member.messageId);
    }
    record.lastPromptAt = promptStartedAt;
    record.lastUsedAt = promptStartedAt;
    applyConversation(record, conversation);
    record.acpx = acpxState;
    const lastRowId = members.findLast(
      (member) => member.userMessageId !== undefined,
    )?.userMessageId;
    await writeSessionRecordAtBoundary(record, {
      logThrough:
        lastRowId === undefined
          ? undefined
          : lastUserMessageWithId(conversation.messages, lastRowId),
    });
    copyLoggedMessageCount(record, conversation);
  };

  const startOnlyMember = async (only: TurnMember): Promise<SessionRecord | undefined> => {
    output.setContext({
      sessionId: record.acpxRecordId,
    });
    const deduplicatedRecord =
      only.messageId === undefined
        ? undefined
        : await resolveRecordIfPromptAlreadyPersisted(options.sessionRecordId, only.messageId);
    if (!deduplicatedRecord) {
      return undefined;
    }
    only.userMessageId = only.messageId;
    await appendDeduplicatedDeliveryTerminal(deduplicatedRecord, only.context);
    return deduplicatedRecord;
  };

  // brick 6f461fe4 — turn start only DEDUPLICATES the main members. Their User rows are written
  // at acceptance (`writeMemberRows`, in `runPromptAttempt`), immediately before the
  // `session/prompt` goes on the wire.
  // ⚠️ DO NOT MOVE THE ROW WRITE BACK HERE. It looks like the natural place, and it is the bug: the
  // connect runs after this point (a cold owner's, or the replacement client's after a
  // subscription switch, which resumes on the new account), and a turn cut inside it (a close, the
  // owner's death, a connect failure) left `messages.ndjson` claiming a prompt the model never
  // received (consol-stack 7781a8ca). Nothing in-process can retract a row after a SIGKILL, so the
  // row must not exist before the wire. test/turn-cut-before-prompt.test.ts goes red if it does.
  const startMainMembers = async (): Promise<SessionRecord | undefined> => {
    if (mainMembers.length === 1 && !options.split) {
      return await startOnlyMember(mainMembers[0]);
    }
    const started = await settleBatch(mainMembers);
    output.setContext({
      sessionId: record.acpxRecordId,
    });
    for (const member of started.deduplicated) {
      await appendDeduplicatedDeliveryTerminal(started.record ?? record, member.context);
    }
    mainMembers.splice(0, mainMembers.length, ...started.delivered);
    return started.delivered.length === 0 ? (started.record ?? record) : undefined;
  };

  const deduplicatedRecord = await startMainMembers();
  if (deduplicatedRecord) {
    if (options.heldDeliveryTerminal) {
      options.heldDeliveryTerminal.written = true;
    }
    return deduplicatedSessionSendResult(deduplicatedRecord);
  }

  // brick 492f77e6 — the members a person stopped before they reached the agent leave the turn; true when none is
  // left. A Stop the owner itself took while the turn started stops all of them, as it would a running turn.
  const takeStoppedMembers = async (
    seen?: ReadonlySet<string>,
  ): Promise<{ stopped: TurnMember[]; noneLeft: boolean }> => {
    const ids = mainMembers.flatMap((member) => member.messageId ?? []);
    const byId = seen ?? (await stoppedBeforeStart(record.acpxRecordId, ids));
    const all = options.stopPending?.() === true;
    const stopped = mainMembers.filter(
      (member) => all || (member.messageId !== undefined && byId.has(member.messageId)),
    );
    return { stopped, noneLeft: mainMembers.length > 0 && stopped.length === mainMembers.length };
  };
  const removeStoppedMembers = (stopped: TurnMember[]): void => {
    const rest = mainMembers.filter((member) => !stopped.includes(member));
    mainMembers.splice(0, mainMembers.length, ...rest);
  };

  // The first look, before the harness is started at all: nothing is connected for a turn nobody wants.
  const early = await takeStoppedMembers();
  if (early.stopped.length > 0) {
    for (const member of early.stopped) {
      await appendSettledDeliveryTerminal(record, member.context, "cancelled", "cancelled");
      if (member.task) {
        member.task.terminalWritten = true;
      }
    }
    if (early.noneLeft) {
      if (options.heldDeliveryTerminal) {
        options.heldDeliveryTerminal.written = true;
      }
      return cancelledDeferredCopyResult(record);
    }
    removeStoppedMembers(early.stopped);
  }

  const eventWriter = await measurePerf("session.events.open", async () => {
    return await SessionEventWriter.open(record);
  });
  await eventWriter.appendMessage(
    {
      jsonrpc: "2.0",
      method: "acpx/turn",
      params: {
        phase: "active",
        sessionId: record.acpxRecordId,
        at: new Date().toISOString(),
        subscription:
          record.acpx?.session_options?.subscription ?? record.acpx?.session_options?.profile,
        effort: record.acpx?.desired_config_options?.effort ?? record.acpx?.session_options?.effort,
      },
    },
    { checkpoint: false },
  );
  const pendingMessages: AcpJsonRpcMessage[] = [];
  // brick 21b73df0 — ONE order for every write of the buffered ACP frames and of a delivery event, so an
  // event can never overtake a frame that reached the wire before it (`writeDurableDeliveryEvent`).
  let streamWriteOrder: Promise<void> = Promise.resolve();
  const inStreamWriteOrder = (write: () => Promise<void>): Promise<void> => {
    const next = streamWriteOrder.then(write, write);
    streamWriteOrder = next.catch(() => {});
    return next;
  };
  const pendingConnectOutputMessages: AcpJsonRpcMessage[] = [];
  const sessionOptions = mergeSessionOptions(
    options.sessionOptions,
    sessionOptionsFromRecord(record),
  );
  let bufferingConnectOutput = true;
  let promptTurnActive = false;
  // Monotonic: latched at the first prompt and NEVER cleared. It answers "could
  // this session/update possibly be model output yet?", which is what
  // `recordSessionUpdate` needs to reject pi's pre-turn startup banner
  // (brick 56d3532d) without ever being able to reject a real late chunk.
  // `promptTurnActive` above is per-turn and must NOT be substituted here.
  let promptEverSubmitted = false;
  let promptTurnHadSideEffects = false;
  // Fork: in-flight mid-turn-injected prompts. Tracked so a turn awaits all
  // of them before the queue-owner loop starts the next sequential task —
  // otherwise a second concurrent client.prompt() would cut an injected turn
  // short. Each carries its delivery context + a settled flag so the drain
  // backstop (C3) can write a terminal for one still pending when it fires.
  const injectedDeliveries: TrackedInjectedDelivery[] = [];
  // brick 901ecf75 — injected prompts a subscription limit rejected, tagged with their arrival
  // order, handed to the queue owner once this turn has ended (`handOverDeferredInjectedPrompts`).
  // Deferral closes at that hand-over: a rejection arriving later is terminalized as before,
  // because nothing would ever retry it.
  const deferredInjected: Array<{ arrival: number; deferred: DeferredInjectedPrompt }> = [];
  let injectedArrivals = 0;
  let injectedDeferralOpen = options.onInjectedFailoverPending !== undefined;
  // Brick 4f3fa88c — the context alarm. The detector judges every usage report against
  // the SEAT's level; a crossing mid-turn is injected through the same path a parent's
  // message takes (`contextAlarmInjector`, set only while a turn accepts injections), and
  // every later turn opens with the line via the turn-context channel.
  const contextAlarm = new ContextAlarmDetector(
    async () => await readSeatContextAlarmLevel(sessionBaseDir(), record.seatId),
    contextFillFromState(record.acpx?.context_fill),
  );
  let contextAlarmInjector: ((injected: QueueTask[]) => void) | undefined;
  // Backend is constant per session, so resolve once: whether an injected prompt
  // to this backend returns a terminal response and can therefore be safely
  // awaited (drained) even when waitForCompletion is false. True for Claude;
  // false for Codex (acts on the steer in-turn,
  // returns no terminal) and unknown backends — they stay fire-and-forget.
  const awaitInjectedPrompt = injectionReturnsTerminalResponse(record.agentCommand);
  // Codex steers are absorbed into the active turn and (pre-F1 adapters) never
  // produce a per-injection JSON-RPC terminal. Track their accepted delivery ids
  // so the containing turn can close those exact lifecycles when it ends — and
  // register the live list so the owner-exit path can terminalize entries a
  // never-settling turn would otherwise leave accepted-forever (493729fc F3).
  const completeAbsorbedInjected = injectionAbsorbsIntoActiveTurn(record.agentCommand);
  const absorbedInjectedDeliveries: AbsorbedInjectedDelivery[] = [];
  registerAbsorbedDeliveries(record.acpxRecordId, absorbedInjectedDeliveries);
  // brick e09628a1 (R-CONSUMED) — for those same backends, whether the model CONSUMED each delivered message,
  // fed every inbound ACP message in wire order. A flip writes nothing (KD-10): it only decides what a CUT
  // writes — `done / consumed_before_cut` instead of the outcome-unknown failure (`writeDeliveryTerminal`).
  // The flags let the owner's exit paths, which share no object with this closure, see the verdict.
  const consumptionTracker = completeAbsorbedInjected
    ? new ConsumptionTracker({
        onConsumed: (messageId) => {
          for (const delivery of absorbedInjectedDeliveries) {
            if (delivery.context.messageId === messageId) {
              delivery.consumed = true;
            }
          }
          for (const member of mainMembers) {
            if (member.open?.context.messageId === messageId) {
              member.open.consumed = true;
            }
          }
        },
      })
    : undefined;
  let sawAcpMessage = false;
  // brick ddd76838 — total `session/update` frames observed on this client since
  // connect, counted in the onSessionUpdate tap below. Never reset: each
  // delivery's observation window is the DELTA between its `accepted` snapshot
  // (DeliveryContext.framesAtStart) and the count at its terminal.
  let sessionUpdateFrameCount = 0;
  // brick://7531ef5c — wall clock of the adapter's last INBOUND ACP message (a
  // session/update frame, a tool/permission/fs request, a response). The drain
  // backstop times its silence window from here, never from the main request's
  // return. 0 = nothing received yet.
  let lastAgentProgressAt = 0;
  // brick://7531ef5c F1 — this turn's tool calls that started and have not yet
  // reported `completed`/`failed`. claude-agent-acp sends `tool_call` when a tool
  // starts and nothing more until it returns (it drops tool_progress), so a long
  // silent tool looks exactly like a silent agent unless it is tracked here.
  const openToolCalls = new Set<string>();
  let eventWriterClosed = false;
  const acceptedDeliveryKeys = new Set<string>();
  const terminalDeliveryKeys = new Set<string>();
  // C1 turn-completion watchdog. WHAT arms it is harness-specific
  // (`turnWatchdogArming`, brick a147982f): for Claude only an attributed
  // `_claude/promptLifecycle` signal (the inbound wire tap below), for codex-acp
  // only its `_codex/lastTurnEndReason` marker (the session-update tap, 493729fc
  // F2), for anything else nothing. A deployed adapter that sends no arming signal
  // never triggers it — today's claude-agent-acp included, so the Claude watchdog
  // stays dormant until the adapter ships the lifecycle signal.
  //
  // Per-attempt state, reset in `runPromptAttempt`:
  //  - `activeTurnWatchdog` — the instance the taps feed while the guard is up;
  //  - `guardedPromptIdThisTurn` — the `_claude/promptId` this attempt sent; a
  //    lifecycle signal carrying any other id (an injected or orphaned prompt's)
  //    never arms it;
  //  - `endMarkerReasonThisTurn` — the reason the arming signal reported, if any;
  //  - `watchdogArmedBy` / `watchdogArmedAt` — what armed it, for the stream record;
  //  - `watchdogCancelSent` / `updatesAfterArm` — whether tier 1 cancelled, and how
  //    many `session/update` frames arrived between arming and that cancel:
  //    together they decide whether the cancel recovered an ended turn or cut a
  //    live one (`reconcileStopReasonWithMarker`). Frames after the cancel are the
  //    adapter answering it and say nothing about whether work was still going on;
  //  - `turnAbandoned` — suppresses a tier-2 abandoned turn's late continuations.
  const turnWatchdogArmingMode = turnWatchdogArming(record.agentCommand);
  const turnWatchdogEnabled = turnWatchdogArmingMode !== "none";
  let activeTurnWatchdog: TurnWatchdog | undefined;
  let turnAbandoned = false;
  let endMarkerReasonThisTurn: string | undefined;
  let guardedPromptIdThisTurn: string | undefined;
  let watchdogArmedBy: TurnWatchdogArmedBy | undefined;
  let watchdogArmedAt: number | undefined;
  let watchdogCancelSent = false;
  let updatesAfterArm = 0;
  const armTurnWatchdog = (armedBy: TurnWatchdogArmedBy): void => {
    if (activeTurnWatchdog?.noteEndMarker()) {
      watchdogArmedBy = armedBy;
      watchdogArmedAt = Date.now();
    }
  };
  // The inbound wire tap's half of C1. Both the Claude arming signal and the frames
  // counted after it are read here, in wire order — the SDK dispatches
  // `session/update` to the session-update tap asynchronously, so counting there
  // could attribute a frame sent BEFORE the signal to the time after it.
  const armOnPromptLifecycle = (message: AcpJsonRpcMessage): void => {
    const signal = readPromptLifecycleSignal(message);
    // Attributed only: a signal for any other prompt (an injected or orphaned one,
    // or a previous attempt) never arms this attempt.
    if (signal === undefined || signal.promptId !== guardedPromptIdThisTurn) {
      return;
    }
    // `completing` carries the reason; whichever attributed signal comes first
    // (normally `sdk_idle`) starts the clock.
    if (signal.lastTurnEndReason !== undefined) {
      endMarkerReasonThisTurn = signal.lastTurnEndReason;
    }
    armTurnWatchdog(signal.phase);
  };
  const observeTurnWatchdogInbound = (message: AcpJsonRpcMessage): void => {
    if ((message as { method?: unknown }).method === "session/update") {
      if (watchdogArmedBy !== undefined && !watchdogCancelSent) {
        updatesAfterArm += 1;
      }
      return;
    }
    if (turnWatchdogArmingMode === "claude-prompt-lifecycle") {
      armOnPromptLifecycle(message);
    }
  };

  const appendDeliveryEvent = async (
    context: DeliveryContext | undefined,
    phase: DeliveryPhase,
    params: {
      stopReason?: DeliveryStopReason;
      error?: DeliveryEventError;
      /** brick ddd76838 — forward the adapter's steer-ack flag onto the terminal. */
      steered?: boolean;
      /** brick a147982f — the C1 watchdog recovered this terminal (forensic). */
      recoveredBy?: DeliveryRecoveredBy;
      terminal?: boolean;
    } = {},
  ): Promise<void> => {
    if (!context) {
      return;
    }
    const key = deliveryKey(context);
    const terminal = params.terminal === true;
    if (
      shouldSkipDeliveryEvent({
        phase,
        terminal,
        key,
        acceptedDeliveryKeys,
        terminalDeliveryKeys,
      })
    ) {
      return;
    }
    // brick ddd76838 — an `accepted` event OPENS this delivery's observation
    // window: snapshot the global frame count. The terminal below reads the
    // delta. (Written after the skip check so a suppressed duplicate accepted
    // does not rewind an already-open window.)
    if (phase === "accepted") {
      context.framesAtStart = sessionUpdateFrameCount;
    }
    trackAcceptedCopy(record.acpxRecordId, phase, context);
    // Delivery-terminal warning — the SINGLE decision every terminal path
    // shares (deliveryTerminalWarning in delivery-events.ts; full narrowness
    // rationale lives there). A `steered: true` terminal always reports
    // "steered into active turn" (brick 7ada04b9 — it is never a genuine
    // completion, however many cosmetic frames its ack produced); otherwise a
    // `done` terminal for a genuine completion whose window observed ZERO
    // session/update frames is the original 5.5 h wedge signature.
    const warning = deliveryTerminalWarning({
      terminal,
      phase,
      stopReason: params.stopReason,
      steered: params.steered,
      framesAtStart: context.framesAtStart,
      framesAtTerminal: sessionUpdateFrameCount,
    });
    // C2 (G2): a late-settling injected IIFE writes its terminal after the turn
    // finalized and closed the per-turn writer. Rather than swallow that write
    // (the accepted-forever bug), fall back to a fresh standalone writer — the
    // exact precedent used by appendDeduplicatedDeliveryTerminal. The dedup
    // bookkeeping below is unchanged, so the one-terminal invariant holds.
    await writeDurableDeliveryEvent(
      buildDeliveryEvent({
        messageId: context.messageId,
        requestId: context.requestId,
        phase,
        stopReason: params.stopReason,
        error: params.error,
        ...(params.steered ? { steered: true } : {}),
        ...(warning ? { warning } : {}),
        ...(params.recoveredBy ? { recoveredBy: params.recoveredBy } : {}),
      }),
    );
    markDeliveryEvent({
      phase,
      terminal,
      key,
      acceptedDeliveryKeys,
      terminalDeliveryKeys,
    });
  };

  const writeDurableDeliveryEvent = async (event: AcpJsonRpcMessage): Promise<void> => {
    if (!eventWriterClosed) {
      try {
        // 🛑 brick 21b73df0 — FLUSH THE BUFFERED ACP FRAMES FIRST, in the same ordered write. Do not "save a write"
        // by appending the event alone. The frames wait in `pendingMessages` until a checkpoint or the turn's end,
        // while this event goes to the file at once. Unflushed, a steer's `session/prompt` (sent milliseconds after
        // its `accepted`) landed AFTER its `cancelled` terminal and the `session/cancel`, so the stream read "acpx
        // sent a message it had already settled cancelled". Three agents attributed a Claude-adapter defect to acpx
        // from that order. With the flush, the stream's line order is wire order up to each delivery event.
        // test/steer-stop-cancel.test.ts "stream order" reds without it.
        await inStreamWriteOrder(async () => {
          if (pendingMessages.length > 0) {
            await eventWriter.appendMessages(pendingMessages.splice(0), { checkpoint: false });
          }
          await eventWriter.appendMessage(event);
        });
        return;
      } catch (error) {
        if (!isClosedEventWriterError(error)) {
          throw error;
        }
        // Writer was closed under us — fall through to the standalone path.
      }
    }
    const standalone = await SessionEventWriter.open(record);
    try {
      await standalone.appendMessage(event);
    } finally {
      await standalone.close({ checkpoint: true });
    }
  };

  type DeliveryTerminalParams = {
    stopReason?: DeliveryStopReason;
    error?: DeliveryEventError;
    /** brick ddd76838 — forward the adapter's steer-ack flag onto the terminal. */
    steered?: boolean;
    /** brick a147982f — the C1 watchdog recovered this terminal (forensic). */
    recoveredBy?: DeliveryRecoveredBy;
  };

  const appendDeliveryTerminal = async (
    context: DeliveryContext | undefined,
    phase: Exclude<DeliveryPhase, "accepted">,
    params: DeliveryTerminalParams = {},
  ): Promise<void> => {
    // brick 570d2570 — the main delivery's terminal has a second writer: the owner's exit sweep for a turn the
    // close cut (`ipc-server.ts` `terminalizeMainTurnCutByClose`). Claim it SYNCHRONOUSLY, before any await; if
    // the sweep claimed first, its terminal is the one and this writes nothing — so a late `done`, `cancelled` or
    // watchdog cut can never become a second terminal. A write that throws releases the claim, so a fallback
    // terminal (the catch paths below) can still land, as it could before.
    const mainClaim = mainMemberFor(context)?.open;
    if (mainClaim && !claimMainTurnDeliveryTerminal(mainClaim)) {
      noteHeldTerminalWritten(context);
      return;
    }
    try {
      await writeDeliveryTerminal(context, phase, params);
    } catch (error) {
      if (mainClaim) {
        mainClaim.terminalClaimed = false;
      }
      throw error;
    }
    noteHeldTerminalWritten(context);
  };

  // brick 901ecf75 — tell a deferred injected message's failover driver that this retry turn settled
  // the message's terminal itself, so it writes none of its own.
  const noteHeldTerminalWritten = (context: DeliveryContext | undefined): void => {
    if (mainMemberFor(context) !== undefined && options.heldDeliveryTerminal) {
      options.heldDeliveryTerminal.written = true;
    }
  };

  // The main delivery's `failed` terminal for a turn that failed. brick 901ecf75 — except on a
  // deferred message's retry turn, where a failover-classified failure is the failover driver's to
  // terminalize (`HeldDeliveryTerminal`): the next sibling may still deliver it.
  // brick 744f5d4e — held back only when failover will take the error (the same gates as
  // `resolveFailoverRecord`): with failover off the turn writes its own `failed`, byte-identical to
  // before. `suppressed` keeps the first one held back for the driver, should failover not run after all.
  const appendMainFailedTerminal = async (
    error: unknown,
    deliveryError: DeliveryEventError,
  ): Promise<void> => {
    const held = options.heldDeliveryTerminal;
    if (
      held !== undefined &&
      classifyFailover(error) !== null &&
      failoverEnabled() &&
      failoverEnabledForRecord(record)
    ) {
      held.suppressed ??= deliveryError;
      return;
    }
    // UMQ §22.1 — the splitter re-runs these members: this attempt terminalizes none of them.
    if (splitsOnOverflow(error)) {
      return;
    }
    for (const member of mainMembers) {
      await appendDeliveryTerminal(member.context, "failed", { error: deliveryError }).catch(
        () => {},
      );
    }
  };

  // Every member of the main turn gets the turn's own terminal (UMQ §5.3).
  const appendMainTerminals = async (
    phase: Exclude<DeliveryPhase, "accepted">,
    params: DeliveryTerminalParams = {},
  ): Promise<void> => {
    for (const member of mainMembers) {
      await appendDeliveryTerminal(member.context, phase, params);
    }
  };

  // brick e09628a1 — the R-CONSUMED verdict for a terminal about to be written (`consumedCutNote`).
  const consumedCutNoteFor = (
    context: DeliveryContext | undefined,
    phase: Exclude<DeliveryPhase, "accepted">,
    error: DeliveryEventError | undefined,
  ): DeliveryEventError | undefined => {
    if (!context || !consumptionTracker) {
      return undefined;
    }
    return consumedCutNote({
      kind: consumptionTracker.kindOf(context.messageId),
      consumed: consumptionTracker.isConsumed(context.messageId),
      phase,
      error,
      closeDrainActive: isSessionCloseDrainActive(record.acpxRecordId),
    });
  };

  const writeDeliveryTerminal = async (
    context: DeliveryContext | undefined,
    phase: Exclude<DeliveryPhase, "accepted">,
    params: DeliveryTerminalParams,
  ): Promise<void> => {
    // 71fdcaf2 (S5.4) — THE ONE CHOKE POINT for every terminal this runtime writes (main turn, injected turn,
    // absorbed sweep), reached only through `appendDeliveryTerminal`. A turn CANCELLED while this owner is draining
    // for a session close is the close's doing, not a Stop — never a code-less `cancelled`. Since brick e50e171d an
    // ACCEPTED delivery so cut is `done / delivered_at_close` (`closeDrainTerminal`); only a never-accepted one still
    // gets the outcome-unknown `failed`. A cancel with NO close stays one.
    // brick a147982f — a turn the C1 watchdog's cancel cut is a cancel too: during a close drain the close wins.
    // brick e09628a1 (R-CONSUMED) — FIRST: a cut of a message the model already consumed is `done`, with the
    // cut's own code kept in a non-failing note (`consumedCutNote`: a steer on every cut, a main only on a close).
    const consumedNote = consumedCutNoteFor(context, phase, params.error);
    // Released only once a terminal is written: a write that throws leaves the verdict for the fallback
    // terminal the catch paths write next.
    const releaseConsumption = (): void => {
      if (context) {
        consumptionTracker?.release(context.messageId);
      }
    };
    if (consumedNote) {
      await appendDeliveryEvent(context, "done", {
        stopReason: CONSUMED_BEFORE_CUT,
        error: consumedNote,
        terminal: true,
      });
      releaseConsumption();
      return;
    }
    // brick e50e171d — then, while a DELIBERATE close drains this owner, an ACCEPTED delivery's cut is `done /
    // delivered_at_close` (any cut, adapter death included); a never-accepted one keeps the rule above it.
    const closeTerminal = closeDrainTerminal({
      closeDrainActive: isSessionCloseDrainActive(record.acpxRecordId),
      accepted: context !== undefined && acceptedDeliveryKeys.has(deliveryKey(context)),
      phase,
      error: params.error,
    });
    if (closeTerminal?.kind === "delivered") {
      await appendDeliveryEvent(context, "done", {
        stopReason: DELIVERED_AT_CLOSE,
        error: closeTerminal.note,
        terminal: true,
      });
      releaseConsumption();
      return;
    }
    if (closeTerminal?.kind === "turn-cancelled") {
      await appendDeliveryEvent(context, "failed", {
        error: {
          code: 0,
          message: SESSION_CLOSED_TURN_CANCELLED_MESSAGE,
          detailCode: SESSION_CLOSED_TURN_CANCELLED_DETAIL_CODE,
        },
        terminal: true,
      });
      releaseConsumption();
      return;
    }
    await appendDeliveryEvent(context, phase, {
      ...params,
      terminal: true,
    });
    releaseConsumption();
  };

  const closeAbsorbedInjectedDelivery = (delivery: AbsorbedInjectedDelivery): void => {
    if (delivery.closed) {
      return;
    }
    delivery.closed = true;
    delivery.task.close();
  };

  const completeAbsorbedInjectedDeliveries = async (
    phase: Exclude<DeliveryPhase, "accepted">,
    params: {
      stopReason?: DeliveryStopReason;
      error?: DeliveryEventError;
    } = {},
  ): Promise<void> => {
    if (absorbedInjectedDeliveries.length === 0) {
      return;
    }
    const deliveries = absorbedInjectedDeliveries.splice(0);
    for (const delivery of deliveries) {
      if (!delivery.terminalWritten) {
        await appendDeliveryTerminal(delivery.context, phase, params);
        delivery.terminalWritten = true;
        answerWaitingAbsorbedCaller(delivery, phase, params.error);
      }
      closeAbsorbedInjectedDelivery(delivery);
    }
  };

  // 493729fc F4: a wait-mode absorbed injection has a caller still blocked on
  // the IPC socket and the adapter never answered its prompt — respond when the
  // containing turn settles. The steer content reached the model (steered into
  // the active turn), so a settled turn is an explicit steer-accepted result,
  // not an error.
  const answerWaitingAbsorbedCaller = (
    delivery: AbsorbedInjectedDelivery,
    phase: Exclude<DeliveryPhase, "accepted">,
    error: DeliveryEventError | undefined,
  ): void => {
    if (!delivery.task.waitForCompletion) {
      return;
    }
    if (phase === "done") {
      sendInjectedResultIfWaiting(delivery.task, { stopReason: "end_turn" });
      return;
    }
    sendInjectedErrorIfWaiting(
      delivery.task,
      new Error(
        error?.message ||
          `containing turn ${phase === "cancelled" ? "was cancelled" : "failed"} before the injected prompt settled`,
      ),
    );
  };

  const createAbsorbedInjectedDelivery = (
    task: QueueTask,
    context: DeliveryContext | undefined,
  ): AbsorbedInjectedDelivery | undefined => {
    // Wait-mode tasks are tracked too (493729fc F4): a codex injection returns
    // no terminal on pre-F1 adapters even when the caller waits, so its
    // lifecycle must close with the containing turn like any other absorbed
    // steer — not hang until the 30-min drain backstop.
    if (!completeAbsorbedInjected || !context) {
      return undefined;
    }
    const delivery: AbsorbedInjectedDelivery = {
      context,
      task,
      closed: false,
      terminalWritten: false,
      // brick e09628a1 — a flip that landed before this entry existed (onConsumed marks only listed ones).
      consumed: consumptionTracker?.isConsumed(context.messageId) === true,
    };
    absorbedInjectedDeliveries.push(delivery);
    return delivery;
  };

  const markAbsorbedDeliveryTerminalWritten = (
    delivery: AbsorbedInjectedDelivery | undefined,
  ): void => {
    if (delivery) {
      delivery.terminalWritten = true;
    }
  };

  const maybeStampInjectedSteerBoundary = async (
    injectedMessageId: string | undefined,
    injectedResponse: PromptResponse,
  ): Promise<void> => {
    // Durable byway-fork provenance (A3): a mid-turn steer produces no
    // distinct claude user record, so the bridge hands back the pre-steer
    // transcript tail uuid in the steer ack `_meta.steerBoundaryUuid`.
    // Stamp it onto the steer's User entry as the contract's primary
    // signal. Note: `recordPromptStart` already finalized this entry
    // to the append-only messages_log with its inherit-preceding value
    // (= the preceding Agent's claude_uuid = the same pre-steer tail, equal
    // by construction — see CONTRACT §2), so that inherited value is what
    // the fork resolver durably reads. This stamp keeps the live record in
    // sync with the bridge-authoritative uuid (and is picked up by a later
    // log compaction rewrite); it does not rewrite the committed log line.
    const steerBoundaryUuid = readSteerBoundaryUuid(injectedResponse._meta);
    if (!injectedMessageId || !steerBoundaryUuid) {
      return;
    }
    // C2 record-integrity guard (RCA §2): once the turn has finalized, `record`
    // holds the dead turn's conversation snapshot. Stamping + persisting it here
    // (a late injected settle) would clobber the finalized record with stale
    // state. The stamp is best-effort provenance the log-compaction rewrite also
    // recovers, so skip it rather than persist a stale snapshot.
    if (eventWriterClosed) {
      return;
    }
    stampSteerBoundaryUuid(conversation, injectedMessageId, steerBoundaryUuid);
    applyConversation(record, conversation);
    // ⚠️ A CHECKPOINT, NEVER A BOUNDARY (brick://5b608eaa): the ack arrives while the
    // turn still streams, so the last entry is the in-progress Agent message. A boundary
    // write would append that partial to the append-only log and count it logged, so the
    // finished text would never reach the log (test/messages-log-injection-dup.test.ts,
    // the steer-ack row). The stamp rides the inline tail or the next boundary write.
    await writeSessionRecord(record);
  };

  const sendInjectedResultIfWaiting = (
    injectedTask: QueueTask,
    injectedResponse: PromptResponse,
  ): void => {
    if (!injectedTask.waitForCompletion) {
      return;
    }
    injectedTask.send({
      type: "result",
      requestId: injectedTask.requestId,
      result: {
        ...toPromptResult(injectedResponse.stopReason, record.acpxRecordId, client),
        record,
        resumed: true,
      },
    });
  };

  const sendInjectedDeduplicatedResultIfWaiting = (
    injectedTask: QueueTask,
    deduplicatedRecord: SessionRecord,
  ): void => {
    if (!injectedTask.waitForCompletion) {
      return;
    }
    injectedTask.send({
      type: "result",
      requestId: injectedTask.requestId,
      result: {
        ...toPromptResult("end_turn", record.acpxRecordId, client),
        record: deduplicatedRecord,
        resumed: true,
      },
    });
  };

  const sendInjectedErrorIfWaiting = (injectedTask: QueueTask, injectedError: unknown): void => {
    if (!injectedTask.waitForCompletion) {
      return;
    }
    const normalized = normalizeOutputError(injectedError, {
      origin: "runtime",
      detailCode: "MID_TURN_PROMPT_FAILED",
    });
    injectedTask.send({
      type: "error",
      requestId: injectedTask.requestId,
      code: normalized.code,
      detailCode: normalized.detailCode,
      origin: normalized.origin,
      message: normalized.message,
      retryable: normalized.retryable,
    });
  };

  const handleInjectedPromptResponse = async (
    injectedTask: QueueTask,
    injectedDeliveryContext: DeliveryContext | undefined,
    injectedMessageId: string | undefined,
    injectedResponse: PromptResponse,
    absorbedDelivery: AbsorbedInjectedDelivery | undefined,
  ): Promise<void> => {
    await maybeStampInjectedSteerBoundary(injectedMessageId, injectedResponse);
    await appendDeliveryTerminal(
      injectedDeliveryContext,
      deliveryPhaseForStopReason(injectedResponse.stopReason),
      {
        stopReason: toDeliveryStopReason(injectedResponse.stopReason),
        // brick ddd76838 — a pi steer-ack (`end_turn` + `_meta.piAcp.steered`)
        // is recorded on the delivery record, not reduced to a bare end_turn.
        ...(steeredFromMeta(injectedResponse._meta) ? { steered: true } : {}),
        // brick 21b73df0 — a Stop: withdrawn before the agent began (the adapter's positive mark) vs stopped mid-turn.
        ...(injectedResponse.stopReason === "cancelled"
          ? { error: cancelledDeliveryError(withdrawnFromMeta(injectedResponse._meta)) }
          : {}),
      },
    );
    markAbsorbedDeliveryTerminalWritten(absorbedDelivery);
    sendInjectedResultIfWaiting(injectedTask, injectedResponse);
  };

  // brick 901ecf75 — whether this rejection goes to the queue owner's failover instead of ending
  // here: the SAME gate the main turn's failover applies (`resolveFailoverRecord`), for an injected
  // prompt that is neither absorbed (codex) nor already terminalized (the drain backstop's C3 cut).
  const shouldDeferInjectedError = (
    injectedDeliveryContext: DeliveryContext | undefined,
    injectedError: unknown,
    absorbedDelivery: AbsorbedInjectedDelivery | undefined,
  ): boolean => {
    if (!injectedDeferralOpen || absorbedDelivery !== undefined) {
      return false;
    }
    if (injectedDeliveryContext && terminalDeliveryKeys.has(deliveryKey(injectedDeliveryContext))) {
      return false;
    }
    return (
      classifyFailover(injectedError) !== null &&
      failoverEnabled() &&
      failoverEnabledForRecord(record)
    );
  };

  const deferInjectedPrompt = (
    injectedTasks: QueueTask[],
    injectedError: unknown,
    arrival: number,
  ) => {
    deferredInjected.push({
      arrival,
      deferred: {
        tasks: injectedTasks,
        // The account that physically refused it, so failover marks THAT one dead.
        error: attachEffectiveAccountMetadata(injectedError, client.getEffectiveAccountMetadata()),
        failedOnSelection: selectedSubscriptionOf(record),
      },
    });
    // NOT verbose-gated: the delivery stays open past this turn, and this line says why.
    process.stderr.write(
      `[acpx] injected prompt for session ${record.acpxRecordId} ` +
        `(messageId=${messageIdsOf(injectedTasks)}) failed with a ${classifyFailover(injectedError)} ` +
        `error; deferring it to an in-owner subscription failover once the turn ends\n`,
    );
  };

  // Resolves true when the rejection was deferred: the task then stays open for the retry.
  const handleInjectedPromptError = async (
    injectedTask: QueueTask,
    injectedDeliveryContext: DeliveryContext | undefined,
    injectedError: unknown,
    absorbedDelivery: AbsorbedInjectedDelivery | undefined,
    arrival: number,
  ): Promise<boolean> => {
    if (shouldDeferInjectedError(injectedDeliveryContext, injectedError, absorbedDelivery)) {
      deferInjectedPrompt([injectedTask], injectedError, arrival);
      return true;
    }
    await appendDeliveryTerminal(injectedDeliveryContext, "failed", {
      error: deliveryErrorFrom(injectedError),
    }).catch(() => {});
    markAbsorbedDeliveryTerminalWritten(absorbedDelivery);
    sendInjectedErrorIfWaiting(injectedTask, injectedError);
    return false;
  };

  // brick 901ecf75 — called once, when the turn has ended: from here no rejection is deferred.
  const handOverDeferredInjectedPrompts = (): void => {
    injectedDeferralOpen = false;
    if (deferredInjected.length === 0) {
      return;
    }
    deferredInjected.sort((left, right) => left.arrival - right.arrival);
    options.onInjectedFailoverPending?.(deferredInjected.map((entry) => entry.deferred));
  };

  const closeInjectedTask = (
    injectedTask: QueueTask,
    absorbedDelivery: AbsorbedInjectedDelivery | undefined,
  ): void => {
    if (absorbedDelivery) {
      closeAbsorbedInjectedDelivery(absorbedDelivery);
      return;
    }
    injectedTask.close();
  };

  // brick a147982f X1 — an injected prompt carries its OWN `_claude/promptId`, so the
  // adapter can attribute its lifecycle signals; never the guarded turn's, so they can
  // never arm that turn's watchdog. Non-Claude backends get exactly the options they
  // always got.
  const injectedPromptOptions = (messageId: string | undefined): AcpPromptOptions | undefined => {
    const promptId =
      turnWatchdogArmingMode === "claude-prompt-lifecycle" ? crypto.randomUUID() : undefined;
    if (promptId === undefined) {
      return messageId !== undefined ? { messageId } : undefined;
    }
    return { ...(messageId !== undefined ? { messageId } : {}), promptId };
  };

  // THE one call site for an injected prompt — single or a batch (UMQ §5.3). Never opted into
  // per-turn context: a steer inside a running turn must not wear a "new turn" frame.
  const sendInjectedPrompt = (
    sessionId: string,
    prompt: PromptInput,
    promptOptions: AcpPromptOptions | undefined,
  ): Promise<PromptResponse> => client.prompt(sessionId, prompt, promptOptions);

  const registerSteerConsumption = (context: DeliveryContext | undefined): void => {
    if (context) {
      consumptionTracker?.register(context.messageId, "steer");
    }
  };

  // brick 492f77e6 — A STOP CAN COME AT ANY MOMENT BEFORE THE PROMPT IS ON THE WIRE, and every write on that way can take
  // seconds on a loaded box. So each of the three paths (main, injected single, injected batch) looks three times:
  //   1. before the User row is written, so that a message stopped early never gets one;
  //   2. `acceptAndLookAgain`, after the last write. ⚠️ Nothing that waits may stand between it and the send;
  //   3. `cancelIfStoppedWhileSending`, after the send. atrium's own cancel follows, but it takes seconds to get here.
  // A message stopped at 2 has its row already. It therefore ends `accepted`, `cancelled`, like a prompt cancelled at once.
  // ⚠️ Look 2 reads before the `accepted` too: once atrium sees that, it takes its mark off the message.
  const acceptAndLookAgain = async <T extends Pick<TurnMember, "messageId">>(
    members: T[],
    accept: (member: T) => Promise<void>,
  ): Promise<ReadonlySet<string>> => {
    const ids = members.flatMap((member) => member.messageId ?? []);
    const stopped = new Set(await stoppedBeforeStart(record.acpxRecordId, ids));
    for (const member of members) {
      await accept(member);
    }
    for (const messageId of await stoppedBeforeStart(record.acpxRecordId, ids)) {
      stopped.add(messageId);
    }
    return stopped;
  };

  const cancelIfStoppedWhileSending = (
    members: ReadonlyArray<Pick<TurnMember, "messageId">>,
  ): void => {
    const ids = members.flatMap((member) => member.messageId ?? []);
    const look = async (): Promise<void> => {
      await client.untilStartingPromptSent();
      // Once at once, and once a second later: atrium can write a Stop before it has read that the prompt is out.
      for (const delayMs of [0, 1_000]) {
        await waitMs(delayMs);
        if (!promptTurnActive) {
          return;
        }
        const stopped = (await stoppedBeforeStart(record.acpxRecordId, ids)).size > 0;
        // ⚠️ Asked again after the read, with no `await` before the cancel: this turn can end during the read, and the
        // cancel takes whatever turn the owner has then, the next message's too.
        if (stopped && promptTurnActive) {
          await (options.cancelByStop?.() ?? client.requestCancelActivePrompt());
          return;
        }
      }
    };
    void look().catch((error: unknown) => {
      process.stderr.write(`[acpx] cancel after a Stop failed: ${formatErrorMessage(error)}\n`);
    });
  };

  /** Ends the members a person stopped before they joined the RUNNING turn; the rest return. */
  const leaveOutStoppedInjected = async <
    T extends Pick<TurnMember, "messageId" | "context" | "task">,
  >(
    members: T[],
    seen?: ReadonlySet<string>,
  ): Promise<T[]> => {
    const ids = members.flatMap((member) => member.messageId ?? []);
    const stopped = seen ?? (await stoppedBeforeStart(record.acpxRecordId, ids));
    const rest: T[] = [];
    for (const member of members) {
      if (member.messageId === undefined || !stopped.has(member.messageId)) {
        rest.push(member);
        continue;
      }
      await appendDeliveryTerminal(member.context, "cancelled", { stopReason: "cancelled" });
      if (member.task?.waitForCompletion) {
        member.task.send({
          type: "result",
          requestId: member.task.requestId,
          result: cancelledDeferredCopyResult(record),
        });
      }
    }
    return rest;
  };

  /** The injected message's User row and its `accepted`, or undefined when it was stopped or already delivered: its
   *  terminal is written then. */
  const startInjectedSingle = async (
    task: QueueTask,
    prompt: PromptInput,
    context: DeliveryContext | undefined,
  ): Promise<PromptStartResult | undefined> => {
    const itself = [{ messageId: task.messageId, context, task }];
    if ((await leaveOutStoppedInjected(itself)).length === 0) {
      return undefined;
    }
    const start = await recordPromptStart(prompt, task.messageId);
    if (start.deduplicated) {
      await appendDeliveryTerminal(context, "done", { stopReason: "deduplicated" });
      sendInjectedDeduplicatedResultIfWaiting(task, start.record ?? record);
      return undefined;
    }
    const stopped = await acceptAndLookAgain(itself, async () => {
      await appendDeliveryEvent(context, "accepted");
    });
    return (await leaveOutStoppedInjected(itself, stopped)).length === 0 ? undefined : start;
  };

  const runInjectedSinglePrompt = async (
    sessionId: string,
    injectedTask: QueueTask,
  ): Promise<void> => {
    const injectedPrompt = injectedTask.prompt ?? textPrompt(injectedTask.message);
    const injectedDeliveryContext = deliveryContextFor(injectedTask);
    // Taken synchronously, before any await: the order the messages reached the turn.
    const arrival = injectedArrivals++;
    let absorbedDelivery: AbsorbedInjectedDelivery | undefined;
    let deferred = false;
    try {
      const injectedPromptStart = await startInjectedSingle(
        injectedTask,
        injectedPrompt,
        injectedDeliveryContext,
      );
      if (!injectedPromptStart) {
        return;
      }
      const injectedMessageId = injectedPromptStart.messageId;
      // brick e09628a1 — count from BEFORE the prompt is sent, so no completion it causes is missed.
      registerSteerConsumption(injectedDeliveryContext);
      const injectedResponsePromise = sendInjectedPrompt(
        sessionId,
        injectedPrompt,
        injectedPromptOptions(injectedTask.messageId),
      );
      cancelIfStoppedWhileSending([injectedTask]);
      absorbedDelivery = createAbsorbedInjectedDelivery(injectedTask, injectedDeliveryContext);
      const injectedResponse = await injectedResponsePromise;
      await handleInjectedPromptResponse(
        injectedTask,
        injectedDeliveryContext,
        injectedMessageId,
        injectedResponse,
        absorbedDelivery,
      );
    } catch (injectedError) {
      deferred = await handleInjectedPromptError(
        injectedTask,
        injectedDeliveryContext,
        injectedError,
        absorbedDelivery,
        arrival,
      );
    } finally {
      // A deferred task stays open: its failover retry answers a waiting caller, then closes it.
      if (!deferred) {
        closeInjectedTask(injectedTask, absorbedDelivery);
      }
    }
  };

  // UMQ §5.3 — a batch that arrives during a running turn is ONE injected prompt: one
  // `client.prompt()` with the envelope, the members' blocks and the same `_meta` as a main batch;
  // per member its User row, `accepted`, consumption registration, absorbed-delivery entry (absorb
  // backends) and exactly one terminal. A single submission keeps today's path, unchanged.
  const runInjectedPromptTask = async (sessionId: string, injected: QueueTask[]): Promise<void> => {
    if (injected.length === 1) {
      await runInjectedSinglePrompt(sessionId, injected[0]);
      return;
    }
    await runInjectedBatchPrompt(sessionId, injected);
  };

  const runInjectedBatchPrompt = async (
    sessionId: string,
    injected: QueueTask[],
  ): Promise<void> => {
    // Taken synchronously, before any await: the order the messages reached the turn.
    const arrival = injectedArrivals++;
    let unsettled = injected.map(turnMemberForTask);
    const absorbed = new Map<TurnMember, AbsorbedInjectedDelivery>();
    let deferred = false;
    try {
      unsettled = await startInjectedBatchMembers(await leaveOutStoppedInjected(unsettled));
      const stopped = await acceptAndLookAgain(unsettled, async (member) => {
        await appendDeliveryEvent(member.context, "accepted");
      });
      unsettled = await leaveOutStoppedInjected(unsettled, stopped);
      if (unsettled.length > 0) {
        await sendInjectedBatch(sessionId, unsettled, absorbed);
      }
    } catch (injectedError) {
      deferred = await handleInjectedBatchError(unsettled, absorbed, injectedError, arrival);
    } finally {
      // A deferred batch stays open: its failover retry answers, then closes it.
      if (!deferred) {
        closeInjectedBatch(injected, unsettled, absorbed);
      }
    }
  };

  // The batch's User rows; a member already delivered ends `done / deduplicated` here. The rest return.
  const startInjectedBatchMembers = async (members: TurnMember[]): Promise<TurnMember[]> => {
    const started = await recordBatchStart(members);
    for (const member of started.deduplicated) {
      await appendDeliveryTerminal(member.context, "done", { stopReason: "deduplicated" });
      if (member.task) {
        sendInjectedDeduplicatedResultIfWaiting(member.task, started.record ?? record);
      }
    }
    return started.delivered;
  };

  const sendInjectedBatch = async (
    sessionId: string,
    members: TurnMember[],
    absorbed: Map<TurnMember, AbsorbedInjectedDelivery>,
  ): Promise<void> => {
    const composed = composeTurnPrompt(members, undefined);
    for (const member of members) {
      // brick e09628a1 — count from BEFORE the prompt is sent, so no completion it causes is missed.
      registerSteerConsumption(member.context);
    }
    const responsePromise = sendInjectedPrompt(sessionId, composed.prompt, {
      ...injectedPromptOptions(composed.messageId),
      ...(composed.batchMeta ? { batchMeta: composed.batchMeta } : {}),
    });
    cancelIfStoppedWhileSending(members);
    for (const member of members) {
      const delivery = member.task
        ? createAbsorbedInjectedDelivery(member.task, member.context)
        : undefined;
      if (delivery) {
        absorbed.set(member, delivery);
      }
    }
    const response = await responsePromise;
    for (const member of members) {
      if (member.task) {
        await handleInjectedPromptResponse(
          member.task,
          member.context,
          member.userMessageId,
          response,
          absorbed.get(member),
        );
      }
    }
  };

  const closeInjectedBatch = (
    injected: QueueTask[],
    members: TurnMember[],
    absorbed: Map<TurnMember, AbsorbedInjectedDelivery>,
  ): void => {
    for (const task of injected) {
      const member = members.find((candidate) => candidate.task === task);
      closeInjectedTask(task, member ? absorbed.get(member) : undefined);
    }
  };

  // Resolves true when the whole batch was deferred to the owner's failover (brick 901ecf75).
  const handleInjectedBatchError = async (
    unsettled: TurnMember[],
    absorbed: Map<TurnMember, AbsorbedInjectedDelivery>,
    injectedError: unknown,
    arrival: number,
  ): Promise<boolean> => {
    const tasks = unsettled.flatMap((member) => (member.task ? [member.task] : []));
    if (
      tasks.length > 0 &&
      unsettled.every((member) =>
        shouldDeferInjectedError(member.context, injectedError, absorbed.get(member)),
      )
    ) {
      deferInjectedPrompt(tasks, injectedError, arrival);
      return true;
    }
    for (const member of unsettled) {
      await appendDeliveryTerminal(member.context, "failed", {
        error: deliveryErrorFrom(injectedError),
      }).catch(() => {});
      markAbsorbedDeliveryTerminalWritten(absorbed.get(member));
      if (member.task) {
        sendInjectedErrorIfWaiting(member.task, injectedError);
      }
    }
    return false;
  };

  // UMQ §5.3–§5.5 — the ONE prompt for these members: a batch of N >= 2 (or a split part) is the
  // envelope + each member's blocks + `_meta["acpx/batch"]`, its `messageId` the head's; a turn of
  // ONE is exactly that member's own prompt, byte-identical to today.
  const composeTurnPrompt = (
    members: TurnMember[],
    split: BatchSplitPart | undefined,
  ): {
    prompt: PromptInput;
    messageId?: string;
    batchMeta?: AcpxBatchMeta;
  } => {
    const built = buildBatchPrompt(
      members.map((member) => ({
        messageId: member.messageId ?? member.userMessageId ?? "",
        requestId: member.requestId ?? "",
        prompt: member.prompt,
      })),
      split,
    );
    if (!built) {
      return { prompt: members[0].prompt, messageId: members[0].messageId };
    }
    return { prompt: built.prompt, messageId: members[0].messageId, batchMeta: built.meta };
  };

  // Subagent tracking: map from agent_id (e.g. "poet-a@haiku-demo") to ACPX record id
  const subagentIdToAcpxRecordId = new Map<string, string>();
  // Subagent in-memory records: populated immediately on teammate_spawned, before disk write completes
  const subagentRecordsById = new Map<string, SessionRecord>();
  // Subagent event writers: map from ACPX record id to event writer
  const subagentEventWriters = new Map<string, SessionEventWriter>();
  // Subagent JSONL tailers of the children that have not reported an end
  const subagentTailers = new Map<string, SubagentTailer>();
  // Children that have, and whose transcript is still being read (brick 99464f8c):
  // turn end neither waits for them nor closes their writers.
  const finishingSubagents = new Map<string, FinishingSubagent>();
  // One chain per child: its stream appends and writer close, in order and awaitable.
  const subagentStreamWork = new Map<string, Promise<void>>();
  // The record writes a spawn starts (the child, then the parent's `subagents[]`).
  // Turn end awaits them; none rejects.
  const subagentSpawnWrites: Promise<void>[] = [];
  // Shadow-record saves are coalesced per child (brick://5e7c2a85): the tailer
  // enqueues on every 300 ms batch, the writer saves at most once per interval,
  // and every path that ends a child or the turn flushes it.
  const subagentWrites = createSubagentBoundaryWriteEnqueuer({
    write: writeSessionRecordAtBoundary,
    onWriteError: (childAcpxRecordId, error) => {
      process.stderr.write(
        `[acpx] subagent record write failed (${childAcpxRecordId}): ` +
          `${formatErrorMessage(error)}\n`,
      );
    },
  });

  const getOrOpenSubagentEventWriter = async (
    childAcpxRecordId: string,
  ): Promise<SessionEventWriter | undefined> => {
    const existing = subagentEventWriters.get(childAcpxRecordId);
    if (existing) {
      return existing;
    }
    try {
      // Prefer in-memory record to avoid race condition where disk write has not completed yet
      const childRecord =
        subagentRecordsById.get(childAcpxRecordId) ??
        (await resolveSessionRecord(childAcpxRecordId));
      const writer = await SessionEventWriter.open(childRecord);
      subagentEventWriters.set(childAcpxRecordId, writer);
      return writer;
    } catch {
      return undefined;
    }
  };

  const queueSubagentStreamWork = (
    childAcpxRecordId: string,
    work: () => Promise<void>,
  ): Promise<void> => {
    const next = (subagentStreamWork.get(childAcpxRecordId) ?? Promise.resolve())
      .then(work)
      .catch(() => {
        // best effort, as every child stream write is
      });
    subagentStreamWork.set(childAcpxRecordId, next);
    return next;
  };

  const appendToSubagentStream = (
    childAcpxRecordId: string,
    messages: AcpJsonRpcMessage[],
  ): void => {
    void queueSubagentStreamWork(childAcpxRecordId, async () => {
      const writer = await getOrOpenSubagentEventWriter(childAcpxRecordId);
      await writer?.appendMessages(messages);
    });
  };

  const closeSubagentEventWriter = (childAcpxRecordId: string): Promise<void> =>
    queueSubagentStreamWork(childAcpxRecordId, async () => {
      const writer = subagentEventWriters.get(childAcpxRecordId);
      subagentEventWriters.delete(childAcpxRecordId);
      await writer?.close({ checkpoint: true });
    });

  // Runs once a finished child's transcript has been read to its end.
  const persistFinishedSubagent = async (childAcpxRecordId: string): Promise<void> => {
    await subagentStreamWork.get(childAcpxRecordId);
    const childRecord = subagentRecordsById.get(childAcpxRecordId);
    if (childRecord) {
      childRecord.lastUsedAt = isoNow();
      void subagentWrites.enqueue(childAcpxRecordId, childRecord).catch(() => {});
    }
    // The child is finished: persist its final state now, not after the
    // coalescing interval.
    await subagentWrites.flush(childAcpxRecordId);
    const closed = closeSubagentEventWriter(childAcpxRecordId);
    // Dropped before the await, so a turn end meanwhile closes whatever a late
    // message of this child reopens.
    finishingSubagents.delete(childAcpxRecordId);
    await closed;
  };

  const stopAllSubagentTailers = async (): Promise<void> => {
    const stops = [...subagentTailers.values()].map((t) => t.stop().catch(() => {}));
    await Promise.all(stops);
    subagentTailers.clear();
    // The tailers' final drains above have enqueued; write every child's latest
    // state now rather than after its interval.
    await subagentWrites.flush();
  };

  const closeAllSubagentEventWriters = async (): Promise<void> => {
    for (const id of subagentStreamWork.keys()) {
      if (!finishingSubagents.has(id)) {
        await closeSubagentEventWriter(id);
      }
    }
  };

  // Extract claudeCode metadata from a raw ACP message (session/update notification)
  const extractClaudeCodeMeta = (
    message: AcpJsonRpcMessage,
  ): Record<string, unknown> | undefined => {
    const msg = message as Record<string, unknown>;
    if (msg.method !== "session/update") {
      return undefined;
    }
    const params = msg.params as Record<string, unknown> | undefined;
    if (!params) {
      return undefined;
    }
    // Check notification-level _meta first (for subagentId routing)
    const notifMeta = params._meta as Record<string, unknown> | undefined;
    if (notifMeta?.claudeCode) {
      return notifMeta.claudeCode as Record<string, unknown>;
    }
    // Check update-level _meta (for teammate_spawned status)
    const update = params.update as Record<string, unknown> | undefined;
    if (!update) {
      return undefined;
    }
    const updateMeta = update._meta as Record<string, unknown> | undefined;
    return updateMeta?.claudeCode as Record<string, unknown> | undefined;
  };

  const closeEventWriter = async (checkpoint: boolean): Promise<void> => {
    if (eventWriterClosed) {
      return;
    }
    eventWriterClosed = true;
    await Promise.all(subagentSpawnWrites);
    await stopAllSubagentTailers();
    // An owned adapter has just died with the turn, and its sub-agents with it.
    if (ownClient) {
      await settleFinishingSubagents({ children: finishingSubagents.values() });
    }
    await closeAllSubagentEventWriters();
    await eventWriter.close({ checkpoint });
  };

  const flushPendingMessages = async (checkpoint = false): Promise<void> => {
    if (pendingMessages.length === 0) {
      return;
    }

    // The splice happens inside the ordered write, so a delivery event queued before this flush keeps its place.
    await inStreamWriteOrder(async () => {
      const batch = pendingMessages.splice(0);
      if (batch.length === 0) {
        return;
      }
      await measurePerf("session.events.flush_pending", async () => {
        await eventWriter.appendMessages(batch, { checkpoint });
      });
    });
  };
  const applyPersistedClosedState = (persisted: PersistedSessionLifecycle | undefined): void => {
    if (!persisted?.closed) {
      return;
    }

    record.closed = true;
    record.closedAt = persisted.closedAt ?? record.closedAt ?? isoNow();
    record.pid = persisted.pid;
    record.pidIdentity = persisted.pidIdentity;
    if (persisted.acpx) {
      record.acpx = {
        ...record.acpx,
        ...persisted.acpx,
      };
    }
  };
  const preserveClosedState = async (): Promise<void> => {
    applyPersistedClosedState(await readPersistedLifecycle(record.acpxRecordId));
  };
  // 🛑 TRUE WHILE `connectAndLoadSession` RUNS — brick://7fc0bc03 (and 56d160be). The connect owns
  // `record.acpx`: it replaces and mutates that object (`available_models`, the advertised config,
  // a first wake's deleted `sleeping`), while `acpxState` still holds the clone taken at turn load.
  // A checkpoint firing in that span used to assign the pre-connect `acpxState` back onto
  // `record.acpx` and write it: the wake's results vanished, so `applyPromptModelIfAdvertised` threw
  // MODEL_NOT_ADVERTISED (~10 % of first wakes under load) and the woken record kept `sleeping`.
  // The record write funnel still merges the durable options from disk, so skipping here loses none.
  let connecting = false;
  // C1.3 / L-1 — TRUE once a SLEEPING record's first wake was REFUSED (a cut it cannot execute, a
  // plan it does not know): no agent ran, so the closing legs below must not write the dead adapter's
  // lifecycle (pid, birth identity, start time, OS observation) onto the record that stays as created (except the
  // event-stream counters, which describe the events really appended — see `connectAndLoadSession`).
  let wakeRefused = false;
  const mergeLatestDurablePreferences = (
    persisted: PersistedSessionLifecycle | undefined,
  ): void => {
    if (connecting) {
      return;
    }
    acpxState = cloneSessionAcpxState(
      mergeLatestDurableAcpxPreferences(acpxState, persisted?.acpx),
    );
    record.acpx = acpxState;
  };
  const mergeLatestDurablePreferencesFromDisk = async (): Promise<void> => {
    mergeLatestDurablePreferences(await readPersistedLifecycle(record.acpxRecordId));
  };
  const liveCheckpoint = new LiveSessionCheckpoint({
    save: async () => {
      await flushPendingMessages(false);
      record.lastUsedAt = isoNow();
      applyConversation(record, conversation);
      // This pre-read feeds the owner's own closed-state and preference merges. The write
      // path does NOT reuse it: it rereads the record right before its rename, so a close,
      // favourite, rename or metadata patch from another process that lands during this
      // checkpoint's flush survives it (brick eb4c8d06).
      const persisted = await readPersistedLifecycle(record.acpxRecordId);
      mergeLatestDurablePreferences(persisted);
      applyPersistedClosedState(persisted);
      await eventWriter.checkpoint();
    },
    // ⚠️ NO `onError` HERE ON PURPOSE (brick://48aca560). This used to carry one
    // gated behind `options.verbose`, which meant every ordinary queue-owner
    // turn — i.e. every real turn — reported a failed checkpoint as nothing at
    // all. LiveSessionCheckpoint's own default reports unconditionally, and a
    // default cannot be forgotten the way this gate was.
  });

  const ownClient = options.client == null;
  // Only an owned client builds its own adapter env — a supplied one needs no context (and no
  // agent folder created) here, so the builder runs inside the `??` only.
  const client =
    options.client ??
    new AcpClient({
      agentCommand: record.agentCommand,
      cwd: absolutePath(record.cwd),
      mcpServers: options.mcpServers,
      permissionMode: options.permissionMode,
      nonInteractivePermissions: options.nonInteractivePermissions,
      permissionPolicy: options.permissionPolicy,
      authCredentials: options.authCredentials,
      authPolicy: options.authPolicy,
      terminal: options.terminal,
      suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
      verbose: options.verbose,
      sessionContext: await sessionContextFromRecord(record, {
        reasoningEffort: sessionOptions?.reasoningEffort,
      }),
      sessionOptions,
    });
  // brick://7531ef5c: end a previous turn still live on the owner's shared client
  // HERE — after every refusal above (closed record, subscription lock, model
  // floor, Codex cap, dedup: a REFUSED delivery must not kill live work, and
  // round 1 ran this before the Codex cap admission), and BEFORE this turn's
  // handlers are registered or its client connects. It acts only when this turn
  // runs on a DIFFERENT client (see endPreviousLiveTurn) — and constructing one
  // spawns nothing, so the old turn ends before a second adapter can exist.
  await endPreviousLiveTurn(options.previousTurnClient, client, record.acpxRecordId);
  client.updateRuntimeOptions({
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    permissionPolicy: options.permissionPolicy,
    terminal: options.terminal,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    verbose: options.verbose,
  });
  client.setEventHandlers({
    // eslint-disable-next-line complexity -- fork integration handler; intentionally over budget, refactor would risk verified merge semantics
    onAcpMessage: (direction, message) => {
      sawAcpMessage = true;
      if (direction === "inbound") {
        lastAgentProgressAt = Date.now();
        observeTurnWatchdogInbound(message);
        // brick e09628a1 — wire order, never the async onSessionUpdate tap.
        consumptionTracker?.observe(message);
      }
      pendingMessages.push(message);
      // Route messages with subagentId to the child stream as well
      const claudeCodeMeta = extractClaudeCodeMeta(message);
      if (claudeCodeMeta) {
        const subagentId = claudeCodeMeta.subagentId;
        if (typeof subagentId === "string") {
          const childAcpxRecordId = subagentIdToAcpxRecordId.get(subagentId);
          if (childAcpxRecordId) {
            appendToSubagentStream(childAcpxRecordId, [message]);
            // On task completion/failure/stop: let the tailer read the rest of the
            // transcript, which Claude may still be writing, then persist.
            const status = claudeCodeMeta.status;
            if (
              status === "task_completed" ||
              status === "task_failed" ||
              status === "task_stopped"
            ) {
              const tailer = subagentTailers.get(childAcpxRecordId);
              if (tailer) {
                subagentTailers.delete(childAcpxRecordId);
                finishingSubagents.set(
                  childAcpxRecordId,
                  finishSubagent({
                    tailer,
                    persist: () => persistFinishedSubagent(childAcpxRecordId),
                  }),
                );
              }
            }
          }
        }
      }
      options.onAcpMessage?.(direction, message);
    },
    onAcpOutputMessage: (_direction, message) => {
      if (bufferingConnectOutput) {
        pendingConnectOutputMessages.push(message);
        return;
      }
      output.onAcpMessage(message);
    },
    // eslint-disable-next-line complexity -- fork integration handler; intentionally over budget, refactor would risk verified merge semantics
    onSessionUpdate: (notification) => {
      // brick ddd76838 — every observed session/update frame counts toward the
      // delivery windows opened since connect. Incremented BEFORE anything else
      // so even a frame this handler later drops (turnAbandoned) still proves
      // "the delivery was not silent".
      sessionUpdateFrameCount += 1;
      trackOpenToolCall(openToolCalls, notification);
      // C1, codex half: codex-acp's `_codex/lastTurnEndReason` marker arriving here
      // (during the main prompt's await) arms the response bound. A Claude turn is
      // never armed from this tap — only by its attributed lifecycle signal
      // (`observeTurnWatchdogInbound`).
      if (turnWatchdogArmingMode === "codex-turn-marker") {
        const endReason = codexTurnEndReasonFromNotification(notification);
        if (endReason !== undefined) {
          endMarkerReasonThisTurn = endReason;
          armTurnWatchdog("codex_marker");
        }
      }
      // A turn abandoned at tier 2 may still emit late updates when its withheld
      // response finally settles. Drop them: the turn is already being failed, so
      // folding its late output into the record or re-triggering a checkpoint
      // would clobber the finalized state (the tier-2 late-response guard).
      if (turnAbandoned) {
        return;
      }
      if (promptTurnActive) {
        promptTurnHadSideEffects = true;
      }
      acpxState = recordConversationSessionUpdate(
        conversation,
        acpxState,
        notification,
        undefined,
        {
          // The owner's agent goes on working between turns: what it says while the next turn still
          // connects is its own output, not a banner (brick 5a2a705b).
          promptEverSubmitted: promptEverSubmitted || client.hasBeenPrompted,
        },
      );
      trimConversationForRuntime(conversation);
      if ((notification.update as { sessionUpdate?: string }).sessionUpdate === "usage_update") {
        observeContextFill();
      }

      // Detect teammate_spawned events to create subagent session records
      const update = notification.update as Record<string, unknown>;
      if (update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "tool_call") {
        const updateMeta = update._meta as Record<string, unknown> | null | undefined;
        const claudeCodeMeta = updateMeta?.claudeCode as Record<string, unknown> | undefined;
        if (claudeCodeMeta?.status === "teammate_spawned") {
          const agentId = claudeCodeMeta.subagentId;
          const subagentName = claudeCodeMeta.subagentName ?? claudeCodeMeta.subagentId;
          const color = claudeCodeMeta.subagentColor;
          if (typeof agentId === "string") {
            const spawnedAt = isoNow();
            const childAcpxRecordId = crypto.randomUUID();
            const childAcpSessionId = `subagent-${childAcpxRecordId}`;
            const childName =
              typeof subagentName === "string" ? subagentName.split("@")[0] : undefined;
            const childRecord: SessionRecord = {
              schema: SESSION_RECORD_SCHEMA,
              acpxRecordId: childAcpxRecordId,
              acpSessionId: childAcpSessionId,
              agentCommand: "",
              cwd: record.cwd,
              createdAt: spawnedAt,
              lastUsedAt: spawnedAt,
              lastSeq: 0,
              eventLog: defaultSessionEventLog(childAcpxRecordId),
              closed: false,
              messages: [],
              updated_at: spawnedAt,
              cumulative_token_usage: {},
              request_token_usage: {},
              kind: "subagent",
              parentSessionId: record.acpxRecordId,
              // SEATS (D-B1-6/D-B1-7, brick 5ad22d5d) — creation path 3, the
              // one NOT reached through createSessionRecordWithClient. No
              // carve-out for kind:"subagent" (DECISIONS-HOD §D1): every
              // session record has exactly one seat. Same unconditional mint
              // as the other two paths — a subagent shadow record is its own
              // new seat, never joins its parent's.
              seatId: crypto.randomUUID(),
              holderOrdinal: 1,
              holderActive: true,
              parentSeatId: record.seatId,
            };
            subagentIdToAcpxRecordId.set(agentId, childAcpxRecordId);
            subagentRecordsById.set(childAcpxRecordId, childRecord);

            const subagentRef: SubagentRef = {
              acpxRecordId: childAcpxRecordId,
              name: childName ?? agentId,
              color: typeof color === "string" ? color : undefined,
              spawnedAt,
              claudeJsonlPath: claudeSubagentDir(
                client.claudeConfigDir,
                record.cwd,
                record.acpSessionId,
              ),
            };

            const spawnWrite = (async () => {
              try {
                await writeSessionRecord(childRecord);
                // CREATION PATH 3 MINTS ITS SEAT ROW (§14/D13) — but **RECORD FIRST, THEN
                // ROW, ON THIS PATH ONLY**, which is the opposite of D13a's ordering
                // everywhere else. No carve-out for `kind:"subagent"` on the row itself:
                // a shadow record whose seat has no row is a session that can never be
                // succeeded, which is the defect §14 deletes.
                //
                // 🛑 WHY THE ORDER IS INVERTED HERE, AND WHY THAT IS LEGAL RATHER THAN A
                // COMPROMISE. Row-first on this path is a MEASURED DEFECT: the mint
                // SUCCEEDS in ~27 ms and the `writeSessionRecord` above then fails
                // `OutboxError: outbox-busy` after its full 4 s budget, so the child
                // record is never written and the parent never lists the subagent — a
                // SILENT loss, because the enclosing catch is best-effort by design.
                // Reproduced deliberately: 1 failure in 6 runs under controlled load, and
                // once in a full-suite run at 4619 ms against that 4 s budget.
                //
                // ⚠️ **ITEM 8's GUARD DOES NOT COVER THIS, AND AN EARLIER VERSION OF THIS
                // COMMENT CLAIMED IT DID — WHICH WAS SELF-REFUTING.** Item 8 catches a
                // mint that FAILS; a catch around a call that SUCCEEDS is never invoked.
                // The owner's clarification is what makes the reorder correct: *"never
                // depends on the seat store" means BY ERROR **OR BY SIDE EFFECT***, so a
                // mint whose SUCCESS breaks the record write is exactly the dependency
                // item 8 forbids.
                //
                // ⚠️ AND D13a IS NOT BEING BROKEN — IT WAS REPRICED. Row-first was chosen
                // because the row-less record was "silent and permanent"; item 8's
                // repricing (J1) retired that clause. A row-less record is the legitimate,
                // AP17-diagnosed, B10-repaired state.
                //
                // 🛑 THE CLAUSE THAT USED TO FOLLOW HERE — *"and nothing ever activates into
                // a subagent's seat, so the torn state is harmless HERE, which is not true
                // on the two CLI paths, where row-first still stands"* — IS STRUCK (ruling
                // 2026-09-28, SEAT-STORE.md item 8). It was REASSURANCE, not the licence, and
                // reading it as the licence is what made the CLI paths look exempt: they have
                // the SAME shape (mint, then a record write through the same outbox), so
                // "less contention" was doing the work, and **less contention is not no
                // dependency.** The licence is item 8 itself — the row-less state is
                // legitimate WHEREVER it arises. **All three creation paths are now
                // record-first**; `session-management.ts` carries the same inversion.
                //
                // ⚠️ THE MECHANISM IS STILL NOT ESTABLISHED, and it is load-bearing again
                // now that a fix depends on it. The one suggestive datum: duration does not
                // explain it — a `setTimeout(40)` in the old position PASSED while the
                // 27 ms mint FAILED, and `setTimeout(2500)` failed — which points at the
                // mint taking the `index.json` lock rather than at how long it takes.
                // **A clue, not a mechanism.** (An even earlier note called it
                // deterministic 3/3 with lock-order inversion as the cause: both wrong,
                // because that 3/3 was measured against a tree where this very
                // `writeSessionRecord(childRecord)` call had been deleted by an editing
                // slip of mine.)
                const mintedChildRow =
                  childRecord.seatId === undefined
                    ? { minted: true as const }
                    : await mintSeatRowBestEffort(sessionBaseDir(), {
                        seatId: childRecord.seatId,
                        holderId: childRecord.acpxRecordId,
                        name: childName,
                        createdAt: spawnedAt,
                        // F1 fix (brick 3dff714d) — same consistency rule as the
                        // other two mint call sites: the seat's brick_id is
                        // whatever the minting holder's own record carries.
                        //
                        // Brick `9984c510` — `childRecord` carries NO `metadata`
                        // on this path at all (built above with no `metadata`
                        // key), so this is always `undefined` today regardless
                        // of the `validated` literal. `false` is the honest
                        // placeholder if that ever changes: nothing on this
                        // path resolves a `--brick` flag, so there is nothing
                        // to have validated (invariant (ii)'s spirit).
                        brickId: seatBrickLinkFromRef(childRecord.metadata?.brick, false),
                      });
                if (!mintedChildRow.minted) {
                  // 🛑 BOTH LEGS HERE TOO (F8). A bare `process.stderr.write` stood here and
                  // was HALF of item 8's "stderr AND the stream" — and on this path the
                  // stream is the MORE important half, not the less: there is no operator at
                  // a terminal watching a subagent spawn, so a stderr-only diagnostic is
                  // written to a stream nobody is reading and is gone.
                  //
                  // ON THE CHILD'S STREAM, not the parent's, for two reasons: the child IS
                  // the subject (it is the record whose seat has no row, and B10 will repair
                  // it by that id), and the parent record is mutated and written by the lines
                  // immediately below — pushing a message onto it here would interleave with
                  // that write's own `applyConversation` and could be lost silently.
                  await reportOperatorDiagnostic(childRecord, mintedChildRow.diagnostic);
                }
                const parentRecord = eventWriter.getRecord();
                parentRecord.subagents = [...(parentRecord.subagents ?? []), subagentRef];
                // Sync the in-memory conversation onto the parent record before
                // persisting. Without this the subagent-spawn checkpoint writes
                // the record with stale/empty `messages`, which — if the daemon
                // later dies before the end-of-turn flush — leaves the session
                // JSON with subagent refs, last_seq set, but messages=[].
                applyConversation(parentRecord, conversation);
                parentRecord.acpx = acpxState;
                await writeSessionRecord(parentRecord);
              } catch {
                // best effort
              }
            })();
            subagentSpawnWrites.push(spawnWrite);

            // Start tailing the subagent JSONL file in real-time
            const rawAgentId = agentId.split("@")[0];
            const jsonlDir = claudeSubagentDir(
              client.claudeConfigDir,
              record.cwd,
              record.acpSessionId,
            );
            const tailer = tailClaudeSubagentJsonl(jsonlDir, rawAgentId, (newMessages) => {
              childRecord.messages.push(...newMessages);
              childRecord.lastUsedAt = isoNow();
              appendToSubagentStream(
                childAcpxRecordId,
                newMessages.map((msg) => ({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: record.acpSessionId,
                    update: {
                      _meta: {
                        claudeCode: {
                          toolName: "Agent",
                          status: "subagent_message",
                          subagentId: agentId,
                          subagentName: childName ?? agentId,
                        },
                      },
                      sessionUpdate: "tool_call_update",
                      toolCallId: childAcpxRecordId,
                      message: msg,
                    },
                  },
                })),
              );
              void subagentWrites.enqueue(childAcpxRecordId, childRecord).catch(() => {});
            });
            subagentTailers.set(childAcpxRecordId, tailer);
          }
        }
      }

      liveCheckpoint.request();
      options.onSessionUpdate?.(notification);
    },
    onClientOperation: (operation) => {
      if (promptTurnActive) {
        promptTurnHadSideEffects = true;
      }
      acpxState = recordConversationClientOperation(conversation, acpxState, operation);
      trimConversationForRuntime(conversation);
      liveCheckpoint.request();
      options.onClientOperation?.(operation);
    },
    onPermissionEscalation: (event) => {
      output.onPermissionEscalation(event);
      options.onPermissionEscalation?.(event);
    },
  });
  let activeSessionIdForControl = record.acpSessionId;
  let notifiedClientAvailable = false;
  const activeController: ActiveSessionController = {
    hasActivePrompt: () => client.hasActivePrompt(),
    requestCancelActivePrompt: async () => await client.requestCancelActivePrompt(),
    setSessionMode: async (modeId: string) => {
      await client.setSessionMode(activeSessionIdForControl, modeId);
    },
    setSessionModel: async (modelId: string) => {
      await client.setSessionModel(activeSessionIdForControl, modelId);
    },
    setSessionConfigOption: async (configId: string, value: string) => {
      return await client.setSessionConfigOption(activeSessionIdForControl, configId, value);
    },
  };

  const flushConnectOutput = (loadError?: string): void => {
    bufferingConnectOutput = false;
    const messages =
      loadError == null
        ? pendingConnectOutputMessages
        : filterRecoverableLoadFallbackOutput(pendingConnectOutputMessages);
    for (const message of messages) {
      output.onAcpMessage(message);
    }
    pendingConnectOutputMessages.length = 0;
  };

  const connectForPrompt = async () => {
    const connectStartedAt = Date.now();
    try {
      const connected = await measurePerf("runtime.connect_and_load", async () => {
        connecting = true;
        try {
          const result = await connectAndLoadSession({
            client,
            record,
            // The SAME resolved `sessionOptions` object handed to the AcpClient
            // above — so what we stamp as APPLIED is what was actually sent.
            outputStyle: sessionOptions?.outputStyle,
            resumePolicy: options.resumePolicy,
            timeoutMs: options.timeoutMs,
            verbose: options.verbose,
            activeController,
            onClientAvailable: (controller) => {
              options.onClientAvailable?.(controller);
              notifiedClientAvailable = true;
            },
            onConnectedRecord: (connectedRecord) => {
              connectedRecord.lastPromptAt = isoNow();
            },
            onSessionIdResolved: (sessionId) => {
              activeSessionIdForControl = sessionId;
            },
          });
          // Re-base AT ONCE (no await between the connect's return and this line): from here the
          // turn's `acpxState` carries what the connect wrote, so no later merge can undo it.
          acpxState = cloneSessionAcpxState(record.acpx);
          return result;
        } finally {
          connecting = false;
        }
      });
      flushConnectOutput(connected.loadError);
      emitConnectPerfMetric(connectStartedAt, options.verbose);
      return connected;
    } catch (error) {
      wakeRefused = error instanceof SessionMaterialisationError;
      flushConnectOutput();
      throw error;
    }
  };

  const observeContextFill = (): void => {
    const fill = contextFillFromState(acpxState?.context_fill);
    if (!fill) {
      return;
    }
    void contextAlarm
      .observe(fill)
      .then((notice) => {
        // No injector = no turn accepting injections now (between turns, or a harness
        // without mid-turn steering): the next turn opens with the line instead — a
        // crossing recomputes it from the fill, a cleared notice is held for it.
        if (notice && contextAlarmInjector) {
          contextAlarmInjector([contextAlarmTask(notice)]);
        } else if (notice) {
          contextAlarm.holdForTurnStart(notice);
        }
      })
      .catch(() => {});
  };

  const contextAlarmTask = (notice: string): QueueTask => ({
    requestId: `context-alarm-${crypto.randomUUID()}`,
    message: notice,
    prompt: textPrompt(notice),
    permissionMode: options.permissionMode,
    waitForCompletion: false,
    enqueuedAt: Date.now(),
    send: () => {},
    close: () => {},
  });

  const buildPromptStartedHook = (sessionId: string, attempt: number) => {
    // The mid-turn injection handler must be (re)registered on EVERY attempt
    // (including retries) so concurrently-arriving tasks reach the in-flight
    // turn. onPromptActive, by contrast, fires only on the first attempt.
    const needsInjectionHandler = options.setMidTurnHandler !== undefined;
    if (!needsInjectionHandler && (attempt !== 0 || !options.onPromptActive)) {
      return undefined;
    }
    return async () => {
      // Register the mid-turn injection handler now that the ACP prompt is
      // in-flight. Any task injected here calls client.prompt() concurrently
      // so the agent sees the new message via its Pushable input mid-turn
      // rather than waiting for the current turn to end. Each injected promise
      // is tracked so the turn can await all of them once it finishes.
      const injectTask = (submitted: QueueTask[]): void => {
        // brick a0182aed — a copy of an id already in flight is deferred, never sent twice.
        const injected = deferInFlightCopies(submitted);
        if (injected.length === 0) {
          return;
        }
        const injectedPromise = runInjectedPromptTask(sessionId, injected);
        // Track (await) this injected promise when EITHER the caller is waiting
        // for completion (unchanged), OR the backend returns a terminal for an
        // injected prompt (Claude). This is the root fix for the
        // "stuck red" bug: a Claude `--no-wait` injection that outlives the
        // primary must be awaited so its output folds into the record and its
        // delivery terminal is written before the turn's `finally` tears down
        // the event writer. A backend without a terminal (Codex / unknown)
        // stays fire-and-forget — never pushed, so it can't hold the turn open.
        // The result/error SEND gates above (the --no-wait contract) are
        // unchanged; only this await-tracking gate widens.
        // 493729fc F4: an absorb-backend (codex) injection is NEVER awaited,
        // even in wait-mode — pre-F1 adapters return no terminal for it, so
        // awaiting guaranteed a 30-min drain-backstop hit per occurrence. It is
        // tracked as an absorbed delivery instead; the containing turn's end
        // (or the owner-exit sweep) closes its lifecycle and answers the caller.
        const callerWaits = injected.some((task) => task.waitForCompletion);
        if (awaitInjectedPrompt || (callerWaits && !completeAbsorbedInjected)) {
          const tracked: TrackedInjectedDelivery = {
            promise: injectedPromise,
            contexts: injected.flatMap((task) => {
              const context = deliveryContextFor(task);
              return context ? [context] : [];
            }),
            settled: false,
          };
          // Same detached-rejection class as `newPendingSave` (subagent-boundary-write.ts):
          // `.finally()` returns a NEW promise inheriting `injectedPromise`'s
          // rejection, and `void` drops it unhandled. The rejection itself is
          // handled where `injectedPromise` is actually awaited; this chain
          // exists only to flip the `settled` flag.
          void injectedPromise
            .finally(() => {
              tracked.settled = true;
            })
            .catch(() => {});
          injectedDeliveries.push(tracked);
        }
      };
      if (options.setMidTurnHandler) {
        contextAlarmInjector = injectTask;
        options.setMidTurnHandler(injectTask);
      }
      if (attempt === 0 && options.onPromptActive) {
        try {
          await options.onPromptActive();
        } catch (error) {
          emitPromptHookError(error, options.verbose);
        }
      }
    };
  };

  // eslint-disable-next-line complexity -- 9beafe1c F1 obligation A2 requires NO await between the loop's final unsettled-check and the unregister, so the loop and the unregister must stay in one contiguous function; extracting the loop would put an await boundary between them
  const drainInjectedPrompts = async () => {
    // 9beafe1c F1 — two decisions live here and must stay SEPARATE:
    //   (1) AWAIT the in-flight injected prompts. Required, and the reason this
    //       drain exists: a Claude injection returns its own terminal and can
    //       outlive the primary, so the turn must fold its output in before the
    //       `finally` tears the event writer down.
    //   (2) STOP injecting. Only correct once the turn is genuinely closing.
    // The old code did (2) first and then blocked on (1) for up to the full
    // backstop, leaving the session injection-BLIND for that whole window. The
    // adapter's promptQueueing hands the turn over to the injected prompt and
    // returns a SYNTHETIC `end_turn` for the primary, so (1) cannot resolve
    // until the REAL agent turn ends — up to the 30-min backstop. Every message
    // arriving meanwhile was buffered (queue-owner-runtime.ts:827-834), emitted
    // `queued`, and landed only at the turn's `finally`: 27.5 min late in the
    // specimen, and racing acpx-ui's re-queued copy into a duplicate delivery.
    // The early unregister's stated justification — "the queue-owner loop could
    // start the next sequential task while an injected client.prompt() is still
    // running" — does not hold: that loop cannot call nextTask() until
    // runPromptTurn returns, which is strictly after this drain either way
    // (queue-owner-runtime.ts:842-1015).
    //
    // This drain is SHARED by the success call site and the failure one
    // (handlePromptFailure), and stays shared deliberately: TurnWatchdog tier 2
    // rejects with TurnResponseTimeoutError exactly when the end-of-turn marker
    // was seen but the response is overdue — the agent is alive and still
    // working — so scoping F1 to the success path would re-create the full
    // blind window there.
    //
    // Bound the wait with a backstop so a pathological injected prompt that
    // never settles can't wedge the queue owner forever — degrading to the
    // pre-fix behavior for that one stuck prompt only (strictly no worse than
    // the bug, and far rarer). Realistic "never resolves" triggers already
    // resolve safely: rejections are isolated inside the IIFE, and an owner
    // death rejects the pending client.prompt() (AgentDisconnectedError).
    let drainTimedOut = false;
    try {
      // A1: with nothing in flight there is nothing to await — keep this fast
      // path byte-for-byte today's behaviour (the `finally` still unregisters,
      // exactly as the old unconditional unregister did). This is what leaves
      // the common turn-failure shape, which has no injections in flight,
      // completely unchanged.
      if (injectedDeliveries.length === 0) {
        return;
      }
      const drainTimeoutMs = resolveInjectedDrainTimeoutMs();
      // brick://7531ef5c — the backstop is a SILENCE window: it fires only after
      // `drainTimeoutMs` with no inbound ACP message from the adapter. It used to
      // be a fixed deadline from the first entry into this drain, i.e. from the
      // main request's return — which the Claude adapter sends at the FIRST
      // mid-turn message. A worker still busy 30 min later then got a false
      // `idle`, its consumed injected delivery a `failed`/outcome-unknown, and
      // the next message started a SECOND turn beside the live one (lane A,
      // 2026-10-05: two agent loops editing one worktree).
      // Not timed from the injected prompt's submission either: an agent can
      // legitimately work longer than the window after an injection.
      // ⚠️ Only adapter OUTPUT re-arms it — never an injection or its settling,
      // or a steady message stream could hold a silent turn open forever (the
      // F1 shared-deadline row pins that). `0` ⇒ unbounded (existing contract).
      const drainEnteredAt = Date.now();
      // F1: while a tool call is OPEN the window is HELD (re-checked one window
      // from now, never fired). Its closing `tool_call_update` is itself inbound
      // adapter output, so timing resumes from the tool's completion.
      const drainDeadlineAt = (): number | undefined => {
        if (drainTimeoutMs <= 0) {
          return undefined;
        }
        if (openToolCalls.size > 0) {
          return Date.now() + drainTimeoutMs;
        }
        return Math.max(drainEnteredAt, lastAgentProgressAt) + drainTimeoutMs;
      };
      const emitDrainBackstopFired = (pending: number) => {
        // Diagnosable, NON-verbose-gated → owner.log (mirrors the idle-release
        // line at queue-owner-runtime.ts:784-786). The owner's stderr is its own
        // owner.log fd, never a --json-strict client's JSON-RPC stream.
        process.stderr.write(
          `[acpx] injected-prompt drain backstop fired for session ${record.acpxRecordId} ` +
            `after ${drainTimeoutMs}ms without adapter output; finalizing with ${pending} injected prompt(s) still pending\n`,
        );
      };
      while (true) {
        const unsettled = injectedDeliveries.filter((delivery) => !delivery.settled);
        if (unsettled.length === 0) {
          // A2: the clean exit. NO await stands between this check and the
          // unregister in the `finally`, so an injection cannot land in that
          // gap and have its terminal written after the event writer tears
          // down — the stuck-red bug the drain-await was built to fix.
          break;
        }
        // Re-read every pass: progress since the last pass moves the deadline.
        const deadlineAt = drainDeadlineAt();
        const remainingMs = deadlineAt === undefined ? 0 : deadlineAt - Date.now();
        if (deadlineAt !== undefined && remainingMs <= 0) {
          // A full silence window elapsed — a non-positive timeout would mean
          // "unbounded" to the backstop, so finalize here instead. This is the
          // ONLY place the backstop fires: a timer expiry below just loops back
          // here, where the adapter's progress since then is re-checked.
          emitDrainBackstopFired(unsettled.length);
          drainTimedOut = true;
          break;
        }
        // A timeout here is not yet a verdict — loop and re-check progress.
        // The synthetic pass below iterates the live set, so an injection that
        // landed during this await still gets its terminal.
        await drainInjectedPromptsWithBackstop(
          unsettled.map((delivery) => delivery.promise),
          remainingMs,
          () => {},
        );
        // Either that set settled — but the handler is still registered, so a
        // NEW injection may have arrived while we waited, loop and drain it too
        // — or the timer expired and the top of the loop decides. This
        // TERMINATES: the set only fails to close while the agent keeps
        // producing output, which is exactly when the turn must stay open.
      }
    } finally {
      // A1: the turn is genuinely closing — stop injecting. Reached on EVERY
      // exit path: the empty-set fast path, the clean drain, the backstop
      // timeout, and a throw. Doing it here rather than before the await also
      // FREEZES `injectedDeliveries` for the synthetic pass below, so nothing
      // can be appended to it mid-iteration.
      contextAlarmInjector = undefined;
      options.setMidTurnHandler?.(undefined);
    }
    // C3 (G2 completeness): the backstop fired with injected prompts still
    // pending. Their own late terminal may never come (the response is withheld
    // forever), so write one now — the exactly-one-terminal invariant is held by
    // terminalDeliveryKeys, which suppresses any late IIFE terminal for the same
    // delivery. Not a "completed" terminal by design (Defect-B dedup won't dedup
    // a resend): the message may have run, hence the detailCode + copy (D3, Q3).
    // F1 obligation: iterate the set CURRENT at backstop time, never the
    // snapshot handed to the last backstop pass — an injection accepted after
    // that snapshot would otherwise reach the writer teardown with no terminal
    // at all, breaking exactly-one-terminal.
    if (drainTimedOut) {
      for (const delivery of injectedDeliveries) {
        if (delivery.settled) {
          continue;
        }
        for (const context of delivery.contexts) {
          await appendDeliveryTerminal(context, "failed", {
            error: {
              code: 0,
              // The outcome-unknown wording is CONTRACTED and shared by the two
              // codes that mean "may have reached the model" — this one and
              // ABSORBED_TURN_NEVER_ENDED, which is where the constant takes its
              // name. Read from the single source so a reword cannot land on one
              // emitter and silently leave the other behind; the detail code here
              // is unchanged and stays INJECTED_RESPONSE_TIMEOUT.
              message: ABSORBED_TURN_NEVER_ENDED_MESSAGE,
              detailCode: "INJECTED_RESPONSE_TIMEOUT",
            },
          });
        }
      }
    }
    injectedDeliveries.length = 0;
  };

  // brick 570d2570 — what the owner's close sweep writes if it lands before this turn's own terminal: the turn's
  // `done` (with the stopReason, steer flag, watchdog recovery and turn-error note the runtime's own terminal would
  // carry) when it ended on its own, else nothing recorded (the close's code). Called at response time and again
  // after the late-update drain; `mainTurnEndedOnItsOwn` uses the reconciliation `appendMainTurnTerminals` applies.
  const recordMainTurnOwnEnd = (answer: {
    stopReason: RunPromptResult["stopReason"];
    turnError?: string;
    steered?: boolean;
  }): void => {
    const opens = mainMembers.flatMap((member) => (member.open ? [member.open] : []));
    if (opens.length === 0) {
      return;
    }
    const reconciliation = reconcileStopReasonWithMarker(
      answer.stopReason,
      endMarkerReasonThisTurn,
      {
        watchdogCancelSent,
        updatesAfterArm,
      },
    );
    if (!mainTurnEndedOnItsOwn(answer.stopReason, reconciliation)) {
      for (const open of opens) {
        delete open.ownEnd;
      }
      return;
    }
    const ownEnd = mainTurnOwnEnd(answer, reconciliation);
    for (const open of opens) {
      open.ownEnd = ownEnd;
    }
  };

  // UMQ §5.2 — gather at prompt send: the capture buffer's tasks join THIS prompt (User rows, then
  // `accepted` and main-delivery registration below) instead of being injected after it.
  const gatherCapturedMembers = async (): Promise<void> => {
    const gathered = deferInFlightCopies(options.takeGatheredTasks?.() ?? []);
    if (gathered.length === 0) {
      return;
    }
    options.batch?.push(...gathered);
    const started = await recordBatchStart(
      await leaveOutStoppedInjected(gathered.map(turnMemberForTask)),
    );
    for (const member of started.deduplicated) {
      await appendDeliveryTerminal(member.context, "done", { stopReason: "deduplicated" });
    }
    mainMembers.push(...started.delivered);
  };

  // brick 492f77e6 — the turn's own members that a person stopped end here (see `acceptAndLookAgain`).
  const leaveOutStoppedMembers = async (seen?: ReadonlySet<string>): Promise<void> => {
    const { stopped, noneLeft } = await takeStoppedMembers(seen);
    for (const member of stopped) {
      await appendDeliveryTerminal(member.context, "cancelled", { stopReason: "cancelled" });
    }
    if (noneLeft) {
      throw new StoppedBeforePromptError("stopped before the prompt was sent");
    }
    removeStoppedMembers(stopped);
  };

  const runPromptAttempt = async (sessionId: string, attempt: number) => {
    const promptStartedAt = Date.now();
    // Fresh watchdog state for this attempt (a retry re-arms cleanly, under a NEW
    // prompt id, so a late signal from the failed attempt cannot arm it).
    turnAbandoned = false;
    endMarkerReasonThisTurn = undefined;
    watchdogArmedBy = undefined;
    watchdogArmedAt = undefined;
    watchdogCancelSent = false;
    updatesAfterArm = 0;
    guardedPromptIdThisTurn =
      turnWatchdogArmingMode === "claude-prompt-lifecycle" ? crypto.randomUUID() : undefined;
    const promptId = guardedPromptIdThisTurn;
    await leaveOutStoppedMembers();
    if (attempt === 0) {
      // brick 6f461fe4 — the main members' User rows, with their `accepted`, right before the wire
      // (see `startMainMembers`). Kept by id on a retry or a split part (F2).
      await writeMemberRows(mainMembers);
      await gatherCapturedMembers();
    }
    // The seat's level as of this turn, and the detector visible to the turn-context
    // channel while this turn's prompt is composed (brick 4f3fa88c). Beside it, whether the
    // seat's name is still generic (brick af61569e): read HERE, outside the turn-context
    // budget, so a person's rename between turns ends the ⟦SEAT-UNNAMED⟧ line on the very next
    // turn — the `seat-name` provider only reads the flag.
    await Promise.all([contextAlarm.refreshLevel(), refreshSeatNameTurnFlag(record)]);
    const stopped = await acceptAndLookAgain(mainMembers, async (member) => {
      await appendDeliveryEvent(member.context, "accepted");
      if (member.open) {
        // brick 570d2570 — from here a session close that cuts this turn can terminalize it from the owner's exit.
        registerOpenMainTurnDelivery(record.acpxRecordId, member.open);
      }
    });
    await leaveOutStoppedMembers(stopped);
    for (const member of mainMembers) {
      // brick e09628a1 — counted from before the prompt is sent; a retry keeps the first registration (E4).
      if (member.context) {
        consumptionTracker?.register(member.context.messageId, "main");
      }
    }
    const turnPrompt = composeTurnPrompt(mainMembers, options.split);
    const unregisterContextAlarm = registerContextAlarmDetector(sessionId, contextAlarm);
    const promptStartedHook = buildPromptStartedHook(sessionId, attempt);
    const response = await measurePerf("runtime.prompt.agent_turn", async () => {
      const turnPromise = runPromptTurn({
        client,
        sessionId,
        prompt: turnPrompt.prompt,
        timeoutMs: options.timeoutMs,
        conversation,
        // The reply follows the LAST member's User row.
        promptMessageId: mainMembers.at(-1)?.userMessageId,
        messageId: turnPrompt.messageId,
        ...(turnPrompt.batchMeta ? { batchMeta: turnPrompt.batchMeta } : {}),
        ...(promptId !== undefined ? { promptId } : {}),
        ...(options.bareCommand ? { bareCommand: true } : {}),
        onPromptStarted: async () => {
          cancelIfStoppedWhileSending(mainMembers);
          await promptStartedHook?.();
        },
        // brick 570d2570 (C3) — the turn's own end, recorded the moment the response arrives (before the drain).
        onPromptResponse: (answer) => {
          const turnError = turnErrorFromMeta(answer._meta);
          recordMainTurnOwnEnd({
            stopReason: answer.stopReason,
            ...(turnError !== undefined ? { turnError } : {}),
            ...(steeredFromMeta(answer._meta) ? { steered: true } : {}),
          });
        },
      });
      if (!turnWatchdogEnabled) {
        return await turnPromise;
      }
      // Bound the await against a withheld response. The watchdog only arms once
      // an arming signal reaches one of the taps above (`turnWatchdogArming`);
      // until then this is a plain `await turnPromise`.
      const watchdog = new TurnWatchdog({
        timeoutMs: resolveTurnResponseTimeoutMs(),
        sessionId: record.acpxRecordId,
        onTier1: () => {
          watchdogCancelSent = true;
          void client.requestCancelActivePrompt().catch(() => {
            // Best effort: the nudge either settles the withheld prompt or tier 2
            // bounds it. Never let the cancel's own failure escape the watchdog.
          });
        },
        onTier2Abandon: () => {
          turnAbandoned = true;
        },
        log: (tier, elapsedMs) => {
          // X4 — the watchdog names itself as the origin of what follows, in the
          // stream (activity-neutral), ahead of the `session/cancel` it is about to
          // send. Queued with the wire messages so it keeps their order.
          pendingMessages.push({
            jsonrpc: "2.0",
            method: TURN_WATCHDOG_EVENT_METHOD,
            params: {
              tier,
              sessionId: record.acpxRecordId,
              promptId: guardedPromptIdThisTurn ?? null,
              armedBy: watchdogArmedBy ?? null,
              markerReason: endMarkerReasonThisTurn ?? null,
              armedAt:
                watchdogArmedAt !== undefined ? new Date(watchdogArmedAt).toISOString() : null,
              overdueMs: elapsedMs,
              action: tier === 1 ? "cancel" : "abandon",
              at: new Date().toISOString(),
            },
          } as AcpJsonRpcMessage);
          // Diagnosable, NON-verbose-gated → owner.log (mirrors the drain-backstop
          // line). The owner's stderr is its own owner.log fd, never a client's
          // JSON-RPC stream. The prefix is what the firing census greps for.
          process.stderr.write(
            `[acpx] turn-completion watchdog tier ${tier} for session ${record.acpxRecordId}: ` +
              `end-of-turn marker seen, response overdue ${elapsedMs}ms ` +
              `promptId=${guardedPromptIdThisTurn ?? "-"} armedBy=${watchdogArmedBy ?? "-"}\n`,
          );
        },
      });
      activeTurnWatchdog = watchdog;
      try {
        return await watchdog.guard(turnPromise);
      } finally {
        activeTurnWatchdog = undefined;
        watchdog.dispose();
      }
    }).finally(unregisterContextAlarm);
    // brick 570d2570 — re-recorded after the late-update drain with the reconciliation `appendMainTurnTerminals`
    // will use, so a close in the remaining gap writes exactly the terminal this turn would have written.
    recordMainTurnOwnEnd(response);
    // The primary ACP prompt resolved. That may be a real turn end OR the
    // adapter handing the turn over to an injected prompt, so keep injecting
    // while any injected prompt is still unsettled; stop only once they are
    // (9beafe1c F1).
    await drainInjectedPrompts();
    emitPromptPerfMetric(promptStartedAt, options.verbose);
    return response;
  };

  const handlePromptFailure = async (error: unknown, attempt: number): Promise<"retry"> => {
    // Drain in-flight injected prompts (and stop injecting once they settle)
    // before deciding whether to retry or fail — mirrors the success path.
    await drainInjectedPrompts();
    await completeAbsorbedInjectedDeliveries("failed", {
      error: deliveryErrorFrom(error),
    });
    if (error instanceof StoppedBeforePromptError) {
      throw error;
    }
    const snapshot = client.getAgentLifecycleSnapshot();
    if (splitsOnOverflow(error)) {
      // §22.1 — the same prompt cannot fit on a retry; the owner splits it instead.
      return await failRuntimePrompt(error, snapshot);
    }
    if (
      shouldRetryRuntimePrompt(
        error,
        attempt,
        options.promptRetries ?? 0,
        snapshot,
        () => promptTurnHadSideEffects,
      )
    ) {
      await waitBeforePromptRetry(
        error,
        attempt,
        options.promptRetries ?? 0,
        options.suppressSdkConsoleErrors,
      );
      return promptTurnHadSideEffects ? await failRuntimePrompt(error, snapshot) : "retry";
    }
    return await failRuntimePrompt(error, snapshot);
  };

  const failRuntimePrompt = async (
    error: unknown,
    snapshot: ReturnType<AcpClient["getAgentLifecycleSnapshot"]>,
  ): Promise<never> => {
    promptTurnActive = false;
    applyLifecycleSnapshotToRecord(record, snapshot);
    emitPromptDisconnectNotice(snapshot, options.verbose);
    const normalizedError = normalizeOutputError(error, { origin: "runtime" });
    await flushPendingMessages(false).catch(() => {
      // best effort while bubbling prompt failure
    });
    await appendMainFailedTerminal(error, {
      code: normalizedError.acp?.code ?? 0,
      message: normalizedError.message,
      detailCode: normalizedError.detailCode ?? "",
    });
    output.flush();
    record.lastUsedAt = isoNow();
    applyConversation(record, conversation);
    record.acpx = acpxState;
    const propagated = error instanceof Error ? error : new Error(formatErrorMessage(error));
    (propagated as { outputAlreadyEmitted?: boolean }).outputAlreadyEmitted =
      sawAcpMessage && !(error instanceof PermissionPromptUnavailableError);
    (propagated as { normalizedOutputError?: unknown }).normalizedOutputError = normalizedError;
    attachEffectiveAccountMetadata(propagated, client.getEffectiveAccountMetadata());
    throw propagated;
  };

  const runPromptWithRetries = async (sessionId: string) => {
    promptTurnActive = true;
    promptEverSubmitted = true;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await runPromptAttempt(sessionId, attempt);
        } catch (error) {
          if ((await handlePromptFailure(error, attempt)) === "retry") {
            continue;
          }
        }
      }
    } finally {
      // Brick af61569e — after every turn ends, success or failure: an agent that renamed its own
      // seat mid-turn gets no ⟦SEAT-UNNAMED⟧ line on the next turn even if that turn's own
      // start-of-turn read fails (a failed read keeps the last value). Never throws.
      await refreshSeatNameTurnFlag(record);
    }
  };

  // brick e18c10a3 — what this turn was started with; a set accepted mid-turn is the NEXT turn's.
  let pinsAtTurnStart: TurnStartPins | undefined;
  const savePromptSuccess = async (response: Awaited<ReturnType<typeof runPromptTurn>>) => {
    await flushPendingMessages(false);
    output.flush();
    const now = isoNow();
    record.lastUsedAt = now;
    // NOTE: We intentionally do NOT touch `record.closed` / `record.closedAt` here.
    // Under the session-lifecycle-state ownership model (see
    // src/session/persistence/repository.ts docs + DESIGN.md), `closed` is
    // UI-authored user intent. Silently re-opening a closed session on any
    // successful turn violates that intent. `runSessionPrompt` already refuses to
    // run against a closed record (throws SessionClosedError), so reaching this
    // point means the session was open when the turn started and should remain
    // open — the default already on disk. Route any future lifecycle write here
    // through writeSessionRecordWithLifecycle.
    record.protocolVersion = client.initializeResult?.protocolVersion;
    record.agentCapabilities = client.initializeResult?.agentCapabilities;
    applyConversation(record, conversation);
    await mergeLatestDurablePreferencesFromDisk();
    applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
    // brick 6b7f8661 — the prompt-cache window anchor, at turn END: the next turn's
    // selection keeps the session on this subscription for an hour from here. The
    // acpxState re-sync below carries it into the persisted write.
    stampLastTurnSubscription(record);
    // P1 (brick e9f71106, ruling row (c)): the pi JSONL's length at this COMPLETED turn — a fork's floor. The
    // clone just below is what the persisted write is based on, so it must carry the field (it does).
    stampPiTranscriptWatermark(record);
    // Brick 2def626e (W6 §5b): where this COMPLETED turn ends — what a full copy of the session is cut at.
    stampLastCompleteTurnEnd(record);
    markForkCompactionDue(record, response.stopReason);
    // Served-truth surface (brick://07dd62c9): stamp what the harness ACTUALLY
    // served this turn (last assistant.message.model + derived effort) onto the
    // LIVE `acpx.served` block — never the desired pin. Best-effort; no-op for
    // non-Claude adapters. Re-sync acpxState so the finally re-merge (which bases
    // off acpxState) preserves the served block through to the persisted write.
    const servedModel = await captureServedState(record, pinsAtTurnStart).catch(() => undefined);
    acpxState = cloneSessionAcpxState(record.acpx);
    // Post-serve floor check (single path, both modes). Non-hard: warn + breadcrumb
    // + ACCEPT. --floor-hard + below floor: throw a loud terminal so the served-down
    // content is quarantined, never handed up as end_turn. The desired pin is never
    // mutated; the catch block below surfaces the delivery-failed terminal.
    const floorVerdict = await enforceModelFloorPostServe(record, {
      servedModel,
      pinsAtTurnStart,
      verbose: options.verbose,
      // A8/F2: this turn's writer is OPEN and holds the stream lock — the terminal error goes
      // through it (after the frames still buffered, to keep the stream's order), never through a
      // second writer that would wait on, or steal, the turn's own lock.
      appendToStream: async (message) => {
        await flushPendingMessages(false);
        await eventWriter.appendMessage(message, { checkpoint: false });
      },
    }).catch(() => ({ accept: true }) as const);
    acpxState = cloneSessionAcpxState(record.acpx);
    if (!floorVerdict.accept) {
      throw floorVerdict.error;
    }
    stopTotalTimer();
    return response;
  };

  // The main terminal of a turn the C1 watchdog's own cancel settled; false when the
  // watchdog had no part in how it ended.
  const appendWatchdogTurnTerminal = async (
    reconciliation: TurnWatchdogReconciliation,
  ): Promise<boolean> => {
    if (reconciliation.kind === "cut") {
      await appendMainTerminals("failed", {
        error: {
          code: 0,
          message: TURN_WATCHDOG_CANCELLED_MESSAGE,
          detailCode: TURN_WATCHDOG_CANCELLED_DETAIL_CODE,
        },
      });
      return true;
    }
    if (reconciliation.kind === "recovered") {
      await appendMainTerminals(recoveredDeliveryPhase(reconciliation) ?? "done", {
        stopReason: reconciliation.stopReason,
        recoveredBy: "turn-watchdog",
      });
      return true;
    }
    return false;
  };

  const appendMainTurnTerminals = async (
    response: Awaited<ReturnType<typeof runPromptTurn>>,
  ): Promise<void> => {
    // Q2 (brick a147982f X3): when the watchdog's OWN tier-1 cancel settled a
    // turn that had already ended, the delivery terminal reports what the
    // arming signal said (`recoveredBy` marks it); when that cancel cut a turn
    // still producing output, it is `failed / TURN_WATCHDOG_CANCELLED`. Any
    // other cancel stays `cancelled`. The raw stopReason still flows to the
    // caller's RunPromptResult below.
    const reconciliation = reconcileStopReasonWithMarker(
      response.stopReason,
      endMarkerReasonThisTurn,
      { watchdogCancelSent, updatesAfterArm },
    );
    const terminalStopReason = response.stopReason;
    // Absorbed (codex) deliveries keep their phase mapping off the reconciled
    // outcome; they never carry the watchdog's failure code.
    const absorbedPhase =
      recoveredDeliveryPhase(reconciliation) ?? deliveryPhaseForStopReason(terminalStopReason);
    await completeAbsorbedInjectedDeliveries(
      absorbedPhase,
      absorbedPhase === "cancelled" ? { stopReason: "cancelled" } : { stopReason: null },
    );
    if (await appendWatchdogTurnTerminal(reconciliation)) {
      return;
    }
    // brick 4ec33f59 — a turn that FAILED HARD still terminates `done`,
    // because the ACP wire StopReason union has no `"error"` member. The
    // adapter reports the failure out of band (`_meta.piAcp.turnError`) and
    // `runPromptTurn` reads it. Carry it here, or the failure reaches nobody:
    // the terminal falls back to EMPTY_DELIVERY_ERROR and acpx-ui renders a
    // clean success for a turn that failed. It stays a `done` — the message
    // WAS delivered and the model DID take the turn, so nothing here may
    // become a failure phase or acquire a resend verdict; it reports, it does
    // not instruct.
    //
    // ⚠️ DO NOT "SIMPLIFY" THIS TO ALWAYS PASS AN `error`, and do not drop the
    // emptiness check in `turnErrorFromMeta`. `buildDeliveryEvent` substitutes
    // EMPTY_DELIVERY_ERROR (`{code:0, message:""}`) whenever `error` is
    // absent, so acpx sends an error object on EVERY done, successful or not.
    // acpx-ui treats a NON-EMPTY `message` as the failure note — so passing an
    // empty-message error unconditionally would stamp "the turn reported an
    // error" onto EVERY SUCCESSFUL TURN IN THE APP. From inside this file that
    // guard looks like defensive clutter; the reason lives in acpx-ui, whose
    // control `4ec33f59 CONTROL: a clean 'done' invents no note` goes red the
    // moment this widens. The acpx-side control below pins the same property.
    // TWO explainers meet at this seam — the token-CEILING one (0095b715) and
    // the RATE-LIMIT one (bb23a7fa / 5aacdba2). Both must still reach the user;
    // the precedence between them lives in `turnErrorForDeliveryTerminal`, so
    // that it is one testable function rather than a rule spelled out here.
    const turnErrorForTerminal = await turnErrorForDeliveryTerminal(
      terminalStopReason,
      response.turnError,
      record.acpx?.current_model_id,
      process.env,
    );
    await appendMainTerminals(deliveryPhaseForStopReason(terminalStopReason), {
      stopReason: toDeliveryStopReason(terminalStopReason),
      // brick ddd76838 — forward the adapter's steer-ack flag so the
      // delivery record says "absorbed steer", not a bare end_turn.
      ...(response.steered ? { steered: true } : {}),
      ...(turnErrorForTerminal
        ? { error: { code: 0, message: turnErrorForTerminal, detailCode: "" } }
        : terminalStopReason === "cancelled"
          ? // brick 21b73df0 — same mark as a steered prompt's (`handleInjectedPromptResponse`).
            { error: cancelledDeliveryError(response.withdrawn === true) }
          : {}),
    });
  };

  // UMQ §22.1 — codex-acp and pi-acp report a context overflow as a turn that ENDED (`end_turn`): pi
  // with the provider's message on `_meta.piAcp.turnError`, codex with its own sentence as the turn's
  // only reply. For a batch of N >= 2 that is the split trigger, not the members' `done`.
  const contextOverflowOfEndedTurn = (
    response: Awaited<ReturnType<typeof runPromptTurn>>,
  ): string | undefined => {
    if (options.batch === undefined || mainMembers.length < 2) {
      return undefined;
    }
    if (isContextOverflowText(response.turnError)) {
      return response.turnError;
    }
    const lastRow = mainMembers.at(-1)?.userMessageId;
    const reply = lastRow === undefined ? "" : agentTextAfterPrompt(conversation, lastRow);
    return isCodexContextOverflowReply(reply) ? reply : undefined;
  };

  // brick be6af6a4 — acpx's own lines after a Stop: into the stream and the conversation like the agent's text.
  const writeStopLines = async (): Promise<void> => {
    await flushPendingMessages(false).catch(() => {});
    for (const line of (await options.settleStoppedCommands?.()) ?? []) {
      const update = stopLineUpdate(record.acpSessionId, line);
      const message = stopLineMessage(update);
      pendingMessages.push(message);
      output.onAcpMessage(message);
      acpxState = recordConversationSessionUpdate(conversation, acpxState, update);
    }
    output.flush();
  };

  // brick://b8e251eb: from here on the catch below writes the delivery terminal.
  // Everything above is the window the queue owner must terminalize itself — keep
  // this line IMMEDIATELY before the `try`.
  if (options.turnStart) {
    options.turnStart.turnOwnsTerminal = true;
  }
  try {
    return await withInterrupt(
      async () => {
        const { sessionId: activeSessionId, resumed, loadError } = await connectForPrompt();

        await applyPromptModelIfAdvertised({
          client,
          sessionId: activeSessionId,
          requestedModel: requestedTurnModel(record, sessionOptions),
          requestedModelSource: sessionOptions?.modelSource,
          record,
          verbose: options.verbose,
          timeoutMs: options.timeoutMs,
        });
        acpxState = cloneSessionAcpxState(record.acpx);
        pinsAtTurnStart = turnStartPins(record);

        output.setContext({
          sessionId: record.acpxRecordId,
        });
        await liveCheckpoint.checkpoint();

        const response = await savePromptSuccess(await runPromptWithRetries(activeSessionId));
        const overflow = contextOverflowOfEndedTurn(response);
        if (overflow !== undefined) {
          throw new BatchContextOverflowError(new Error(overflow), mainMembers.length);
        }
        await appendMainTurnTerminals(response);
        promptTurnActive = false;

        return {
          ...toPromptResult(response.stopReason, record.acpxRecordId, client),
          record,
          resumed,
          loadError,
        };
      },
      async () => {
        const response = await client.cancelActivePrompt(INTERRUPT_CANCEL_WAIT_MS);
        await completeAbsorbedInjectedDeliveries("cancelled", {
          stopReason: "cancelled",
        }).catch(() => {});
        if (response?.stopReason === "cancelled") {
          await appendMainTerminals("cancelled", {
            stopReason: "cancelled",
          }).catch(() => {});
        }
        applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
        record.lastUsedAt = isoNow();
        applyConversation(record, conversation);
        await mergeLatestDurablePreferencesFromDisk().catch(() => {
          record.acpx = acpxState;
        });
        await flushPendingMessages(false).catch(() => {
          // best effort while process is being interrupted
        });
        if (ownClient) {
          await client.close();
        }
      },
    );
  } catch (error) {
    if (error instanceof StoppedBeforePromptError) {
      promptTurnActive = false;
      return cancelledDeferredCopyResult(record); // its terminals are written; the session stays warm and idle
    }
    const annotatedError = attachEffectiveAccountMetadata(
      error,
      client.getEffectiveAccountMetadata(),
    );
    if (error instanceof InterruptedError) {
      await completeAbsorbedInjectedDeliveries("cancelled", {
        stopReason: "cancelled",
      }).catch(() => {});
      await appendMainTerminals("cancelled", {
        stopReason: "cancelled",
      }).catch(() => {});
    } else {
      await completeAbsorbedInjectedDeliveries("failed", {
        error: deliveryErrorFrom(annotatedError),
      }).catch(() => {});
      await appendMainFailedTerminal(annotatedError, deliveryErrorFrom(annotatedError));
    }
    if (
      splitsOnOverflow(annotatedError) &&
      !(annotatedError instanceof BatchContextOverflowError)
    ) {
      throw new BatchContextOverflowError(annotatedError, mainMembers.length);
    }
    throw annotatedError;
  } finally {
    // brick 901ecf75 — first, so no throw below can strand a deferred message's open task. Every
    // awaited injected prompt has settled by here (both drain paths run before this point).
    handOverDeferredInjectedPrompts();
    unregisterAbsorbedDeliveries(record.acpxRecordId, absorbedInjectedDeliveries);
    for (const member of mainMembers) {
      if (member.open) {
        unregisterOpenMainTurnDelivery(record.acpxRecordId, member.open);
      }
    }
    if (options.verbose) {
      process.stderr.write(`[acpx] ${formatPerfMetric("prompt.total", stopTotalTimer())}\n`);
    } else {
      stopTotalTimer();
    }
    // brick be6af6a4 — a Stop's hold. ⚠️ Keep it ABOVE `clearEventHandlers`: what the agent still sends while
    // the turn is held (the stopped tool call's result, a background task's end) must reach the stream.
    await writeStopLines().catch(() => {
      // never let a stopped command keep the turn from ending
    });
    if (notifiedClientAvailable) {
      options.onClientClosed?.();
    }
    client.clearEventHandlers();
    if (ownClient) {
      await client.close();
    }
    if (!wakeRefused) {
      applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
    }
    applyConversation(record, conversation);
    await mergeLatestDurablePreferencesFromDisk().catch(() => {
      record.acpx = acpxState;
    });
    await liveCheckpoint.flush().catch(() => {
      // best effort on close
    });
    await mergeLatestDurablePreferencesFromDisk().catch(() => {
      record.acpx = acpxState;
    });
    await flushPendingMessages(false).catch(() => {
      // best effort on close
    });
    await preserveClosedState().catch(() => {
      // best effort on close
    });
    await eventWriter
      .appendMessage(
        {
          jsonrpc: "2.0",
          method: "acpx/turn",
          params: {
            phase: "idle",
            sessionId: record.acpxRecordId,
            at: new Date().toISOString(),
            subscription:
              record.acpx?.session_options?.subscription ?? record.acpx?.session_options?.profile,
            effort:
              record.acpx?.desired_config_options?.effort ?? record.acpx?.session_options?.effort,
          },
        },
        { checkpoint: false },
      )
      .catch(() => {
        // best effort on close
      });
    await closeEventWriter(true).catch(() => {
      // best effort on close
    });
  }
}

export async function runOnce(runOptions: RunOnceOptions): Promise<RunPromptResult> {
  // A one-shot exec binds the account exactly as `sessions new` does
  // (createSessionWithClient): no selection → the registry default, `auto` → a
  // concrete id. Without it an unbound exec spawned on the raw ~/.claude login
  // and a literal `auto` reached the profile lookup (brick eeca6037).
  const options: RunOnceOptions = {
    ...runOptions,
    // brick 45917618 §5.2 E2: a one-shot exec is a new agent session too — it starts at the
    // session root, so no per-invocation-folder `projects/<slug>/` appears either.
    cwd: effectiveCreateCwd(runOptions.cwd),
    sessionOptions: await bindDefaultAccountToSessionOptionsAsync(
      runOptions.sessionOptions,
      runOptions.agentCommand,
    ),
  };
  const output = options.outputFormatter;
  let promptTurnActive = false;
  let promptTurnHadSideEffects = false;
  const client = new AcpClient({
    agentCommand: options.agentCommand,
    cwd: absolutePath(options.cwd),
    mcpServers: options.mcpServers,
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    permissionPolicy: options.permissionPolicy,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    terminal: options.terminal,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    verbose: options.verbose,
    onAcpMessage: options.onAcpMessage,
    onAcpOutputMessage: (_direction, message) => output.onAcpMessage(message),
    onSessionUpdate: (notification) => {
      if (promptTurnActive) {
        promptTurnHadSideEffects = true;
      }
      options.onSessionUpdate?.(notification);
    },
    onClientOperation: (operation) => {
      if (promptTurnActive) {
        promptTurnHadSideEffects = true;
      }
      options.onClientOperation?.(operation);
    },
    onPermissionEscalation: (event) => {
      output.onPermissionEscalation(event);
      options.onPermissionEscalation?.(event);
    },
    sessionContext: execSessionContext(options),
    // P3a §4.5 (C11) — exec hosts an agent conversation too: refuse an unprimed create after the swap.
    requireOsPrimer: isOsCompatLinkInPlace(),
    sessionOptions: options.sessionOptions,
  });

  const runExecPromptAttempt = async (sessionId: string) => {
    return await measurePerf("runtime.exec.prompt", async () => {
      return await withTimeout(client.prompt(sessionId, options.prompt), options.timeoutMs);
    });
  };

  const runExecPromptWithRetries = async (sessionId: string) => {
    const maxRetries = options.promptRetries ?? 0;
    promptTurnActive = true;
    for (let attempt = 0; ; attempt++) {
      try {
        return await runExecPromptAttempt(sessionId);
      } catch (error) {
        if (shouldRetryPromptAttempt(error, attempt, maxRetries, () => promptTurnHadSideEffects)) {
          await waitBeforePromptRetry(error, attempt, maxRetries, options.suppressSdkConsoleErrors);
          if (!promptTurnHadSideEffects) {
            continue;
          }
        }
        promptTurnActive = false;
        throw error;
      }
    }
  };

  try {
    return await withInterrupt(
      async () => {
        await measurePerf("runtime.exec.start", async () => {
          await withTimeout(client.start(), options.timeoutMs);
        });
        const createdSession = await measurePerf("runtime.exec.create_session", async () => {
          return await withTimeout(
            client.createSession(absolutePath(options.cwd)),
            options.timeoutMs,
          );
        });
        const sessionId = createdSession.sessionId;
        const command = splitCommandLine(options.agentCommand);
        if (isCodexAcpCommand(command.command, command.args)) {
          await admitCodexSubscriptionTurn({
            weeklyCapPercent: options.codexSubscriptionCapWeeklyPercent ?? 90,
          });
        }
        const effectiveSessionOptions = withDefaultModelForNewSession(
          options.agentCommand,
          options.sessionOptions,
        );
        const execModelApply = await applyRequestedModelIfAdvertised({
          client,
          sessionId,
          requestedModel: effectiveSessionOptions?.model,
          modelSource: codexDefaultSource(
            options.agentCommand,
            effectiveSessionOptions?.modelSource,
          ),
          models: createdSession.models,
          advertisedConfigOptions: createdSession.configOptions,
          agentCommand: options.agentCommand,
          timeoutMs: options.timeoutMs,
        });
        // One-shot: no persisted record, so apply effort live for this turn only.
        // The post-model re-read applies here too — an `exec --model
        // <reasoning model> --reasoning-effort high` on a per-model ladder would
        // otherwise read the `session/new` snapshot, in which `effort` is not yet advertised,
        // and drop the depth for the one turn the whole command exists to run.
        await applyExecReasoningEffort({
          client,
          sessionId,
          reasoningEffort: effectiveSessionOptions?.reasoningEffort,
          advertised: advertisedAfterModelApply(execModelApply, createdSession.configOptions),
          modes: createdSession.modes,
          agentCommand: options.agentCommand,
          modelId: execModelApply.effectiveModelId ?? effectiveSessionOptions?.model,
          timeoutMs: options.timeoutMs,
          verbose: options.verbose,
        });

        output.setContext({
          sessionId,
        });

        const response = await runExecPromptWithRetries(sessionId);
        promptTurnActive = false;
        output.flush();
        return toPromptResult(response.stopReason, sessionId, client);
      },
      async () => {
        await client.cancelActivePrompt(INTERRUPT_CANCEL_WAIT_MS);
        await client.close();
      },
    );
  } finally {
    await client.close();
  }
}

export async function sendSessionDirect(options: SessionSendOptions): Promise<SessionSendResult> {
  // C1.2 "A flow's direct send": in pod mode this turn runs only in the pod that holds the session's lease —
  // refused FIRST, before the record write, the turn writer and its marker (brick 59070d68).
  await refuseFlowDirectSendOutsideItsPod(options.sessionId);
  // A-69 (3): the flows' direct send starts an adapter without an owner and without `sendSession`.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const record = await resolveSessionRecord(options.sessionId);
  const ownerOptions = resolveSessionOwnerOptions(record, options, {
    permissionModeExplicit: options.permissionModeExplicit,
  });
  persistSessionOwnerOptions(record, ownerOptionsToInput(ownerOptions));
  await writeSessionRecordAtBoundary(record);

  return await runSessionPrompt({
    sessionRecordId: options.sessionId,
    prompt: options.prompt,
    messageId: options.messageId,
    mcpServers: options.mcpServers,
    permissionMode: ownerOptions.permission_mode,
    resumePolicy: options.resumePolicy,
    nonInteractivePermissions: ownerOptions.non_interactive_permissions,
    permissionPolicy: options.permissionPolicy,
    authCredentials: options.authCredentials,
    authPolicy: ownerOptions.auth_policy,
    terminal: ownerOptions.terminal,
    outputFormatter: options.outputFormatter,
    onAcpMessage: options.onAcpMessage,
    onSessionUpdate: options.onSessionUpdate,
    onClientOperation: options.onClientOperation,
    onPermissionEscalation: options.onPermissionEscalation,
    timeoutMs: options.timeoutMs,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    verbose: options.verbose,
    promptRetries: options.promptRetries,
    sessionOptions: options.sessionOptions,
    client: options.client,
  });
}
