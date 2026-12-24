import fs from "node:fs/promises";
import { mapWithConcurrency } from "../../async-control.js";
import {
  ConfigOptionTurnInFlightError,
  ModelTurnInFlightError,
  ProfileTurnInFlightError,
  SubscriptionTurnInFlightError,
} from "../../errors.js";
import { isRecordOnlyCreate } from "../../pod/create-plan.js";
import {
  classifyRecordedIdentity,
  getOwnProcessScope,
  identityScope,
  observeProcessIncarnation,
  validRecordPidIdentity,
  type ProcessBirthIdentity,
} from "../../process-identity.js";
import { terminateVerifiedProcess, type VerifiedTerminateOutcome } from "../../process-signal.js";
import { unmeasuredReap, type ReapReport } from "../../process-tree-reap.js";
import { switchSessionAccount } from "../../runtime/engine/account-seam.js";
import { switchSessionSubscription } from "../../runtime/engine/subscription-switch.js";
import { applyDepthOutcomeToRecord } from "../../session/depth-application.js";
import {
  setCurrentModelId,
  setDesiredConfigOption,
  setDesiredModeId,
  setDesiredModelId,
  setDesiredModelSource,
} from "../../session/mode-preference.js";
import {
  assertLiveModelChangeRoutable,
  assertRecordModelSupported,
} from "../../session/model-application.js";
import { OUTPUT_STYLE_CONFIG_ID, outputStyleChangePending } from "../../session/output-style.js";
import {
  abandonPendingSessionIndexUpdates,
  flushPendingSessionIndexUpdates,
  resolveSessionRecord,
  listSessionIndexEntries,
  loadSessionRecordBodyFromIndexEntry,
  sessionBaseDir,
  writeSessionRecord,
  writeSessionRecordWithLifecycle,
  isoNow,
} from "../../session/persistence.js";
import type { SessionIndexEntry } from "../../session/persistence/index.js";
import {
  nextTurnConfigOptionVerdict,
  recordOnlyConfigOptionVerdict,
  recordOnlyModelVerdict,
  writeModelPin,
} from "../../session/record-only-set.js";
import type {
  SessionRecord,
  SessionSetConfigOptionResult,
  SessionSetDepthResult,
  SessionSetModelResult,
  SessionSetModeResult,
} from "../../types.js";
import {
  drainQueueOwnerForSession,
  type QueueDrainedDelivery,
  type QueueOwnerLiveness,
  type QueueOwnerRecoveryResult,
  readQueueOwnerLiveness,
  readQueueOwnerState,
  queryCloserTaskContext,
  recoverQueueOwnerForSession,
  terminateQueueOwnerForSession,
  tryCancelOnRunningOwner,
  tryCloseSessionOnRunningOwner,
  tryQueryActiveTurnOnRunningOwner,
  tryScheduleCloseOnRunningOwner,
  tryBindSettingsOnRunningOwner,
  type ScheduleCloseOutcome,
  trySetConfigOptionOnRunningOwner,
  trySetDepthOnRunningOwner,
  trySetModelOnRunningOwner,
  trySetModeOnRunningOwner,
} from "../queue/ipc.js";
import {
  lookAtOwnerTasks,
  readQueueOwnerRecord,
  type CloserTaskContext,
} from "../queue/lease-store.js";
import type { LiveBackgroundTask } from "./background-task-tracker.js";
import { DEFAULT_CLOSE_DRAIN_TIMEOUT_MS, type SetterBackgroundTaskConsent } from "./contracts.js";
import type {
  SessionCancelOptions,
  SessionCancelResult,
  SessionSetAutoFailoverOptions,
  SessionSetAutoFailoverResult,
  SessionSetAutoSubscriptionOptions,
  SessionSetAutoSubscriptionResult,
  SessionSetConfigOptionOptions,
  SessionSetDepthOptions,
  SessionSetFableDegradeOptions,
  SessionSetFableDegradeResult,
  SessionSetModelOptions,
  SessionSetOutputStyleOptions,
  SessionSetOutputStyleResult,
  SessionSetModeOptions,
  SessionSetProfileOptions,
  SessionSetProfileResult,
  SessionSetSubscriptionOptions,
  SessionSetSubscriptionResult,
} from "./contracts.js";
import { observeOwnerBeforeStop, reapTranscriptsAfterClose } from "./owner-exit-transcript-reap.js";
import { clearBackgroundTaskChipAfterReap } from "./owner-task-reap.js";
import { refuseWakeWhilePodNotGone } from "./pod-wake-guard.js";
import {
  runSessionSetConfigOptionDirect,
  runSessionSetDepthDirect,
  runSessionSetModelDirect,
  runSessionSetModeDirect,
} from "./prompt-runner.js";
import {
  releaseConfigDirOnTerminalClose,
  removeScratchOnTerminalClose,
  type SessionCloseRecordState,
  writeTerminalCloseAfterOwnerStop,
  writeTerminalCloseRecord,
} from "./terminal-close.js";
import { gateSetConnect } from "./wake-gate.js";

/**
 * A-79 / C1.2 (a setting on a session without a pod): on a pod-mode control pod, a `set` that reaches its no-owner
 * fallback has no pod to apply to (routed-if-pod answered "no pod"), and a direct connect would start the harness
 * ON THE CONTROL POD — which nothing may do in pod mode. So every key's fallback answers from the record, as for a
 * sleeping record: the request is written, nothing connects, and the next wake's pod applies it. It never reaches
 * `gateSetConnect`, so no wake-gate decision and no "queued" sentence either. With the switch off, nothing changes.
 */
function answersFromRecordInPodMode(): boolean {
  return isRecordOnlyCreate();
}

export async function cancelSessionPrompt(
  options: SessionCancelOptions,
): Promise<SessionCancelResult> {
  // A-69 (3) / A-16: the wake guard also judges a lease acpx cannot parse; the no-owner fallbacks below never see it.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const cancelled = await tryCancelOnRunningOwner(options);
  return {
    sessionId: options.sessionId,
    cancelled: cancelled === true,
  };
}

export async function setSessionMode(
  options: SessionSetModeOptions,
): Promise<SessionSetModeResult> {
  // A-69 (3) / A-16: the wake guard also judges a lease acpx cannot parse; the no-owner fallbacks below never see it.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const submittedToOwner = await trySetModeOnRunningOwner(
    options.sessionId,
    options.modeId,
    options.timeoutMs,
    options.verbose,
  );
  if (submittedToOwner) {
    const record = await resolveSessionRecord(options.sessionId);
    setDesiredModeId(record, options.modeId);
    await writeSessionRecord(record);
    return {
      record,
      resumed: false,
      validatedAgainst: "adapter",
    };
  }

  const modeRecord = await resolveSessionRecord(options.sessionId);
  if (modeRecord.acpx?.sleeping || answersFromRecordInPodMode()) {
    // UMQ K7: a sleeping record has no adapter — write the pin, connect nothing; the first wake replays it.
    // A-79 / C1.2: the same for a session whose pod is gone, on a pod-mode control pod (see `answersFromRecordInPodMode`).
    setDesiredModeId(modeRecord, options.modeId);
    await writeSessionRecord(modeRecord);
    return { record: modeRecord, resumed: false, validatedAgainst: "record" };
  }
  // G4: a mode is never record-only — its replay is the one that kills a turn.
  const direct = await gateSetConnect(
    modeRecord,
    "mode",
    async () =>
      await runSessionSetModeDirect({
        sessionRecordId: options.sessionId,
        modeId: options.modeId,
        mcpServers: options.mcpServers,
        nonInteractivePermissions: options.nonInteractivePermissions,
        authCredentials: options.authCredentials,
        authPolicy: options.authPolicy,
        terminal: options.terminal,
        timeoutMs: options.timeoutMs,
        verbose: options.verbose,
      }),
  );
  return { ...direct, validatedAgainst: "adapter" };
}

/**
 * brick ae547131 §8.4 — "alive" covers a local live owner AND a foreign one (rows L1, F1, F2), and an
 * UNKNOWN liveness counts as alive: such an owner is asked over its socket whether a turn is active
 * (the shared-volume socket works across pods), and refused only if it says so. The old rule read a
 * foreign owner as dead, skipped both the refusal and the recycle, and left it serving the old value.
 */
export function isOwnerPossiblyAlive(liveness: QueueOwnerLiveness): boolean {
  return liveness.ownerFound && liveness.alive !== false;
}

async function refuseTurnInFlightForLiveOwner(
  sessionId: string,
  makeTurnInFlightError: () => Error,
): Promise<boolean> {
  const liveness = await readQueueOwnerLiveness(sessionId);
  const alive = isOwnerPossiblyAlive(liveness);
  if (alive) {
    const active = await tryQueryActiveTurnOnRunningOwner(sessionId);
    if (active === true) {
      throw makeTurnInFlightError();
    }
  }
  return alive;
}

type OwnerRecycle = {
  ownerRestarted: boolean;
  ownerRestartSkipped?: string;
  reap?: ReapReport;
  ownerRebind?: "next-turn";
  /** brick 7312b7d5 K2 — C2's object, when a consent was handed to the live owner. */
  backgroundTasks?: Record<string, unknown>;
};

const OWNER_REBINDS_NEXT_TURN: OwnerRecycle = { ownerRestarted: false, ownerRebind: "next-turn" };

/**
 * Binds a settings change that a verb has already written to the record.
 *
 * ⚠️ A SETTINGS CHANGE NEVER STOPS A LIVE OWNER — the owner rebinds itself at the next turn start
 * (6e27669f). A stop here kills a dequeued or starting prompt that no guard can see: the owner holds
 * it in a local variable, `queryActiveTurn` says false and the queue depth says 0.
 * Only the NO-LEASE case (the owner has already gone) goes through `recycleLiveOwner`, so that
 * result keeps its JSON (`no-owner` → `ownerRestarted:true`). Any lease means a live owner of this
 * build or later: the pre-fix owners that did not rebind are gone from the fleet (brick 1281e50e
 * removed the branch that told them apart; the lease marker is still written, never read).
 * Rows NA1/NA2 in test/settings-rebind.test.ts.
 */
export async function bindSettingsChange(
  sessionId: string,
  consent?: SetterBackgroundTaskConsent,
): Promise<OwnerRecycle> {
  if (await readQueueOwnerRecord(sessionId)) {
    return consent && consent.tasks.length > 0
      ? await bindWithConsent(sessionId, consent)
      : { ...OWNER_REBINDS_NEXT_TURN };
  }
  return await recycleLiveOwner(sessionId);
}

