#!/usr/bin/env node

import path from "node:path";
import { Command, CommanderError } from "commander";
import {
  exitCodeForOutputErrorCode,
  normalizeOutputError,
  type NormalizedOutputError,
} from "./acp/error-normalization.js";
import { listBuiltInAgents } from "./agent-registry.js";
import { InterruptedError } from "./async-control.js";
import { takeAdmissionClassFromEnv } from "./capacity/admission.js";
import { configurePublicCli } from "./cli-public.js";
import { handlePrompt } from "./cli/command-handlers.js";
import { registerAgentCommand, registerDefaultCommands } from "./cli/command-registration.js";
import { loadResolvedConfig, suppressProjectConfigWarningForArgv } from "./cli/config.js";
import {
  addGlobalFlags,
  type FormatWords,
  parseAllowedTools,
  parseMaxTurns,
  parseTtlSeconds,
  pickRequestedFormat,
  resolveOutputPolicy,
} from "./cli/flags.js";
import { createOutputFormatter, getTextErrorRemediationHints } from "./cli/output/output.js";
import { runQueueOwnerFromEnv } from "./cli/queue/owner-env.js";
import { flushPerfMetricsCapture, installPerfMetricsCapture } from "./perf-metrics-capture.js";
import { type CallHomeFailure, emitCallHomeFailure } from "./pod/call-home.js";
import { OwnerOutsidePodError } from "./pod/owner-pod.js";
import { setSessionIndexRebuildLogSuppressed } from "./session/persistence/index.js";
import { EXIT_CODES, OUTPUT_FORMATS, type OutputFormat, type OutputPolicy } from "./types.js";
import { getAcpxVersion } from "./version.js";

export { parseAllowedTools, parseMaxTurns, parseTtlSeconds };
export { classifyConnectionStatus, formatPromptSessionBannerLine } from "./cli/output/render.js";

type SkillflagModule = typeof import("skillflag");

