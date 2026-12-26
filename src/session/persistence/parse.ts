import { damagedSleepingPlan, parseSleepingPlan } from "../../pod/create-plan.js";
import { parseRecordPidIdentity } from "../../process-identity.js";
import type {
  SessionAcpxState,
  SessionEventLog,
  SessionMessagesLogState,
  SessionRecord,
  SessionConversation,
  SubagentRef,
} from "../../types.js";
import { SESSION_RECORD_SCHEMA, UNKNOWN_TOP_LEVEL_FIELDS } from "../../types.js";
import { defaultSessionEventLog } from "../event-log.js";
import { parseForkCompaction } from "../fork-compaction.js";
import { normalizeSessionOwnerOptions } from "../owner-options.js";
import { normalizeRuntimeSessionId } from "../runtime-session-id.js";
import { rememberSessionDurableOptionsBaseline } from "./durable-options-merge.js";
import { rememberSessionMetadataBaseline } from "./metadata-merge.js";
import { rememberSessionModelBaseline } from "./model-merge.js";
import { parseRecordPersistFailure } from "./persist-failure.js";
import { parseSeatFieldsFromPersistedRecord } from "./seat-fields.js";
import { parsePersistedActor } from "./template-actor.js";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function hasOwn(source: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseTokenUsage(
  raw: unknown,
): SessionConversation["cumulative_token_usage"] | null | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  const record = asRecord(raw);
  if (!record) {
    return null;
  }

  const usage: SessionConversation["cumulative_token_usage"] = {};
  const fields: Array<keyof SessionConversation["cumulative_token_usage"]> = [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ];

  for (const field of fields) {
    const value = record[field];
    if (value === undefined) {
      continue;
    }
    if (!isNonNegativeFiniteNumber(value)) {
      return null;
    }
    usage[field] = value;
  }

  return usage;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" && value >= 0;
}

function parseRequestTokenUsage(
  raw: unknown,
): SessionConversation["request_token_usage"] | null | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }

  const record = asRecord(raw);
  if (!record) {
    return null;
  }

  const usage: SessionConversation["request_token_usage"] = {};
  for (const [key, value] of Object.entries(record)) {
    const parsed = parseTokenUsage(value);
    if (parsed == null) {
      return null;
    }
    usage[key] = parsed;
  }

  return usage;
}

function isSessionMessageImage(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record || typeof record.source !== "string") {
    return false;
  }

  if (record.size === undefined || record.size === null) {
    return true;
  }

  const size = asRecord(record.size);
  return !!size && isFiniteNumber(size.width) && isFiniteNumber(size.height);
}

function isSessionMessageAudio(raw: unknown): boolean {
  const record = asRecord(raw);
  return !!record && typeof record.source === "string" && typeof record.mime_type === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUserContent(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record) {
    return false;
  }

  if (typeof record.Text === "string") {
    return true;
  }

  if (record.Mention !== undefined) {
    const mention = asRecord(record.Mention);
    return !!mention && typeof mention.uri === "string" && typeof mention.content === "string";
  }

  if (record.Image !== undefined) {
    return isSessionMessageImage(record.Image);
  }

  if (record.Audio !== undefined) {
    return isSessionMessageAudio(record.Audio);
  }

  return false;
}

function isToolUse(raw: unknown): boolean {
  const record = asRecord(raw);
  return (
    !!record &&
    hasStringFields(record, ["id", "name", "raw_input"]) &&
    hasOwn(record, "input") &&
    typeof record.is_input_complete === "boolean" &&
    isOptionalString(record.thought_signature)
  );
}

function hasStringFields(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => typeof record[key] === "string");
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isToolResultContent(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record) {
    return false;
  }

  if (typeof record.Text === "string") {
    return true;
  }

  if (record.Image !== undefined) {
    return isSessionMessageImage(record.Image);
  }

  return false;
}

function isToolResult(raw: unknown): boolean {
  const record = asRecord(raw);
  return (
    !!record &&
    typeof record.tool_use_id === "string" &&
    typeof record.tool_name === "string" &&
    typeof record.is_error === "boolean" &&
    isToolResultContent(record.content)
  );
}

function isAgentContent(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record) {
    return false;
  }

  if (typeof record.Text === "string") {
    return true;
  }

  if (record.Thinking !== undefined) {
    return isThinkingContent(record.Thinking);
  }

  if (typeof record.RedactedThinking === "string") {
    return true;
  }

  if (record.ToolUse !== undefined) {
    return isToolUse(record.ToolUse);
  }

  return false;
}

function isThinkingContent(raw: unknown): boolean {
  const thinking = asRecord(raw);
  return !!thinking && typeof thinking.text === "string" && isOptionalString(thinking.signature);
}

function isUserMessage(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record || record.User === undefined) {
    return false;
  }

  const user = asRecord(record.User);
  return (
    !!user &&
    typeof user.id === "string" &&
    Array.isArray(user.content) &&
    user.content.every((entry) => isUserContent(entry))
  );
}

function isAgentMessage(raw: unknown): boolean {
  const record = asRecord(raw);
  if (!record || record.Agent === undefined) {
    return false;
  }

  const agent = asRecord(record.Agent);
  if (!agent || !Array.isArray(agent.content) || !agent.content.every(isAgentContent)) {
    return false;
  }

  const toolResults = asRecord(agent.tool_results);
  if (!toolResults) {
    return false;
  }

  return Object.values(toolResults).every(isToolResult);
}

function isConversationMessage(raw: unknown): boolean {
  return raw === "Resume" || isUserMessage(raw) || isAgentMessage(raw);
}

function parseConversationRecord(record: Record<string, unknown>): SessionConversation | undefined {
  if (!hasValidConversationCore(record)) {
    return undefined;
  }

  const title = parseConversationTitle(record.title);
  if (title === INVALID_VALUE) {
    return undefined;
  }

  const cumulativeTokenUsage = parseTokenUsage(record.cumulative_token_usage);
  const requestTokenUsage = parseRequestTokenUsage(record.request_token_usage);
  if (cumulativeTokenUsage === null || requestTokenUsage === null) {
    return undefined;
  }

  return {
    title,
    messages: record.messages,
    updated_at: record.updated_at,
    cumulative_token_usage: cumulativeTokenUsage ?? {},
    request_token_usage: requestTokenUsage ?? {},
  };
}

const INVALID_VALUE = Symbol("invalid");

function parseConversationTitle(value: unknown): string | null | undefined | typeof INVALID_VALUE {
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  return INVALID_VALUE;
}

function hasValidConversationCore(record: Record<string, unknown>): record is Record<
  string,
  unknown
> & {
  messages: SessionConversation["messages"];
  updated_at: string;
} {
  return (
    Array.isArray(record.messages) &&
    record.messages.every(isConversationMessage) &&
    typeof record.updated_at === "string"
  );
}