/**
 * brick 7312b7d5 K2/K3.2 — `--kill-background-tasks`: the change is written; the owner now binds it
 * with the person's consent over exactly the tasks the gate read. Idle → it rebinds at once and the
 * answer carries the reap; in a turn → at that turn's end (K5 reports it). An owner that cannot take
 * the consent (an older acpx) ends the tasks at its next turn start, unreported, as before: the
 * caller is told `consentDelivered:false` and WARNED.
 */
async function bindWithConsent(
  sessionId: string,
  consent: SetterBackgroundTaskConsent,
): Promise<OwnerRecycle> {
  const outcome = await tryBindSettingsOnRunningOwner(sessionId, {
    taskIds: consent.tasks.map((task) => task.taskId),
    slots: consent.slots,
  });
  if (outcome.kind === "bound") {
    return {
      ownerRestarted: false,
      ...(outcome.bound === "turn-end" ? { ownerRebind: "next-turn" as const } : {}),
      ...(outcome.backgroundTasks ? { backgroundTasks: outcome.backgroundTasks } : {}),
    };
  }
  if (outcome.kind === "unsupported") {
    process.stderr.write(
      `[acpx] WARNING: the owner of ${sessionId} could not take the consent to end its background ` +
        `tasks (${outcome.detail}); it runs an older acpx and ends them at its next turn start, ` +
        `unreported (brick 7312b7d5)\n`,
    );
  }
  return {
    ...OWNER_REBINDS_NEXT_TURN,
    backgroundTasks: {
      queried: true,
      killed: false,
      tasks: consent.tasks,
      ...(outcome.kind === "unsupported" ? { consentDelivered: false } : {}),
    },
  };
}

/**
 * Recycles a live owner after a setting changed — and reports what happened. `ownerRestarted:true`
 * ONLY when the owner was actually stopped; a foreign or unverifiable owner is not signalled
 * (`ownerRestartSkipped`), and the setting takes effect at that owner's next start.
 */
async function recycleLiveOwner(sessionId: string): Promise<OwnerRecycle> {
  // v3: the closer proves task processes against the owner's live set, asked right before the stop.
  const outcome = await terminateQueueOwnerForSession(
    sessionId,
    undefined,
    await queryCloserTaskContext(sessionId),
  );
  await clearBackgroundTaskChipAfterReap(sessionId, outcome.reap);
  return outcome.stopped
    ? { ownerRestarted: true, reap: outcome.reap }
    : { ownerRestarted: false, ownerRestartSkipped: outcome.reason, reap: outcome.reap };
}

/**
 * Is a live owner there, and is a turn running on it? The same probe the refusals use. Only the
 * CLI-verb path (`recycleOwner`) probes; internal/replay callers get "no owner".
 */
async function readOwnerTurnState(
  sessionId: string,
  probe: boolean | undefined,
): Promise<{ alive: boolean; turnActive: boolean }> {
  if (!probe) {
    return { alive: false, turnActive: false };
  }
  const alive = isOwnerPossiblyAlive(await readQueueOwnerLiveness(sessionId));
  const turnActive = alive && (await tryQueryActiveTurnOnRunningOwner(sessionId)) === true;
  return { alive, turnActive };
}

/**
 * brick e18c10a3 — the model and thinking depth are accepted WHILE the session's turn runs, so an
 * agent can set its own (it acts only inside its own turn). The pattern is `setSessionOutputStyle`'s:
 * the record is written exactly as the idle path writes it, the owner is sent NOTHING, and its
 * pre-turn rebind (`settingsBindingFingerprint`, brick 6e27669f) serves the value from the next
 * turn on.
 *
 * ⚠️ DO NOT "APPLY IT LIVE TOO" (`trySetModelOnRunningOwner` / `trySetConfigOptionOnRunningOwner`
 * here). That changes the model or depth INSIDE the running turn — the one thing the request rules
 * out ("never inside the turn") — and the owner would then also re-bind the turn-own value
 * (`bindTurnOwnWrites`), so the next turn would not rebind. Rows SS1/SS2 in
 * test/self-set-next-turn.test.ts assert no set reaches the owner.
 *
 * The value is still checked: the pre-checks above ran (`assertLiveModelChangeRoutable`,
 * `assertRecordModelSupported`), and the record must vouch for it — with no adapter to ask, a value
 * it cannot vouch for keeps the old turn-in-flight refusal (rows SS3/SS4).
 */
async function acceptModelForNextTurn(
  options: SessionSetModelOptions,
  record: SessionRecord,
): Promise<SessionSetModelResult> {
  const verdict = recordOnlyModelVerdict(record);
  if (verdict.kind !== "record") {
    throw new ModelTurnInFlightError(verdict.reason);
  }
  writeModelPin(record, options.modelId);
  await writeSessionRecord(record);
  return { record, resumed: false, validatedAgainst: "record", ...PENDING_NEXT_TURN };
}

/**
 * {@link acceptModelForNextTurn} for `effort` / `reasoning_effort`. Another option can reach this only
 * from a non-CLI caller that set `recycleOwner` itself; it keeps the old refusal.
 */
async function acceptConfigOptionForNextTurn(
  options: SessionSetConfigOptionOptions,
): Promise<SessionSetConfigOptionResult> {
  if (options.configId !== "effort" && options.configId !== "reasoning_effort") {
    throw new ConfigOptionTurnInFlightError(options.configId);
  }
  const record = await resolveSessionRecord(options.sessionId);
  const verdict = await nextTurnConfigOptionVerdict(record, options.configId, options.value);
  if (verdict.kind !== "record") {
    throw new ConfigOptionTurnInFlightError(options.configId, verdict.reason);
  }
  setDesiredConfigOption(record, options.configId, options.value);
  await writeSessionRecord(record);
  return {
    record,
    response: { configOptions: record.acpx?.config_options ?? [] },
    resumed: false,
    validatedAgainst: "record",
    ...PENDING_NEXT_TURN,
  };
}

/**
 * brick 7312b7d5 K2 / Amendment A-4 — a change taken mid-turn whose caller consented to end the live
 * tasks (output style, or a model on another provider route): the owner keeps the consent in memory
 * and binds when that turn ends (`appliesAt:"turn-end"`). Not a set sent to the owner: nothing is
 * applied inside the turn.
 */
async function consentAtTurnEnd(
  result: { pending?: boolean; ownerRebind?: string; backgroundTasks?: Record<string, unknown> },
  options: { sessionId: string; backgroundTaskConsent?: SetterBackgroundTaskConsent },
): Promise<void> {
  if (options.backgroundTaskConsent) {
    Object.assign(
      result,
      await bindSettingsChange(options.sessionId, options.backgroundTaskConsent),
    );
    if (result.backgroundTasks?.killed === true) {
      // The turn ended before the consent arrived: the owner was idle and has bound already.
      delete result.pending;
      delete result.ownerRebind;
    }
  }
}

const PENDING_NEXT_TURN = {
  ownerRestarted: false,
  ownerRebind: "next-turn",
  pending: true,
} as const;

export async function setSessionModel(
  options: SessionSetModelOptions,
): Promise<SessionSetModelResult> {
  // A-69 (3) / A-16: the wake guard also judges a lease acpx cannot parse; the no-owner fallbacks below never see it.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const record = await resolveSessionRecord(options.sessionId);
  // ⚠️ ORDER IS THE FIX. This refusal runs
  // BEFORE `trySetModelOnRunningOwner` / `runSessionSetModelDirect`, so a harness
  // whose model mechanism acpx cannot route never gets a value persisted it can
  // never apply — which is what made such a session unrecoverable, including
  // by setting the model back. Do not move it below the apply.
  assertLiveModelChangeRoutable(record);
  assertRecordModelSupported({
    record,
    requestedModel: options.modelId,
    context: "apply",
  });

  // CLI-verb path: a turn in flight takes the value for the NEXT turn (brick e18c10a3); an idle
  // owner rebinds after the apply below. Internal/replay callers leave recycleOwner off
  // (multi-caller guard) — they already cold-reconnect and must not recycle.
  const owner = await readOwnerTurnState(options.sessionId, options.recycleOwner);
  if (owner.turnActive) {
    const accepted = await acceptModelForNextTurn(options, record);
    await consentAtTurnEnd(accepted, options);
    return accepted;
  }
  const ownerToRecycle = owner.alive;

  let result: SessionSetModelResult;
  const submittedToOwner = await trySetModelOnRunningOwner(
    options.sessionId,
    options.modelId,
    options.timeoutMs,
    options.verbose,
  );
  if (submittedToOwner) {
    setDesiredModelId(record, options.modelId);
    setCurrentModelId(record, options.modelId);
    // brick://5bac5564 R5: a `set model` is an explicit acpx-level request →
    // provenance "explicit" (so a deliberate `set model fable` is never guarded,
    // and a later flagless re-ensure won't clobber this pin).
    setDesiredModelSource(record, "explicit");
    await writeSessionRecord(record);
    result = { record, resumed: false, validatedAgainst: "adapter" };
  } else if (answersFromRecordInPodMode() || recordOnlyModelVerdict(record).kind === "record") {
    result = await setSessionModelOnRecord(options);
  } else {
    const direct = await gateSetConnect(
      record,
      "model",
      async () =>
        await runSessionSetModelDirect({
          sessionRecordId: options.sessionId,
          modelId: options.modelId,
          mcpServers: options.mcpServers,
          nonInteractivePermissions: options.nonInteractivePermissions,
          authCredentials: options.authCredentials,
          authPolicy: options.authPolicy,
          terminal: options.terminal,
          timeoutMs: options.timeoutMs,
          verbose: options.verbose,
        }),
    );
    result = { ...direct, validatedAgainst: "adapter" };
  }

  if (ownerToRecycle) {
    Object.assign(
      result,
      await bindSettingsChange(options.sessionId, options.backgroundTaskConsent),
    );
    if (options.verbose && result.ownerRestarted) {
      process.stderr.write(
        `[acpx] restarted queue owner for session ${options.sessionId} to bind model "${options.modelId}"\n`,
      );
    }
  }

  return result;
}

/**
 * G1: an ownerless `set model` the record vouches for — the pre-checks above already ran
 * (`assertLiveModelChangeRoutable`, `assertRecordModelSupported`). Writes the owner arm's triple and
 * starts nothing; the next connect's replay applies it, loudly if the adapter refuses.
 */
async function setSessionModelOnRecord(
  options: SessionSetModelOptions,
): Promise<SessionSetModelResult> {
  const record = await resolveSessionRecord(options.sessionId);
  writeModelPin(record, options.modelId);
  await writeSessionRecord(record);
  return { record, resumed: false, validatedAgainst: "record" };
}

