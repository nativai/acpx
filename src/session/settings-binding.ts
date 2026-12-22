import type { SessionAgentOptions } from "../runtime/engine/session-options.js";
import type { SessionRecord } from "../types.js";
import { normalizeOutputStyle } from "./output-style.js";

/**
 * brick 6e27669f — what a queue owner's shared client is BOUND to: exactly the record fields the
 * eight settings verbs write (`set model`, `set effort`/`reasoning_effort`, `set outputStyle`,
 * `set profile`, `set subscription`, `set auto-failover`, `set auto-subscription`,
 * `set fable-degrade`). The owner compares this before every turn; a difference makes it rebuild
 * its client in place instead of anyone stopping it.
 *
 * ⚠️ A NEW SETTINGS VERB THAT USED TO RECYCLE THE OWNER MUST ADD ITS FIELD HERE — and a row to
 * NA1's verb table in test/settings-rebind.test.ts. Without the field the owner never sees the
 * change: the setter no longer stops it, so the old value is served until the owner happens to exit.
 *
 * Excluded on purpose: `model_source` (the reconnect guard rewrites it, so it would rebind every
 * turn), and every turn-path or non-verb field (`current_model_id`, `config_options`, `served`,
 * breadcrumbs, `floor_hard`).
 */
export function settingsBindingFingerprint(record: SessionRecord): string {
  return JSON.stringify(settingsBindingSlots(record));
}

const BOUND_SESSION_OPTIONS = [
  "model",
  "effort",
  "output_style",
  "profile",
  "subscription",
  "auto_failover",
  "auto_subscription",
  "fable_degrade_ok",
] as const;

const BOUND_DESIRED_CONFIG_OPTIONS = ["effort", "reasoning_effort", "outputStyle"] as const;

type BindingSlots = Array<[slot: string, value: unknown]>;

// ⚠️ brick 7312b7d5 Amendment A-5 — an UNSET output style and "default" are ONE value here, as they are to
// `outputStyleChangePending`. Compared raw, cancelling a waiting style ("default" written over an unset
// slot) read as a change, and the rebuild ended the very task the cancel was meant to keep (row N9).

function settingsBindingSlots(record: SessionRecord): BindingSlots {
  const options = record.acpx?.session_options ?? {};
  const desired = record.acpx?.desired_config_options ?? {};
  const metadata = record.metadata ?? {};
  return [
    ["metadata.principal_id", metadata.principal_id ?? null],
    ["metadata.principal_name", metadata.principal_name ?? null],
    ...BOUND_SESSION_OPTIONS.map((field): [string, unknown] => [
      `session_options.${field}`,
      field === "output_style" ? normalizeOutputStyle(options[field]) : (options[field] ?? null),
    ]),
    ...BOUND_DESIRED_CONFIG_OPTIONS.map((id): [string, unknown] => [
      `desired_config_options.${id}`,
      id === "outputStyle" ? normalizeOutputStyle(desired[id]) : (desired[id] ?? null),
    ]),
  ];
}

// The slots a turn writes from its OWN options (a per-task `prompt --model X` /
// `--reasoning-effort`, or the owner's spawn-time flags): `applyPromptModelIfAdvertised` pins the
// model, the effort application writes both effort slots.
const TURN_OWN_WRITES: ReadonlyArray<readonly [slot: string, option: "model" | "reasoningEffort"]> =
  [
    ["session_options.model", "model"],
    ["session_options.effort", "reasoningEffort"],
    ["desired_config_options.effort", "reasoningEffort"],
  ];

/**
 * brick 6e27669f F1 — the binding after a turn that wrote settings from its own options. The
 * client already serves those values (the turn applied them live), so they are bound: without this
 * the NEXT turn saw "the record moved" and rebound for nothing, killing the session's live
 * background tasks (9df709f4 VERIFICATION F1: one restart per `--model` switch).
 *
 * ⚠️ PER SLOT, AND ONLY WHERE THE RECORD HOLDS EXACTLY THE TURN'S OWN VALUE. A blanket re-baseline
 * at turn end would swallow an outside set that landed mid-turn (an output style, or a set whose
 * turn-in-flight check went stale) — GA2 says that set rebinds the next turn. A slot whose record
 * value differs from the turn's own value is left alone, so that set still rebinds. Rows "F1" in
 * test/settings-rebind.test.ts.
 */
export function bindTurnOwnWrites(
  bound: string,
  record: SessionRecord,
  turnOptions: SessionAgentOptions | undefined,
): string {
  const slots = new Map(JSON.parse(bound) as BindingSlots);
  const now = new Map(settingsBindingSlots(record));
  for (const [slot, option] of TURN_OWN_WRITES) {
    const own = turnOptions?.[option];
    if (own !== undefined && now.get(slot) === own) {
      slots.set(slot, own);
    }
  }
  return JSON.stringify([...slots]);
}

/**
 * brick 7312b7d5 K1 — the slot classes, for an owner that holds ≥ 1 live background task. With 0
 * live tasks every differing slot rebinds at the next turn start, exactly as before.
 *   LIVE     the running process already serves the value once the owner applied it to its own
 *            held session (`set model` on the same route, `set effort`/`reasoning_effort`).
 *   NO-BIND  read by no client code — failover reads the record — so binding it needs no rebuild.
 *   ACCOUNT  a new CLAUDE_CONFIG_DIR: a new process, and it cannot wait (D6).
 *   STYLE    output style: a new process; it may wait (D7).
 *   WAITS    the principal: never gated, never killed; binds with the next rebuild (K3.3).
 * A model ROUTE change (native ↔ OpenRouter) is GATED like STYLE; `modelRouteChanged` decides it.
 */
