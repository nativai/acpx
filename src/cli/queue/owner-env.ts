import { parseOptionalMcpServers } from "../../mcp-servers.js";
import {
  runSessionQueueOwner,
  type QueueOwnerRuntimeOptions,
} from "../session/queue-owner-runtime.js";

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as UnknownRecord;
}

export function parseQueueOwnerPayload(raw: string): QueueOwnerRuntimeOptions {
  const parsed = JSON.parse(raw) as unknown;
  const record = asRecord(parsed);
  if (!record) {
    throw new Error("queue owner payload must be an object");
  }

  if (typeof record.sessionId !== "string" || record.sessionId.trim().length === 0) {
    throw new Error("queue owner payload missing sessionId");
  }
  if (
    record.permissionMode !== "approve-all" &&
    record.permissionMode !== "approve-reads" &&
    record.permissionMode !== "deny-all"
  ) {
    throw new Error("queue owner payload has invalid permissionMode");
  }

  const options: QueueOwnerRuntimeOptions = {
    sessionId: record.sessionId,
    permissionMode: record.permissionMode,
  };

  assignQueueOwnerTransportOptions(options, record);
  assignQueueOwnerScalarOptions(options, record);
  assignQueueOwnerSessionOptions(options, record.sessionOptions);

  return options;
}

function assignQueueOwnerTransportOptions(
  options: QueueOwnerRuntimeOptions,
  record: UnknownRecord,
): void {
  const parsedMcpServers = parseOptionalMcpServers(record.mcpServers, "queue owner payload");
  if (parsedMcpServers) {
    options.mcpServers = parsedMcpServers;
  }

  if (record.authCredentials && typeof record.authCredentials === "object") {
    const entries = Object.entries(record.authCredentials as UnknownRecord).filter(
      ([, value]) => typeof value === "string",
    ) as Array<[string, string]>;
    options.authCredentials = Object.fromEntries(entries);
  }
}

function assignQueueOwnerScalarOptions(
  options: QueueOwnerRuntimeOptions,
  record: UnknownRecord,
): void {
  if (record.nonInteractivePermissions === "deny" || record.nonInteractivePermissions === "fail") {
    options.nonInteractivePermissions = record.nonInteractivePermissions;
  }
  if (record.authPolicy === "skip" || record.authPolicy === "fail") {
    options.authPolicy = record.authPolicy;
  }
  assignBooleanOption(options, "terminal", record.terminal);
  assignBooleanOption(options, "suppressSdkConsoleErrors", record.suppressSdkConsoleErrors);
  assignBooleanOption(options, "verbose", record.verbose);
  assignFiniteNumberOption(options, "ttlMs", record.ttlMs);
  assignRoundedNumberOption(options, "maxQueueDepth", record.maxQueueDepth, 1);
  assignRoundedNumberOption(options, "promptRetries", record.promptRetries, 0);
}

function assignBooleanOption(
  options: QueueOwnerRuntimeOptions,
  key: "terminal" | "suppressSdkConsoleErrors" | "verbose",
  value: unknown,
): void {
  if (typeof value === "boolean") {
    options[key] = value;
  }
}

function assignFiniteNumberOption(
  options: QueueOwnerRuntimeOptions,
  key: "ttlMs",
  value: unknown,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options[key] = value;
  }
}

function assignRoundedNumberOption(
  options: QueueOwnerRuntimeOptions,
  key: "maxQueueDepth" | "promptRetries",
  value: unknown,
  min: number,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options[key] = Math.max(min, Math.round(value));
  }
}

function assignQueueOwnerSessionOptions(
  options: QueueOwnerRuntimeOptions,
  rawSessionOptions: unknown,
): void {
  const sessionOpts = asRecord(rawSessionOptions);
  if (!sessionOpts) {
    return;
  }

  options.sessionOptions = {};
  assignSessionModel(options.sessionOptions, sessionOpts.model);
  // brick://ab3bf660 (W7-L12): the provenance rides WITH the pin across the owner
  // payload. Dropping it here re-creates the defect from the other side — the
  // owner would receive an explicit `--model fable` carrying no provenance and
  // fall back to the record's stale "inherited", which the belt then blocks.
  assignSessionModelSource(options.sessionOptions, sessionOpts.modelSource);
  assignSessionAllowedTools(options.sessionOptions, sessionOpts.allowedTools);
  assignSessionDisallowedTools(options.sessionOptions, sessionOpts.disallowedTools);
  assignSessionSkills(options.sessionOptions, sessionOpts.skills);
  assignSessionMaxTurns(options.sessionOptions, sessionOpts.maxTurns);
  assignSessionSystemPrompt(options.sessionOptions, sessionOpts.systemPrompt);
  assignSessionSubscription(options.sessionOptions, sessionOpts.subscription);
}

function assignSessionSubscription(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.trim().length > 0) {
    options.subscription = value;
  }
}

function assignSessionModel(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.trim().length > 0) {
    options.model = value;
  }
}

function assignSessionModelSource(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string" && value.trim().length > 0) {
    options.modelSource = value;
  }
}

function assignSessionAllowedTools(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    options.allowedTools = value.filter((tool): tool is string => typeof tool === "string");
  }
}

function assignSessionDisallowedTools(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    options.disallowedTools = value.filter((tool): tool is string => typeof tool === "string");
  }
}

function assignSessionSkills(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (Array.isArray(value)) {
    options.skills = value.filter((skill): skill is string => typeof skill === "string");
  }
}

function assignSessionMaxTurns(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    options.maxTurns = Math.max(1, Math.round(value));
  }
}

function assignSessionSystemPrompt(
  options: NonNullable<QueueOwnerRuntimeOptions["sessionOptions"]>,
  value: unknown,
): void {
  if (typeof value === "string") {
    options.systemPrompt = value;
    return;
  }

  const systemPrompt = asRecord(value);
  if (typeof systemPrompt?.append === "string") {
    options.systemPrompt = { append: systemPrompt.append };
  }
}

export async function runQueueOwnerFromEnv(env: NodeJS.ProcessEnv): Promise<void> {
  const payload = env.ACPX_QUEUE_OWNER_PAYLOAD;
  if (!payload) {
    throw new Error("missing ACPX_QUEUE_OWNER_PAYLOAD");
  }
  // brick 21f9228d — the payload carries the owner's full options, `authCredentials` included, and
  // this function is its ONLY reader. Removed from the owner's own env as soon as it is read (before
  // the parse, so even a payload that fails to parse is gone), so no child the owner spawns from
  // `{...process.env}` can inherit it — the belt to `stripAgentInheritedEnv`'s braces.
  // Test: test/queue-owner-env.test.ts "removes the payload from the env it was read from".
  delete env.ACPX_QUEUE_OWNER_PAYLOAD;
  const options = parseQueueOwnerPayload(payload);
  await runSessionQueueOwner(options);
}