/** G1 for a config option the record's own advertisement lists — see {@link setSessionModelOnRecord}. */
async function setSessionConfigOptionOnRecord(
  options: SessionSetConfigOptionOptions,
  record: SessionRecord,
): Promise<SessionSetConfigOptionResult> {
  setDesiredConfigOption(record, options.configId, options.value);
  await writeSessionRecord(record);
  return {
    record,
    response: { configOptions: record.acpx?.config_options ?? [] },
    resumed: false,
    validatedAgainst: "record",
  };
}

export async function setSessionConfigOption(
  options: SessionSetConfigOptionOptions,
): Promise<SessionSetConfigOptionResult> {
  // A-69 (3) / A-16: the wake guard also judges a lease acpx cannot parse; the no-owner fallbacks below never see it.
  await refuseWakeWhilePodNotGone(options.sessionId);
  // CLI-verb path: a depth change with a turn in flight is taken for the NEXT turn (brick
  // e18c10a3). The CLI sets recycleOwner for depth ids only, so `set mode` and other options never
  // probe and keep their live apply (row SS5); an idle owner rebinds after the apply below
  // (setDesiredConfigOption also syncs session_options.effort, which the owner reads into its
  // context). Internal/replay callers leave recycleOwner off (multi-caller guard).
  const owner = await readOwnerTurnState(options.sessionId, options.recycleOwner);
  if (owner.turnActive) {
    return await acceptConfigOptionForNextTurn(options);
  }
  const ownerToRecycle = owner.alive;

  let result: SessionSetConfigOptionResult;
  const ownerResponse = await trySetConfigOptionOnRunningOwner(
    options.sessionId,
    options.configId,
    options.value,
    options.timeoutMs,
    options.verbose,
  );
  if (ownerResponse) {
    const record = await resolveSessionRecord(options.sessionId);
    if (options.configId === "mode") {
      setDesiredModeId(record, options.value);
    } else {
      setDesiredConfigOption(record, options.configId, options.value);
    }
    await writeSessionRecord(record);
    result = { record, response: ownerResponse, resumed: false, validatedAgainst: "adapter" };
  } else {
    result = await setSessionConfigOptionWithoutOwner(options);
  }

  if (ownerToRecycle) {
    Object.assign(result, await bindSettingsChange(options.sessionId));
    if (options.verbose && result.ownerRestarted) {
      process.stderr.write(
        `[acpx] restarted queue owner for session ${options.sessionId} to bind config option "${options.configId}"\n`,
      );
    }
  }

  return result;
}

/** No owner answered: record-only where the record can say YES (DESIGN §2), else the gated connect. */
async function setSessionConfigOptionWithoutOwner(
  options: SessionSetConfigOptionOptions,
): Promise<SessionSetConfigOptionResult> {
  const record = await resolveSessionRecord(options.sessionId);
  if (
    answersFromRecordInPodMode() ||
    recordOnlyConfigOptionVerdict(record, options.configId, options.value).kind === "record"
  ) {
    return await setSessionConfigOptionOnRecord(options, record);
  }
  const direct = await gateSetConnect(
    record,
    options.configId,
    async () =>
      await runSessionSetConfigOptionDirect({
        sessionRecordId: options.sessionId,
        configId: options.configId,
        value: options.value,
        mcpServers: options.mcpServers,
        nonInteractivePermissions: options.nonInteractivePermissions,
        authCredentials: options.authCredentials,
        authPolicy: options.authPolicy,
        terminal: options.terminal,
        timeoutMs: options.timeoutMs,
        verbose: options.verbose,
      }),
  );
  return { ...direct, validatedAgainst: "adapter" };
}

/**
 * Live thinking-depth change on a `mode`-mechanism harness (brick a3c65f0f).
 *
 * ⚠️ Mechanism-gated by the CALLER (`handleSetConfigOption` dispatches here only
 * when the session's depth mechanism is `mode`) — this function never inspects the
 * harness itself, so a future mode-mechanism harness works without edits here.
 *
 * Owner-first, direct-connect fallback — the same shape as {@link setSessionMode}.
 * The PROJECTION runs at whichever seat holds the live advertisement (owner-side on
 * the IPC arm, connection-side on the direct arm); this function only persists the
 * outcome ({@link applyDepthOutcomeToRecord}) so both arms leave identical record
 * state. Deliberately NO owner recycle and NO turn-in-flight refusal: the change
 * rides `session/set_mode`, which the harness accepts mid-turn, and an owner
 * restart replays `desired_mode_id` (parity with the `set-mode` verb).
 */
export async function setSessionDepth(
  options: SessionSetDepthOptions,
): Promise<SessionSetDepthResult> {
  // A-69 (3) / A-16: the wake guard also judges a lease acpx cannot parse; the no-owner fallbacks below never see it.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const ownerProjection = await trySetDepthOnRunningOwner(
    options.sessionId,
    options.requested,
    options.timeoutMs,
    options.verbose,
  );
  if (ownerProjection) {
    const record = await resolveSessionRecord(options.sessionId);
    applyDepthOutcomeToRecord(record, ownerProjection);
    await writeSessionRecord(record);
    return {
      record,
      projection: ownerProjection,
      resumed: false,
      validatedAgainst: "adapter",
    };
  }

  const depthRecord = await resolveSessionRecord(options.sessionId);
  if (depthRecord.acpx?.sleeping || answersFromRecordInPodMode()) {
    // UMQ K7: nothing to project against until the first wake — carry the pin, connect nothing.
    setDesiredConfigOption(depthRecord, "effort", options.requested);
    await writeSessionRecord(depthRecord);
    return {
      record: depthRecord,
      projection: {
        kind: "unavailable",
        requested: options.requested,
        reason: "the session has not run yet: the depth request is carried to its first wake",
      },
      resumed: false,
      validatedAgainst: "record",
    };
  }
  // DESIGN §2: pi depth needs a live ladder projection — gated, never record-only.
  const direct = await gateSetConnect(
    depthRecord,
    "effort",
    async () =>
      await runSessionSetDepthDirect({
        sessionRecordId: options.sessionId,
        requested: options.requested,
        mcpServers: options.mcpServers,
        nonInteractivePermissions: options.nonInteractivePermissions,
        authCredentials: options.authCredentials,
        authPolicy: options.authPolicy,
        terminal: options.terminal,
        timeoutMs: options.timeoutMs,
        verbose: options.verbose,
      }),
  );
  return { ...direct, validatedAgainst: "adapter" };
}

// Change a session's active Claude subscription in place. Unlike set-mode/model
// (ACP config ops), a subscription is CLAUDE_CONFIG_DIR, re-resolved from the
// record on every spawn — so the durable switch is the record edit + transcript
// copy (switchSessionSubscription). Binding it requires a respawn:
//   COLD (no live owner) → record edit only; the next spawn resolves the new dir.
//   LIVE (queue owner holds a client on the old dir) → after the record edit, the
//     owner rebuilds its client on the new dir at its next turn start
//     (bindSettingsChange), resuming the ported transcript. Refuse if a turn is
//     in flight.
export async function setSessionSubscription(
  options: SessionSetSubscriptionOptions,
): Promise<SessionSetSubscriptionResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const liveness = await readQueueOwnerLiveness(options.sessionId);
  const ownerAlive = isOwnerPossiblyAlive(liveness);

  if (ownerAlive) {
    const active = await tryQueryActiveTurnOnRunningOwner(options.sessionId);
    if (active === true) {
      throw new SubscriptionTurnInFlightError();
    }
  }

  const record = await resolveSessionRecord(options.sessionId);
  const { from, to, transcriptCopied } = await switchSessionSubscription({
    record,
    targetSubId: options.subscriptionId,
    reason: "manual",
    loadOpts: options.loadOpts,
  });
  await writeSessionRecord(record);

  // Bind on a live session (bindSettingsChange); the next turn re-resolves
  // CLAUDE_CONFIG_DIR from the updated record. The ported transcript means the
  // fresh client resumes WITH context.
  let recycled: OwnerRecycle = { ownerRestarted: false };
  if (ownerAlive) {
    recycled = await bindSettingsChange(options.sessionId, options.backgroundTaskConsent);
    if (options.verbose && recycled.ownerRestarted) {
      process.stderr.write(
        `[acpx] restarted queue owner for session ${options.sessionId} to bind subscription "${to}"\n`,
      );
    }
  }

  return { record, from, to, transcriptCopied, ...recycled };
}

// Move a session to a different credential PROFILE in place — the unified
// primitive behind SDK subscription moves (sub1↔sub2). Like
// setSessionSubscription, a profile is resolved from the record on every spawn
// (CLAUDE_CONFIG_DIR for subscriptions), so the durable move is the record edit +
// transcript port (switchSessionAccount); binding it requires a respawn:
//   COLD (no live owner) → record edit only; the next spawn resolves the new dir.
//   LIVE (queue owner holds a client on the old credential) → after the record
//     edit, the owner rebuilds its client on the new credential at its next
//     turn start (bindSettingsChange), resuming the ported transcript. Refuse if
//     a turn is in flight.
// The caller (handleSetProfile) guards the credential-class constraint before
// invoking this; switchSessionAccount with reason "manual" does not assert it.
export async function setSessionProfile(
  options: SessionSetProfileOptions,
): Promise<SessionSetProfileResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const liveness = await readQueueOwnerLiveness(options.sessionId);
  const ownerAlive = isOwnerPossiblyAlive(liveness);

  if (ownerAlive) {
    const active = await tryQueryActiveTurnOnRunningOwner(options.sessionId);
    if (active === true) {
      throw new ProfileTurnInFlightError();
    }
  }

  const record = await resolveSessionRecord(options.sessionId);
  const { fromProfile, toProfile, transcriptCopied } = await switchSessionAccount(
    record,
    options.profileId,
    "manual",
    options.loadOpts,
  );
  await writeSessionRecord(record);

  let recycled: OwnerRecycle = { ownerRestarted: false };
  if (ownerAlive) {
    recycled = await bindSettingsChange(options.sessionId, options.backgroundTaskConsent);
    if (options.verbose && recycled.ownerRestarted) {
      process.stderr.write(
        `[acpx] restarted queue owner for session ${options.sessionId} to bind profile "${toProfile}"\n`,
      );
    }
  }

  return { record, from: fromProfile, to: toProfile, transcriptCopied, ...recycled };
}

