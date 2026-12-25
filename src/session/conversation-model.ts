import { randomUUID } from "node:crypto";
import type {
  ContentBlock,
  SessionNotification,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
  UsageUpdate,
} from "@agentclientprotocol/sdk";
import type { TurnAttribution } from "../acp/openrouter-attribution.js";
import { cloneSleepingPlan } from "../pod/create-plan.js";
import { textPrompt } from "../prompt-content.js";
import type {
  AgentProgress,
  AgentProgressPhase,
  AgentProgressTokens,
  ClientOperation,
  PromptInput,
  SessionAcpxState,
  SessionConversation,
  SessionAgentContent,
  SessionAgentMessage,
  SessionMessage,
  SessionTokenUsage,
  SessionToolResult,
  SessionToolResultContent,
  SessionToolUse,
  SessionUserContent,
} from "../types.js";
import { rememberSessionCost } from "./cost-ingest.js";
import {
  copyLoggedMessageCount,
  dropLoggedMessagesFromHead,
  getLoggedMessageCount,
} from "./messages-log-bookkeeping.js";

export type LegacyHistoryEntry = {
  role: "user" | "assistant";
  timestamp: string;
  textPreview: string;
};

type ProgressSessionUpdate = {
  sessionUpdate: "agent_progress_update";
  progress?: unknown;
};

type ExtendedSessionUpdate = SessionUpdate | ProgressSessionUpdate;

const MAX_RUNTIME_MESSAGES = 200;
const MAX_RUNTIME_AGENT_TEXT_CHARS = 8_000;
const MAX_RUNTIME_THINKING_CHARS = 4_000;
const MAX_RUNTIME_TOOL_IO_CHARS = 4_000;
const MAX_RUNTIME_REQUEST_TOKEN_USAGE = 100;

function isoNow(): string {
  return new Date().toISOString();
}

function deepClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * Clone an optional field, preserving `undefined`.
 *
 * ⚠️ Exists so a new leg of `cloneSessionAcpxState` costs ZERO cyclomatic
 * complexity. That function is one branch under the lint ceiling and is the
 * allowlist that has already eaten three persisted fields — the next author
 * must be able to add their line without the linter pushing them toward
 * omitting it, which is exactly how a field gets left out.
 */
function cloneOptional<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : deepClone(value);
}