export const TOP_LEVEL_VERBS = new Set([
  // ⚠️ A verb missing from this set is registered as an AGENT NAME instead
  // (`configurePublicCli`), so a typo or a bogus subverb is not an error — it is
  // absorbed by the agent catch-all. Adding a top-level command means adding it
  // here IN THE SAME COMMIT.
  //
  // ⚠️ DO NOT ASSERT ON AN EXIT CODE TO TEST THIS. A previous version of this
  // comment said the fall-through "exits 0"; it does not, and the correction
  // matters more than the number. The rc reports WHICH FALLTHROUGH PATH WAS HIT,
  // never whether the command exists, and it is CWD-DEPENDENT:
  //   - in a session-free cwd the agent path finds no session (one rc),
  //   - if the arg parser rejects a flag first, that is a different rc,
  //   - and in a SESSION-BEARING cwd the token resolves a session and the
  //     remaining words are parsed as a PROMPT — a real delivery, not an error.
  // So no exit code is sound in either direction, and a guard written against
  // one passes today against a completely unregistered verb. ⇒ **Assert on
  // STDOUT CONTENT**, with `No acpx session found` as the control string that
  // must be ABSENT once the verb is registered (program TEST-PLAN IR-2).
  //
  // ⚠️ And do not probe the session-bearing case to check any of this: that path
  // sends a real delivery to whatever agent owns the cwd's session.
  //
  // `test/top-level-verbs.test.ts` enforces the set by ENUMERATING what
  // `registerDefaultCommands` actually registers, so a new top-level command is
  // caught without anyone remembering to add it to a list. That check is now
  // BIDIRECTIONAL: an entry here that no command answers is also a failure.
  //
  // ⚠️ `usage` USED TO BE IN THIS SET AND WAS DELETED
  // (https://acpx.devbox.nativai.de/?brick=f99a1b30). It was a DEAD TOKEN — the
  // real verb is `subscriptions usage` — and being claimed here meant it could
  // never register as an agent name while no command answered it. Do not
  // re-add it: the bidirectional pin now goes red on exactly that shape.
  "agents",
  "prompt",
  "exec",
  "cancel",
  "flow",
  "set-mode",
  "set",
  "sessions",
  // `seats` — the seat store's own surface: the MUTATION verbs (`set-brick`,
  // `rename`, `delete`, B2b brick 03bc080b) and `backfill` (B10 brick f65262c1),
  // all registered by the ONE `registerSeatsCommand`. This entry is the second half
  // of the two registrations that verb needs. acpx is the seat store's only writer,
  // so these verbs are what acpx-ui-side callers invoke by path; without this entry
  // the token falls through to the AGENT registry and `acpx seats delete <id>`
  // becomes a prompt delivery in any session-bearing cwd (OS brick 2e3f50b5).
  //
  // ⚠️ B2b AND B10 EACH ADDED THIS LINE, and the merge produced it TWICE — inert,
  // because this is a `Set`, which is exactly why it is worth a word: of the three
  // places the two lanes collided, this is the only one that could have survived
  // silently. De-duplicated deliberately rather than left to the Set.
  "seats",
  // `context` — the context alarm's surface (brick 4f3fa88c): fill, level, compaction point,
  // and `--alarm`, which writes the SEAT row. Registered by `registerContextCommand`.
  "context",
  // `agent-folders` — C7's filesystem migration (`agent-folders migrate`, brick 09197f03), registered by
  // `registerAgentFoldersCommand`. This entry is the second half of the two registrations that verb needs:
  // without it `acpx agent-folders bogus` is a prompt delivery to the cwd's session, not an error.
  "agent-folders",
  // `transcripts` — `transcripts dedup` / `transcripts restore` (brick 81433524), registered by
  // `registerTranscriptsCommand`. Second half of the two registrations: without it
  // `acpx transcripts bogus` is a prompt delivery to the cwd's session, not an error.
  "transcripts",
  "subscriptions",
  "profiles",
  // Without this entry `acpx models …` falls through to the AGENT registry and
  // is treated as an agent named "models" — measured on the deployed CLI before
  // this command existed: rc 4 "No acpx session found" in a session-free cwd,
  // and a PROMPT DELIVERY in a session-bearing one.
  "models",
  // `providers` — the box-scoped provider-credential read (~/.acpx/providers.json).
  // Registered by `registerProvidersCommand`; this entry is the second half of
  // the two registrations that verb needs.
  "providers",
  "status",
  // `capacity` — how many more agent sessions fit in this box's memory (brick afdb5784), registered
  // by `registerCapacityCommand`. Agents call `acpx capacity --need N` before a fan-out; without this
  // entry that line is a prompt delivery to the cwd's session.
  "capacity",
  // `jobs` — `jobs list` / `jobs end` (brick 43f79392), registered by `registerJobsCommand`.
  "jobs",
  // `people` — `people list` / `resolve` / `principal`, the box's people list and a session's recorded
  // principal, read offline (brick b0968426), registered by `registerPeopleCommand`. Second half of the two
  // registrations: without it `acpx people resolve laatz` is a prompt delivery to the cwd's session.
  "people",
  // `governor` — the runaway process-tree governor's READ-ONLY views, `status` and `scan` (brick
  // 5d7a23b6), registered by `registerGovernorCommand`. The daemon never starts through this parser
  // (it runs `dist/capacity/governor/main.js`); without this entry `acpx governor status` would be a
  // prompt delivery to the cwd's session.
  "governor",
  // `box` — `box refresh`, the control-store verb that releases this box from an agent pod too (A-17,
  // brick f2fde405), registered by `registerBoxCommand`. Second half of the two registrations: without
  // it `acpx box refresh` is a prompt delivery to the cwd's session.
  "box",
  // `output-styles` is registered top-level by `registerSharedAgentSubcommands`
  // (command-registration.ts, called with `program` from `registerDefaultCommands`)
  // and was MISSING here — brick https://acpx.devbox.nativai.de/?brick=eb9c1d1e.
  // Its six siblings from the same call (prompt, exec, cancel, set-mode, set,
  // status) were all present, which is exactly how a hand-maintained list goes
  // wrong: correct enough to look complete.
  "output-styles",
  // `model-catalogue` — same shared-subcommand registration as `output-styles`.
  "model-catalogue",
  "config",
  "help",
]);

