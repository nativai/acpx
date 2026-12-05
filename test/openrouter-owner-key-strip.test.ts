import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildQueueOwnerSpawnOptions } from "../src/cli/session/queue-owner-process.js";
import { OWNER_STRIPPED_KEY_ENV } from "../src/config/providers.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { removeTempHomeSync } from "./temp-home.js";

// O2 residual R1 (brick 7fb0db6b), reproduced by the TE on the owner-side Claude path: with
// `apiKeyEnv: "OPENROUTER_API_KEY"` and no literal key, an owner cold-started by a caller that
// carries its OWN OPENROUTER_API_KEY resolved that key, and the shim sent the other session's
// `/messages` on the caller's account. The owner spawn now strips the allowed key names.

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const CALLER_KEY = "sk-or-v1-TESTONLY-CALLER-KEY-must-not-serve-another-session";
const LITERAL_KEY = "sk-or-v1-TESTONLY-BOX-LITERAL-0000000000000000000000";
const ROUTE_MODEL = "openrouter:z-ai/glm-5.3-flash"; // `source:` prefix — settles the route with no catalogue

test("R1 · the owner spawn env drops OPENROUTER_API_KEY under both spellings, keeps everything else", () => {
  assert.deepEqual([...OWNER_STRIPPED_KEY_ENV], ["OPENROUTER_API_KEY"]);
  const options = buildQueueOwnerSpawnOptions("{}", null, {
    OPENROUTER_API_KEY: CALLER_KEY,
    ACPX_AUTH_OPENROUTER_API_KEY: CALLER_KEY,
    PATH: process.env.PATH,
    M1_KEEP_CANARY: "kept",
  });
  assert.equal("OPENROUTER_API_KEY" in options.env, false);
  assert.equal("ACPX_AUTH_OPENROUTER_API_KEY" in options.env, false);
  assert.equal(options.env.M1_KEEP_CANARY, "kept");
  assert.equal(JSON.stringify(options.env).includes(CALLER_KEY), false);
});

/** A Claude-classified mock adapter (its path carries `claude-agent-acp`) that dumps its env. */
function claudeMock(home: string, envDump: string): string {
  const linkDir = path.join(home, "claude-agent-acp");
  mkdirSync(linkDir, { recursive: true });
  const link = path.join(linkDir, "mock-agent.js");
  if (!existsSync(link)) {
    symlinkSync(MOCK_AGENT_PATH, link);
  }
  return (
    `node ${JSON.stringify(link)} --supports-load-session ` +
    `--env-dump-file ${JSON.stringify(envDump)} --env-dump-extra ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,OPENROUTER_API_KEY`
  );
}

function writeProviders(home: string, entry: Record<string, unknown>): void {
  const dir = path.join(home, ".acpx");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "providers.json"),
    JSON.stringify({
      version: 1,
      providers: { openrouter: { env: "OPENROUTER_API_KEY", ...entry } },
    }),
    { mode: 0o600 },
  );
}

/** A clean picker-route session: never had an owner, no config dir. */
function writeVictimRecord(home: string, id: string, agentCommand: string, cwd: string): void {
  const dir = path.join(home, ".acpx", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${id}.json`),
    `${JSON.stringify(
      serializeSessionRecordForDisk(
        makeSessionRecord({
          acpxRecordId: id,
          acpSessionId: id,
          agentCommand,
          cwd,
          acpx: { session_options: { model: ROUTE_MODEL, model_source: "explicit" } },
        }),
      ),
      null,
      2,
    )}\n`,
  );
}

function runCli(
  args: string[],
  home: string,
  extra: Record<string, string>,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ACPX_STATE_HOME: home,
      ACPX_HARNESS_CONFIG_DIR_ROOT: path.join(home, "harness-config"),
      ...extra,
    };
    delete env.OPENROUTER_API_KEY;
    delete env.ACPX_AUTH_OPENROUTER_API_KEY;
    for (const key of [
      "ACPX_SESSION_URL",
      "ACPX_SESSION_NAME",
      "ACPX_PARENT_SESSION_URL",
      "ACPX_SEAT_URL",
      "ACPX_TASK_FOLDER",
      "ACPX_BRICK",
      "ACPX_BRICK_PATH",
      "ACPX_OWNER_LOG",
    ]) {
      delete env[key];
    }
    Object.assign(env, extra);
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

function promptArgs(cwd: string, agentCommand: string, id: string): string[] {
  return [
    "--cwd",
    cwd,
    "--agent",
    agentCommand,
    "--approve-all",
    "--format",
    "quiet",
    "--ttl",
    "0.01",
    "--model",
    ROUTE_MODEL,
    "prompt",
    "--session-id",
    id,
    "echo r1",
  ];
}

test("R1 · CONTROL: with a literal box key the picker route engages — the adapter is pointed at a loopback shim", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-r1-control-"));
  try {
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    writeProviders(home, { apiKey: LITERAL_KEY });
    const envDump = path.join(home, "adapter-env.json");
    const agentCommand = claudeMock(home, envDump);
    writeVictimRecord(home, "r1-control", agentCommand, cwd);
    const result = await runCli(promptArgs(cwd, agentCommand, "r1-control"), home, {});
    assert.equal(result.code, 0, result.out);
    const dump = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string>;
    assert.match(
      dump.ANTHROPIC_BASE_URL ?? "",
      /^http:\/\/127\.0\.0\.1:\d+$/,
      "the picker route started a shim",
    );
    assert.equal(dump.ANTHROPIC_AUTH_TOKEN, "acpx-openrouter-shim-placeholder");
    assert.equal("OPENROUTER_API_KEY" in dump, false, "the key never reaches the agent");
  } finally {
    removeTempHomeSync(home);
  }
});

test("R1 · a caller carrying its OWN key cold-starts another session's owner: that session's Claude turn never gets it", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-r1-"));
  try {
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    // R1: the key comes from the environment, and no literal is on file.
    writeProviders(home, { apiKeyEnv: "OPENROUTER_API_KEY" });
    const envDump = path.join(home, "adapter-env.json");
    const agentCommand = claudeMock(home, envDump);
    writeVictimRecord(home, "r1-victim", agentCommand, cwd);

    const result = await runCli(promptArgs(cwd, agentCommand, "r1-victim"), home, {
      OPENROUTER_API_KEY: CALLER_KEY,
    });
    // The owner holds no key of its own, so the picker route REFUSES rather than serving the turn
    // on the caller's key (before the fix it inherited CALLER_KEY and the shim sent it upstream).
    assert.notEqual(result.code, 0, result.out);
    assert.match(result.out, /holds no OpenRouter\s+credential/);
    assert.equal(result.out.includes(CALLER_KEY), false, "the key is never echoed");
    // No shim was ever pointed at: the adapter either never ran, or ran without a shim base.
    if (existsSync(envDump)) {
      const dump = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string>;
      assert.equal(dump.ANTHROPIC_BASE_URL, undefined, "a shim was started for the victim session");
      assert.equal(JSON.stringify(dump).includes(CALLER_KEY), false);
    }
  } finally {
    removeTempHomeSync(home);
  }
});
