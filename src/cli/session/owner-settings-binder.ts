import { publicReap, type ReapReport } from "../../process-tree-reap.js";
import { armBackgroundTaskNotice } from "../../session/background-task-notices.js";
import { mirrorAcpxEventToMessages } from "../../session/persist-terminal-error.js";
import {
  boundSlotValue,
  differingSlots,
  foldSettingsBinding,
  MODEL_SLOT,
  modelRouteDiffers,
  settingsBindingFingerprint,
  settingsBindingValues,
  settingsSlotClass,
} from "../../session/settings-binding.js";
import type { SessionAcpxEvent, SessionRecord } from "../../types.js";
import {
  KILL_BACKGROUND_TASKS_FLAG,
  setterRetryCommand,
  type GatedSetting,
} from "../background-task-gate.js";
import type { BindSettingsConsent } from "../queue/messages.js";
import type { LiveBackgroundTask } from "./background-task-tracker.js";

/**
 * brick 7312b7d5 K3 — what an owner's shared client is bound to, and the guarantee AT THE KILL
 * POINT: with ≥ 1 live background task the owner rebuilds (and so ends them) only for a change that
 * needs a new process AND either carries a person's consent covering every live task, or moves the
 * account (D6). Everything else is bound without a rebuild (the fold) or waits, loudly.
 *
 * ⚠️ THE DEFAULT AT THE KILL POINT IS TO DEFER. A task that started after the setter's gate read the
 * task set is not covered by that consent, and must survive (N3). Do not "simplify" the consent
 * check to "a consent exists": that is exactly the race K3.1 exists to close (row T5).
 */
export type SettingsBindingCheck = "bound" | "folded" | "rebind";

export type OwnerSettingsBinder = {
  /** The binding fingerprint (settings-binding.ts). */
  bound(): string;
  setBound(fingerprint: string): void;
  /** K3.1 memo: a LIVE slot the owner applied to its own held session. */
  noteLiveApplied(slot: string, value: unknown): void;
  /** K3.2: a person's consent, kept in memory only. A newer consent replaces an older one. */
  setConsent(consent: BindSettingsConsent): void;
  hasConsent(): boolean;
  consent(): BindSettingsConsent | undefined;
  /** A consented bind that rebuilt nothing (already bound, folded, or deferred) ends its consent. */
  clearConsent(): void;
  /** K3.1, run at every pre-turn check and every consented bind. */
  check(record: SessionRecord): Promise<SettingsBindingCheck>;
  /** After a successful rebuild: the new binding; returns the consent it consumed. */
  rebuilt(record: SessionRecord): BindSettingsConsent | undefined;
};