function hasOwn(source: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asAgentProgressPhase(value: unknown): AgentProgressPhase | undefined {
  return value === "thinking" ||
    value === "responding" ||
    value === "tool_calling" ||
    value === "idle"
    ? value
    : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readProgressTokens(value: unknown): AgentProgressTokens | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const tokens: AgentProgressTokens = {};
  const reasoning = readFiniteNumber(value.reasoning);
  const output = readFiniteNumber(value.output);
  const input = readFiniteNumber(value.input);
  const total = readFiniteNumber(value.total);
  if (reasoning !== undefined) {
    tokens.reasoning = reasoning;
  }
  if (output !== undefined) {
    tokens.output = output;
  }
  if (input !== undefined) {
    tokens.input = input;
  }
  if (total !== undefined) {
    tokens.total = total;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function assignProgressDetails(
  progress: AgentProgress,
  value: Record<string, unknown>,
): AgentProgress {
  const label = readOptionalNonEmptyString(value.label);
  const source = readOptionalNonEmptyString(value.source);
  const tokens = readProgressTokens(value.tokens);
  if (label) {
    progress.label = label;
  }
  if (tokens) {
    progress.tokens = tokens;
  }
  if (typeof value.final === "boolean") {
    progress.final = value.final;
  }
  if (source) {
    progress.source = source;
  }
  return progress;
}

function readAgentProgress(value: unknown): AgentProgress | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const phase = asAgentProgressPhase(value.phase);
  if (!phase) {
    return undefined;
  }
  return assignProgressDetails({ phase }, value);
}

function recordProgress(state: SessionAcpxState, update: ExtendedSessionUpdate): void {
  const progress = readAgentProgress(
    isRecord(update) ? (update as Record<string, unknown>).progress : undefined,
  );
  if (progress) {
    state.progress = progress;
  }
}

function normalizeAgentName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractText(content: ContentBlock): string | undefined {
  switch (content.type) {
    case "text":
      return content.text;
    case "resource_link":
      return content.title ?? content.name ?? content.uri;
    case "resource":
      return extractResourceText(content);
    case "audio":
      return `[audio] ${content.mimeType}`;
    default:
      return undefined;
  }
}

function extractResourceText(content: Extract<ContentBlock, { type: "resource" }>): string {
  return "text" in content.resource && typeof content.resource.text === "string"
    ? content.resource.text
    : content.resource.uri;
}

function contentToUserContent(content: ContentBlock): SessionUserContent | undefined {
  if (content.type === "text") {
    return {
      Text: content.text,
    };
  }

  if (content.type === "resource_link") {
    const value = content.title ?? content.name ?? content.uri;
    return {
      Mention: {
        uri: content.uri,
        content: value,
      },
    };
  }

  if (content.type === "resource") {
    return resourceToUserContent(content);
  }

  if (content.type === "image") {
    return {
      Image: {
        source: content.data,
        size: null,
      },
    };
  }

  if (content.type === "audio") {
    return {
      Audio: {
        source: content.data,
        mime_type: content.mimeType,
      },
    };
  }

  return undefined;
}

function resourceToUserContent(
  content: Extract<ContentBlock, { type: "resource" }>,
): SessionUserContent {
  if ("text" in content.resource && typeof content.resource.text === "string") {
    return {
      Text: content.resource.text,
    };
  }

  return {
    Mention: {
      uri: content.resource.uri,
      content: content.resource.uri,
    },
  };
}

function nextUserMessageId(): string {
  return randomUUID();
}

function isUserMessage(message: SessionMessage): message is {
  User: SessionConversation["messages"][number] extends infer T
    ? T extends { User: infer U }
      ? U
      : never
    : never;
} {
  return typeof message === "object" && message !== null && hasOwn(message, "User");
}

function isAgentMessage(message: SessionMessage): message is { Agent: SessionAgentMessage } {
  return typeof message === "object" && message !== null && hasOwn(message, "Agent");
}

/**
 * Durable byway-fork provenance: the claude transcript record uuid the bridge
 * tagged onto this `session/update` via `_meta.claudeUuid`. See the fork
 * provenance contract — producer is the bridge, consumer is acpx.
 *
 * ⚠️ THIS IS THE WIRE↔DISK BOUNDARY, AND `claudeUuid` HERE IS CORRECT. Do not
 * "fix" this read to `claude_uuid` to match the field it is written into, and
 * do not write the wire spelling straight through. The ACP update really does
 * carry camelCase (claude-agent-acp's format); the persisted entry really is
 * snake_case `claude_uuid` (`persisted-key-policy.ts`). Mapping happens HERE,
 * once, so neither repo has to deploy in lockstep with the other. Writing
 * `claudeUuid` onto the entry instead made `serializeSessionRecordForDisk`
 * throw and silently stopped the record being written for the rest of the
 * session (brick://94b6f8fb).
 */
function claudeUuidFromUpdate(update: ExtendedSessionUpdate): string | undefined {
  const meta = asRecord((update as { _meta?: unknown })._meta);
  if (isSubagentMeta(meta)) {
    return undefined;
  }
  const value = meta?.claudeUuid;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * brick 15252af6: an update streamed from INSIDE a Task sub-agent carries the sub-agent's own
 * transcript uuid (`subagents/agent-<id>.jsonl`), never one of the main chain. claude-agent-acp
 * marks such updates with `_meta.claudeCode.parentToolUseId` (and `subagentId` when it knows the
 * sub-agent). Stamping one made the entry's provenance a uuid Claude Code cannot resume at, so
 * every `--at-log-index` copy cut there failed with `No message found with message.uuid`.
 * Not stamping is the safe direction: the cut walks back to an earlier main-chain uuid.
 * Test: `test/byway-fork-provenance.test.ts` → "15252af6".
 */
function isSubagentMeta(meta: Record<string, unknown> | undefined): boolean {
  const claudeCode = asRecord(meta?.claudeCode);
  return isNonEmptyString(claudeCode?.parentToolUseId) || isNonEmptyString(claudeCode?.subagentId);
}

/** An update from inside a sub-agent or about a teammate: the marks stand on the update or on the notification. */
export function isSubagentUpdate(notification: SessionNotification): boolean {
  const update = notification.update as { _meta?: unknown };
  return isSubagentMeta(asRecord(update._meta)) || isSubagentMeta(asRecord(notification._meta));
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/**
 * Stamp the Agent entry the update streams into with its originating claude
 * record uuid, last-wins, so the entry ends up holding the uuid of the last
 * record streamed into it (A2).
 */
function stampAgentClaudeUuid(
  conversation: SessionConversation,
  update: ExtendedSessionUpdate,
): void {
  const uuid = claudeUuidFromUpdate(update);
  if (uuid && !lastAgentEntryIsLogged(conversation)) {
    ensureAgentMessage(conversation).claude_uuid = uuid;
  }
}

/** The provenance uuid of a messages_log entry, if it carries one. */
function messageClaudeUuid(message: SessionMessage | undefined): string | undefined {
  if (!message || message === "Resume") {
    return undefined;
  }
  if (isUserMessage(message)) {
    return message.User.claude_uuid;
  }
  if (isAgentMessage(message)) {
    return message.Agent.claude_uuid;
  }
  return undefined;
}

/**
 * Deterministic A3 fallback: a User entry with no own provenance inherits the
 * immediately preceding messages_log entry's claude_uuid. The very first User
 * entry (no predecessor) is left without one, so the fork falls back to the
 * legacy index path. Called right after the User entry is appended (it is the
 * last message), so the predecessor is at index -2.
 */
function inheritPrecedingClaudeUuid(conversation: SessionConversation): void {
  const last = conversation.messages.at(-1);
  if (!last || !isUserMessage(last) || last.User.claude_uuid !== undefined) {
    return;
  }
  const inherited = messageClaudeUuid(conversation.messages.at(-2));
  if (inherited) {
    last.User.claude_uuid = inherited;
  }
}

/**
 * Primary A3 path: stamp the steer User entry from the steer ack's
 * `_meta.steerBoundaryUuid` (the pre-steer transcript tail), overriding the
 * inherit-preceding fallback. Finds the entry by its prompt message id.
 */
export function stampSteerBoundaryUuid(
  conversation: SessionConversation,
  promptMessageId: string,
  steerBoundaryUuid: string | undefined,
): void {
  if (!steerBoundaryUuid) {
    return;
  }
  for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (isUserMessage(message) && message.User.id === promptMessageId) {
      message.User.claude_uuid = steerBoundaryUuid;
      return;
    }
  }
}

function isAgentTextContent(content: SessionAgentContent): content is { Text: string } {
  return hasOwn(content, "Text");
}

function isAgentThinkingContent(
  content: SessionAgentContent,
): content is { Thinking: { text: string; signature?: string | null } } {
  return hasOwn(content, "Thinking");
}

function isAgentToolUseContent(
  content: SessionAgentContent,
): content is { ToolUse: SessionToolUse } {
  return hasOwn(content, "ToolUse");
}

function updateConversationTimestamp(conversation: SessionConversation, timestamp: string): void {
  conversation.updated_at = timestamp;
}

/** The last entry is an Agent entry that the messages log already holds: what is added to it never reaches the file. */
function lastAgentEntryIsLogged(conversation: SessionConversation): boolean {
  const last = conversation.messages.at(-1);
  return (
    last !== undefined &&
    isAgentMessage(last) &&
    getLoggedMessageCount(conversation) === conversation.messages.length
  );
}

/**
 * The entry the agent's output goes into. ⚠️ NEVER ONE THAT IS ALREADY LOGGED: a boundary write appends only entries
 * it has not logged, so the whole answer of a second attempt under the same message id (a limit, a second delivery:
 * no new User row) was missing from the file (bricks 5a2a705b, 924237e7; test/messages-log-answer-kept.test.ts).
 */
function ensureAgentMessage(conversation: SessionConversation): SessionAgentMessage {
  const last = conversation.messages.at(-1);
  if (last && isAgentMessage(last) && !lastAgentEntryIsLogged(conversation)) {
    return last.Agent;
  }

  const created: SessionAgentMessage = {
    content: [],
    tool_results: {},
  };
  conversation.messages.push({ Agent: created });
  return created;
}

// Whitespace-only chunks are real content inside an open block (separators streamed
// on their own); they only must not START a block (brick://f11dd9e7).
function appendAgentText(agent: SessionAgentMessage, text: string): void {
  const last = agent.content.at(-1);
  if (last && isAgentTextContent(last)) {
    last.Text = trimRuntimeText(`${last.Text}${text}`, MAX_RUNTIME_AGENT_TEXT_CHARS);
    return;
  }

  if (!text.trim()) {
    return;
  }

  const next: SessionAgentContent = {
    Text: text,
  };
  agent.content.push(next);
}

function appendAgentThinking(agent: SessionAgentMessage, text: string): void {
  const last = agent.content.at(-1);
  if (last && isAgentThinkingContent(last)) {
    last.Thinking.text = trimRuntimeText(
      `${last.Thinking.text}${text}`,
      MAX_RUNTIME_THINKING_CHARS,
    );
    return;
  }

  if (!text.trim()) {
    return;
  }

  const next: SessionAgentContent = {
    Thinking: {
      text,
      signature: null,
    },
  };
  agent.content.push(next);
}

function trimRuntimeText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

function statusIndicatesComplete(status: unknown): boolean {
  if (typeof status !== "string") {
    return false;
  }
  const normalized = status.toLowerCase();
  return (
    normalized.includes("complete") ||
    normalized.includes("done") ||
    normalized.includes("success") ||
    normalized.includes("failed") ||
    normalized.includes("error") ||
    normalized.includes("cancel")
  );
}

function statusIndicatesError(status: unknown): boolean {
  if (typeof status !== "string") {
    return false;
  }
  const normalized = status.toLowerCase();
  return normalized.includes("fail") || normalized.includes("error");
}

function toToolResultContent(value: unknown): SessionToolResultContent {
  if (typeof value === "string") {
    return { Text: trimRuntimeText(value, MAX_RUNTIME_TOOL_IO_CHARS) };
  }

  if (value != null) {
    try {
      return { Text: trimRuntimeText(JSON.stringify(value), MAX_RUNTIME_TOOL_IO_CHARS) };
    } catch {
      return { Text: "[Unserializable value]" };
    }
  }

  return { Text: "" };
}

function toRawInput(value: unknown): string {
  if (typeof value === "string") {
    return trimRuntimeText(value, MAX_RUNTIME_TOOL_IO_CHARS);
  }

  try {
    return trimRuntimeText(JSON.stringify(value ?? {}), MAX_RUNTIME_TOOL_IO_CHARS);
  } catch {
    return value == null ? "" : "[Unserializable input]";
  }
}

function ensureToolUseContent(agent: SessionAgentMessage, toolCallId: string): SessionToolUse {
  for (const content of agent.content) {
    if (isAgentToolUseContent(content) && content.ToolUse.id === toolCallId) {
      return content.ToolUse;
    }
  }

  const created: SessionToolUse = {
    id: toolCallId,
    name: "tool_call",
    raw_input: "{}",
    input: {},
    is_input_complete: false,
    thought_signature: null,
  };
  agent.content.push({ ToolUse: created });
  return created;
}

function upsertToolResult(
  agent: SessionAgentMessage,
  toolCallId: string,
  patch: Partial<SessionToolResult>,
): void {
  const existing = agent.tool_results[toolCallId];
  const fallback = existingToolResultValues(existing);
  const next: SessionToolResult = {
    tool_use_id: toolCallId,
    tool_name: patch.tool_name ?? fallback.tool_name,
    is_error: patch.is_error ?? fallback.is_error,
    content: patch.content ?? fallback.content,
    output: patch.output ?? fallback.output,
  };
  agent.tool_results[toolCallId] = next;
}

function existingToolResultValues(existing: SessionToolResult | undefined): SessionToolResult {
  if (existing) {
    return existing;
  }
  return {
    tool_use_id: "",
    tool_name: "tool_call",
    is_error: false,
    content: { Text: "" },
    output: undefined,
  };
}

function findToolUse(
  message: SessionMessage | undefined,
  toolCallId: string,
): SessionToolUse | undefined {
  const parts = message && isAgentMessage(message) ? message.Agent.content : [];
  for (const part of parts) {
    if (isAgentToolUseContent(part) && part.ToolUse.id === toolCallId) {
      return part.ToolUse;
    }
  }
  return undefined;
}

/** The call as an entry holds it that this update can no longer be added to: an earlier one, or a logged one. */
function callInEarlierEntry(
  conversation: SessionConversation,
  toolCallId: string,
): SessionToolUse | undefined {
  const { messages } = conversation;
  if (!lastAgentEntryIsLogged(conversation) && findToolUse(messages.at(-1), toolCallId)) {
    return undefined;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const tool = findToolUse(messages[index], toolCallId);
    if (tool) {
      return tool;
    }
  }
  return undefined;
}

function isFinalStatus(status: unknown): boolean {
  return statusIndicatesComplete(status) || statusIndicatesError(status);
}

/**
 * A call stands ONCE. An update to a call in an EARLIER entry (a message came in between, or the entry is logged)
 * adds to the open entry only what it brings: a result alone, or nothing. Claude sends the second kind after most
 * turns with a background command, for calls that ended in them. Only a new name or input repeats the call: the
 * earlier entry was written before the call had it.
 */
function recordToolCall(
  conversation: SessionConversation,
  update: (ToolCall | ToolCallUpdate) & ExtendedSessionUpdate,
): void {
  const earlier = callInEarlierEntry(conversation, update.toolCallId);
  if (!earlier || ["title", "kind", "rawInput"].some((key) => hasOwn(update, key))) {
    applyToolCallUpdate(ensureAgentMessage(conversation), update);
  } else if (hasOwn(update, "rawOutput") || isFinalStatus(update.status)) {
    applyToolResultUpdate(ensureAgentMessage(conversation), earlier, update);
  } else {
    return;
  }
  stampAgentClaudeUuid(conversation, update);
}

function applyToolCallUpdate(agent: SessionAgentMessage, update: ToolCall | ToolCallUpdate): void {
  const tool = ensureToolUseContent(agent, update.toolCallId);

  applyToolIdentityUpdate(tool, update);
  applyToolInputUpdate(tool, update);
  applyToolStatusUpdate(tool, update);
  applyToolResultUpdate(agent, tool, update);
}

function applyToolIdentityUpdate(tool: SessionToolUse, update: ToolCall | ToolCallUpdate): void {
  if (hasOwn(update, "title")) {
    tool.name =
      normalizeAgentName((update as { title?: unknown }).title) ?? tool.name ?? "tool_call";
  }

  if (hasOwn(update, "kind")) {
    const kindName = normalizeAgentName((update as { kind?: unknown }).kind);
    if (!tool.name || tool.name === "tool_call") {
      tool.name = kindName ?? tool.name;
    }
  }
}

function applyToolInputUpdate(tool: SessionToolUse, update: ToolCall | ToolCallUpdate): void {
  if (!hasOwn(update, "rawInput")) {
    return;
  }
  const rawInput = deepClone((update as { rawInput?: unknown }).rawInput);
  tool.input = rawInput ?? {};
  tool.raw_input = toRawInput(rawInput);
}

function applyToolStatusUpdate(tool: SessionToolUse, update: ToolCall | ToolCallUpdate): void {
  if (hasOwn(update, "status")) {
    tool.is_input_complete = statusIndicatesComplete((update as { status?: unknown }).status);
  }
}

function applyToolResultUpdate(
  agent: SessionAgentMessage,
  tool: SessionToolUse,
  update: ToolCall | ToolCallUpdate,
): void {
  if (!hasToolResultPatch(update)) {
    return;
  }
  const status = (update as { status?: unknown }).status;
  const output = hasOwn(update, "rawOutput")
    ? deepClone((update as { rawOutput?: unknown }).rawOutput)
    : undefined;

  upsertToolResult(agent, update.toolCallId, {
    tool_name: tool.name,
    is_error: statusIndicatesError(status),
    content: output === undefined ? undefined : toToolResultContent(output),
    output,
  });
}

function hasToolResultPatch(update: ToolCall | ToolCallUpdate): boolean {
  return ["rawOutput", "status", "title", "kind"].some((key) => hasOwn(update, key));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function numberField(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function usageToTokenUsage(update: UsageUpdate): SessionTokenUsage | undefined {
  const updateRecord = asRecord(update);
  const usageMeta = asRecord(updateRecord?._meta)?.usage;
  const source = asRecord(usageMeta) ?? updateRecord;
  if (!source) {
    return undefined;
  }

  const normalized: SessionTokenUsage = {
    input_tokens: numberField(source, ["input_tokens", "inputTokens"]),
    output_tokens: numberField(source, ["output_tokens", "outputTokens"]),
    cache_creation_input_tokens: numberField(source, [
      "cache_creation_input_tokens",
      "cacheCreationInputTokens",
      "cachedWriteTokens",
    ]),
    cache_read_input_tokens: numberField(source, [
      "cache_read_input_tokens",
      "cacheReadInputTokens",
      "cachedReadTokens",
    ]),
  };

  if (!hasTokenUsageValue(normalized)) {
    return undefined;
  }

  return normalized;
}

function hasTokenUsageValue(usage: SessionTokenUsage): boolean {
  return Object.values(usage).some((value) => value !== undefined);
}

function ensureAcpxState(state: SessionAcpxState | undefined): SessionAcpxState {
  return state ?? {};
}

function lastUserMessageId(conversation: SessionConversation): string | undefined {
  for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (message && isUserMessage(message)) {
      return message.User.id;
    }
  }
  return undefined;
}

export function createSessionConversation(timestamp = isoNow()): SessionConversation {
  return {
    title: null,
    messages: [],
    updated_at: timestamp,
    cumulative_token_usage: {},
    request_token_usage: {},
  };
}

export function cloneSessionConversation(
  conversation: SessionConversation | undefined,
): SessionConversation {
  if (!conversation) {
    return createSessionConversation();
  }

  const cloned = {
    title: conversation.title,
    messages: deepClone(conversation.messages ?? []),
    updated_at: conversation.updated_at,
    cumulative_token_usage: deepClone(conversation.cumulative_token_usage ?? {}),
    request_token_usage: deepClone(conversation.request_token_usage ?? {}),
  };
  copyLoggedMessageCount(conversation, cloned);
  return cloned;
}

// C1.3 — the WHOLE plan (`plan`, `fork.cut`, `fork.byway`): copying only `since` + `fork.from` here
// turned a pinned cut into a whole-source fork on the first re-base.
function cloneSleeping(sleeping: SessionAcpxState["sleeping"]): SessionAcpxState["sleeping"] {
  return cloneSleepingPlan(sleeping);
}

export function cloneSessionAcpxState(
  state: SessionAcpxState | undefined,
): SessionAcpxState | undefined {
  if (!state) {
    return undefined;
  }

  return {
    // UMQ K7 — a sleeping record must stay sleeping through every turn-path re-base.
    sleeping: cloneSleeping(state.sleeping),
    current_mode_id: state.current_mode_id,
    desired_mode_id: state.desired_mode_id,
    desired_config_options: state.desired_config_options
      ? { ...state.desired_config_options }
      : undefined,
    current_model_id: state.current_model_id,
    // brick://874fee67: flat string, same class as current_model_id. Dropping it
    // here would make every turn's clone report "no style applied", which the
    // derived pending predicate reads as a pending change → a recycle per turn.
    applied_output_style: state.applied_output_style,
    // ⚠️ THIS ALLOWLIST DROPPED depth_projection ON EVERY REAL TURN once already
    // (see cloneFloorState). harness_config_dir is the same class: a live
    // acpx-authored value the turn path re-bases off this clone. Lost here, the
    // primer modal silently falls back to a re-render after the first turn.
    harness_config_dir: state.harness_config_dir,
    // brick://cb214e48 — added HERE, deliberately beside harness_config_dir and in
    // the same breath as writing the field, because this allowlist is exactly
    // where a new `acpx.*` field goes to die: present at `sessions new`, null
    // after ONE prompt, whole suite green. Proven through a real turn.
    pi_session_dir: state.pi_session_dir,
    // P1 (brick e9f71106) — stamped at turn END just before the clone that the persisted write is based on
    // (`savePromptSuccess`), so a line missing here loses the fork floor on EVERY turn. Proven through a real
    // turn: `test/pi-fork-source-watermark.test.ts`.
    pi_transcript_bytes: state.pi_transcript_bytes,
    // Brick 2def626e — stamped at turn END just before the clone the persisted write is based on, like the line
    // above: missing here, every copy-all would fall back to the structural snap W6 §5b broke.
    last_complete_turn_end: state.last_complete_turn_end,
    // Same allowlist that dropped depth_projection on every real turn. A learned
    // capability fact lost here would be re-learned only by failing again.
    model_set_unsupported_for: state.model_set_unsupported_for,
    refused_output_style: state.refused_output_style,
    context_window_size: state.context_window_size,
    context_window_model_id: state.context_window_model_id,
    // brick 4f3fa88c — written on every usage_update DURING the turn and re-based off
    // this clone after it: missing here, the fill would be gone from every saved record.
    context_fill: cloneOptional(state.context_fill),
    available_models: state.available_models ? [...state.available_models] : undefined,
    available_commands: state.available_commands ? [...state.available_commands] : undefined,
    progress: state.progress ? deepClone(state.progress) : undefined,
    config_options: state.config_options ? deepClone(state.config_options) : undefined,
    owner_options: state.owner_options ? { ...state.owner_options } : undefined,
    // ⚠️ brick://5026423b — AND THIS FUNCTION IS THE ALLOWLIST THAT HAS ALREADY
    // EATEN THREE FIELDS (`applied_output_style` 874fee67, `served` 07dd62c9,
    // `depth_projection`). A field missing here is present at `sessions new` and
    // NULL AFTER ONE PROMPT, with typecheck, lint and the whole unit suite green,
    // because the turn path re-bases `record.acpx` off this clone. Both cost
    // fields are proven through a REAL TURN, not an in-memory test.
    // brick 576d8090 — also found by the guard's first run. Persisted (parse.ts
    // carries it) and read by the reuse policy off the record, so a turn-path
    // clone that drops it can let a session that was closed with
    // `discardPersistentState` be reused instead of reset.
    reset_on_next_ensure: state.reset_on_next_ensure,
    cost: cloneOptional(state.cost),
    cost_units: cloneOptional(state.cost_units),
    // brick 4c272cab §8 — the fourth field this allowlist would have eaten.
    // Written during the turn (on `usage_update`) and re-based off this clone
    // afterwards, so its absence here is not a display bug: the provider that
    // served would be present mid-turn and GONE from the saved record. Proven
    // through a real Claude-via-OpenRouter turn on an isolated rig, not in memory.
    last_turn_provider: cloneOptional(state.last_turn_provider),
    // brick 6b7f8661 — stamped at turn end and read by the NEXT turn's selection;
    // dropped here, every session would read as outside its prompt-cache window.
    last_turn_subscription: cloneOptional(state.last_turn_subscription),
    // brick://07dd62c9: the live served block + floor breadcrumbs MUST survive the
    // clone. savePromptSuccess stamps `served` then re-bases acpxState off this
    // clone; without these the served-truth surface + durable park are dropped on
    // EVERY real turn. Flat objects (all string fields) → spread is a full clone.
    ...cloneFloorState(state),
    // Block A4: the pod's last end (OOMKilled included) — written by the control pod, re-based by turns.
    last_pod_end: cloneOptional(state.last_pod_end),
    session_options: cloneSessionOptions(state.session_options),
  };
}

// Deep-clone the live served block + floor breadcrumbs (brick://07dd62c9) and the
// depth-projection outcome (B3). Kept a helper so cloneSessionAcpxState stays
// under the lint complexity budget.
//
// ⚠️ THIS FUNCTION IS AN ALLOWLIST INSIDE AN ALLOWLIST, AND THAT IS THE HAZARD.
// `cloneSessionAcpxState` names every field it keeps, so a live acpx-authored
// breadcrumb that is not listed is DROPPED ON EVERY REAL TURN — silently, with
// typecheck and the whole unit suite green, because an in-memory test never runs
// the turn path that re-bases `acpx` off this clone.
//
// B3 shipped `depth_projection` with its parse and index legs done and THIS one
// missed, and only a real rig turn caught it: the field was present at
// `sessions new` and NULL after one prompt, with the index entry null too. If you
// add another field to `SessionAcpxState` that must outlive a turn, add it here in
// the same commit and prove it with a REAL turn, not an in-memory record.
function cloneFloorState(
  state: SessionAcpxState,
): Pick<SessionAcpxState, "served" | "served_below_floor" | "floor_parked" | "depth_projection"> {
  return {
    served: state.served ? { ...state.served } : undefined,
    served_below_floor: state.served_below_floor ? { ...state.served_below_floor } : undefined,
    floor_parked: state.floor_parked ? { ...state.floor_parked } : undefined,
    depth_projection: state.depth_projection ? { ...state.depth_projection } : undefined,
  };
}

function cloneSessionOptions(
  options: SessionAcpxState["session_options"],
): SessionAcpxState["session_options"] {
  if (!options) {
    return undefined;
  }
  return {
    model: options.model,
    allowed_tools: options.allowed_tools ? [...options.allowed_tools] : undefined,
    disallowed_tools: options.disallowed_tools ? [...options.disallowed_tools] : undefined,
    skills: options.skills ? [...options.skills] : undefined,
    max_turns: options.max_turns,
    subscription: options.subscription,
    profile: options.profile,
    effort: options.effort,
    ...cloneSessionOptionPolicyFlags(options),
    ...cloneSessionOptionBreadcrumbs(options),
  };
}

// Clone the durable policy flags and provenance fields. Extracted so cloneSessionOptions
// stays under the lint complexity budget as new policy flags are added.
function cloneSessionOptionPolicyFlags(
  options: NonNullable<SessionAcpxState["session_options"]>,
): Partial<NonNullable<SessionAcpxState["session_options"]>> {
  return {
    ...(options.auto_failover !== undefined ? { auto_failover: options.auto_failover } : {}),
    // brick://07dd62c9: floor_hard is a durable policy — it MUST survive the clone
    // (applyConfigOptionsToRecord → cloneSessionAcpxState → here on EVERY turn +
    // sessions-new). Conditional spread mirrors auto_failover so an absent flag
    // never becomes an `undefined` own-key (TE Finding #2 discipline).
    ...(options.floor_hard !== undefined ? { floor_hard: options.floor_hard } : {}),
    // brick://4d517be2: auto_subscription / fable_degrade_ok are durable policy
    // flags — conditional-spread (mirror floor_hard) so they survive EVERY turn's
    // clone and an absent flag never becomes an `undefined` own-key.
    ...(options.auto_subscription !== undefined
      ? { auto_subscription: options.auto_subscription }
      : {}),
    ...(options.fable_degrade_ok !== undefined
      ? { fable_degrade_ok: options.fable_degrade_ok }
      : {}),
    // brick://5bac5564 Layer C: model_source is a durable flat-string pin
    // provenance — conditional-spread (mirror floor_hard) so it survives EVERY
    // turn's clone and an absent value never becomes an `undefined` own-key.
    ...(options.model_source !== undefined ? { model_source: options.model_source } : {}),
    // brick://874fee67: output_style is a durable flat-string per-session policy —
    // conditional-spread (mirror model_source) so it survives EVERY turn's clone
    // and an absent value never becomes an `undefined` own-key.
    ...(options.output_style !== undefined ? { output_style: options.output_style } : {}),
    ...(options.system_prompt !== undefined
      ? { system_prompt: cloneSystemPromptOption(options.system_prompt) }
      : {}),
  };
}

// Deep-clone the session_options breadcrumb objects. Extracted so cloneSessionOptions
// stays under the lint complexity budget after floor_hard was added.
function cloneSessionOptionBreadcrumbs(
  options: NonNullable<SessionAcpxState["session_options"]>,
): Partial<NonNullable<SessionAcpxState["session_options"]>> {
  return {
    ...(options.subscription_switch !== undefined
      ? { subscription_switch: { ...options.subscription_switch } }
      : {}),
    ...(options.account_switch !== undefined
      ? { account_switch: { ...options.account_switch } }
      : {}),
    ...(options.provisioning_warning !== undefined
      ? { provisioning_warning: { ...options.provisioning_warning } }
      : {}),
    // brick 4c272cab / TE F-1 — rides the clone like every other breadcrumb
    // object, or the turn path drops it on the first prompt.
    ...(options.routing_policy_warning !== undefined
      ? { routing_policy_warning: { ...options.routing_policy_warning } }
      : {}),
    // brick://5bac5564 Layer B: the model_guard breadcrumb rides the clone like
    // the other breadcrumb objects so it survives every turn's applyConfig clone.
    ...(options.model_guard !== undefined ? { model_guard: { ...options.model_guard } } : {}),
    // brick://4d517be2: fable_degrade is a record-only breadcrumb (mirror
    // model_guard) — rides the clone so the degrade provenance survives every turn.
    ...(options.fable_degrade !== undefined ? { fable_degrade: { ...options.fable_degrade } } : {}),
    // brick 576d8090 — found by the allowlist round-trip guard on its FIRST run.
    // `served_via_shim` is documented STICKY and is read AFTER teardown by the
    // cold-resume transcript gate (brick://a89c3cd4); a turn-path clone that drops
    // it depends on the next lifecycle snapshot to put it back, which is exactly
    // the "restored by luck" shape the other three losses had.
    ...(options.served_via_shim !== undefined ? { served_via_shim: options.served_via_shim } : {}),
  };
}

function cloneSystemPromptOption(
  option: NonNullable<NonNullable<SessionAcpxState["session_options"]>["system_prompt"]>,
): NonNullable<NonNullable<SessionAcpxState["session_options"]>["system_prompt"]> {
  return typeof option === "string" ? option : { append: option.append };
}

export function appendLegacyHistory(
  conversation: SessionConversation,
  entries: LegacyHistoryEntry[],
): void {
  for (const entry of entries) {
    const text = entry.textPreview?.trim();
    if (!text) {
      continue;
    }

    if (entry.role === "user") {
      conversation.messages.push({
        User: {
          id: nextUserMessageId(),
          content: [{ Text: text }],
        },
      });
    } else {
      conversation.messages.push({
        Agent: {
          content: [{ Text: text }],
          tool_results: {},
        },
      });
    }

    updateConversationTimestamp(conversation, entry.timestamp || conversation.updated_at);
  }
}

export function recordPromptSubmission(
  conversation: SessionConversation,
  prompt: PromptInput | string,
  timestamp = isoNow(),
  messageId?: string,
): string | undefined {
  const normalizedPrompt = typeof prompt === "string" ? textPrompt(prompt) : prompt;
  const userContent = normalizedPrompt
    .map((content) => contentToUserContent(content))
    .filter((content) => content !== undefined);
  if (userContent.length === 0) {
    return undefined;
  }

  const promptMessageId = messageId ?? nextUserMessageId();
  conversation.messages.push({
    User: {
      id: promptMessageId,
      content: userContent.map((content) => {
        if ("Text" in content) {
          return {
            Text: trimRuntimeText(content.Text, MAX_RUNTIME_AGENT_TEXT_CHARS),
          };
        }
        return content;
      }),
    },
  });
  inheritPrecedingClaudeUuid(conversation);
  updateConversationTimestamp(conversation, timestamp);
  trimConversationForRuntime(conversation);
  return promptMessageId;
}

export function hasUserMessageId(conversation: SessionConversation, messageId: string): boolean {
  return conversation.messages.some(
    (message) => isUserMessage(message) && message.User.id === messageId,
  );
}

export function lastUserMessageWithId(
  messages: readonly SessionMessage[],
  messageId: string,
): SessionMessage | undefined {
  return messages.findLast((message) => isUserMessage(message) && message.User.id === messageId);
}

function agentMessageHasObservedReply(message: SessionAgentMessage): boolean {
  return message.content.length > 0 || Object.keys(message.tool_results).length > 0;
}

export function hasAgentReplyAfterPrompt(
  conversation: SessionConversation,
  promptMessageId: string,
): boolean {
  let sawPrompt = false;

  for (const message of conversation.messages) {
    if (!sawPrompt) {
      if (isUserMessage(message) && message.User.id === promptMessageId) {
        sawPrompt = true;
      }
      continue;
    }

    if (isAgentMessage(message) && agentMessageHasObservedReply(message.Agent)) {
      return true;
    }
  }

  return false;
}

/**
 * UMQ §22.1 — the text the agent answered since `promptMessageId`'s User row: how a codex-acp
 * context overflow shows itself (no error; the turn ends with codex's sentence as its only reply).
 */
export function agentTextAfterPrompt(
  conversation: SessionConversation,
  promptMessageId: string,
): string {
  let sawPrompt = false;
  const parts: string[] = [];
  for (const message of conversation.messages) {
    if (!sawPrompt) {
      sawPrompt = isUserMessage(message) && message.User.id === promptMessageId;
      continue;
    }
    if (isAgentMessage(message)) {
      for (const content of message.Agent.content) {
        if ("Text" in content) {
          parts.push(content.Text);
        }
      }
    }
  }
  return parts.join("");
}

export type RecordSessionUpdateOptions = {
  /**
   * Whether a prompt has ever been submitted to the adapter on this connection.
   *
   * ⚠️ THIS IS A MONOTONIC LATCH, NOT "IS A TURN RUNNING RIGHT NOW", AND THE
   * DIFFERENCE IS THE WHOLE SAFETY ARGUMENT. Passing a per-turn flag here would
   * also suppress *late* chunks that arrive after a turn has been marked
   * finished — real model output — and deleting those from the record is far
   * worse than the defect this option exists to fix. Latch it on at the first
   * prompt and never clear it: the only window it then suppresses in is the one
   * where model output is *impossible*.
   *
   * Omit it (the default) and nothing changes: a caller that cannot answer
   * truthfully must not answer.
   */
  promptEverSubmitted?: boolean;
};

/**
 * An `agent_message_chunk` that arrives before any prompt has been submitted is
 * a WRONG-CHANNEL emission: it is content on the model-output channel that no
 * model produced. Measured on devbox 2026-09-06 (brick 56d3532d) across every
 * adapter we launch: of `pi`, `codex` and `claude`,
 * only `pi` does it — its `session/new` prelude pushes its startup banner (`pi
 * vX.Y.Z` plus an npm update notice) as a chunk via `setTimeout(…, 0)`
 * (`pi-acp` `agent.ts:397`), outside any turn.
 *
 * The damage is not cosmetic and not confined to a stray leading message: the
 * chunk lands in `messages` as **content[0] of the agent's reply to the user's
 * first prompt**, so anything reading that reply reads
 * `"pi v0.84.4\n---\nPONG"` where the model said `"PONG"`.
 *
 * ⚠️ DROPPED HERE, NOT LABELLED, AND NOT LOST. The text stays in the session's
 * own raw ACP stream sidecar (`<id>.stream.ndjson`) verbatim, and the CLI still
 * renders it live over `onAcpOutputMessage`, which does not go through this
 * model — so a human still sees the update notice. Labelling it instead would
 * mean a new persisted field on `SessionAcpxState`, whose clone is an explicit
 * allowlist that has silently dropped fields twice already (see
 * `cloneSessionAcpxState`), plus matching work in acpx-ui — a record-shape
 * change carrying adapter metadata. `session/load` already emits no banner at
 * all, so the conversation was inconsistent about it either way; this makes it
 * consistently absent.
 *
 * Scope is deliberately `agent_message_chunk` only. `agent_thought_chunk` would
 * carry the same argument, but no adapter was measured emitting one pre-turn and
 * an unmeasured widening is how a suppression grows past its evidence.
 */
function isPreTurnWrongChannelUpdate(update: ExtendedSessionUpdate): boolean {
  return update.sessionUpdate === "agent_message_chunk";
}

export function recordSessionUpdate(
  conversation: SessionConversation,
  state: SessionAcpxState | undefined,
  notification: SessionNotification,
  timestamp = isoNow(),
  options?: RecordSessionUpdateOptions,
): SessionAcpxState {
  const acpx = ensureAcpxState(state);

  const update = notification.update as ExtendedSessionUpdate;
  recordProgress(acpx, update);
  if (options?.promptEverSubmitted === false && isPreTurnWrongChannelUpdate(update)) {
    // Deliberately not folded into the conversation — see the comment above.
    updateConversationTimestamp(conversation, timestamp);
    return acpx;
  }
  applySessionUpdate(conversation, acpx, update);

  updateConversationTimestamp(conversation, timestamp);
  trimConversationForRuntime(conversation);
  return acpx;
}

function applySessionUpdate(
  conversation: SessionConversation,
  acpx: SessionAcpxState,
  update: ExtendedSessionUpdate,
): void {
  const handler = SESSION_UPDATE_HANDLERS[update.sessionUpdate];
  handler?.(conversation, acpx, update);
}

type SessionUpdateHandler = (
  conversation: SessionConversation,
  acpx: SessionAcpxState,
  update: ExtendedSessionUpdate,
) => void;

const SESSION_UPDATE_HANDLERS: Record<string, SessionUpdateHandler> = {
  user_message_chunk: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "user_message_chunk") {
      appendUserMessageChunk(conversation, update.content);
    }
  },
  agent_message_chunk: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "agent_message_chunk") {
      appendAgentMessageChunk(conversation, update.content, appendAgentText);
      stampAgentClaudeUuid(conversation, update);
    }
  },
  agent_thought_chunk: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "agent_thought_chunk") {
      appendAgentMessageChunk(conversation, update.content, appendAgentThinking);
      stampAgentClaudeUuid(conversation, update);
    }
  },
  agent_progress_update: () => {},
  tool_call: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      recordToolCall(conversation, update);
    }
  },
  tool_call_update: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      recordToolCall(conversation, update);
    }
  },
  usage_update: (conversation, acpx, update) => {
    if (update.sessionUpdate === "usage_update") {
      applyUsageUpdate(conversation, update);
      rememberContextWindow(acpx, update);
      rememberContextFill(acpx, update);
      // ⚠️ BEFORE, AND INDEPENDENT OF, THE COST INGEST BELOW — which returns
      // early without a `_meta.piAcp.message` block, i.e. on EVERY Claude
      // session. Folding attribution into that call left it unreachable on the
      // one path that can observe a provider at all (measured on a live rig
      // turn: the shim's log held two responses and `cost_units` was empty).
      rememberTurnProvider(acpx, update);
      // ⚠️ GUARDED BECAUSE COST IS ENRICHMENT — it must never be able to cost the
      // caller its update. Kept deliberately, but note the correction below.
      //
      // ⚠️ THIS GUARD DID NOT, AND COULD NOT, PREVENT THE FAILURE IT WAS WRITTEN
      // FOR. The note here used to claim an unguarded call "took the WHOLE update
      // with it when it threw", citing `context_window_size` going 262144 → null.
      // That observation was real; the attribution was not. Nothing threw here at
      // all — the handler completed and the value WAS correct in memory. The loss
      // was downstream, in the record write: `CostUnit`'s camelCase keys made
      // `assertPersistedKeyPolicy` throw before `fs.writeFile`, and
      // `LiveSessionCheckpoint` swallowed it, so the record froze at its pre-turn
      // state. brick://48aca560 — measured, with controls.
      //
      // ⇒ A `try` around the ingest cannot protect persistence, and reading this
      // guard as the thing that made cost safe would be reading it backwards.
      // What protects persistence is the key policy, now asserted inside
      // `serializeSessionRecordForDisk` and mirrored at typecheck.
      //
      // 🛑 IT REPORTS RATHER THAN SWALLOWING. A silent catch would leave the
      // feature inert while looking healthy — the exact defect this brick exists
      // to fix (a module with no caller, nothing persisted, nothing said).
      try {
        rememberCostFromUsageUpdate(acpx, update);
      } catch (error) {
        reportCostIngestFailure(error);
      }
    }
  },
  session_info_update: (conversation, _acpx, update) => {
    if (update.sessionUpdate === "session_info_update") {
      applySessionInfoUpdate(conversation, update);
    }
  },
  available_commands_update: (_conversation, acpx, update) => {
    if (update.sessionUpdate === "available_commands_update") {
      acpx.available_commands = update.availableCommands
        .map((entry) => entry.name)
        .filter((entry) => typeof entry === "string" && entry.trim().length > 0);
    }
  },
  current_mode_update: (_conversation, acpx, update) => {
    if (update.sessionUpdate === "current_mode_update") {
      acpx.current_mode_id = update.currentModeId;
    }
  },
  config_option_update: (_conversation, acpx, update) => {
    if (update.sessionUpdate === "config_option_update") {
      acpx.config_options = deepClone(update.configOptions);
    }
  },
};

