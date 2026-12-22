import { formatErrorMessage } from "../../acp/error-normalization.js";
import { publicReap, type ReapReport } from "../../process-tree-reap.js";
import {
  armBackgroundTaskNotice,
  dropSettingPendingNotice,
  SETTING_PENDING_MARK,
} from "../../session/background-task-notices.js";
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
 * needs a new process AND either carries a caller's consent covering every live task, or moves the
 * account (D6). Everything else is bound without a rebuild (the fold) or waits, loudly.
 *
 * ⚠️ THE DEFAULT AT THE KILL POINT IS TO DEFER. A task that started after the setter's gate read the
 * task set is not covered by that consent, and must survive (N3). Do not "simplify" the consent
 * check to "a consent exists": that is exactly the race K3.1 exists to close (row T5).
 */
export type SettingsBindingCheck = "bound" | "folded" | "rebind";

/**
 * Amendment A-4 — a LIVE setting the owner applies to its OWN held session, with the calls the idle
 * set path uses. Resolves false when there is no held session to apply it to; throws when the
 * adapter refuses it.
 */
export type LiveSetting =
  | { kind: "model"; value: string }
  | { kind: "effort"; configId: "effort" | "reasoning_effort"; value: string };
export type ApplyLiveSetting = (setting: LiveSetting) => Promise<boolean>;

export type OwnerSettingsBinder = {
  /** The binding fingerprint (settings-binding.ts). */
  bound(): string;
  setBound(fingerprint: string): void;
  /** K3.1 memo: a LIVE slot the owner applied to its own held session. */
  noteLiveApplied(slot: string, value: unknown): void;
  /** K3.2: a caller's consent (`--kill-background-tasks`), kept in memory only. A newer consent replaces an older one. */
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
  applyLive: ApplyLiveSetting;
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
    const named = left.filter((slot) => settingsSlotClass(slot) === "style" || slot === MODEL_SLOT);
    return (
      named.length > 0 &&
      named.every((slot) => Object.hasOwn(slots, slot) && Object.is(slots[slot], values.get(slot)))
    );
  };
  const mustRebuild = (
    record: SessionRecord,
    left: string[],
    tasks: LiveBackgroundTask[],
  ): boolean => needsRebuildNow(left, consentCovers(record, left, tasks));

  /**
   * Amendment A-4 — serve the LIVE changes nobody applied yet: a model or effort set MID-TURN (brick
   * e18c10a3) is only on the record. ⚠️ Do not let such a slot fall through to the deferral: behind a
   * persistent Monitor it would wait forever, and the agent's own set would never be served (row N6).
   * The model goes first: applying one can clamp the adapter's effort, so the record's effort is sent
   * after ANY model move, changed or not. A failed apply leaves its slot differing, and it defers.
   */
  const applyLiveChanges = async (
    record: SessionRecord,
    left: string[],
    modelMoved: boolean,
  ): Promise<void> => {
    for (const change of liveChanges(record, left, modelMoved)) {
      if (await tryApplyLive(deps, change.setting)) {
        for (const slot of change.slots) {
          applied.set(slot, change.setting.value);
        }
      }
    }
  };

  const decide = async (record: SessionRecord): Promise<SettingsBindingCheck> => {
    dropSettingPendingNotice(deps.sessionId);
    if (settingsBindingFingerprint(record) === bound) {
      lastDeferral = undefined; // a cancelled wait is over; the same change again is a new one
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
    const fold = (): string[] => {
      bound = foldSettingsBinding({ bound, record, applied, modelRouteChanged });
      return differingSlots(bound, record);
    };
    const before = differingSlots(bound, record);
    const unapplied = fold();
    // A rebuild that must happen anyway serves the live slots too: decide it before applying them.
    const needProcess = unapplied.filter(
      (slot) => settingsSlotClass(slot) !== "live" || (slot === MODEL_SLOT && modelRouteChanged),
    );
    if (mustRebuild(record, needProcess, tasks)) {
      return "rebind";
    }
    await applyLiveChanges(
      record,
      unapplied.filter((slot) => !needProcess.includes(slot)),
      before.includes(MODEL_SLOT) && !modelRouteChanged,
    );
    const left = fold();
    logFold(deps.sessionId, before, left, tasks.length);
    if (left.length === 0) {
      lastDeferral = undefined;
      return "folded";
    }
    if (mustRebuild(record, left, tasks)) {
      return "rebind"; // a model the live process refused, under a consent that names it
    }
    reportDeferral({ sessionId: deps.sessionId, record, left, tasks, bound, consent });
    const key = deferralKey(record, left, tasks);
    if (key !== lastDeferral) {
      lastDeferral = key;
      await writePendingEvent(deps.sessionId, record, left, tasks);
    }
    return "folded";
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
      try {
        return await decide(record);
      } finally {
        // ⚠️ The memo says what was applied SINCE THE LAST CHECK, no longer. Kept, it would vouch for a
        // value the process has since left (a one-turn `--model`), and a mid-turn set back to it would
        // fold without ever being sent (row "A-4 unit").
        applied.clear();
      }
    },
    rebuilt: (record) => {
      dropSettingPendingNotice(deps.sessionId);
      bound = settingsBindingFingerprint(record);
      applied.clear();
      lastDeferral = undefined;
      const used = consent;
      consent = undefined;
      return used;
    },
  };
}

