#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AgentSideConnection,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type Agent,
  type AgentSideConnection as AgentConnection,
  type ContentBlock,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionId,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionModelState,
} from "@agentclientprotocol/sdk";
import { TURN_CONTEXT_OPEN_TAG } from "../src/acp/turn-context.js";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";

type ParsedCommand = {
  command: string;
  args: string[];
};

type MockAgentOptions = {
  hangOnNewSession: boolean;
  /** UMQ A1 — hold `initialize` this long: a deterministic "the adapter is still connecting" window. */
  initializeDelayMs?: number;
  /** brick 6f461fe4 — hold `initialize` while this file exists: a "still connecting" window the
   *  test opens AFTER `sessions new` and holds open for as long as it needs, independent of load. */
  initializeHoldFile?: string;
  /** brick 074a1bd9 — fail `session/new` the way a pi-acp with a dead pi does.
   *  The string, when set, names the extension file pi dies on — pi loads every
   *  extension and aborts on the unloadable one, which is not necessarily the
   *  alphabetically first (acpx's own builtin sorts before most box files). */
  failNewSessionOnSeededExtension: boolean;
  failNewSessionExtensionName?: string;
  newSessionMeta?: Record<string, string>;
  loadSessionMeta?: Record<string, string>;
  resumeSessionMeta?: Record<string, string>;
  /** Codex-style ONE writer per thread, across PROCESSES: a lock file per session
   *  in this directory. A second agent process that creates/loads/resumes a session
   *  whose lock another LIVE process holds fails with codex's own
   *  `thread … already has an active writer`. */
  singleWriterDir?: string;
  supportsLoadSession: boolean;
  supportsResumeSession: boolean;
  supportsForkSession: boolean;
  /** Like the real Claude adapter: `session/fork` throws resourceNotFound(<the NEW fork id>) when
   *  `<CLAUDE_CONFIG_DIR>/projects/<slug(request cwd)>/<source id>.jsonl` is missing (brick 765510a3). */
  claudeForkRequiresSourceTranscript: boolean;
  supportsCloseSession: boolean;
  supportsListSessions: boolean;
  listPageSize: number;
  closeSessionMarker?: string;
  closeCancelsPrompt: boolean;
  loadSessionNotFound: boolean;
  resumeSessionNotFound: boolean;
  loadSessionFailsOnEmpty: boolean;
  setSessionModeFails: boolean;
  setSessionModeInvalidParams: boolean;
  setSessionConfigInvalidParams: boolean;
  setSessionModelFails: boolean;
  setSessionModelInvalidParams: boolean;
  advertiseConfigOptions: boolean;
  /** `--advertise-output-style`: add Claude's `outputStyle` select to the config options. */
  advertiseOutputStyle: boolean;
  advertiseModels: boolean;
  replayLoadSessionUpdates: boolean;
  loadReplayText: string;
  ignoreSigterm: boolean;
  envDumpFile?: string;
  /**
   * `--snapshot-pi-models <dest>`: at spawn, copy `$PI_CODING_AGENT_DIR/models.json`
   * — the pi config acpx wrote for THIS session — to `<dest>`, so a test can read it
   * after the owner has released and removed the config dir.
   */
  snapshotPiModels?: string;
  /**
   * Extra environment variable NAMES to include in the env dump, beyond the
   * ACPX_* / CLAUDE_CONFIG_DIR default. Needed because the
   * default is an ALLOWLIST, so a test asserting on any other name silently
   * reads `undefined` — which looks exactly like "acpx did not set it".
   */
  envDumpExtra?: string[];
  operationLogFile?: string;
  /**
   * brick 5c44d8ba — also log `session/set_config_option` to the operation log. Opt-in: rows that
   * assert the exact method list (codex exec in cli.test.ts) must not see a new entry.
   */
  logConfigOptionOps?: boolean;
  /**
   * brick a3e0ca0c — also log `session/set_mode` (with its `modeId`, accepted or not) to the operation
   * log. Opt-in for the same reason as `logConfigOptionOps`: rows asserting an exact method list.
   */
  logModeOps?: boolean;
  /**
   * brick d1d9710c — also log the `mcpServers` acpx sent in `session/new`. Opt-in so every existing
   * `session/new` operation-log row stays byte-identical.
   */
  logMcpServers?: boolean;
  /**
   * brick e0fc06d8 — `--push-config-on-set-model`: after a successful `session/set_model`, push
   * `config_option_update` with the full rebuilt list, as claude-agent-acp 356a1ed and pi-acp do.
   * Opt-in so every existing operation-log row stays byte-identical.
   */
  pushConfigOnSetModel?: boolean;
  /**
   * brick 21b73df0 — `--park-concurrent-prompts`: claude-agent-acp's promptQueueing. A prompt that arrives while
   * another runs is PARKED (recorded on arrival) until that one ends, then runs; `session/cancel` answers every
   * parked prompt `cancelled` at once and aborts the running one. The cancel is recorded in the operation log too.
   * Opt-in, so the abort-on-arrival handover every other row relies on is unchanged.
   */
  parkConcurrentPrompts?: boolean;
  /**
   * brick 21b73df0 — `--withdraw-parked-on-cancel` (with `--park-concurrent-prompts`): a parked prompt the cancel
   * answers carries claude-agent-acp's positive mark, `{ stopReason: "cancelled", _meta: { withdrawn: true } }`.
   */
  withdrawParkedOnCancel?: boolean;
  claudeAgentAcp: boolean;
  /**
   * brick 94d01658 — `--config-op-requires-registered-session`: a `session/set_config_option` on a
   * session id this adapter never created, forked, loaded or resumed fails the way claude-agent-acp
   * 842fb79 answers one on a durable fork id it has not registered (measured on devbox, 2026-11-23):
   * `-32603 Internal error: Failed to resume forked session <id> for config op: …`. Without it the
   * mock silently creates state for any id, so the eager effort set on a durable fork succeeds here
   * while it fails in production. Opt-in, so every other row is unchanged.
   */
  configOpRequiresRegisteredSession?: boolean;
  expectedForkMeta?: unknown;
  /**
   * brick ebfe4c3c — the `model` select's options, read from a JSON file
   * (`[{value,name,description}, …]`), REPLACING the built-in list. This is how a
   * test makes the mock advertise what the real claude adapter does
   * ("Opus 5.5 · Best for everyday, complex tasks") — or a version no binary has
   * shipped, to prove the label follows the advertisement with zero code edits.
   */
  modelAdvertisement?: { value: string; name: string; description?: string }[];
};

type SessionState = {
  pendingPrompt?: AbortController;
  /** `--park-concurrent-prompts`: resolve `true` = cancelled, `false` = the running prompt ended, run now. */
  parked?: Array<(cancelled: boolean) => void>;
  hasCompletedPrompt: boolean;
  modeId: string;
  configValues: Record<string, string | boolean>;
  transientPromptAttempts: Record<string, number>;
  modelId: string;
};

class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (error && typeof error === "object") {
    const fromMessage = (error as { message?: unknown }).message;
    if (typeof fromMessage === "string" && fromMessage.trim().length > 0) {
      return fromMessage;
    }

    const fromNested = (
      error as {
        error?: {
          message?: unknown;
        };
      }
    ).error?.message;
    if (typeof fromNested === "string" && fromNested.trim().length > 0) {
      return fromNested;
    }

    try {
      return JSON.stringify(error);
    } catch {
      // ignore serialization failure and fall through
    }
  }
  return String(error);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(([left], [right]) =>
      left.localeCompare(right),
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function assertJsonEqual(actual: unknown, expected: unknown, label: string): void {
  const actualJson = stableJson(actual);
  const expectedJson = stableJson(expected);
  if (actualJson !== expectedJson) {
    throw new Error(`Unexpected ${label}: expected ${expectedJson}, received ${actualJson}`);
  }
}

/**
 * acpx's per-turn context (`src/acp/turn-context.ts`) arrives as its OWN first text block, ahead of the user's
 * blocks. A real agent reads it as system context, not as the user's command, so the mock splits it off: the
 * operation log records it as `turnContext` and `text` stays the user's words, which is what every command
 * dispatch and every `entry.text === …` assertion means. (P3a: a failed primer — the `/nonexistent` primer
 * idiom these tests use — now arms an OS notice on that channel.)
 */
function splitTurnContext(prompt: ContentBlock[]): {
  turnContext?: string;
  userPrompt: ContentBlock[];
} {
  const [first, ...rest] = prompt;
  if (first?.type === "text" && first.text.startsWith(TURN_CONTEXT_OPEN_TAG)) {
    return { turnContext: first.text, userPrompt: rest };
  }
  return { userPrompt: prompt };
}

function getPromptText(prompt: ContentBlock[]): string {
  const parts: string[] = [];

  for (const block of prompt) {
    if (block.type === "text") {
      parts.push(block.text);
    }
  }

  return parts.join("").trim();
}

function describePromptBlocks(prompt: ContentBlock[]): string {
  return JSON.stringify(
    prompt.map((block) => {
      switch (block.type) {
        case "text":
          return { type: "text", text: block.text };
        case "image":
          return { type: "image", mimeType: block.mimeType, bytes: block.data.length };
        case "audio":
          return { type: "audio", mimeType: block.mimeType, bytes: block.data.length };
        case "resource_link":
          return { type: "resource_link", uri: block.uri };
        case "resource":
          return {
            type: "resource",
            uri: block.resource.uri,
            hasText: "text" in block.resource && typeof block.resource.text === "string",
          };
        default:
          return { type: (block as { type: string }).type };
      }
    }),
  );
}

function splitCommandLine(value: string): ParsedCommand {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (const ch of value) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }

    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        parts.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (escaping) {
    current += "\\";
  }

  if (quote) {
    throw new Error(`Invalid command line: ${value}`);
  }

  if (current.length > 0) {
    parts.push(current);
  }

  if (parts.length === 0) {
    throw new Error("Command is required");
  }

  return {
    command: parts[0],
    args: parts.slice(1),
  };
}

