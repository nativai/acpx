import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_AGENT_NAME, normalizeAgentName } from "../agent-registry.js";
import { isControlPod } from "../config/control-pod.js";
import { loadSubscriptionRegistry, type SubscriptionRegistry } from "../config/subscriptions.js";
import { parseMcpServers } from "../mcp-servers.js";
import { DEFAULT_PERMISSION_MODE as ENFORCED_DEFAULT_PERMISSION_MODE } from "../types.js";
import type {
  AuthPolicy,
  McpServer,
  NonInteractivePermissionPolicy,
  OutputFormat,
  PermissionMode,
} from "../types.js";

type ConfigAgentEntry = {
  command: string;
  args?: string[];
};

type ConfigFileShape = {
  defaultAgent?: unknown;
  defaultPermissions?: unknown;
  nonInteractivePermissions?: unknown;
  authPolicy?: unknown;
  ttl?: unknown;
  timeout?: unknown;
  queueMaxDepth?: unknown;
  format?: unknown;
  agents?: unknown;
  auth?: unknown;
  disableExec?: unknown;
  codexSubscriptionCap?: unknown;
  mcpServers?: unknown;
};

export type ResolvedAcpxConfig = {
  defaultAgent: string;
  defaultPermissions: PermissionMode;
  nonInteractivePermissions: NonInteractivePermissionPolicy;
  authPolicy: AuthPolicy;
  ttlMs: number;
  timeoutMs?: number;
  queueMaxDepth: number;
  format: OutputFormat;
  agents: Record<string, string>;
  auth: Record<string, string>;
  disableExec: boolean;
  codexSubscriptionCapWeeklyPercent?: number;
  mcpServers: McpServer[];
  subscriptions: SubscriptionRegistry;
  globalPath: string;
  projectPath: string;
  hasGlobalConfig: boolean;
  /** The project config file EXISTS (whether or not it was read — see `projectConfigIgnored`). */
  hasProjectConfig: boolean;
  /**
   * The project config file exists but was NOT read: on a control-role host it is workbench-writable, so it is
   * ignored (`readProjectConfigFile`). Since F-23 `--json-strict` prints no warning, so `config show` must say it
   * (brick bfbb74e3, N2). Absent ≡ false.
   */
  projectConfigIgnored?: boolean;
};

type ConfigFileLoadResult = {
  config?: ConfigFileShape;
  exists: boolean;
  /** Present on a file that exists but was deliberately not read. */
  ignored?: boolean;
};

const DEFAULT_TIMEOUT_MS = undefined;
const DEFAULT_TTL_MS = 900_000;
const DEFAULT_PERMISSION_MODE: PermissionMode = ENFORCED_DEFAULT_PERMISSION_MODE;
const DEFAULT_NON_INTERACTIVE_PERMISSION_POLICY: NonInteractivePermissionPolicy = "deny";
const DEFAULT_AUTH_POLICY: AuthPolicy = "skip";
const DEFAULT_OUTPUT_FORMAT: OutputFormat = "text";
const DEFAULT_QUEUE_MAX_DEPTH = 16;
const DEFAULT_DISABLE_EXEC = false;
const DEFAULT_CODEX_SUBSCRIPTION_CAP_WEEKLY_PERCENT = 90;
const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  "approve-all",
  "approve-reads",
  "deny-all",
]);
const VALID_NON_INTERACTIVE_PERMISSION_POLICIES = new Set<NonInteractivePermissionPolicy>([
  "deny",
  "fail",
]);
const VALID_AUTH_POLICIES = new Set<AuthPolicy>(["skip", "fail"]);
const VALID_OUTPUT_FORMATS = new Set<OutputFormat>(["text", "json", "quiet"]);

function defaultGlobalConfigPath(): string {
  return path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "config.json");
}

function projectConfigPath(cwd: string): string {
  return path.join(path.resolve(cwd), ".acpxrc.json");
}

const warnedIgnoredProjectConfigs = new Set<string>();

let projectConfigWarningSuppressed = false;

/**
 * `--json-strict` promises an EMPTY stderr (and stdout only the document). On a control-role host a project
 * `.acpxrc.json` is ignored with a one-line warning on stderr — so a strict invocation must not print it.
 * SUPPRESSED rather than moved into the JSON document: the config is ignored either way (nothing a caller
 * could act on differently), JSON documents have no shared envelope to carry a warning (a new field on every
 * command's document is a contract change), and text and plain `--format json` still say it (F-23, brick
 * 9a49e76f). Called by every entry that loads config before the command runs.
 */