function parseAcpxState(raw: unknown, neverRan: boolean): SessionAcpxState | undefined {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }

  const state: SessionAcpxState = {};

  assignBooleanTrue(state, "reset_on_next_ensure", record.reset_on_next_ensure);
  assignSleeping(state, record.sleeping, neverRan);
  assignForkCompaction(state, record.fork_compaction);
  assignStringState(state, "current_mode_id", record.current_mode_id);
  assignStringState(state, "desired_mode_id", record.desired_mode_id);

  assignDesiredConfigOptions(state, record.desired_config_options);

  assignStringState(state, "current_model_id", record.current_model_id);
  // brick://874fee67: applied_output_style is acpx-level runtime state (like
  // current_model_id), NOT a session_option. It MUST round-trip on a cold reload:
  // it is one half of the derived `pending` predicate, and an owner respawn that
  // loses it reads as "unknown" and forces a spurious recycle.
  assignStringState(state, "applied_output_style", record.applied_output_style);
  assignStringState(state, "refused_output_style", record.refused_output_style);

  // Fix A (brick 92a994a0): the persisted authoritative context window + its
  // model tag MUST round-trip back on a cold disk reload, or every owner
  // respawn loses them and resolveContextWindowHint returns undefined — so a
  // resumed 1M session re-guesses 200k. Mirror serialize's passthrough here.
  if (
    typeof record.context_window_size === "number" &&
    Number.isFinite(record.context_window_size) &&
    record.context_window_size > 0
  ) {
    state.context_window_size = record.context_window_size;
  }
  assignStringState(state, "context_window_model_id", record.context_window_model_id);
  assignContextFill(state, record.context_fill);

  // 🛑 brick 4c272cab / finding PM-1 — WITHOUT THIS LEG THE FIELD IS WRITTEN
  // CORRECTLY AND LOST ON THE NEXT READ, which is not a display bug: the reader
  // hands the parsed record straight back to a writer, so the loss is persisted.
  //
  // This parser is an ALLOWLIST, and it is the fourth field in this repo to be
  // eaten by one (`applied_output_style`, `served`, `depth_projection` before it).
  // The symptom was a first turn recording `null` while the shim's log held the
  // provider — measured 4/4 in the post-merge smoke and traced here:
  //
  //   13:20:30.582  write   provider="Wafer"   ← on disk, correct
  //   13:20:30.589  read    onDisk=null        ← the parser dropped it 7 ms later
  //   13:20:30.590  write   provider=null      ← …and the loss is written back
  //
  // ⚠️ IT ALSO EXPLAINS WHY THE EARLIER "RACE" FIX MEASURED 3/3 AND WAS WRONG:
  // where no later writer happens to run, the on-disk value survives to be read
  // by the test — so the bug is invisible in exactly the rig that has no
  // late write, and present in production, where close() always runs.
  assignLastTurnProvider(state, record.last_turn_provider);
  assignLastTurnSubscription(state, record.last_turn_subscription);

  if (isStringArray(record.available_models)) {
    state.available_models = [...record.available_models];
  }

  if (isStringArray(record.available_commands)) {
    state.available_commands = [...record.available_commands];
  }

  if (Array.isArray(record.config_options)) {
    state.config_options = record.config_options as SessionAcpxState["config_options"];
  }

  assignParsedOwnerOptions(state, record.owner_options);
  assignParsedSessionOptions(state, record.session_options);

  // brick://5026423b — the cost figure and the units behind it must round-trip on
  // a cold reload, or a resumed session's cost restarts from zero. Lenient
  // passthrough, matching `config_options` above: acpx authored these and the READ
  // boundary is not where a malformed acpx write should be re-litigated.
  assignCostState(state, record.cost, record.cost_units);

  // brick://07dd62c9: the live served block + floor breadcrumbs MUST round-trip on
  // a cold disk reload (mirror context_window_size), or every queue-owner delivery
  // / owner respawn strips them — the served-truth surface goes blank and the
  // durable park (⭐ retry-across-time) does not survive a respawn.
  assignServedState(state, record.served);
  assignServedBelowFloor(state, record.served_below_floor);
  assignFloorParked(state, record.floor_parked);
  assignLastPodEnd(state, record.last_pod_end);
  // B3: the depth-projection outcome MUST round-trip for the same reason the
  // served block does. It is the ONLY record of what a --reasoning-effort request
  // actually produced (three of its six outcomes send no value at all, so
  // served.effort cannot carry them), and the invariant it serves is "a depth
  // request is never silently dropped". Lost on a cold reload, the request is
  // silently dropped again one owner respawn later — the defect wearing a fix.
  assignDepthProjection(state, record.depth_projection);
  // The config-dir CHANNEL must round-trip, or acpx-ui loses the primer path on
  // the first cold reload and silently falls back to a re-render.
  assignStringState(state, "harness_config_dir", record.harness_config_dir);
  // brick://cb214e48 — the pi session store must round-trip for the same reason:
  // it is what the resume-failure message names, and a cold reload is exactly when
  // that message is produced.
  assignStringState(state, "pi_session_dir", record.pi_session_dir);
  // P1 (brick e9f71106) — the pi JSONL fork floor must survive a cold reload: the fork reads it from disk.
  assignNonNegativeInteger(state, "pi_transcript_bytes", record.pi_transcript_bytes);
  // Brick 2def626e — a copy reads the source's turn end from disk.
  assignNonNegativeInteger(state, "last_complete_turn_end", record.last_complete_turn_end);
  // A LEARNED capability fact must survive a cold reload, or the session
  // re-offers a control it has already proven cannot work.
  assignStringState(state, "model_set_unsupported_for", record.model_set_unsupported_for);

  return state;
}

/**
 * brick://5026423b — the persisted cost figure and its units, round-tripped on a
 * cold reload. Extracted into its own helper so `parseAcpxState` stays under the
 * complexity ceiling: a leg that pushes it over gets refactored under pressure,
 * and this file's history is one of legs going missing.
 */
function assignCostState(state: SessionAcpxState, cost: unknown, units: unknown): void {
  if (cost !== undefined && cost !== null) {
    state.cost = cost as SessionAcpxState["cost"];
  }
  if (Array.isArray(units)) {
    state.cost_units = units as SessionAcpxState["cost_units"];
  }
}

// Copy the optional string fields of the live served block. Best-effort passthrough
// of an acpx-authored object (mirror the lenient config_options passthrough).
function assignServedState(state: SessionAcpxState, raw: unknown): void {
  const served = asRecord(raw);
  if (!served) {
    return;
  }
  const parsed: Record<string, unknown> = {};
  copyStringField(parsed, served, "model");
  copyStringField(parsed, served, "effort");
  copyStringField(parsed, served, "at");
  copyStringField(parsed, served, "source");
  if (Object.keys(parsed).length > 0) {
    state.served = parsed as NonNullable<SessionAcpxState["served"]>;
  }
}

function assignDepthProjection(state: SessionAcpxState, raw: unknown): void {
  const crumb = asRecord(raw);
  // `requested` and `outcome` are REQUIRED: an outcome with neither names no
  // request and no result, which is exactly the silence this field exists to end.
  if (typeof crumb?.requested !== "string" || typeof crumb.outcome !== "string") {
    return;
  }
  const parsed: Record<string, unknown> = { requested: crumb.requested, outcome: crumb.outcome };
  copyStringField(parsed, crumb, "served");
  copyStringField(parsed, crumb, "reason");
  state.depth_projection = parsed as NonNullable<SessionAcpxState["depth_projection"]>;
}