// brick 901ecf75 — the next prompt's arrival aborts `signal`. Bounded, so a row that never
// injects cannot hang its adapter.
async function waitForHandover(signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 20_000);
    if (signal.aborted) {
      clearTimeout(timer);
      resolve();
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

// The JSON-RPC error claude-agent-acp returned for session 087544e1's injected prompt, verbatim.
function weeklyLimitError(withErrorKind: boolean): RequestError {
  return new RequestError(
    -32603,
    "Internal error: You've hit your weekly limit · resets Oct 14, 7pm (UTC)",
    withErrorKind ? { errorKind: "rate_limit" } : {},
  );
}

function assertNotCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new CancelledError();
  }
}

async function sleepWithCancel(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return;
  }

  assertNotCancelled(signal);

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const finish = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      run();
    };

    const onAbort = () => {
      finish(() => reject(new CancelledError()));
    };

    const timer = setTimeout(() => {
      finish(() => resolve());
    }, ms);

    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        onAbort();
      },
      { once: true },
    );
  });
}

// brick fc9eea92 — a HELD prompt: the turn blocks until the test creates `releaseFile`, so "the prompt
// is in flight" is a state the test holds open for as long as it needs, independent of box load (a
// `sleep <ms>` prompt finishes on a clock, and under load the row that reads it in flight loses the
// race). Cancel-aware like `sleep`. The cap keeps a test that died before releasing from stranding an
// owner on a held turn forever; it sits ABOVE the history wait of the row that uses it
// (HELD_PROMPT_HISTORY_WAIT_MS, 180 s), so the hold can never give up before that wait does.
// `<releaseFile>.holding` is written once the hold has ENGAGED (the release file did not exist when the
// turn arrived): the row waits for it before it asserts "in flight", and a release file that already
// existed — a hold that never engaged — never produces it.
const HOLD_UNTIL_FILE_CAP_MS = 300_000;

async function holdUntilFile(releaseFile: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + HOLD_UNTIL_FILE_CAP_MS;
  let engaged = false;
  while (!existsSync(releaseFile)) {
    if (Date.now() >= deadline) {
      throw new Error(`hold-until-file: ${releaseFile} never appeared`);
    }
    if (!engaged) {
      writeFileSync(`${releaseFile}.holding`, "");
      engaged = true;
    }
    await sleepWithCancel(25, signal);
  }
}

function parseOptionValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  return value.trim();
}