const TOP_LEVEL_VERSION_VALUE_FLAG_VALUES = [
  "--agent",
  "--cwd",
  "--auth-policy",
  "--non-interactive-permissions",
  "--permission-policy",
  "--policy",
  "--format",
  "--model",
  "--subscription",
  "--profile",
  "--allowed-tools",
  "--max-turns",
  "--system-prompt",
  "--append-system-prompt",
  "--prompt-retries",
  "--timeout",
  "--ttl",
] as const;

const TOP_LEVEL_VERSION_VALUE_FLAGS = new Set<string>(TOP_LEVEL_VERSION_VALUE_FLAG_VALUES);

const TOP_LEVEL_VERSION_BOOLEAN_FLAGS = new Set([
  "--approve-all",
  "--approve-reads",
  "--deny-all",
  "--suppress-reads",
  "--json-strict",
  "--no-terminal",
  "--verbose",
]);

const AGENT_SCAN_VALUE_FLAG_VALUES = [...TOP_LEVEL_VERSION_VALUE_FLAG_VALUES, "--file"] as const;

const AGENT_SCAN_VALUE_FLAGS = new Set<string>(AGENT_SCAN_VALUE_FLAG_VALUES);

const AGENT_SCAN_BOOLEAN_FLAGS = new Set<string>(TOP_LEVEL_VERSION_BOOLEAN_FLAGS);

let skillflagModulePromise: Promise<SkillflagModule> | undefined;

function loadSkillflagModule(): Promise<SkillflagModule> {
  skillflagModulePromise ??= import("skillflag");
  return skillflagModulePromise;
}

function shouldMaybeHandleSkillflag(argv: string[]): boolean {
  return argv.some((token) => token === "--skill" || token.startsWith("--skill="));
}

type AgentTokenScan = {
  token?: string;
  hasAgentOverride: boolean;
};

type AgentTokenStep = {
  result?: AgentTokenScan;
  indexDelta: number;
  hasAgentOverride?: true;
};

type AgentTokenFlagScan = "agent-value" | "skip-next" | "skip" | "unknown";

function matchesLongFlagValue(token: string, flags: Iterable<string>): boolean {
  for (const flag of flags) {
    if (token.startsWith(`${flag}=`)) {
      return true;
    }
  }
  return false;
}

function classifyAgentTokenFlag(token: string): AgentTokenFlagScan {
  if (token === "--agent" || token.startsWith("--agent=")) {
    return "agent-value";
  }
  if (AGENT_SCAN_VALUE_FLAGS.has(token)) {
    return "skip-next";
  }
  if (
    AGENT_SCAN_BOOLEAN_FLAGS.has(token) ||
    matchesLongFlagValue(token, AGENT_SCAN_VALUE_FLAGS) ||
    token.startsWith("--json-strict=")
  ) {
    return "skip";
  }
  return "unknown";
}

function scanAgentTokenStep(token: string, hasAgentOverride: boolean): AgentTokenStep {
  if (token === "--") {
    return { result: { hasAgentOverride }, indexDelta: 0 };
  }
  if (!token.startsWith("-") || token === "-") {
    return { result: { token, hasAgentOverride }, indexDelta: 0 };
  }

  const flagScan = classifyAgentTokenFlag(token);
  if (flagScan === "agent-value") {
    return { indexDelta: token === "--agent" ? 1 : 0, hasAgentOverride: true };
  }
  if (flagScan === "skip-next") {
    return { indexDelta: 1 };
  }
  if (flagScan === "skip") {
    return { indexDelta: 0 };
  }
  return { result: { hasAgentOverride }, indexDelta: 0 };
}

