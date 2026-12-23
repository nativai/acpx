import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { AcpClient } from "../../acp/client.js";
import { formatErrorMessage } from "../../acp/error-normalization.js";
import { harnessIdForAgentCommand } from "../../acp/harness-capabilities.js";
import { supportsMidTurnPromptInjection } from "../../acp/mid-turn-injection-support.js";
import { resolveOpenRouterRouteModel } from "../../acp/openrouter-routing.js";
import { withTimeout } from "../../async-control.js";
import { defaultBoxRuntimeInfoPath } from "../../box-runtime-info.js";
import { QueueConnectionError, SessionClosedError } from "../../errors.js";
import { checkpointPerfMetricsCapture } from "../../perf-metrics-capture.js";
import { incrementPerfCounter, setPerfGauge } from "../../perf-metrics.js";
import { assertOwnerEntryInOwnPod, ownPodPlacement } from "../../pod/owner-pod.js";
import {
  createPodReleaseStalenessProbe,
  inAgentPod,
  type PodReleaseDetail,
} from "../../pod/release-staleness.js";
import { unmeasuredReap, type ReapReport } from "../../process-tree-reap.js";
import { promptToDisplayText } from "../../prompt-content.js";
import { bindRecordToDefaultAccount } from "../../runtime/engine/default-account-binding.js";
import { applyLifecycleSnapshotToRecord } from "../../runtime/engine/lifecycle.js";
import {
  mergeSessionOptions,
  sessionOptionsFromRecord,
  type SessionAgentOptions,
} from "../../runtime/engine/session-options.js";
import { armBackgroundTaskNotice } from "../../session/background-task-notices.js";
import { applyConfigOptionsToRecord } from "../../session/config-options.js";
import { applyDepthAsMode } from "../../session/depth-application.js";
import {
  appendStreamText,
  appendStreamTextSync,
  SessionEventWriter,
} from "../../session/events.js";
import { mergeLatestDurableAcpxPreferences } from "../../session/mode-preference.js";
import { advertisedDepthLadderFromConfigOptions } from "../../session/model-application.js";
import {
  ownerOptionsToInput,
  persistSessionOwnerOptions,
  resolveSessionOwnerOptions,
} from "../../session/owner-options.js";
import {
  absolutePath,
  flushPendingSessionIndexUpdates,
  readPersistedLifecycle,
  resolveSessionRecord,
  writeSessionRecord,
  writeSessionRecordAtBoundary,
} from "../../session/persistence.js";
import { sessionContextFromRecord } from "../../session/session-context.js";
import {
  bindTurnOwnWrites,
  MODEL_SLOT,
  settingsBindingFingerprint,
  withoutSettingsFlags,
} from "../../session/settings-binding.js";
import { namesAgentSession } from "../../session/sleeping.js";
import type {
  AcpJsonRpcMessage,
  AcpMessageDirection,
  SessionAcpxState,
  SessionRecord,
  SessionSendOutcome,
} from "../../types.js";
import { backgroundTasksJson } from "../background-task-gate.js";
import { wasAnotherCopyCancelled } from "../queue/accepted-message-ids.js";
import { canJoinBatch, type DeferredCloseRequest } from "../queue/ipc-server.js";
import {
  appendDeliveryStreamEvent,
  appendDeliveryStreamEventSync,
  QUEUE_CONNECT_RETRY_MS,
  type QueueTask,
  SessionQueueOwner,
  releaseQueueOwnerLease,
  hasLiveProcessGroup,
  tryAcquireQueueOwnerLease,
  trySubmitBatchToRunningOwner,
  trySubmitToRunningOwner,
  type QueueOwnerLease,
  signalProcessGroup,
  waitMs,
} from "../queue/ipc.js";
import { withQueueLeaseMutation } from "../queue/lease-mutation.js";
import {
  leaseIsAliveForStartup,
  matchesQueueOwner,
  readQueueOwnerRecord,
  refreshQueueOwnerLease,
  releaseQueueOwnerLeaseSync,
} from "../queue/lease-store.js";
import type { BindSettingsConsent } from "../queue/messages.js";
import { QueueOwnerTurnController } from "../queue/owner-turn-controller.js";
import { terminalizeAbsorbedDeliveriesOnOwnerExit } from "./absorbed-delivery-registry.js";
import { createBackgroundTaskTracker, type LiveBackgroundTask } from "./background-task-tracker.js";
import { createCommandLabels } from "./command-labels.js";
import {
  DEFAULT_QUEUE_OWNER_TTL_MS,
  normalizeOwnerIdleReleaseMs,
  normalizeOwnerPersonKeepMs,
  normalizeQueueOwnerTtlMs,
  type SessionSendOptions,
} from "./contracts.js";
import { createOwnTurnHold } from "./own-turn-hold.js";
import { reapTranscriptsAtOwnerExit, type OwnerExitKind } from "./owner-exit-transcript-reap.js";
import {
  createOwnerSettingsBinder,
  forcingSetting,
  reportBackgroundTasksEnded,
  settingsKillReason,
  type BackgroundTasksEndedReason,
  type LiveSetting,
} from "./owner-settings-binder.js";
import {
  clearBackgroundTaskChip,
  createOwnerSignalReap,
  createOwnerTaskReaper,
  reapAndLogOnOwnerExit,
  type OwnerTaskReaper,
} from "./owner-task-reap.js";
import { refuseWakeWhilePodNotGone } from "./pod-wake-guard.js";
import {
  applySetConfigOptionToConnectedSession,
  applySetModeToConnectedSession,
  applySetModelToConnectedSession,
  runSessionSetConfigOptionDirect,
  runSessionSetModelDirect,
  runSessionSetModeDirect,
  type ActiveSessionController,
} from "./prompt-runner.js";
import type {
  OwnerExitInfo,
  QueueOwnerRuntimeOptions,
  SpawnedQueueOwner,
} from "./queue-owner-process.js";
import {
  queueOwnerRuntimeOptionsFromSend,
  readQueueOwnerStartupFailureDetail,
  spawnQueueOwnerProcess,
} from "./queue-owner-process.js";
import {
  cancelledDeferredCopyResult,
  runQueuedTask,
  type SharedClientRebindReason,
} from "./runtime.js";
import {
  createSessionJobs,
  endedByPersonNotice,
  jobsMessage,
  type EndJobsResult,
} from "./session-jobs.js";
import { settleFinishingSubagents } from "./subagent-finish.js";
import {
  releaseConfigDirOnTerminalClose,
  removeScratchOnTerminalClose,
  writeTerminalCloseRecord,
} from "./terminal-close.js";
import { createSendWakeGate, type SendWakeGate } from "./wake-gate.js";
import { createWorkbenchStop } from "./workbench-stop.js";

// Wall-clock budget for a cold-respawn owner startup, shared across all re-spawn
// attempts. It is a TIME bound, not a poll count: once the owner's lease exists a
// single poll costs ~2 s (the submit transport's connect retries), so a count of
// polls says nothing about how long the client waits (brick://addea939).
const QUEUE_OWNER_STARTUP_BUDGET_MS = 30_000;
// Bounded re-spawns within that budget. A transient single-owner startup failure
// (owner dies before lock+listen) must self-heal within ONE message; a persistent
// one must still fail fast (W13-24-14 / RCA §3.5). One spawn + up to two re-spawns.
const QUEUE_OWNER_MAX_SPAWN_ATTEMPTS = 3;
const QUEUE_OWNER_HEARTBEAT_INTERVAL_MS = 5_000;
// The submit transport retries a missing Unix socket for ~2s before surfacing
// QUEUE_NOT_ACCEPTING_REQUESTS. Check comfortably inside that pre-write budget
// so an idle owner can restore its listener without replaying the prompt.
const QUEUE_OWNER_SOCKET_CONTINUITY_INTERVAL_MS = 500;

// Path-1 deploy-staleness signal (W13-24-10). Primary signal: the dev-server deploy
// record's `.acpx.sha` (path from `ACPX_DEPLOY_VERSION_FILE`, else the box's runtime
// record, see box-runtime-info.ts). `refresh.sh` rewrites it on every deploy.
function readDeployRecordSha(): string | undefined {
  const infoPath = process.env.ACPX_DEPLOY_VERSION_FILE || defaultBoxRuntimeInfoPath();
  try {
    const parsed = JSON.parse(fs.readFileSync(infoPath, "utf8")) as { acpx?: { sha?: unknown } };
    const sha = parsed?.acpx?.sha;
    return typeof sha === "string" && sha.length > 0 ? sha : undefined;
  } catch {
    // Absent / unparseable / no `.acpx.sha`.
    return undefined;
  }
}

// Fallback signal: a content hash of the acpx CLI entry point on disk
// ("has my own code-on-disk changed since I started?").
function readEntryPointHash(): string | undefined {
  const entryPoint = process.argv[1];
  if (typeof entryPoint !== "string" || entryPoint.length === 0) {
    return undefined;
  }
  try {
    return createHash("sha1").update(fs.readFileSync(entryPoint)).digest("hex");
  } catch {
    return undefined;
  }
}

// Resolve a build token identifying the code generation the owner is running.
// Used purely to detect a deploy-staleness recycle — NEVER a liveness signal.
// Safe default (North Star): if NEITHER signal resolves (e.g. acpx is not on a
// dev-server), return `undefined` so the owner never staleness-recycles and stays
// warm forever. Errs toward never tearing down a live owner.
function readDeployedBuildToken(): string | undefined {
  const sha = readDeployRecordSha();
  if (sha !== undefined) {
    return `info:${sha}`;
  }
  const hash = readEntryPointHash();
  return hash !== undefined ? `entry:${hash}` : undefined;
}

/**
 * The owner's deploy-staleness probe, captured at the owner's start and asked at each idle check.
 *
 * IN AN AGENT POD (C9, block A11) the token is by release — `releases.acpx` is not the release the box's
 * `acpx` link points to (`src/pod/release-staleness.ts`) — and the info.json / entry-hash token below is
 * never consulted. EVERYWHERE ELSE (the control pod, a workbench, a rig, pod mode off) the body is the
 * path-1 token exactly as it was. The arm is chosen by `inAgentPod`, not by the placement switch, so no
 * host that is not an agent pod can reach the release arm.
 */
export type DeployStalenessProbe = (() => Promise<boolean>) & {
  /** The pod arm only: the pinned and the current release, while they differ. */
  releaseDetail?: () => PodReleaseDetail | undefined;
};

export function createDeployStalenessProbe(
  env: NodeJS.ProcessEnv = process.env,
): DeployStalenessProbe {
  if (inAgentPod(env)) {
    const podProbe = createPodReleaseStalenessProbe(env);
    return Object.assign(async () => podProbe.stale(), { releaseDetail: podProbe.detail });
  }
  // Deploy-staleness signal (Path 1, W13-24-10). Capture the owner's build token
  // at spawn; re-read it at each idle check. A difference means a deploy happened
  // while this owner was alive (it is running OUTDATED code) — the ONLY condition
  // under which a quiet, current-code owner may be recycled. Never a liveness check.
  const ownerBuildToken = readDeployedBuildToken();
  return async () => {
    // Safe default (North Star): no resolvable signal at spawn OR now → never
    // recycle, stay warm. We only recycle on a positive build difference.
    if (ownerBuildToken === undefined) {
      return false;
    }
    const current = readDeployedBuildToken();
    if (current === undefined) {
      return false;
    }
    return current !== ownerBuildToken;
  };
}

async function submitToRunningOwner(
  options: SessionSendOptions,
  waitForCompletion: boolean,
): Promise<SessionSendOutcome | undefined> {
  if (options.batch) {
    return await trySubmitBatchToRunningOwner({
      sessionId: options.sessionId,
      members: options.batch,
      permissionMode: options.permissionMode,
      nonInteractivePermissions: options.nonInteractivePermissions,
      permissionPolicy: options.permissionPolicy,
      outputFormatter: options.outputFormatter,
      errorEmissionPolicy: options.errorEmissionPolicy,
      timeoutMs: options.timeoutMs,
      suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
      promptRetries: options.promptRetries,
      codexSubscriptionCapWeeklyPercent: options.codexSubscriptionCapWeeklyPercent,
      verbose: options.verbose,
      sessionOptions: options.sessionOptions,
      onSubmitAccepted: options.onSubmitAccepted,
    });
  }
  return await trySubmitToRunningOwner({
    sessionId: options.sessionId,
    messageId: options.messageId,
    message: promptToDisplayText(options.prompt),
    prompt: options.prompt,
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    permissionPolicy: options.permissionPolicy,
    outputFormatter: options.outputFormatter,
    errorEmissionPolicy: options.errorEmissionPolicy,
    timeoutMs: options.timeoutMs,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    promptRetries: options.promptRetries,
    codexSubscriptionCapWeeklyPercent: options.codexSubscriptionCapWeeklyPercent,
    waitForCompletion,
    verbose: options.verbose,
    sessionOptions: options.sessionOptions,
    onSubmitAccepted: options.onSubmitAccepted,
  });
}

async function createQueueOwnerSharedClient(
  options: QueueOwnerRuntimeOptions,
  sessionRecord: Awaited<ReturnType<typeof resolveSessionRecord>>,
  // The owner's CURRENT options: its spawn-time flags, minus the settings ones once a
  // settings verb has moved the record (brick 6e27669f).
  sessionOptions: SessionAgentOptions | undefined,
): Promise<AcpClient> {
  return new AcpClient({
    agentCommand: sessionRecord.agentCommand,
    cwd: absolutePath(sessionRecord.cwd),
    mcpServers: options.mcpServers,
    permissionMode: options.permissionMode,
    nonInteractivePermissions: options.nonInteractivePermissions,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    terminal: options.terminal,
    suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
    verbose: options.verbose,
    sessionContext: await sessionContextFromRecord(sessionRecord),
    sessionOptions: mergeSessionOptions(sessionOptions, sessionOptionsFromRecord(sessionRecord)),
  });
}

type OwnerHeldSession = { client: AcpClient; sessionId: string; record: SessionRecord };

/**
 * ⚠️ AN IDLE OWNER MUST APPLY A SESSION CHANGE THROUGH ITS OWN CLIENT, NOT OPEN A
 * SECOND ONE. Between turns the owner's `sharedClient` still holds the adapter and
 * the thread loaded on it. The `runSessionSet*Direct` fallbacks connect a NEW client
 * and resume the thread, which an adapter that allows ONE writer per thread (Codex)
 * refuses — `thread … already has an active writer`, surfaced as a 502 `Internal
 * error` on every set-model / set-mode / set-config-option while the owner is alive.
 * Claude tolerates a second connection, which is why only Codex showed it. The
 * owner's `setDepth` handler already applies through `sharedClient` for the same
 * reason. Returns `undefined` when the client no longer holds the session (adapter
 * exited, session not loaded): the caller then takes the direct connect, and there
 * is no writer to collide with. The three idle fallbacks of the turn controller
 * (mode, model, config option) go through here; each has a "warm idle owner" row in
 * `test/integration.test.ts` against a single-writer mock adapter that goes red if
 * its fallback opens a second client again. A NEW setter added to the turn
 * controller is not covered by those rows — give it one.
 */
async function applyOnOwnerClient<T>(
  sessionRecordId: string,
  // A getter, not a client: `sharedClient` is replaced after an account switch.
  getSharedClient: () => AcpClient,
  apply: (held: OwnerHeldSession) => Promise<T>,
): Promise<{ value: T } | undefined> {
  const client = getSharedClient();
  const record = await resolveSessionRecord(sessionRecordId);
  if (!client.hasReusableSession(record.acpSessionId)) {
    return undefined;
  }
  const value = await apply({ client, sessionId: record.acpSessionId, record });
  await writeSessionRecord(record);
  return { value };
}

// Between turns only, so an adapter that never answers delays one turn start, not the session.
const LIVE_SETTING_TIMEOUT_MS = 30_000;

/**
 * brick 7312b7d5 Amendment A-4 — a model or effort taken mid-turn (e18c10a3), applied to the held
 * session before the next prompt, through the SAME calls as an idle set. No stream writer is open at
 * a turn start, so what the adapter re-advertises (the new model's effort ladder) is put on the record
 * here, as a connect does.
 */
async function applyLiveSettingOnOwner(
  sessionRecordId: string,
  getSharedClient: () => AcpClient,
  setting: LiveSetting,
): Promise<boolean> {
  const applied = await applyOnOwnerClient(sessionRecordId, getSharedClient, async (held) => {
    const mark = held.client.markAdvertisement();
    const timeoutMs = LIVE_SETTING_TIMEOUT_MS;
    if (setting.kind === "model") {
      await applySetModelToConnectedSession({ ...held, modelId: setting.value, timeoutMs });
    } else {
      const { configId, value } = setting;
      await applySetConfigOptionToConnectedSession({ ...held, configId, value, timeoutMs });
    }
    applyConfigOptionsToRecord(held.record, {
      configOptions: held.client.advertisedConfigOptionsSince(mark),
    });
  });
  return applied !== undefined;
}