function parsePositiveIntegerOption(args: string[], index: number, flag: string): number {
  const value = parseOptionValue(args, index, flag);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type MetaFlagTarget = "newSessionMeta" | "loadSessionMeta" | "resumeSessionMeta";

type MetaFlagSpec = {
  target: MetaFlagTarget;
  key: string;
  supportsLoadSession?: boolean;
  supportsResumeSession?: boolean;
};

const META_FLAG_SPECS: Record<string, MetaFlagSpec> = {
  "--runtime-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--provider-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--codex-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--claude-session-id": {
    target: "newSessionMeta",
    key: "agentSessionId",
  },
  "--load-runtime-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-provider-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-codex-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--load-claude-session-id": {
    target: "loadSessionMeta",
    key: "agentSessionId",
    supportsLoadSession: true,
  },
  "--resume-runtime-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-provider-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-codex-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
  "--resume-claude-session-id": {
    target: "resumeSessionMeta",
    key: "agentSessionId",
    supportsResumeSession: true,
  },
};

function parseMockAgentOptions(argv: string[]): MockAgentOptions {
  const newSessionMeta: Record<string, string> = {};
  const loadSessionMeta: Record<string, string> = {};
  const resumeSessionMeta: Record<string, string> = {};
  let supportsLoadSession = false;
  let supportsResumeSession = false;
  let supportsForkSession = false;
  let claudeForkRequiresSourceTranscript = false;
  let supportsCloseSession = false;
  let supportsListSessions = false;
  let listPageSize = 100;
  let closeSessionMarker: string | undefined;
  let closeCancelsPrompt = false;
  let loadSessionNotFound = false;
  let resumeSessionNotFound = false;
  let loadSessionFailsOnEmpty = false;
  let singleWriterDir: string | undefined;
  let setSessionModeFails = false;
  let setSessionModeInvalidParams = false;
  let setSessionConfigInvalidParams = false;
  let setSessionModelFails = false;
  let setSessionModelInvalidParams = false;
  let advertiseConfigOptions = false;
  let advertiseOutputStyle = false;
  let advertiseModels = false;
  let replayLoadSessionUpdates = false;
  let loadReplayText = "replayed load session update";
  let ignoreSigterm = false;
  let hangOnNewSession = false;
  let initializeDelayMs: number | undefined;
  let initializeHoldFile: string | undefined;
  let failNewSessionOnSeededExtension = false;
  let failNewSessionExtensionName: string | undefined;
  let envDumpFile: string | undefined;
  let snapshotPiModels: string | undefined;
  let envDumpExtra: string[] | undefined;
  let operationLogFile: string | undefined;
  let logConfigOptionOps = false;
  let logModeOps = false;
  let logMcpServers = false;
  let parkConcurrentPrompts = false;
  let withdrawParkedOnCancel = false;
  let pushConfigOnSetModel = false;
  let claudeAgentAcp = false;
  let configOpRequiresRegisteredSession = false;
  let expectedForkMeta: unknown;
  let modelAdvertisement: MockAgentOptions["modelAdvertisement"];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === "--single-writer-dir") {
      singleWriterDir = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--supports-load-session") {
      supportsLoadSession = true;
      continue;
    }

    if (token === "--supports-resume-session") {
      supportsResumeSession = true;
      continue;
    }

    if (token === "--supports-fork-session") {
      supportsForkSession = true;
      continue;
    }

    if (token === "--claude-fork-requires-source-transcript") {
      claudeForkRequiresSourceTranscript = true;
      continue;
    }

    if (token === "--load-session-fails-on-empty") {
      supportsLoadSession = true;
      loadSessionFailsOnEmpty = true;
      continue;
    }

    if (token === "--load-session-not-found") {
      supportsLoadSession = true;
      loadSessionNotFound = true;
      continue;
    }

    if (token === "--resume-session-not-found") {
      supportsResumeSession = true;
      resumeSessionNotFound = true;
      continue;
    }

    if (token === "--set-session-mode-fails") {
      setSessionModeFails = true;
      continue;
    }

    if (token === "--set-session-mode-invalid-params") {
      setSessionModeInvalidParams = true;
      continue;
    }

    if (token === "--set-session-config-invalid-params") {
      setSessionConfigInvalidParams = true;
      continue;
    }

    if (token === "--set-session-model-fails") {
      setSessionModelFails = true;
      advertiseModels = true;
      continue;
    }

    if (token === "--set-session-model-invalid-params") {
      setSessionModelInvalidParams = true;
      advertiseModels = true;
      continue;
    }

    if (token === "--advertise-models") {
      advertiseModels = true;
      continue;
    }

    // brick c005f028 — extra ids appended to the advertised model list (comma-separated), so a
    // pi-classified mock can advertise pi's real `openrouter/<slug>` form and a row can read WHICH
    // id reached `session/set_model`.
    if (token === "--extra-models") {
      AVAILABLE_MODELS.push(...parseOptionValue(argv, index + 1, token).split(","));
      advertiseModels = true;
      index += 1;
      continue;
    }

    if (token === "--advertise-config-options") {
      advertiseConfigOptions = true;
      continue;
    }

    if (token === "--advertise-output-style") {
      advertiseOutputStyle = true;
      continue;
    }

    if (token === "--replay-load-session-updates") {
      supportsLoadSession = true;
      replayLoadSessionUpdates = true;
      continue;
    }

    if (token === "--supports-close-session") {
      supportsCloseSession = true;
      continue;
    }

    if (token === "--supports-list-sessions") {
      supportsListSessions = true;
      continue;
    }

    if (token === "--list-page-size") {
      supportsListSessions = true;
      listPageSize = parsePositiveIntegerOption(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--close-session-marker") {
      supportsCloseSession = true;
      closeSessionMarker = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    // 71fdcaf2 — the REAL claude adapter's ACP `session/close` cancels the turn in flight, so the prompt
    // returns stopReason "cancelled". This flag makes the mock do the same (and advertise close support).
    if (token === "--close-cancels-prompt") {
      supportsCloseSession = true;
      closeCancelsPrompt = true;
      continue;
    }

    if (token === "--ignore-sigterm") {
      ignoreSigterm = true;
      continue;
    }

    if (token === "--hang-on-new-session") {
      hangOnNewSession = true;
      continue;
    }

    if (token === "--initialize-delay-ms") {
      initializeDelayMs = Number(parseOptionValue(argv, index + 1, token));
      index += 1;
      continue;
    }

    if (token === "--initialize-hold-file") {
      initializeHoldFile = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--fail-new-session-on-seeded-extension") {
      failNewSessionOnSeededExtension = true;
      // Optional value: names the extension file pi dies on (see the option
      // type). Absent ⇒ the alphabetical-first stand-in, as before.
      const next = argv[index + 1];
      if (typeof next === "string" && next.trim().length > 0 && !next.startsWith("--")) {
        failNewSessionExtensionName = next.trim();
        index += 1;
      }
      continue;
    }

    if (token === "--env-dump-file") {
      envDumpFile = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--snapshot-pi-models") {
      snapshotPiModels = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--env-dump-extra") {
      envDumpExtra = parseOptionValue(argv, index + 1, token)
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      index += 1;
      continue;
    }

    if (token === "--operation-log") {
      operationLogFile = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    if (token === "--log-config-option-ops") {
      logConfigOptionOps = true;
      continue;
    }

    if (token === "--log-mode-ops") {
      logModeOps = true;
      continue;
    }

    if (token === "--log-mcp-servers") {
      logMcpServers = true;
      continue;
    }

    if (token === "--claude-agent-acp") {
      claudeAgentAcp = true;
      continue;
    }

    if (token === "--config-op-requires-registered-session") {
      configOpRequiresRegisteredSession = true;
      continue;
    }

    if (token === "--park-concurrent-prompts") {
      parkConcurrentPrompts = true;
      continue;
    }

    if (token === "--withdraw-parked-on-cancel") {
      withdrawParkedOnCancel = true;
      continue;
    }

    if (token === "--push-config-on-set-model") {
      pushConfigOnSetModel = true;
      continue;
    }

    if (token === "--model-advertisement") {
      modelAdvertisement = JSON.parse(
        readFileSync(parseOptionValue(argv, index + 1, token), "utf8"),
      ) as MockAgentOptions["modelAdvertisement"];
      advertiseConfigOptions = true;
      index += 1;
      continue;
    }

    // brick://5a7cf1f0 — DECLARATION ONLY, deliberately with no behavioural effect.
    //
    // The sibling `--claude-agent-acp` above switches the mock into SDK-adapter
    // behaviour. This one switches nothing: its whole job is to make acpx's
    // `isCodexAcpCommand` classify the session, the way `--claude-agent-acp` does
    // for claude. Rows that need a Codex-classified session used to get one by
    // ACCIDENT — they passed `--operation-log …/codex-acp-ops.jsonl`, and the
    // detector matched the token as a substring of a LOG FILENAME. Now that the
    // detector matches a path segment (or an adapter-named flag), those rows say
    // what they mean instead. Accepted and ignored here because the mock's generic
    // behaviour is exactly what they were getting before.
    if (token === "--codex-acp") {
      continue;
    }

    if (token === "--expect-fork-meta-json") {
      const rawValue = parseOptionValue(argv, index + 1, token);
      expectedForkMeta = JSON.parse(rawValue) as unknown;
      index += 1;
      continue;
    }

    if (token === "--load-replay-text") {
      supportsLoadSession = true;
      replayLoadSessionUpdates = true;
      loadReplayText = parseOptionValue(argv, index + 1, token);
      index += 1;
      continue;
    }

    const metaFlag = META_FLAG_SPECS[token];
    if (metaFlag) {
      const value = parseOptionValue(argv, index + 1, token);
      if (metaFlag.target === "newSessionMeta") {
        newSessionMeta[metaFlag.key] = value;
      } else if (metaFlag.target === "loadSessionMeta") {
        loadSessionMeta[metaFlag.key] = value;
      } else {
        resumeSessionMeta[metaFlag.key] = value;
      }
      if (metaFlag.supportsLoadSession) {
        supportsLoadSession = true;
      }
      if (metaFlag.supportsResumeSession) {
        supportsResumeSession = true;
      }
      index += 1;
      continue;
    }

    throw new Error(`Unknown mock-agent option: ${token}`);
  }

  return {
    hangOnNewSession,
    initializeDelayMs,
    initializeHoldFile,
    failNewSessionOnSeededExtension,
    failNewSessionExtensionName,
    newSessionMeta: Object.keys(newSessionMeta).length > 0 ? { ...newSessionMeta } : undefined,
    loadSessionMeta: Object.keys(loadSessionMeta).length > 0 ? { ...loadSessionMeta } : undefined,
    resumeSessionMeta:
      Object.keys(resumeSessionMeta).length > 0 ? { ...resumeSessionMeta } : undefined,
    singleWriterDir,
    supportsLoadSession,
    supportsResumeSession,
    supportsForkSession,
    claudeForkRequiresSourceTranscript,
    supportsCloseSession,
    supportsListSessions,
    listPageSize,
    closeSessionMarker,
    closeCancelsPrompt,
    loadSessionNotFound,
    resumeSessionNotFound,
    loadSessionFailsOnEmpty,
    setSessionModeFails,
    setSessionModeInvalidParams,
    setSessionConfigInvalidParams,
    setSessionModelFails,
    setSessionModelInvalidParams,
    advertiseConfigOptions,
    advertiseOutputStyle,
    advertiseModels,
    replayLoadSessionUpdates,
    loadReplayText,
    ignoreSigterm,
    envDumpFile,
    ...(snapshotPiModels !== undefined ? { snapshotPiModels } : {}),
    ...(envDumpExtra !== undefined ? { envDumpExtra } : {}),
    operationLogFile,
    logConfigOptionOps,
    logModeOps,
    logMcpServers,
    pushConfigOnSetModel,
    parkConcurrentPrompts,
    withdrawParkedOnCancel,
    claudeAgentAcp,
    configOpRequiresRegisteredSession,
    expectedForkMeta,
    ...(modelAdvertisement !== undefined ? { modelAdvertisement } : {}),
  };
}

const DEFAULT_MODEL_ID = "default-model";
const AVAILABLE_MODELS = [
  "default-model",
  "fast-model",
  "smart-model",
  "gpt-5.6-sol[medium]",
  "gpt-5.5[xhigh]",
  "gpt-5.3-codex-spark[medium]",
  "opus[1m]",
  // Base `opus` + `fable` advertised so the model-guard integration tests
  // (brick://5bac5564) can exercise a real spawn/apply — a real Fable-capable
  // claude profile advertises the base `opus` and `fable` ids.
  "opus",
  "fable",
  "sonnet",
  "haiku",
];
const OPUS_EFFORT_LEVELS = ["default", "low", "medium", "high", "xhigh", "max"];
const COMPACT_CLAUDE_EFFORT_LEVELS = ["low", "medium", "high"];

function buildModelsState(currentModelId: string): SessionModelState {
  return {
    currentModelId,
    availableModels: AVAILABLE_MODELS.map((id) => ({ modelId: id, name: id })),
  };
}

function createSessionState(hasCompletedPrompt = false, modelId = DEFAULT_MODEL_ID): SessionState {
  return {
    hasCompletedPrompt,
    modeId: "auto",
    modelId,
    configValues: {
      reasoning_effort: "medium",
      effort: defaultClaudeEffort(modelId),
    },
    transientPromptAttempts: {},
  };
}

function buildMockSessionInventory(cwd: string): SessionInfo[] {
  return [
    {
      sessionId: "mock-session-alpha",
      cwd,
      title: "Alpha task",
      updatedAt: "2026-05-21T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 2,
      },
    },
    {
      sessionId: "mock-session-beta",
      cwd: path.join(cwd, "other"),
      title: "Beta task",
      updatedAt: "2026-05-20T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 4,
      },
    },
    {
      sessionId: "mock-session-gamma",
      cwd,
      updatedAt: "2026-05-19T00:00:00.000Z",
      _meta: {
        source: "mock-agent",
        messageCount: 6,
      },
    },
  ];
}

function parseListCursor(cursor: string | null | undefined): number {
  if (!cursor) {
    return 0;
  }

  const parsed = Number(cursor);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw RequestError.invalidParams({ cursor }, "Invalid list cursor");
  }
  return parsed;
}

function effortLevelsForModel(modelId: string): readonly string[] {
  return modelId.includes("sonnet") || modelId.includes("haiku")
    ? COMPACT_CLAUDE_EFFORT_LEVELS
    : OPUS_EFFORT_LEVELS;
}

function defaultClaudeEffort(modelId: string): string {
  return effortLevelsForModel(modelId).includes("high") ? "high" : "medium";
}