// brick://f1f0b3ea — recycle a live idle owner after the write, mirroring the rest
// of the setter family (setSessionModel/ConfigOption/Subscription/Profile). Without
// it, a warm owner survives the `set` and re-persists its stale spawn-time snapshot
// on the next turn, clobbering the change back (independent staging TE, brick://a97a383f
// defect #1; deterministic warm-owner repro verification/repro-warm-owner-clobber.sh).
// refuseTurnInFlightForLiveOwner returns whether a live owner exists → recycle it.
// Unconditional recycle is safe: this setter is called ONLY from the CLI-verb handler
// handleSetAutoFailover (never an internal/replay path) — guarded by T5.1e.
export async function setSessionAutoFailover(
  options: SessionSetAutoFailoverOptions,
): Promise<SessionSetAutoFailoverResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const ownerAlive = await refuseTurnInFlightForLiveOwner(
    options.sessionId,
    () => new ConfigOptionTurnInFlightError("auto-failover"),
  );

  const record = await resolveSessionRecord(options.sessionId);
  const acpx: NonNullable<SessionRecord["acpx"]> = { ...record.acpx };
  acpx.session_options = {
    ...acpx.session_options,
    auto_failover: options.autoFailover,
  };
  record.acpx = acpx;
  await writeSessionRecord(record);

  const result: SessionSetAutoFailoverResult = { record, autoFailover: options.autoFailover };
  if (ownerAlive) {
    Object.assign(result, await bindSettingsChange(options.sessionId));
  }
  return result;
}

/**
 * brick://874fee67 — set the per-session Claude Code output style.
 *
 * ⚠️ THIS SETTER DELIBERATELY BREAKS THE FAMILY PATTERN, in one direction only:
 * **it does not refuse while a turn is in flight.** Every sibling above throws
 * `ConfigOptionTurnInFlightError` there. Here the write is ACCEPTED at any time
 * and only the BINDING is deferred:
 *
 *   validate → persist → owner alive?   → PENDING; the owner rebinds its client
 *                                         at its next turn start (6e27669f)
 *                      → no owner       → nothing to bind; the next spawn reads it
 *
 * Why accepting mid-turn is safe here when it would not be for a live-applied
 * option: the forbidden state this feature is designed around is *the live
 * harness config moved while the system prompt is stale*. This setter never
 * moves the live harness config at all — it writes OUR record, and the next
 * query build reads it. `applyFlagSettings` is never called for output style
 * anywhere in the codebase. So the forbidden state is unreachable by
 * construction rather than by discipline, and the only window is an honest
 * `pending` bounded by the current turn. Turns routinely run for minutes; the
 * style is consumed only when the next query is built.
 *
 * ⚠️ THERE IS NO QUEUED-BEHIND REFUSAL ANY MORE, and none should come back. The owner
 * is never stopped by this setter (the next turn rebinds it in place), so a prompt
 * waiting behind the active turn cannot be dropped by it. The refusal existed only
 * for a pre-fix owner's recycle and was removed with it (brick 1281e50e); the
 * committed row is NA5 in test/settings-rebind.test.ts.
 *
 * A second change while one is pending is LAST-WRITE-WINS, with no conflict
 * logic, because `pending` is a comparison of two values and not a queue of
 * intents: set B then C → the rebind builds with C. And setting the style back
 * to what is already applied makes `pending` false again, so no rebind fires at
 * all — which is correct, and is the behaviour an intent-queue implementation
 * gets wrong.
 */
export async function setSessionOutputStyle(
  options: SessionSetOutputStyleOptions,
): Promise<SessionSetOutputStyleResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const liveness = await readQueueOwnerLiveness(options.sessionId);
  const ownerAlive = isOwnerPossiblyAlive(liveness);

  const turnActive = ownerAlive
    ? (await tryQueryActiveTurnOnRunningOwner(options.sessionId)) === true
    : false;

  const record = await resolveSessionRecord(options.sessionId);
  const acpx: NonNullable<SessionRecord["acpx"]> = { ...record.acpx };
  acpx.session_options = {
    ...acpx.session_options,
    output_style: options.outputStyle,
  };
  record.acpx = acpx;
  // Keep the live layer in step with the durable one, exactly as the generic
  // `set` path does — a reconnect replays `desired_config_options`.
  setDesiredConfigOption(record, OUTPUT_STYLE_CONFIG_ID, options.outputStyle);
  await writeSessionRecord(record);

  const result: SessionSetOutputStyleResult = { record, outputStyle: options.outputStyle };

  // Nothing to bind: the record already matched what the live query was built
  // with. Recycling here would be a pointless restart — this is the change-back
  // case (applied=A, set B, set A again), and performing a recycle anyway is the
  // tell of an intent-queue implementation.
  if (!outputStyleChangePending(record)) {
    return result;
  }

  if (turnActive) {
    // ACCEPTED, not applied. The owner discovers the mismatch itself at its turn
    // boundary — we send it nothing, precisely so nothing can be lost in transit.
    // brick 7312b7d5 K2 — except a person's consent to end the live tasks: the owner keeps it
    // in memory and binds at that turn's end (`appliesAt:"turn-end"`).
    result.pending = true;
    await consentAtTurnEnd(result, options);
    return result;
  }

  if (ownerAlive) {
    // Path (C): idle owner. The owner (brick 6e27669f) rebinds at its next
    // turn start: it replaces its client, which closes the old adapter, so the
    // next turn's load hits a fresh adapter — the property below, kept without a
    // stop.
    //
    // ⚠️ THE ADAPTER REPLACEMENT IS LOAD-BEARING — do not "optimise" it away on
    // the grounds that the adapter process is already right there (design brick://4d16ab8b;
    // landmine found by the U1 adapter lane). The adapter's `getOrCreateSession`
    // short-circuits on a session fingerprint and returns an ALREADY-LIVE session
    // UNTOUCHED, so a `session/load` carrying a changed style into a still-running
    // adapter process DOES NOTHING — silently. Replacing the client first (the
    // owner's rebind at its next turn) is what guarantees the load always hits a
    // fresh adapter; it is not merely the mechanism by which the style takes
    // effect, it is what makes the load path work at all.
    //
    // A shortcut here would fail in the worst available way: the record would show
    // the new style AND the harness config readback would agree, and only the
    // model's actual behaviour would disagree — the one signal no automated test
    // reads by default. `test/output-style-no-live-apply.test.ts` pins the
    // structural half of this.
    Object.assign(
      result,
      await bindSettingsChange(options.sessionId, options.backgroundTaskConsent),
    );
  }
  return result;
}

// brick://4d517be2 — set the per-session autonomous-selection disable knob (mirror
// setSessionAutoFailover). brick://f1f0b3ea — recycles the live idle owner (see above).
export async function setSessionAutoSubscription(
  options: SessionSetAutoSubscriptionOptions,
): Promise<SessionSetAutoSubscriptionResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const ownerAlive = await refuseTurnInFlightForLiveOwner(
    options.sessionId,
    () => new ConfigOptionTurnInFlightError("auto-subscription"),
  );

  const record = await resolveSessionRecord(options.sessionId);
  const acpx: NonNullable<SessionRecord["acpx"]> = { ...record.acpx };
  acpx.session_options = {
    ...acpx.session_options,
    auto_subscription: options.autoSubscription,
  };
  record.acpx = acpx;
  await writeSessionRecord(record);

  const result: SessionSetAutoSubscriptionResult = {
    record,
    autoSubscription: options.autoSubscription,
  };
  if (ownerAlive) {
    Object.assign(result, await bindSettingsChange(options.sessionId));
  }
  return result;
}

// brick://4d517be2 — set the per-session fable→opus degrade opt-in (mirror
// setSessionAutoFailover). brick://f1f0b3ea — recycles the live idle owner for
// family-consistency (same stale-snapshot class; not yet field-reported).
export async function setSessionFableDegrade(
  options: SessionSetFableDegradeOptions,
): Promise<SessionSetFableDegradeResult> {
  // A-69 (3) row 69.6 / A-16: a held session keeps its pod until proven gone — refuse before any read, copy or write.
  await refuseWakeWhilePodNotGone(options.sessionId);
  const ownerAlive = await refuseTurnInFlightForLiveOwner(
    options.sessionId,
    () => new ConfigOptionTurnInFlightError("fable-degrade"),
  );

  const record = await resolveSessionRecord(options.sessionId);
  const acpx: NonNullable<SessionRecord["acpx"]> = { ...record.acpx };
  acpx.session_options = {
    ...acpx.session_options,
    fable_degrade_ok: options.fableDegradeOk,
  };
  record.acpx = acpx;
  await writeSessionRecord(record);

  const result: SessionSetFableDegradeResult = { record, fableDegradeOk: options.fableDegradeOk };
  if (ownerAlive) {
    Object.assign(result, await bindSettingsChange(options.sessionId));
  }
  return result;
}

/**
 * What the close did to the ADAPTER at `record.pid` (brick ae547131 §8.1). `signalled:false` with a
 * reason is the normal shape for every record without a provable identity — including every record
 * written before 0a — and is reported, never guessed.
 */
export type SessionCloseAdapterKill = {
  signalled: boolean;
  reason?: "no-pid" | "no-identity" | "foreign" | "gone" | "unverified" | "self-close";
};

const ADAPTER_KILL_GRACE_MS = 1_500;

/**
 * Signals `record.pid` ONLY when its `pid_identity` is valid for it and still `matching` — SIGTERM,
 * grace, re-verify, SIGKILL. 🛑 `isLikelyMatchingProcess` is DELETED, not bypassed (Q6): it matched
 * ANY process with a `node` argv entry and returned TRUE when /proc could not be read, so after a
 * container restart `sessions close` on an old record signalled whatever now held the pid number —
 * atrium, or another agent mid-turn. A record with no identity is never signalled (T32a); its adapter
 * died with its owner's process group, or exits on stdin EOF (CONCEPT R13).
 */
async function killRecordedAdapter(record: SessionRecord): Promise<SessionCloseAdapterKill> {
  if (record.pid == null) {
    return { signalled: false, reason: "no-pid" };
  }
  const identity = validRecordPidIdentity(record.pid, record.pidIdentity);
  const outcome = await terminateVerifiedProcess(record.pid, identity, ADAPTER_KILL_GRACE_MS);
  if (outcome.signalled) {
    return { signalled: true };
  }
  if (outcome.gone) {
    return { signalled: false, reason: "gone" };
  }
  return { signalled: false, reason: refusedAdapterReason(outcome.refused) };
}

function refusedAdapterReason(
  refused: VerifiedTerminateOutcome["refused"],
): NonNullable<SessionCloseAdapterKill["reason"]> {
  if (refused === "refused:no-identity") {
    return "no-identity";
  }
  return refused === "refused:foreign" ? "foreign" : "unverified";
}