export function suppressProjectConfigWarningForArgv(argv: readonly string[]): void {
  projectConfigWarningSuppressed = false;
  for (const token of argv) {
    if (token === "--") {
      return;
    }
    if (token === "--json-strict" || token.startsWith("--json-strict=")) {
      projectConfigWarningSuppressed = true;
      return;
    }
  }
}

async function readProjectConfigFile(projectPath: string): Promise<ConfigFileLoadResult> {
  if (!isControlPod()) {
    return readConfigFile(projectPath);
  }
  // Do not parse (or follow) workbench-writable config. This also makes malformed
  // JSON and symlinks inert. acpx has no parent-directory project-config lookup.
  try {
    await fs.lstat(projectPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }
  if (!warnedIgnoredProjectConfigs.has(projectPath) && !projectConfigWarningSuppressed) {
    process.stderr.write(
      `acpx: ignoring project config ${JSON.stringify(projectPath)} on the control pod; use explicit CLI options (agent pods can write the global config too, so acpx reads only its allow-listed keys).\n`,
    );
    warnedIgnoredProjectConfigs.add(projectPath);
  }
  return { exists: true, ignored: true };
}

const warnedGlobalConfigKeys = new Set<string>();

/**
 * On a control-role host, the ONLY global-config keys acpx reads, each with the validator it must pass.
 * Every value each one admits is the default or stricter. None can run code, send a credential, pick a
 * harness, weaken a gate, or degrade the whole box:
 *  - `nonInteractivePermissions`: `deny` or `fail`. Both refuse an unanswered permission request.
 *  - `disableExec`: `false` is the default; `true` is stricter.
 * None of them is used on devbox: its live file held only `{"agents": {}}` on 2026-12-05.
 *
 * ⚠️ NEVER ADD:
 *  - `agents`, `defaultAgent` (an unknown name resolves to ITSELF as the command);
 *  - `mcpServers` (commands and endpoints the adapter starts);
 *  - `auth` (each entry is written into the ADAPTER'S ENVIRONMENT under its own key: `NODE_OPTIONS`, a
 *    `*_BASE_URL`);
 *  - `defaultPermissions` (a gate), `codexSubscriptionCap` (raising it spends quota past the box's cap);
 *  - `timeout`, `ttl`, `queueMaxDepth` (measured by the check: `timeout: 0.001` failed EVERY wake on the
 *    box, and `ttl: 1e308` stopped owners from ever idle-releasing);
 *  - `format` (a box-wide default output format for every acpx call made without `--format`; not shown to
 *    be safe for atrium's parsing);
 *  - `authPolicy` (measured by the check: codex advertises `api-key`/`chat-gpt` and pi `pi_terminal_login`,
 *    and an agent pod holds no credential for any of them, so `fail` made EVERY codex/pi start throw
 *    `AuthPolicyError`).
 *
 * WHY (brick d1d9710c, MEASUREMENT.md + VERIFICATION.md): `~/.acpx/config.json` is NOT control-only.
 *  - The control pod's `~/.acpx` is the same NFS PVC subPath that every agent pod mounts read-write.
 *  - An agent pod is a control-role host too (`/etc/nativai/image-role` = `control`).
 *  - A planted `agents.claude` became the stored `agent_command` of EVERY later `claude sessions new`,
 *    other people's included.
 *  - A deny-list kept missing keys, and a malformed value in any parsed key made every acpx command throw.
 * So: an allow-list. Every other key is ignored WITHOUT PARSING; an allowed key whose value is malformed
 * falls back to its default with a warning; an unreadable or non-object FILE reads as `{}`
 * (`readGlobalConfigFile`). Test: `test/control-global-agents-guard.test.ts`.
 */
const CONTROL_GLOBAL_CONFIG_ALLOWED: Partial<
  Record<keyof ConfigFileShape, (value: unknown, sourcePath: string) => unknown>
> = {
  nonInteractivePermissions: parseNonInteractivePermissionPolicy,
  disableExec: parseDisableExec,
};

const warnedUnreadableGlobalConfig = new Set<string>();

/**
 * The global config file. On a control-role host, a file that exists but cannot be read or is not a JSON
 * object (`{`, `[]`, `5`, a directory) reads as `{}`, with one warning line and no value. Anywhere else it
 * throws, as before. An agent pod can write that file, and a throw here failed every acpx command on the
 * box (VERIFICATION.md Round 2).
 */
async function readGlobalConfigFile(filePath: string): Promise<ConfigFileLoadResult> {
  if (!isControlPod()) {
    return readConfigFile(filePath);
  }
  try {
    return await readConfigFile(filePath);
  } catch {
    if (!warnedUnreadableGlobalConfig.has(filePath) && !projectConfigWarningSuppressed) {
      process.stderr.write(
        `acpx: ignoring unreadable or non-object global config ${JSON.stringify(filePath)} on a control-role host; using built-in defaults.\n`,
      );
      warnedUnreadableGlobalConfig.add(filePath);
    }
    return { exists: true, config: {} };
  }
}

function controlAllowedGlobalConfig(
  config: ConfigFileShape | undefined,
  sourcePath: string,
): ConfigFileShape | undefined {
  if (!config || !isControlPod()) {
    return config;
  }
  const kept: Record<string, unknown> = {};
  const ignored: string[] = [];
  const malformed: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    const validate = Object.hasOwn(CONTROL_GLOBAL_CONFIG_ALLOWED, key)
      ? CONTROL_GLOBAL_CONFIG_ALLOWED[key as keyof ConfigFileShape]
      : undefined;
    if (!validate) {
      ignored.push(key);
    } else if (isValidConfigValue(validate, value, sourcePath)) {
      kept[key] = value;
    } else {
      malformed.push(key);
    }
  }
  warnGlobalConfigKeys(ignored, malformed, sourcePath);
  return kept as ConfigFileShape;
}