function assignServedBelowFloor(state: SessionAcpxState, raw: unknown): void {
  const crumb = asRecord(raw);
  if (!crumb || typeof crumb.at !== "string" || crumb.at.length === 0) {
    return;
  }
  const parsed: Record<string, unknown> = { at: crumb.at };
  copyStringField(parsed, crumb, "served_model");
  copyStringField(parsed, crumb, "served_effort");
  copyStringField(parsed, crumb, "pinned_model");
  copyStringField(parsed, crumb, "pinned_effort");
  state.served_below_floor = parsed as NonNullable<SessionAcpxState["served_below_floor"]>;
}

/** The four required strings of `last_pod_end`; undefined when any is missing or `proof` is unknown. */
function podEndCore(end: Record<string, unknown>): Record<string, unknown> | undefined {
  const { at, pod, uid, proof } = end;
  const named = [at, pod, uid].every((value) => typeof value === "string");
  return named && (proof === "pod-gone" || proof === "pod-terminal")
    ? { at, pod, uid, proof }
    : undefined;
}

/** A4: a pod's end survives a cold reload, or the OOM it names is forgotten at the next owner respawn. */
function assignLastPodEnd(state: SessionAcpxState, raw: unknown): void {
  const end = asRecord(raw);
  const parsed = end ? podEndCore(end) : undefined;
  if (!end || !parsed) {
    return;
  }
  copyStringField(parsed, end, "reason");
  if (typeof end.exit_code === "number" && Number.isFinite(end.exit_code)) {
    parsed.exit_code = end.exit_code;
  }
  state.last_pod_end = parsed as NonNullable<SessionAcpxState["last_pod_end"]>;
}

function assignFloorParked(state: SessionAcpxState, raw: unknown): void {
  const parked = asRecord(raw);
  if (
    !parked ||
    typeof parked.at !== "string" ||
    parked.at.length === 0 ||
    typeof parked.reason !== "string" ||
    parked.reason.length === 0
  ) {
    return;
  }
  const parsed: Record<string, unknown> = { at: parked.at, reason: parked.reason };
  copyStringField(parsed, parked, "observed_model");
  state.floor_parked = parsed as NonNullable<SessionAcpxState["floor_parked"]>;
}

// Copy `source[key]` onto `target[key]` when it is a non-empty string. A small
// helper so the served/breadcrumb passthroughs stay flat (lint complexity ≤ 8).
function copyStringField(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (typeof value === "string" && value.length > 0) {
    target[key] = value;
  }
}

function assignBooleanTrue(
  state: SessionAcpxState,
  key: "reset_on_next_ensure",
  value: unknown,
): void {
  if (value === true) {
    state[key] = true;
  }
}

function assignNonNegativeInteger(
  state: SessionAcpxState,
  key: "pi_transcript_bytes" | "last_complete_turn_end",
  value: unknown,
): void {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    state[key] = value;
  }
}

function assignStringState(
  state: SessionAcpxState,
  key:
    | "current_mode_id"
    | "desired_mode_id"
    | "current_model_id"
    | "context_window_model_id"
    | "applied_output_style"
    | "refused_output_style"
    | "harness_config_dir"
    | "pi_session_dir"
    | "model_set_unsupported_for",
  value: unknown,
): void {
  if (typeof value === "string") {
    state[key] = value;
  }
}

// brick://874fee67 F5 — `mode` and `model` must never appear in
// `desired_config_options`, enforced at the READ boundary and not only at the write.
//
// The config-option REPLAY now degrades on an agent decline instead of failing
// the turn, and that is only safe because everything in this record slot is a
// PREFERENCE. `setDesiredConfigOption` refuses `mode`/`model` on the way in — but
// that is one write site, and this parser previously filtered on the VALUE being
// a string without ever inspecting the key. Measured: a record injected with
// `{mode, model, effort}` parsed fine and retained all three, so a
// correctness-bearing option COULD reach the degrade path. Not exploitable on
// current data (a sweep of 2574 real records found `effort` as the only key ever
// present), but "safe because nothing writes it today" is discipline, not
// construction — the same lesson as F3: a per-site gate survives its own violation.
//
// Case-insensitive on purpose: the write-side guard compares after a trim only,
// so `"Mode"` / `"MODEL"` would slip past it.
function isCorrectnessPinConfigId(configId: string): boolean {
  const normalized = configId.trim().toLowerCase();
  return normalized === "mode" || normalized === "model";
}

function assignDesiredConfigOptions(state: SessionAcpxState, raw: unknown): void {
  const desiredConfigOptions = asRecord(raw);
  if (!desiredConfigOptions) {
    return;
  }

  const parsed = Object.fromEntries(
    Object.entries(desiredConfigOptions).filter((entry): entry is [string, string] => {
      const [key, value] = entry;
      return typeof value === "string" && !isCorrectnessPinConfigId(key);
    }),
  );
  if (Object.keys(parsed).length > 0) {
    state.desired_config_options = parsed;
  }
}

function assignParsedOwnerOptions(state: SessionAcpxState, raw: unknown): void {
  const ownerOptions = normalizeSessionOwnerOptions(raw as SessionAcpxState["owner_options"]);
  if (ownerOptions) {
    state.owner_options = ownerOptions;
  }
}

function assignParsedSessionOptions(state: SessionAcpxState, raw: unknown): void {
  const sessionOptions = asRecord(raw);
  if (!sessionOptions) {
    return;
  }

  const parsedSessionOptions: NonNullable<SessionAcpxState["session_options"]> = {};
  assignSessionOptionModel(parsedSessionOptions, sessionOptions.model);
  assignSessionOptionAllowedTools(parsedSessionOptions, sessionOptions.allowed_tools);
  assignSessionOptionDisallowedTools(parsedSessionOptions, sessionOptions.disallowed_tools);
  assignSessionOptionSkills(parsedSessionOptions, sessionOptions.skills);
  assignSessionOptionMaxTurns(parsedSessionOptions, sessionOptions.max_turns);
  assignSessionOptionSystemPrompt(parsedSessionOptions, sessionOptions.system_prompt);
  assignSessionOptionSubscription(parsedSessionOptions, sessionOptions.subscription);
  assignSessionOptionProfile(parsedSessionOptions, sessionOptions.profile);
  assignSessionOptionEffort(parsedSessionOptions, sessionOptions.effort);
  assignSessionOptionOutputStyle(parsedSessionOptions, sessionOptions.output_style);
  assignSessionOptionAutoFailover(parsedSessionOptions, sessionOptions.auto_failover);
  assignSessionOptionFloorHard(parsedSessionOptions, sessionOptions.floor_hard);
  assignSessionOptionAutoSubscription(parsedSessionOptions, sessionOptions.auto_subscription);
  assignSessionOptionFableDegradeOk(parsedSessionOptions, sessionOptions.fable_degrade_ok);
  assignSessionOptionModelSource(parsedSessionOptions, sessionOptions.model_source);
  assignSessionOptionModelGuard(parsedSessionOptions, sessionOptions.model_guard);
  assignSessionOptionFableDegrade(parsedSessionOptions, sessionOptions.fable_degrade);
  assignSessionOptionSubscriptionSwitch(parsedSessionOptions, sessionOptions.subscription_switch);
  assignSessionOptionAccountSwitch(parsedSessionOptions, sessionOptions.account_switch);
  assignSessionOptionProvisioningWarning(parsedSessionOptions, sessionOptions.provisioning_warning);
  assignSessionOptionServedViaShim(parsedSessionOptions, sessionOptions.served_via_shim);
  assignSessionOptionRoutingPolicyWarning(
    parsedSessionOptions,
    sessionOptions.routing_policy_warning,
  );

  if (Object.keys(parsedSessionOptions).length > 0) {
    state.session_options = parsedSessionOptions;
  }
}