function appendUserMessageChunk(conversation: SessionConversation, content: ContentBlock): void {
  const userContent = contentToUserContent(content);
  if (!userContent) {
    return;
  }
  conversation.messages.push({
    User: {
      id: nextUserMessageId(),
      content: [userContent],
    },
  });
}

function appendAgentMessageChunk(
  conversation: SessionConversation,
  content: ContentBlock,
  append: (agent: SessionAgentMessage, text: string) => void,
): void {
  const text = extractText(content);
  // A separator after the end of a logged entry starts nothing (see `appendAgentText`).
  if (text && (text.trim() || !lastAgentEntryIsLogged(conversation))) {
    append(ensureAgentMessage(conversation), text);
  }
}

function applyUsageUpdate(conversation: SessionConversation, update: UsageUpdate): void {
  const usage = usageToTokenUsage(update);
  if (!usage) {
    return;
  }
  conversation.cumulative_token_usage = usage;
  const userId = lastUserMessageId(conversation);
  if (userId) {
    conversation.request_token_usage[userId] = usage;
  }
}

let costIngestFailureReported = false;

/** Say it ONCE per process: enough to be discovered, not enough to flood a turn. */
function reportCostIngestFailure(error: unknown): void {
  if (costIngestFailureReported) {
    return;
  }
  costIngestFailureReported = true;
  process.stderr.write(
    `[acpx] session cost not recorded (the turn is unaffected): ` +
      `${error instanceof Error ? error.message : String(error)}\n`,
  );
}