function isValidConfigValue(
  validate: (value: unknown, sourcePath: string) => unknown,
  value: unknown,
  sourcePath: string,
): boolean {
  try {
    validate(value, sourcePath);
    return true;
  } catch {
    return false;
  }
}

/** Names KEYS, JSON-quoted (one line whatever a planted key holds), never a value. */
function warnGlobalConfigKeys(
  ignored: readonly string[],
  malformed: readonly string[],
  sourcePath: string,
): void {
  if (
    (ignored.length === 0 && malformed.length === 0) ||
    warnedGlobalConfigKeys.has(sourcePath) ||
    projectConfigWarningSuppressed
  ) {
    return;
  }
  const quote = (keys: readonly string[]) => keys.map((key) => JSON.stringify(key)).join(", ");
  const where = `global config ${JSON.stringify(sourcePath)} on a control-role host`;
  if (ignored.length > 0) {
    process.stderr.write(
      `acpx: ignoring ${quote(ignored)} in ${where}: agent pods can write that file, so acpx reads only its allow-listed keys.\n`,
    );
  }
  if (malformed.length > 0) {
    process.stderr.write(
      `acpx: invalid ${quote(malformed)} in ${where}; using the default instead.\n`,
    );
  }
  warnedGlobalConfigKeys.add(sourcePath);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTtlMs(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid config ttl in ${sourcePath}: expected non-negative seconds`);
  }
  return Math.round(value * 1_000);
}

function parseTimeoutMs(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid config timeout in ${sourcePath}: expected positive seconds or null`);
  }
  return Math.round(value * 1_000);
}

function parseQueueMaxDepth(value: unknown, sourcePath: string): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new Error(`Invalid config queueMaxDepth in ${sourcePath}: expected positive integer`);
  }
  return value as number;
}

function parsePermissionMode(value: unknown, sourcePath: string): PermissionMode | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_PERMISSION_MODES.has(value as PermissionMode)) {
    throw new Error(
      `Invalid config defaultPermissions in ${sourcePath}: expected approve-all, approve-reads, or deny-all`,
    );
  }
  return value as PermissionMode;
}

function parseNonInteractivePermissionPolicy(
  value: unknown,
  sourcePath: string,
): NonInteractivePermissionPolicy | undefined {
  if (value == null) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    !VALID_NON_INTERACTIVE_PERMISSION_POLICIES.has(value as NonInteractivePermissionPolicy)
  ) {
    throw new Error(
      `Invalid config nonInteractivePermissions in ${sourcePath}: expected deny or fail`,
    );
  }
  return value as NonInteractivePermissionPolicy;
}

function parseAuthPolicy(value: unknown, sourcePath: string): AuthPolicy | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_AUTH_POLICIES.has(value as AuthPolicy)) {
    throw new Error(`Invalid config authPolicy in ${sourcePath}: expected skip or fail`);
  }
  return value as AuthPolicy;
}

