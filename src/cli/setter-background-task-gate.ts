import { resolveOpenRouterRouteModel } from "../acp/openrouter-routing.js";
import { AcpxOperationalError } from "../errors.js";
import { setDesiredConfigOption } from "../session/mode-preference.js";
import { OUTPUT_STYLE_CONFIG_ID, outputStyleChangePending } from "../session/output-style.js";
import { MODEL_SLOT, modelRouteDiffers } from "../session/settings-binding.js";
import type { OutputFormat, SessionRecord } from "../types.js";
import {
  backgroundTasksRefusal,
  emitLiveBackgroundTasksRefusal,
  evaluateBackgroundTaskGate,
  formatTaskLine,
  KILL_BACKGROUND_TASKS_FLAG,
  LIVE_BACKGROUND_TASKS_EXIT_CODE,
  WHEN_TASKS_END_FLAG,
  type GatedSet,
  type LiveBackgroundTasksRefusal,
} from "./background-task-gate.js";
import { emitJsonResult } from "./output/json-output.js";
import type { BackgroundTasksQuery } from "./queue/ipc.js";
import { ownerSupportsSettingsDefer, readQueueOwnerRecord } from "./queue/lease-store.js";
import type { LiveBackgroundTask } from "./session/background-task-tracker.js";
import type { SetterBackgroundTaskConsent } from "./session/contracts.js";

/**
 * brick 7312b7d5 K2 — the gate on the setter verbs whose change needs a new agent process and so
 * ends the session's live background tasks: `set outputStyle`, `set subscription`, `set profile`,
 * and `set model` on a provider-route change. It runs in the HANDLER, before ANY side effect (live
 * apply, transcript port, record write), and only for a change that is gated:
 *   - style: the style would be PENDING after the write (A4: re-sending a waiting value is gated;
 *     sending the applied value back is not);
 *   - account: the target differs from the session's current pick;
 *   - model: the route class (native ↔ OpenRouter) differs.
 * It fails OPEN like the close gate (C4): an owner that cannot be asked is no refusal.
 */
export type SetterGateFlags = { killBackgroundTasks?: boolean; whenTasksEnd?: boolean };

export type SetterGateOutcome =
  | { refused: true }
  | {
      refused: false;
      /** `--kill-background-tasks` over ≥ 1 live task: handed to the owner with the write. */
      consent?: SetterBackgroundTaskConsent;
      /** `--when-tasks-end` over ≥ 1 live task: written with no consent; the owner waits. */
      waitingFor?: LiveBackgroundTask[];
    };

/** `--when-tasks-end` is offered for output style only (D7); anywhere else it is a usage error. */
export function assertWhenTasksEndAllowed(
  set: GatedSet["setting"] | undefined,
  flags: SetterGateFlags,
) {
  if (flags.whenTasksEnd === true && set !== "outputStyle") {
    throw new AcpxOperationalError(
      `${WHEN_TASKS_END_FLAG} applies to \`set outputStyle\` only: a subscription, profile or ` +
        "provider-route change cannot wait (brick 7312b7d5 D6/D7).",
      { outputCode: "USAGE", origin: "cli" },
    );
  }
}

/** A4 — gated iff the style would be pending once written. Reads a copy; the record is untouched. */
export function outputStyleChangeIsGated(record: SessionRecord, outputStyle: string): boolean {
  const acpx = {
    ...record.acpx,
    session_options: { ...record.acpx?.session_options, output_style: outputStyle },
  };
  const after: SessionRecord = { ...record, acpx };
  setDesiredConfigOption(after, OUTPUT_STYLE_CONFIG_ID, outputStyle);
  return outputStyleChangePending(after);
}

/** The session's current account pick, as the binding slot holds it. */
export function accountChangeIsGated(
  record: SessionRecord,
  slot: "profile" | "subscription",
  target: string,
): boolean {
  return record.acpx?.session_options?.[slot] !== target;
}

/**
 * K1 route class: the spawn's own decider, on the record's model and the requested one. A route change
 * that already WAITS is on the record, so the same value again reads as no change: with the kill flag it
 * is gated anyway, or ⟦SETTING-PENDING⟧'s own "Apply now" command would do nothing. The owner decides
 * what the consent is needed for; it ends no task for a value it already serves.
 */
export async function modelRouteChangeIsGated(
  record: SessionRecord,
  model: string,
  flags: SetterGateFlags = {},
): Promise<boolean> {
  if (flags.killBackgroundTasks === true && record.acpx?.session_options?.model === model) {
    return true;
  }
  return await modelRouteDiffers(
    record.acpx?.session_options?.model,
    model,
    async (candidate) =>
      (await resolveOpenRouterRouteModel({
        agentCommand: record.agentCommand,
        model: candidate,
      })) !== undefined,
  );
}