/**
 * brick://5026423b — fold this usage event into the session's cost.
 *
 * ⚠️ THE COUNTS COME FROM THE PER-MESSAGE BLOCK, NOT FROM `used`. `used` is the
 * CONTEXT FILL (a level), not a delta: summing it would multiply-count the whole
 * conversation on every message. The per-message deltas live in the adapter's
 * `_meta` — measured on pi 2026-09-08:
 *
 *     _meta.piAcp.message = { input, output, reasoning, cacheRead, cacheWrite, ... }
 *
 * ⚠️ `reasoning` IS NOT ADDED TO `output`. Reconciled against the catalogue on a
 * real session (`01a08095`, kimi-k2.6): input 9499 x $0.00000095 + output 47 x
 * $0.000004 + cacheRead 512 x $0.00000016 = 0.00929397, matching the adapter's own
 * figure to the last digit — and only with `output` alone. Folding `reasoning` in
 * would over-charge every reasoning model, quietly and plausibly.
 *
 * An update with no per-message block contributes NOTHING rather than a zero unit:
 * a zero unit would count toward `coverage.total` and dilute a real figure.
 */
function rememberCostFromUsageUpdate(acpx: SessionAcpxState, update: UsageUpdate): void {
  const message = perMessageUsageBlock(update);
  if (!message) {
    return;
  }
  const reported = asRecord(asRecord(update)?.cost)?.amount;
  const attribution = attributionFromUpdate(update);
  rememberSessionCost(acpx, {
    // camelCase here is the adapter wire vocabulary — see `UnitRates`
    // for where the naming has to change on the way to disk.
    input: countField(message, "input"),
    output: countField(message, "output"),
    cacheRead: countField(message, "cacheRead"),
    cacheWrite: countField(message, "cacheWrite"),
    model: typeof message.model === "string" ? message.model : undefined,
    reasoning: numberField(message, ["reasoning"]),
    reportedAmount: typeof reported === "number" ? reported : null,
    // brick ccef550f — the AS-BILLED per-message figure, read off the SAME block
    // the counts come from. ⚠️ THIS IS NOT `update.cost.amount`: that is the
    // adapter's SESSION accumulator (pi-acp emits it as `sessionUsage.costUsd`,
    // a running total), while `message.costUsd` is THIS message's own price —
    // stamping the accumulator onto per-message units would sum a cumulative
    // counter once per message. The zero-check lives in `rememberSessionCost`
    // (`billedAmount` doc): a zero here is the 2026-09-08 zeroed-catalogue shape
    // and falls through to the catalogue path. A future neutral adapter
    // (`_meta.acpxUsage.unit`) needs only the same `costUsd` key.
    billedAmount: numberField(message, ["costUsd"]) ?? null,
    ...(attribution ? { attribution } : {}),
  });
}