function parseOutputFormat(value: unknown, sourcePath: string): OutputFormat | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_OUTPUT_FORMATS.has(value as OutputFormat)) {
    throw new Error(`Invalid config format in ${sourcePath}: expected text, json, or quiet`);
  }
  return value as OutputFormat;
}

function parseDefaultAgent(value: unknown, sourcePath: string): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config defaultAgent in ${sourcePath}: expected non-empty string`);
  }
  return normalizeAgentName(value);
}

function parseAgents(value: unknown, sourcePath: string): Record<string, string> | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error(`Invalid config agents in ${sourcePath}: expected object`);
  }

  const parsed: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!isObject(raw)) {
      throw new Error(
        `Invalid config agents.${name} in ${sourcePath}: expected object with command`,
      );
    }
    const command = raw.command;
    if (typeof command !== "string" || command.trim().length === 0) {
      throw new Error(
        `Invalid config agents.${name}.command in ${sourcePath}: expected non-empty string`,
      );
    }
    const args = parseAgentArgs(raw.args, name, sourcePath);
    parsed[normalizeAgentName(name)] =
      args.length > 0 ? `${command.trim()} ${args.map(quoteCommandArg).join(" ")}` : command.trim();
  }

  return parsed;
}

function parseAgentArgs(value: unknown, agentName: string, sourcePath: string): string[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(
      `Invalid config agents.${agentName}.args in ${sourcePath}: expected array of strings`,
    );
  }
  return value.map((arg, index) => {
    if (typeof arg !== "string") {
      throw new Error(
        `Invalid config agents.${agentName}.args[${index}] in ${sourcePath}: expected string`,
      );
    }
    return arg;
  });
}

function quoteCommandArg(value: string): string {
  return JSON.stringify(value);
}

function parseAuth(value: unknown, sourcePath: string): Record<string, string> | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isObject(value)) {
    throw new Error(`Invalid config auth in ${sourcePath}: expected object`);
  }

  const parsed: Record<string, string> = {};
  for (const [methodId, rawCredential] of Object.entries(value)) {
    if (typeof rawCredential !== "string" || rawCredential.trim().length === 0) {
      throw new Error(
        `Invalid config auth.${methodId} in ${sourcePath}: expected non-empty string`,
      );
    }
    parsed[methodId] = rawCredential;
  }
  return parsed;
}

function parseDisableExec(value: unknown, sourcePath: string): boolean | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`Invalid config disableExec in ${sourcePath}: expected boolean`);
  }
  return value;
}

function parseCodexSubscriptionCapWeeklyPercent(
  value: unknown,
  sourcePath: string,
): number | undefined {
  if (value == null) {
    return undefined;
  }
  if (!isObject(value) || typeof value.weeklyCapPercent !== "number") {
    throw new Error(
      `Invalid config codexSubscriptionCap in ${sourcePath}: expected object with weeklyCapPercent`,
    );
  }
  if (
    !Number.isFinite(value.weeklyCapPercent) ||
    value.weeklyCapPercent <= 0 ||
    value.weeklyCapPercent > 100
  ) {
    throw new Error(
      `Invalid config codexSubscriptionCap.weeklyCapPercent in ${sourcePath}: expected number > 0 and <= 100`,
    );
  }
  return value.weeklyCapPercent;
}

async function readConfigFile(filePath: string): Promise<ConfigFileLoadResult> {
  try {
    const payload = await fs.readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON in ${filePath}: ${reason}`, {
        cause: error,
      });
    }

    if (!isObject(parsed)) {
      throw new Error(`Invalid config in ${filePath}: expected top-level JSON object`);
    }
    return {
      config: parsed as ConfigFileShape,
      exists: true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }
}

function mergeAgents(
  globalAgents: Record<string, string> | undefined,
  projectAgents: Record<string, string> | undefined,
): Record<string, string> {
  return {
    ...globalAgents,
    ...projectAgents,
  };
}

function mergeAuth(
  globalAuth: Record<string, string> | undefined,
  projectAuth: Record<string, string> | undefined,
): Record<string, string> {
  return {
    ...globalAuth,
    ...projectAuth,
  };
}