function modelFromNewSessionMeta(params: NewSessionRequest): string | undefined {
  const meta = params._meta;
  if (!isRecord(meta)) {
    return undefined;
  }
  const claudeCode = meta.claudeCode;
  if (!isRecord(claudeCode)) {
    return undefined;
  }
  const options = claudeCode.options;
  if (!isRecord(options) || typeof options.model !== "string") {
    return undefined;
  }
  return options.model.trim() || undefined;
}

// Sibling to modelFromNewSessionMeta above — same _meta.claudeCode.options
// fragment, different leaf. Lets a test observe the disallowedTools actually
// forwarded on session/new (e.g. via `exec`, which persists no session record to
// read back) through the existing operation log rather than a new capture
// mechanism.
function disallowedToolsFromNewSessionMeta(params: NewSessionRequest): string[] | undefined {
  const meta = params._meta;
  if (!isRecord(meta)) {
    return undefined;
  }
  const claudeCode = meta.claudeCode;
  if (!isRecord(claudeCode)) {
    return undefined;
  }
  const options = claudeCode.options;
  if (!isRecord(options) || !Array.isArray(options.disallowedTools)) {
    return undefined;
  }
  return options.disallowedTools.filter((tool): tool is string => typeof tool === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildConfigOptions(
  state: SessionState,
  options: MockAgentOptions,
): SetSessionConfigOptionResponse["configOptions"] {
  const reasoningEffort =
    typeof state.configValues.reasoning_effort === "string"
      ? state.configValues.reasoning_effort
      : "medium";
  const claudeEffort =
    typeof state.configValues.effort === "string"
      ? state.configValues.effort
      : defaultClaudeEffort(state.modelId);

  return [
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: state.modeId,
      options: [
        { value: "read-only", name: "Read Only" },
        { value: "auto", name: "Default" },
        { value: "full-access", name: "Full Access" },
        { value: "plan", name: "Plan" },
        { value: "default", name: "Default" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: state.modelId,
      options: options.modelAdvertisement ?? [
        { value: "default", name: "Default" },
        { value: "gpt-5.4", name: "gpt-5.4" },
        { value: "gpt-5.2", name: "gpt-5.2" },
      ],
    },
    options.claudeAgentAcp
      ? {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: claudeEffort,
          options: effortLevelsForModel(state.modelId).map((value) => ({ value, name: value })),
        }
      : {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "thought_level",
          type: "select",
          currentValue: reasoningEffort,
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Xhigh" },
          ],
        },
    ...(options.advertiseOutputStyle
      ? [
          {
            id: "outputStyle",
            name: "Output Style",
            category: "output_style",
            type: "select" as const,
            currentValue:
              typeof state.configValues.outputStyle === "string"
                ? state.configValues.outputStyle
                : "default",
            options: ["default", "Proactive", "Explanatory", "Learning"].map((value) => ({
              value,
              name: value,
            })),
          },
        ]
      : []),
  ];
}

function assertAdvertisedConfigValue(
  state: SessionState,
  options: MockAgentOptions,
  params: SetSessionConfigOptionRequest,
): void {
  const option = buildConfigOptions(state, options)?.find((entry) => entry.id === params.configId);
  if (!option || option.type !== "select" || typeof params.value !== "string") {
    return;
  }
  if (selectableConfigValues(option).has(params.value)) {
    return;
  }
  throw RequestError.internalError(
    { configId: params.configId, value: params.value },
    `Invalid value for config option ${params.configId}: ${params.value}`,
  );
}

function selectableConfigValues(option: SessionConfigOption): Set<string> {
  const values = new Set<string>();
  if (option.type !== "select") {
    return values;
  }
  for (const entry of option.options) {
    if ("value" in entry) {
      values.add(entry.value);
    } else {
      for (const grouped of entry.options) {
        values.add(grouped.value);
      }
    }
  }
  return values;
}

function piStagedHeaderCwd(sourceSessionId: string): string | null {
  const dir = process.env.PI_CODING_AGENT_SESSION_DIR;
  if (!dir) {
    return null;
  }
  try {
    const name = readdirSync(dir).find((entry) => entry.endsWith(`_${sourceSessionId}.jsonl`));
    if (!name) {
      return null;
    }
    const header = JSON.parse(readFileSync(path.join(dir, name), "utf8").split("\n")[0] ?? "") as {
      cwd?: unknown;
    };
    return typeof header.cwd === "string" ? header.cwd : null;
  } catch {
    return null;
  }
}

class MockAgent implements Agent {
  private readonly connection: AgentConnection;
  private readonly sessions = new Map<SessionId, SessionState>();
  private readonly options: MockAgentOptions;

  constructor(connection: AgentConnection, options: MockAgentOptions) {
    this.connection = connection;
    this.options = options;
  }

  private recordOperation(entry: Record<string, unknown>): void {
    if (!this.options.operationLogFile) {
      return;
    }
    writeFileSync(
      this.options.operationLogFile,
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      { flag: "a" },
    );
  }

  async initialize(): Promise<InitializeResponse> {
    if (this.options.initializeDelayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, this.options.initializeDelayMs));
    }
    const holdFile = this.options.initializeHoldFile;
    if (holdFile !== undefined) {
      while (existsSync(holdFile)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const sessionCapabilities = {
      ...(this.options.supportsCloseSession ? { close: {} } : {}),
      ...(this.options.supportsListSessions ? { list: {} } : {}),
      ...(this.options.supportsResumeSession ? { resume: {} } : {}),
      ...(this.options.supportsForkSession ? { fork: {} } : {}),
    };
    return {
      protocolVersion: PROTOCOL_VERSION,
      authMethods: [],
      agentCapabilities: {
        ...(this.options.supportsLoadSession ? { loadSession: true } : {}),
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
        ...(Object.keys(sessionCapabilities).length > 0 ? { sessionCapabilities } : {}),
      },
    };
  }

  async authenticate(): Promise<void> {
    return;
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    if (this.options.hangOnNewSession) {
      return await new Promise<NewSessionResponse>(() => {});
    }

    if (this.options.failNewSessionOnSeededExtension) {
      // brick 074a1bd9 — stand in for a pi-acp whose pi died on an extension it
      // could not load. The path is DISCOVERED from `PI_CODING_AGENT_DIR`, which
      // acpx set on this spawn, exactly as pi would report the copy it actually
      // read: a hardcoded path could not exercise the mapping back to the box
      // source, because acpx generates the provisioned directory at runtime.
      const { readdirSync } = await import("node:fs");
      const extDir = path.join(process.env.PI_CODING_AGENT_DIR ?? "", "extensions");
      const named = this.options.failNewSessionExtensionName ?? readdirSync(extDir).toSorted()[0];
      const target = path.join(extDir, named);
      throw RequestError.internalError(
        {},
        `Could not start pi: it exited during startup (code=1). pi reported:\n` +
          `Error: Failed to load extension "${target}": Extension does not export a valid factory function: ${target}\n` +
          `Hint: Start without extensions using "pi -ne".`,
      );
    }

    const sessionId = randomUUID();
    const requestedModel = this.options.claudeAgentAcp
      ? (modelFromNewSessionMeta(params) ?? DEFAULT_MODEL_ID)
      : DEFAULT_MODEL_ID;
    this.acquireSingleWriter(sessionId);
    this.sessions.set(sessionId, createSessionState(false, requestedModel));
    this.recordOperation({
      method: "session/new",
      sessionId,
      modelId: requestedModel,
      disallowedTools: disallowedToolsFromNewSessionMeta(params),
      // brick 45917618: the cwd the session was ASKED for, and the one the adapter process stands in.
      cwd: params.cwd,
      processCwd: process.cwd(),
      ...(this.options.logMcpServers ? { mcpServers: params.mcpServers } : {}),
    });

    const response: NewSessionResponse = { sessionId };

    if (this.options.newSessionMeta) {
      response._meta = { ...this.options.newSessionMeta };
    }

    if (this.options.advertiseModels) {
      response.models = buildModelsState(requestedModel);
    }
    if (this.options.advertiseConfigOptions) {
      response.configOptions = buildConfigOptions(
        this.sessions.get(sessionId) ?? createSessionState(false),
        this.options,
      );
    }

    return response;
  }

  /** `--single-writer-dir`: take the per-session lock, or fail like Codex does. */
  private acquireSingleWriter(sessionId: string): void {
    const dir = this.options.singleWriterDir;
    if (!dir) {
      return;
    }
    mkdirSync(dir, { recursive: true });
    const lockPath = path.join(dir, `${encodeURIComponent(sessionId)}.lock`);
    let holder: number | undefined;
    try {
      holder = Number(readFileSync(lockPath, "utf8"));
    } catch {
      holder = undefined;
    }
    if (holder && holder !== process.pid && isPidAlive(holder)) {
      const error = new Error("Internal error") as Error & {
        code: number;
        data: { details: string };
      };
      error.code = -32603;
      error.data = { details: `thread ${sessionId} already has an active writer` };
      throw error;
    }
    writeFileSync(lockPath, String(process.pid));
    process.once("exit", () => {
      try {
        unlinkSync(lockPath);
      } catch {
        // already gone
      }
    });
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    if (!this.options.supportsLoadSession) {
      throw new Error("loadSession is not supported");
    }

    if (this.options.loadSessionNotFound) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    const existing = this.sessions.get(params.sessionId);
    if (this.options.loadSessionFailsOnEmpty && (!existing || !existing.hasCompletedPrompt)) {
      const error = new Error("Internal error") as Error & {
        code: number;
        data: {
          details: string;
        };
      };
      error.code = -32603;
      error.data = {
        details: "Query closed before response received",
      };
      throw error;
    }

    this.acquireSingleWriter(params.sessionId);
    this.sessions.set(params.sessionId, existing ?? createSessionState(false));

    if (this.options.replayLoadSessionUpdates) {
      await this.sendAssistantMessage(params.sessionId, this.options.loadReplayText);
    }

    return this.buildSessionReconnectResponse(params.sessionId, this.options.loadSessionMeta);
  }

  async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    if (!this.options.supportsResumeSession) {
      throw new Error("resumeSession is not supported");
    }

    // brick 45917618: the folder a resume was asked for (it keeps the conversation's own folder).
    this.recordOperation({
      method: "session/resume",
      sessionId: params.sessionId,
      cwd: params.cwd,
    });
    if (this.options.resumeSessionNotFound) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    const existing = this.sessions.get(params.sessionId);
    this.acquireSingleWriter(params.sessionId);
    this.sessions.set(params.sessionId, existing ?? createSessionState(false));

    return this.buildSessionReconnectResponse(params.sessionId, this.options.resumeSessionMeta);
  }

  async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
    if (!this.options.supportsForkSession) {
      throw RequestError.methodNotFound("session/fork");
    }
    if (this.options.expectedForkMeta !== undefined) {
      assertJsonEqual(params._meta ?? null, this.options.expectedForkMeta, "fork _meta");
    }

    const source = this.sessions.get(params.sessionId);
    const sessionId = randomUUID();
    const claudeTranscriptAtRequestCwd = existsSync(
      transcriptJsonlPath(
        process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"),
        params.cwd,
        params.sessionId,
      ),
    );
    if (this.options.claudeForkRequiresSourceTranscript && !claudeTranscriptAtRequestCwd) {
      this.recordOperation({
        method: "session/fork",
        sourceSessionId: params.sessionId,
        sessionId,
        cwd: params.cwd,
        claudeTranscriptAtRequestCwd,
        claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
        refused: "resource-not-found",
      });
      throw RequestError.resourceNotFound(sessionId);
    }
    const forkState = source ?? createSessionState(false);
    this.sessions.set(sessionId, forkState);
    this.recordOperation({
      method: "session/fork",
      sourceSessionId: params.sessionId,
      sessionId,
      cwd: params.cwd,
      processCwd: process.cwd(),
      // What the real Claude adapter needs: Claude Code resumes the source from
      // `projects/<slug(request cwd)>/<source id>.jsonl` (brick 45917618 §5.5 D6).
      claudeTranscriptAtRequestCwd,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
      // What pi-acp would read: the source JSONL in the copy's own pi session dir, and the cwd its
      // `session` header names (brick 45917618 §5.5 D7).
      piStagedHeaderCwd: piStagedHeaderCwd(params.sessionId),
      // brick 2def626e — WHERE the harness was asked to cut (`_meta.acpx.forkAtMessageIndex` for a
      // non-Claude harness; absent for a whole-source fork): the harness half of a copy's two layers.
      forkMeta: params._meta ?? null,
    });

    return {
      sessionId,
      _meta: {
        agentSessionId: `forked-runtime-${sessionId}`,
        receivedMeta: params._meta ?? null,
      },
      ...(this.options.advertiseModels ? { models: buildModelsState(DEFAULT_MODEL_ID) } : {}),
      ...(this.options.advertiseConfigOptions
        ? { configOptions: buildConfigOptions(forkState, this.options) }
        : {}),
    };
  }

  private buildSessionReconnectResponse(
    sessionId: SessionId,
    responseMeta: Record<string, string> | undefined,
  ): LoadSessionResponse {
    const response: LoadSessionResponse = {};

    if (responseMeta) {
      response._meta = { ...responseMeta };
    }

    if (this.options.advertiseModels) {
      const session = this.sessions.get(sessionId);
      response.models = buildModelsState(session?.modelId ?? DEFAULT_MODEL_ID);
    }
    if (this.options.advertiseConfigOptions) {
      response.configOptions = buildConfigOptions(
        this.sessions.get(sessionId) ?? createSessionState(false),
        this.options,
      );
    }

    return response;
  }

  async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    if (this.options.closeCancelsPrompt) {
      this.sessions.get(params.sessionId)?.pendingPrompt?.abort();
    }
    this.sessions.delete(params.sessionId);
    if (this.options.closeSessionMarker) {
      writeFileSync(this.options.closeSessionMarker, `${params.sessionId}\n`, { flag: "a" });
    }
    return {};
  }

  async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
    if (!this.options.supportsListSessions) {
      throw RequestError.methodNotFound("session/list");
    }

    const start = parseListCursor(params.cursor);
    const cwd = params.cwd ?? undefined;
    const sessions = buildMockSessionInventory(cwd ?? process.cwd()).filter((session) =>
      cwd ? session.cwd === cwd : true,
    );
    const pageEnd = start + this.options.listPageSize;
    return {
      _meta: {
        source: "mock-agent-list",
      },
      sessions: sessions.slice(start, pageEnd),
      nextCursor: pageEnd < sessions.length ? String(pageEnd) : undefined,
    };
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.internalError(
        { sessionId: params.sessionId },
        `Unknown session: ${params.sessionId}`,
      );
    }

    if (this.options.parkConcurrentPrompts && session.pendingPrompt) {
      const parkedSplit = splitTurnContext(params.prompt);
      this.recordOperation({
        method: "session/prompt",
        sessionId: params.sessionId,
        text: getPromptText(parkedSplit.userPrompt),
        ...(parkedSplit.turnContext === undefined ? {} : { turnContext: parkedSplit.turnContext }),
        modelId: session.modelId,
        parked: true,
      });
      const cancelled = await new Promise<boolean>((resolve) => {
        (session.parked ??= []).push(resolve);
      });
      if (cancelled) {
        return this.options.withdrawParkedOnCancel
          ? { stopReason: "cancelled", _meta: { withdrawn: true } }
          : { stopReason: "cancelled" };
      }
      return await this.runPrompt(params, session, { recorded: true });
    }
    return await this.runPrompt(params, session, { recorded: false });
  }

  private async runPrompt(
    params: PromptRequest,
    session: SessionState,
    run: { recorded: boolean },
  ): Promise<PromptResponse> {
    try {
      return await this.runPromptBody(params, session, run);
    } finally {
      // `--park-concurrent-prompts`: the running prompt ended — the oldest parked one takes the stream.
      if (this.options.parkConcurrentPrompts && session.pendingPrompt === undefined) {
        session.parked?.shift()?.(false);
      }
    }
  }

  private async runPromptBody(
    params: PromptRequest,
    session: SessionState,
    run: { recorded: boolean },
  ): Promise<PromptResponse> {
    session.pendingPrompt?.abort();
    const promptAbort = new AbortController();
    session.pendingPrompt = promptAbort;
    const { turnContext, userPrompt } = splitTurnContext(params.prompt);
    const text = getPromptText(userPrompt);
    // `modelId` is the model this turn is SERVED by — what a "served by" assertion reads.
    if (!run.recorded) {
      this.recordOperation({
        method: "session/prompt",
        sessionId: params.sessionId,
        text,
        ...(turnContext === undefined ? {} : { turnContext }),
        modelId: session.modelId,
      });
    }

    // brick a0182aed F4 — a turn that runs, then FAILS (not cancelled): a later copy of the same message id is the
    // re-drive. A cancel during the sleep cancels it, as `sleep` does.
    if (text.startsWith("sleep-then-fail ")) {
      const ms = Number(text.slice("sleep-then-fail ".length).trim());
      try {
        await sleepWithCancel(Math.round(Number.isFinite(ms) ? ms : 0), promptAbort.signal);
      } catch {
        if (session.pendingPrompt === promptAbort) {
          session.pendingPrompt = undefined;
        }
        return { stopReason: "cancelled" };
      }
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      const error = new Error("Internal error") as Error & {
        code: number;
        data: { details: string };
      };
      error.code = -32603;
      error.data = { details: "sleep-then-fail" };
      throw error;
    }

    if (text === "partial-retryable-error") {
      try {
        await this.sendAssistantMessage(params.sessionId, "partial update");
        const error = new Error("Internal error") as Error & {
          code: number;
          data: {
            details: string;
          };
        };
        error.code = -32603;
        error.data = {
          details: "transient failure after partial output",
        };
        throw error;
      } finally {
        if (session.pendingPrompt === promptAbort) {
          session.pendingPrompt = undefined;
        }
      }
    }

    // brick 901ecf75 — `hold-for-injection`: claude-agent-acp's HANDOVER. The prompt stays in
    // flight until the next prompt reaches this session (whose arrival aborts it, above), then
    // resolves `end_turn` with no output: the turn's work goes on under the injected prompt.
    // `hold-then-limit-on <dir>` hands over the same way but is then refused by the subscription
    // limit itself — on the adapter whose CLAUDE_CONFIG_DIR ends with `<dir>`; elsewhere it is served.
    const holdThenLimitDir = text.startsWith("hold-then-limit-on ")
      ? text.slice("hold-then-limit-on ".length).trim()
      : undefined;
    if (
      text === "hold-for-injection" ||
      (holdThenLimitDir !== undefined &&
        (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith(holdThenLimitDir))
    ) {
      await waitForHandover(promptAbort.signal);
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      if (holdThenLimitDir !== undefined) {
        throw weeklyLimitError(true);
      }
      return { stopReason: "end_turn" };
    }

    // brick 901ecf75 — `weekly-limited-on <dir>`: refused with the EXACT production weekly-limit
    // error (session 087544e1, 2026-10-13) on the adapter whose CLAUDE_CONFIG_DIR ends with `<dir>`,
    // served elsewhere. `limit-text-only-on <dir>` carries no `data.errorKind`, so only its message
    // text can classify it. A `+hold` after the dir refuses only once the NEXT prompt has arrived,
    // so a row can land several injections inside one turn. Anything after that is a free label.
    const limited = /^(weekly-limited-on|limit-text-only-on) (\S+)( \+hold)?/u.exec(text);
    if (limited && (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith(limited[2] ?? "")) {
      if (limited[3] !== undefined) {
        await waitForHandover(promptAbort.signal);
      }
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      throw weeklyLimitError(limited[1] === "weekly-limited-on");
    }

    // brick 744f5d4e — `limited-then-error-on <dir>`: refused by the weekly limit on the adapter whose
    // CLAUDE_CONFIG_DIR ends with `<dir>`, and failed with a plain (not failover-classified) -32603 on
    // every other one: failover runs, and its retry really fails.
    const limitedThenError = /^limited-then-error-on (\S+)/u.exec(text);
    if (limitedThenError) {
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      if ((process.env.CLAUDE_CONFIG_DIR ?? "").endsWith(limitedThenError[1] ?? "")) {
        throw weeklyLimitError(true);
      }
      throw new RequestError(-32603, "Internal error", {
        details: "the sibling failed the retry",
      });
    }

    // A-60 TE (brick f67e0ff1) — `stream-then-limit-on <dir> <text>`: on the adapter whose
    // CLAUDE_CONFIG_DIR ends with `<dir>`, stream `<text>` (the live checkpoint publishes it inline),
    // wait until `<text>` is in the session's record file (`$A60_RECORD_FILE`, when set), then fail
    // with the subscription limit: REACTIVE failover AFTER a streamed partial. Served elsewhere.
    const streamThenLimit = /^stream-then-limit-on (\S+) (.+)$/u.exec(text);
    if (
      streamThenLimit &&
      (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith(streamThenLimit[1] ?? "")
    ) {
      const partial = streamThenLimit[2] ?? "";
      await this.sendAssistantMessage(params.sessionId, partial);
      const recordFile = process.env.A60_RECORD_FILE;
      const isInline = (): boolean =>
        recordFile === undefined ||
        (existsSync(recordFile) && readFileSync(recordFile, "utf8").includes(`"${partial}"`));
      const deadline = Date.now() + 60_000;
      while (!isInline() && Date.now() < deadline) {
        await sleepWithCancel(25, promptAbort.signal);
      }
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      throw new RequestError(-32603, "Internal error", {
        errorKind: "rate_limit",
        details: "You've hit your usage limit",
      });
    }

    // brick://3356183e — `rate-limited-on <dir>`: the prompt fails with a subscription
    // limit, but only on the adapter whose CLAUDE_CONFIG_DIR ends with `<dir>`; the
    // handler then serves it normally. Drives REACTIVE failover between subscriptions.
    if (
      text.startsWith("rate-limited-on ") &&
      (process.env.CLAUDE_CONFIG_DIR ?? "").endsWith(text.slice("rate-limited-on ".length).trim())
    ) {
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
      // The adapter's own shape: JSON-RPC -32603 whose `data.errorKind` names the cause.
      throw new RequestError(-32603, "Internal error", {
        errorKind: "rate_limit",
        details: "You've hit your usage limit",
      });
    }

    if (text === "retryable-error-once") {
      const attempts = session.transientPromptAttempts[text] ?? 0;
      session.transientPromptAttempts[text] = attempts + 1;
      if (attempts === 0) {
        try {
          const error = new Error("Internal error") as Error & {
            code: number;
            data: {
              details: string;
            };
          };
          error.code = -32603;
          error.data = {
            details: "transient failure before output",
          };
          throw error;
        } finally {
          if (session.pendingPrompt === promptAbort) {
            session.pendingPrompt = undefined;
          }
        }
      }
    }

    try {
      const response =
        text === "inspect-prompt"
          ? describePromptBlocks(params.prompt)
          : await this.handlePrompt(params.sessionId, text, promptAbort.signal);
      session.hasCompletedPrompt = true;
      await this.sendAssistantMessage(params.sessionId, response);
      return { stopReason: "end_turn" };
    } catch (error) {
      if (promptAbort.signal.aborted || error instanceof CancelledError) {
        return { stopReason: "cancelled" };
      }

      await this.sendAssistantMessage(params.sessionId, `error: ${toErrorMessage(error)}`);
      return { stopReason: "end_turn" };
    } finally {
      if (session.pendingPrompt === promptAbort) {
        session.pendingPrompt = undefined;
      }
    }
  }

  async cancel(params: { sessionId: SessionId }): Promise<void> {
    if (this.endOwnTurn) {
      this.endOwnTurn();
    } else if (existsSync("../wake-on-cancel")) {
      this.wakeAfter(params.sessionId, 500, 6_000); // what the cancel ended wakes the agent
    }
    const session = this.sessions.get(params.sessionId);
    if (this.options.parkConcurrentPrompts) {
      this.recordOperation({ method: "session/cancel", sessionId: params.sessionId });
      for (const resolve of session?.parked?.splice(0) ?? []) {
        resolve(true);
      }
    }
    session?.pendingPrompt?.abort();
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = this.ensureSession(params.sessionId);
    if (this.options.logModeOps) {
      this.recordOperation({
        method: "session/set_mode",
        sessionId: params.sessionId,
        modeId: params.modeId,
      });
    }
    if (this.options.setSessionModeInvalidParams) {
      const error = new Error("Invalid params") as Error & {
        code: number;
        data: {
          method: string;
          modeId: string;
        };
      };
      error.code = -32602;
      error.data = {
        method: "session/set_mode",
        modeId: params.modeId,
      };
      throw error;
    }
    if (this.options.setSessionModeFails) {
      throw new Error("setSessionMode failed");
    }
    session.modeId = params.modeId;
    return {};
  }

  async unstable_setSessionModel(params: SetSessionModelRequest): Promise<SetSessionModelResponse> {
    const session = this.ensureSession(params.sessionId);
    this.recordOperation({
      method: "session/set_model",
      sessionId: params.sessionId,
      modelId: params.modelId,
    });
    if (this.options.setSessionModelInvalidParams) {
      const error = new Error("Invalid params") as Error & {
        code: number;
        data: {
          method: string;
          modelId: string;
        };
      };
      error.code = -32602;
      error.data = {
        method: "session/set_model",
        modelId: params.modelId,
      };
      throw error;
    }
    if (this.options.setSessionModelFails) {
      throw new Error("setSessionModel failed");
    }
    session.modelId = params.modelId;
    session.configValues.effort = defaultClaudeEffort(params.modelId);
    if (this.options.pushConfigOnSetModel) {
      // Written ahead of the `{}` response, the order the real adapter uses.
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: buildConfigOptions(session, this.options),
        },
      });
    }
    return {};
  }

  async setSessionConfigOption(
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    const registered = this.sessions.has(params.sessionId);
    const session = this.ensureSession(params.sessionId);
    if (this.options.logConfigOptionOps) {
      this.recordOperation({
        method: "session/set_config_option",
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
        ...(this.options.configOpRequiresRegisteredSession ? { registered } : {}),
      });
    }
    if (this.options.configOpRequiresRegisteredSession && !registered) {
      this.sessions.delete(params.sessionId);
      throw RequestError.internalError(
        undefined,
        `Failed to resume forked session ${params.sessionId} for config op: Claude Code returned an error result: No message found with message.uuid of: mock-cut-uuid`,
      );
    }
    if (this.options.setSessionConfigInvalidParams) {
      const error = new Error("Invalid params") as Error & {
        code: number;
        data: {
          method: string;
          configId: string;
          value: string | boolean;
        };
      };
      error.code = -32602;
      error.data = {
        method: "session/set_config_option",
        configId: params.configId,
        value: params.value,
      };
      throw error;
    }
    if (this.options.advertiseConfigOptions) {
      assertAdvertisedConfigValue(session, this.options, params);
    }
    if (params.configId === "mode" && typeof params.value === "string") {
      session.modeId = params.value;
    } else {
      session.configValues[params.configId] = params.value;
    }

    return {
      configOptions: buildConfigOptions(session, this.options),
    };
  }

  private async sendAssistantMessage(sessionId: SessionId, text: string): Promise<void> {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text,
        },
      },
    });
  }

  private emitLateToolCall(sessionId: SessionId, delayMs: number, text: string): void {
    const scheduledDelay = Math.max(0, Math.round(delayMs));
    const toolCallId = randomUUID();

    setTimeout(() => {
      void (async () => {
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "LateTool",
            kind: "other",
            status: "in_progress",
            rawInput: {
              text,
            },
          },
        });

        await new Promise<void>((resolve) => {
          setTimeout(resolve, 5);
        });

        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "LateTool",
            kind: "other",
            status: "completed",
            rawInput: {
              text,
            },
            rawOutput: {
              echoedText: text,
            },
          },
        });
      })().catch((error: unknown) => {
        process.stderr.write(`late-tool failed: ${toErrorMessage(error)}\n`);
      });
    }, scheduledDelay);
  }

  // brick://3356183e — `bg-task <ms> <taskId>`: a `run_in_background` Bash, on the
  // wire exactly as claude-agent-acp (main) carries one. The start is the tool's own
  // result (`toolResponse.backgroundTaskId`); the turn ends; `<ms>` later the
  // completion arrives as the legacy `task_completed` shape (`toolName: "Agent"`,
  // `subagentId` = task id) — but only if THIS adapter process is still alive, which
  // is the whole question the owner rows ask.
  private async startBackgroundTask(sessionId: SessionId, args: string): Promise<string> {
    const [rawMs, taskId] = args.trim().split(/\s+/u);
    const delayMs = Number(rawMs);
    if (!Number.isFinite(delayMs) || delayMs < 0 || !taskId) {
      throw new Error("Usage: bg-task <milliseconds> <taskId>");
    }
    const toolCallId = `toolu_${taskId}`;
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "Bash",
        kind: "execute",
        status: "pending",
        rawInput: {},
        _meta: { claudeCode: { toolName: "Bash" } },
      },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        _meta: {
          claudeCode: {
            toolName: "Bash",
            toolResponse: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId },
          },
        },
      },
    });
    setTimeout(() => this.endBackgroundTask(sessionId, taskId), Math.round(delayMs));
    return `started ${taskId}`;
  }

  private endBackgroundTask(sessionId: SessionId, taskId: string): void {
    void this.connection
      .sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `toolu_${taskId}`,
          _meta: {
            claudeCode: { toolName: "Agent", status: "task_completed", subagentId: taskId },
          },
        },
      })
      .catch(() => {});
  }

  // brick 9d34a178 — `run-then-say <base64url JSON>`: the production shape of an agent closing
  // itself. THIS process (the agent) spawns the command — owner → adapter/agent → command, as
  // Claude Code's Bash tool does — waits for it, optionally starts a background task
  // (`bgTask: [ms, taskId]`, see `bg-task`) and holds (`holdMs`), and then answers with the
  // command's output followed by `say`. That answer is the "final reply" a self-close used to destroy.
  private async runThenSay(sessionId: SessionId, payload: string, signal: AbortSignal) {
    const spec = JSON.parse(Buffer.from(payload.trim(), "base64url").toString("utf8")) as {
      argv: string[];
      say: string;
      holdMs?: number;
      bgTask?: [number, string];
      /** A-60 TE: streamed before the command runs, so the turn has a live partial when it runs. */
      streamFirst?: string;
    };
    const [command, ...args] = spec.argv;
    if (!command) {
      throw new Error("run-then-say: empty argv");
    }
    if (spec.streamFirst) {
      await this.sendAssistantMessage(sessionId, spec.streamFirst);
    }
    const output = await new Promise<string>((resolve) => {
      const child = spawn(command, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      child.once("close", (code) => resolve(`${text.trimEnd()}\nexit: ${String(code)}`));
    });
    if (spec.bgTask) {
      await this.startBackgroundTask(sessionId, `${spec.bgTask[0]} ${spec.bgTask[1]}`);
    }
    if (spec.holdMs) {
      await sleepWithCancel(spec.holdMs, signal);
    }
    return `${output}\n${spec.say}`;
  }

  // brick 43f79392 — `wake-after <ms> [sleep|endless]`: a turn the agent starts by itself, `<ms>` from now, with the state
  // lines the Claude adapter sends around one. It ends after 6 s (`endless`: never), or at once when it is cancelled.
  private endOwnTurn: (() => void) | undefined;

  private wakeAfter(sessionId: SessionId, ms: number, lastsMs: number): void {
    const say = (state: string) =>
      void this.connection
        .extNotification("_claude/sessionState", { sessionId, at: new Date().toISOString(), state })
        .catch(() => {});
    setTimeout(() => {
      say("running");
      const timer = setTimeout(() => {
        void this.sendAssistantMessage(sessionId, "OWN-TURN-DONE");
        this.endOwnTurn?.();
      }, lastsMs);
      this.endOwnTurn = () => {
        clearTimeout(timer);
        this.endOwnTurn = undefined;
        say("idle");
      };
    }, ms);
  }

  // brick be6af6a4 — `tool-shell <command>`: the command as Claude Code's Bash tool runs it, in a group of its
  // own that a cancel kills whole.
  private async runToolShell(command: string, signal: AbortSignal): Promise<string> {
    const child = spawn("bash", ["-c", command], { detached: true, stdio: "ignore" });
    signal.addEventListener("abort", () => process.kill(-(child.pid ?? Number.NaN), "SIGTERM"), {
      once: true,
    });
    await new Promise((resolve) => child.once("close", resolve));
    assertNotCancelled(signal);
    return "the command returned";
  }

  private ensureSession(sessionId: SessionId): SessionState {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = createSessionState(false);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private async handlePrompt(
    sessionId: SessionId,
    text: string,
    signal: AbortSignal,
  ): Promise<string> {
    assertNotCancelled(signal);

    // Peel the fork divergence notice when a copy/fork handoff delivers it as a
    // combined "notice\n\ncommand" block.  The notice always ends with \n\n; the
    // actual command (if any) is the text that follows.
    if (text.startsWith("⟦FORK-NOTICE⟧")) {
      const noticeEnd = text.lastIndexOf("\n\n");
      text = noticeEnd >= 0 ? text.slice(noticeEnd + 2) : "";
    }

    if (text.startsWith("echo ")) {
      return text.slice("echo ".length);
    }
    if (text === "echo") {
      return "";
    }
    if (text === "retryable-error-once") {
      return "recovered after retry";
    }

    if (text.startsWith("tool-shell ")) {
      return await this.runToolShell(text.slice("tool-shell ".length), signal);
    }
    if (text.startsWith("wake-after ")) {
      const [ms, then] = text.slice("wake-after ".length).split(" ");
      this.wakeAfter(sessionId, Number(ms), then === "endless" ? 600_000 : 6_000);
      if (then === "sleep") {
        await sleepWithCancel(30_000, signal);
      }
      return "asleep again";
    }
    if (text.startsWith("bg-task-idle ")) {
      // brick 43f79392 — a background task that ends the moment the stream says for the second time that a turn is over.
      const [stream, taskId] = text.slice("bg-task-idle ".length).split(" ");
      const started = await this.startBackgroundTask(sessionId, `600000 ${taskId}`);
      const watch = setInterval(() => {
        if (readFileSync(stream, "utf8").split('"phase":"idle"').length > 2) {
          clearInterval(watch);
          this.endBackgroundTask(sessionId, taskId);
        }
      }, 2);
      return started;
    }
    if (text.startsWith("bg-task ")) {
      return await this.startBackgroundTask(sessionId, text.slice("bg-task ".length));
    }
    if (text.startsWith("run-then-say ")) {
      return await this.runThenSay(sessionId, text.slice("run-then-say ".length), signal);
    }
    if (text.startsWith("rate-limited-on ")) {
      return "served after failover";
    }
    if (text.startsWith("stream-then-limit-on ")) {
      return "SERVED-AFTER-FAILOVER";
    }
    if (
      text.startsWith("weekly-limited-on ") ||
      text.startsWith("limit-text-only-on ") ||
      text.startsWith("hold-then-limit-on ")
    ) {
      return `served on another subscription: ${text}`;
    }

    if (text.startsWith("late-tool ")) {
      const rest = text.slice("late-tool ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: late-tool <milliseconds> <text>");
      }

      const rawMs = rest.slice(0, firstSpace).trim();
      const lateText = rest.slice(firstSpace + 1).trim();
      const delayMs = Number(rawMs);

      if (!Number.isFinite(delayMs) || delayMs < 0 || lateText.length === 0) {
        throw new Error("Usage: late-tool <milliseconds> <text>");
      }

      await this.sendAssistantMessage(sessionId, "writing now");
      this.emitLateToolCall(sessionId, delayMs, lateText);
      return `late-tool scheduled: ${lateText}`;
    }

    if (text.startsWith("read ")) {
      const filePath = text.slice("read ".length).trim();
      if (!filePath) {
        throw new Error("Usage: read <path>");
      }

      const readResult = await this.connection.readTextFile({
        sessionId,
        path: filePath,
      });
      return readResult.content;
    }

    if (text.startsWith("read-tool ")) {
      const filePath = text.slice("read-tool ".length).trim();
      if (!filePath) {
        throw new Error("Usage: read-tool <path>");
      }

      const toolCallId = randomUUID();
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Read",
          kind: "read",
          status: "in_progress",
          rawInput: {
            filePath,
          },
        },
      });

      const readResult = await this.connection.readTextFile({
        sessionId,
        path: filePath,
      });

      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId,
          title: "Read",
          kind: "read",
          status: "completed",
          rawInput: {
            filePath,
          },
          rawOutput: {
            content: readResult.content,
          },
        },
      });

      return `read complete: ${filePath}`;
    }

    if (text.startsWith("write ")) {
      const rest = text.slice("write ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: write <path> <content>");
      }

      const filePath = rest.slice(0, firstSpace).trim();
      const content = rest.slice(firstSpace + 1);

      await this.connection.writeTextFile({
        sessionId,
        path: filePath,
        content,
      });

      return `wrote ${filePath}`;
    }

    if (text.startsWith("permission ")) {
      const rest = text.slice("permission ".length).trim();
      const firstSpace = rest.search(/\s/);

      if (firstSpace <= 0) {
        throw new Error("Usage: permission <kind> <title>");
      }

      const rawKind = rest.slice(0, firstSpace).trim();
      const title = rest.slice(firstSpace + 1).trim();
      const toolCallId = randomUUID();
      const response = await this.connection.requestPermission({
        sessionId,
        toolCall: {
          toolCallId,
          title,
          kind: rawKind as RequestPermissionRequest["toolCall"]["kind"],
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });

      if (response.outcome.outcome === "selected") {
        return `permission selected:${response.outcome.optionId}`;
      }
      return "permission cancelled";
    }

    if (text.startsWith("terminal ")) {
      const rawCommand = text.slice("terminal ".length).trim();
      if (!rawCommand) {
        throw new Error("Usage: terminal <command>");
      }

      return await this.runTerminalCommand(sessionId, rawCommand, signal);
    }

    if (text.startsWith("sleep ")) {
      const rawMs = text.slice("sleep ".length).trim();
      if (!rawMs) {
        throw new Error("Usage: sleep <milliseconds>");
      }

      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Usage: sleep <milliseconds>");
      }

      await sleepWithCancel(Math.round(ms), signal);
      return `slept ${Math.round(ms)}ms`;
    }

    if (text.startsWith("hold-until-file ")) {
      const releaseFile = text.slice("hold-until-file ".length).trim();
      if (!releaseFile) {
        throw new Error("Usage: hold-until-file <release file path>");
      }

      await holdUntilFile(releaseFile, signal);
      return "released by file";
    }

    if (text.startsWith("stream-hold ")) {
      // A-60 rows (brick f67e0ff1): stream a partial (the live checkpoint publishes it inline), hold the
      // turn until <file> exists, then end it with a DIFFERENT final chunk. The probe's `stream-hold`.
      const [releaseFile, ...liveWords] = text.slice("stream-hold ".length).trim().split(/\s+/);
      if (!releaseFile || liveWords.length === 0) {
        throw new Error("Usage: stream-hold <release file path> <text>");
      }
      const liveText = liveWords.join(" ");
      await this.sendAssistantMessage(sessionId, liveText);
      await holdUntilFile(releaseFile, signal);
      return ` FINAL-AFTER-HOLD ${liveText}`;
    }

    if (text.startsWith("stream-hold-late ")) {
      // A-60 TE (brick f67e0ff1), L-cancel: stream `<text>`, hold until <file>; then stream a LATE chunk
      // and hold again until the turn is cancelled (it never settles on its own: the close's 5 s drain
      // runs out, and `close_session` / the stop ends it).
      const [releaseFile, ...liveWords] = text
        .slice("stream-hold-late ".length)
        .trim()
        .split(/\s+/);
      if (!releaseFile || liveWords.length === 0) {
        throw new Error("Usage: stream-hold-late <release file path> <text>");
      }
      const liveText = liveWords.join(" ");
      await this.sendAssistantMessage(sessionId, liveText);
      await holdUntilFile(releaseFile, signal);
      await this.sendAssistantMessage(sessionId, ` LATE-STREAM-${liveText}`);
      writeFileSync(`${releaseFile}.late-sent`, "");
      await holdUntilFile(`${releaseFile}.never`, signal);
      return " SETTLED-ON-ITS-OWN";
    }

    if (text.startsWith("stream-sleep ")) {
      const rest = text.slice("stream-sleep ".length).trim();
      const firstSpace = rest.search(/\s/);
      if (firstSpace <= 0) {
        throw new Error("Usage: stream-sleep <milliseconds> <text>");
      }

      const rawMs = rest.slice(0, firstSpace).trim();
      const liveText = rest.slice(firstSpace + 1).trim();
      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0 || liveText.length === 0) {
        throw new Error("Usage: stream-sleep <milliseconds> <text>");
      }

      await this.sendAssistantMessage(sessionId, liveText);
      await sleepWithCancel(Math.round(ms), signal);
      return `stream-sleep done: ${liveText}`;
    }

    if (text.startsWith("disconnect ")) {
      const rawMs = text.slice("disconnect ".length).trim();
      if (!rawMs) {
        throw new Error("Usage: disconnect <milliseconds>");
      }

      const ms = Number(rawMs);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("Usage: disconnect <milliseconds>");
      }

      await sleepWithCancel(Math.round(ms), signal);
      process.exit(91);
    }

    if (text.startsWith("kill-terminal ")) {
      const rawCommand = text.slice("kill-terminal ".length).trim();
      if (!rawCommand) {
        throw new Error("Usage: kill-terminal <command>");
      }

      return await this.runKillTerminalCommand(sessionId, rawCommand, signal);
    }

    return `unrecognized prompt: ${text}`;
  }

  private async runTerminalCommand(
    sessionId: SessionId,
    rawCommand: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { command, args } = splitCommandLine(rawCommand);
    const terminal = await this.connection.createTerminal({
      sessionId,
      command,
      args,
    });

    try {
      let outputSnapshot = await terminal.currentOutput();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        assertNotCancelled(signal);
        if (outputSnapshot.exitStatus) {
          break;
        }

        await sleepWithCancel(40, signal);
        outputSnapshot = await terminal.currentOutput();
      }

      const exitStatus = await terminal.waitForExit();
      const finalOutput = await terminal.currentOutput();

      return [
        finalOutput.output.trimEnd(),
        `exit: ${exitStatus.exitCode ?? "null"} signal: ${exitStatus.signal ?? "null"}`,
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    } finally {
      await terminal.release();
    }
  }

  private async runKillTerminalCommand(
    sessionId: SessionId,
    rawCommand: string,
    signal: AbortSignal,
  ): Promise<string> {
    const { command, args } = splitCommandLine(rawCommand);
    const terminal = await this.connection.createTerminal({
      sessionId,
      command,
      args,
    });

    try {
      await sleepWithCancel(120, signal);
      await terminal.kill();
      const exitStatus = await terminal.waitForExit();
      const finalOutput = await terminal.currentOutput();

      return [
        `killed terminal`,
        `exit: ${exitStatus.exitCode ?? "null"} signal: ${exitStatus.signal ?? "null"}`,
        finalOutput.output.trimEnd(),
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    } finally {
      await terminal.release();
    }
  }
}