/**
 * Record who served the most recent message (brick 4c272cab §8 / A9).
 *
 * ⚠️ AN UPDATE WITH NO ATTRIBUTION LEAVES THE PRIOR VALUE ALONE rather than
 * clearing it: a turn produces several usage updates and only the ones that
 * followed an upstream response carry a block, so clearing on absence would
 * blank a truthful value moments after writing it. It is stamped with `at`, so a
 * reader can always tell how old the answer is instead of assuming it is this
 * turn's.
 */
function rememberTurnProvider(acpx: SessionAcpxState, update: UsageUpdate): void {
  const attribution = attributionFromUpdate(update);
  if (!attribution) {
    return;
  }
  acpx.last_turn_provider = { ...attribution, at: isoNow() };
}

/**
 * Who served this message, if the path could observe it (brick 4c272cab §8).
 *
 * The block is put there by the ACP client, which owns the OpenRouter shim
 * handle and therefore the session's attribution log; reading it off the update
 * keeps this function session-scoped rather than reaching for a process-wide
 * pointer that could cross-attribute two sessions in one process.
 *
 * ⚠️ ABSENT STAYS ABSENT. Every path that is not the Claude/OpenRouter shim —
 * pi, Codex, a native Claude subscription — carries no block, and the unit
 * records `null`. That is the honest answer, not a gap to be filled.
 */