export async function loadResolvedConfig(cwd: string): Promise<ResolvedAcpxConfig> {
  const globalPath = defaultGlobalConfigPath();
  const projectPath = projectConfigPath(cwd);

  const [globalResult, projectResult] = await Promise.all([
    readGlobalConfigFile(globalPath),
    readProjectConfigFile(projectPath),
  ]);

  const globalConfig = controlAllowedGlobalConfig(globalResult.config, globalPath);
  const projectConfig = projectResult.config;

  const scalar = resolveScalarConfigValues(projectConfig, projectPath, globalConfig, globalPath);

  const agents = mergeAgents(
    parseAgents(globalConfig?.agents, globalPath),
    parseAgents(projectConfig?.agents, projectPath),
  );
  const auth = mergeAuth(
    parseAuth(globalConfig?.auth, globalPath),
    parseAuth(projectConfig?.auth, projectPath),
  );

  const mcpServers = resolveMcpServers(projectConfig, projectPath, globalConfig, globalPath);
  const disableExec = resolveDisableExec(projectConfig, projectPath, globalConfig, globalPath);

  return {
    ...scalar,
    agents,
    auth,
    disableExec,
    codexSubscriptionCapWeeklyPercent: resolveCodexSubscriptionCapWeeklyPercent(
      globalConfig,
      globalPath,
    ),
    mcpServers,
    subscriptions: loadSubscriptionRegistry(),
    globalPath,
    projectPath,
    hasGlobalConfig: globalResult.exists,
    hasProjectConfig: projectResult.exists,
    ...(projectResult.ignored === true ? { projectConfigIgnored: true } : {}),
  };
}

function resolveCodexSubscriptionCapWeeklyPercent(
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): number {
  return (
    parseCodexSubscriptionCapWeeklyPercent(globalConfig?.codexSubscriptionCap, globalPath) ??
    DEFAULT_CODEX_SUBSCRIPTION_CAP_WEEKLY_PERCENT
  );
}

function resolveScalarConfigValues(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): Pick<
  ResolvedAcpxConfig,
  | "defaultAgent"
  | "defaultPermissions"
  | "nonInteractivePermissions"
  | "authPolicy"
  | "ttlMs"
  | "timeoutMs"
  | "queueMaxDepth"
  | "format"
> {
  return {
    defaultAgent: resolveDefaultAgent(projectConfig, projectPath, globalConfig, globalPath),
    defaultPermissions: resolveDefaultPermissions(
      projectConfig,
      projectPath,
      globalConfig,
      globalPath,
    ),
    nonInteractivePermissions: resolveNonInteractivePermissions(
      projectConfig,
      projectPath,
      globalConfig,
      globalPath,
    ),
    authPolicy: resolveAuthPolicy(projectConfig, projectPath, globalConfig, globalPath),
    ttlMs: resolveTtlMs(projectConfig, projectPath, globalConfig, globalPath),
    timeoutMs: resolveTimeoutMs(projectConfig, projectPath, globalConfig, globalPath),
    queueMaxDepth: resolveQueueMaxDepth(projectConfig, projectPath, globalConfig, globalPath),
    format: resolveFormat(projectConfig, projectPath, globalConfig, globalPath),
  };
}

function resolveDefaultAgent(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): string {
  return (
    parseDefaultAgent(projectConfig?.defaultAgent, projectPath) ??
    parseDefaultAgent(globalConfig?.defaultAgent, globalPath) ??
    DEFAULT_AGENT_NAME
  );
}

function resolveDefaultPermissions(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): PermissionMode {
  return (
    parsePermissionMode(projectConfig?.defaultPermissions, projectPath) ??
    parsePermissionMode(globalConfig?.defaultPermissions, globalPath) ??
    DEFAULT_PERMISSION_MODE
  );
}

function resolveNonInteractivePermissions(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): NonInteractivePermissionPolicy {
  return (
    parseNonInteractivePermissionPolicy(projectConfig?.nonInteractivePermissions, projectPath) ??
    parseNonInteractivePermissionPolicy(globalConfig?.nonInteractivePermissions, globalPath) ??
    DEFAULT_NON_INTERACTIVE_PERMISSION_POLICY
  );
}

function resolveAuthPolicy(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): AuthPolicy {
  return (
    parseAuthPolicy(projectConfig?.authPolicy, projectPath) ??
    parseAuthPolicy(globalConfig?.authPolicy, globalPath) ??
    DEFAULT_AUTH_POLICY
  );
}

function resolveTtlMs(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): number {
  return (
    parseTtlMs(projectConfig?.ttl, projectPath) ??
    parseTtlMs(globalConfig?.ttl, globalPath) ??
    DEFAULT_TTL_MS
  );
}