function detectAgentToken(argv: string[]): AgentTokenScan {
  let hasAgentOverride = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const step = scanAgentTokenStep(token, hasAgentOverride);
    if (step.result) {
      return step.result;
    }
    if (step.hasAgentOverride) {
      hasAgentOverride = true;
    }
    index += step.indexDelta;
  }

  return { hasAgentOverride };
}

function detectInitialCwd(argv: string[]): string {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--cwd") {
      const next = argv[index + 1];
      if (next && next !== "--") {
        return path.resolve(next);
      }
      break;
    }

    if (token.startsWith("--cwd=")) {
      const value = token.slice("--cwd=".length).trim();
      if (value.length > 0) {
        return path.resolve(value);
      }
      break;
    }

    if (token === "--") {
      break;
    }
  }

  return process.cwd();
}

/**
 * The format the ERROR document (and the usage-error routing) will use — read from argv alone, because it must be
 * known before commander has parsed anything. It walks argv down the registered command tree (program, group, verb:
 * each token that names a subcommand moves one layer down) collecting each layer's own words, then asks
 * `pickRequestedFormat` — the same precedence the verbs run with (brick ec04ee32): the nearest layer that speaks
 * wins, `--json` beats a `--format` beside it. `--json` counts wherever it stands, so a `<verb> --json` that errors
 * is a JSON document exactly as `--format json` is, and a `--json` on a verb that has none (an unknown option) is
 * one too. `--json-strict` still means json outright. Exported for the parity test.
 */
export function detectRequestedOutputFormat(
  program: Command,
  argv: string[],
  fallback: OutputFormat,
): OutputFormat {
  let node = program;
  let words: FormatWords = {};
  const layers: FormatWords[] = [words]; // program first, the nearest command last

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      break;
    }
    if (isJsonStrictToken(token)) {
      return "json";
    }
    if (token.startsWith("-") && token !== "-") {
      index += readFlagWords(node, words, token, argv[index + 1]);
      continue;
    }
    const child = node.commands.find(
      (command) => command.name() === token || command.aliases().includes(token),
    );
    if (child) {
      node = child;
      words = {};
      layers.push(words);
    }
  }

  return pickRequestedFormat(layers.toReversed(), fallback);
}

/** Record a flag's `--json` / `--format` word into its layer; the number of following tokens it swallowed. */
function readFlagWords(
  node: Command,
  words: FormatWords,
  token: string,
  next: string | undefined,
): number {
  if (token === "--json") {
    words.json = true;
    return 0;
  }
  const format = readFormatFlagValue(token, next);
  if (format) {
    words.format = format;
  }
  return takesNextTokenAsValue(node, token, next) ? 1 : 0; // that value is not a command token
}

/** Does `token` (a flag) swallow `next` as its value? From the node's own option, else the program's known value flags. */
function takesNextTokenAsValue(node: Command, token: string, next: string | undefined): boolean {
  if (token.includes("=")) {
    return false;
  }
  const option = node.options.find(
    (candidate) => candidate.long === token || candidate.short === token,
  );
  if (option) {
    return option.required || (option.optional && next !== undefined && !next.startsWith("-"));
  }
  return token === "--agent" || AGENT_SCAN_VALUE_FLAGS.has(token);
}

function readFormatFlagValue(
  token: string,
  nextToken: string | undefined,
): OutputFormat | undefined {
  const raw = token === "--format" ? nextToken : readInlineFlagValue(token, "--format");
  return isOutputFormat(raw) ? raw : undefined;
}

function readInlineFlagValue(token: string, flag: string): string | undefined {
  if (!token.startsWith(`${flag}=`)) {
    return undefined;
  }
  return token.slice(flag.length + 1).trim();
}

function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === "string" && OUTPUT_FORMATS.includes(value as OutputFormat);
}

function isJsonStrictToken(token: string): boolean {
  return token === "--json-strict" || token.startsWith("--json-strict=");
}

function detectJsonStrict(argv: string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--") {
      break;
    }

    if (isJsonStrictToken(token)) {
      return true;
    }
  }

  return false;
}