function attributionFromUpdate(update: UsageUpdate): TurnAttribution | undefined {
  const block = asRecord(asRecord(asRecord(asRecord(update)?._meta)?.acpx)?.orAttribution);
  if (!block) {
    return undefined;
  }
  return {
    provider_name: typeof block.provider_name === "string" ? block.provider_name : null,
    native_finish_reason:
      typeof block.native_finish_reason === "string" ? block.native_finish_reason : null,
    // brick 77054e85 — the pi path's block carries ONLY this: a generation id
    // with both names still `null`, because the answer needs a lookup the turn
    // does not wait for. Recording it is what makes that lookup possible later,
    // and what makes "asked but unresolved" distinguishable from "never asked".
    response_id: typeof block.response_id === "string" ? block.response_id : null,
  };
}

/** Prefer the neutral unit contract; retain Pi's legacy per-message fallback. */
function perMessageUsageBlock(update: UsageUpdate): Record<string, unknown> | undefined {
  const meta = asRecord(asRecord(update)?._meta);
  return asRecord(asRecord(meta?.acpxUsage)?.unit) ?? asRecord(asRecord(meta?.piAcp)?.message);
}

/** A token count off the per-message block; a missing count contributes zero. */
function countField(message: Record<string, unknown>, key: string): number {
  return numberField(message, [key]) ?? 0;
}