export type CloseSessionOptions = {
  // Default true. `--no-drain` is the explicit escape hatch back to the old
  // destroy-on-close behaviour.
  drain?: boolean;
  /** brick ad6ba1c2 v3 — the gate's answer, so the close proves against the set it showed. */
  taskContext?: CloserTaskContext;
  /**
   * brick ad6ba1c2 v3.1 — an UNFORCED close (no `--kill-background-tasks`): the owner re-checks for
   * live tasks inside its drain and may refuse (`LiveBackgroundTasksDuringCloseError`). Never for a
   * self-close (its record is written first) or an internal close.
   */
  checkBackgroundTasks?: boolean;
  drainTimeoutMs?: number;
  verbose?: boolean;
};

// What the close learned about the custody it was about to destroy.
//
// `attempted:true, reachedOwner:false` is the honest shape for an owner that was
// already gone, unreachable, or still running pre-drain code. The caller has to
// be able to tell "nothing was in flight" from "we could not ask" — collapsing
// those two into one is how the fallback ended up guessing for six weeks.
export type SessionCloseDrainReport = {
  attempted: boolean;
  reachedOwner: boolean;
  turnSettled?: boolean;
  activeTurnAtEntry?: boolean;
  undelivered: QueueDrainedDelivery[];
  /** brick ad6ba1c2 v3.1 — the owner's in-drain consent check, when one was asked for. */
  taskCheck?: "passed" | "refused";
};

/**
 * brick ad6ba1c2 v3.1 (§6.4) — an UNFORCED close found a live background task INSIDE its drain (a task
 * started after the upfront gate). Thrown BEFORE `close_session`, any signal and any record write; the
 * owner has already returned to normal service. The handlers render it exactly like the upfront
 * refusal (exit 7). Only a close that asked for the check (`checkBackgroundTasks`) can throw it.
 */
export class LiveBackgroundTasksDuringCloseError extends Error {
  readonly tasks: LiveBackgroundTask[];
  constructor(sessionId: string, tasks: LiveBackgroundTask[]) {
    super(`session ${sessionId} has live background tasks that started during the close`);
    this.name = "LiveBackgroundTasksDuringCloseError";
    this.tasks = tasks;
  }
}

export type { SessionCloseRecordState };

export type SessionCloseResult = {
  record: SessionRecord;
  drain: SessionCloseDrainReport;
  recordClosedState: SessionCloseRecordState;
  /** The queue owner was stopped (or there was none). false ⇒ `ownerStopSkipped` says why (§8.4). */
  ownerStopped: boolean;
  ownerStopSkipped?: string;
  adapterKill: SessionCloseAdapterKill;
  /** brick ad6ba1c2 — the session's task processes after the close. `measured:false` is no census. */
  reap: ReapReport;
  /** v3.1: live tasks the close found AFTER consent; reaped and named `startedDuringClose`. */
  lateTasks: LiveBackgroundTask[];
};

// D1 step 0.5 — THE BARRIER. Best-effort exactly like step 1
// (`tryCloseSessionOnRunningOwner`): a drain that cannot happen never blocks a
// close, because an orchestrator that cannot close a worker is a worse failure
// than a lost FYI. What changes is that the loss is no longer SILENT.
async function drainCustodyBeforeClose(
  sessionId: string,
  options: CloseSessionOptions,
): Promise<SessionCloseDrainReport> {
  if (options.drain === false) {
    return { attempted: false, reachedOwner: false, undelivered: [] };
  }

  const report = await drainQueueOwnerForSession({
    sessionId,
    reason: "session-close",
    timeoutMs: options.drainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS,
    verbose: options.verbose,
    checkBackgroundTasks: options.checkBackgroundTasks === true,
  }).catch(() => undefined);

  if (!report) {
    return { attempted: true, reachedOwner: false, undelivered: [] };
  }
  if (report.taskCheck === "refused") {
    throw new LiveBackgroundTasksDuringCloseError(sessionId, report.tasks ?? []);
  }
  return {
    attempted: true,
    reachedOwner: true,
    turnSettled: report.turnSettled,
    activeTurnAtEntry: report.activeTurnAtEntry,
    undelivered: report.undelivered,
    ...(report.taskCheck ? { taskCheck: report.taskCheck } : {}),
  };
}

/**
 * brick ad6ba1c2 v3.1 (§6.4 "Reporting the residual") — right before the stop the closer re-reads the
 * live set, so its admission sees a task that started after consent (RV-8, or a pre-v3.1 owner), and
 * that task is NAMED (`startedDuringClose`) rather than killed silently.
 */
async function withTasksStartedDuringClose(
  sessionId: string,
  consented: CloserTaskContext,
): Promise<{ taskContext: CloserTaskContext; lateTasks: LiveBackgroundTask[] }> {
  const latest = await queryCloserTaskContext(sessionId);
  if (!latest.bg) {
    return { taskContext: consented, lateTasks: [] };
  }
  const consentedSet = consented.bg ?? { tasks: [], monitorCommands: [] };
  const consentedIds = new Set(consentedSet.tasks.map((task) => task.taskId));
  const lateTasks = latest.bg.tasks.filter((task) => !consentedIds.has(task.taskId));
  const commands = new Map(
    [...consentedSet.monitorCommands, ...latest.bg.monitorCommands].map((entry) => [
      entry.taskId,
      entry,
    ]),
  );
  return {
    taskContext: {
      acpSessionId: consented.acpSessionId ?? latest.acpSessionId,
      bg: { tasks: [...consentedSet.tasks, ...lateTasks], monitorCommands: [...commands.values()] },
    },
    lateTasks: lateTasks as LiveBackgroundTask[],
  };
}

/** The gate's answer when the handler gave one; otherwise ask the owner now (internal closes). */
async function taskContextForClose(
  sessionId: string,
  options: CloseSessionOptions,
): Promise<CloserTaskContext> {
  return options.taskContext ?? (await queryCloserTaskContext(sessionId));
}

export async function closeSession(
  sessionId: string,
  options: CloseSessionOptions = {},
): Promise<SessionCloseResult> {
  const closeStartedAt = Date.now();
  const record = await resolveSessionRecord(sessionId);

  // Self-close detection FIRST — it decides which of the two arms runs.
  const selfOwner = await detectSelfOwnedOwner(record.acpxRecordId);
  if (selfOwner !== undefined) {
    return await closeSelfOwnedSession(record, selfOwner, options);
  }

  // The owner generation this close drains and sends `close_session` to — the ONLY one it may
  // retire (port of openclaw/acpx 44a0a18e). A successor that started meanwhile is never signalled.
  const drainedOwner = (await readQueueOwnerRecord(record.acpxRecordId)) ?? null;
  // brick 1e77037f D5: the owner as it was BEFORE the stop (alive + verified, group leader?), so the
  // close-time transcript reap can prove that owner and its whole group dead afterwards.
  const ownerBeforeStop = observeOwnerBeforeStop(drainedOwner);

  // Step 0.5 — ask the owner to give up its custody honestly BEFORE anything
  // kills it. Until this existed, step 2 below actively killed the very process
  // that was mid-handoff of an accepted message, and the only record of that
  // message was a JavaScript array inside it.
  // brick ad6ba1c2 v3 — the live task set is read BEFORE the drain and `close_session`: the adapter's
  // teardown can make claude announce an empty set while its task processes still run.
  const consented = await taskContextForClose(record.acpxRecordId, options);
  // v3.1: an unforced close's drain may REFUSE here (throws, before anything is touched).
  const drain = await drainCustodyBeforeClose(record.acpxRecordId, options);

  // brick c099bd3d — look for the task processes BEFORE `close_session`: Claude Code ends them on it,
  // and a command that is gone by the stop's own look could no longer be told from one never found.
  const early = await lookAtOwnerTasks(record.acpxRecordId, drainedOwner, consented);
  await tryCloseSessionOnRunningOwner({ sessionId: record.acpxRecordId }).catch(() => {
    // Preserve local close semantics even if best-effort ACP session shutdown fails.
  });
  const { taskContext, lateTasks } = await withTasksStartedDuringClose(
    record.acpxRecordId,
    consented,
  );
  const ownerStop = await terminateQueueOwnerForSession(
    record.acpxRecordId,
    drainedOwner,
    taskContext,
    early,
  );
  const adapterKill = await killRecordedAdapter(record);
  if (options.verbose && !adapterKill.signalled && adapterKill.reason !== "no-pid") {
    process.stderr.write(
      `[acpx] close: adapter pid ${record.pid} not signalled (${adapterKill.reason})\n`,
    );
  }

  const adapterAtClose = { pid: record.pid, pidIdentity: record.pidIdentity };
  // The privileged terminal write + its read-back (`terminal-close.ts`). C3.5 (ii): it is written AFTER
  // the stop, from a record read after it — the early copy above only decided which owner to stop.
  // A-64: the adapter of the first read and the kill's outcome for it go in, so a not-proven-stopped
  // close clears the pid only of an adapter it proved gone.
  const { record: closedRecord, state: recordClosedState } = await writeTerminalCloseAfterOwnerStop(
    record,
    ownerStop,
    { ...adapterAtClose, kill: adapterKill },
  );

  releaseConfigDirOnTerminalClose(closedRecord);
  removeScratchOnTerminalClose(closedRecord);

  // brick 1e77037f D5 — the LAST step: remove the copy this session left in another subscription,
  // now that the record is durably closed and the owner, its group and the adapter are proven gone.
  // Never throws, prints nothing on stdout, and is skipped once the close has run ≥ 8 s.
  await reapTranscriptsAfterClose({
    sessionId: record.acpxRecordId,
    closeStartedAt,
    observation: ownerBeforeStop,
    ownerStop,
    adapter: adapterAtClose,
    recordClosedState,
    verbose: options.verbose,
  });

  // The close landed either way (an owner refuses turns on a closed record); whether the owner was
  // actually stopped is reported, never assumed. Phase 1b stops a foreign owner via its launcher.
  return {
    record: closedRecord,
    drain,
    recordClosedState,
    ownerStopped: ownerStop.stopped,
    ...(ownerStop.stopped ? {} : { ownerStopSkipped: ownerStop.reason }),
    adapterKill,
    reap: ownerStop.reap,
    lateTasks,
  };
}