/** The binding slots a consent names for each gated setting (settings-binding.ts). */
export function consentSlotsFor(set: GatedSet, value: string): Record<string, unknown> {
  const slots: Record<GatedSet["setting"], string[]> = {
    outputStyle: ["session_options.output_style", "desired_config_options.outputStyle"],
    model: [MODEL_SLOT],
    profile: ["session_options.profile"],
    subscription: ["session_options.subscription"],
  };
  return Object.fromEntries(slots[set.setting].map((slot) => [slot, value]));
}

/**
 * Asks the owner (2 s, fail-open) when the change is gated; emits the refusal (exit 7, nothing
 * written) when ≥ 1 task is live and the caller gave neither flag.
 */
export async function gateSetterChange(params: {
  record: SessionRecord;
  explicitAgentName: string | undefined;
  set: GatedSet;
  /** The value the setter will write (the wire id for a model). */
  writtenValue: string;
  gated: boolean;
  flags: SetterGateFlags;
  format: OutputFormat;
  query?: (sessionId: string) => Promise<BackgroundTasksQuery>;
  /** Amendment A-3: whether the session's live owner can hold a change back (its lease). */
  ownerCanDefer?: (sessionId: string) => Promise<boolean>;
}): Promise<SetterGateOutcome> {
  if (!params.gated) {
    return { refused: false };
  }
  const waiting = params.flags.whenTasksEnd === true;
  const { refusal, gate } = await evaluateBackgroundTaskGate({
    record: params.record,
    killBackgroundTasks: params.flags.killBackgroundTasks === true || waiting,
    explicitAgentName: params.explicitAgentName,
    verb: "set",
    set: params.set,
    query: params.query,
  });
  if (gate.tasks.length === 0) {
    return { refused: false };
  }
  // A-3: "waits" is promised only where the owner can wait. Asked only with tasks live (and so a
  // live owner), and only where a wait is on offer at all.
  const canDefer =
    params.set.setting !== "outputStyle" ||
    (await (params.ownerCanDefer ?? leaseListsSettingsDefer)(params.record.acpxRecordId));
  return decideWithLiveTasks(params, refusal, gate.tasks, canDefer);
}

/** The gate's outcome once ≥ 1 task is live: refuse (maybe without the wait), wait, or consent. */
function decideWithLiveTasks(
  params: {
    record: SessionRecord;
    explicitAgentName: string | undefined;
    set: GatedSet;
    writtenValue: string;
    flags: SetterGateFlags;
    format: OutputFormat;
  },
  refusal: LiveBackgroundTasksRefusal | undefined,
  tasks: LiveBackgroundTask[],
  canDefer: boolean,
): SetterGateOutcome {
  if (refusal) {
    emitLiveBackgroundTasksRefusal(canDefer ? refusal : withoutWait(refusal), params.format);
    return { refused: true };
  }
  if (params.flags.whenTasksEnd !== true) {
    return {
      refused: false,
      consent: { tasks, slots: consentSlotsFor(params.set, params.writtenValue) },
    };
  }
  if (!canDefer) {
    emitWhenTasksEndUnavailable(
      withoutWait(backgroundTasksRefusalFor(params, tasks)),
      params.format,
    );
    return { refused: true };
  }
  return { refused: false, waitingFor: tasks };
}

async function leaseListsSettingsDefer(sessionId: string): Promise<boolean> {
  return ownerSupportsSettingsDefer(await readQueueOwnerRecord(sessionId).catch(() => undefined));
}

function backgroundTasksRefusalFor(
  params: { record: SessionRecord; explicitAgentName: string | undefined; set: GatedSet },
  tasks: LiveBackgroundTask[],
): LiveBackgroundTasksRefusal {
  return backgroundTasksRefusal({ ...params, verb: "set" }, tasks);
}

/** A-3: an owner that cannot wait is never offered a wait. */
function withoutWait(refusal: LiveBackgroundTasksRefusal): LiveBackgroundTasksRefusal {
  const { whenTasksEndCommand: _dropped, ...rest } = refusal;
  return rest;
}

export const WHEN_TASKS_END_UNAVAILABLE_CODE = "WHEN_TASKS_END_UNAVAILABLE";

const OLDER_OWNER_REASON =
  "this session's agent process is from an older acpx and cannot hold the change until its tasks " +
  "end; it would end them at its next turn";

/**
 * Amendment A-3 — `--when-tasks-end` on an owner whose lease lacks `bind_settings`: exit 7, nothing
 * written. text → stderr block; json → one stdout line; quiet → nothing.
 */