function isValidSubscriptionSwitch(record: Record<string, unknown>): record is {
  from?: string;
  to: string;
  reason: "manual" | "failover" | "locked" | "selection";
  at: string;
} {
  return (
    typeof record.to === "string" &&
    record.to.length > 0 &&
    (record.reason === "manual" ||
      record.reason === "failover" ||
      record.reason === "locked" ||
      record.reason === "selection") &&
    typeof record.at === "string" &&
    record.at.length > 0
  );
}

function assignSessionOptionSubscriptionSwitch(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidSubscriptionSwitch(record)) {
    return;
  }
  options.subscription_switch = {
    ...(typeof record.from === "string" ? { from: record.from } : {}),
    to: record.to,
    reason: record.reason,
    at: record.at,
  };
}

function nonEmptyStringValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isAccountSwitchReason(
  value: unknown,
): value is "manual" | "failover" | "locked" | "selection" {
  return value === "manual" || value === "failover" || value === "locked" || value === "selection";
}

function isValidAccountSwitch(record: Record<string, unknown>): record is {
  fromProfile?: string;
  toProfile: string;
  fromAccount?: string;
  toAccount: string;
  effectiveAccount?: string;
  effectiveProfile?: string;
  effectiveAuthMode?: string;
  effectiveAnchor?: string;
  effectiveResolutionMethod?: "path" | "selection";
  reason: "manual" | "failover" | "locked" | "selection";
  at: string;
} {
  return (
    nonEmptyStringValue(record.toProfile) &&
    nonEmptyStringValue(record.toAccount) &&
    isAccountSwitchReason(record.reason) &&
    nonEmptyStringValue(record.at)
  );
}

type ParsedAccountSwitch = NonNullable<
  NonNullable<SessionAcpxState["session_options"]>["account_switch"]
>;

type ParsedAccountSwitchStringKey = Exclude<
  keyof Omit<ParsedAccountSwitch, "reason" | "at">,
  "effectiveResolutionMethod"
>;

function assignOptionalAccountSwitchString(
  target: Partial<ParsedAccountSwitch>,
  key: ParsedAccountSwitchStringKey,
  value: unknown,
): void {
  if (typeof value === "string") {
    target[key] = value;
  }
}

function accountSwitchMetadata(record: Record<string, unknown>): Partial<ParsedAccountSwitch> {
  const metadata: Partial<ParsedAccountSwitch> = {};
  assignOptionalAccountSwitchString(metadata, "fromProfile", record.fromProfile);
  assignOptionalAccountSwitchString(metadata, "fromAccount", record.fromAccount);
  assignOptionalAccountSwitchString(metadata, "effectiveAccount", record.effectiveAccount);
  assignOptionalAccountSwitchString(metadata, "effectiveProfile", record.effectiveProfile);
  assignOptionalAccountSwitchString(metadata, "effectiveAuthMode", record.effectiveAuthMode);
  assignOptionalAccountSwitchString(metadata, "effectiveAnchor", record.effectiveAnchor);
  if (
    record.effectiveResolutionMethod === "path" ||
    record.effectiveResolutionMethod === "selection"
  ) {
    metadata.effectiveResolutionMethod = record.effectiveResolutionMethod;
  }
  return metadata;
}

function assignSessionOptionAccountSwitch(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidAccountSwitch(record)) {
    return;
  }
  options.account_switch = {
    toProfile: record.toProfile,
    toAccount: record.toAccount,
    ...accountSwitchMetadata(record),
    reason: record.reason,
    at: record.at,
  };
}

/**
 * ⚠️ The predicate names the CANONICAL type rather than restating its fields.
 * It used to carry a hand-copied duplicate of the shape, which is how
 * `profileId`/`authMode` survived here after brick://48aca560 renamed them —
 * a second declaration is a second thing to forget.
 */
function isValidProvisioningWarning(
  record: Record<string, unknown>,
): record is NonNullable<NonNullable<SessionAcpxState["session_options"]>["provisioning_warning"]> {
  return (
    typeof record.at === "string" &&
    record.at.length > 0 &&
    typeof record.message === "string" &&
    record.message.length > 0
  );
}

/**
 * brick 4c272cab / TE F-1 — the READ leg. Without it the breadcrumb is written
 * correctly and then dropped on the next parse, which is the shape that made
 * `provisioning_warning` above dead on arrival for months: every write leg
 * green, nothing on the record.
 *
 * ⚠️ The predicate names the CANONICAL type rather than restating its fields, for
 * the reason its neighbour documents: a second declaration is a second thing to
 * forget on a rename.
 */
function isValidRoutingPolicyWarning(
  record: Record<string, unknown>,
): record is NonNullable<
  NonNullable<SessionAcpxState["session_options"]>["routing_policy_warning"]
> {
  return (
    typeof record.file === "string" &&
    record.file.length > 0 &&
    typeof record.reason === "string" &&
    record.reason.length > 0 &&
    typeof record.at === "string" &&
    record.at.length > 0
  );
}

/** Brick 4f3fa88c — `acpx.context_fill`, every number validated, else dropped whole. */
function assignContextFill(state: SessionAcpxState, raw: unknown): void {
  if (typeof raw !== "object" || raw === null) {
    return;
  }
  const fill = raw as Record<string, unknown>;
  const count = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!count(fill.used_tokens) || !count(fill.window_tokens)) {
    return;
  }
  state.context_fill = {
    used_tokens: fill.used_tokens,
    window_tokens: fill.window_tokens,
    ...(count(fill.compaction_tokens) && fill.compaction_tokens > 0
      ? { compaction_tokens: fill.compaction_tokens }
      : {}),
  };
}

/**
 * `acpx.last_turn_provider` — who SERVED the most recent OpenRouter turn.
 *
 * Both string fields are nullable and `null` is MEANINGFUL ("observed, but the
 * response named no provider"), so this parses a present-and-null differently
 * from an absent one: the block round-trips whenever it exists at all, and only
 * a malformed block is dropped. `at` is required — a breadcrumb a reader cannot
 * place in time is worse than none, because it reads as current.
 */