function shouldSkipTopLevelVersionToken(token: string): boolean {
  return (
    matchesLongFlagValue(token, TOP_LEVEL_VERSION_VALUE_FLAG_VALUES) ||
    TOP_LEVEL_VERSION_BOOLEAN_FLAGS.has(token)
  );
}

function topLevelVersionTokenDecision(token: string): "version" | "stop" | "skip-next" | "skip" {
  if (token === "--version" || token === "-V") {
    return "version";
  }
  if (!token.startsWith("-") || token === "-") {
    return "stop";
  }
  if (TOP_LEVEL_VERSION_VALUE_FLAGS.has(token)) {
    return "skip-next";
  }
  if (shouldSkipTopLevelVersionToken(token)) {
    return "skip";
  }
  return "stop";
}

function isTopLevelVersionRequest(argv: string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--") {
      return false;
    }

    const decision = topLevelVersionTokenDecision(token);
    if (decision === "version") {
      return true;
    }
    if (decision === "stop") {
      return false;
    }
    if (decision === "skip-next") {
      index += 1;
    }
  }

  return false;
}

async function emitJsonErrorEvent(error: NormalizedOutputError): Promise<void> {
  const formatter = createOutputFormatter("json", {
    jsonContext: {
      sessionId: "unknown",
    },
    suppressReads: false,
  });
  formatter.onError(error);
  formatter.flush();
}

function isOutputAlreadyEmitted(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  return (error as { outputAlreadyEmitted?: unknown }).outputAlreadyEmitted === true;
}

// An error that defines a machine-readable stderr line (FORK_CUT_MOVED, brick
// 0dc53ac9) keeps it on stderr in json mode too; in text mode the error's
// message, written to stderr, IS that line.
function writeErrorStderrLine(error: unknown, outputPolicy: OutputPolicy): void {
  const stderrLine = (error as { stderrLine?: unknown } | null)?.stderrLine;
  if (typeof stderrLine === "string" && !outputPolicy.suppressNonJsonStderr) {
    process.stderr.write(`${stderrLine}\n`);
  }
}

async function emitRequestedError(
  error: unknown,
  normalized: NormalizedOutputError,
  outputPolicy: OutputPolicy,
): Promise<void> {
  if (isOutputAlreadyEmitted(error)) {
    return;
  }

  if (outputPolicy.format === "json") {
    await emitJsonErrorEvent(normalized);
    writeErrorStderrLine(error, outputPolicy);
    return;
  }

  if (!outputPolicy.suppressNonJsonStderr) {
    process.stderr.write(`${normalized.message}\n`);
    if (outputPolicy.format === "text") {
      for (const hint of getTextErrorRemediationHints(normalized)) {
        process.stderr.write(`${hint}\n`);
      }
    }
  }
}

async function runWithOutputPolicy<T>(
  _outputPolicy: OutputPolicy,
  run: () => Promise<T>,
): Promise<T> {
  return await run();
}