// ---------------------------------------------------------------------------
// brick 9d34a178 — WHEN a close happens: now, or at the end of the target's turn.
//
// A self-close (`acpx sessions close` run by the agent inside the session it closes) used to run the
// self arm below: it SIGTERMs the session's own queue owner, which takes the adapter and the agent
// with it — the close tool call never returns, the turn never ends, and the agent's final reply is
// never generated (live: bd264aec, brick f1f7a68d). So a self-close now DEFERS by default: the live
// owner records the request and performs the close itself when the turn ends (queue-owner-runtime
// `performDeferredClose`), and this returns at once. `--now` keeps the immediate self arm.
// `--after-turn` gives ANY caller the same deferral when the target has a turn in flight (an idle or
// owner-less target closes now) — the form a server-side close requested BY the session needs,
// since that closer is no descendant of the owner and cannot be detected as a self-close.
// ---------------------------------------------------------------------------

export type SessionCloseMode = "default" | "now" | "after-turn";

export type SessionCloseScheduled = {
  record: SessionRecord;
  /** The caller runs inside the session it closes. */
  self: boolean;
  /** A turn was in flight when the owner recorded the request (false: it closes right away). */
  activeTurn: boolean;
  killBackgroundTasks: boolean;
};

export type SessionCloseRequestResult =
  | { deferred: false; closed: SessionCloseResult }
  | { deferred: true; scheduled: SessionCloseScheduled };

/**
 * The deferral was asked for but the live owner could not record it — above all an owner still
 * running an acpx from before this verb (owners outlive a deploy until their idle release). Thrown
 * BEFORE anything is touched: nothing is closed, drained or signalled. Deliberately NOT a fallback
 * to the immediate close, which for a self-close is the very reply-destroying act the deferral
 * replaces; the caller chooses `--now` knowingly.
 */
export class DeferredCloseUnavailableError extends Error {
  readonly sessionId: string;
  readonly self: boolean;
  readonly detail: string;
  constructor(sessionId: string, self: boolean, outcome: ScheduleCloseOutcome) {
    const detail = outcome.kind === "unsupported" ? outcome.detail : outcome.kind;
    super(
      `session ${sessionId}: its queue owner could not schedule a close for the end of its turn ` +
        `(${detail}); nothing was closed. ` +
        (self
          ? "Re-run with --now to close immediately — that ends your turn on the spot and nothing you would write after it is generated."
          : "Re-run without --after-turn to close now (an in-flight turn is cut)."),
    );
    this.name = "DeferredCloseUnavailableError";
    this.sessionId = sessionId;
    this.self = self;
    this.detail = detail;
  }
}

/** Whether this close waits for the end of the target's turn. */
export function closeDefersToTurnEnd(self: boolean, mode: SessionCloseMode): boolean {
  return self ? mode !== "now" : mode === "after-turn";
}

export async function requestSessionClose(
  sessionId: string,
  options: CloseSessionOptions & { mode: SessionCloseMode; killBackgroundTasks: boolean },
): Promise<SessionCloseRequestResult> {
  const record = await resolveSessionRecord(sessionId);
  const self = (await detectSelfOwnedOwner(record.acpxRecordId)) !== undefined;
  if (!closeDefersToTurnEnd(self, options.mode)) {
    return { deferred: false, closed: await closeSession(record.acpxRecordId, options) };
  }
  const outcome = await tryScheduleCloseOnRunningOwner(record.acpxRecordId, {
    killBackgroundTasks: options.killBackgroundTasks,
    onlyIfActiveTurn: !self,
  });
  if (outcome.kind === "scheduled") {
    return {
      deferred: true,
      scheduled: {
        record,
        self,
        activeTurn: outcome.activeTurn,
        killBackgroundTasks: options.killBackgroundTasks,
      },
    };
  }
  // `--after-turn` from outside on an idle or owner-less target: nothing to wait for — close now.
  if (!self && (outcome.kind === "idle" || outcome.kind === "no-owner")) {
    return { deferred: false, closed: await closeSession(record.acpxRecordId, options) };
  }
  throw new DeferredCloseUnavailableError(record.acpxRecordId, self, outcome);
}

// ---------------------------------------------------------------------------
// brick://f4f1fa54 — SELF-CLOSE, the IMMEDIATE arm (`--now`; since brick 9d34a178 a
// self-close without it is deferred to the end of the turn — `requestSessionClose`
// above — because this arm ends the caller's turn on the spot and nothing the agent
// would write after it is generated). A session may be closed BY ITSELF: the agent
// running inside the session executes `acpx sessions close <own id>` (or an
// equivalent UI-driven request), so the CLI process performing the close is a
// DESCENDANT of the very queue owner the close must terminate (owner → ACP
// adapter → agent → this CLI). The non-self sequence above — drain, ACP
// shutdown, terminate the owner (waits for its exit), and only THEN write
// `closed: true` — kills the caller's own process tree mid-close, and whether
// the terminal write ever lands is a race the close loses exactly when it
// matters. Observed live: a session that self-closed stayed `closed:false`.
//
// The self arm therefore INVERTS the order: persist the terminal record FIRST
// (privileged write, same as the non-self path — nothing can un-close it
// afterwards), and terminate the own owner pid as the FINAL act. The best-effort
// ACP shutdown is SKIPPED in this arm: it targets the owner being terminated.
// The drain runs with a ZERO timeout only (brick e50e171d): the in-flight turn IS
// the close call itself, so it must not be waited for, but the owner must still
// be TOLD a close is on so it settles that turn's delivery. The adapter (`record.pid`) kill is skipped too: the
// adapter sits on the doomed owner→caller path and taking it down kills the
// caller before it can return. The config-dir release is skipped as well — with
// the owner still ALIVE at that point, `dropStaleHolders` would retain the
// directory anyway (see the 433f6bf8 block in terminal-close.ts); the orphan sweep remains the
// guarantee, and it collects the dir once the owner is gone. The lease/socket
// tidy-up is likewise left to the next cold spawn: a dead-owner lease is the
// `recoverable` state, auto-cleaned on the next submit (North Star invariant —
// cleanup never signals), so no work is skipped that would not be redone.
// ---------------------------------------------------------------------------

// Bounded walk so a corrupt /proc entry can never spin the close. Deeper than
// any real owner→adapter→agent→CLI chain, with headroom for containers.
const MAX_SELF_ANCESTOR_WALK_DEPTH = 64;

// Field 4 of /proc/<pid>/stat is the parent pid. `comm` (field 2) may contain
// spaces and parens, so parse everything after the LAST `)` — same convention
// as parseLinuxProcStatStartTime in lease-store.ts.
function parseLinuxProcStatParentPid(payload: string): number | undefined {
  const endCommandIndex = payload.lastIndexOf(")");
  if (endCommandIndex < 0) {
    return undefined;
  }
  const fieldsFromState = payload
    .slice(endCommandIndex + 1)
    .trim()
    .split(/\s+/);
  const parentPid = Number(fieldsFromState[1]);
  return Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined;
}

/**
 * The PPid chain above `startPid` (default: this process), innermost first.
 * /proc-based, so Linux-only — the fleet's deployment target — and bounded by
 * {@link MAX_SELF_ANCESTOR_WALK_DEPTH}. Stops before pid 1: an ancestry claim
 * against init proves nothing (every containerized process descends from it).
 * Exported for tests, which prove the walk against REAL spawned processes.
 */
export async function readSelfAncestorPids(startPid: number = process.pid): Promise<number[]> {
  const ancestors: number[] = [];
  if (process.platform !== "linux") {
    return ancestors;
  }
  let current = startPid;
  for (let depth = 0; depth < MAX_SELF_ANCESTOR_WALK_DEPTH; depth += 1) {
    let parentPid: number | undefined;
    try {
      parentPid = parseLinuxProcStatParentPid(await fs.readFile(`/proc/${current}/stat`, "utf8"));
    } catch {
      return ancestors;
    }
    if (parentPid === undefined || parentPid <= 1) {
      return ancestors;
    }
    ancestors.push(parentPid);
    current = parentPid;
  }
  return ancestors;
}

/**
 * True when `pid` is this process itself or one of its ancestors — the
 * self-close signal that the session's queue owner would be terminating the
 * caller's own process tree. The direct-parent check is cross-platform
 * (`process.ppid`); deeper ancestry needs the /proc walk. A stale lease whose
 * pid was REUSED cannot reach a self-close verdict through this alone: the
 * caller additionally requires the lease's process identity to still match
 * (see {@link detectSelfOwnedOwnerPid}), mirroring `canSignalQueueOwner`.
 */
export async function isPidSelfOrAncestor(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid || pid === process.ppid) {
    return true;
  }
  return (await readSelfAncestorPids()).includes(pid);
}

type SelfOwner = { pid: number; identity: ProcessBirthIdentity };

/** The identity a lease's owner may be signalled with — local scope only (§8.3), or undefined. */
function localLeaseIdentity(
  processIdentity: Record<string, string> | undefined,
): ProcessBirthIdentity | undefined {
  const recorded = classifyRecordedIdentity(processIdentity);
  if (recorded.kind === "birth") {
    return identityScope(recorded.birth) === "local" ? recorded.birth : undefined;
  }
  // A pre-0a lease (no scope) with start ticks: by §4.5 it was written in this container.
  const own = getOwnProcessScope();
  return recorded.kind === "legacy" && recorded.startTicks && own
    ? { kind: "linux-proc", ...own, startTicks: recorded.startTicks }
    : undefined;
}

/**
 * The session's owner when terminating it would terminate THIS process tree — a self-close — and it
 * is safe to signal. brick ae547131 §8.3: the owner must first be in this reader's scope and provably
 * the recorded process (`matching`); only then is the pid-number ancestry check meaningful. A pid
 * recorded in another pid namespace can collide with a number in our own ancestry.
 */
async function detectSelfOwnedOwner(sessionId: string): Promise<SelfOwner | undefined> {
  const owner = await readQueueOwnerRecord(sessionId);
  const identity = owner ? localLeaseIdentity(owner.processIdentity) : undefined;
  if (!owner || !identity || observeProcessIncarnation(owner.pid, identity) !== "matching") {
    return undefined;
  }
  return (await isPidSelfOrAncestor(owner.pid)) ? { pid: owner.pid, identity } : undefined;
}

/**
 * The self arm's SECOND index attempt (brick 19ee17ab, CONCEPTION §3.2b-4). The
 * privileged write's index update may have DEFERRED (lock timeout) — and this
 * process will not reach `beforeExit`: the terminate below ends it together with
 * its owner's process group (the owner's SIGTERM handler kills the group it
 * leads, `queue-owner-runtime`), so a deferred `closed:true` would die pending.
 * So the bounded second attempt runs HERE, before the terminate; whatever is
 * still pending after it is dropped with the WARNING now, while stderr still
 * exists. With nothing pending this takes no lock and prints nothing.
 */