export function createOwnerSettingsBinder(deps: {
  sessionId: string;
  initialRecord: SessionRecord;
  liveTasks: () => LiveBackgroundTask[];
  /** `resolveOpenRouterRouteModel(...) !== undefined` for this session's agent command. */
  isRouted: (model: string | undefined) => Promise<boolean>;
}): OwnerSettingsBinder {
  let bound = settingsBindingFingerprint(deps.initialRecord);
  const applied = new Map<string, unknown>();
  let consent: BindSettingsConsent | undefined;
  let lastDeferral: string | undefined;

  const consentCovers = (
    record: SessionRecord,
    left: string[],
    tasks: LiveBackgroundTask[],
  ): boolean => {
    if (!consent) {
      return false;
    }
    const ids = new Set(consent.taskIds);
    if (!tasks.every((task) => ids.has(task.taskId))) {
      return false;
    }
    const values = settingsBindingValues(record);
    const slots = consent.slots;
    return left
      .filter((slot) => settingsSlotClass(slot) === "style" || slot === MODEL_SLOT)
      .every((slot) => Object.hasOwn(slots, slot) && Object.is(slots[slot], values.get(slot)));
  };

  return {
    bound: () => bound,
    setBound: (fingerprint) => {
      bound = fingerprint;
    },
    noteLiveApplied: (slot, value) => {
      applied.set(slot, value);
    },
    setConsent: (next) => {
      consent = next;
    },
    hasConsent: () => consent !== undefined,
    consent: () => consent,
    clearConsent: () => {
      consent = undefined;
    },
    check: async (record) => {
      if (settingsBindingFingerprint(record) === bound) {
        return "bound";
      }
      const tasks = deps.liveTasks();
      if (tasks.length === 0) {
        return "rebind"; // K1: with 0 live tasks nothing changes
      }
      const modelRouteChanged = await modelRouteDiffers(
        boundSlotValue(bound, MODEL_SLOT),
        settingsBindingValues(record).get(MODEL_SLOT),
        deps.isRouted,
      );
      const before = differingSlots(bound, record);
      bound = foldSettingsBinding({ bound, record, applied, modelRouteChanged });
      const left = differingSlots(bound, record);
      logFold(deps.sessionId, before, left, tasks.length);
      if (left.length === 0) {
        lastDeferral = undefined;
        return "folded";
      }
      if (needsRebuildNow(left, consentCovers(record, left, tasks))) {
        return "rebind";
      }
      reportDeferral({ sessionId: deps.sessionId, record, left, tasks, bound, consent });
      const key = deferralKey(record, left, tasks);
      if (key !== lastDeferral) {
        lastDeferral = key;
        await writePendingEvent(deps.sessionId, record, left, tasks);
      }
      return "folded";
    },
    rebuilt: (record) => {
      bound = settingsBindingFingerprint(record);
      applied.clear();
      lastDeferral = undefined;
      const used = consent;
      consent = undefined;
      return used;
    },
  };
}

function logFold(sessionId: string, before: string[], left: string[], liveTasks: number): void {
  const folded = before.filter((slot) => !left.includes(slot));
  if (folded.length > 0) {
    process.stderr.write(
      `[acpx] queue owner bound session ${sessionId} without a rebuild ` +
        `(slots=${folded.join(",")}); ${liveTasks} live background task(s) kept\n`,
    );
  }
}

/**
 * K3.1 steps 3–4: an account slot rebuilds now (D6); a principal alone always waits; anything else
 * rebuilds only under a consent that covers it.
 */
function needsRebuildNow(left: string[], covered: boolean): boolean {
  if (left.some((slot) => settingsSlotClass(slot) === "account")) {
    return true;
  }
  return covered && !left.every((slot) => settingsSlotClass(slot) === "waits");
}

/** A deferral writes its `setting_pending` entry when it starts and when its blocking set changes. */
function deferralKey(record: SessionRecord, left: string[], tasks: LiveBackgroundTask[]): string {
  const values = settingsBindingValues(record);
  return JSON.stringify([
    left,
    left.map((slot) => values.get(slot)),
    tasks.map((task) => task.taskId),
  ]);
}

type PendingSetting = { setting: string; label: string; slot: string };

/** The setting a deferral holds back, for the person-facing lines: the first non-principal slot. */
function pendingSetting(left: string[]): PendingSetting | undefined {
  const slot = left.find((candidate) => settingsSlotClass(candidate) !== "waits");
  if (!slot) {
    return undefined;
  }
  if (settingsSlotClass(slot) === "style") {
    return { setting: "outputStyle", label: "output style", slot: "session_options.output_style" };
  }
  if (slot === MODEL_SLOT) {
    return { setting: "model", label: "model", slot };
  }
  const name = slot.slice(slot.indexOf(".") + 1);
  return { setting: name, label: name.replace("_", " "), slot };
}

function taskPhrase(task: {
  toolName?: string;
  taskType: string;
  description: string;
  taskId: string;
}) {
  const tool = task.toolName ?? task.taskType;
  return `${tool}${task.description ? ` "${task.description}"` : ""} (task ${task.taskId})`;
}

const GATED: ReadonlySet<string> = new Set<GatedSetting>(["outputStyle", "model"]);