/** The slots one `set_config_option` binds (`setDesiredConfigOption` writes both for `effort`). */
const EFFORT_SLOTS = [
  { configId: "effort", slots: ["desired_config_options.effort", "session_options.effort"] },
  { configId: "reasoning_effort", slots: ["desired_config_options.reasoning_effort"] },
] as const;

type LiveChange = { setting: LiveSetting; slots: string[] };

/** What to send to the held session, in order: model, then effort (Amendment A-4). */
function liveChanges(record: SessionRecord, left: string[], modelMoved: boolean): LiveChange[] {
  const values = settingsBindingValues(record);
  const model = values.get(MODEL_SLOT);
  const changes: LiveChange[] = [];
  if (left.includes(MODEL_SLOT) && typeof model === "string") {
    changes.push({ setting: { kind: "model", value: model }, slots: [MODEL_SLOT] });
  }
  for (const effort of EFFORT_SLOTS) {
    const value = values.get(effort.slots[0]);
    if (
      typeof value === "string" &&
      (modelMoved || effort.slots.some((slot) => left.includes(slot)))
    ) {
      changes.push({
        setting: { kind: "effort", configId: effort.configId, value },
        slots: [...effort.slots],
      });
    }
  }
  return changes;
}

async function tryApplyLive(
  deps: { sessionId: string; applyLive: ApplyLiveSetting },
  setting: LiveSetting,
): Promise<boolean> {
  let failure = "the owner holds no live session";
  try {
    if (await deps.applyLive(setting)) {
      return true;
    }
  } catch (error) {
    failure = formatErrorMessage(error);
  }
  process.stderr.write(
    `[acpx] queue owner could not apply ${setting.kind} ${JSON.stringify(setting.value)} to the live ` +
      `session ${deps.sessionId}: ${failure}\n`,
  );
  return false;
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
  return slot === undefined ? undefined : slotSetting(slot);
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
    `${SETTING_PENDING_MARK} ${pending.label} ${JSON.stringify(value)} waits for ` +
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
  | "setting-changed"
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
  // ⚠️ NEVER "a person" (Amendment A-2): acpx cannot know who passed --kill-background-tasks — an
  // agent may (TE R6). And a rebuild that ended a task outside the consent is `setting-changed`.
  "setting-consented": ({ setting }) => ({
    summary: `This session's ${setting} changed with confirmation, which ended its background tasks.`,
    agent: `${setting} changed, with confirmation`,
  }),
  "setting-changed": ({ setting }) => ({
    summary: `This session's ${setting} changed without a confirmation covering these background tasks, which ended them.`,
    agent: `${setting} changed without a confirmation covering these tasks`,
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
/** The entry's optional fields: the account/model ends, the reap, and the forcing setting (A-2). */
function endedEventDetails(params: {
  from?: string;
  to?: string;
  reap?: ReapReport;
  setting?: ForcingSetting;
}): Partial<SessionAcpxEvent> {
  return {
    ...(params.from !== undefined ? { from: params.from } : {}),
    ...(params.to !== undefined ? { to: params.to } : {}),
    ...(params.reap ? { reap: eventReap(params.reap) } : {}),
    ...(params.setting ? { setting: params.setting.setting, value: params.setting.value } : {}),
  };
}

export async function reportBackgroundTasksEnded(params: {
  sessionId: string;
  reason: BackgroundTasksEndedReason;
  tasks: LiveBackgroundTask[];
  consentedTaskIds?: readonly string[];
  reap?: ReapReport;
  from?: string;
  to?: string;
  /** The setting that FORCED a settings rebuild ({@link forcingSetting}). */
  setting?: ForcingSetting;
  ownerSurvives: boolean;
}): Promise<void> {
  if (params.tasks.length === 0) {
    return;
  }
  const consented = new Set(params.consentedTaskIds ?? []);
  const { summary, agent } = endedPhrases({ ...params, setting: params.setting?.label });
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
    ...endedEventDetails(params),
    tasks: params.tasks.map((task) => eventTask(task, consented.has(task.taskId))),
  });
  if (params.ownerSurvives) {
    const count = params.tasks.length;
    armBackgroundTaskNotice(
      params.sessionId,
      `⟦BACKGROUND-TASKS-ENDED⟧ acpx ended ${count} of this session's background ` +
        `tasks (${agent}): ${params.tasks.map(taskPhrase).join(", ")}. ` +
        "Restart any you still need.",
    );
  }
}

export type ForcingSetting = { setting: string; label: string; value: unknown };

/** A slot's setting name and person-facing label (a style's two slots are one setting). */
function slotSetting(slot: string): { setting: string; label: string; slot: string } {
  if (settingsSlotClass(slot) === "style") {
    return { setting: "outputStyle", label: "output style", slot: "session_options.output_style" };
  }
  if (slot === MODEL_SLOT) {
    return { setting: "model", label: "model", slot };
  }
  const name = slot.slice(slot.indexOf(".") + 1);
  return { setting: name, label: name.replaceAll("_", " "), slot };
}

/**
 * Amendment A-2 — the setting a settings rebuild is NAMED after is the slot that FORCED it: an account
 * slot (profile/subscription) before output style, before the model. Never "the first differing slot":
 * an account rebind with a style also pending was reported as a style change (TE F-1).
 */
export function forcingSetting(bound: string, record: SessionRecord): ForcingSetting | undefined {
  const left = differingSlots(bound, record);
  const slot =
    left.find((candidate) => settingsSlotClass(candidate) === "account") ??
    left.find((candidate) => settingsSlotClass(candidate) === "style") ??
    left.find((candidate) => candidate === MODEL_SLOT) ??
    left.find((candidate) => settingsSlotClass(candidate) !== "waits") ??
    left[0];
  if (slot === undefined) {
    return undefined;
  }
  const named = slotSetting(slot);
  return {
    setting: named.setting,
    label: named.label,
    value: settingsBindingValues(record).get(named.slot),
  };
}

/** Amendment A-2 — `setting-consented` only when EVERY ended task was in the consent. */
export function settingsKillReason(
  tasks: readonly LiveBackgroundTask[],
  consent: BindSettingsConsent | undefined,
): "setting-consented" | "setting-changed" {
  const ids = new Set(consent?.taskIds ?? []);
  return consent && tasks.every((task) => ids.has(task.taskId))
    ? "setting-consented"
    : "setting-changed";
}