async function landOrDropIndexUpdatesBeforeSelfTerminate(): Promise<void> {
  await flushPendingSessionIndexUpdates(sessionBaseDir()).catch(() => {
    // not a lock timeout (those defer, they do not throw): reported just below
  });
  abandonPendingSessionIndexUpdates("before the self-close terminate");
}

/**
 * The SELF-CLOSE arm (brick://f4f1fa54): the session being closed owns the
 * process tree this CLI is running in, so the terminal record is written FIRST
 * and the own owner pid is terminated as the FINAL act. See the block above
 * {@link closeSession} for why each non-self step is skipped here.
 *
 * The ordering IS the fix: a process killed after the privileged write cannot
 * un-close the record, so even a caller that dies mid-return leaves a
 * `closed: true` session behind — the observed failure (self-close declared,
 * record stayed open) becomes structurally impossible.
 */
async function closeSelfOwnedSession(
  record: SessionRecord,
  selfOwner: SelfOwner,
  options: CloseSessionOptions,
): Promise<SessionCloseResult> {
  const ownerPid = selfOwner.pid;
  // Same privileged terminal write as the non-self path — `closed: true` lands on disk first.
  const recordClosedState = await writeTerminalCloseRecord(record);
  // A8 / TE F6: the --now self-close arm ends its own owner before the owner's deferred-close exit
  // kind could remove the scratch, so it removes it here, after the record is durably closed.
  removeScratchOnTerminalClose(record);
  await landOrDropIndexUpdatesBeforeSelfTerminate();

  // brick e50e171d — TELL the own owner a close is on, without waiting. Its SIGTERM sweep then writes `done /
  // delivered_at_close` for the turn this close cuts (accepted = delivered under a deliberate close), and its
  // custody ends `SESSION_CLOSED_UNDELIVERED` (resend-safe, sender told) instead of `QUEUE_OWNER_SHUTDOWN` → a
  // re-drive into a closed record. ⚠️ The timeout MUST stay 0: the turn this drain would wait for IS the turn
  // running this close, so any wait is a wait on ourselves (why the self arm skipped the drain before). With 0 the
  // owner reports `turnSettled:false` at once. After the privileged write, before the kill; best-effort like the
  // non-self barrier — an owner that cannot be asked leaves today's behaviour. `--no-drain` still opts out.
  const drain = await drainCustodyBeforeClose(record.acpxRecordId, {
    ...options,
    drainTimeoutMs: 0,
    // v3.1 (§6.4): NO in-drain check — this record is already written closed; the handler's upfront
    // gate, milliseconds earlier, is the self-close's check.
    checkBackgroundTasks: false,
  });

  if (options.verbose) {
    process.stderr.write(
      `[acpx] self-close: terminal record persisted; terminating own owner pid ${ownerPid}\n`,
    );
  }
  // THE FINAL ACT. Single-pid terminate (SIGTERM → grace → SIGKILL), mirroring
  // terminateQueueOwnerForSession's kill of a confirmed owner — but the wait
  // here is best-effort by construction: the caller may be torn down as part of
  // the owner's shutdown cascade before the wait resolves, and the record is
  // already on disk. No process-group sweep: the caller itself is a group
  // member, and sweeping would be self-destruction beyond the close's mandate.
  // Through the verified signal (§8.3): re-checked immediately before each signal.
  await terminateVerifiedProcess(ownerPid, selfOwner.identity, ADAPTER_KILL_GRACE_MS);

  return {
    record,
    drain,
    recordClosedState,
    ownerStopped: true,
    adapterKill: { signalled: false, reason: "self-close" },
    // The own owner's SIGTERM handler reaps (§5.2 B/G) — this CLI may not live to census it.
    reap: unmeasuredReap("self-close"),
    lateTasks: [],
  };
}

export type SessionReopenResult = {
  record: SessionRecord;
  /** false ⇒ the session was already open and nothing was written (idempotent). */
  reopened: boolean;
};

/**
 * brick://16712ece — the CLI-reachable inverse of {@link closeSession}.
 *
 * Until this existed, a closed session had NO acpx verb that revived it:
 * `sessions recover` returns `{"ownerFound":false,"state":"no_owner"}` at rc=0
 * and leaves `closed` true (it force-restarts a WEDGED owner, which is a
 * different problem), and `sessions ensure` creates a fresh empty session
 * instead — so the only route was acpx-ui's Reopen button or `send-message.sh
 * --reopen`, i.e. nothing an operator sitting at the CLI that PRINTED the
 * refusal could run. {@link SessionClosedError} now names this verb; the CLI and
 * its own error text have to keep agreeing, which is what
 * test/session-closed-recovery.test.ts pins.
 *
 * Deliberately narrow — it flips the lifecycle bits and nothing else:
 * - No owner is spawned. A reopened session cold-respawns on its next prompt,
 *   exactly as an idle-reclaimed one does.
 * - **Subagents are NOT cascaded open.** `closeSession` closes them because a
 *   close is an operational teardown of live processes; reopening one session is
 *   not a request to write N other records the operator never named. Pinned by
 *   "reopen does not cascade to subagents" in the test file above.
 *
 * Uses the privileged lifecycle write for the same reason `closeSession` does:
 * the ordinary daemon write READ-PRESERVES `closed`/`closed_at` from disk (see
 * `writeSessionRecord`'s doc comment), so a plain write here would report
 * success and leave the record closed.
 */
export async function reopenSession(sessionId: string): Promise<SessionReopenResult> {
  const record = await resolveSessionRecord(sessionId);
  if (record.closed !== true) {
    return { record, reopened: false };
  }

  const reopenedAt = isoNow();
  record.closed = false;
  record.closedAt = undefined;
  // THE WARRANT (brick 1bfb95ed deliverable 3) — the ONE thing the record-write
  // seam's monotonicity guard accepts as authorization for this exact
  // transition: present, and newer than the `closedAt` just cleared above. Set
  // it here, not inside the guard, because this is the one place that knows
  // the transition is deliberate.
  record.reopenedAt = reopenedAt;
  record.lastUsedAt = reopenedAt;
  await writeSessionRecordWithLifecycle(record);

  return { record, reopened: true };
}

export type SessionOwnerStatusClassification =
  | "healthy"
  | "idle_no_owner"
  | "recoverable_owner"
  | "socket_unreachable"
  | "closed_ignored"
  /** brick ae547131: the owner lives in another pid namespace (judged by heartbeat + ping). */
  | "foreign_owner"
  /** In our scope but its identity cannot be proven — never signalled. */
  | "owner_unverified";

export type SessionOwnerStatus = QueueOwnerLiveness & {
  parentSessionId?: string;
  kind?: SessionRecord["kind"];
  closed: boolean;
  ignored: boolean;
  classification: SessionOwnerStatusClassification;
};

export type SessionOwnerStatusBatch = {
  scope: "all_open" | "descendants";
  rootSessionId?: string;
  count: number;
  recoverableCount: number;
  ignoredCount: number;
  sessions: SessionOwnerStatus[];
};

// Read-only owner-liveness probe for a session. Resolves the caller-supplied id
// (acpx record id, ACP session id, or unique suffix — same as `prompt -s`) to its
// record, then reads the queue lease keyed by `record.acpxRecordId`. Never reaps.
export async function readSessionOwnerStatus(sessionId: string): Promise<SessionOwnerStatus> {
  const record = await resolveSessionRecord(sessionId);
  return await readOwnerStatusForRecord(record);
}

/**
 * The batch scans (`--all`, `--descendants-of`) are built from INDEX ENTRIES (brick ac0be75e).
 * They used to start from `listSessions()`, which hydrates the messages log of EVERY record in
 * the store, closed ones included, before any filter runs. That cost ~1.6 MB of heap per record
 * and OOMed on a 3,540-record store. A status needs four record fields, so the scan reads record
 * BODIES only, never their messages, and keeps nothing of a body past its own check.
 *
 * Which store is the authority — the same split as the old `listSessions()` scan, so the output
 * matches it byte for byte: MEMBERSHIP comes from the index, every FIELD (`closed`,
 * `parentSessionId`, `kind`, and the `lastUsedAt` order) from the record.
 * - `--all` reads the body of EVERY index entry, open or closed, and keeps `record.closed !== true`.
 *   ⚠️ DO NOT pre-filter on `entry.closed` to skip the closed bodies. It looks like the obvious
 *   saving and it is a silent miss: an entry still marked closed after its record was reopened
 *   (torn until that session's next index flush) is a live session, and this verb exists to find
 *   live owners. The torn-closed row in `test/owner-status-index-scan.test.ts` goes red if you do.
 *   An entry still marked open after its record closed is dropped, because the record says closed.
 * - `--descendants-of` walks the index's seat and parent fields, the graph acpx-ui's board draws
 *   from those entries, and reports every descendant, closed ones as `closed_ignored`.
 */
export async function readAllSessionOwnerStatuses(): Promise<SessionOwnerStatusBatch> {
  const sessions = await ownerStatusesForEntries(
    await listSessionIndexEntries(),
    (record) => record.closed !== true,
  );
  return ownerStatusBatch("all_open", undefined, sessions);
}

export async function readDescendantSessionOwnerStatuses(
  rootSessionId: string,
): Promise<SessionOwnerStatusBatch> {
  const root = await resolveSessionRecord(rootSessionId);
  const descendants = familyDescendantRecords(root.acpxRecordId, await listSessionIndexEntries());
  return ownerStatusBatch(
    "descendants",
    root.acpxRecordId,
    await ownerStatusesForEntries(descendants),
  );
}

/**
 * The cap on concurrent record reads and lease probes in a batch scan. Before it, `--all`
 * ran a `Promise.all` over every open session: 900+ concurrent file and socket reads.
 */
const OWNER_STATUS_SCAN_CONCURRENCY = 8;

/**
 * One status per entry whose record still loads and passes `keep`, newest record first. An entry
 * with an unreadable record is dropped, as `listSessions()` dropped it. A record `keep` rejects is
 * never probed. Only the status row outlives the iteration: each body is released after its own
 * check, so peak heap is bounded by the pool width, not by the store.
 */
async function ownerStatusesForEntries(
  entries: SessionIndexEntry[],
  keep: (record: SessionRecord) => boolean = () => true,
): Promise<SessionOwnerStatus[]> {
  const probed = await mapWithConcurrency(entries, OWNER_STATUS_SCAN_CONCURRENCY, async (entry) => {
    const record = await loadSessionRecordBodyFromIndexEntry(entry);
    return record && keep(record)
      ? { lastUsedAt: record.lastUsedAt, status: await readOwnerStatusForRecord(record) }
      : undefined;
  });
  return probed
    .filter((row) => row !== undefined)
    .toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
    .map((row) => row.status);
}