/** Fix A (brick 92a994a0): remember the context-window `size` the adapter just
 *  reported, tagged with the session's current model, so it can be
 *  round-tripped back to the adapter on resume (which otherwise re-guesses the
 *  window from a heuristic and loses a learned 1M). A size-less update, a
 *  non-positive size, or an as-yet-unknown model leaves the prior memory
 *  untouched. */
function rememberContextWindow(acpx: SessionAcpxState, update: UsageUpdate): void {
  const size = (update as { size?: unknown }).size;
  const modelId = acpx.current_model_id;
  if (typeof size === "number" && Number.isFinite(size) && size > 0 && modelId) {
    acpx.context_window_size = size;
    acpx.context_window_model_id = modelId;
  }
}

/**
 * Brick 4f3fa88c: remember the fill as reported — `used`, the window (`0` = unknown, kept
 * as 0, never replaced by a remembered or guessed one) and the compaction point the
 * adapter named in `_meta.contextCompaction.atTokens`. Whole-value overwrite: a point the
 * adapter stopped naming (a model switch) is not carried forward.
 *
 * Brick 4a6716b5: a report whose `used` exceeds a KNOWN window is not a fill — no harness
 * holds more than its window — so it is ignored and the previous reading stands.
 */
function rememberContextFill(acpx: SessionAcpxState, update: UsageUpdate): void {
  const used = (update as { used?: unknown }).used;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) {
    return;
  }
  const window = reportedWindow(update);
  // ⚠️ DROPPED, NOT CLAMPED: clamped to the window it would still ring the alarm at 100 %
  // on a number we know is wrong (codex-acp's 1,104,235 / 828,400 rang a false handover).
  if (window > 0 && used > window) {
    return;
  }
  const compactAt = readCompactionAtTokens((update as { _meta?: unknown })._meta);
  acpx.context_fill = {
    used_tokens: used,
    window_tokens: window,
    ...(compactAt === undefined ? {} : { compaction_tokens: compactAt }),
  };
}