const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = ndJsonStream(output, input);
const mockAgentOptions = parseMockAgentOptions(process.argv.slice(2));

if (mockAgentOptions.envDumpFile) {
  // Capture the ACPX_* env the adapter was spawned with, so an E2E can assert
  // what acpx injected (ACPX_BRICK, ACPX_AGENT_FOLDER, …). Also capture
  // CLAUDE_CONFIG_DIR so tests can assert both presence AND absence.
  const extra = new Set(mockAgentOptions.envDumpExtra ?? []);
  const acpxEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const captured = key.startsWith("ACPX_") || key === "CLAUDE_CONFIG_DIR" || extra.has(key);
    if (captured && typeof value === "string") {
      acpxEnv[key] = value;
    }
  }
  writeFileSync(mockAgentOptions.envDumpFile, JSON.stringify(acpxEnv, null, 2), {
    encoding: "utf8",
  });
}

if (mockAgentOptions.snapshotPiModels && process.env.PI_CODING_AGENT_DIR) {
  writeFileSync(
    mockAgentOptions.snapshotPiModels,
    readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"),
    { encoding: "utf8" },
  );
}

if (mockAgentOptions.ignoreSigterm) {
  process.on("SIGTERM", () => {
    // Intentionally ignore to exercise ACP client SIGKILL fallback behavior.
  });
}

const connection = new AgentSideConnection(
  (agentConnection) => new MockAgent(agentConnection, mockAgentOptions),
  stream,
);
void connection;
