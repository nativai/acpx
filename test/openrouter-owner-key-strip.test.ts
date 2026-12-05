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

// ── the KEY's two-scope split: sessions take ONLY the providers.json literal ──────────────────
//
// Session-serving paths (the picker shim via startPickerShim, generation, refusal, pi) never read
// `apiKeyEnv` or an ambient OPENROUTER_API_KEY — including a session served IN the caller's own
// process, which no spawn strip can reach: a flow's direct send. Only the CLI's own lookups do.

async function withProcessEnv<T>(
  vars: Record<string, string | undefined>,
  body: () => Promise<T>,
): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return await body();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** A flow's direct send, in THIS process, to a picker-route session — the caller's env is ours. */
async function directSendAs(
  label: string,
  providers: Record<string, unknown> | undefined,
  callerKey: string | undefined,
): Promise<{ error: string | undefined; dump: Record<string, string> | undefined }> {
  const home = mkdtempSync(path.join(os.tmpdir(), `acpx-split-${label}-`));
  try {
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(path.join(home, ".acpx"), { recursive: true });
    if (providers !== undefined) {
      writeFileSync(path.join(home, ".acpx", "providers.json"), JSON.stringify(providers), {
        mode: 0o600,
      });
    }
    const envDump = path.join(home, "adapter-env.json");
    const agentCommand = claudeMock(home, envDump);
    writeVictimRecord(home, `split-${label}`, agentCommand, cwd);
    let error: string | undefined;
    await withProcessEnv(
      {
        ACPX_STATE_HOME: home,
        HOME: home,
        ACPX_HARNESS_CONFIG_DIR_ROOT: path.join(home, "harness-config"),
        OPENROUTER_API_KEY: callerKey,
        ACPX_AUTH_OPENROUTER_API_KEY: undefined,
      },
      async () => {
        const { sendSessionDirect } = await import("../src/cli/session/runtime.js");
        const { createQuietCaptureOutput } = await import("../src/flows/runtime-support.js");
        try {
          await sendSessionDirect({
            sessionId: `split-${label}`,
            prompt: [{ type: "text", text: "echo split" }],
            permissionMode: "approve-all",
            outputFormatter: createQuietCaptureOutput().formatter,
            timeoutMs: 30_000,
          });
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught);
        }
      },
    );
    const dump = existsSync(envDump)
      ? (JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string>)
      : undefined;
    return { error, dump };
  } finally {
    removeTempHomeSync(home);
  }
}

const R1_PROVIDERS = {
  version: 1,
  providers: { openrouter: { env: "OPENROUTER_API_KEY", apiKeyEnv: "OPENROUTER_API_KEY" } },
};
const R2_PROVIDERS = undefined; // no providers.json at all: the old ambient fallback

for (const [label, providers] of [
  ["R1 (apiKeyEnv, no literal)", R1_PROVIDERS],
  ["R2 (no openrouter entry)", R2_PROVIDERS],
] as const) {
  test(`SPLIT · a flow's direct send under ${label}, the caller carrying its own key: refused, the key never serves the session`, async () => {
    const { error, dump } = await directSendAs(
      label.startsWith("R1") ? "r1" : "r2",
      providers,
      CALLER_KEY,
    );
    assert.ok(error, "the turn must not be served");
    assert.match(error, /holds no OpenRouter credential/);
    assert.equal(error.includes(CALLER_KEY), false);
    assert.equal(dump?.ANTHROPIC_BASE_URL, undefined, "no shim was started for the session");
    if (dump) {
      assert.equal(JSON.stringify(dump).includes(CALLER_KEY), false);
    }
  });
}

test("SPLIT · CONTROL: the literal apiKey path is unchanged — a flow's direct send starts the shim and serves the turn", async () => {
  const { error, dump } = await directSendAs(
    "literal",
    { version: 1, providers: { openrouter: { env: "OPENROUTER_API_KEY", apiKey: LITERAL_KEY } } },
    CALLER_KEY,
  );
  assert.equal(error, undefined);
  assert.match(dump?.ANTHROPIC_BASE_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
});

test("SPLIT · session resolvers take only the literal; the lookup resolver still honours the env forms", async () => {
  const { resolveOpenRouterBoxCredential, resolveOpenRouterLookupCredential } =
    await import("../src/acp/openrouter-routing.js");
  const { describeBoxProviders } = await import("../src/config/providers.js");
  const { piOpenRouterKeyCommand } = await import("../src/acp/pi-auth-file.js");
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-split-unit-"));
  try {
    const env = { OPENROUTER_API_KEY: CALLER_KEY };
    const r1 = path.join(home, "r1.json");
    writeFileSync(r1, JSON.stringify(R1_PROVIDERS));
    const absent = path.join(home, "absent.json");
    // Session scope: nothing under R1 or R2.
    assert.equal(resolveOpenRouterBoxCredential({ providersPath: r1, env }), undefined);
    assert.equal(resolveOpenRouterBoxCredential({ providersPath: absent, env }), undefined);
    assert.equal(describeBoxProviders({ providersPath: r1, env })[0]?.hasCredential, false);
    const { execSync } = await import("node:child_process");
    const piKey = execSync(piOpenRouterKeyCommand(r1).slice(1), {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    assert.equal(piKey, "", "pi's command never reads the env either");
    // Lookup scope: R1 via the allowlisted apiKeyEnv, R2 via the ambient last resort.
    assert.equal(resolveOpenRouterLookupCredential({ providersPath: r1, env })?.key, CALLER_KEY);
    const ambient = resolveOpenRouterLookupCredential({ providersPath: absent, env });
    assert.equal(ambient?.key, CALLER_KEY);
    assert.equal(ambient?.origin, "environment");
    // And the literal wins in both scopes.
    const literal = path.join(home, "literal.json");
    writeFileSync(
      literal,
      JSON.stringify({
        version: 1,
        providers: { openrouter: { env: "OPENROUTER_API_KEY", apiKey: LITERAL_KEY } },
      }),
    );
    assert.equal(resolveOpenRouterBoxCredential({ providersPath: literal, env })?.key, LITERAL_KEY);
    assert.equal(
      resolveOpenRouterLookupCredential({ providersPath: literal, env: {} })?.key,
      LITERAL_KEY,
    );
  } finally {
    removeTempHomeSync(home);
  }
});

test("SPLIT · the real CLI's `models endpoints` still honours the env-sourced key (R1, a listed stub base)", async () => {
  const http = await import("node:http");
  const { once } = await import("node:events");
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { endpoints: [] } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api/v1`;
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-split-cli-"));
  try {
    writeProviders(home, { apiKeyEnv: "OPENROUTER_API_KEY", baseUrl: base });
    const result = await runCli(
      ["--format", "json", "models", "endpoints", "z-ai/glm-5.3-flash", "--refresh"],
      home,
      {
        OPENROUTER_API_KEY: CALLER_KEY,
        ACPX_OPENROUTER_BASE_ALLOW: base,
      },
    );
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(
      seen,
      [`Bearer ${CALLER_KEY}`],
      "the CLI's own lookup authenticates with the env key",
    );
  } finally {
    server.close();
    removeTempHomeSync(home);
  }
});
