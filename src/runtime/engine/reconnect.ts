import type { SessionModeState } from "@agentclientprotocol/sdk";
import { sessionUsesClaudeCredentials } from "../../acp/agent-command.js";
import {
  ATRIUM_OS_FALLBACK_KEY,
  ATRIUM_OS_PRIMER_ERROR_KEY,
  ATRIUM_OS_REVISION_KEY,
} from "../../acp/atrium-os.js";
import type { AcpClient, SessionCreateResult, SessionForkResult } from "../../acp/client.js";
import {
  extractAcpError,
  extractAcpErrorDetails,
  formatAcpErrorMessage,
  formatErrorMessage,
  isAcpQueryClosedBeforeResponseError,
  isAcpResourceNotFoundError,
} from "../../acp/error-normalization.js";
import {
  acpxRoutesDepthMechanism,
  depthMechanismForAgentCommand,
  harnessIdForAgentCommand,
} from "../../acp/harness-capabilities.js";
import { rescueStrandedPiTranscriptForResume } from "../../acp/harness-config-dir.js";
import { RequestedModelUnsupportedError } from "../../acp/model-support.js";
import { InterruptedError, TimeoutError, withTimeout } from "../../async-control.js";
import { findProfile, loadProfileRegistry, transcriptAnchorDir } from "../../config/profiles.js";
import {
  ensureTranscriptAtConfigDir,
  ensureTranscriptAtActiveConfigDir,
  type TranscriptRecoveryResult,
} from "../../config/subscription-transcript.js";
import {
  ModelFloorUnmetError,
  SessionConfigOptionReplayError,
  SessionMaterialisationError,
  SessionModeReplayError,
  SessionModelReplayError,
  ConversationNotOpenedError,
  SessionResumeRequiredError,
} from "../../errors.js";
import { incrementPerfCounter } from "../../perf-metrics.js";
import { assertKnownPlanVersion, type SleepingFork } from "../../pod/create-plan.js";
import { isRecordedPidPossiblyAlive } from "../../process-identity.js";
import { normalizeEffortLevelForModel } from "../../session/config-option-application.js";
import { applyConfigOptionsToRecord } from "../../session/config-options.js";
import { resolveContextWindowHint } from "../../session/conversation-model.js";
import { codexDefaultPin } from "../../session/default-model.js";
import { applyDepthAsMode, applyDepthOutcomeToRecord } from "../../session/depth-application.js";
import {
  getDesiredConfigOptions,
  getDesiredModeId,
  getDesiredModelId,
  setDesiredConfigOption,
  setDesiredModelId,
  setCurrentModelId,
  setDesiredModelSource,
  syncAdvertisedModelState,
} from "../../session/mode-preference.js";
import {
  applyRequestedModelIfAdvertised,
  modesAfterModelApply,
} from "../../session/model-application.js";
import { guardServedModel, stampModelGuardBreadcrumb } from "../../session/model-guard.js";
import { recordAppliedOutputStyleOutcome } from "../../session/output-style.js";
import { writeSessionRecordAtBoundaryNow } from "../../session/persistence.js";
import type { SessionRecord, SessionResumePolicy } from "../../types.js";
import {
  applyLifecycleSnapshotToRecord,
  reconcileAgentSessionId,
  sessionHasRealAgentTurn,
} from "./lifecycle.js";
import {
  finishSleepingMaterialisation,
  forkCutForSleepingSession,
  forkTemplateForSleepingSession,
  type SleepingForkInherited,
} from "./sleeping-materialisation.js";

export type ConnectedSessionController = {
  hasActivePrompt: () => boolean;
  requestCancelActivePrompt: () => Promise<boolean>;
  setSessionMode: (modeId: string) => Promise<void>;
  setSessionModel: (modelId: string) => Promise<void>;
  setSessionConfigOption: (
    configId: string,
    value: string,
  ) => ReturnType<AcpClient["setSessionConfigOption"]>;
};

export type ConnectAndLoadSessionOptions = {
  client: AcpClient;
  record: SessionRecord;
  resumePolicy?: SessionResumePolicy;
  timeoutMs?: number;
  verbose?: boolean;
  activeController: ConnectedSessionController;
  onClientAvailable?: (controller: ConnectedSessionController) => void;
  onConnectedRecord?: (record: SessionRecord) => void;
  onSessionIdResolved?: (sessionId: string) => void;
  /**
   * brick://874fee67 — the output style the client was CONSTRUCTED with, so this
   * function can stamp `acpx.applied_output_style` with the same value the
   * session/new + resume `_meta` were composed from.
   *
   * Passed in rather than read back off the client on purpose: the caller holds
   * the one `sessionOptions` object it hands to both, so the two cannot diverge,
   * and `AcpClient` keeps the surface its many test doubles already implement.
   */
  outputStyle?: string;
};

export type ConnectAndLoadSessionResult = {
  sessionId: string;
  agentSessionId?: string;
  resumed: boolean;
  loadError?: string;
};

const SESSION_LOAD_UNSUPPORTED_CODES = new Set([-32601, -32602]);

function shouldFallbackToNewSession(error: unknown, record: SessionRecord): boolean {
  if (isHardReconnectFailure(error)) {
    return false;
  }
  const acp = extractAcpError(error);
  if (isAcpResourceNotFoundError(error) || isUnsupportedSessionLoadAcpError(acp)) {
    return !sessionHasRealAgentTurn(record);
  }

  return !sessionHasRealAgentTurn(record) && isFallbackSafeEmptySessionError(error, acp);
}

function isHardReconnectFailure(error: unknown): boolean {
  return error instanceof TimeoutError || error instanceof InterruptedError;
}

function isUnsupportedSessionLoadAcpError(acp: ReturnType<typeof extractAcpError>): boolean {
  return !!acp && SESSION_LOAD_UNSUPPORTED_CODES.has(acp.code);
}

function isFallbackSafeEmptySessionError(
  error: unknown,
  acp: ReturnType<typeof extractAcpError>,
): boolean {
  return isAcpQueryClosedBeforeResponseError(error) || acp?.code === -32603;
}

function requiresSameSession(resumePolicy: SessionResumePolicy | undefined): boolean {
  return resumePolicy === "same-session-only";
}

function makeSessionResumeRequiredError(params: {
  record: SessionRecord;
  reason: string;
  cause?: unknown;
}): SessionResumeRequiredError {
  return new SessionResumeRequiredError(
    `Persistent ACP session ${params.record.acpSessionId} could not be resumed: ${params.reason}`,
    {
      cause: params.cause instanceof Error ? params.cause : undefined,
    },
  );
}