function createQueueOwnerTurnController(
  options: QueueOwnerRuntimeOptions,
  getSharedClient: () => AcpClient,
  // brick 7312b7d5 K3.1 — the memo of LIVE slots applied to the HELD session (never the direct
  // connect: that applies to a second client, not to the process holding the tasks).
  noteLiveApplied: (slot: string, value: unknown) => void,
): QueueOwnerTurnController {
  const directOptions = (timeoutMs?: number) => ({
    sessionRecordId: options.sessionId,
    mcpServers: options.mcpServers,
    nonInteractivePermissions: options.nonInteractivePermissions,
    authCredentials: options.authCredentials,
    authPolicy: options.authPolicy,
    terminal: options.terminal,
    timeoutMs,
    verbose: options.verbose,
  });
  return new QueueOwnerTurnController({
    withTimeout: async (run, timeoutMs) => await withTimeout(run(), timeoutMs),
    setSessionModeFallback: async (modeId: string, timeoutMs?: number) => {
      const applied = await applyOnOwnerClient(
        options.sessionId,
        getSharedClient,
        async (held) => await applySetModeToConnectedSession({ ...held, modeId, timeoutMs }),
      );
      if (!applied) {
        await runSessionSetModeDirect({ ...directOptions(timeoutMs), modeId });
      }
    },
    setSessionModelFallback: async (modelId: string, timeoutMs?: number) => {
      const applied = await applyOnOwnerClient(
        options.sessionId,
        getSharedClient,
        async (held) => await applySetModelToConnectedSession({ ...held, modelId, timeoutMs }),
      );
      if (applied) {
        noteLiveApplied(MODEL_SLOT, modelId);
      } else {
        await runSessionSetModelDirect({ ...directOptions(timeoutMs), modelId });
      }
    },
    setSessionConfigOptionFallback: async (configId: string, value: string, timeoutMs?: number) => {
      const applied = await applyOnOwnerClient(
        options.sessionId,
        getSharedClient,
        async (held) =>
          await applySetConfigOptionToConnectedSession({ ...held, configId, value, timeoutMs }),
      );
      if (applied) {
        noteLiveAppliedConfigOption(noteLiveApplied, configId, value);
        return applied.value;
      }
      const result = await runSessionSetConfigOptionDirect({
        ...directOptions(timeoutMs),
        configId,
        value,
      });
      return result.response;
    },
  });
}

/** The effort slots a held-session `set_config_option` binds (`setDesiredConfigOption` writes both for `effort`). */
function noteLiveAppliedConfigOption(
  note: (slot: string, value: unknown) => void,
  configId: string,
  value: string,
): void {
  if (configId === "effort" || configId === "reasoning_effort") {
    note(`desired_config_options.${configId}`, value);
  }
  if (configId === "effort") {
    note("session_options.effort", value);
  }
}

function logDeferredCancelFailure(error: unknown, verbose?: boolean): void {
  if (!verbose) {
    return;
  }
  process.stderr.write(`[acpx] failed to apply deferred cancel: ${formatErrorMessage(error)}\n`);
}