function resolveQueueMaxDepth(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): number {
  return (
    parseQueueMaxDepth(projectConfig?.queueMaxDepth, projectPath) ??
    parseQueueMaxDepth(globalConfig?.queueMaxDepth, globalPath) ??
    DEFAULT_QUEUE_MAX_DEPTH
  );
}

function resolveFormat(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): OutputFormat {
  return (
    parseOutputFormat(projectConfig?.format, projectPath) ??
    parseOutputFormat(globalConfig?.format, globalPath) ??
    DEFAULT_OUTPUT_FORMAT
  );
}

function hasConfigKey(config: ConfigFileShape | undefined, key: keyof ConfigFileShape): boolean {
  return config != null && Object.prototype.hasOwnProperty.call(config, key);
}

function resolveTimeoutMs(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): number | undefined {
  if (hasConfigKey(projectConfig, "timeout")) {
    return parseTimeoutMs(projectConfig?.timeout, projectPath);
  }
  if (hasConfigKey(globalConfig, "timeout")) {
    return parseTimeoutMs(globalConfig?.timeout, globalPath);
  }
  return DEFAULT_TIMEOUT_MS;
}

function resolveMcpServers(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): McpServer[] {
  if (hasConfigKey(projectConfig, "mcpServers")) {
    return parseMcpServers(projectConfig?.mcpServers, projectPath);
  }
  if (hasConfigKey(globalConfig, "mcpServers")) {
    return parseMcpServers(globalConfig?.mcpServers, globalPath);
  }
  return [];
}

function resolveDisableExec(
  projectConfig: ConfigFileShape | undefined,
  projectPath: string,
  globalConfig: ConfigFileShape | undefined,
  globalPath: string,
): boolean {
  return (
    parseDisableExec(projectConfig?.disableExec, projectPath) ??
    parseDisableExec(globalConfig?.disableExec, globalPath) ??
    DEFAULT_DISABLE_EXEC
  );
}

export function toConfigDisplay(config: ResolvedAcpxConfig): {
  defaultAgent: string;
  defaultPermissions: PermissionMode;
  nonInteractivePermissions: NonInteractivePermissionPolicy;
  authPolicy: AuthPolicy;
  ttl: number;
  timeout: number | null;
  queueMaxDepth: number;
  format: OutputFormat;
  agents: Record<string, ConfigAgentEntry>;
  authMethods: string[];
  disableExec: boolean;
  codexSubscriptionCap: { weeklyCapPercent: number };
} {
  const agents: Record<string, ConfigAgentEntry> = {};
  for (const [name, command] of Object.entries(config.agents)) {
    agents[name] = { command };
  }

  return {
    defaultAgent: config.defaultAgent,
    defaultPermissions: config.defaultPermissions,
    nonInteractivePermissions: config.nonInteractivePermissions,
    authPolicy: config.authPolicy,
    ttl: Math.round(config.ttlMs / 1_000),
    timeout: config.timeoutMs == null ? null : config.timeoutMs / 1_000,
    queueMaxDepth: config.queueMaxDepth,
    format: config.format,
    agents,
    authMethods: Object.keys(config.auth).toSorted(),
    disableExec: config.disableExec,
    codexSubscriptionCap: {
      weeklyCapPercent:
        config.codexSubscriptionCapWeeklyPercent ?? DEFAULT_CODEX_SUBSCRIPTION_CAP_WEEKLY_PERCENT,
    },
  };
}

export async function initGlobalConfigFile(): Promise<{
  path: string;
  created: boolean;
}> {
  const configPath = defaultGlobalConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });

  try {
    await fs.access(configPath);
    return {
      path: configPath,
      created: false,
    };
  } catch {
    // file does not exist yet
  }

  const payload = {
    defaultAgent: DEFAULT_AGENT_NAME,
    defaultPermissions: "approve-all",
    nonInteractivePermissions: "deny",
    authPolicy: "skip",
    ttl: 900,
    timeout: null,
    queueMaxDepth: DEFAULT_QUEUE_MAX_DEPTH,
    format: "text",
    agents: {},
    auth: {},
    codexSubscriptionCap: { weeklyCapPercent: DEFAULT_CODEX_SUBSCRIPTION_CAP_WEEKLY_PERCENT },
  };

  await fs.writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return {
    path: configPath,
    created: true,
  };
}