async function replayDesiredMode(params: {
  client: AcpClient;
  sessionId: string;
  desiredModeId: string | undefined;
  previousSessionId: string;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<void> {
  if (!params.desiredModeId) {
    return;
  }

  try {
    await withTimeout(
      params.client.setSessionMode(params.sessionId, params.desiredModeId),
      params.timeoutMs,
    );
    if (params.verbose) {
      process.stderr.write(
        `[acpx] replayed desired mode ${params.desiredModeId} on reconnected ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
      );
    }
  } catch (error) {
    throw new SessionModeReplayError(
      `Failed to replay saved session mode ${params.desiredModeId} on reconnected ACP session ${params.sessionId}: ${formatErrorMessage(error)}`,
      {
        cause: error instanceof Error ? error : undefined,
        retryable: true,
      },
    );
  }
}

// brick://5bac5564 Layer B belt (grandfather legacy): a replay of an IMPLICIT Fable
// desired pin is force-redirected to the non-Fable default (+ provenance/breadcrumb);
// absent provenance (legacy) is left alone. Post the resolution-tier guard this is a
// near-noop safety net for a Fable pin that slipped through non-explicit.
function guardDesiredModel(
  record: SessionRecord,
  desiredModelId: string,
): ReturnType<typeof guardServedModel> {
  return guardServedModel({
    requestedModel: desiredModelId,
    modelSource: record.acpx?.session_options?.model_source,
    availableModels: record.acpx?.available_models,
  });
}

function guardReplayDesiredModel(record: SessionRecord, desiredModelId: string): string {
  const guarded = guardDesiredModel(record, desiredModelId);
  if (guarded.forced && guarded.blocked) {
    setDesiredModelSource(record, "guard-forced");
    stampModelGuardBreadcrumb(record, {
      blocked: guarded.blocked,
      forcedTo: guarded.model ?? desiredModelId,
      source: "reconnect-belt",
    });
  }
  return guarded.model ?? desiredModelId;
}

function pinServedDefault(record: SessionRecord, served: string | undefined): string | undefined {
  setDesiredModelId(record, served);
  return served;
}

/** The turn's checkpoints overlay the model stored on disk, so a moved default must be there first. */
async function persistMovedDefault(
  record: SessionRecord,
  before: string | undefined,
  now: string | undefined,
): Promise<void> {
  if (now !== undefined && now !== before) {
    await writeSessionRecordAtBoundaryNow(record);
  }
}

async function replayDesiredModel(params: {
  client: AcpClient;
  sessionId: string;
  desiredModelId: string | undefined;
  previousSessionId: string;
  record: SessionRecord;
  models: import("../../acp/client.js").SessionLoadResult["models"] | undefined;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<string | undefined> {
  if (!params.desiredModelId) {
    return undefined;
  }

  const desiredModelId = guardReplayDesiredModel(params.record, params.desiredModelId);
  // brick c476e539: a pin nobody named follows what Codex serves; a named one is refused below.
  const modelSource = codexDefaultPin(params.record);

  try {
    // ⚠️ THE SAME DISPATCHER THE APPLY PATH USES — not a second implementation.
    //
    // F-9: B3 gave the APPLY path a config-option arm and left THIS path on the
    // generic `assertRequestedModelSupported`, which throws whenever `models` is
    // undefined — the exact shape of a harness that advertises no ACP models at
    // all. So `set model` on such a harness reported success, persisted the pin, and every
    // later turn then died here — returning rc=0 with EMPTY CONTENT, which is why
    // the rc was not the evidence. That re-created brick 2efdf8b2 in a worse form
    // than B0 shipped, because B0 at least refused loudly and wrote nothing.
    //
    // The advertisement comes off the record because `applyConfigOptionsToRecord`
    // has already run for this resume/load (runReumeRuntimeSession /
    // runLoadRuntimeSession), so it is THIS connection’s options, not a stale set.
    const outcome = await applyRequestedModelIfAdvertised({
      client: params.client,
      sessionId: params.sessionId,
      requestedModel: desiredModelId,
      modelSource,
      models: params.models,
      advertisedConfigOptions: params.record.acpx?.config_options,
      agentCommand: params.record.agentCommand,
      timeoutMs: params.timeoutMs,
      context: "replay",
    });
    if (!outcome.applied) {
      return undefined;
    }
    if (params.verbose) {
      process.stderr.write(
        `[acpx] replayed desired model ${desiredModelId} on reconnected ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
      );
    }
    return modelSource
      ? pinServedDefault(params.record, outcome.effectiveModelId)
      : params.desiredModelId;
  } catch (error) {
    throw toModelReplayError(error, {
      desiredModelId: params.desiredModelId,
      sessionId: params.sessionId,
      servedModelId: params.models?.currentModelId,
      // Only the "advertises a model SET that LACKS the pin" case is a floor
      // violation (below). A target advertising NO model metadata at all is a
      // capability mismatch, not a serving downgrade — keep the generic error.
      hasAdvertisedModels: params.models !== undefined,
    });
  }
}

// Map a failed desired-model replay to the right terminal. Harden the "target
// can't serve the pinned model" case (brick://07dd62c9 §5A): when the reconnected
// / failed-over session advertises a model set that does NOT include the pinned
// model, the desired model IS a pinned floor the target cannot meet — surface it
// as a LOUD ModelFloorUnmetError (detailCode 'model-floor-unmet' → acpx-ui banner
// + parent-visible terminal mirror, observed served model = what the target IS
// serving) instead of a generic SESSION_MODEL_REPLAY_FAILED that reads as an
// internal replay hiccup. Retryable is preserved; the failover loop is already
// bounded (terminates on all-siblings-exhausted), so this never deadlocks. A
// target advertising NO model metadata (no generic model support) and other replay
// failures (network/timeout) keep the generic retryable SessionModelReplayError.
function toModelReplayError(
  error: unknown,
  params: {
    desiredModelId: string;
    sessionId: string;
    servedModelId: string | undefined;
    hasAdvertisedModels: boolean;
  },
): Error {
  if (error instanceof RequestedModelUnsupportedError && params.hasAdvertisedModels) {
    return new ModelFloorUnmetError({
      pinnedModel: params.desiredModelId,
      servedModel: params.servedModelId,
      phase: "post-serve",
      detail: "reconnected/failover target advertises a model set that lacks the pinned model",
    });
  }
  return new SessionModelReplayError(
    `Failed to replay saved session model ${params.desiredModelId} on reconnected ACP session ${params.sessionId}: ${formatErrorMessage(error)}`,
    {
      cause: error instanceof Error ? error : undefined,
      retryable: true,
    },
  );
}

async function replayDesiredConfigOptions(params: {
  client: AcpClient;
  sessionId: string;
  desiredConfigOptions: Record<string, string>;
  desiredModelId?: string;
  previousSessionId: string;
  record: SessionRecord;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<string[]> {
  const declined: string[] = [];
  const normalizedDesiredConfigOptions: Array<[configId: string, value: string]> = [];
  // ⚠️ A DEPTH REQUEST ON A `mode` HARNESS IS NOT A CONFIG OPTION, AND REPLAYING
  // IT AS ONE IS A GUARANTEED ERROR EVERY RECONNECT. The mode arm persists the
  // request as `desired_config_options.effort` (it is the desired depth, and the
  // record shape is read elsewhere), but pi carries depth on `session/set_mode`
  // and its config id is `thought_level` — so this loop sent
  // `session/set_config_option {configId:"effort"}` on every reconnect and pi
  // answered `-32602 Unknown config option: effort` (measured at the wire
  // 2026-09-08). `replayDesiredMode`, which runs just before this, restores the
  // depth properly from `desired_mode_id`; this skip only stops acpx recording a
  // "declined" option for a request that WAS honoured, one call earlier.
  const depthReplayedAsMode = depthMechanismForAgentCommand(params.record.agentCommand) === "mode";
  const replayable = Object.entries(params.desiredConfigOptions).filter(
    ([configId]) => !(depthReplayedAsMode && configId === "effort"),
  );
  for (const [configId, value] of replayable) {
    const replayValue = replayConfigOptionValue(configId, value, params.desiredModelId);
    try {
      await withTimeout(
        params.client.setSessionConfigOption(params.sessionId, configId, replayValue),
        params.timeoutMs,
      );
      if (replayValue !== value) {
        normalizedDesiredConfigOptions.push([configId, replayValue]);
      }
      if (params.verbose) {
        process.stderr.write(
          `[acpx] replayed desired config option ${configId} on reconnected ACP session ${params.sessionId} (previous ${params.previousSessionId})\n`,
        );
      }
    } catch (error) {
      // A returning call means the agent DECLINED the option — degrade with a
      // visible warning and proceed with the turn. Only a transport failure
      // rethrows. See handleConfigOptionReplayError.
      // brick://874fee67 F6: a decline is an OUTCOME the record has to reflect.
      // Swallowing it here and stamping `applied` from the REQUEST is how acpx
      // came to log "rejected ... NOT in effect" and record the opposite.
      if (
        handleConfigOptionReplayError({
          configId,
          error,
          sessionId: params.sessionId,
          verbose: params.verbose,
        })
      ) {
        declined.push(configId);
      }
    }
  }
  for (const [configId, value] of normalizedDesiredConfigOptions) {
    setDesiredConfigOption(params.record, configId, value);
  }
  return declined;
}

// Decide how a config-option replay failure is handled.
//
// ⚠️ THE RULE IS ABOUT THE KIND OF FAILURE, NOT THE NAME OF THE OPTION
// (brick://874fee67 F1). It used to be scoped to `effort` alone, and that scoping
// KILLED SESSIONS: a per-subscription custom output style is not resolvable after
// an auto-failover moves the session to another `CLAUDE_CONFIG_DIR`, the adapter
// honestly declines to advertise it, acpx replayed it anyway, and the rethrow
// took the whole turn down — the user got NO REPLY AT ALL. Auto-failover is ON by
// default and re-picks the subscription every turn, so that was the ordinary path
// for any session carrying a custom style, not an edge case.
//
// WHY TOLERATING ANY OPTION IS SAFE, structurally rather than by hope: everything
// in `desired_config_options` is a PREFERENCE, because the two things that are
// correctness PINS cannot be in there. `setDesiredConfigOption`
// (`session/mode-preference.ts`) early-returns for `mode` and `model`, so the
// record slot this loop iterates can never hold them; they have their own replay
// paths with their own error handling (`replayDesiredModel` /
// `SessionModelReplayError`, and the model-floor check above). A preference that
// the reconnected backend will not accept should degrade with a warning; it must
// never cost the user their turn.
//
// The pin is KEPT in the record either way, so if a later turn lands back on a
// subscription where the option resolves, the replay simply succeeds again.
//
// WHAT STILL RETHROWS: a transport failure — timeout or interrupt, i.e. no ACP
// payload at all. That is not the agent declining; it is us not knowing what
// happened, and proceeding would build a turn on an unverified assumption.
// `extractAcpError` is the discriminator, and it is the one that matters here.
function handleConfigOptionReplayError(params: {
  configId: string;
  error: unknown;
  sessionId: string;
  verbose?: boolean;
}): boolean {
  if (extractAcpError(params.error)) {
    warnConfigOptionReplayDegraded(params);
    return true; // DECLINED by the agent — the caller must record that outcome
  }
  throw new SessionConfigOptionReplayError(
    // formatAcpErrorMessage, not formatErrorMessage: a JSON-RPC fault's `message`
    // is the generic "Internal error" while the actual diagnosis sits in
    // `data.details`. Surfacing only the former is what made this failure
    // undiagnosable in the field (F2).
    `Failed to replay saved session config option ${params.configId} on reconnected ACP session ${params.sessionId}: ${formatAcpErrorMessage(params.error)}`,
    {
      cause: params.error instanceof Error ? params.error : undefined,
      retryable: true,
    },
  );
}

// The degradation must be VISIBLE. A preference that silently stops applying is
// the "control that lies" failure this feature is built to forbid — the user
// would get a reply in the wrong style with nothing anywhere saying so.
//
// `effort` is the ONE carve-out, and only on VERBOSITY, never on tolerance: some
// models (e.g. Haiku 4.x; 5.x accepts it) advertise an `effort` option at
// session/new yet have the adapter reject mutating it, so this fires routinely for a case the creation
// path already absorbs deliberately (`setConfigOptionWithEffortFallback` —
// "layer on top, never break"). Warning unconditionally there would print noise
// on every reconnect of every such session. Any other option reaching this branch
// is a real, unexplained loss of a setting the user asked for.
function warnConfigOptionReplayDegraded(params: {
  configId: string;
  error: unknown;
  sessionId: string;
  verbose?: boolean;
}): void {
  if (params.configId === "effort" && !params.verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] config option "${params.configId}" was rejected by the agent on session ${params.sessionId} and is NOT in effect for this turn: ${formatAcpErrorMessage(params.error)}\n`,
  );
}

function replayConfigOptionValue(
  configId: string,
  value: string,
  modelId: string | undefined,
): string {
  if (configId !== "effort") {
    return value;
  }
  return normalizeEffortLevelForModel(value, modelId) ?? value;
}

function restoreOriginalSessionState(params: {
  record: SessionRecord;
  sessionId: string;
  agentSessionId: string | undefined;
}): void {
  params.record.acpSessionId = params.sessionId;
  params.record.agentSessionId = params.agentSessionId;
}

/**
 * Connect the record's session — or, for a SLEEPING record (UMQ K7, CONCEPTION §6.2), materialise
 * it: ONE ordered step before the batch's `session/prompt`, in which a fresh `session/new` (or the
 * template fork) is followed by the requested model, effort, mode and config exactly once
 * (the preference replay below IS that step; the prompt path never applies the model again), and
 * only then is `acpx.sleeping` deleted. Any failure leaves the record sleeping and unchanged except the event-stream counters `last_seq`, `last_request_id`, `last_used_at` and `event_log.last_write_at`: those four
 * are the stream's own bookkeeping for the refused attempt's turn log (and a failed delivery's terminal,
 * C1.3), which really is appended to the stream, so rewinding them would desync the sequence from the file.
 * Test: `test/pod-create-plan.test.ts` → "L-1".
 */
export async function connectAndLoadSession(
  options: ConnectAndLoadSessionOptions,
): Promise<ConnectAndLoadSessionResult> {
  if (options.record.acpx?.sleeping && options.record.acpSessionId !== "") {
    // ⚠️ Sleeping means "never run": the record has no adapter session id. A record that carries a
    // real `acpSessionId` AND a stray `acpx.sleeping` (an atrium-side path can leave the flag) is an
    // ordinary session — materialising it would run a SECOND `session/new` and silently lose its
    // history. Drop the flag, persist, and connect it like any other record (resume / load).
    process.stderr.write(
      `[acpx] session ${options.record.acpxRecordId} carries a stray acpx.sleeping although it ` +
        `already ran (acpSessionId ${options.record.acpSessionId}); clearing the flag and ` +
        `loading it as an ordinary session\n`,
    );
    delete options.record.acpx.sleeping;
    await writeSessionRecordAtBoundaryNow(options.record);
  }
  if (!options.record.acpx?.sleeping) {
    return await connectAndLoadSessionInner(options, false);
  }
  const before = structuredClone(options.record.acpx);
  const wakeRun = takeWakeRunState(options.record);
  try {
    return await connectAndLoadSessionInner(options, true);
  } catch (error) {
    options.record.acpSessionId = "";
    options.record.agentSessionId = undefined;
    options.record.acpx = before;
    restoreWakeRunState(options.record, wakeRun);
    // An interrupt is the turn being cancelled, not a failed start; everything else is ONE code.
    throw error instanceof InterruptedError
      ? error
      : new SessionMaterialisationError(options.record.acpxRecordId, error);
  }
}

/**
 * C1.3 / L-1 — what a first wake writes about the AGENT RUN it starts: the adapter's pid and birth
 * identity, its start time, the prompt time `onConnectedRecord` stamps, and the OS-observation keys
 * `applyLifecycleSnapshotToRecord` puts in the metadata. A REFUSED wake (a cut that cannot be executed)
 * never ran an agent, so none of it may stay on a sleeping record: the record stays as created, unchanged except the event-stream counters `last_seq`, `last_request_id`, `last_used_at` and `event_log.last_write_at`.
 *
 * ⚠️ DELIBERATELY NOT HERE: `last_seq`, `last_request_id`, `last_used_at`, `event_log.last_write_at`.
 * They are the stream's own bookkeeping, and the refused attempt's turn log (and a failed delivery's
 * terminal, C1.3 "a first wake that fails is a failed delivery") really is appended to the stream —
 * resetting the counters would desync the sequence from the file. Test: `test/pod-create-plan.test.ts`
 * → "L-1".
 */
type WakeRunState = {
  pid: SessionRecord["pid"];
  pidIdentity: SessionRecord["pidIdentity"];
  agentStartedAt: SessionRecord["agentStartedAt"];
  lastPromptAt: SessionRecord["lastPromptAt"];
  osObservation: Record<string, string | undefined>;
};

const OS_OBSERVATION_KEYS = [
  ATRIUM_OS_REVISION_KEY,
  ATRIUM_OS_FALLBACK_KEY,
  ATRIUM_OS_PRIMER_ERROR_KEY,
] as const;

function takeWakeRunState(record: SessionRecord): WakeRunState {
  return {
    pid: record.pid,
    pidIdentity: record.pidIdentity === undefined ? undefined : structuredClone(record.pidIdentity),
    agentStartedAt: record.agentStartedAt,
    lastPromptAt: record.lastPromptAt,
    osObservation: Object.fromEntries(
      OS_OBSERVATION_KEYS.map((key) => [key, record.metadata?.[key]]),
    ),
  };
}

function restoreWakeRunState(record: SessionRecord, saved: WakeRunState): void {
  record.pid = saved.pid;
  record.pidIdentity = saved.pidIdentity;
  record.agentStartedAt = saved.agentStartedAt;
  record.lastPromptAt = saved.lastPromptAt;
  const metadata: Record<string, string> = { ...record.metadata };
  for (const key of OS_OBSERVATION_KEYS) {
    const value = saved.osObservation[key];
    if (value === undefined) {
      delete metadata[key];
    } else {
      metadata[key] = value;
    }
  }
  record.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
}

async function connectAndLoadSessionInner(
  options: ConnectAndLoadSessionOptions,
  /** The record never ran (`acpx.sleeping`): this connect materialises it (brick a3e0ca0c). */
  firstWake: boolean,
): Promise<ConnectAndLoadSessionResult> {
  const record = options.record;
  const client = options.client;
  const sameSessionOnly = requiresSameSession(options.resumePolicy) || Boolean(record.importedFrom);
  const originalSessionId = record.acpSessionId;
  const originalAgentSessionId = record.agentSessionId;
  const desiredModeId = getDesiredModeId(record.acpx);
  const desiredModelId = getDesiredModelId(record.acpx);
  const desiredConfigOptions = getDesiredConfigOptions(record.acpx);
  // brick ae547131 §5.3 — by identity when the record carries one (`unknown` counts as alive).
  const storedProcessAlive = isRecordedPidPossiblyAlive(record.pid, record.pidIdentity);
  const shouldReconnect = Boolean(record.pid) && !storedProcessAlive;

  logReconnectAttempt(record, storedProcessAlive, shouldReconnect, options.verbose);

  const reusingLoadedSession = client.hasReusableSession(record.acpSessionId);
  if (reusingLoadedSession) {
    incrementPerfCounter("runtime.connect_and_load.reused_session");
  } else {
    await withTimeout(client.start(), options.timeoutMs);
  }
  options.onClientAvailable?.(options.activeController);
  applyLifecycleSnapshotToRecord(record, client.getAgentLifecycleSnapshot());
  record.closed = false;
  record.closedAt = undefined;
  options.onConnectedRecord?.(record);
  await ensurePendingSwitchTranscript(record, options.verbose);

  let resumed = false;
  let loadError: string | undefined;
  let sessionId = record.acpSessionId;
  let pendingAgentSessionId = record.agentSessionId;
  let sessionModels: import("../../acp/client.js").SessionLoadResult["models"];

  // brick e0fc06d8 — see the capture after the replay below.
  const advertisedMark = client.markAdvertisement();
  const loadState = await loadOrCreateRuntimeSession({
    client,
    record,
    reusingLoadedSession,
    sameSessionOnly,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
  });
  resumed = loadState.resumed;
  loadError = loadState.loadError;
  sessionId = loadState.sessionId;
  pendingAgentSessionId = loadState.pendingAgentSessionId;
  sessionModels = loadState.sessionModels;

  const replayResult = await replayReconnectedSessionPreferences({
    client,
    record,
    shouldReplayPreferences: loadState.shouldReplayPreferences,
    sessionId,
    pendingAgentSessionId,
    originalSessionId,
    originalAgentSessionId,
    desiredModeId,
    desiredModelId,
    desiredConfigOptions,
    sessionModels,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
  });

  await applyFirstWakeDepth({
    client,
    record,
    firstWake: firstWake && loadState.shouldReplayPreferences,
    sessionId,
    desiredModeId,
    modes: () =>
      modesAfterModelApply(
        loadState.sessionModes,
        client.advertisedConfigOptionsSince(advertisedMark),
      ),
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
  });

  // brick e0fc06d8 (DESIGN-R2 §B, GB1/GB2) — store the LAST list the adapter advertised during THIS
  // connect, the replay included. The resume/load response above advertises the adapter's own
  // default model, not the session's pin: measured on claude-agent-acp 356a1ed, `session/resume`
  // says `model: default` for a sonnet- or opus-pinned session, and only the replayed
  // `session/set_model <pin>` pushes the served model's list and effort ladder (MEASUREMENT
  // P1/P1b/P3); P2, the no-replay control, advertises nothing after the resume, so its record keeps
  // the resume list. pi-acp pushes the same way on set_model/set_mode/set_config_option.
  //
  // ⚠️ `advertisedConfigOptionsSince(mark)`, NEVER `getAdvertisedConfigOptions()`: a reused client
  // can still hold the previous adapter process's last list (GB2). A throwing replay never reaches
  // this line, so the record keeps the list that honestly describes what the adapter serves.
  // Rows "NB1"–"NB3" in test/post-replay-advertisement.test.ts.
  applyConfigOptionsToRecord(record, {
    configOptions: client.advertisedConfigOptionsSince(advertisedMark),
  });

  // brick://874fee67 turn-boundary spec §3, corrected by F6 — the primary stamp
  // site, and it runs AFTER the replay ON PURPOSE.
  //
  // It used to stamp `options.outputStyle` (the REQUEST) before the replay ran.
  // That produced the exact failure this feature exists to forbid: on a failover
  // to a subscription where the style does not exist, acpx logged
  // "rejected ... NOT in effect for this turn" and recorded `applied = <the
  // style>` anyway — so `pending` was false, nothing retried, nothing surfaced
  // it, and the chip read "installed" on a session provably running default.
  // A loud failure had been traded for a silent falsehood.
  //
  // `applied` is an OUTCOME field. Stamp it from what the agent ACCEPTED.
  stampAppliedOutputStyleIfBuilt(
    record,
    reusingLoadedSession,
    options.outputStyle,
    replayResult.declinedConfigOptions,
  );

  applyReconnectedModelState(record, sessionModels, replayResult.restoredModelId);

  await finishSleepingMaterialisation(record, loadState.sleepingFork);
  await persistMovedDefault(record, desiredModelId, replayResult.restoredModelId);

  options.onSessionIdResolved?.(sessionId);

  return {
    sessionId,
    agentSessionId: record.agentSessionId,
    resumed,
    loadError,
  };
}

/**
 * brick a3e0ca0c — the depth of a record that NEVER RAN, on a `mode`-mechanism harness (pi).
 *
 * A live create applies `--reasoning-effort` through the mode arm (`persistAndApplyRequestedEffort`),
 * which is what writes `desired_mode_id`. A record-only create — every create in pod mode, and
 * `--sleeping` — has no adapter, so it records only the REQUEST (`desired_config_options.effort`), and
 * the replay above restores nothing for it (`replayDesiredConfigOptions` skips `effort` on a mode
 * harness; there is no `desired_mode_id` to replay). Measured live before this fix (TE of brick
 * 9ced8148, RC-HINT): the first start's wire was `session/new, set_model, prompt` and the turn ran at
 * pi's default depth, silently. So the first wake applies it here — the same mode arm a live create
 * uses, and the same writer (`applyDepthOutcomeToRecord`): `desired_mode_id` from the id actually sent,
 * plus the recorded outcome.
 *
 * ⚠️ DO NOT "SIMPLIFY" THIS INTO A `desired_mode_id` WRITTEN AT CREATE. Two reasons, both measured in
 * code: (1) there is no ladder at create, so a request the harness cannot take (`ultra`, a typo — the pi
 * create path does not validate effort) would become a mode id pi answers `-32602`, and the replay turns
 * that into a failed wake on EVERY start, where this projects and records it; (2) the replay sends
 * `set_mode` BEFORE `set_model`, and pi clamps the level to the CURRENT (default) model's ladder and
 * keeps the clamped level across the model switch — a pinned model's `xhigh` would be served `high`.
 * Running after the replay, this projects onto the PINNED model's ladder (`modes`, post-model).
 *
 * Only on a first wake (the record's `sleeping`), and only when no `desired_mode_id` exists — a record
 * that carries one already had it replayed above, and a second set would be a double apply. A rejected
 * or unservable request is a recorded outcome (`applyDepthAsMode` never throws for it), never a failed
 * wake. A wake that fails LATER rolls `record.acpx` back whole (`connectAndLoadSession`), so the mode id
 * is written only by a wake that succeeds. Tests: `test/first-wake-depth.test.ts`.
 */
async function applyFirstWakeDepth(params: {
  client: AcpClient;
  record: SessionRecord;
  /** A first wake whose preferences were replayed (a fresh `session/new` or fork), never a resume. */
  firstWake: boolean;
  sessionId: string;
  desiredModeId: string | undefined;
  /** Read only when the depth is applied: the POST-model ladder, `session/new` modes as fallback. */
  modes: () => SessionModeState | undefined;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<void> {
  if (!params.firstWake || params.desiredModeId !== undefined) {
    return;
  }
  const mechanism = depthMechanismForAgentCommand(params.record.agentCommand);
  if (mechanism !== "mode" || !acpxRoutesDepthMechanism(mechanism)) {
    return;
  }
  const requested = getDesiredConfigOptions(params.record.acpx).effort;
  if (!requested?.trim()) {
    return;
  }
  const projection = await applyDepthAsMode({
    client: params.client,
    sessionId: params.sessionId,
    requested,
    modes: params.modes(),
    harness: harnessIdForAgentCommand(params.record.agentCommand),
    timeoutMs: params.timeoutMs,
    verbose: params.verbose,
  });
  applyDepthOutcomeToRecord(params.record, projection);
}

function applyReconnectedModelState(
  record: SessionRecord,
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"],
  restoredModelId: string | undefined,
): void {
  syncAdvertisedModelState(record, sessionModels);
  if (restoredModelId && sessionModels) {
    setCurrentModelId(record, restoredModelId);
  }
}

function logReconnectAttempt(
  record: SessionRecord,
  storedProcessAlive: boolean,
  shouldReconnect: boolean,
  verbose: boolean | undefined,
): void {
  if (!verbose) {
    return;
  }
  if (storedProcessAlive) {
    process.stderr.write(
      `[acpx] saved session pid ${record.pid} is running; reconnecting to saved ACP session\n`,
    );
    return;
  }
  if (shouldReconnect) {
    process.stderr.write(
      `[acpx] saved session pid ${record.pid} is dead; respawning agent and attempting session reconnect\n`,
    );
  }
}

type PreferenceReplayResult = {
  /** The model now in effect: the replayed pin, or what a default pin became. */
  restoredModelId: string | undefined;
  /** Config option ids the agent DECLINED on this (re)connect. brick://874fee67 F6:
   *  the record must reflect the outcome, not the request. */
  declinedConfigOptions: string[];
};

async function replayReconnectedSessionPreferences(params: {
  client: AcpClient;
  record: SessionRecord;
  shouldReplayPreferences: boolean;
  sessionId: string;
  pendingAgentSessionId: string | undefined;
  originalSessionId: string;
  originalAgentSessionId: string | undefined;
  desiredModeId: string | undefined;
  desiredModelId: string | undefined;
  desiredConfigOptions: Record<string, string>;
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"];
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<PreferenceReplayResult> {
  if (!params.shouldReplayPreferences) {
    return { restoredModelId: undefined, declinedConfigOptions: [] };
  }

  let restoredModelId: string | undefined;
  let declinedConfigOptions: string[] = [];
  try {
    await replayDesiredMode({
      client: params.client,
      sessionId: params.sessionId,
      desiredModeId: params.desiredModeId,
      previousSessionId: params.originalSessionId,
      timeoutMs: params.timeoutMs,
      verbose: params.verbose,
    });
    restoredModelId = await replayDesiredModel({
      client: params.client,
      sessionId: params.sessionId,
      desiredModelId: params.desiredModelId,
      previousSessionId: params.originalSessionId,
      record: params.record,
      models: params.sessionModels,
      timeoutMs: params.timeoutMs,
      verbose: params.verbose,
    });
    declinedConfigOptions = await replayDesiredConfigOptions({
      client: params.client,
      sessionId: params.sessionId,
      desiredConfigOptions: params.desiredConfigOptions,
      desiredModelId: params.desiredModelId,
      previousSessionId: params.originalSessionId,
      record: params.record,
      timeoutMs: params.timeoutMs,
      verbose: params.verbose,
    });
  } catch (error) {
    restoreOriginalSessionState({
      record: params.record,
      sessionId: params.originalSessionId,
      agentSessionId: params.originalAgentSessionId,
    });
    if (params.verbose) {
      process.stderr.write(`[acpx] ${formatErrorMessage(error)}\n`);
    }
    throw error;
  }

  params.record.acpSessionId = params.sessionId;
  reconcileAgentSessionId(params.record, params.pendingAgentSessionId);
  return { restoredModelId, declinedConfigOptions };
}

type RuntimeSessionLoadState = {
  sessionId: string;
  pendingAgentSessionId: string | undefined;
  sessionModels: import("../../acp/client.js").SessionLoadResult["models"];
  resumed: boolean;
  shouldReplayPreferences: boolean;
  loadError?: string;
  /** A sleeping COPY's first wake: what the template contributed (applied once the wake succeeds). */
  sleepingFork?: SleepingForkInherited;
  /** The ACP mode advertisement of a session this wake CREATED (or forked) — the first-wake depth's fallback ladder. */
  sessionModes?: SessionModeState;
};

/**
 * ⚠️ brick 7312b7d5 — STAMP `applied_output_style` ONLY WHEN THIS CONNECT BUILT THE QUERY. A reused,
 * already-loaded session (a warm turn) was handed nothing new: its process still runs the style it was
 * CREATED with. Before 7312b7d5 a warm turn never met a pending style (the owner always rebuilt first);
 * now an owner DEFERS a style while background tasks live, and stamping the request there recorded a
 * style the process does not run — `pending` went false, the setter gate stopped asking, and the chip
 * lied (row T3 in test/background-task-setter-gate.test.ts). Do not "simplify" the condition away.
 */
function stampAppliedOutputStyleIfBuilt(
  record: SessionRecord,
  reusingLoadedSession: boolean,
  requested: string | undefined,
  declinedConfigOptions: readonly string[],
): void {
  if (!reusingLoadedSession) {
    recordAppliedOutputStyleOutcome(record, requested, declinedConfigOptions);
  }
}

async function loadOrCreateRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  reusingLoadedSession: boolean;
  sameSessionOnly: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<RuntimeSessionLoadState> {
  if (params.record.acpx?.sleeping) {
    return await materialiseSleepingRuntimeSession(params);
  }

  if (params.reusingLoadedSession) {
    return {
      sessionId: params.record.acpSessionId,
      pendingAgentSessionId: params.record.agentSessionId,
      sessionModels: undefined,
      resumed: true,
      shouldReplayPreferences: false,
    };
  }

  if (params.client.supportsResumeSession()) {
    return await resumeRuntimeSession(params);
  }

  if (params.client.supportsLoadSession()) {
    return await loadRuntimeSession(params);
  }

  if (params.sameSessionOnly) {
    throw makeSessionResumeRequiredError({
      record: params.record,
      reason: "agent does not support session/resume or session/load",
    });
  }

  return await createFreshRuntimeSession(params.client, params.record, params.timeoutMs);
}

async function materialiseSleepingRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  sameSessionOnly: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<RuntimeSessionLoadState> {
  const plan = params.record.acpx?.sleeping;
  if (plan) {
    // C1.3 / CONTRACTS rule 1: a plan version this build does not know is refused, never guessed.
    assertKnownPlanVersion(plan, params.record.acpxRecordId);
  }
  const fork = plan?.fork;
  if (fork === undefined) {
    return await createFreshRuntimeSession(params.client, params.record, params.timeoutMs);
  }
  const { forked, inherited, durableClaudeFork } = await forkForSleepingPlan(params, fork);
  if (durableClaudeFork) {
    // The durable id is not registered with the adapter: resume it (the model is then applied once,
    // by the preference replay — the fork skips its own eager apply, as `sessions copy` does).
    params.record.acpSessionId = forked.sessionId;
    params.record.agentSessionId = forked.agentSessionId;
    // ⚠️ same-session-only: a failed resume must FAIL the wake. The ordinary fallback — a fresh
    // `session/new` for a record with no agent turn yet — would start the session WITHOUT the
    // template's context and report success.
    const sameSession = { ...params, sameSessionOnly: true };
    const resumed = params.client.supportsResumeSession()
      ? await resumeRuntimeSession(sameSession)
      : await loadRuntimeSession(sameSession);
    return { ...resumed, sleepingFork: inherited };
  }
  applyConfigOptionsToRecord(params.record, forked);
  return {
    sessionId: forked.sessionId,
    pendingAgentSessionId: forked.agentSessionId,
    sessionModels: forked.models,
    resumed: false,
    shouldReplayPreferences: true,
    sleepingFork: inherited,
    sessionModes: forked.modes,
  };
}

/**
 * The fork a sleeping record's plan asks for: at a pinned cut (C1.3 — the record already holds its
 * inherited messages, so nothing is taken now), or the whole template, read now (UMQ K7).
 */
async function forkForSleepingPlan(
  params: { client: AcpClient; record: SessionRecord; timeoutMs?: number },
  fork: SleepingFork,
): Promise<{
  forked: SessionCreateResult | SessionForkResult;
  inherited: SleepingForkInherited | undefined;
  durableClaudeFork: boolean;
}> {
  if (fork.cut) {
    const cutFork = await forkCutForSleepingSession({
      client: params.client,
      record: params.record,
      sourceId: fork.from,
      cut: fork.cut,
      timeoutMs: params.timeoutMs,
    });
    return { ...cutFork, inherited: undefined };
  }
  return await forkTemplateForSleepingSession({
    client: params.client,
    record: params.record,
    templateId: fork.from,
    timeoutMs: params.timeoutMs,
  });
}

async function resumeRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  sameSessionOnly: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<RuntimeSessionLoadState> {
  try {
    return await runResumeRuntimeSession(params);
  } catch (error) {
    const recovered = await recoverMissingTranscriptAndRetry(
      params,
      error,
      runResumeRuntimeSession,
    );
    if (recovered) {
      return recovered;
    }
    return await recoverRuntimeSessionLoadFailure(params, error);
  }
}

async function loadRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  sameSessionOnly: boolean;
  timeoutMs?: number;
  verbose?: boolean;
}): Promise<RuntimeSessionLoadState> {
  try {
    return await runLoadRuntimeSession(params);
  } catch (error) {
    const recovered = await recoverMissingTranscriptAndRetry(params, error, runLoadRuntimeSession);
    if (recovered) {
      return recovered;
    }
    return await recoverRuntimeSessionLoadFailure(params, error);
  }
}

/** Fix A (brick 92a994a0): the resume `_meta` hint to restore the authoritative
 *  context window learned by a prior run — the remembered size plus the model
 *  it belongs to (so the adapter re-applies it when the resume replays that
 *  model instead of clobbering it with the plain-alias heuristic). Empty when
 *  there is nothing trustworthy to restore. */
function contextWindowHintOptions(record: SessionRecord): {
  contextWindowSizeHint?: number;
  contextWindowSizeHintModel?: string;
} {
  const contextWindowSizeHint = resolveContextWindowHint(record.acpx);
  if (contextWindowSizeHint === undefined) {
    return {};
  }
  return {
    contextWindowSizeHint,
    contextWindowSizeHintModel: record.acpx?.context_window_model_id,
  };
}

/** brick a81e16a1 (A-R2-model): the model a resume/load re-sends as
 *  `claudeCode.options.model` — the record's CURRENT desired model, read now, as
 *  the post-resume replay will apply it (same guard, WITHOUT the replay's
 *  provenance side effects), or `null` when the record holds none. Never the
 *  client's start-time copy: a model switch applied without an owner restart
 *  (a foreign/unverifiable owner, an internal non-recycling caller) leaves that
 *  copy stale, and re-sending it would start the rebuilt query on the old model. */
function currentResumeModelId(record: SessionRecord): string | null {
  const desired = getDesiredModelId(record.acpx);
  return desired ? (guardDesiredModel(record, desired).model ?? desired) : null;
}

async function runResumeRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  timeoutMs?: number;
}): Promise<RuntimeSessionLoadState> {
  const resumeResult = await withTimeout(
    params.client.resumeSession(params.record.acpSessionId, params.record.cwd, {
      ...contextWindowHintOptions(params.record),
      currentModelId: currentResumeModelId(params.record),
    }),
    params.timeoutMs,
  );
  reconcileAgentSessionId(params.record, resumeResult.agentSessionId);
  applyConfigOptionsToRecord(params.record, resumeResult);
  return {
    sessionId: params.record.acpSessionId,
    pendingAgentSessionId: params.record.agentSessionId,
    sessionModels: resumeResult.models,
    resumed: true,
    shouldReplayPreferences: true,
  };
}

async function runLoadRuntimeSession(params: {
  client: AcpClient;
  record: SessionRecord;
  timeoutMs?: number;
}): Promise<RuntimeSessionLoadState> {
  const loadResult = await withTimeout(
    params.client.loadSessionWithOptions(params.record.acpSessionId, params.record.cwd, {
      suppressReplayUpdates: true,
      ...contextWindowHintOptions(params.record),
      currentModelId: currentResumeModelId(params.record),
    }),
    params.timeoutMs,
  );
  reconcileAgentSessionId(params.record, loadResult.agentSessionId);
  applyConfigOptionsToRecord(params.record, loadResult);
  return {
    sessionId: params.record.acpSessionId,
    pendingAgentSessionId: params.record.agentSessionId,
    sessionModels: loadResult.models,
    resumed: true,
    shouldReplayPreferences: true,
  };
}

async function recoverMissingTranscriptAndRetry(
  params: {
    client: AcpClient;
    record: SessionRecord;
    sameSessionOnly: boolean;
    timeoutMs?: number;
    verbose?: boolean;
  },
  error: unknown,
  retry: (params: {
    client: AcpClient;
    record: SessionRecord;
    timeoutMs?: number;
  }) => Promise<RuntimeSessionLoadState>,
): Promise<RuntimeSessionLoadState | undefined> {
  if (!isAcpResourceNotFoundError(error)) {
    return undefined;
  }

  // brick://cb214e48 — THE CREDENTIAL GATE, MISSING ONLY HERE. Everything below
  // resolves a CLAUDE SDK transcript, which only a Claude-credentialed session ever
  // writes. Its sibling `ensurePendingSwitchTranscript` was gated for exactly this
  // reason four hours earlier (brick://a89c3cd4); this path had no harness gate at
  // all, so a pi record failing `session/load` was run through the Claude recovery,
  // found nothing under the subscription config dirs, and — because it had real
  // agent turns — was thrown as SESSION_RESUME_REQUIRED naming
  // `~/.acpx/subscriptions/…` paths and `~/.claude/projects` at a session that has
  // no relationship to either. Verified against the REAL wedged record, not a
  // fixture: `agent_command` was `"node /opt/pi-acp/dist/index.js"`, which
  // `acpAdapterKind` classifies `pi`, so this returns false and the caller reports
  // the truth instead.
  //
  // ⚠️ DO NOT INVENT A SECOND PREDICATE HERE. `sessionUsesClaudeCredentials`
  // already answers *"can a Claude SDK transcript exist for this session?"*, which
  // is precisely what this call site is implicitly asking.
  if (!sessionUsesClaudeCredentials(params.record)) {
    // pi has its OWN stranded-transcript case, and this is where it belongs: same
    // trigger (a resource-not-found on resume), same shape (rescue, then retry
    // once), different store. See `rescueStrandedPiTranscriptForResume`.
    return await recoverStrandedPiTranscriptAndRetry(params, retry);
  }

  const recovery = await ensureTranscriptAtActiveConfigDir(params.record);
  if (recovery.status === "ported") {
    logTranscriptRecovery(params.record, recovery, params.verbose);
    try {
      return await retry(params);
    } catch (retryError) {
      return await recoverRuntimeSessionLoadFailure(params, retryError);
    }
  }

  if (sessionHasRealAgentTurn(params.record)) {
    throw makeSessionResumeRequiredError({
      record: params.record,
      reason: missingTranscriptReason(recovery),
      cause: error,
    });
  }

  return undefined;
}

/**
 * pi's half of the stranded-transcript recovery (brick://cb214e48 §5.2).
 *
 * Before this brick a pi child of a pi parent wrote its ONLY JSONL into the
 * PARENT's per-session config dir. R1 stops that happening again; this is what
 * rescues the sessions it already happened to — measured, eight files across three
 * ancestor dirs on devbox — on the one path that knows they are needed: a resume
 * that has just failed with a resource-not-found.
 *
 * `undefined` (nothing found) is the normal answer, including for a session that
 * genuinely has no transcript anywhere. The caller then reports the truthful pi
 * message rather than a Claude one.
 *
 * ⚠️ NOT gated on `harnessIdForAgentCommand === "pi"` here, because the rescue
 * itself is: it looks only in `acpx-pi-*` dirs, for a filename carrying THIS
 * record's pi session id, under THIS record's cwd slug. A codex record reaching it
 * finds nothing and pays one `readdirSync`.
 */
async function recoverStrandedPiTranscriptAndRetry(
  params: {
    client: AcpClient;
    record: SessionRecord;
    sameSessionOnly: boolean;
    timeoutMs?: number;
    verbose?: boolean;
  },
  retry: (params: {
    client: AcpClient;
    record: SessionRecord;
    timeoutMs?: number;
  }) => Promise<RuntimeSessionLoadState>,
): Promise<RuntimeSessionLoadState | undefined> {
  const rescue = rescueStrandedPiTranscriptForResume({
    cwd: params.record.cwd,
    acpSessionId: params.record.acpSessionId,
  });
  if (!rescue) {
    return undefined;
  }
  // Unconditional, not `verbose`-gated: a file was COPIED on disk. A mutation the
  // operator cannot see is how "the fix did nothing" and "the fix worked" become
  // indistinguishable afterwards.
  process.stderr.write(
    `[acpx] rescued a stranded pi transcript for session ${params.record.acpSessionId} from ` +
      `${rescue.copiedFrom} to ${rescue.copiedTo}; retrying the resume (brick cb214e48)\n`,
  );
  try {
    return await retry(params);
  } catch (retryError) {
    return await recoverRuntimeSessionLoadFailure(params, retryError);
  }
}

async function ensurePendingSwitchTranscript(
  record: SessionRecord,
  verbose?: boolean,
): Promise<void> {
  // THE RESUME END of the Claude-family gate (CONCEPTION §5.5). Everything below
  // resolves a Claude SDK transcript JSONL, which only a Claude-family adapter
  // ever writes. A non-Claude record carrying `account_switch` — every Pi
  // session created before this fix, plus 7 measured codex records on
  // devbox (I2) — would otherwise be refused here forever, since the transcript
  // it is asked for cannot come into existence.
  //
  // ⚠️ THIS IS WHAT FREES ALREADY-WEDGED RECORDS. The writer gate alone stops
  // new damage and leaves every existing wedged session unrecoverable; this gate
  // alone stops the refusal and leaves the meaningless fields being written. The
  // conception is explicit that both ends are needed, and this is the end that
  // makes the one-shot sweep a cleanup rather than a rescue.
  // brick://a89c3cd4 — THE CREDENTIAL, NOT THE ADAPTER. This used to read
  // `isClaudeFamilyAgent(record.agentCommand)`, which asks which BINARY runs. A
  // claude adapter whose model OpenRouter serves through the shim is
  // Claude-family by command and writes no Claude SDK transcript, so everything
  // below demanded one that could not exist and wedged the session at
  // SESSION_RESUME_REQUIRED. That is the class Daniel hit (bug 3, 2026-09-08:
  // "pending account switch sub5 -> sub7 cannot resume: missing transcript" on a
  // claude session running qwen/qwen3.8-flash).
  //
  // The exemption for pi/codex is UNCHANGED — it is the first branch inside the
  // predicate, so those harnesses stay exempt for their own reason and never
  // depend on shim bookkeeping.
  if (!sessionUsesClaudeCredentials(record)) {
    return;
  }
  // Real turns only (brick://509b4ee1): a breadcrumb-only session has no
  // transcript to ensure — proceed straight to connect, where the fixed
  // fallback gate creates the session fresh on the new anchor.
  if (!record.acpSessionId.trim() || !sessionHasRealAgentTurn(record)) {
    return;
  }
  if (record.acpx?.session_options?.account_switch) {
    await ensurePendingAccountSwitchTranscript(
      record,
      record.acpx.session_options.account_switch,
      verbose,
    );
    return;
  }
  await ensurePendingSubscriptionSwitchTranscript(record, verbose);
}

async function ensurePendingSubscriptionSwitchTranscript(
  record: SessionRecord,
  verbose?: boolean,
): Promise<void> {
  const pendingSwitch = record.acpx?.session_options?.subscription_switch;
  if (!pendingSwitch) {
    return;
  }

  const recovery = await ensureTranscriptAtActiveConfigDir(record);
  if (recovery.status === "missing") {
    throw makeSessionResumeRequiredError({
      record,
      reason: `pending subscription switch ${formatSubscriptionSwitch(pendingSwitch)} cannot resume: ${missingTranscriptReason(recovery)}`,
    });
  }
  if (recovery.status === "ported") {
    logTranscriptRecovery(record, recovery, verbose);
  }
}

async function ensurePendingAccountSwitchTranscript(
  record: SessionRecord,
  pendingSwitch: NonNullable<
    NonNullable<NonNullable<SessionRecord["acpx"]>["session_options"]>["account_switch"]
  >,
  verbose?: boolean,
): Promise<void> {
  const registry = loadProfileRegistry();
  const toProfile = findProfile(pendingSwitch.toProfile, registry);
  const dstAnchor = toProfile ? transcriptAnchorDir(toProfile) : null;
  if (dstAnchor === null) {
    throw makeSessionResumeRequiredError({
      record,
      reason: `pending account switch ${formatAccountSwitch(pendingSwitch)} cannot resume: target profile "${pendingSwitch.toProfile}" has no transcript anchor`,
    });
  }

  const fromProfile = pendingSwitch.fromProfile
    ? findProfile(pendingSwitch.fromProfile, registry)
    : undefined;
  const srcAnchor = fromProfile ? transcriptAnchorDir(fromProfile) : null;
  const recovery = await ensureTranscriptAtConfigDir(record, dstAnchor, {
    sourceConfigDirs: srcAnchor === null ? [] : [srcAnchor],
  });
  if (recovery.status === "missing") {
    throw makeSessionResumeRequiredError({
      record,
      reason: `pending account switch ${formatAccountSwitch(pendingSwitch)} cannot resume: ${missingTranscriptReason(recovery)}`,
    });
  }
  if (recovery.status === "ported") {
    logTranscriptRecovery(record, recovery, verbose);
  }
}

function missingTranscriptReason(recovery: TranscriptRecoveryResult): string {
  const searched =
    recovery.searchedPaths.length > 0 ? `; searched: ${recovery.searchedPaths.join(", ")}` : "";
  return `missing transcript at ${recovery.activePath}${searched}`;
}

function formatSubscriptionSwitch(
  pendingSwitch: NonNullable<
    NonNullable<NonNullable<SessionRecord["acpx"]>["session_options"]>["subscription_switch"]
  >,
): string {
  return `${pendingSwitch.from ?? "<default>"} -> ${pendingSwitch.to}`;
}

function formatAccountSwitch(
  pendingSwitch: NonNullable<
    NonNullable<NonNullable<SessionRecord["acpx"]>["session_options"]>["account_switch"]
  >,
): string {
  return `${pendingSwitch.fromProfile ?? "<unknown>"} -> ${pendingSwitch.toProfile}`;
}

function logTranscriptRecovery(
  record: SessionRecord,
  recovery: TranscriptRecoveryResult,
  verbose?: boolean,
): void {
  if (!verbose || recovery.status !== "ported") {
    return;
  }
  process.stderr.write(
    `[acpx] ported transcript for session ${record.acpSessionId} from ${recovery.sourcePath} to ${recovery.activePath}\n`,
  );
}

/**
 * The reason string a load failure surfaces to the user (brick://cb214e48).
 *
 * ## ⚠️ THE GATE ALONE MAKES THE MESSAGE WORSE, WHICH IS WHY THIS IS NOT POLISH
 *
 * With the credential gate above in place, a pi resume failure falls through to
 * here — and `formatErrorMessage`, which this replaced, returns only `message`.
 * Measured: pi-acp raises `RequestError.invalidParams(\`Unknown sessionId: ${id}\`)`
 * while the pinned SDK signature is `invalidParams(data?, additionalMessage?)`, so
 * the human string lands in **`data`** and `message` is the bare `"Invalid params"`.
 * The user would go from a MISLEADING message (Claude subscription paths) to a
 * USELESS one:
 *
 *     Persistent ACP session 01a0875c-c60c-… could not be resumed: Invalid params
 *
 * {@link formatAcpErrorMessage} is the composition `message` + `data.details` that
 * `error-shapes.ts` exists for, and it is a strict widening: byte-identical output
 * when the payload carries no `details`.
 *
 * ## The pi fallback, for an adapter too old to say it itself
 *
 * A box running a pi-acp that has not yet learned to send `data.details` yields no
 * details at all. Rather than print `"Invalid params"` alone, acpx names what IT
 * knows — the directory it handed pi as `PI_CODING_AGENT_SESSION_DIR` this spawn
 * (`acpx.pi_session_dir`, refreshed before the load; see `connectAndLoadSession`).
 *
 * Three conditions, each load-bearing:
 *
 *  - **pi only.** Keyed on `harnessIdForAgentCommand`, the same resolver the rest of
 *    the module uses. No other harness's store is named by this field.
 *  - **Resource-not-found only.** A timeout or a transport fault must NOT be
 *    annotated "no pi session JSONL" — that would be a confident wrong diagnosis,
 *    which is the failure mode this whole change is removing.
 *  - **Only when the adapter said nothing.** A pi-acp that DOES send `details`
 *    already named its own search paths, including the session-map path acpx cannot
 *    know; appending a second, poorer sentence would bury it.
 */
function resumeFailureReason(record: SessionRecord, error: unknown): string {
  const base = formatAcpErrorMessage(error);
  if (
    harnessIdForAgentCommand(record.agentCommand) !== "pi" ||
    !isAcpResourceNotFoundError(error) ||
    extractAcpErrorDetails(error) !== undefined
  ) {
    return base;
  }
  const searched = record.acpx?.pi_session_dir?.trim();
  if (!searched) {
    return base;
  }
  return `${base}: no pi session JSONL for ${record.acpSessionId}: searched ${searched}`;
}

async function recoverRuntimeSessionLoadFailure(
  params: {
    client: AcpClient;
    record: SessionRecord;
    sameSessionOnly: boolean;
    timeoutMs?: number;
    verbose?: boolean;
  },
  error: unknown,
): Promise<RuntimeSessionLoadState> {
  if (error instanceof ConversationNotOpenedError) {
    throw error; // its own code and its own word on retrying (brick 234fb6c8); never a fresh session
  }
  const loadError = resumeFailureReason(params.record, error);
  if (params.sameSessionOnly) {
    throw makeSessionResumeRequiredError({
      record: params.record,
      reason: loadError,
      cause: error,
    });
  }
  if (!shouldFallbackToNewSession(error, params.record)) {
    if (sessionHasRealAgentTurn(params.record)) {
      throw makeSessionResumeRequiredError({
        record: params.record,
        reason: loadError,
        cause: error,
      });
    }
    throw error;
  }
  return {
    ...(await createFreshRuntimeSession(params.client, params.record, params.timeoutMs)),
    loadError,
  };
}

async function createFreshRuntimeSession(
  client: AcpClient,
  record: SessionRecord,
  timeoutMs: number | undefined,
): Promise<RuntimeSessionLoadState> {
  const createdSession = await withTimeout(client.createSession(record.cwd), timeoutMs);
  applyConfigOptionsToRecord(record, createdSession);
  return {
    sessionId: createdSession.sessionId,
    pendingAgentSessionId: createdSession.agentSessionId,
    sessionModels: createdSession.models,
    resumed: false,
    shouldReplayPreferences: true,
    sessionModes: createdSession.modes,
  };
}