function ownerStatusBatch(
  scope: SessionOwnerStatusBatch["scope"],
  rootSessionId: string | undefined,
  sessions: SessionOwnerStatus[],
): SessionOwnerStatusBatch {
  return {
    scope,
    ...(rootSessionId ? { rootSessionId } : {}),
    count: sessions.length,
    recoverableCount: sessions.filter((status) => status.recoverable).length,
    ignoredCount: sessions.filter((status) => status.ignored).length,
    sessions,
  };
}

function childrenByParentSessionId<T extends GraphNode>(records: T[]): Map<string, T[]> {
  const childrenByParent = new Map<string, T[]>();
  for (const record of records) {
    if (!record.parentSessionId) {
      continue;
    }
    childrenByParent.set(record.parentSessionId, [
      ...(childrenByParent.get(record.parentSessionId) ?? []),
      record,
    ]);
  }
  return childrenByParent;
}

/**
 * The three fields the parent-graph walk actually reads. Kept a STRUCTURAL type,
 * not `SessionRecord`, so `sessions set-parent` can walk INDEX ENTRIES — which it
 * already holds — instead of paying a full-store record hydrate for a scan
 * (brick 853d9f38). Deliberately narrow: widening it (or reaching for `any`) would
 * let a caller hand in something that only looks like a node.
 */
type GraphNode = { acpxRecordId: string; parentSessionId?: string; lastUsedAt: string };

/**
 * Transitive local descendants of `rootSessionId` in the `parentSessionId` graph,
 * newest-first. The `seen` set IS the cycle guard, which is why
 * `sessions set-parent` reuses this as its cycle check rather than walking again.
 *
 * Generic over the node shape: `SessionRecord` and `SessionIndexEntry` both satisfy
 * `GraphNode`, and the return type follows the input.
 */
export function descendantRecords<T extends GraphNode>(rootSessionId: string, records: T[]): T[] {
  const childrenByParent = childrenByParentSessionId(records);
  const descendants: T[] = [];
  const queue = [...(childrenByParent.get(rootSessionId) ?? [])];
  const seen = new Set<string>([rootSessionId]);
  while (queue.length > 0) {
    const record = queue.shift();
    if (!record || seen.has(record.acpxRecordId)) {
      continue;
    }
    seen.add(record.acpxRecordId);
    descendants.push(record);
    queue.push(...(childrenByParent.get(record.acpxRecordId) ?? []));
  }
  return descendants.toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

type FamilyNode = GraphNode & {
  seatId?: string;
  parentSeatId?: string;
  holderActive?: boolean;
  holderOrdinal?: number;
  closed?: boolean;
};

/**
 * Transitive local FAMILY descendants of `rootSessionId`, newest-first (brick 085c8dd6) — what
 * `sessions owner-status --descendants-of` scans. The parent-child relation is between SEATS: a child
 * belongs to its parent seat (its stored `parentSeatId`, else the seat of the record `parentSessionId`
 * names) and hangs under that seat's current holder (active, not closed), so after a handover the
 * successor's scan reaches every child its predecessors spawned, with no `set-parent`. A seat with
 * another holder is one node: its current holder takes the seat's place (the first holder link that
 * leaves the seat, current holder first, then by ordinal; a prepared holder never counts) and the other
 * holders are its history, nobody's child. A parent with no seat, or a seat with no current holder,
 * keeps `parentSessionId`. This is the rule acpx-ui reads on every surface (`shared/lineage.ts`
 * `resolveFamily`, list surface); `descendantRecords` above stays on the STORED edge because
 * `sessions set-parent` uses it to refuse a cycle in what it writes.
 */
export function familyDescendantRecords<T extends FamilyNode>(
  rootSessionId: string,
  records: T[],
): T[] {
  const seats = indexSeats(records);
  const childrenByParent = new Map<string, T[]>();
  for (const record of records) {
    const parent = familyParentOf(record, seats);
    if (parent) {
      childrenByParent.set(parent, [...(childrenByParent.get(parent) ?? []), record]);
    }
  }
  return walkChildren(rootSessionId, childrenByParent);
}

type SeatIndex<T extends FamilyNode> = {
  byId: Map<string, T>;
  currentBySeat: Map<string, T>;
  holdersBySeat: Map<string, T[]>;
};

function indexSeats<T extends FamilyNode>(records: T[]): SeatIndex<T> {
  const seats: SeatIndex<T> = {
    byId: new Map(),
    currentBySeat: new Map(),
    holdersBySeat: new Map(),
  };
  for (const record of records) {
    seats.byId.set(record.acpxRecordId, record);
    if (!record.seatId) {
      continue;
    }
    seats.holdersBySeat.set(record.seatId, [
      ...(seats.holdersBySeat.get(record.seatId) ?? []),
      record,
    ]);
    if (isCurrentHolder(record) && !seats.currentBySeat.has(record.seatId)) {
      seats.currentBySeat.set(record.seatId, record);
    }
  }
  return seats;
}

function isCurrentHolder(record: FamilyNode): boolean {
  return record.holderActive === true && record.closed !== true;
}

function parentSeatOf<T extends FamilyNode>(record: T, seats: SeatIndex<T>): string | undefined {
  if (!record.parentSessionId) {
    return undefined;
  }
  return record.parentSeatId ?? seats.byId.get(record.parentSessionId)?.seatId;
}

// The stored edge, carried to its parent seat's current holder (never to the record itself).
function viaSeat<T extends FamilyNode>(record: T, seats: SeatIndex<T>): string | undefined {
  const seat = parentSeatOf(record, seats);
  const holder = seat ? seats.currentBySeat.get(seat) : undefined;
  return holder && holder !== record ? holder.acpxRecordId : record.parentSessionId;
}

function familyParentOf<T extends FamilyNode>(record: T, seats: SeatIndex<T>): string | undefined {
  const seat = record.seatId;
  const current = seat ? seats.currentBySeat.get(seat) : undefined;
  if (!seat || !current || (seats.holdersBySeat.get(seat) ?? []).length < 2) {
    return viaSeat(record, seats);
  }
  // A handed-over seat: the other holders are its history; the current holder takes its place.
  return current === record ? seatPlace(record, seat, seats) : undefined;
}

// The first holder link that leaves the seat: the current holder's, then by ordinal (highest first).
// A prepared holder (no ordinal) never counts, nor a link to a holder of the seat itself.
function seatPlace<T extends FamilyNode>(
  current: T,
  seat: string,
  seats: SeatIndex<T>,
): string | undefined {
  const holders = (seats.holdersBySeat.get(seat) ?? [])
    .filter((h) => h === current || typeof h.holderOrdinal === "number")
    .toSorted((a, b) => byCurrentThenOrdinal(a, b, current));
  const leaving = holders.find((h) => leavesSeat(h, seat, seats));
  return leaving ? viaSeat(leaving, seats) : undefined;
}

function byCurrentThenOrdinal(a: FamilyNode, b: FamilyNode, current: FamilyNode): number {
  if (a === current) {
    return -1;
  }
  if (b === current) {
    return 1;
  }
  return (b.holderOrdinal ?? 0) - (a.holderOrdinal ?? 0);
}

function leavesSeat<T extends FamilyNode>(holder: T, seat: string, seats: SeatIndex<T>): boolean {
  if (!holder.parentSessionId || parentSeatOf(holder, seats) === seat) {
    return false;
  }
  return seats.byId.get(holder.parentSessionId)?.seatId !== seat;
}

function walkChildren<T extends GraphNode>(
  rootSessionId: string,
  childrenByParent: Map<string, T[]>,
): T[] {
  const descendants: T[] = [];
  const queue = [...(childrenByParent.get(rootSessionId) ?? [])];
  const seen = new Set<string>([rootSessionId]);
  while (queue.length > 0) {
    const record = queue.shift();
    if (!record || seen.has(record.acpxRecordId)) {
      continue;
    }
    seen.add(record.acpxRecordId);
    descendants.push(record);
    queue.push(...(childrenByParent.get(record.acpxRecordId) ?? []));
  }
  return descendants.toSorted((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

/**
 * The owner probe for a record the caller ALREADY HOLDS.
 *
 * `readSessionOwnerStatus` above is this plus a `resolveSessionRecord` — so a caller
 * that has just loaded the record (`sessions set-parent`, which loads one per target)
 * must use this form, or it pays a second full record read and throws the result
 * away. That second read was ~half of `--children-of`'s per-child cost (brick
 * 853d9f38 §3.1).
 */
export async function readOwnerStatusForRecord(record: SessionRecord): Promise<SessionOwnerStatus> {
  const state = await readQueueOwnerState(record.acpxRecordId);
  const closed = record.closed === true;
  return {
    ...state,
    ...(record.parentSessionId ? { parentSessionId: record.parentSessionId } : {}),
    ...(record.kind ? { kind: record.kind } : {}),
    closed,
    ignored: closed,
    classification: classifySessionOwnerStatus(state, closed),
    recoverable: closed ? false : state.recoverable,
  };
}

function classifySessionOwnerStatus(
  state: QueueOwnerLiveness,
  closed: boolean,
): SessionOwnerStatusClassification {
  if (closed) {
    return "closed_ignored";
  }
  if (state.state === "no_owner") {
    return "idle_no_owner";
  }
  if (state.recoverable) {
    return "recoverable_owner";
  }
  if (state.state === "socket_unreachable") {
    return "socket_unreachable";
  }
  if (state.state === "foreign_owner" || state.state === "owner_unverified") {
    return state.state;
  }
  return "healthy";
}

// Force-restart (un-wedge) a session's queue owner. Resolves the caller-supplied
// id the same way `prompt -s`/close do, then force-kills the owner process GROUP
// keyed by `record.acpxRecordId` and clears its lease. Idempotent: a session with
// no live owner succeeds. The next prompt cold-spawns a fresh owner. Redelivery of
// the in-flight prompt is the caller's job (acpx-ui), not this command's.
export async function recoverSession(sessionId: string): Promise<QueueOwnerRecoveryResult> {
  const record = await resolveSessionRecord(sessionId);
  const result = await recoverQueueOwnerForSession(
    record.acpxRecordId,
    await queryCloserTaskContext(record.acpxRecordId),
  );
  // HoD Q4, path C: the session stays open, so the killed tasks' "⧖ running" chip is cleared too.
  await clearBackgroundTaskChipAfterReap(record.acpxRecordId, result.reap);
  return result;
}