function assignLastTurnProvider(state: SessionAcpxState, value: unknown): void {
  const record = asRecord(value);
  if (!record || typeof record.at !== "string" || record.at.length === 0) {
    return;
  }
  state.last_turn_provider = {
    provider_name: typeof record.provider_name === "string" ? record.provider_name : null,
    native_finish_reason:
      typeof record.native_finish_reason === "string" ? record.native_finish_reason : null,
    // brick 77054e85 — the NESTED key, and this leg is the one brick d07129e7's
    // residual is about: `assertEveryKeySurvived` compares the whole block with
    // `deepEqual`, so a field dropped HERE reds the parse row by name only
    // because the contract's sentinel carries it. Adding one without the other
    // is how a nested key slips through the guard that exists for exactly this.
    response_id: typeof record.response_id === "string" ? record.response_id : null,
    at: record.at,
  };
}

/**
 * `acpx.last_turn_subscription` — the prompt-cache window anchor (brick 6b7f8661).
 * Both fields are required: an anchor that names no subscription or no time cannot
 * hold a session anywhere, so a malformed block is dropped (= outside the window).
 */
function assignForkCompaction(state: SessionAcpxState, value: unknown): void {
  const compaction = parseForkCompaction(value);
  if (compaction) {
    state.fork_compaction = compaction;
  }
}

// UMQ K7 — `acpx.sleeping`: kept only when well-formed, so a damaged value reads as "not sleeping"
// (a record that does carry a real `acpSessionId` must never be mistaken for one that never ran).
// C1.3 / R3-F1 — except on a record that NEVER RAN (`acp_session_id ""`): there a PRESENT value that is not
// a valid mark is a damaged plan (`plan -1`, the raw value kept), refused at the wake by name, never "not
// sleeping" (which fails with a misleading reconnect error and erases the value).
function assignSleeping(state: SessionAcpxState, value: unknown, neverRan: boolean): void {
  // C1.3 — the whole plan (version, cut, by-the-way), never just `since` + `fork.from`.
  const sleeping = parseSleepingPlan(value);
  if (sleeping) {
    state.sleeping = sleeping;
  } else if (neverRan && value !== undefined) {
    state.sleeping = damagedSleepingPlan(value);
  }
}

function assignLastTurnSubscription(state: SessionAcpxState, value: unknown): void {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.subscription !== "string" ||
    record.subscription.length === 0 ||
    typeof record.at !== "string" ||
    record.at.length === 0
  ) {
    return;
  }
  state.last_turn_subscription = { subscription: record.subscription, at: record.at };
}

function assignSessionOptionRoutingPolicyWarning(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidRoutingPolicyWarning(record)) {
    return;
  }
  options.routing_policy_warning = { file: record.file, reason: record.reason, at: record.at };
}

function assignSessionOptionProvisioningWarning(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidProvisioningWarning(record)) {
    return;
  }
  options.provisioning_warning = {
    at: record.at,
    ...(typeof record.profile_id === "string" ? { profile_id: record.profile_id } : {}),
    ...(typeof record.auth_mode === "string" ? { auth_mode: record.auth_mode } : {}),
    ...(typeof record.adapter === "string" ? { adapter: record.adapter } : {}),
    ...(typeof record.anchor === "string" ? { anchor: record.anchor } : {}),
    message: record.message,
  };
}

function assignSessionOptionModel(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string") {
    options.model = value;
  }
}

function assignSessionOptionSubscription(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.subscription = value;
  }
}

function assignSessionOptionProfile(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.profile = value;
  }
}

function assignSessionOptionEffort(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.effort = value;
  }
}

function assignSessionOptionAutoFailover(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options.auto_failover = value;
  }
}

// brick://07dd62c9: floor_hard is a durable policy flag — it MUST round-trip back
// on a cold disk reload (mirror auto_failover), or every queue-owner delivery /
// owner respawn strips it → floorHardEnabled=false → the airtight quarantine
// silently stops firing.
/**
 * 🛑 brick 576d8090 — FOUND BY THE ALLOWLIST GUARD ON ITS FIRST RUN, and this is
 * the one that mattered most of the three.
 *
 * `served_via_shim` is written on every spawn and its whole purpose is to be read
 * **on a COLD RESUME, after teardown** (brick://a89c3cd4): the resume gate uses it
 * to know it must not demand a Claude SDK transcript for a session whose turns
 * OpenRouter served. A cold resume goes through THIS PARSER — so the field was
 * being dropped on precisely the path it exists for, restored only because a live
 * client re-stamps it from the lifecycle snapshot.
 *
 * Same family as the four losses in the guard's header, and it had been sitting
 * here unnoticed: the field's own tests write it and read their own object back.
 */
function assignSessionOptionServedViaShim(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options.served_via_shim = value;
  }
}

function assignSessionOptionFloorHard(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options.floor_hard = value;
  }
}

// brick://4d517be2: auto_subscription / fable_degrade_ok are durable policy
// flags — they MUST round-trip on a cold disk reload (mirror floor_hard), or every
// queue-owner delivery / owner respawn strips them → the disable/degrade opt-in
// silently reverts to its default.
function assignSessionOptionAutoSubscription(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options.auto_subscription = value;
  }
}

function assignSessionOptionFableDegradeOk(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options.fable_degrade_ok = value;
  }
}

// brick://5bac5564 Layer C: model_source is a durable flat-string provenance —
// it MUST round-trip on a cold disk reload (mirror floor_hard), or the reuse
// branch's clobber-guard and the apply-tier Fable guard lose the explicit-vs-
// implicit distinction after a respawn.
function assignSessionOptionModelSource(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.model_source = value;
  }
}

// brick://874fee67 (design brick://4d16ab8b): output_style is a durable flat
// string — same shape as model_source/effort. It MUST round-trip on a cold disk
// reload, because the style only ever reaches Claude Code through the adapter's
// CREATION settings (at spawn and at resume); a dropped value silently reverts
// the session to the harness default on the next owner respawn.
// The value is OPAQUE and may contain spaces — never slugged, enumerated or
// case-folded here (`default` is lowercase while `Proactive`/`Explanatory`/
// `Learning` are capitalised; a case-folding validator breaks one end or the other).
function assignSessionOptionOutputStyle(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.output_style = value;
  }
}

function isValidModelGuard(
  record: Record<string, unknown>,
): record is { blocked: string; forced_to: string; source: string; at: string } {
  return (
    nonEmptyStringValue(record.blocked) &&
    nonEmptyStringValue(record.forced_to) &&
    nonEmptyStringValue(record.source) &&
    nonEmptyStringValue(record.at)
  );
}

function assignSessionOptionModelGuard(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidModelGuard(record)) {
    return;
  }
  options.model_guard = {
    blocked: record.blocked,
    forced_to: record.forced_to,
    source: record.source,
    at: record.at,
  };
}