function reportDeferral(params: {
  sessionId: string;
  record: SessionRecord;
  left: string[];
  tasks: LiveBackgroundTask[];
  bound: string;
  consent: BindSettingsConsent | undefined;
}): void {
  const covered = new Set(params.consent?.taskIds ?? []);
  const uncovered = params.tasks.filter((task) => !covered.has(task.taskId));
  process.stderr.write(
    `[acpx] queue owner deferred rebinding session ${params.sessionId} (slots=${params.left.join(",")}): ` +
      `${uncovered.length} live background task(s) not covered by a consent ` +
      `(${uncovered.map((task) => task.taskId).join(",") || "the consent's values differ"}); ` +
      "this turn runs on the current client\n",
  );
  const pending = pendingSetting(params.left);
  if (!pending) {
    return; // a principal wait: nothing ends, nothing to tell the agent (K5-2)
  }
  const value = settingsBindingValues(params.record).get(pending.slot);
  const running = runningValue(pending, params.record, params.bound);
  const applyNow = applyNowClause(pending, value, params.sessionId);
  armBackgroundTaskNotice(
    params.sessionId,
    `⟦SETTING-PENDING⟧ ${pending.label} ${JSON.stringify(value)} waits for ` +
      `${params.tasks.map(taskPhrase).join(", ")} to end; this turn runs with ` +
      `${JSON.stringify(running ?? "default")}.${applyNow}`,
  );
}

/** What this turn runs with while the change waits: for a style, the one the query was built with. */
function runningValue(pending: PendingSetting, record: SessionRecord, bound: string): unknown {
  const boundValue = boundSlotValue(bound, pending.slot);
  return pending.setting === "outputStyle"
    ? (record.acpx?.applied_output_style ?? boundValue)
    : boundValue;
}

function applyNowClause(pending: PendingSetting, value: unknown, sessionId: string): string {
  if (!GATED.has(pending.setting) || typeof value !== "string") {
    return "";
  }
  const command = setterRetryCommand(
    { setting: pending.setting as GatedSetting, value },
    sessionId,
    undefined,
    KILL_BACKGROUND_TASKS_FLAG,
  );
  return ` Apply now: ${command}`;
}

async function writePendingEvent(
  sessionId: string,
  record: SessionRecord,
  left: string[],
  tasks: LiveBackgroundTask[],
): Promise<void> {
  const pending = pendingSetting(left);
  if (!pending) {
    return;
  }
  const value = settingsBindingValues(record).get(pending.slot);
  await mirrorAcpxEventToMessages(sessionId, {
    kind: "setting_pending",
    reason: "background-tasks-live",
    at: new Date().toISOString(),
    summary:
      `The ${pending.label} change to ${JSON.stringify(value)} waits for ` +
      `${tasks.length === 1 ? "1 background task" : `${tasks.length} background tasks`} to end.`,
    tasks: tasks.map((task) => eventTask(task, false)),
    setting: pending.setting,
    value,
    waiting_for: tasks.map((task) => task.taskId),
  });
}

function eventTask(
  task: LiveBackgroundTask,
  consented: boolean,
): SessionAcpxEvent["tasks"][number] {
  return {
    task_id: task.taskId,
    task_type: task.taskType,
    ...(task.toolName ? { tool_name: task.toolName } : {}),
    description: task.description,
    consented,
  };
}

function eventReap(reap: ReapReport): NonNullable<SessionAcpxEvent["reap"]> {
  const summary = publicReap(reap);
  return {
    measured: summary.measured,
    task_processes: summary.taskProcesses,
    survivors: summary.survivors,
    survivor_pids: summary.survivorPids,
    ...(summary.skipped ? { skipped: summary.skipped } : {}),
  };
}

/** K5-2 kill reasons. `selection` cannot meet a live task (proactive selection defers). */
export type BackgroundTasksEndedReason =
  | "setting-consented"
  | "lock-switch"
  | "selection"
  | "failover"
  | "fable-degrade"
  | "lock-blocked"
  | "agent-command-refused";

type PhraseInput = { from: string; to: string; setting: string };

const ENDED_PHRASES: Readonly<
  Record<BackgroundTasksEndedReason, (input: PhraseInput) => { summary: string; agent: string }>