export type SettingsSlotClass = "live" | "no-bind" | "account" | "style" | "waits";

const SLOT_CLASSES: Readonly<Record<string, SettingsSlotClass>> = {
  "metadata.principal_id": "waits",
  "metadata.principal_name": "waits",
  "session_options.model": "live",
  "session_options.effort": "live",
  "session_options.output_style": "style",
  "session_options.profile": "account",
  "session_options.subscription": "account",
  "session_options.auto_failover": "no-bind",
  "session_options.auto_subscription": "no-bind",
  "session_options.fable_degrade_ok": "no-bind",
  "desired_config_options.effort": "live",
  "desired_config_options.reasoning_effort": "live",
  "desired_config_options.outputStyle": "style",
};

export const MODEL_SLOT = "session_options.model";

/** The class of a binding slot. ⚠️ A slot added to the fingerprint without a class here throws. */
export function settingsSlotClass(slot: string): SettingsSlotClass {
  const slotClass = SLOT_CLASSES[slot];
  if (slotClass === undefined) {
    throw new Error(`settings slot ${slot} has no class (brick 7312b7d5 K1)`);
  }
  return slotClass;
}

/** The record's value per slot (the fingerprint's own reading). */
export function settingsBindingValues(record: SessionRecord): Map<string, unknown> {
  return new Map(settingsBindingSlots(record));
}

/** The slots whose record value differs from the binding `bound`, in fingerprint order. */
export function differingSlots(bound: string, record: SessionRecord): string[] {
  const slots = new Map(JSON.parse(bound) as BindingSlots);
  return settingsBindingSlots(record)
    .filter(([slot, value]) => !Object.is(slots.get(slot), value))
    .map(([slot]) => slot);
}

/** The bound value of one slot. */
export function boundSlotValue(bound: string, slot: string): unknown {
  return new Map(JSON.parse(bound) as BindingSlots).get(slot);
}

/**
 * K3.1 step 1, THE FOLD — binds, without a rebuild, every slot whose change the live process does
 * not need a new client for:
 *   - NO-BIND slots, always (their record value);
 *   - LIVE slots the owner applied to its own held session since the last bind (`applied`, the
 *     owner's in-memory memo), PER SLOT and ONLY where the record holds exactly that value — F1's
 *     `bindTurnOwnWrites` rule, so an outside set that landed after the apply stays pending;
 *   - the model only when its route class is unchanged (`modelRouteChanged` false): a route change
 *     needs a new process however it was applied.
 * Returns the new binding; whatever still differs afterwards needs a rebuild (or waits).
 */
export function foldSettingsBinding(params: {
  bound: string;
  record: SessionRecord;
  applied: ReadonlyMap<string, unknown>;
  modelRouteChanged: boolean;
}): string {
  const slots = new Map(JSON.parse(params.bound) as BindingSlots);
  for (const [slot, value] of settingsBindingSlots(params.record)) {
    if (!Object.is(slots.get(slot), value) && foldsWithoutRebuild(slot, value, params)) {
      slots.set(slot, value);
    }
  }
  return JSON.stringify([...slots]);
}

function foldsWithoutRebuild(
  slot: string,
  value: unknown,
  params: { applied: ReadonlyMap<string, unknown>; modelRouteChanged: boolean },
): boolean {
  const slotClass = settingsSlotClass(slot);
  if (slotClass === "no-bind") {
    return true;
  }
  if (slotClass !== "live" || (slot === MODEL_SLOT && params.modelRouteChanged)) {
    return false;
  }
  return params.applied.has(slot) && Object.is(params.applied.get(slot), value);
}

/**
 * K1 route class — the bound and the requested model differ in "this spawn must serve it through
 * the OpenRouter shim" (`resolveOpenRouterRouteModel(...) !== undefined`, the spawn's own decider).
 * `isRouted` is injected so the session layer stays free of the routing module.
 */
export async function modelRouteDiffers(
  from: unknown,
  to: unknown,
  isRouted: (model: string | undefined) => Promise<boolean>,
): Promise<boolean> {
  const asModel = (value: unknown) => (typeof value === "string" ? value : undefined);
  if (Object.is(from, to)) {
    return false;
  }
  return (await isRouted(asModel(from))) !== (await isRouted(asModel(to)));
}

const SETTINGS_FLAG_KEYS = [
  "model",
  "modelSource",
  "reasoningEffort",
  "outputStyle",
  "profile",
  "subscription",
  "autoFailover",
  "autoSubscription",
  "fableDegradeOk",
] as const satisfies ReadonlyArray<keyof SessionAgentOptions>;

/**
 * The owner's spawn-time options without the settings the verbs own. Those flags are PREFERRED
 * over the record at every merge, so once a verb has changed the record they would win it back;
 * dropped, the record wins — as it does for an owner spawned by a flagless prompt.
 */
export function withoutSettingsFlags(
  options: SessionAgentOptions | undefined,
): SessionAgentOptions | undefined {
  if (!options) {
    return undefined;
  }
  const kept: SessionAgentOptions = { ...options };
  for (const key of SETTINGS_FLAG_KEYS) {
    delete kept[key];
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}