// brick://4d517be2: fable_degrade is a record-only breadcrumb (mirror model_guard)
// — it MUST round-trip on a cold disk reload so the "degraded from Fable to Opus"
// provenance survives, preserving the original Fable id for a future auto-restore.
function isValidFableDegrade(
  record: Record<string, unknown>,
): record is { from: string; to: string; at: string } {
  return (
    nonEmptyStringValue(record.from) &&
    nonEmptyStringValue(record.to) &&
    nonEmptyStringValue(record.at)
  );
}

function assignSessionOptionFableDegrade(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  const record = asRecord(value);
  if (!record || !isValidFableDegrade(record)) {
    return;
  }
  options.fable_degrade = {
    from: record.from,
    to: record.to,
    at: record.at,
  };
}

function assignSessionOptionAllowedTools(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (isStringArray(value)) {
    options.allowed_tools = [...value];
  }
}

function assignSessionOptionDisallowedTools(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (isStringArray(value)) {
    options.disallowed_tools = [...value];
  }
}

function assignSessionOptionSkills(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (isStringArray(value)) {
    options.skills = [...value];
  }
}

function assignSessionOptionMaxTurns(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    options.max_turns = value;
  }
}

function assignSessionOptionSystemPrompt(
  options: NonNullable<SessionAcpxState["session_options"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    options.system_prompt = value;
    return;
  }

  const appendRecord = asRecord(value);
  if (appendRecord && typeof appendRecord.append === "string" && appendRecord.append.length > 0) {
    options.system_prompt = { append: appendRecord.append };
  }
}

function parseEventLog(raw: unknown, sessionId: string): SessionEventLog {
  const record = asRecord(raw);
  if (!record || !hasValidEventLogCore(record)) {
    return defaultSessionEventLog(sessionId);
  }

  return {
    active_path: record.active_path,
    segment_count: record.segment_count,
    max_segment_bytes: record.max_segment_bytes,
    max_segments: record.max_segments,
    last_write_at: typeof record.last_write_at === "string" ? record.last_write_at : undefined,
    last_write_error:
      record.last_write_error == null || typeof record.last_write_error === "string"
        ? record.last_write_error
        : null,
  };
}

function hasValidEventLogCore(record: Record<string, unknown>): record is Record<
  string,
  unknown
> & {
  active_path: string;
  segment_count: number;
  max_segment_bytes: number;
  max_segments: number;
} {
  return (
    typeof record.active_path === "string" &&
    isPositiveInteger(record.segment_count) &&
    isPositiveInteger(record.max_segment_bytes) &&
    isPositiveInteger(record.max_segments)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseImportedFrom(raw: unknown): SessionRecord["importedFrom"] | null | undefined {
  if (raw == null) {
    return undefined;
  }

  const record = asRecord(raw);
  if (
    !record ||
    typeof record.record_id !== "string" ||
    typeof record.cwd_original !== "string" ||
    typeof record.exported_by !== "string" ||
    typeof record.exported_at !== "string"
  ) {
    return null;
  }

  return {
    recordId: record.record_id,
    cwdOriginal: record.cwd_original,
    exportedBy: record.exported_by,
    exportedAt: record.exported_at,
  };
}

function parseSessionRecordMetadata(record: Record<string, unknown>): {
  lastRequestId: string | undefined;
  importedFrom: SessionRecord["importedFrom"];
} | null {
  const lastRequestId = normalizeOptionalString(record.last_request_id);
  if (lastRequestId === null) {
    return null;
  }

  const importedFrom = parseImportedFrom(record.imported_from);
  if (importedFrom === null) {
    return null;
  }

  return { lastRequestId, importedFrom };
}

function normalizeOptionalPid(value: unknown): number | undefined | null {
  if (value == null) {
    return undefined;
  }

  if (!Number.isInteger(value) || (value as number) <= 0) {
    return null;
  }

  return value as number;
}

// Like normalizeOptionalPid but allows 0 (a fork at message index 0 is valid).
function normalizeOptionalNonNegativeInteger(value: unknown): number | undefined | null {
  if (value == null) {
    return undefined;
  }

  if (!Number.isInteger(value) || (value as number) < 0) {
    return null;
  }

  return value as number;
}

function normalizeOptionalBoolean(value: unknown, fallback = false): boolean | null {
  if (value == null) {
    return fallback;
  }
  return typeof value === "boolean" ? value : null;
}

function normalizeOptionalBooleanField(value: unknown): boolean | undefined | null {
  if (value == null) {
    return undefined;
  }
  return typeof value === "boolean" ? value : null;
}

function normalizeOptionalString(value: unknown): string | undefined | null {
  if (value == null) {
    return undefined;
  }
  return typeof value === "string" ? value : null;
}

function normalizeOptionalExitCode(value: unknown): number | null | undefined | symbol {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (Number.isInteger(value)) {
    return value as number;
  }
  return Symbol("invalid");
}

function normalizeOptionalSignal(value: unknown): NodeJS.Signals | null | undefined | symbol {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "string") {
    return value as NodeJS.Signals;
  }
  return Symbol("invalid");
}

function parseSubagentRef(raw: unknown): SubagentRef | null {
  const record = asRecord(raw);
  if (
    !record ||
    typeof record.acpx_record_id !== "string" ||
    typeof record.name !== "string" ||
    typeof record.spawned_at !== "string"
  ) {
    return null;
  }
  return {
    acpxRecordId: record.acpx_record_id,
    name: record.name,
    color: typeof record.color === "string" ? record.color : undefined,
    spawnedAt: record.spawned_at,
    claudeJsonlPath:
      typeof record.claude_jsonl_path === "string" ? record.claude_jsonl_path : undefined,
  };
}

function parseSubagentRefs(raw: unknown): SubagentRef[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const refs: SubagentRef[] = [];
  for (const entry of raw) {
    const ref = parseSubagentRef(entry);
    if (ref === null) {
      return undefined;
    }
    refs.push(ref);
  }
  return refs;
}

function parseMetadata(raw: unknown): Record<string, string> | undefined | null {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const record = asRecord(raw);
  if (!record) {
    return null;
  }
  const parsed: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    // ⚠️ DO NOT REJECT AN EMPTY (OR ANY OTHER RULE-BREAKING) KEY HERE. A carried `metadata` key is kept
    // unchanged, never refused and never renamed (A-65 correction, C3.5 (iv) rule 3), and a `null` from this
    // function rejects the WHOLE record: every verb then reads the session as missing (`Session not found`,
    // rc 4 — the A-65 correction TE's F-1, a hand-edited `""` key). Only a non-string VALUE is malformed.
    // `test/metadata-key-rule-cli.test.ts` row 65.4 (empty key) carries the case.
    if (typeof value !== "string") {
      return null;
    }
    parsed[key] = value;
  }
  return parsed;
}