function logQueueOwnerReady(params: {
  sessionId: string;
  ttlMs: number;
  maxQueueDepth: number;
  verbose?: boolean;
}): void {
  if (!params.verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] queue owner ready for session ${params.sessionId} (ttlMs=${params.ttlMs}, maxQueueDepth=${params.maxQueueDepth})\n`,
  );
}

function readLinuxProcessGroupId(): number | undefined {
  try {
    const stat = fs.readFileSync("/proc/self/stat", "utf8");
    const commandEndIndex = stat.lastIndexOf(")");
    if (commandEndIndex < 0) {
      return undefined;
    }
    const fieldsAfterCommand = stat
      .slice(commandEndIndex + 2)
      .trim()
      .split(/\s+/);
    const processGroupId = Number.parseInt(fieldsAfterCommand[2] ?? "", 10);
    return Number.isInteger(processGroupId) && processGroupId > 0 ? processGroupId : undefined;
  } catch {
    return undefined;
  }
}

function readProcessGroupIdFromPs(): number | undefined {
  try {
    const output = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const processGroupId = Number.parseInt(output.trim(), 10);
    return Number.isInteger(processGroupId) && processGroupId > 0 ? processGroupId : undefined;
  } catch {
    return undefined;
  }
}

function ownerIsGroupLeader(): boolean {
  if (process.platform === "win32") {
    return false;
  }
  return (readLinuxProcessGroupId() ?? readProcessGroupIdFromPs()) === process.pid;
}

/** The custody sweep of the signal path — synchronous writes only (see the handler). */
function sweepCustodyOnSignal(
  sessionId: string,
  owner: SessionQueueOwner | undefined,
  signal: string,
): void {
  try {
    // `custody` includes the main turn a session close cut (brick 570d2570).
    const custody = owner?.terminalizeCustodyOnSignal() ?? 0;
    const absorbed = terminalizeAbsorbedDeliveriesOnOwnerExit(sessionId);
    if (custody > 0 || absorbed.failed + absorbed.consumed + absorbed.deliveredAtClose > 0) {
      process.stderr.write(
        `[acpx] queue owner for session ${sessionId} took ${signal} while holding custody; ` +
          `wrote ${custody} custody + ${absorbed.failed} absorbed + ` +
          `${absorbed.consumed} consumed_before_cut + ` +
          `${absorbed.deliveredAtClose} delivered_at_close terminal(s)\n`,
      );
    }
  } catch {
    // Never throw from a signal handler: a lost terminal is bad, a teardown
    // that wedges until SIGKILL is worse.
  }
}

/** §7.3: the heartbeat stops IMMEDIATELY before the release — never earlier. */
export async function stopHeartbeatAndRelease(
  heartbeat: QueueOwnerHeartbeat,
  lease: QueueOwnerLease,
  owner: SessionQueueOwner | undefined,
): Promise<void> {
  heartbeat.stop();
  if (!heartbeat.isSuperseded()) {
    // Only OUR generation, and the socket path only while it holds the inode we bound (§7.2).
    await releaseQueueOwnerLease(lease, owner?.getSocketInode());
  }
}

/** How long a closing owner waits for finished sub-agents to be persisted. */
const SUBAGENT_SETTLE_CAP_MS = 2_000;

/** Exported for the sub-agent shutdown row (brick 99464f8c). */
export async function closeQueueOwnerRuntime(params: {
  lease: QueueOwnerLease;
  owner: SessionQueueOwner | undefined;
  heartbeat: QueueOwnerHeartbeat;
  socketContinuityTimer: NodeJS.Timeout | undefined;
  turnController: QueueOwnerTurnController;
  sharedClient: AcpClient;
  sessionId: string;
  exitKind: OwnerExitKind;
  verbose?: boolean;
  /** brick ad6ba1c2 — absent only for owners that never built a client. */
  taskReaper?: OwnerTaskReaper;
  exitReason?: string;
  liveBackgroundTasks?: () => number;
}): Promise<void> {
  // brick ae547131 §7.3 — the heartbeat keeps beating THROUGH shutdown (adapter close, snapshot,
  // index flush) and is cleared immediately before the release, so a closing owner never reads as
  // stale-heartbeat to a reader in another pod (rows F3/F4). It used to be cleared first.
  if (params.socketContinuityTimer) {
    clearInterval(params.socketContinuityTimer);
  }
  params.turnController.beginClosing();
  // brick 1fc4cd36 A2: say so in the lease (one coalesced beat; never awaited — the close does not wait for it).
  params.heartbeat.markClosing();
  // 493729fc F3: absorbed injected deliveries (codex steers folded into the
  // active turn) whose containing turn never settled would otherwise die with
  // this owner as accepted-forever. Sweep them to an outcome-unknown terminal
  // BEFORE tearing down the client — the flag flip inside is synchronous, so a
  // settle path racing the teardown can't double-write. The content may have
  // reached the model, so the terminal must lead to a manual resend decision,
  // never an auto-resend.
  const absorbedTerminals = terminalizeAbsorbedDeliveriesOnOwnerExit(params.sessionId);
  if (
    absorbedTerminals.failed + absorbedTerminals.consumed + absorbedTerminals.deliveredAtClose >
    0
  ) {
    process.stderr.write(
      `[acpx] queue owner exit wrote ${absorbedTerminals.failed} ABSORBED_TURN_NEVER_ENDED + ` +
        `${absorbedTerminals.consumed} consumed_before_cut + ` +
        `${absorbedTerminals.deliveredAtClose} delivered_at_close terminal(s) for session ${params.sessionId}\n`,
    );
  }
  // brick ad6ba1c2 §5.2 E — snapshot BEFORE anything is closed: claude's own cleanup (S2) runs
  // inside the client close, and whatever it leaves outside this owner's group is reaped after.
  const reapOwnerExit = beginOwnerExitReap(params);
  await params.owner?.close();
  await params.sharedClient.close().catch(() => {
    // best effort while queue owner is shutting down
  });
  // brick 99464f8c — sub-agents that reported their end may still be read; the
  // adapter is gone now, so read what is on disk, persist and close them.
  await settleFinishingSubagents({ capMs: SUBAGENT_SETTLE_CAP_MS });
  await reapOwnerExit();
  if (params.exitKind === "session-close") {
    // brick 9d34a178 — the deferred close's config-dir step, now that this owner's client has
    // released its holder (the order `releaseConfigDirOnTerminalClose` relies on).
    await releaseConfigDirAfterOwnClose(params.sessionId);
  }
  await writeQueueOwnerLifecycleSnapshot(params.sessionId, params.sharedClient);
  // The exit snapshot's index update may be in the coalesced scalar class —
  // drain it so the index reflects the final owner state (W2.3 / D6).
  await flushPendingSessionIndexUpdates().catch(() => {
    // best effort while queue owner is shutting down
  });
  // brick 81433524 D2: inside the lease, after the adapter is closed — the only point
  // that can prove no writer of this session is left. Idle releases only; it settles
  // (and if need be SIGKILLs) this owner's process group first. Never throws.
  await reapTranscriptsAtOwnerExit({
    sessionId: params.sessionId,
    exitKind: params.exitKind,
    isGroupLeader: ownerIsGroupLeader,
    superseded: params.heartbeat.isSuperseded(),
  });
  await stopHeartbeatAndRelease(params.heartbeat, params.lease, params.owner);
  if (params.verbose) {
    process.stderr.write(`[acpx] queue owner stopped for session ${params.sessionId}\n`);
  }
  // Final orphan backstop: adapter descendants share this owner's process group.
  // The leader guard prevents sweeping an embedding parent's unrelated group.
  if (ownerIsGroupLeader() && hasLiveProcessGroup(process.pid)) {
    signalProcessGroup(process.pid, "SIGKILL");
  }
}

async function releaseConfigDirAfterOwnClose(sessionId: string): Promise<void> {
  try {
    const record = await resolveSessionRecord(sessionId);
    releaseConfigDirOnTerminalClose(record);
    removeScratchOnTerminalClose(record);
  } catch {
    // best effort, like every other close's release — the orphan sweep remains the guarantee
  }
}

// The deferred close's best-effort ACP `session/close` — the step the non-self close sends as
// `close_session` — is bounded so a wedged adapter cannot hold the close open.
const DEFERRED_CLOSE_BACKEND_TIMEOUT_MS = 5_000;

/**
 * brick 9d34a178 — THE DEFERRED CLOSE, performed by this owner at a turn boundary: right after the
 * turn that asked for it ended (its messages persisted, its `acpx/turn` idle event and its own
 * `done` delivery terminal written by the runtime), and before the loop can hand out another task.
 * Returns true when the record is now closed and the owner must leave through its graceful exit
 * (`session-close`), which closes the adapter, reaps the task processes, releases the config dir,
 * runs the transcript reap with the close's parameters, releases the lease and exits.
 *
 * It is the existing close, run from inside: the SAME drain barrier the non-self close sends over
 * IPC (quiesce; every queued item `SESSION_CLOSED_UNDELIVERED`, sender told; an unforced close's
 * background-task check), the same ACP close, the same terminal record write.
 *
 * ⚠️ An UNFORCED request whose session has a background task live NOW (one started after the
 * request — the CLI's upfront gate refused any earlier one) is NOT performed: the drain's own check
 * refuses, the owner resumes normal service, the session stays open, and owner.log says so. Fail
 * open — nothing is destroyed — exactly as the non-self close refuses from inside its drain.
 */
async function performDeferredClose(params: {
  sessionId: string;
  owner: SessionQueueOwner;
  closeBackend: (timeoutMs?: number) => Promise<boolean>;
}): Promise<boolean> {
  const request = params.owner.takeDeferredClose();
  if (!request) {
    return false;
  }
  const drain = await params.owner.drainDeliveries(
    "session-close",
    0,
    !request.killBackgroundTasks,
  );
  if (drain.taskCheck === "refused") {
    process.stderr.write(formatDeferredCloseRefusedLine(params.sessionId, request, drain));
    return false;
  }
  await params.closeBackend(DEFERRED_CLOSE_BACKEND_TIMEOUT_MS).catch(() => {
    // best effort, as on the non-self close
  });
  const state = await writeTerminalCloseRecord(await resolveSessionRecord(params.sessionId));
  process.stderr.write(
    `[acpx] deferred close: session ${params.sessionId} closed at the end of its turn ` +
      `(requested ${request.requestedAt}${request.killBackgroundTasks ? ", --kill-background-tasks" : ""}; ` +
      `${drain.undelivered.length} undelivered SESSION_CLOSED_UNDELIVERED; record read-back ` +
      `${state.status === "read" && state.closed.present ? `closed=${String(state.closed.value)}` : "FAILED"})\n`,
  );
  return true;
}

export function formatDeferredCloseRefusedLine(
  sessionId: string,
  request: DeferredCloseRequest,
  drain: { tasks?: Array<{ taskId: string }> },
): string {
  const ids = (drain.tasks ?? []).map((task) => task.taskId).join(",");
  return (
    `[acpx] deferred close NOT performed for session ${sessionId}: ` +
    `${drain.tasks?.length ?? 0} background task(s) went live after the request ` +
    `(requested ${request.requestedAt}; tasks ${ids || "?"}); the session stays OPEN — ` +
    `close it again once they end, or with --kill-background-tasks\n`
  );
}

/** Takes the exit snapshot now; the returned step reaps it once the client is closed. */
function beginOwnerExitReap(params: {
  sessionId: string;
  taskReaper?: OwnerTaskReaper;
  exitReason?: string;
  liveBackgroundTasks?: () => number;
}): () => Promise<void> {
  const liveTasksAtExit = params.liveBackgroundTasks?.() ?? 0;
  const snapshot = params.taskReaper?.snapshot();
  return async () => {
    if (!snapshot) {
      return;
    }
    const reason = params.exitReason ?? "owner-exit";
    const reaped = await reapAndLogOnOwnerExit(params.sessionId, reason, snapshot);
    await clearChipIfStillOpen(params.sessionId, liveTasksAtExit, reaped?.taskProcesses ?? 0);
  };
}

/** HoD Q4: the session stays open after a release/recycle reap — clear its "⧖ running" chip. */
async function clearChipIfStillOpen(
  sessionId: string,
  liveTasks: number,
  taskProcesses: number,
): Promise<void> {
  if (liveTasks > 0 || taskProcesses > 0) {
    await clearBackgroundTaskChip(sessionId);
  }
}

// The catchable signals an external kill actually uses. `terminateProcess` sends
// SIGTERM, waits PROCESS_EXIT_GRACE_MS = 1_500, then SIGKILL — which is
// uncatchable by design and remains the irreducible residual (DESIGN §12 E6).
const QUEUE_OWNER_FATAL_SIGNALS = ["SIGTERM", "SIGINT"] as const;
// Conventional 128 + signum, so a supervisor still reads the death as signalled.
const FATAL_SIGNAL_EXIT_CODES: Record<string, number> = { SIGTERM: 143, SIGINT: 130 };

/**
 * D1 / A6 (brick://53437107) — the SIGTERM/SIGINT custody sweep. The single
 * riskiest change in this design, and the highest-value one.
 *
 * Until now the acpx tree had NO SIGTERM handler at all, so `sessions close`,
 * `forceRestartQueueOwner`, a pod SIGTERM or an operator all killed the owner
 * outright and `owner.close()` — the code that already writes honest terminals —
 * never ran. Everything the owner still held was destroyed in silence. That is
 * class B: 1–4 inter-agent messages lost per day, fleet-wide, for six weeks.
 * This handler covers EVERY external kill, not just the drain verb we added.
 *
 * Three constraints, all load-bearing (risk R1):
 *   - SYNCHRONOUS writes. An async `appendFile` does not flush before
 *     `process.exit()`, so the terminals would be lost exactly when they matter
 *     most. Everything below writes through the sync sibling.
 *   - BOUNDED. PROCESS_EXIT_GRACE_MS = 1_500 ms is the whole window before
 *     SIGKILL. Local sync appends only — no awaits, nothing that can block. A
 *     hang here would mean the owner no longer dies on SIGTERM, i.e. we would
 *     have made process teardown worse fleet-wide.
 *   - RE-ENTRANT. A second signal during the handler exits immediately rather
 *     than queueing behind the first.
 *
 * It also performs the orphan process-group reap that `closeQueueOwnerRuntime`
 * does as its own final act. Before this, an externally-killed owner stranded
 * its adapter descendants: the reap ran only on the graceful path, and only if
 * that path won a race against the 1.5 s SIGKILL. Relocating the same guarded
 * sweep here makes it deterministic on every signal path — on a shared box,
 * stranded adapters are how load reaches 40+.
 */
export function installQueueOwnerFatalSignalHandlers(params: {
  sessionId: string;
  /** The started owner, or a getter for one that may not exist yet (installed at lease acquire). */
  owner?: SessionQueueOwner;
  getOwner?: () => SessionQueueOwner | undefined;
  /** This owner's lease: released (compare-and-unlink, synchronous) before the group reap. */
  lease?: QueueOwnerLease;
}): () => void {
  return installQueueOwnerFatalShutdown(params).remove;
}

export type QueueOwnerFatalShutdown = {
  remove: () => void;
  /** Runs the signal path without a signal — the superseded owner's exit (CONCEPT §7.4, Q2). */
  shutdown: (reason: string) => void;
};

export function installQueueOwnerFatalShutdown(params: {
  sessionId: string;
  owner?: SessionQueueOwner;
  getOwner?: () => SessionQueueOwner | undefined;
  lease?: QueueOwnerLease;
  /** brick ad6ba1c2 §5.2 G — a getter like `getOwner`: the reaper exists only once the client does. */
  getTaskReaper?: () => OwnerTaskReaper | undefined;
  /** brick be6af6a4 — a Stop's check that is still open gets its outcome line. Synchronous, never throws. */
  writeStopLines?: () => void;
}): QueueOwnerFatalShutdown {
  const getOwner = params.getOwner ?? (() => params.owner);
  const writeStopLines = params.writeStopLines ?? (() => {});
  let handling = false;
  // Resolved ONCE, here, not inside the signal path: `ownerIsGroupLeader()`
  // reads /proc and, if that fails, shells out to `ps` — and the handler must do
  // no I/O that can block inside the grace window. A process's group does not
  // change after start, so the answer is stable for this owner's lifetime.
  const isGroupLeader = ownerIsGroupLeader();

  const onFatalSignal = (signal: string): void => {
    const exitCode = FATAL_SIGNAL_EXIT_CODES[signal] ?? 143;
    if (handling) {
      process.exit(exitCode);
    }
    handling = true;
    const owner = getOwner();
    // brick ad6ba1c2 §5.2 G — TERM the task processes OUTSIDE this owner's group first (they get
    // their cleanup chance while the sweep below runs). The adapter and claude are never signalled
    // here: the group SIGKILL below keeps owning them. Synchronous, bounded, never throws.
    const taskReap = createOwnerSignalReap(params.sessionId, params.getTaskReaper?.());
    taskReap.term();

    // THE ORDER BELOW IS LOAD-BEARING, NOT INCIDENTAL. The custody sweep must
    // COMPLETE before the process-group reap, because when this owner leads the
    // group that reap SIGKILLs *this process too*: nothing after it runs, and
    // SIGKILL is uncatchable, so no exit hook can rescue a pending write. That
    // is also why every write in the sweep is synchronous. Anything moved below
    // the reap becomes dead code silently.
    sweepCustodyOnSignal(params.sessionId, owner, signal);
    writeStopLines();

    // brick ae547131 §7.3 — release OUR OWN lease before the group reap (anything after the reap is
    // dead code). Synchronous compare-and-unlink: our generation only, our socket inode only. A
    // SIGTERMed owner used to leave its lease behind — a 30 s F4 wait for every reader in another pod.
    if (params.lease) {
      releaseQueueOwnerLeaseSync(params.lease, owner?.getSocketInode(), fs);
    }

    // brick ad6ba1c2 — the owner.log line, then SIGKILL to whatever task process outlived the TERM.
    // Above the group reap: anything below it is dead code when this owner leads the group.
    taskReap.kill(signal);

    // Adapter descendants share this owner's process group. The leader guard is
    // what stops an owner embedded in someone else's group from sweeping a group
    // it does not own — the same guard the graceful path carries.
    if (isGroupLeader && hasLiveProcessGroup(process.pid)) {
      signalProcessGroup(process.pid, "SIGKILL");
    }

    // Reached only when this owner does not lead a live group. R1 is absolute:
    // the owner always dies.
    process.exit(exitCode);
  };
  for (const signal of QUEUE_OWNER_FATAL_SIGNALS) {
    process.on(signal, onFatalSignal);
  }
  return {
    remove: () => {
      for (const signal of QUEUE_OWNER_FATAL_SIGNALS) {
        process.off(signal, onFatalSignal);
      }
    },
    shutdown: (reason) => onFatalSignal(reason),
  };
}

/**
 * The owner's heartbeat (brick ae547131 §7.3): from lease acquire until immediately before release,
 * and the fence (§7.2): a beat that finds ANOTHER generation in the lease reports `superseded`, and
 * this owner then never touches the lease or the socket path again (§7.4).
 */
export type QueueOwnerHeartbeat = {
  start: (queueDepth: () => number) => void;
  beat: (queueDepth: number) => Promise<void>;
  stop: () => void;
  isSuperseded: () => boolean;
  /** Beats started and not yet finished (queued behind the lease guard or in flight): 0 or 1. */
  pendingBeats: () => number;
  /** Publishes `closing` in the lease with the next beat (A2). */
  markClosing: () => void;
};

export function createQueueOwnerHeartbeat(params: {
  lease: QueueOwnerLease;
  onSuperseded: () => void;
  /** Test seam: the beat interval; production uses `QUEUE_OWNER_HEARTBEAT_INTERVAL_MS`. */
  intervalMs?: number;
}): QueueOwnerHeartbeat {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let superseded = false;
  let pending = 0;
  let lastDepth = 0;
  /** The ONE beat queued or in flight (brick 1fc4cd36 A1), and the newest depth asked for while it runs. */
  let inFlight: Promise<void> | undefined;
  let rerunDepth: number | undefined;
  const stop = (): void => {
    stopped = true;
    rerunDepth = undefined;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const writeOnce = async (queueDepth: number): Promise<void> => {
    if (stopped) {
      return;
    }
    // `isCurrent` is re-checked INSIDE the lease guard: a beat in flight when the owner stops must
    // not re-publish a lease the release just removed.
    pending += 1;
    const outcome = await refreshQueueOwnerLease(params.lease, {
      queueDepth,
      isCurrent: () => !stopped,
    })
      .catch(() => "skipped" as const)
      .finally(() => {
        pending -= 1;
      });
    if (outcome === "superseded" && !superseded) {
      superseded = true;
      stop();
      params.onSuperseded();
    }
  };
  /**
   * SINGLE-FLIGHT. On a guard slower than the beat interval (an agent pod: one guarded op > 5 s) a fire-and-forget
   * beat per tick queued without bound — hundreds of beats, and the release behind all of them for 40+ min. Now at
   * most ONE beat is queued or in flight; a call that arrives meanwhile only records the newest depth and is
   * answered by a single follow-up beat. `stop()` drops that follow-up, so after it the release waits behind at most
   * the one beat already in the guard.
   */
  const beat = (queueDepth: number): Promise<void> => {
    lastDepth = queueDepth;
    if (stopped) {
      return Promise.resolve();
    }
    if (inFlight) {
      rerunDepth = queueDepth;
      return inFlight;
    }
    inFlight = (async () => {
      let depth = queueDepth;
      for (;;) {
        await writeOnce(depth);
        if (rerunDepth === undefined || stopped) {
          return;
        }
        depth = rerunDepth;
        rerunDepth = undefined;
      }
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
  return {
    start: (queueDepth) => {
      if (timer || stopped) {
        return;
      }
      timer = setInterval(() => {
        // A tick that finds a beat still running adds nothing: that beat's write is newer than this tick.
        if (!inFlight) {
          void beat(queueDepth());
        }
      }, params.intervalMs ?? QUEUE_OWNER_HEARTBEAT_INTERVAL_MS);
      // Never the only thing keeping an owner alive (an early exit before the main loop).
      timer.unref();
    },
    beat,
    stop,
    isSuperseded: () => superseded,
    pendingBeats: () => pending,
    markClosing: () => {
      params.lease.closing = true;
      void beat(lastDepth);
    },
  };
}

async function writeQueueOwnerLifecycleSnapshot(
  sessionId: string,
  sharedClient: AcpClient,
): Promise<void> {
  try {
    const record = await resolveSessionRecord(sessionId);
    applyLifecycleSnapshotToRecord(record, sharedClient.getAgentLifecycleSnapshot());
    await writeSessionRecordAtBoundary(record);
  } catch {
    // best effort - session may already be cleaned up
  }
}

// Parse an integer-millisecond env var. Empty/absent → undefined so the
// normalizer applies its default; this guards against `Number("") === 0`
// silently disabling a feature on an unset-but-present env var.
function parseEnvMs(raw: string | undefined): number | undefined {
  if (raw == null || raw.trim() === "") {
    return undefined;
  }
  return Number(raw);
}

// W13-24-14 Phase 2 — the idle-owner release reasons. Two INDEPENDENT triggers,
// OR'd, that share one safety gate (see decideIdleOwnerRelease):
//   - "deploy-staleness": the owner is running OUTDATED code (W13-24-10 Path 1).
//   - "idle-memory":      the owner is provably idle past the memory timeout.
// ⚠️ NO "output-style-change" REASON (brick 6e27669f, GA1): a settings change never makes an
// owner exit. A pending style is bound by the owner's pre-turn rebind instead, which keeps the
// queue; an idle owner with a pending style simply idles out under "idle-memory".
export type IdleOwnerReleaseReason = "deploy-staleness" | "idle-memory";

export type IdleOwnerReleaseDecision =
  | { release: false }
  | { release: true; reason: IdleOwnerReleaseReason };

export type DecideIdleOwnerReleaseInput = {
  ttlMs: number;
  hasActiveTurn: boolean;
  now: number;
  lastIdleDrainActivityAt: number;
  lastTaskCompletedAt: number;
  quiescenceWindowMs: number;
  idleReleaseMs: number;
  // Person keep (order 1): while `now - lastPersonTurnEndedAt < personKeepMs` the IDLE-MEMORY release
  // waits, so a session a person wrote to keeps its agent past `idleReleaseMs`. Only `idle-memory` is
  // held: the shared gate, `deploy-staleness` and every exit outside this function are untouched.
  // `personKeepMs` 0/absent = today's behaviour (the caller passes 0 outside a pool pod).
  personKeepMs?: number;
  // The end of the last turn a PERSON's message started (`interactive`); undefined = none yet. A later
  // agent or automation turn never moves it, so it can never shorten the keep.
  lastPersonTurnEndedAt?: number;
  // brick://0c593c10 — background tasks the adapter still holds. Above zero the
  // shared gate stays CLOSED: no release for any reason, at any idle age —
  // unless the session's record is closed (`recordClosed`).
  liveBackgroundTaskCount: number;
  // brick://0c593c10 (ad6ba1c2 design) — whether the session RECORD is closed.
  // Lazy, like deployDiffers: it re-reads the record, and is consulted only
  // when everything else in the gate holds AND a task is live, so the common
  // path never pays for it.
  recordClosed: () => boolean | Promise<boolean>;
  // Lazy so the deploy-file read happens ONLY after the safety gate already holds
  // (preserves the W13-24-10 short-circuit cost-ordering). Pure helper otherwise.
  deployDiffers: () => boolean | Promise<boolean>;
};

// THE LOAD-BEARING DECISION (W13-24-14 Phase 2). Pure (modulo the deployDiffers
// thunk) so the North-Star gate is unit-testable without a live owner, mirroring
// how the queue module factors isRecoverableQueueOwnerState / classifyQueueOwnerState.
//
// Separation of concerns — state it once, here, so no future edit blurs it:
//   * The SHARED GATE (`ownerIsIdleAndQuiescent`) decides WHETHER a maybe-active owner is
//     protected. It is the North-Star invariant and is evaluated ONCE so a future
//     edit cannot relax it for one release reason while keeping it for the other.
//   * The accumulated-idle CLOCK (`idleReleaseMs`) decides only WHEN an owner that
//     has ALREADY passed the gate is released. It can NEVER release an active owner
//     — a clock bug can at worst over-release a genuinely-idle owner (benign:
//     cold-respawn recovers WITH context).
/** How often an idle owner ASKS its gate. NOT the quiescence window — see below. */
export const IDLE_CHECK_CADENCE_MS = 5_000;

/**
 * The two timings of an idle check, kept apart ON PURPOSE.
 *
 * `quiescenceWindowMs` is the span the shared gate requires to have been free of
 * idle-drain relay activity. `pollTimeoutMs` is merely how long we wait before
 * ASKING. They were one variable until 2026-09-07, which meant the only way to
 * check more often was to shorten the window — and a shorter window RELAXES the
 * gate (`now - lastIdleDrainActivityAt >= quiescenceWindowMs` is easier to
 * satisfy). Polling faster would then have released owners still relaying
 * background work, and the diff would have looked like a performance tweak.
 *
 * Exported so that invariant is assertable in a unit test rather than trusted to
 * a comment: the window must NOT shrink when the cadence does.
 */
export function idleCheckTimings(idleWindowMs: number | undefined): {
  pollTimeoutMs: number | undefined;
  quiescenceWindowMs: number;
} {
  return {
    pollTimeoutMs: idleWindowMs == null ? undefined : Math.min(idleWindowMs, IDLE_CHECK_CADENCE_MS),
    quiescenceWindowMs: idleWindowMs ?? 0,
  };
}

/**
 * The SHARED safety gate, evaluated ONCE for every release reason — whether a
 * maybe-active owner is protected. Factored out of decideIdleOwnerRelease so the
 * gate stays one expression a reader can audit in one place.
 */
async function ownerIsIdleAndQuiescent(input: DecideIdleOwnerReleaseInput): Promise<boolean> {
  // EVERY reason requires provably-idle + quiescent:
  //   - ttlMs !== 0    : `--ttl 0` is the master never-recycle opt-out
  //                      (belt-and-suspenders; nextTask(undefined) never times out,
  //                      so the idle branch is structurally unreachable at ttl 0).
  //   - !hasActiveTurn : the reliable local turn signal (starting/active or a live
  //                      prompt) — NEVER inFlight / heartbeat age. A long 15-20 min
  //                      tool call keeps the turn active → the owner is never idle.
  //   - quiescent      : no inter-turn idle-drain relay within the check cadence,
  //                      so an owner relaying background work is never torn down.
  //   - no live background task (brick://0c593c10, Daniel 2026-10-29): a release
  //                      closes the adapter, and that KILLS every `run_in_background`
  //                      Bash, Monitor and background Agent it holds. A live task
  //                      means the session is still running, exactly like an active
  //                      turn, so it closes the gate for EVERY reason — idle-memory,
  //                      deploy-staleness — with NO time cap.
  //                      (8f539d53 only floored the idle-memory clock at 30 min and
  //                      then killed the task; the other two reasons ignored it.)
  //                      ⚠️ ACCEPTED TRADE-OFF: a task that never ends — a Monitor
  //                      following a log, a server started in the background — keeps
  //                      this session's three processes alive until it ends or the
  //                      session is closed (an explicit close: brick ad6ba1c2). Once
  //                      the last task ends, the normal rules apply unchanged: the
  //                      idle clock and the quiescence window after the task's
  //                      notification turn.
  //                      ⚠️ EXCEPT A CLOSED RECORD: the hold never applies to a
  //                      session whose record is closed. In a mixed-version window
  //                      (a new acpx refusing a close, an old acpx-ui stamping
  //                      `closed` anyway) a closed session's owner with a never-
  //                      ending Monitor would otherwise be held forever; released,
  //                      its reap ends the tasks, which is what closing means.
  const idleAndQuiescent =
    input.ttlMs !== 0 &&
    !input.hasActiveTurn &&
    input.now - input.lastIdleDrainActivityAt >= input.quiescenceWindowMs;
  if (!idleAndQuiescent) {
    return false;
  }
  return input.liveBackgroundTaskCount === 0 || (await input.recordClosed());
}

/**
 * Does the person keep hold the idle-memory release back? Yes while the last turn a person's message
 * started ended less than `personKeepMs` ago. Measured from that turn's end alone — never from relay
 * activity or a later agent turn, which only ever move the ordinary idle clock.
 */
function personKeepHolds(input: DecideIdleOwnerReleaseInput): boolean {
  return (
    (input.personKeepMs ?? 0) > 0 &&
    input.lastPersonTurnEndedAt !== undefined &&
    input.now - input.lastPersonTurnEndedAt < (input.personKeepMs ?? 0)
  );
}

/**
 * THE ONE PLACE THE PERSON KEEP READS A TASK'S ADMISSION CLASS (order 1, ruling 6e75a17b). The declared
 * class decides the capacity class AND this keep, and NOTHING else — a third use goes back to the
 * authority, not into this function's callers. Only `interactive` (atrium's word for an identified
 * person) counts; `delivery`, `automation`, `spawn` and an ABSENT class — which is what a prompt an agent
 * sends with `acpx` from its own shell carries, because acpx deletes the variable at CLI start — do not.
 * ⚠️ DO NOT widen this to "anything but delivery/automation": absent is the agent's shell, and a person's
 * turn that an agent continues must not lend its keep to the agent's own prompts.
 * Known and accepted: an agent that sets `interactive` by hand gains one idle pod for the keep's length
 * and no right. Pinned by test/person-keep.test.ts.
 */
export function startedByPerson(tasks: readonly { admissionClass?: string }[]): boolean {
  return tasks.some((task) => task.admissionClass === "interactive");
}

/**
 * The person keep this owner runs with, read once at owner start: `ACPX_OWNER_PERSON_KEEP_MS` (unset ⇒
 * 60 min; 0 ⇒ off; invalid ⇒ 60 min with a stderr warning), but only in a POOL pod — told from a HOME
 * pod by the pod's own `NV_AGENT_PLACEMENT` fact (`ownPodPlacement`, the lease's `placement`), so no
 * manifest line is needed. Anywhere else (the control pod, a home pod, a pod that does not say) it is
 * 0: today's behaviour.
 */
export function resolveOwnerPersonKeepMs(
  env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = (line) => process.stderr.write(line),
): number {
  if (ownPodPlacement(env) !== "pool") {
    return 0;
  }
  return normalizeOwnerPersonKeepMs(env.ACPX_OWNER_PERSON_KEEP_MS, (raw) =>
    warn(
      `[acpx] ACPX_OWNER_PERSON_KEEP_MS=${JSON.stringify(raw)} is not a non-negative number of ms; using the default\n`,
    ),
  );
}

export async function decideIdleOwnerRelease(
  input: DecideIdleOwnerReleaseInput,
): Promise<IdleOwnerReleaseDecision> {
  if (!(await ownerIsIdleAndQuiescent(input))) {
    return { release: false };
  }

  // Deploy-staleness checked first: an owner that is BOTH outdated AND long-idle is
  // reported under the more specific, more actionable reason. The deploy check (a
  // file read) is evaluated only now — after the gate already holds.
  if (await input.deployDiffers()) {
    return { release: true, reason: "deploy-staleness" };
  }

  // idle-memory: provably idle past the timeout. The accumulated-idle clock is
  // now - max(lastTaskCompletedAt, lastIdleDrainActivityAt): ANY activity — a
  // completed turn or a relay message — resets it, so only genuine silence
  // accumulates. idleReleaseMs <= 0 disables ONLY this path (deploy recycle survives).
  if (
    input.idleReleaseMs > 0 &&
    input.now - Math.max(input.lastTaskCompletedAt, input.lastIdleDrainActivityAt) >=
      input.idleReleaseMs &&
    !personKeepHolds(input)
  ) {
    return { release: true, reason: "idle-memory" };
  }

  return { release: false };
}

/**
 * brick 6e27669f F3 — the idle drain writes back the record it read when the owner went idle. The
 * durable overlay carries the preference fields, but NOT the account binding (`profile`,
 * `subscription`, `subscription_switch`, `account_switch`), so a warm `set subscription` /
 * `set profile` was erased by this write-back before the next turn's pre-turn check could see it:
 * no rebind, and the user's pick silently dropped (9df709f4 VERIFICATION F3). Before 6e27669f such
 * an owner was SIGTERMed by the set and never wrote back.
 *
 * Nothing in the owner changes `session_options` while it is idle — owner-arm sets write the disk
 * themselves, and every account switch the owner makes runs inside a turn, after this drain has
 * stopped — so the disk's `session_options` are the truth here, whole.
 * ⚠️ Do not widen this to the TURN's checkpoints: a turn's failover switch is newer than the disk.
 * Row "F3" in test/settings-rebind.test.ts.
 */
function withPersistedSessionOptions(
  acpx: SessionAcpxState | undefined,
  persisted: SessionAcpxState | undefined,
): SessionAcpxState | undefined {
  if (!persisted) {
    return acpx;
  }
  const next: SessionAcpxState = { ...acpx };
  if (persisted.session_options) {
    next.session_options = structuredClone(persisted.session_options);
  } else {
    delete next.session_options;
  }
  return next;
}

// What the owner's OWN settings traffic produces on an idle client: the adapter's echo of the
// changed state. Measured on claude-agent-acp 356a1ed (6e27669f fix round): a warm `set model`
// answers with `config_option_update` and then a `usage_update` (the new model's context window);
// its replay at the next connect adds `available_commands_update` and a `_claude/backgroundTasks`
// snapshot; a `set_mode` pushes `current_mode_update`. None of them is work output: background
// work also streams chunks or tool calls, and a LIVE task already closes the gate through
// `liveBackgroundTaskCount`, with no time cap.
const SETTINGS_ECHO_UPDATES = new Set([
  "config_option_update",
  "current_mode_update",
  "available_commands_update",
  "usage_update",
]);
const STATE_SNAPSHOT_METHODS = new Set(["_claude/backgroundTasks"]);

/**
 * brick 6e27669f F4 — whether a message the idle drain sees is BACKGROUND work, the only thing that
 * may hold the quiescence gate closed.
 *
 * ⚠️ DO NOT STAMP EVERY MESSAGE AGAIN. The owner itself talks to its idle client: an owner-arm
 * `set effort` / `set model` / `set-mode` sends a request, gets its response and the adapter's
 * echo. Counted as relay activity, that one set held the gate closed for the whole TTL-derived
 * quiescence window (15 min by default) — an owner plus its adapter tree stayed resident 14m55s
 * instead of the idle release (9df709f4 VERIFICATION F4; before 6e27669f such an owner was
 * SIGTERMed by the set, so nothing reached this). Rows "F4" in test/settings-rebind.test.ts.
 * The messages are still RELAYED to the stream; only the stamp is gated.
 */
export function isIdleDrainActivity(direction: AcpMessageDirection, message: unknown): boolean {
  if (direction !== "inbound" || !message || typeof message !== "object") {
    return false; // the owner's own request: a set, a close, a task query
  }
  const msg = message as { method?: unknown; params?: { update?: { sessionUpdate?: unknown } } };
  if (typeof msg.method !== "string") {
    return false; // a response to one of the owner's own requests
  }
  // Any other method is the agent asking for something, or working: activity.
  return !isStateEcho(msg.method, msg.params?.update?.sessionUpdate);
}

function isStateEcho(method: string, sessionUpdate: unknown): boolean {
  if (STATE_SNAPSHOT_METHODS.has(method)) {
    return true;
  }
  return (
    method === "session/update" &&
    typeof sessionUpdate === "string" &&
    SETTINGS_ECHO_UPDATES.has(sessionUpdate)
  );
}

/** `5m02s` — whole minutes, then zero-padded seconds (floored). */
function formatIdleAge(idleMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(idleMs / 1000));
  return `${Math.floor(totalSeconds / 60)}m${String(totalSeconds % 60).padStart(2, "0")}s`;
}

/**
 * brick a81e16a1 (R4) — the owner.log release line. ⚠️ Everything up to and
 * including `next prompt cold-respawns with context` is BYTE-IDENTICAL to the
 * line before R4: log readers (the test-engineer's plans, the conception lane's
 * census scripts) match on it. The diagnostics are APPENDED after `; ` so the
 * line says when the release happened, how long the owner had been idle on the
 * same clock `decideIdleOwnerRelease` used, and how many background tasks the
 * release killed — without a second log line to correlate.
 */
export function formatOwnerReleaseLine(input: {
  sessionId: string;
  reason: IdleOwnerReleaseReason;
  at: number;
  idleMs: number;
  liveBackgroundTasks: number;
  /** An owner in an agent pod released for a stale release (C9): `release=<pinned> current=<link>`. */
  releases?: PodReleaseDetail;
}): string {
  return (
    `[acpx] queue owner releasing session ${input.sessionId} (reason=${input.reason}); ` +
    `next prompt cold-respawns with context; at=${new Date(input.at).toISOString()} ` +
    `idle=${formatIdleAge(input.idleMs)} live_background_tasks=${input.liveBackgroundTasks}` +
    (input.releases ? ` release=${input.releases.pinned} current=${input.releases.current}` : "") +
    "\n"
  );
}

/**
 * brick 7312b7d5 K2 — C2's object for a rebuild a consent drove: the consented tasks, then any task
 * outside the consent (an account rebind's race, D6) as a late task — never ended without a name.
 */
function consentedKillReply(
  consent: BindSettingsConsent | undefined,
  tasksBefore: LiveBackgroundTask[],
  ended: { reap?: ReapReport; claudeGone: boolean } | undefined,
): { backgroundTasks?: Record<string, unknown> } {
  if (!consent || tasksBefore.length === 0) {
    return {};
  }
  const consented = new Set(consent.taskIds);
  return {
    backgroundTasks: backgroundTasksJson(
      {
        queried: true,
        killed: true,
        tasks: tasksBefore.filter((task) => consented.has(task.taskId)),
      },
      ended?.reap ?? unmeasuredReap(),
      ended?.claudeGone ?? false,
      tasksBefore.filter((task) => !consented.has(task.taskId)),
    ),
  };
}

/** brick 7312b7d5 K3.2 — what the owner answers a `bind_settings`. */
type BindSettingsReply = { bound: "now" | "turn-end"; backgroundTasks?: Record<string, unknown> };

type KillReason = { reason: BackgroundTasksEndedReason; from?: string; to?: string };

/** K5 — why a rebuild before (or between) turns ended the tasks. */
function rebuildKillReason(
  reason: SharedClientRebindReason,
  record: SessionRecord,
  tasks: readonly LiveBackgroundTask[],
  consent: BindSettingsConsent | undefined,
): KillReason {
  if (reason.kind === "settings") {
    return { reason: settingsKillReason(tasks, consent) };
  }
  const from = record.acpx?.session_options?.account_switch?.fromProfile;
  return {
    reason: reason.trigger === "lock" ? "lock-switch" : "selection",
    ...(from ? { from } : {}),
    to: reason.profile,
  };
}

/** K5 — why a turn-boundary exit ends the tasks: failover (or the fable-degrade riding it), a lock, a refused command. */
async function recycleKillReason(
  sessionId: string,
  exitReason: string,
  turnStartedAt: string,
): Promise<KillReason> {
  if (exitReason === "lock-blocked" || exitReason === "agent-command-refused") {
    return { reason: exitReason };
  }
  const options = (await resolveSessionRecord(sessionId).catch(() => undefined))?.acpx
    ?.session_options;
  return (
    fableDegradeDuring(options?.fable_degrade, turnStartedAt) ?? {
      reason: "failover",
      ...switchEnds(options?.account_switch),
    }
  );
}

/** A fable→opus degrade stamped during this turn rides the failover recycle (failover.ts). */
function fableDegradeDuring(
  degrade: { from: string; to: string; at: string } | undefined,
  turnStartedAt: string,
): KillReason | undefined {
  return degrade && degrade.at >= turnStartedAt
    ? { reason: "fable-degrade", from: degrade.from, to: degrade.to }
    : undefined;
}

function switchEnds(switched: { fromProfile?: string; toProfile?: string } | undefined): {
  from?: string;
  to?: string;
} {
  return {
    ...(switched?.fromProfile ? { from: switched.fromProfile } : {}),
    ...(switched?.toProfile ? { to: switched.toProfile } : {}),
  };
}

function logTurnBoundaryRecycle(sessionId: string, reason: string, liveBackgroundTasks: number) {
  process.stderr.write(
    `[acpx] queue owner recycling session ${sessionId} after turn (reason=${reason}); ` +
      `killing ${liveBackgroundTasks} live background task(s); next prompt cold-respawns with context\n`,
  );
}

// brick://3356183e: a lock or selection switch decided before a turn. The owner's
// shared client is bound to the OLD subscription's config dir, so it is replaced by
// one built from the switched record — exactly what a cold-spawned owner on the new
// subscription would build. Built first, closed second: a failed build keeps the old
// client and returns undefined, and the turn falls back to a fresh client + recycle.
// brick a0182aed F3 — a deferred copy of a message whose other copy the user cancelled: one `cancelled` terminal, a
// waiting caller answered `cancelled`, never run (see the turn-end requeue in runSessionQueueOwner).
async function settleDeferredCopyCancelled(sessionId: string, copy: QueueTask): Promise<void> {
  if (copy.terminalWritten) {
    copy.close();
    return;
  }
  copy.terminalWritten = true;
  appendDeliveryStreamEventSync(sessionId, copy, "cancelled", undefined, {
    stopReason: "cancelled",
  });
  if (copy.waitForCompletion) {
    try {
      copy.send({
        type: "result",
        requestId: copy.requestId,
        result: cancelledDeferredCopyResult(await resolveSessionRecord(sessionId)),
      });
    } catch {
      // best effort: the terminal above is the record of it
    }
  }
  copy.close();
}

// Closing the old client kills its adapter; proactive selection never gets here with
// live background tasks (it defers), a lock switch can, and says so.
// brick 6e27669f: the same replacement binds a settings change (`reason.kind ===
// "settings"`). A failed settings build keeps the old client too, and nothing is
// recycled: the owner retries at its next turn.
async function replaceSharedClientInPlace(params: {
  options: QueueOwnerRuntimeOptions;
  current: AcpClient;
  reason: SharedClientRebindReason;
  record: SessionRecord;
  sessionOptions: SessionAgentOptions | undefined;
  liveBackgroundTasks: number;
  taskReaper?: OwnerTaskReaper;
  /** brick 7312b7d5 K5 — after the old client closed and its tasks were reaped, before the chip clear. */
  onEnded?: (reap: ReapReport | undefined, claudeGone: boolean) => Promise<void>;
}): Promise<AcpClient | undefined> {
  const { options, reason } = params;
  const startedAt = Date.now();
  let replacement: AcpClient;
  try {
    replacement = await createQueueOwnerSharedClient(options, params.record, params.sessionOptions);
  } catch (error) {
    process.stderr.write(sharedClientRebuildFailedLine(options.sessionId, reason, error));
    return undefined;
  }
  // brick ad6ba1c2 §5.2 F — the old adapter's tasks, admitted before its client closes.
  await closeAndReapOldClient(params);
  // The time this adds to the turn: building the client spawns nothing (the adapter
  // starts when the turn connects, as on any cold owner); closing the old one costs
  // nothing on a cold owner and one graceful adapter exit on a warm one.
  const replaced =
    `replaced its adapter client in ${Date.now() - startedAt} ms, ` +
    `killing ${params.liveBackgroundTasks} live background task(s)\n`;
  process.stderr.write(
    reason.kind === "settings"
      ? `[acpx] queue owner rebound session ${options.sessionId} before the turn (reason=settings); ${replaced}`
      : `[acpx] queue owner switched session ${options.sessionId} to ${reason.profile} before the turn ` +
          `(by ${reason.trigger}); ${replaced}`,
  );
  return replacement;
}

/**
 * brick ad6ba1c2 §5.2 F — the old adapter's tasks, admitted before its client closes; then (brick
 * 7312b7d5 K5) the caller's report, BEFORE the chip-clearing empty `_claude/backgroundTasks` line.
 */
async function closeAndReapOldClient(params: {
  options: QueueOwnerRuntimeOptions;
  current: AcpClient;
  reason: SharedClientRebindReason;
  liveBackgroundTasks: number;
  taskReaper?: OwnerTaskReaper;
  onEnded?: (reap: ReapReport | undefined, claudeGone: boolean) => Promise<void>;
}): Promise<void> {
  const { reason } = params;
  const sessionId = params.options.sessionId;
  const snapshot = params.taskReaper?.snapshot();
  const claudeGone = await params.current.close().then(
    () => true,
    () => false,
  );
  const cause = reason.kind === "settings" ? "a settings rebind" : `a switch to ${reason.profile}`;
  const reaped = snapshot ? await reapAndLogOnOwnerExit(sessionId, cause, snapshot) : undefined;
  await params.onEnded?.(reaped, claudeGone).catch(() => {});
  if (snapshot) {
    await clearChipIfStillOpen(sessionId, params.liveBackgroundTasks, reaped?.taskProcesses ?? 0);
  }
}

function sharedClientRebuildFailedLine(
  sessionId: string,
  reason: SharedClientRebindReason,
  error: unknown,
): string {
  return reason.kind === "settings"
    ? `[acpx] queue owner could not rebind session ${sessionId} to its changed settings; ` +
        `this turn runs on the old client and the next turn retries: ${formatErrorMessage(error)}\n`
    : `[acpx] queue owner could not rebuild its client for session ${sessionId} after a ` +
        `switch to ${reason.profile}; this turn runs on a fresh client: ${formatErrorMessage(error)}\n`;
}

type IdleStreamDrain = {
  stop: () => Promise<void>;
};

// eslint-disable-next-line complexity -- fork integration function; intentionally over budget, refactor would risk verified merge semantics
export async function runSessionQueueOwner(options: QueueOwnerRuntimeOptions): Promise<void> {
  // C1.1 / K4: the owner entry refuses unless it is in the session's own pod (pod mode); first, so
  // nothing — no lease, no socket, no heartbeat — exists for an owner that must not run here.
  assertOwnerEntryInOwnPod(options.sessionId);
  const lease = await tryAcquireQueueOwnerLease(options.sessionId);
  if (!lease) {
    return;
  }

  // brick ae547131 §7.3 — from the moment the lease is ours: the heartbeat beats (a starting owner
  // must not look stale to a reader in another pod for as long as startup takes), and the fatal-
  // signal handlers are live, so a SIGTERM during startup still releases the lease (aligns with
  // openclaw/acpx bad3e934). Both used to start only after `listen`.
  let owner: SessionQueueOwner | undefined;
  let taskReaper: OwnerTaskReaper | undefined;
  let stopLinesOnSignal: (() => void) | undefined;
  const fatalShutdown = installQueueOwnerFatalShutdown({
    sessionId: options.sessionId,
    getOwner: () => owner,
    lease,
    getTaskReaper: () => taskReaper,
    writeStopLines: () => stopLinesOnSignal?.(),
  });
  const heartbeat = createQueueOwnerHeartbeat({
    lease,
    onSuperseded: () => exitSupersededOwner(options.sessionId, owner, fatalShutdown),
  });
  await heartbeat.beat(0);
  heartbeat.start(() => owner?.queueDepth() ?? 0);

  const sessionRecord = await resolveSessionRecord(options.sessionId);
  if (bindRecordToDefaultAccount(sessionRecord)) {
    await writeSessionRecordAtBoundary(sessionRecord);
  }

  // #2 Fail-loud identity assertion: the record we're about to serve MUST be the
  // one whose id matches what the queue-owner was asked for. A mismatch means the
  // spawned adapter would get the wrong ACPX_SESSION_URL and serve turns under a
  // stale/parent identity — refuse the turn rather than silently misroute.
  // This is a no-op on the healthy path (every current code path) since
  // resolveSessionRecord(id) returns the record with that id.
  if (sessionRecord.acpxRecordId !== options.sessionId) {
    process.stderr.write(
      `[acpx] IDENTITY MISMATCH — queue owner for session ${options.sessionId} resolved a record ` +
        `with acpxRecordId=${sessionRecord.acpxRecordId}; refusing to serve (would misattribute turns). ` +
        `This indicates a corrupted or misnamed session record file.\n`,
    );
    heartbeat.stop();
    fatalShutdown.remove();
    return;
  }

  // Mid-turn prompt injection (concurrent client.prompt() into an in-flight
  // turn) relies on adapter-specific support for accepting a new prompt while
  // another turn is active. Claude ACP and Codex ACP support that contract;
  // adapters without known support keep the owner's mid-turn handler unset so
  // new prompts land in the normal pending queue.
  const midTurnInjectionSupported = supportsMidTurnPromptInjection(sessionRecord.agentCommand);
  let socketContinuityTimer: NodeJS.Timeout | undefined;
  let socketContinuityCheck: Promise<void> | undefined;
  let idleDrain: IdleStreamDrain | undefined;
  // Set when a turn auto-failed-over to a new subscription. The shared client is
  // pinned to the OLD CLAUDE_CONFIG_DIR for the owner's lifetime, so we recycle
  // the owner (exit the loop, release the lease) after the current turn; the
  // next prompt cold-spawns a fresh owner on the new dir.
  let recycleOwnerAfterTask = false;
  // brick 81433524 D2: how this owner's loop ended. Only an idle release reaps the
  // session's left-behind transcript copies at exit; a recycle the next prompt waits
  // on does not (CONCEPTION §2.4 table).
  let ownerExitKind: OwnerExitKind = "other";
  // Wall-clock of the most recent inter-turn idle-drain activity (background
  // session/update relay of teammate/sub-agent work). 0 = no activity since
  // spawn. Stamped in the idle-drain onAcpMessage handler; read by the idle
  // loop's quiescence gate so a continuously-relaying owner is NEVER recycled.
  let lastIdleDrainActivityAt = 0;
  // W13-24-14 Phase 2 — authoritative "owner went idle" stamp for the
  // accumulated-idle clock. Baselined at spawn (so a freshly-spawned owner that
  // never gets a task still has a well-defined clock), re-stamped at each turn
  // completion. Combined via Math.max with lastIdleDrainActivityAt so ANY activity
  // — a completed turn OR a relay message — resets the clock. This governs only
  // WHEN an already-idle owner is released; WHETHER an active owner is protected is
  // the hasActiveTurn()+quiescence gate (see decideIdleOwnerRelease).
  let lastTaskCompletedAt = Date.now();
  // brick://3356183e: `let`, because a switch decided before a turn replaces it
  // (replaceSharedClient below). Every closure here reads the binding, never a copy.
  // brick 6e27669f — the owner's CURRENT options and the settings its client is bound to, both
  // from the record that client is built from. A settings verb no longer stops this owner: the
  // pre-turn check compares the fresh record with `boundSettings` and rebinds in place.
  let ownerSessionOptions = options.sessionOptions;
  let sharedClient = await createQueueOwnerSharedClient(
    options,
    sessionRecord,
    ownerSessionOptions,
  );
  const backgroundTasks = createBackgroundTaskTracker();
  // brick 7312b7d5 K3 — the binding (6e27669f's `boundSettings`), the LIVE memo, and a person's
  // consent, all in this owner's memory. The pre-turn check and every consented bind ask it.
  const settingsBinder = createOwnerSettingsBinder({
    sessionId: options.sessionId,
    initialRecord: sessionRecord,
    liveTasks: () => backgroundTasks.list().tasks,
    isRouted: async (model) =>
      (await resolveOpenRouterRouteModel({ agentCommand: sessionRecord.agentCommand, model })) !==
      undefined,
    applyLive: async (setting) =>
      await applyLiveSettingOnOwner(options.sessionId, () => sharedClient, setting),
  });
  // brick ad6ba1c2 v3 — admission reads the LIVE set at reap time; no remembered state (§5.4).
  const ownerTaskReaper = createOwnerTaskReaper({
    getTaskSet: () => ({
      tasks: backgroundTasks.list().tasks,
      monitorCommands: backgroundTasks.monitorCommands(),
    }),
    getAcpSessionId: () => backgroundTasks.acpSessionId() ?? sessionRecord.acpSessionId,
  });
  taskReaper = ownerTaskReaper;
  // brick 43f79392 — a person's Stop, and what of this agent still runs. The lines go straight into the stream, like
  // the chip-clearing one of the reaper: no turn and no drain has to be open for them.
  const commandLabels = createCommandLabels();
  const streamLines = (messages: AcpJsonRpcMessage[]): string =>
    messages.map((message) => `${JSON.stringify(message)}\n`).join("");
  const writeStreamLines = async (messages: AcpJsonRpcMessage[]): Promise<void> => {
    if (messages.length > 0) {
      await appendStreamText(sessionRecord.acpxRecordId, streamLines(messages)).catch(() => {});
    }
  };
  const sessionJobs = createSessionJobs({
    recordId: sessionRecord.acpxRecordId,
    seatId: (sessionRecord.seatId ?? sessionRecord.acpxRecordId).toLowerCase(),
    shellSeen: harnessIdForAgentCommand(sessionRecord.agentCommand) === "claude",
    ownerPid: process.pid,
    tasks: () => backgroundTasks.list().tasks,
    snapshot: ownerTaskReaper.snapshotOfLive,
    labels: commandLabels,
  });
  const workbenchStop = createWorkbenchStop({
    recordId: sessionRecord.acpxRecordId,
    jobs: sessionJobs,
    backgroundPids: () => new Set(ownerTaskReaper.snapshot().members.map(({ pid }) => pid)),
    commandLabel: commandLabels.running,
    write: writeStreamLines,
  });
  stopLinesOnSignal = () => {
    try {
      const due = workbenchStop.abandon();
      if (due.length > 0) {
        appendStreamTextSync(sessionRecord.acpxRecordId, streamLines(due));
      }
    } catch {
      // never throw from a signal handler
    }
  };
  const ownTurns = createOwnTurnHold({
    cut: async (acpSessionId) => await sharedClient.cancelOwnTurn(acpSessionId),
  });
  const observeBackgroundTasks = (message: unknown) => {
    backgroundTasks.observe("inbound", message);
    commandLabels.observe(message);
    ownTurns.observe(message);
  };
  let stopObservingBackgroundTasks = sharedClient.observeInbound(observeBackgroundTasks);
  let recycleReason: string | undefined;
  // brick ad6ba1c2 — named in the owner.log reap line of the graceful exit.
  let ownerExitReason = "owner-exit";
  const ttlMs = normalizeQueueOwnerTtlMs(options.ttlMs);
  // W13-24-14 Phase 2 — memory-release idle timeout (ms), read from env at owner
  // start (reaches the owner via ...process.env, like ACPX_DEPLOY_VERSION_FILE).
  // 0 disables ONLY the memory-release path (deploy-staleness recycle survives);
  // invalid/negative/unset → the 5-min default.
  const idleReleaseMs = normalizeOwnerIdleReleaseMs(
    parseEnvMs(process.env.ACPX_OWNER_IDLE_RELEASE_MS),
  );
  const personKeepMs = resolveOwnerPersonKeepMs();
  // Order 1 — IN MEMORY, never on the record: `record.acpx` is rebuilt from an allowlist every turn
  // (`cloneSessionAcpxState`), and an owner that restarts starts without a keep by design (the keep
  // exists to spare the NEXT person message a cold start; a new owner is already warm).
  let lastPersonTurnEndedAt: number | undefined;
  // A person's message reached the running turn (or arrived while it ran): that turn counts as one a
  // person started when it ends. Reset at each turn's start.
  let personMessageInTurn = false;
  const maxQueueDepth = Math.max(1, Math.round(options.maxQueueDepth ?? 16));
  // These two remain the QUIESCENCE WINDOW — the span the shared gate requires to
  // have been free of idle-drain relay activity. TTL-derived, and UNCHANGED by the
  // idle-check cadence fix below.
  const defaultTaskPollTimeoutMs: number | undefined = ttlMs === 0 ? undefined : ttlMs;
  const initialTaskPollTimeoutMs =
    defaultTaskPollTimeoutMs == null ? undefined : Math.max(defaultTaskPollTimeoutMs, 1_000);
  // How often an idle owner ASKS its gate. Deliberately NOT the quiescence window:
  // before this, the two were one variable, so the only way to check more often was
  // to shorten the window — which relaxes the gate. See the call site.
  const turnController = createQueueOwnerTurnController(
    options,
    () => sharedClient,
    (slot, value) => settingsBinder.noteLiveApplied(slot, value),
  );

  // brick 7312b7d5 K3.2 — callers of `bind_settings` waiting for an idle bind's outcome.
  const bindReplies: Array<(reply: BindSettingsReply) => void> = [];
  const settleBindReplies = (reply: BindSettingsReply): void => {
    for (const resolve of bindReplies.splice(0)) {
      resolve(reply);
    }
  };

  /**
   * Rebuild the shared client in place — a settings rebind or an account switch decided before a
   * turn (brick 6e27669f / brick://3356183e) — and, when that ended live background tasks, say so
   * everywhere (K5): the reason, which tasks a person consented to, and the reap.
   */
  const rebuildSharedClient = async (
    reason: SharedClientRebindReason,
  ): Promise<{ client?: AcpClient; backgroundTasks?: Record<string, unknown> }> => {
    const record = await resolveSessionRecord(options.sessionId);
    const fingerprint = settingsBindingFingerprint(record);
    // Before ANY rebuild: a lock or selection switch that coincides with a
    // pending set must not let a spawn-time `--model` win again.
    if (fingerprint !== settingsBinder.bound()) {
      ownerSessionOptions = withoutSettingsFlags(ownerSessionOptions);
    }
    const boundBefore = settingsBinder.bound();
    const tasksBefore = backgroundTasks.list().tasks;
    const consent = settingsBinder.consent();
    let ended: { reap?: ReapReport; claudeGone: boolean } | undefined;
    const replaced = await replaceSharedClientInPlace({
      options,
      current: sharedClient,
      reason,
      record,
      sessionOptions: ownerSessionOptions,
      liveBackgroundTasks: tasksBefore.length,
      taskReaper: ownerTaskReaper,
      onEnded: async (reap, claudeGone) => {
        ended = { reap, claudeGone };
        await reportBackgroundTasksEnded({
          sessionId: options.sessionId,
          ...rebuildKillReason(reason, record, tasksBefore, consent),
          tasks: tasksBefore,
          consentedTaskIds: consent?.taskIds,
          reap,
          ...(reason.kind === "settings" ? { setting: forcingSetting(boundBefore, record) } : {}),
          ownerSurvives: true,
        });
      },
    });
    if (!replaced) {
      return {};
    }
    settingsBinder.rebuilt(record);
    stopObservingBackgroundTasks();
    sharedClient = replaced;
    backgroundTasks.reset();
    stopObservingBackgroundTasks = sharedClient.observeInbound(observeBackgroundTasks);
    return { client: replaced, ...consentedKillReply(consent, tasksBefore, ended) };
  };

  /** K3.2 — the bind a consent asked for, at idle or at a turn's end. The consent ends with it. */
  const performConsentedBind = async (): Promise<BindSettingsReply> => {
    const record = await resolveSessionRecord(options.sessionId);
    const check = await settingsBinder.check(record);
    if (check === "rebind") {
      const rebuilt = await rebuildSharedClient({ kind: "settings" });
      if (rebuilt.client) {
        return {
          bound: "now",
          backgroundTasks: rebuilt.backgroundTasks ?? { queried: true, killed: false, tasks: [] },
        };
      }
    }
    settingsBinder.clearConsent();
    return { bound: "now", backgroundTasks: unendedBindReply(record) };
  };

  /** K3.1 at the turn start. A consented idle bind a turn overtook is answered here. */
  const preTurnSettingsCheck = async (record: SessionRecord): Promise<boolean | "folded"> => {
    const check = await settingsBinder.check(record);
    if (check === "rebind") {
      return true;
    }
    if (bindReplies.length > 0) {
      settingsBinder.clearConsent();
      settleBindReplies({ bound: "now", backgroundTasks: unendedBindReply(record) });
    }
    return check === "folded" ? "folded" : false;
  };

  /** Nothing ended: already bound, bound without a rebuild, or deferred for a task outside the consent. */
  const unendedBindReply = (record: SessionRecord): Record<string, unknown> => {
    const deferred = settingsBindingFingerprint(record) !== settingsBinder.bound();
    return {
      queried: true,
      killed: false,
      tasks: backgroundTasks.list().tasks,
      ...(deferred ? { appliesAt: "when-tasks-end" } : {}),
    };
  };

  // Deploy-staleness signal (Path 1, W13-24-10). Capture the owner's build token
  // at spawn; re-read it at each idle check. A difference means a deploy happened
  // while this owner was alive (it is running OUTDATED code) — the ONLY condition
  // under which a quiet, current-code owner may be recycled. Never a liveness check.
  const deployedBuildDiffersFromOwner = createDeployStalenessProbe();

  const applyPendingCancel = async (): Promise<boolean> => {
    return await turnController.applyPendingCancel();
  };

  const scheduleApplyPendingCancel = (): void => {
    void applyPendingCancel().catch((error) => {
      logDeferredCancelFailure(error, options.verbose);
    });
  };

  const setActiveController = (controller: ActiveSessionController) => {
    turnController.setActiveController(controller);
    scheduleApplyPendingCancel();
  };

  const clearActiveController = () => {
    turnController.clearActiveController();
  };

  const closeActiveBackendSession = async (timeoutMs?: number): Promise<boolean> => {
    const latestRecord = await resolveSessionRecord(options.sessionId);
    if (!sharedClient.supportsCloseSession() || !namesAgentSession(latestRecord.acpSessionId)) {
      return false; // UMQ K7: a record that never ran has no backend session to close
    }
    await withTimeout(sharedClient.closeSession(latestRecord.acpSessionId), timeoutMs);
    return true;
  };

  const runPromptTurn = async <T>(run: () => Promise<T>): Promise<T> => {
    turnController.beginTurn();
    ownTurns.promptTaken();
    sessionJobs.forgetList();
    try {
      return await run();
    } finally {
      turnController.endTurn();
      workbenchStop.settleWithoutTurn(); // only for a Stop the turn itself never came to settle
    }
  };

  // brick 43f79392 — `acpx jobs list` (no ids) and `acpx jobs end`, one after the other. An End holds the agent
  // BEFORE it ends anything: Claude Code wakes the agent within 0.1 s of a killed background task.
  let jobsLane: Promise<unknown> = Promise.resolve();
  const runJobs = async (ids: string[] | undefined): Promise<EndJobsResult> => {
    const run = async (): Promise<EndJobsResult> => {
      if (ids === undefined) {
        return { results: [], jobs: await sessionJobs.list() };
      }
      if (!turnController.hasActiveTurn() && !ownTurns.running()) {
        ownTurns.hold();
      }
      const { endedLabels, ...result } = await sessionJobs.end(ids);
      if (endedLabels.length > 0) {
        armBackgroundTaskNotice(sessionRecord.acpxRecordId, endedByPersonNotice(endedLabels));
      }
      return result;
    };
    const mine = jobsLane.then(run);
    jobsLane = mine.catch(() => {});
    const result = await mine;
    await writeStreamLines([jobsMessage(sessionRecord.acpxRecordId, result.jobs)]);
    return result;
  };

  // brick://0c593c10 — the closed-record exception to the background-task hold.
  // An unreadable record reads as OPEN: on doubt the hold keeps the tasks alive.
  const sessionRecordIsClosed = async (): Promise<boolean> => {
    try {
      return (await resolveSessionRecord(options.sessionId)).closed === true;
    } catch {
      return false;
    }
  };

  const repairOwnerSocketIfQuiescent = async (): Promise<void> => {
    const currentOwner = owner;
    const canRepair = () => !turnController.hasActiveTurn() && currentOwner?.queueDepth() === 0;
    if (!currentOwner || !canRepair()) {
      return;
    }

    // brick ae547131 §7.3 — the repair closes its old listener (which UNLINKS THE PATH BY NAME) and
    // re-listens; both run only while the lease is still OUR generation, checked under the lease
    // guard before the close. A superseded owner never touches its successor's path.
    const repaired = await withQueueLeaseMutation(options.sessionId, async () => {
      const current = await readQueueOwnerRecord(options.sessionId);
      if (!current || !matchesQueueOwner(lease, current) || heartbeat.isSuperseded()) {
        return false;
      }
      return await currentOwner.repairSocketIfMissing(canRepair);
    }).catch(() => false);
    if (!repaired) {
      return;
    }

    await heartbeat.beat(currentOwner.queueDepth());
    incrementPerfCounter("queue.owner.socket_repaired");
    process.stderr.write(
      `[acpx] queue owner restored missing socket for session ${options.sessionId}\n`,
    );
  };

  const scheduleSocketContinuityCheck = (): void => {
    if (socketContinuityCheck) {
      return;
    }
    socketContinuityCheck = repairOwnerSocketIfQuiescent()
      .catch((error) => {
        if (options.verbose) {
          process.stderr.write(
            `[acpx] queue owner socket continuity check failed: ${formatErrorMessage(error)}\n`,
          );
        }
      })
      .finally(() => {
        socketContinuityCheck = undefined;
      });
  };

  try {
    owner = await SessionQueueOwner.start(
      lease,
      {
        cancelPrompt: async () => {
          // brick be6af6a4 — a person's Stop, and nothing else, also ends the command the agent waits for in
          // its workbench. Noted before the cancel goes out: after it the clients are gone.
          const turnRuns = turnController.hasActiveTurn();
          if (!turnRuns && !ownTurns.running()) {
            return false;
          }
          workbenchStop.press();
          const held = ownTurns.hold(); // before the cancel: what it ends can wake the agent at once
          const accepted = turnRuns
            ? await turnController.requestCancel()
            : await ownTurns.cutNow().then(
                () => true,
                () => false,
              );
          if (!accepted) {
            workbenchStop.drop();
            held.undo();
            return false;
          }
          if (turnRuns) {
            await applyPendingCancel();
          } else {
            workbenchStop.settleWithoutTurn();
          }
          return true;
        },
        sessionJobs: async (ids) => await runJobs(ids),
        closeSession: async (timeoutMs?: number) => {
          // brick be6af6a4 — the closer's SIGTERM follows, and nothing asynchronous runs after that.
          await writeStreamLines(workbenchStop.abandon());
          return await closeActiveBackendSession(timeoutMs);
        },
        setSessionMode: async (modeId: string, timeoutMs?: number) => {
          await turnController.setSessionMode(modeId, timeoutMs);
        },
        setSessionModel: async (modelId: string, timeoutMs?: number) => {
          await turnController.setSessionModel(modelId, timeoutMs);
        },
        setSessionConfigOption: async (configId: string, value: string, timeoutMs?: number) => {
          return await turnController.setSessionConfigOption(configId, value, timeoutMs);
        },
        setDepth: async (requested: string, timeoutMs?: number) => {
          const record = await resolveSessionRecord(options.sessionId);
          // The LIVE advertisement is the only current source for the depth ladder:
          // `latestConfigOptions` is folded forward on every pushed
          // `config_option_update` (model changes included), so a session re-pinned
          // to another model projects onto THAT model's ladder — the record's
          // creation snapshot would project onto a stale one (brick a3c65f0f).
          const modes = advertisedDepthLadderFromConfigOptions(
            sharedClient.getAdvertisedConfigOptions(),
          );
          return await applyDepthAsMode({
            client: sharedClient,
            sessionId: record.acpSessionId,
            requested,
            modes,
            harness: harnessIdForAgentCommand(record.agentCommand),
            timeoutMs,
            verbose: options.verbose,
          });
        },
        queryActiveTurn: () => turnController.hasActiveTurn(),
        queryBackgroundTasks: () => ({
          ...backgroundTasks.list(),
          monitorCommands: backgroundTasks.monitorCommands(),
        }),
        // brick 7312b7d5 K3.2 — busy: at that turn's end; idle: now (the idle wait is woken).
        bindSettings: async (consent: BindSettingsConsent) => {
          settingsBinder.setConsent(consent);
          if (turnController.hasActiveTurn()) {
            const ids = new Set(consent.taskIds);
            return {
              bound: "turn-end" as const,
              backgroundTasks: {
                queried: true,
                killed: false,
                appliesAt: "turn-end",
                tasks: backgroundTasks.list().tasks.filter((task) => ids.has(task.taskId)),
              },
            };
          }
          return await new Promise<BindSettingsReply>((resolve) => {
            bindReplies.push(resolve);
            owner?.wakeIdleWait();
          });
        },
      },
      {
        maxQueueDepth,
        onQueueDepthChanged: (queueDepth) => {
          setPerfGauge("queue.owner.depth", queueDepth);
          void heartbeat.beat(queueDepth);
        },
      },
    );

    logQueueOwnerReady({
      sessionId: options.sessionId,
      ttlMs,
      maxQueueDepth,
      verbose: options.verbose,
    });
    await heartbeat.beat(owner.queueDepth());
    socketContinuityTimer = setInterval(
      scheduleSocketContinuityCheck,
      QUEUE_OWNER_SOCKET_CONTINUITY_INTERVAL_MS,
    );
    socketContinuityTimer.unref();

    // Idle stream drain: captures inter-turn teammate activity (session/update
    // notifications sent by the adapter background reader between prompts).
    const startIdleStreamDrain = async (): Promise<IdleStreamDrain> => {
      let active = true;
      const pendingIdle: AcpJsonRpcMessage[] = [];
      const pendingSubagent = new Map<string, AcpJsonRpcMessage[]>();
      const subagentWriters = new Map<string, SessionEventWriter>();

      const idleRecord = await resolveSessionRecord(options.sessionId);
      const idleWriter = await SessionEventWriter.open(idleRecord);

      const subagentNameToRecordId = new Map<string, string>();
      for (const ref of idleRecord.subagents ?? []) {
        subagentNameToRecordId.set(ref.name, ref.acpxRecordId);
      }

      const getOrOpenChildWriter = async (
        childAcpxRecordId: string,
      ): Promise<SessionEventWriter | undefined> => {
        if (subagentWriters.has(childAcpxRecordId)) {
          return subagentWriters.get(childAcpxRecordId);
        }
        try {
          const childRecord = await resolveSessionRecord(childAcpxRecordId);
          const writer = await SessionEventWriter.open(childRecord);
          subagentWriters.set(childAcpxRecordId, writer);
          return writer;
        } catch {
          return undefined;
        }
      };

      const flushIdlePending = async () => {
        if (pendingIdle.length > 0) {
          const batch = pendingIdle.splice(0);
          await idleWriter.appendMessages(batch, { checkpoint: false }).catch(() => {});
        }
        for (const [childId, pending] of pendingSubagent) {
          if (pending.length === 0) {
            continue;
          }
          const batch = pending.splice(0);
          const writer = subagentWriters.get(childId);
          if (writer) {
            await writer.appendMessages(batch, { checkpoint: false }).catch(() => {});
          }
        }
      };

      const flushTimer = setInterval(() => {
        if (active) {
          void flushIdlePending().catch(() => {});
        }
      }, 500);

      const resolveChildRecordId = async (agentName: string): Promise<string | undefined> => {
        const cached = subagentNameToRecordId.get(agentName);
        if (cached) {
          return cached;
        }
        try {
          const refreshed = await resolveSessionRecord(options.sessionId);
          for (const ref of refreshed.subagents ?? []) {
            subagentNameToRecordId.set(ref.name, ref.acpxRecordId);
          }
        } catch {
          // best effort
        }
        return subagentNameToRecordId.get(agentName);
      };

      sharedClient.setEventHandlers({
        // eslint-disable-next-line complexity -- fork integration handler; intentionally over budget, refactor would risk verified merge semantics
        onAcpMessage: (direction, message) => {
          if (!active) {
            return;
          }
          // Stamp inter-turn activity so the idle loop's quiescence gate keeps a
          // quietly-relaying owner warm (never recycles it mid background work) —
          // background work only: see isIdleDrainActivity.
          if (isIdleDrainActivity(direction, message)) {
            lastIdleDrainActivityAt = Date.now();
          }
          pendingIdle.push(message);

          const msg = message as Record<string, unknown>;
          if (msg.method === "session/update") {
            const params = msg.params as Record<string, unknown> | undefined;
            const notifMeta = params?._meta as Record<string, unknown> | undefined;
            const notifClaudeCode = notifMeta?.claudeCode as Record<string, unknown> | undefined;
            const update = params?.update as Record<string, unknown> | undefined;
            const updateMeta = update?._meta as Record<string, unknown> | undefined;
            const updateClaudeCode = updateMeta?.claudeCode as Record<string, unknown> | undefined;

            const subagentId = notifClaudeCode?.subagentId ?? updateClaudeCode?.subagentId;
            const subagentName = notifClaudeCode?.subagentName ?? updateClaudeCode?.subagentName;
            if (typeof subagentId === "string" || typeof subagentName === "string") {
              const agentName =
                typeof subagentName === "string"
                  ? subagentName.split("@")[0]
                  : (subagentId as string).split("@")[0];
              void (async () => {
                const childAcpxRecordId = await resolveChildRecordId(agentName);
                if (!childAcpxRecordId || !active) {
                  return;
                }
                if (!pendingSubagent.has(childAcpxRecordId)) {
                  pendingSubagent.set(childAcpxRecordId, []);
                  void getOrOpenChildWriter(childAcpxRecordId).catch(() => {});
                }
                pendingSubagent.get(childAcpxRecordId)!.push(message);
              })();
            }
          }
        },
      });

      // ⚠️ `idleRecord` WAS READ WHEN THE OWNER WENT IDLE, and a checkpoint writes it back.
      // Everything an `acpx set-mode` / `set <config option>` stored on disk in between
      // (`desired_mode_id`, `desired_config_options`, …) is newer than it, so writing it as-is
      // erased the very fields a respawned owner replays — a read-only session silently became
      // writable at the next owner restart (brick 54643cac). Overlay the disk's durable
      // preferences first, as the turn's live checkpoint does.
      const overlayDurablePreferences = async () => {
        const persisted = await readPersistedLifecycle(options.sessionId).catch(() => undefined);
        idleRecord.acpx = withPersistedSessionOptions(
          mergeLatestDurableAcpxPreferences(idleRecord.acpx, persisted?.acpx),
          persisted?.acpx,
        );
      };

      // brick 43f79392 — between a turn's end and here nobody writes what the agent sends. A task of the last list
      // that ended in that moment would stay on the page for ever: say anew what runs.
      if (sessionJobs.listedTaskIsOver()) {
        void runJobs(undefined).catch(() => {});
      }

      return {
        stop: async () => {
          if (!active) {
            return;
          }
          active = false;
          clearInterval(flushTimer);
          sharedClient.clearEventHandlers();
          await flushIdlePending();
          await overlayDurablePreferences();
          await idleWriter.close({ checkpoint: true }).catch(() => {});
          for (const writer of subagentWriters.values()) {
            await writer.close({ checkpoint: true }).catch(() => {});
          }
        },
      };
    };
    idleDrain = await startIdleStreamDrain();

    // Mid-turn injection: tasks that arrive while a prompt turn is active
    // bypass the normal pending queue and are injected concurrently via
    // client.prompt() so the agent sees the new message through its
    // Pushable input mid-turn.
    //
    // Two-phase design:
    //   1. "Capture" — from when the queue-owner pulls a task until the
    //      runtime's mid-turn handler is registered (client.prompt() is
    //      in-flight), incoming tasks land in midTurnBuffer.
    //   2. "Active" — once activeMidTurnHandler is set, the buffer is
    //      drained into it immediately and subsequent tasks are routed
    //      straight in.
    // UMQ §5.1 — each entry is ONE submission (a single prompt or a whole batch): a batch that
    // arrives mid-turn is one injected prompt, so it is buffered and handed over whole.
    let activeMidTurnHandler: ((injected: QueueTask[]) => void) | undefined;
    const midTurnBuffer: QueueTask[][] = [];
    let midTurnCaptureActive = false;

    // D1 (brick://53437107) — custody lives in TWO places, so the drain and the
    // signal handler must walk both (corollary C-1). The owner holds `pending`;
    // the capture buffer lives here, so hand the owner an accessor that takes it.
    // UMQ §22.1 — and a context split's held-back half (`holdSplitCustody`).
    const splitHeld = new Set<QueueTask>();
    // brick a0182aed — copies of a message id already in flight in the running turn: never sent in it, held
    // here (custody, so a close drain or signal sweep terminalizes them) and requeued when the turn ends.
    const deferredCopies: QueueTask[] = [];
    owner.setMidTurnCustodySource(() => {
      const held = [...splitHeld];
      splitHeld.clear();
      return [...midTurnBuffer.splice(0).flat(), ...held, ...deferredCopies.splice(0)];
    });

    // UMQ §5.2 — gather at prompt send: what arrived while the adapter connected joins the turn's
    // ONE prompt instead of being injected after it. Taken in arrival order up to the first task
    // that could not share the turn (which keeps its place and is injected as before).
    const takeGatheredTasks = (head: QueueTask): QueueTask[] => {
      const taken: QueueTask[] = [];
      while (midTurnBuffer.length > 0) {
        const group = midTurnBuffer[0];
        const joinable = group.findIndex((task) => !canJoinBatch(head, task));
        if (joinable === -1) {
          taken.push(...group);
          midTurnBuffer.shift();
          continue;
        }
        taken.push(...group.splice(0, joinable));
        break;
      }
      return taken;
    };

    if (midTurnInjectionSupported) {
      owner.setMidTurnHandler(
        (tasks: QueueTask[]): boolean => {
          if (activeMidTurnHandler) {
            personMessageInTurn ||= startedByPerson(tasks);
            activeMidTurnHandler(tasks);
            return true;
          }
          if (midTurnCaptureActive) {
            personMessageInTurn ||= startedByPerson(tasks);
            midTurnBuffer.push(tasks);
            // C4 (G3): make the capture-window wait visible. Without this the task
            // sat between `acpx/received` and acceptance with no delivery event for
            // up to a full drain cycle (RCA §3). Additive: deployed acpx-ui's
            // parseDeliveryEvent whitelists phases and ignores unknown ones.
            for (const task of tasks) {
              appendDeliveryStreamEvent(options.sessionId, task, "queued");
            }
            return true;
          }
          // Not in a turn — let the task land in the normal pending queue.
          return false;
        },
        () => activeMidTurnHandler !== undefined || midTurnCaptureActive,
      );
    }

    const deferredCloseParams = {
      sessionId: options.sessionId,
      owner,
      closeBackend: closeActiveBackendSession,
    };
    let isFirstTask = true;
    while (true) {
      // The QUIESCENCE WINDOW handed to the shared gate. TTL-derived, unchanged.
      const idleWindowMs = isFirstTask ? initialTaskPollTimeoutMs : defaultTaskPollTimeoutMs;
      // ⚠️ THE CADENCE AND THE WINDOW ARE NOT THE SAME THING, AND THEY USED TO BE.
      //
      // This line used to read `const pollTimeoutMs = isFirstTask ? … : …` and the
      // gate below was then given `quiescenceWindowMs = pollTimeoutMs`. That made
      // the check cadence and the quiescence window ONE value, so the owner could
      // only ask its gate as often as the TTL — which is how the suite accumulated
      // 43 live detached owners (~6.6-12.3 GB) in a single run and helped evict the
      // pod (2026-09-07).
      //
      // The tempting fix — "just poll more often" — SHRINKS `quiescenceWindowMs`,
      // and the gate reads `now - lastIdleDrainActivityAt >= quiescenceWindowMs`.
      // A smaller window is EASIER to satisfy, so polling faster would silently
      // RELAX the gate and could release an owner still relaying background work.
      // That is the one thing this gate exists to prevent, and the diff for it
      // looks like a performance tweak.
      //
      // So: poll on a short cadence, hand the gate the ORIGINAL window. Never
      // collapse these back into one variable.
      const { pollTimeoutMs, quiescenceWindowMs: gateWindowMs } = idleCheckTimings(idleWindowMs);
      let batch = await owner.nextBatch(pollTimeoutMs);
      // brick 9d34a178 — a deferred close requested while no turn ran (or that waited out a turn
      // the boundary check below never saw) is performed here, before any release decision.
      if (!batch && (await performDeferredClose(deferredCloseParams))) {
        ownerExitKind = "session-close";
        ownerExitReason = "session-close";
        break;
      }
      // brick 7312b7d5 K3.2 — a consent handed over while idle binds NOW (the wait was woken).
      if (!batch && bindReplies.length > 0) {
        await idleDrain.stop();
        settleBindReplies(await performConsentedBind());
        idleDrain = await startIdleStreamDrain();
        continue;
      }
      if (!batch) {
        // A full idle window elapsed; subsequent waits use the steady cadence.
        isFirstTask = false;
        // No new prompt arrived within the idle-check window. Per the North Star
        // we do NOT reap a live owner for being quiet. Two INDEPENDENT release
        // reasons share ONE safety gate (see decideIdleOwnerRelease):
        //   - deploy-staleness: running OUTDATED code (W13-24-10 Path 1).
        //   - idle-memory:      provably idle past the memory timeout (Phase 2),
        //                       released to free ~287 MB; the next prompt
        //                       cold-respawns WITH context (reliable post Phase 1).
        // The shared gate (ttl!==0 && !hasActiveTurn && quiescent) governs WHETHER
        // a maybe-active owner is protected; the accumulated-idle clock governs
        // only WHEN an already-idle owner is released — it can never release an
        // active owner. When ttl 0, `nextTask` never times out, so this branch is
        // structurally unreachable (the ttl!==0 term is belt-and-suspenders).
        // ORIGINAL TTL-derived window — NOT `pollTimeoutMs`. See the comment above
        // the poll: substituting the (shorter) cadence here relaxes the gate.
        const quiescenceWindowMs = gateWindowMs;
        const decision = await decideIdleOwnerRelease({
          ttlMs,
          // brick ad6ba1c2 v3.1 (§6.4): an owner in an unforced close's reversible check phase is
          // never released from under it — that close may be refused and the session resume.
          hasActiveTurn: turnController.hasActiveTurn() || owner.isClosePending(),
          now: Date.now(),
          lastIdleDrainActivityAt,
          lastTaskCompletedAt,
          quiescenceWindowMs,
          idleReleaseMs,
          personKeepMs,
          lastPersonTurnEndedAt,
          liveBackgroundTaskCount: backgroundTasks.liveCount(),
          // Lazy: the deploy-file read happens only after the gate already holds,
          // preserving the W13-24-10 short-circuit cost-ordering.
          deployDiffers: deployedBuildDiffersFromOwner,
          recordClosed: sessionRecordIsClosed,
        });
        if (!decision.release) {
          // Current code & within the idle window, OR busy / active / relaying
          // background work → re-arm, stay warm.
          continue;
        }
        // P2d (brick c85d7737 §6) — defense-in-depth final poll before releasing.
        // `decideIdleOwnerRelease` is async (it may read the deploy-diff file), so a
        // task can be submitted into this owner's IPC queue in the TOCTOU window
        // between the idle-check `nextTask` above and this release decision — and be
        // enqueued into a dying owner. One last NON-BLOCKING `nextTask(0)` closes that
        // window: if a task raced the decision, process it instead of releasing. This
        // is owner-internal and NOT lease-gated; the executor's P2b re-drive remains
        // the authoritative wake — this poll just spares the common case a cold
        // respawn (TOCTOU at the process boundary is not perfectly avoidable here).
        const lateBatch = await owner.nextBatch(0);
        if (!lateBatch) {
          // Diagnosable, NON-verbose-gated → owner.log (the RCA's "make the owner
          // lifecycle diagnosable" recommendation; the TE asserts this line + its
          // reason=). Safe to emit unconditionally: the owner's stderr is its own
          // owner.log fd, never a --json-strict client's JSON-RPC stream.
          const releasedAt = Date.now();
          process.stderr.write(
            formatOwnerReleaseLine({
              sessionId: options.sessionId,
              reason: decision.reason,
              at: releasedAt,
              idleMs: releasedAt - Math.max(lastTaskCompletedAt, lastIdleDrainActivityAt),
              liveBackgroundTasks: backgroundTasks.liveCount(),
              ...(decision.reason === "deploy-staleness" &&
              deployedBuildDiffersFromOwner.releaseDetail
                ? { releases: deployedBuildDiffersFromOwner.releaseDetail() }
                : {}),
            }),
          );
          incrementPerfCounter(
            decision.reason === "deploy-staleness"
              ? "queue.owner.deploy_recycled"
              : "queue.owner.idle_released",
          );
          // Flush the counter to ACPX_PERF_METRICS_FILE NOW (the secondary signal):
          // the graceful close self-SIGKILLs the owner's process group (the
          // W13-24-10 orphan backstop in closeQueueOwnerRuntime), which preempts
          // the process 'exit' perf flush — so a checkpoint here is what makes the
          // counter observable, the same call the turn-completion path uses.
          checkpointPerfMetricsCapture();
          ownerExitReason = decision.reason;
          // Graceful close via the existing clean path (finally →
          // closeQueueOwnerRuntime). The next prompt cold-respawns, resuming WITH
          // context. No new kill primitive.
          ownerExitKind = "idle-release";
          break;
        }
        // A task raced the release decision — process it instead of releasing.
        process.stderr.write(
          `[acpx] queue owner deferring idle release for session ${options.sessionId}; a task arrived in the release window (P2d final-poll)\n`,
        );
        batch = lateBatch;
        // fall through to the task-processing path below (do NOT release/continue).
      }
      isFirstTask = false;

      // Stop idle drain before the prompt registers its own handlers
      await idleDrain.stop();

      const turnBatch = batch;
      const head = turnBatch[0];
      const turnStartedAt = new Date().toISOString();
      midTurnCaptureActive = midTurnInjectionSupported;
      personMessageInTurn = false;
      try {
        await runPromptTurn(async () => {
          try {
            await runQueuedTask(options.sessionId, turnBatch, {
              sharedClient,
              verbose: options.verbose,
              mcpServers: options.mcpServers,
              nonInteractivePermissions: options.nonInteractivePermissions,
              authCredentials: options.authCredentials,
              authPolicy: options.authPolicy,
              suppressSdkConsoleErrors: options.suppressSdkConsoleErrors,
              promptRetries: head.promptRetries ?? 0,
              sessionOptions: ownerSessionOptions,
              // brick 7312b7d5 K3.1 — the kill-point check: fold, rebind, or defer.
              settingsBindingDiffers: async (record) => await preTurnSettingsCheck(record),
              onClientAvailable: setActiveController,
              onClientClosed: clearActiveController,
              settleStoppedCommands: workbenchStop.settle,
              onPromptActive: async () => {
                turnController.markPromptActive();
                await applyPendingCancel();
              },
              liveBackgroundTaskCount: backgroundTasks.liveCount,
              replaceSharedClient: async (reason) => {
                const rebuilt = await rebuildSharedClient(reason);
                if (rebuilt.client && bindReplies.length > 0) {
                  settleBindReplies({
                    bound: "now",
                    backgroundTasks: rebuilt.backgroundTasks ?? {
                      queried: true,
                      killed: false,
                      tasks: [],
                    },
                  });
                }
                return rebuilt.client;
              },
              onFailoverSwitched: (newProfileId, trigger) => {
                recycleOwnerAfterTask = true;
                recycleReason = `account-switch; switched to ${newProfileId} by ${trigger}`;
                if (options.verbose) {
                  process.stderr.write(
                    `[acpx] account switch applied (→ ${newProfileId}); recycling queue owner for session ${options.sessionId} after this turn\n`,
                  );
                }
              },
              onSessionCwdMissing: () => {
                // brick 7312b7d5 K4 — DEFERS while background tasks live: every turn start refuses
                // anyway, and the 0c593c10 release gate frees this owner once they have ended.
                const live = backgroundTasks.liveCount();
                if (live > 0) {
                  process.stderr.write(
                    `[acpx] queue owner keeps session ${options.sessionId} (reason=session-cwd-missing): ` +
                      `${live} live background task(s); turns stay refused, and the owner is released ` +
                      "once they have ended\n",
                  );
                  return;
                }
                // brick 45917618 §5.6: the folder is gone — let the warm adapter go, so the
                // session is cold and any later spawn meets the spawn-site check too.
                recycleOwnerAfterTask = true;
                recycleReason = "session-cwd-missing";
              },
              onAgentCommandRefused: () => {
                // brick d1d9710c (C6): EXIT after the refused turn. A warm owner kept its stale record
                // and wrote the refused `agent_command` back over a repaired one on the next prompt.
                recycleOwnerAfterTask = true;
                recycleReason = "agent-command-refused";
              },
              onLockBlocked: () => {
                recycleOwnerAfterTask = true;
                recycleReason = "lock-blocked";
                if (options.verbose) {
                  process.stderr.write(
                    `[acpx] subscription lock blocked session ${options.sessionId}; recycling queue owner after this task\n`,
                  );
                }
              },
              takeGatheredTasks: midTurnInjectionSupported
                ? () => takeGatheredTasks(head)
                : undefined,
              deferUntilTurnEnds: (tasks) => {
                deferredCopies.push(...tasks);
                for (const task of tasks) {
                  appendDeliveryStreamEvent(options.sessionId, task, "queued");
                }
              },
              holdSplitCustody: (tasks) => {
                for (const task of tasks) {
                  splitHeld.add(task);
                }
                return () => {
                  for (const task of tasks) {
                    splitHeld.delete(task);
                  }
                };
              },
              setMidTurnHandler: midTurnInjectionSupported
                ? (handler) => {
                    activeMidTurnHandler = handler;
                    if (handler) {
                      // Drain anything that arrived during the capture phase.
                      for (const buffered of midTurnBuffer.splice(0)) {
                        handler(buffered);
                      }
                    }
                  }
                : undefined,
            });
          } finally {
            checkpointPerfMetricsCapture();
          }
        });
      } finally {
        midTurnCaptureActive = false;
        activeMidTurnHandler = undefined;
        // Any buffered tasks that were never injected (e.g. the handler was
        // never registered because the turn failed before client.prompt())
        // go back to the normal pending queue — C4 (G3): order-preserving so the
        // oldest is not starved (the old per-item requeue reversed the batch),
        // and each stays visible as `queued` until it is accepted.
        // brick a0182aed — and the copies of an in-flight id the turn deferred, after them: the requeue
        // meets the message-id dedup with the first copy's terminal already written.
        // F3 (TE case C6): EXCEPT a copy whose sibling copy ended `cancelled` — the user stopped that message, and
        // nothing may run after a cancel (production has both copies in the one cancelled turn). It settles
        // `cancelled` here and never starts a turn. A sibling that ended `failed` leaves it a re-drive.
        // ⚠️ DO NOT REQUEUE IT FOR THE DEDUP TO SETTLE: `hasCompletedDeliveryFor` does not count a cancel as
        // completed, so the requeue re-runs the work as a new turn 0.6 s after the user's cancel.
        const leftovers: QueueTask[] = midTurnBuffer.splice(0).flat();
        for (const copy of deferredCopies.splice(0)) {
          if (
            copy.messageId !== undefined &&
            wasAnotherCopyCancelled(options.sessionId, copy.messageId, copy.requestId)
          ) {
            await settleDeferredCopyCancelled(options.sessionId, copy);
            continue;
          }
          leftovers.push(copy);
        }
        if (leftovers.length > 0) {
          owner.requeueAll(leftovers);
          for (const leftover of leftovers) {
            appendDeliveryStreamEvent(options.sessionId, leftover, "queued");
          }
        }
      }
      // brick 9d34a178 — THE TURN BOUNDARY of a deferred close. Directly after the turn, before
      // the loop's next `nextTask`: no queued prompt can start between this turn's end and the
      // close. ⚠️ Do not move this below an `await owner.nextTask(...)`.
      if (await performDeferredClose(deferredCloseParams)) {
        ownerExitKind = "session-close";
        ownerExitReason = "session-close";
        break;
      }
      // brick 7312b7d5 K3.2 — a consent that arrived during this turn binds at its end.
      if (bindReplies.length > 0 || settingsBinder.hasConsent()) {
        settleBindReplies(await performConsentedBind());
      }
      // If the advertised pathname disappeared during a turn, restore it only
      // after the authoritative local turn state is idle and no queued work
      // remains. This never cancels, kills, or replays active work.
      await repairOwnerSocketIfQuiescent().catch((error) => {
        if (options.verbose) {
          process.stderr.write(
            `[acpx] queue owner socket continuity check failed: ${formatErrorMessage(error)}\n`,
          );
        }
      });
      // brick 6e27669f F1 — what this turn wrote from its own options (a per-task `--model`, the
      // spawn-time flags) is already served by the client: bind it, so the next turn does not
      // rebind for it. An outside change stays pending (bindTurnOwnWrites).
      const afterTurn = await resolveSessionRecord(options.sessionId).catch(() => undefined);
      if (afterTurn) {
        settingsBinder.setBound(
          bindTurnOwnWrites(
            settingsBinder.bound(),
            afterTurn,
            mergeSessionOptions(head.sessionOptions, ownerSessionOptions),
          ),
        );
      }
      // Restart idle drain to capture teammate activity until next prompt
      idleDrain = await startIdleStreamDrain();
      // W13-24-14 Phase 2 — the owner just became idle: (re)start the
      // accumulated-idle clock. Stamped at turn END (never turn start) so the
      // clock measures idle duration — a 25-min turn leaves it at ~0 when it ends.
      lastTaskCompletedAt = Date.now();
      if (personKeepMs > 0 && (startedByPerson(turnBatch) || personMessageInTurn)) {
        lastPersonTurnEndedAt = lastTaskCompletedAt;
        // Diagnosable like the release line (owner.log): the tester reads when the keep runs out.
        process.stderr.write(
          `[acpx] person keep armed for session ${options.sessionId}: ${personKeepMs} ms until ${new Date(
            lastPersonTurnEndedAt + personKeepMs,
          ).toISOString()}\n`,
        );
      }

      // A failover this turn pinned the shared client to a now-stale transcript
      // anchor. Exit so the next prompt cold-spawns a fresh owner on the new
      // profile/account.
      //
      // ⚠️ DO NOT ADD A SETTINGS CONDITION HERE (brick 6e27669f, GA1). This exit used to
      // fire for a pending output style too, and it dropped every prompt queued behind
      // the turn. A settings change made from outside — style included — is caught by
      // the next turn's pre-turn rebind, which re-reads the record (nothing to lose in
      // transit) and keeps `pending`. Row NA2/NA5 in test/settings-rebind.test.ts.
      if (recycleOwnerAfterTask) {
        // brick://3356183e: this exit used to be silent unless --verbose, so an owner
        // that took the session's background tasks with it left two adapter lines and
        // no reason. Non-verbose, like the idle-release line.
        ownerExitReason = recycleReason ?? "account-switch";
        logTurnBoundaryRecycle(options.sessionId, ownerExitReason, backgroundTasks.liveCount());
        // brick 7312b7d5 K4/K5 — never silent: the reason reaches the UI and the spawner.
        await reportBackgroundTasksEnded({
          sessionId: options.sessionId,
          ...(await recycleKillReason(options.sessionId, ownerExitReason, turnStartedAt)),
          tasks: backgroundTasks.list().tasks,
          ownerSurvives: false,
        });
        ownerExitKind = "turn-boundary-recycle";
        break;
      }
    }

    await idleDrain.stop();
    if (midTurnInjectionSupported) {
      owner.clearMidTurnHandler();
    }
  } finally {
    // The handlers stay live until the release settles (bad3e934): closeQueueOwnerRuntime releases
    // the lease, and only then are they removed.
    await idleDrain?.stop().catch(() => {});
    // brick be6af6a4 — a Stop's check that is still open ends here: the person gets its outcome line.
    await writeStreamLines(workbenchStop.abandon());
    await closeQueueOwnerRuntime({
      lease,
      owner,
      heartbeat,
      socketContinuityTimer,
      turnController,
      sharedClient,
      sessionId: options.sessionId,
      exitKind: ownerExitKind,
      verbose: options.verbose,
      taskReaper,
      exitReason: ownerExitReason,
      liveBackgroundTasks: backgroundTasks.liveCount,
    });
    fatalShutdown.remove();
  }
}

/**
 * The lease names ANOTHER owner generation (CONCEPT §7.4, Q2): two owners would mean two adapters
 * on one harness transcript and two writers on one stream and record, and the successor already
 * exists. So this owner stops touching the lease and socket path, refuses new requests, and exits
 * through its existing SIGTERM custody path (in-flight deliveries terminalized as on a SIGTERM; its
 * own process group, adapter included, swept). A live 0a owner is never judged dead, so this
 * happens only via a pre-0a reaper in a rollback window, or a human deleting the lease file.
 */
function exitSupersededOwner(
  sessionId: string,
  owner: SessionQueueOwner | undefined,
  fatalShutdown: QueueOwnerFatalShutdown,
): void {
  owner?.markSuperseded();
  incrementPerfCounter("queue.owner.superseded");
  void readQueueOwnerRecord(sessionId)
    .catch(() => undefined)
    .then((successor) => {
      process.stderr.write(
        `[acpx] queue owner for session ${sessionId} superseded by generation ` +
          `${successor?.ownerGeneration ?? "?"} (pid ${successor?.pid ?? "?"}, host ${successor?.host ?? "?"}); exiting\n`,
      );
      fatalShutdown.shutdown("SIGTERM");
    });
}

// Injection seam for the cold-respawn startup loop. Production binds the real
// primitives (the defaults below); the queue-owner tests substitute deterministic
// fakes so the bounded re-spawn / fail-fast / exit-reason behaviour is exercised
// without real owner processes. The real spawn + exit-detection primitive is
// proven separately (queue-owner-process tests) and end-to-end by the
// reproduce-first selftest, so faking it here is not "mocking the spawn path"
// for the proof — it isolates the orchestration. (W13-24-14.)
export type SendSessionRuntimeDeps = {
  submitToRunningOwner: (
    options: SessionSendOptions,
    waitForCompletion: boolean,
  ) => Promise<SessionSendOutcome | undefined>;
  spawnQueueOwnerProcess: (options: QueueOwnerRuntimeOptions) => SpawnedQueueOwner;
  /** A-16: refuses a LOCAL wake while the session's lease names a pod not proven gone. Injectable for tests. */
  refuseWakeWhilePodNotGone?: (sessionId: string) => Promise<void>;
  waitMs: (ms: number) => Promise<void>;
  readStartupFailureDetail: (sessionId: string) => string | undefined;
  startupBudgetMs: number;
  nowMs: () => number;
  maxSpawnAttempts: number;
  /** The wake gate (brick 2b3b259f) — injectable for tests; default `createSendWakeGate`. */
  wakeGate?: (record: SessionRecord, options: SessionSendOptions) => SendWakeGate;
};

export const defaultSendSessionRuntimeDeps: SendSessionRuntimeDeps = {
  submitToRunningOwner,
  spawnQueueOwnerProcess,
  waitMs,
  readStartupFailureDetail: readQueueOwnerStartupFailureDetail,
  startupBudgetMs: QUEUE_OWNER_STARTUP_BUDGET_MS,
  nowMs: Date.now,
  maxSpawnAttempts: QUEUE_OWNER_MAX_SPAWN_ATTEMPTS,
};

// ⚠️ DO NOT "FIX" THIS BY LETTING THE THROW THROUGH, and do not narrow it to
// `retryable`. Every cold start passes through "lease written, socket not yet
// listening" (lease-acquire → SessionQueueOwner.start, a window that stretches under
// load). In that state `trySubmitToRunningOwner` does not return `undefined` ("not
// yet"): it spends ~2 s of connect retries and THROWS this error. A caller waiting
// for a freshly spawned owner must read it as "not yet", exactly like `undefined`
// (brick://addea939 RCA §Q1; the throw used to strand the first prompt of a new
// session). Held by test/queue-cold-respawn.test.ts T-A1*/T-A2.
function isQueueNotAcceptingRequests(error: unknown): error is QueueConnectionError {
  // `QUEUE_OWNER_RELEASING` (brick 1fc4cd36): the previous owner is still releasing — "not yet" for a caller that
  // waits for a fresh spawn, exactly like "not accepting".
  return (
    error instanceof QueueConnectionError &&
    (error.detailCode === "QUEUE_NOT_ACCEPTING_REQUESTS" ||
      error.detailCode === "QUEUE_OWNER_RELEASING")
  );
}

// `starting` is set when the lease exists but nothing listens yet; `outcome` is the
// submit result otherwise (`undefined` = no usable owner).
type StartupSubmit = {
  outcome: SessionSendOutcome | undefined;
  starting: QueueConnectionError | undefined;
};

// One submit attempt, with "lease written, listener not yet bound" reported as a
// state (`starting`) instead of a throw. Every other error still propagates.
async function submitOrNoteStarting(
  deps: SendSessionRuntimeDeps,
  options: SessionSendOptions,
  waitForCompletion: boolean,
): Promise<StartupSubmit> {
  try {
    return {
      starting: undefined,
      outcome: await deps.submitToRunningOwner(options, waitForCompletion),
    };
  } catch (error) {
    if (isQueueNotAcceptingRequests(error)) {
      return { starting: error, outcome: undefined };
    }
    throw error;
  }
}

function describeOwnerExit(exit: OwnerExitInfo): string {
  if (exit.signal !== null) {
    return `killed by signal ${exit.signal}`;
  }
  if (exit.code !== null) {
    return `exit code ${exit.code}`;
  }
  return "exit reason unavailable";
}

function logQueueOwnerStartupRespawn(params: {
  sessionId: string;
  exit: OwnerExitInfo;
  nextAttempt: number;
  maxSpawnAttempts: number;
  verbose?: boolean;
}): void {
  if (!params.verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] queue owner for session ${params.sessionId} died on startup ` +
      `(${describeOwnerExit(params.exit)}); re-spawning ` +
      `(attempt ${params.nextAttempt}/${params.maxSpawnAttempts})\n`,
  );
}

function formatOwnerStartFailure(
  sessionId: string,
  exit: OwnerExitInfo | undefined,
  spawnsUsed: number,
  detail: string | undefined,
): string {
  const base = `Session queue owner failed to start for session ${sessionId}`;
  if (!exit) {
    // No owner exit was observed within the budget — the owner is alive but never
    // became submittable (hung start). A re-spawn would only defer on its lease,
    // so there is nothing diagnostic to add beyond the spawn count.
    return `${base} after ${spawnsUsed} spawn attempt(s)`;
  }
  const reasonSuffix = detail ? `: ${detail}` : "";
  return (
    `${base} after ${spawnsUsed} spawn attempt(s) ` +
    `(owner process died on startup: ${describeOwnerExit(exit)}${reasonSuffix})`
  );
}

// Budget spent with a live lease that never listened and an owner that has not
// exited: nothing was submitted, so hand back the retryable not-accepting error
// UNCHANGED (message, detailCode, retryable). Callers classify the enqueue failure
// by that text/code (acpx-ui classifyEnqueueFailure); a plain "failed to start"
// would read as ack-ambiguous and be converted to hold-until-idle, re-stranding a
// session that never idles. "failed to start" stays for never-saw-a-lease and for
// dead owners. Held by T-A1b and its two controls.
function throwIfStillStarting(
  lastStarting: QueueConnectionError | undefined,
  spawned: SpawnedQueueOwner,
): void {
  if (lastStarting && !spawned.exit) {
    throw lastStarting;
  }
}

// Cold-respawn startup: spawn a queue owner and wait for it to become
// submittable, re-spawning a fresh owner (bounded) whenever the spawned one dies
// before it can create its lock + listen. This is the W13-24-14 fix: a transient
// single-owner startup hiccup self-heals within ONE message instead of surfacing
// "failed to start", while a persistent failure still fails fast and now carries
// the owner's exit code/reason. Extracted from `sendSession` so the orchestration
// is unit-testable via `deps` without real owner processes.
export async function spawnAndAwaitQueueOwner(
  effectiveOptions: SessionSendOptions,
  deps: SendSessionRuntimeDeps = defaultSendSessionRuntimeDeps,
): Promise<SessionSendOutcome> {
  const waitForCompletion = effectiveOptions.waitForCompletion !== false;
  const sessionId = effectiveOptions.sessionId;
  const runtimeOptions = queueOwnerRuntimeOptionsFromSend(effectiveOptions);

  await (deps.refuseWakeWhilePodNotGone ?? refuseWakeWhilePodNotGone)(sessionId);
  let spawned = deps.spawnQueueOwnerProcess(runtimeOptions);
  let spawnsUsed = 1;
  let lastExit: OwnerExitInfo | undefined;
  let lastStarting: QueueConnectionError | undefined;
  const startedAtMs = deps.nowMs();
  try {
    while (deps.nowMs() - startedAtMs < deps.startupBudgetMs) {
      // `starting` falls through like `undefined`: a dead owner is still caught by
      // the `spawned.exit` check below.
      const attempt = await submitOrNoteStarting(deps, effectiveOptions, waitForCompletion);
      lastStarting = attempt.starting;
      if (attempt.outcome) {
        return attempt.outcome;
      }

      const exit = spawned.exit;
      if (exit) {
        // The spawned owner died before becoming submittable. Re-spawn a fresh
        // one (within the shared startup budget) so a transient hiccup self-heals;
        // once the bounded attempts are spent, fail fast rather than polling a
        // corpse for the remaining budget.
        lastExit = exit;
        if (spawnsUsed >= deps.maxSpawnAttempts) {
          break;
        }
        spawned.dispose();
        logQueueOwnerStartupRespawn({
          sessionId,
          exit,
          nextAttempt: spawnsUsed + 1,
          maxSpawnAttempts: deps.maxSpawnAttempts,
          verbose: effectiveOptions.verbose,
        });
        spawned = deps.spawnQueueOwnerProcess(runtimeOptions);
        spawnsUsed += 1;
        continue;
      }

      await deps.waitMs(QUEUE_CONNECT_RETRY_MS);
    }
    throwIfStillStarting(lastStarting, spawned);
  } finally {
    spawned.dispose();
  }

  // Surface the owner's death reason (RCA §3.5 observability gap): the exit
  // code/signal is the reliable signal, enriched best-effort with the failure
  // line the dead owner left in its owner.log.
  const detail = lastExit ? deps.readStartupFailureDetail(sessionId) : undefined;
  throw new Error(formatOwnerStartFailure(sessionId, lastExit, spawnsUsed, detail));
}

// B3 (RCA b2ca4bd0 §B.6) — the true silent drop, refused at the enqueue boundary.
//
// `--no-wait` resolves the instant the owner ACKs, so NO asynchronous terminal
// can ever reach this caller: by the time `runSessionPrompt` refuses a closed
// record, the CLI process has already printed `[queued]` and exited 0. The
// honest failure therefore has to happen HERE, before the ack — a synchronous
// refusal, identical in both wait modes. (Measured before the fix: rc=0 and
// `[queued] <id>` for a closed target, with no message, no delivery record, no
// `last_error`, nothing in `.messages.ndjson`, and no replay after reopen.)
//
// It also stops a pointless cold spawn. A closed session has no live owner — the
// close killed it — so `submitToRunningOwner` misses and `spawnAndAwaitQueueOwner`
// used to start a whole owner process purely to have it refuse the task.
//
// SCOPED TO PROMPTS WITH NO messageId, and that scope is a cross-repo contract,
// not a shortcut. acpx-ui always spawns `prompt --no-wait --message-id <id>`,
// and such a task already gets an honest owner-side terminal
// (SESSION_CLOSED_UNDELIVERED, which acpx-ui's `senderNotify` classifies as a
// definitive give-up and reports to the sender). Refusing those here would swap
// a terminal acpx-ui understands for a non-zero exit it does not — a change that
// belongs in acpx-ui, not in a unilateral acpx commit. A bare CLI prompt has no
// delivery lifecycle at all, which is exactly why it vanished without trace.
//
// ADDITIVE, NEVER A REPLACEMENT. `runSessionPrompt`'s refusal stays, so this
// check being wrong cannot open a new silent-drop path — only fail to close one.
// The window between this read and the owner's pull is real and is not claimed
// to be closed; it is the residual race, and
// `terminalizeDeliveryRefusedByClosedRecord` is what makes it leave a trace. The
// two directions are asymmetric and this fails in the cheap one: refusing a
// session reopened since the read costs one loud, retryable error, while
// accepting one closed since the read falls through to the owner refusal.
function assertRecordOpenForCliPrompt(record: SessionRecord, options: SessionSendOptions): void {
  // A batch's members all carry message ids (atrium's): the owner-side terminal covers them.
  if (options.messageId !== undefined || options.batch !== undefined || !record.closed) {
    return;
  }
  throw new SessionClosedError(record.acpxRecordId);
}

// How much of the startup budget a lease that is not yet accepting still has: the
// lease must belong to a live pid and be younger than the budget. Anything else is
// a wedged or dead owner and gets no grace (0).
async function startupBudgetLeftForLease(
  sessionId: string,
  deps: SendSessionRuntimeDeps,
): Promise<number> {
  const lease = await readQueueOwnerRecord(sessionId);
  // brick ae547131 S-33: a LOCAL lease must be the recorded live process; a FOREIGN one is alive
  // while its heartbeat is fresh. A bare `isProcessAlive(lease.pid)` read every foreign owner as dead.
  if (!lease || !(await leaseIsAliveForStartup(lease))) {
    return 0;
  }
  const leaseAgeMs = deps.nowMs() - Date.parse(lease.createdAt);
  return Number.isFinite(leaseAgeMs) ? Math.max(0, deps.startupBudgetMs - leaseAgeMs) : 0;
}

// The first submit of `sendSession` reaches an owner another client spawned a moment
// earlier (second send into a cold start): lease written, listener not yet bound, so
// it throws QUEUE_NOT_ACCEPTING_REQUESTS (A2, brick://addea939). If the lease is
// young and its pid alive, wait for the listener on the startup budget rather than
// failing — and never spawn a second owner, which would only defer on the `wx` lease.
// An OLD lease that is not accepting is a wedged owner and keeps today's error. An
// `undefined` result (lease cleared, owner gone) falls through to the cold spawn.
async function submitToRunningOrStartingOwner(
  options: SessionSendOptions,
  waitForCompletion: boolean,
  deps: SendSessionRuntimeDeps,
): Promise<SessionSendOutcome | undefined> {
  let attempt = await submitOrNoteStarting(deps, options, waitForCompletion);
  const firstError = attempt.starting;
  if (!firstError) {
    return attempt.outcome;
  }
  const deadlineMs = deps.nowMs() + (await startupBudgetLeftForLease(options.sessionId, deps));
  while (attempt.starting && deps.nowMs() < deadlineMs) {
    await deps.waitMs(QUEUE_CONNECT_RETRY_MS);
    attempt = await submitOrNoteStarting(deps, options, waitForCompletion);
  }
  if (attempt.starting) {
    // Budget spent: the ORIGINAL error, so the caller's classification is unchanged.
    throw firstError;
  }
  return attempt.outcome;
}

export async function sendSession(
  options: SessionSendOptions,
  deps: SendSessionRuntimeDeps = defaultSendSessionRuntimeDeps,
): Promise<SessionSendOutcome> {
  const waitForCompletion = options.waitForCompletion !== false;
  // Resolved once, and checked BEFORE the owner-option persist below writes the
  // record twice — a refused prompt must not mutate the session it was refused by.
  const record = await resolveSessionRecord(options.sessionId);
  assertRecordOpenForCliPrompt(record, options);
  // A-16 (F4): in local mode a session whose lease names a pod not proven gone is refused HERE — before
  // the record is written and before any socket attempt (`trySubmitToRunningOwner` would try the pod's
  // pod-local socket and fail as "another pid namespace", exit 1).
  await (deps.refuseWakeWhilePodNotGone ?? refuseWakeWhilePodNotGone)(options.sessionId);
  // The wake gate (brick 2b3b259f, CONCEPTION §3.1): a send that would cold-start a released owner
  // on a full box is refused HERE, exit 75, before the record is written — and again right before
  // the spawn, for an owner that vanished in between (`wake-gate.ts`).
  const wakeGate = (deps.wakeGate ?? createSendWakeGate)(record, options);
  await wakeGate.beforePersist();
  const effectiveOptions = await persistSendOwnerOptions(record, options);

  const queuedToOwner = await submitToRunningOrStartingOwner(
    effectiveOptions,
    waitForCompletion,
    deps,
  );
  if (queuedToOwner) {
    return queuedToOwner;
  }

  await wakeGate.beforeSpawn();
  return await spawnAndAwaitQueueOwner(effectiveOptions, deps);
}

/** The owner-option inputs of a send — all `persistSendOwnerOptions` reads. */
export type SendOwnerOptionInputs = Pick<
  SessionSendOptions,
  | "sessionId"
  | "permissionMode"
  | "permissionModeExplicit"
  | "nonInteractivePermissions"
  | "authPolicy"
  | "terminal"
>;

/**
 * UMQ D1 (CONCEPTION §7.2) — a ROUTED agent prompt (atrium's queue, not this process, hands it to
 * the owner) keeps `sendSession`'s two owner-option steps, split around the POST: the resolution —
 * which can REFUSE (a mode that cannot be restored) — runs before it, and the write runs only after
 * a 2xx, so a refused send (closed, archived, template) changes nothing, as `sendSession` gates
 * first today.
 */
export function validateRoutedSendOwnerOptions(
  record: SessionRecord,
  options: SendOwnerOptionInputs,
): void {
  resolveSessionOwnerOptions(record, options, {
    permissionModeExplicit: options.permissionModeExplicit,
  });
}

export async function persistRoutedSendOwnerOptions(options: SendOwnerOptionInputs): Promise<void> {
  const record = await resolveSessionRecord(options.sessionId);
  await persistSendOwnerOptions(record, options);
}

// Split from its former `resolveAndPersistSendOwnerOptions` shape so `sendSession`
// can hold the resolved record and run the closed-record refusal above BEFORE any
// of these writes happen. One read, not two.
async function persistSendOwnerOptions<T extends SendOwnerOptionInputs>(
  record: SessionRecord,
  options: T,
): Promise<T> {
  if (bindRecordToDefaultAccount(record)) {
    await writeSessionRecordAtBoundary(record);
  }
  const ownerOptions = resolveSessionOwnerOptions(record, options, {
    permissionModeExplicit: options.permissionModeExplicit,
  });
  persistSessionOwnerOptions(record, ownerOptionsToInput(ownerOptions));
  await writeSessionRecordAtBoundary(record);
  return {
    ...options,
    permissionMode: ownerOptions.permission_mode,
    nonInteractivePermissions: ownerOptions.non_interactive_permissions,
    authPolicy: ownerOptions.auth_policy,
    terminal: ownerOptions.terminal,
  };
}

export type { QueueOwnerRuntimeOptions };
export { DEFAULT_QUEUE_OWNER_TTL_MS };