async function handleQueueOwnerCommand(argv: string[]): Promise<boolean> {
  installPerfMetricsCapture({
    argv: argv.slice(2),
    role: argv[2] === "__queue-owner" ? "queue_owner" : "cli",
  });

  if (argv[2] !== "__queue-owner") {
    return false;
  }

  try {
    await runQueueOwnerFromEnv(process.env);
    return true;
  } catch (error) {
    if (error instanceof OwnerOutsidePodError) {
      // C7.2 owner_outside_pod: the refusal line, then the failure line the cold-start waiter scans for.
      process.stderr.write(`${error.stderrLine}\n[acpx] queue owner failed: ${error.stderrLine}\n`);
      process.exit(error.exitCode);
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[acpx] queue owner failed: ${message}\n`);
    process.exit(EXIT_CODES.ERROR);
    return true;
  }
}

async function maybeHandleSkillflag(argv: string[]): Promise<void> {
  if (!shouldMaybeHandleSkillflag(argv)) {
    return;
  }

  const { findSkillsRoot, maybeHandleSkillflag } = await loadSkillflagModule();
  await maybeHandleSkillflag(argv, {
    skillsRoot: findSkillsRoot(import.meta.url),
    includeBundledSkill: false,
  });
}

function createProgram(requestedJsonStrict: boolean): Command {
  const program = new Command();
  program
    .name("acpx")
    .description("Headless CLI client for the Agent Client Protocol")
    .version(getAcpxVersion())
    .enablePositionalOptions()
    .showHelpAfterError();

  if (requestedJsonStrict) {
    program.configureOutput({
      writeOut: () => {
        // json-strict intentionally suppresses non-JSON stdout output.
      },
      writeErr: () => {
        // json-strict intentionally suppresses non-JSON stderr output.
      },
    });
  }

  return program;
}

/**
 * A bare command group with no action (`seats`, `box`, `flow`) makes commander show its help and exit with the
 * message "(outputHelp)", which in json mode became the USAGE document's whole message and told the caller
 * nothing. It now names the group and what it needs (brick 4a34f245). Same code, same exit — only the words.
 */
function helpError(command: Command, error: CommanderError): CommanderError {
  // commander exits 0 for help the caller ASKED for (`<group> help [leaf]`) and 1 for a bare group with no action.
  // The first is a success — the same as `--help` — not "<leaf> needs a subcommand" (brick acf6a89c, C1-b).
  return error.exitCode === 0
    ? new CommanderError(0, "commander.helpDisplayed", error.message)
    : bareGroupError(command, error);
}

function bareGroupError(group: Command, error: CommanderError): CommanderError {
  const names: string[] = [];
  for (let node: Command | null = group; node?.parent; node = node.parent) {
    names.unshift(node.name());
  }
  const subcommands = group.commands
    .map((command) => command.name())
    .filter((name) => name !== "help");
  const needs = subcommands.length > 0 ? ` (one of: ${subcommands.join(", ")})` : "";
  return new CommanderError(
    error.exitCode,
    error.code,
    `error: 'acpx ${names.join(" ")}' needs a subcommand${needs}`,
  );
}

/**
 * A usage error on a SUBCOMMAND (`agents list --bogus`, `agents list extra`) used to exit 1 with NOTHING on
 * stdout under `--json-strict` (commander's own text goes to the suppressed writer) and no JSON document in plain
 * json either: the subcommands are registered BEFORE `program.exitOverride`, and commander copies that setting at
 * creation, so a subcommand without its own exit callback called `process.exit(1)` itself, past the error
 * handler the top level already has (N1, brick bfbb74e3). In json mode every subcommand that has no callback of its
 * own now throws to `handleProgramParseError` — the SAME JSON-RPC USAGE document, exit 2, as the same mistake at
 * the top level. A command that set its own callback (people, capacity) keeps it for everything but help, which
 * is wrapped too (a bare `people` said "(outputHelp)" — C1-a). Text mode is untouched.
 */
function routeSubcommandUsageErrors(program: Command): void {
  const visit = (command: Command): void => {
    for (const child of command.commands) {
      // commander's default is `null` (it only tests truthiness), so "has none" is falsy, not `=== undefined`
      const original: unknown = Reflect.get(child, "_exitCallback");
      child.exitOverride((error) => {
        if (error.code === "commander.help") {
          throw helpError(child, error);
        }
        // a command with its OWN callback (people, capacity) keeps it for everything but the help case
        if (typeof original === "function") {
          (original as (error: CommanderError) => void)(error);
        }
        throw error;
      });
      visit(child);
    }
  };
  visit(program);
}

// A failure that carries its own C7.2 words and exit code (`atrium_away` before a create, f8214c18).
function exitOnCallHomeFailure(error: unknown, outputPolicy: OutputPolicy): void {
  const failure = (error as { callHomeFailure?: CallHomeFailure } | null)?.callHomeFailure;
  if (!failure) {
    return;
  }
  const { format, jsonStrict } = outputPolicy;
  emitCallHomeFailure(
    failure,
    format === "json" ? (jsonStrict ? "json-strict" : "json") : "text",
    (line) => void process.stderr.write(`${line}\n`),
    (line) => void process.stdout.write(`${line}\n`),
  );
  process.exit(failure.exitCode);
}

async function handleProgramParseError(
  error: unknown,
  requestedOutputPolicy: OutputPolicy,
): Promise<never> {
  if (error instanceof CommanderError) {
    if (error.code === "commander.helpDisplayed" || error.code === "commander.version") {
      process.exit(EXIT_CODES.SUCCESS);
    }

    const normalized = normalizeOutputError(error, {
      defaultCode: "USAGE",
      origin: "cli",
    });
    await emitRequestedError(error, normalized, requestedOutputPolicy);
    process.exit(exitCodeForOutputErrorCode(normalized.code));
  }

  if (error instanceof InterruptedError) {
    process.exit(EXIT_CODES.INTERRUPTED);
  }

  exitOnCallHomeFailure(error, requestedOutputPolicy);

  const normalized = normalizeOutputError(error, {
    origin: "cli",
  });
  await emitRequestedError(error, normalized, requestedOutputPolicy);
  process.exit(exitCodeForOutputErrorCode(normalized.code));
}

export async function main(argv: string[] = process.argv): Promise<void> {
  // FIRST, before anything can be spawned: the class is atrium's word about THIS invocation and
  // must not reach an owner, a harness or an agent's shell (CONCEPTION f7587c86 §16).
  takeAdmissionClassFromEnv();
  const rawArgs = normalizeLifecycleScriptArgs(argv.slice(2));
  const normalizedArgv = [argv[0] ?? "node", argv[1] ?? "acpx", ...rawArgs];

  if (await handleQueueOwnerCommand(argv)) {
    return;
  }

  if (isTopLevelVersionRequest(rawArgs)) {
    process.stdout.write(`${getAcpxVersion()}\n`);
    return;
  }

  await maybeHandleSkillflag(normalizedArgv);

  suppressProjectConfigWarningForArgv(rawArgs); // before the config load below: strict stderr stays empty (F-23)
  const config = await loadResolvedConfig(detectInitialCwd(rawArgs));
  const requestedJsonStrict = detectJsonStrict(rawArgs);
  // --json-strict promises machine-clean stderr: silence the session-index
  // full-rebuild notice (same suppression class as session banners).
  setSessionIndexRebuildLogSuppressed(requestedJsonStrict);
  const program = createProgram(requestedJsonStrict);

  addGlobalFlags(program);

  configurePublicCli({
    program,
    argv: rawArgs,
    config,
    requestedJsonStrict,
    topLevelVerbs: TOP_LEVEL_VERBS,
    listBuiltInAgents,
    detectAgentToken,
    registerAgentCommand,
    registerDefaultCommands,
    handlePromptAction: async (command, promptParts) => {
      await handlePrompt(undefined, promptParts, {}, command, config);
    },
  });

  // read off the REGISTERED tree: which token is a group or a verb is the tree's to say (brick ec04ee32)
  const requestedOutputFormat = detectRequestedOutputFormat(program, rawArgs, config.format);
  const requestedOutputPolicy = {
    ...resolveOutputPolicy(requestedOutputFormat, requestedJsonStrict),
    suppressReads: rawArgs.some((token) => token === "--suppress-reads"),
  };

  program.exitOverride((error) => {
    throw error;
  });
  if (requestedOutputPolicy.format === "json") {
    routeSubcommandUsageErrors(program);
  }

  try {
    await runWithOutputPolicy(requestedOutputPolicy, async () => {
      try {
        await program.parseAsync(normalizedArgv);
      } catch (error) {
        await handleProgramParseError(error, requestedOutputPolicy);
      }
    });
  } finally {
    flushPerfMetricsCapture();
  }
}

function normalizeLifecycleScriptArgs(rawArgs: string[]): string[] {
  if (
    rawArgs[0] === "--" &&
    (process.env.npm_lifecycle_event || process.env.npm_lifecycle_script)
  ) {
    return rawArgs.slice(1);
  }
  return rawArgs;
}