// acpx-ui-owned passthrough. Parsed leniently: a malformed `template` block is
// dropped (returns undefined) rather than rejecting the whole record, since the
// daemon does not author or depend on it — it only round-trips it so it survives
// daemon rewrites and can be projected into the index sidecar.
// eslint-disable-next-line complexity -- flat field-by-field parse of the optional template block; linear, not branchy logic
function parseTemplateState(raw: unknown): SessionRecord["template"] {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }
  const template: NonNullable<SessionRecord["template"]> = {};
  if (typeof record.enabled === "boolean") {
    template.enabled = record.enabled;
  }
  if (typeof record.created_at === "string") {
    template.created_at = record.created_at;
  }
  if (typeof record.source_session_id === "string") {
    template.source_session_id = record.source_session_id;
  }
  if (typeof record.auto_prompt === "string") {
    template.auto_prompt = record.auto_prompt;
  }
  // slug + version (W13-01). MUST be parsed here: the FW-16 read-preserve path
  // re-parses `template` on every plain daemon write, so an unparsed field is
  // silently dropped on the next checkpoint. version is a finite non-negative
  // integer (the monotonic per-slug counter); a malformed value is ignored.
  if (typeof record.slug === "string") {
    template.slug = record.slug;
  }
  if (isNonNegativeInteger(record.version)) {
    template.version = record.version;
  }
  // Attribution (TEMPLATES CONCEPTION §4.2). A malformed actor is dropped on its own: the block stays.
  const createdActor = parsePersistedActor(record.created_actor);
  if (createdActor !== undefined) {
    template.created_actor = createdActor;
  }
  const updatedActor = parsePersistedActor(record.updated_actor);
  if (updatedActor !== undefined) {
    template.updated_actor = updatedActor;
  }
  return Object.keys(template).length > 0 ? template : undefined;
}

function parseSessionKind(value: unknown): "session" | "subagent" | undefined | null {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === "session" || value === "subagent") {
    return value;
  }
  return null;
}

function parseMessagesLogState(raw: unknown): SessionMessagesLogState | undefined {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }

  if (
    record.v !== 1 ||
    !isNonNegativeInteger(record.count) ||
    !isNonNegativeInteger(record.base_index) ||
    !isNonNegativeInteger(record.bytes)
  ) {
    return undefined;
  }

  return {
    v: 1,
    count: record.count,
    base_index: record.base_index,
    bytes: record.bytes,
  };
}

/**
 * A-65 / C3.5 (iv) — THE TOP-LEVEL KEYS THIS RELEASE READS. Any other top-level key of a record on disk is
 * one a newer release added, and it travels with the record (`UNKNOWN_TOP_LEVEL_FIELDS`) so a write by this
 * release puts it back, value unchanged. Nested objects (`acpx`, `template`, ...) are NOT covered: a field a
 * newer release adds inside one carries no such promise (rule 2), and its absence reads as the old behaviour.
 *
 * ⚠️ THIS LIST IS THE ONE PLACE THAT DECIDES "UNKNOWN". A key the release reads or writes but that is missing
 * here is carried as well; `serializeSessionRecordForDisk` writes its own value over a carried one, so that
 * costs nothing. A key listed here that nothing reads is dropped on a rewrite like any other. Two committed
 * checks keep it exact (`test/unknown-top-level-fields.test.ts`): every key the serializer emits is listed,
 * and every key `parseSessionRecord` touches is listed (found by a recording proxy, not by reading the code).
 */
export const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "acpx_record_id",
  "acp_session_id",
  "agent_session_id",
  "agent_name",
  "agent_command",
  "cwd",
  "created_at",
  "last_used_at",
  "last_seq",
  "last_request_id",
  "event_log",
  "closed",
  "closed_at",
  "reopened_at",
  "favorite",
  "favorited_at",
  "pid",
  "pid_identity",
  "agent_started_at",
  "last_prompt_at",
  "last_agent_exit_code",
  "last_agent_exit_signal",
  "last_agent_exit_at",
  "last_agent_disconnect_reason",
  "last_agent_unexpected_during_prompt",
  "protocol_version",
  "agent_capabilities",
  "title",
  "messages",
  "messages_log",
  "updated_at",
  "cumulative_token_usage",
  "request_token_usage",
  "acpx",
  "kind",
  "parent_session_id",
  "parent_session_url",
  "parent_set_at",
  "spawned_by_session_id",
  "forked_from_session_id",
  "forked_at_message_index",
  "forked_at_message_index_requested",
  "subagents",
  "metadata",
  "template",
  "seat_id",
  "holder_ordinal",
  "holder_active",
  "parent_seat_id",
  "imported_from",
  // Brick dce67687 D2: KNOWN, so the A-65 carrier never puts it back — `serializeSessionRecordForDisk` does
  // not emit it, so the first successful ordinary write drops the mark by construction. ⚠️ Remove it from
  // here and a healed record keeps showing "not saving" forever (`test/record-persist-failure.test.ts` G2).
  "persist_failure",
]);

/**
 * Top-level keys this release KNOWS and has retired: never read, never written, never carried. A retired key
 * is a decision, not a newer release's field — an old record that still holds one loses it on a rewrite, and
 * a migration that strips it (`seats backfill`'s name leg) is not undone by the next write. `name` moved to
 * the seat store (brick 15f4ad42, D-NAME-HARD-MIGRATION; `test/name-on-seat-only.test.ts`).
 */
export const RETIRED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["name"]);

/**
 * The top-level keys of a raw record that this release does not know, with their values untouched; `undefined`
 * when there are none. Own enumerable keys only; stored with `defineProperty`, so a key named `__proto__`
 * (which `JSON.parse` creates as an own property) is an ordinary entry, never a prototype assignment.
 */