> = {
  "setting-consented": ({ setting }) => ({
    summary: `This session's ${setting} changed, and a person confirmed ending its background tasks.`,
    agent: `${setting} changed, confirmed by a person`,
  }),
  "lock-switch": ({ from, to }) => ({
    summary: `The session moved from ${from} to ${to} because ${from} is locked.`,
    agent: `the subscription ${from} is locked; the session moved to ${to}`,
  }),
  selection: ({ from, to }) => ({
    summary: `The session moved from ${from} to ${to} (subscription selection).`,
    agent: `the session moved from ${from} to ${to}`,
  }),
  failover: ({ from, to }) => ({
    summary: `The session moved from ${from} to ${to} after ${from} hit its limit.`,
    agent: `${from} hit its limit; the session moved to ${to}`,
  }),
  "fable-degrade": ({ from, to }) => ({
    summary: `The session's model moved from ${from} to ${to}: the Fable share is exhausted on every subscription.`,
    agent: `the model moved from ${from} to ${to}`,
  }),
  "lock-blocked": () => ({
    summary: "The session's subscription is locked, so acpx restarted its agent.",
    agent: "the subscription is locked",
  }),
  "agent-command-refused": () => ({
    summary: "The session's agent command was refused, so acpx restarted its agent.",
    agent: "the agent command was refused",
  }),
};

function endedPhrases(params: {
  reason: BackgroundTasksEndedReason;
  from?: string;
  to?: string;
  setting?: string;
}): { summary: string; agent: string } {
  return ENDED_PHRASES[params.reason]({
    from: params.from ?? "?",
    to: params.to ?? "?",
    setting: params.setting ?? "settings",
  });
}

/**
 * K5 — every kill outside the caller's own output is loud: owner.log (the caller's existing lines),
 * the `acpx_event` entry in the messages log (UI and spawner), and — when this owner survives the
 * kill — the reason at the top of the agent's next turn. Call BEFORE the chip-clearing empty
 * `_claude/backgroundTasks` line, so the entry precedes it.
 */
export async function reportBackgroundTasksEnded(params: {
  sessionId: string;
  reason: BackgroundTasksEndedReason;
  tasks: LiveBackgroundTask[];
  consentedTaskIds?: readonly string[];
  reap?: ReapReport;
  from?: string;
  to?: string;
  setting?: string;
  ownerSurvives: boolean;
}): Promise<void> {
  if (params.tasks.length === 0) {
    return;
  }
  const consented = new Set(params.consentedTaskIds ?? []);
  const { summary, agent } = endedPhrases(params);
  process.stderr.write(
    `[acpx] queue owner ended ${params.tasks.length} live background task(s) of session ` +
      `${params.sessionId} (reason=${params.reason}): ` +
      `${params.tasks.map((task) => `${task.taskId}${consented.has(task.taskId) ? "" : " (not consented)"}`).join(", ")}\n`,
  );
  await mirrorAcpxEventToMessages(params.sessionId, {
    kind: "background_tasks_ended",
    reason: params.reason,
    at: new Date().toISOString(),
    summary,
    ...(params.from !== undefined ? { from: params.from } : {}),
    ...(params.to !== undefined ? { to: params.to } : {}),
    tasks: params.tasks.map((task) => eventTask(task, consented.has(task.taskId))),
    ...(params.reap ? { reap: eventReap(params.reap) } : {}),
  });
  if (params.ownerSurvives) {
    const count = params.tasks.length;
    armBackgroundTaskNotice(
      params.sessionId,
      `⟦BACKGROUND-TASKS-ENDED⟧ acpx ended ${count} of this session's background ` +
        `task${count === 1 ? "" : "s"} (${agent}): ${params.tasks.map(taskPhrase).join(", ")}. ` +
        "Restart any you still need.",
    );
  }
}

/** The person-facing name of what a settings rebuild changed (the consent's, else the slots'). */
export function changedSettingLabel(
  consent: BindSettingsConsent | undefined,
  bound: string,
  record: SessionRecord,
): string | undefined {
  const slots = consent ? Object.keys(consent.slots) : differingSlots(bound, record);
  return pendingSetting(slots)?.label;
}