/** The window the report names; `0` = unknown (absent, non-finite or non-positive). */
function reportedWindow(update: UsageUpdate): number {
  const size = (update as { size?: unknown }).size;
  return typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 0;
}

/** `_meta.contextCompaction.atTokens` — the one key every adapter names it under. */
function readCompactionAtTokens(meta: unknown): number | undefined {
  if (typeof meta !== "object" || meta === null) {
    return undefined;
  }
  const block = (meta as Record<string, unknown>).contextCompaction;
  const at =
    typeof block === "object" && block !== null
      ? (block as Record<string, unknown>).atTokens
      : undefined;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}

/** Fix A: the context-window hint to inject on resume — the remembered size,
 *  but only while its model tag still matches the session's current model. A
 *  model switch (which updates `current_model_id` but not the stale tag) makes
 *  the tags diverge, so the stale window is dropped and the adapter falls back
 *  to its heuristic for the new model. Returns undefined when there is nothing
 *  trustworthy to restore. */
export function resolveContextWindowHint(acpx: SessionAcpxState | undefined): number | undefined {
  if (!acpx) {
    return undefined;
  }
  const size = acpx.context_window_size;
  const taggedModel = acpx.context_window_model_id;
  const currentModel = acpx.current_model_id;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
    return undefined;
  }
  if (!taggedModel || !currentModel || taggedModel !== currentModel) {
    return undefined;
  }
  return size;
}

function applySessionInfoUpdate(
  conversation: SessionConversation,
  update: Extract<SessionUpdate, { sessionUpdate: "session_info_update" }>,
): void {
  if (hasOwn(update, "title")) {
    conversation.title = update.title ?? null;
  }
  if (hasOwn(update, "updatedAt")) {
    conversation.updated_at = update.updatedAt ?? conversation.updated_at;
  }
}

export function recordClientOperation(
  conversation: SessionConversation,
  state: SessionAcpxState | undefined,
  operation: ClientOperation,
  timestamp = isoNow(),
): SessionAcpxState {
  const acpx = ensureAcpxState(state);
  updateConversationTimestamp(conversation, timestamp);
  trimConversationForRuntime(conversation);
  return acpx;
}

export function trimConversationForRuntime(conversation: SessionConversation): void {
  if (conversation.messages.length > MAX_RUNTIME_MESSAGES) {
    const dropped = conversation.messages.length - MAX_RUNTIME_MESSAGES;
    // In place, never `slice`: the logged count is keyed by this array, which `record`
    // may share, and a re-based copy would carry its own count that goes stale the moment
    // an in-flight boundary write advances this one (brick://5b608eaa). Count BEFORE the
    // splice — the getter clamps to the current length, so afterwards one logged entry
    // would read as unlogged and be appended again.
    dropLoggedMessagesFromHead(conversation, dropped);
    conversation.messages.splice(0, dropped);
  }

  for (const message of conversation.messages) {
    trimRuntimeMessage(message);
  }

  const requestUsageEntries = Object.entries(conversation.request_token_usage);
  if (requestUsageEntries.length > MAX_RUNTIME_REQUEST_TOKEN_USAGE) {
    conversation.request_token_usage = Object.fromEntries(
      requestUsageEntries.slice(-MAX_RUNTIME_REQUEST_TOKEN_USAGE),
    );
  }
}

function trimRuntimeMessage(message: SessionMessage): void {
  if (isUserMessage(message)) {
    trimRuntimeUserMessage(message.User);
    return;
  }

  if (isAgentMessage(message)) {
    trimRuntimeAgentMessage(message.Agent);
  }
}

function trimRuntimeUserMessage(message: { content: SessionUserContent[] }): void {
  message.content = message.content.map((content) => {
    if ("Text" in content) {
      return {
        Text: trimRuntimeText(content.Text, MAX_RUNTIME_AGENT_TEXT_CHARS),
      };
    }
    return content;
  });
}

function trimRuntimeAgentMessage(message: SessionAgentMessage): void {
  for (const content of message.content) {
    trimRuntimeAgentContent(content);
  }

  for (const result of Object.values(message.tool_results)) {
    trimRuntimeToolResult(result);
  }
}

function trimRuntimeAgentContent(content: SessionAgentContent): void {
  if ("Text" in content) {
    content.Text = trimRuntimeText(content.Text, MAX_RUNTIME_AGENT_TEXT_CHARS);
  } else if ("Thinking" in content) {
    content.Thinking.text = trimRuntimeText(content.Thinking.text, MAX_RUNTIME_THINKING_CHARS);
  } else if ("ToolUse" in content) {
    content.ToolUse.raw_input = trimRuntimeText(
      content.ToolUse.raw_input,
      MAX_RUNTIME_TOOL_IO_CHARS,
    );
  }
}

function trimRuntimeToolResult(result: SessionToolResult): void {
  if ("Text" in result.content) {
    result.content.Text = trimRuntimeText(result.content.Text, MAX_RUNTIME_TOOL_IO_CHARS);
  }
  if (typeof result.output === "string") {
    result.output = trimRuntimeText(result.output, MAX_RUNTIME_TOOL_IO_CHARS);
  }
}