function emitWhenTasksEndUnavailable(
  refusal: LiveBackgroundTasksRefusal,
  format: OutputFormat,
  nowMs: number = Date.now(),
): void {
  const setting = refusal.set?.setting ?? "outputStyle";
  const list = refusal.tasks.map((task) => formatTaskLine(task, nowMs));
  const payload = {
    ok: false,
    code: WHEN_TASKS_END_UNAVAILABLE_CODE,
    error: `refused: ${OLDER_OWNER_REASON}. Live: ${list.join(", ")}. Nothing was changed.`,
    sessionId: refusal.sessionId,
    setting,
    liveBackgroundTasks: refusal.tasks,
    forceFlag: KILL_BACKGROUND_TASKS_FLAG,
    retryCommand: refusal.retryCommand,
  };
  if (!emitJsonResult(format, payload) && format !== "quiet") {
    process.stderr.write(
      [
        `set ${setting}: ${WHEN_TASKS_END_UNAVAILABLE_CODE}: refused: ${OLDER_OWNER_REASON}:`,
        ...list.map((line) => `  - ${line}`),
        "Nothing was changed. To change it now and end these tasks, run:",
        `  ${refusal.retryCommand}`,
        "",
      ].join("\n"),
    );
  }
  process.exitCode = LIVE_BACKGROUND_TASKS_EXIT_CODE;
}

type TaskLike = { taskId?: unknown; toolName?: unknown; taskType?: unknown; description?: unknown };

type ReapLike = {
  measured?: boolean;
  taskProcesses?: number;
  survivors?: number;
  survivorPids?: number[];
  skipped?: string;
};

function asText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function labelOf(task: TaskLike): string {
  const tool = asText(task.toolName, asText(task.taskType, "task"));
  const description = asText(task.description, "");
  return `${tool}${description ? ` "${description}"` : ""} (${asText(task.taskId, "?")})`;
}

function countOf(count: number): string {
  return count === 1 ? "1 live background task" : `${count} live background tasks`;
}

function warnSurvivors(sessionId: string, reap: ReapLike): void {
  if (reap.measured === true && (reap.survivors ?? 0) > 0) {
    process.stderr.write(
      `[acpx] WARNING: ${reap.survivors} process(es) of session ${sessionId} survived SIGKILL: ` +
        `pids ${(reap.survivorPids ?? []).join(", ")}\n`,
    );
  }
}

function reapClause(reap: ReapLike): string {
  return reap.measured === true
    ? `${reap.taskProcesses ?? 0} task processes ended, ${reap.survivors ?? 0} survived`
    : `task processes could not be verified (${reap.skipped ?? "not measured"})`;
}

/** The text-mode stderr summary of a setter's `backgroundTasks`. */
function summaryLine(
  sessionId: string,
  backgroundTasks: Record<string, unknown>,
): string | undefined {
  const tasks = Array.isArray(backgroundTasks.tasks) ? (backgroundTasks.tasks as TaskLike[]) : [];
  const list = tasks.map(labelOf).join(", ");
  const count = countOf(tasks.length);
  if (backgroundTasks.killed === true) {
    const reap = (backgroundTasks.reap ?? {}) as ReapLike;
    return `[acpx] killed ${count} of ${sessionId}: ${list}; ${reapClause(reap)}\n`;
  }
  if (backgroundTasks.appliesAt === "turn-end") {
    return `[acpx] ${sessionId} is in a turn: when it ends, the change is applied and ${count} end: ${list}\n`;
  }
  if (backgroundTasks.appliesAt === "when-tasks-end") {
    return (
      `[acpx] the change waits for ${count} of ${sessionId} to end: ${list}; ` +
      "it applies at the first turn after they have ended\n"
    );
  }
  return undefined;
}

/**
 * The success line's `backgroundTasks` (C2's object, with K2's `appliesAt` / `consentDelivered`
 * INSIDE it), and in text mode the stderr summary. A survivor is loud in every format; a consent the
 * owner could not take is WARNED where it failed (session-control).
 */
export function reportSetterBackgroundTasks(
  sessionId: string,
  owner: Record<string, unknown> | undefined,
  waitingFor: LiveBackgroundTask[] | undefined,
  format: OutputFormat,
): { backgroundTasks?: Record<string, unknown> } {
  const backgroundTasks: Record<string, unknown> | undefined = waitingFor
    ? { queried: true, killed: false, appliesAt: "when-tasks-end", tasks: waitingFor }
    : owner;
  if (!backgroundTasks) {
    return {};
  }
  warnSurvivors(sessionId, (backgroundTasks.reap ?? {}) as ReapLike);
  const line = format === "text" ? summaryLine(sessionId, backgroundTasks) : undefined;
  if (line) {
    process.stderr.write(line);
  }
  return { backgroundTasks };
}