export function unknownTopLevelFieldsOf(raw: unknown): Record<string, unknown> | undefined {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }
  let unknown: Record<string, unknown> | undefined;
  // Values are read only for the unknown keys, so a recording proxy sees the known keys read by the parser alone.
  for (const key of Object.keys(record)) {
    if (KNOWN_TOP_LEVEL_KEYS.has(key) || RETIRED_TOP_LEVEL_KEYS.has(key)) {
      continue;
    }
    unknown ??= {};
    Object.defineProperty(unknown, key, {
      value: record[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return unknown;
}

// eslint-disable-next-line complexity -- fork integration function; intentionally over budget, refactor would risk verified merge semantics
export function parseSessionRecord(raw: unknown): SessionRecord | null {
  const record = asRecord(raw);
  if (!record) {
    return null;
  }

  if (record.schema !== SESSION_RECORD_SCHEMA) {
    return null;
  }

  const pid = normalizeOptionalPid(record.pid);
  // Tolerant on purpose: a malformed pid_identity is treated as absent (⇒ never signalled), never
  // as a reason to reject the whole record the way a bad `pid` is (brick ae547131 §4.2).
  const pidIdentity = parseRecordPidIdentity(record.pid_identity);
  const closed = normalizeOptionalBoolean(record.closed, false);
  const closedAt = normalizeOptionalString(record.closed_at);
  const reopenedAt = normalizeOptionalString(record.reopened_at);
  const favorite = normalizeOptionalBooleanField(record.favorite);
  const favoritedAt = normalizeOptionalString(record.favorited_at);
  const agentStartedAt = normalizeOptionalString(record.agent_started_at);
  const lastPromptAt = normalizeOptionalString(record.last_prompt_at);
  const lastAgentExitCode = normalizeOptionalExitCode(record.last_agent_exit_code);
  const lastAgentExitSignal = normalizeOptionalSignal(record.last_agent_exit_signal);
  const lastAgentExitAt = normalizeOptionalString(record.last_agent_exit_at);
  const lastAgentDisconnectReason = normalizeOptionalString(record.last_agent_disconnect_reason);
  const lastAgentUnexpectedDuringPrompt = normalizeOptionalBooleanField(
    record.last_agent_unexpected_during_prompt,
  );

  const kind = parseSessionKind(record.kind);
  if (kind === null) {
    return null;
  }

  // agent_command is required for regular sessions but absent for subagents
  const agentCommandRaw = record.agent_command;
  if (kind !== "subagent" && typeof agentCommandRaw !== "string") {
    return null;
  }
  const agentCommand = typeof agentCommandRaw === "string" ? agentCommandRaw : "";
  const agentName = normalizeOptionalString(record.agent_name);
  if (agentName === null) {
    return null;
  }

  // cwd is required for regular sessions but may be absent for subagents
  const cwdRaw = record.cwd;
  if (kind !== "subagent" && typeof cwdRaw !== "string") {
    return null;
  }
  const cwd = typeof cwdRaw === "string" ? cwdRaw : "";

  if (
    typeof record.acpx_record_id !== "string" ||
    typeof record.acp_session_id !== "string" ||
    typeof record.created_at !== "string" ||
    typeof record.last_used_at !== "string" ||
    typeof record.last_seq !== "number" ||
    !Number.isInteger(record.last_seq) ||
    record.last_seq < 0 ||
    pid === null ||
    closed === null ||
    closedAt === null ||
    reopenedAt === null ||
    favorite === null ||
    favoritedAt === null ||
    agentStartedAt === null ||
    lastPromptAt === null ||
    typeof lastAgentExitCode === "symbol" ||
    typeof lastAgentExitSignal === "symbol" ||
    lastAgentExitAt === null ||
    lastAgentDisconnectReason === null ||
    lastAgentUnexpectedDuringPrompt === null
  ) {
    return null;
  }

  const conversation = parseConversationRecord(record);
  if (!conversation) {
    return null;
  }

  const eventLog = parseEventLog(record.event_log, record.acpx_record_id);

  // Upstream metadata helper: validates last_request_id and parses imported_from
  // (session export/import feature). Subsumes the fork's standalone lastRequestId check.
  const recordMetadata = parseSessionRecordMetadata(record);
  if (!recordMetadata) {
    return null;
  }

  const parentSessionId = normalizeOptionalString(record.parent_session_id);
  if (parentSessionId === null) {
    return null;
  }

  const parentSessionUrl = normalizeOptionalString(record.parent_session_url);
  if (parentSessionUrl === null) {
    return null;
  }

  const parentSetAt = normalizeOptionalString(record.parent_set_at);
  if (parentSetAt === null) {
    return null;
  }

  const spawnedBySessionId = normalizeOptionalString(record.spawned_by_session_id);
  if (spawnedBySessionId === null) {
    return null;
  }

  const forkedFromSessionId = normalizeOptionalString(record.forked_from_session_id);
  if (forkedFromSessionId === null) {
    return null;
  }

  const forkedAtMessageIndex = normalizeOptionalNonNegativeInteger(record.forked_at_message_index);
  if (forkedAtMessageIndex === null) {
    return null;
  }

  const forkedAtMessageIndexRequested = normalizeOptionalNonNegativeInteger(
    record.forked_at_message_index_requested,
  );
  if (forkedAtMessageIndexRequested === null) {
    return null;
  }

  const metadata = parseMetadata(record.metadata);
  if (metadata === null) {
    return null;
  }

  // SEATS (brick 5ad22d5d, C2) — top-level, additive under acpx.session.v1.
  // Absent on a pre-Seat record; never rejects the record (skew contract).
  // The shared helper is the single place that knows the seat field set (C2:
  // "one shared projection helper feeds both legs") — see seat-fields.ts.
  const seatFields = parseSeatFieldsFromPersistedRecord(record);
  if (seatFields === null) {
    return null;
  }

  const unknownFields = unknownTopLevelFieldsOf(record);
  // Brick dce67687 D2 — lenient: a malformed mark reads as none and never rejects the record.
  const persistFailure = parseRecordPersistFailure(record.persist_failure);

  const parsedRecord = rememberSessionModelBaseline(
    rememberSessionMetadataBaseline({
      schema: SESSION_RECORD_SCHEMA,
      acpxRecordId: record.acpx_record_id,
      acpSessionId: record.acp_session_id,
      agentSessionId: normalizeRuntimeSessionId(record.agent_session_id),
      agentName: agentName ?? undefined,
      agentCommand,
      cwd,
      createdAt: record.created_at,
      lastUsedAt: record.last_used_at,
      lastSeq: record.last_seq,
      lastRequestId: recordMetadata.lastRequestId,
      eventLog,
      closed,
      closedAt,
      reopenedAt,
      favorite,
      favoritedAt,
      pid,
      ...(pidIdentity ? { pidIdentity } : {}),
      agentStartedAt,
      lastPromptAt,
      lastAgentExitCode,
      lastAgentExitSignal: lastAgentExitSignal,
      lastAgentExitAt,
      lastAgentDisconnectReason,
      lastAgentUnexpectedDuringPrompt,
      protocolVersion:
        typeof record.protocol_version === "number" ? record.protocol_version : undefined,
      agentCapabilities: asRecord(record.agent_capabilities) as SessionRecord["agentCapabilities"],
      title: conversation.title,
      messages: conversation.messages,
      messagesLog: parseMessagesLogState(record.messages_log),
      updated_at: conversation.updated_at,
      cumulative_token_usage: conversation.cumulative_token_usage,
      request_token_usage: conversation.request_token_usage,
      acpx: parseAcpxState(record.acpx, record.acp_session_id === ""),
      kind,
      parentSessionId: parentSessionId ?? undefined,
      parentSessionUrl: parentSessionUrl ?? undefined,
      parentSetAt: parentSetAt ?? undefined,
      spawnedBySessionId: spawnedBySessionId ?? undefined,
      forkedFromSessionId: forkedFromSessionId ?? undefined,
      forkedAtMessageIndex: forkedAtMessageIndex ?? undefined,
      forkedAtMessageIndexRequested: forkedAtMessageIndexRequested ?? undefined,
      subagents: parseSubagentRefs(record.subagents),
      metadata,
      importedFrom: recordMetadata.importedFrom,
      template: parseTemplateState(record.template),
      ...seatFields,
      ...(persistFailure === undefined ? {} : { persistFailure }),
      ...(unknownFields === undefined ? {} : { [UNKNOWN_TOP_LEVEL_FIELDS]: unknownFields }),
    }),
  );
  return rememberSessionDurableOptionsBaseline(parsedRecord);
}
