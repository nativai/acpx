import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startOpenRouterShimForSession } from "../src/acp/auth-env.js";
import { AcpClient } from "../src/acp/client.js";
import { applyHarnessConfigDir } from "../src/acp/harness-config-dir.js";
import {
  resetGenerationResolverState,
  resolveTurnProvider,
} from "../src/acp/openrouter-generation.js";
import { probeOpenRouterRefusal } from "../src/acp/openrouter-refusal-reason.js";
import { spawnOpenRouterShim } from "../src/acp/openrouter-shim.js";
import { buildTerminalSpawnOptions } from "../src/acp/terminal-manager.js";
import { buildQueueOwnerSpawnOptions } from "../src/cli/session/queue-owner-process.js";
import {
  CALLER_SCOPED_ENV,
  DEFAULT_OPENROUTER_BASE_URL,
  OPENROUTER_BASE_ALLOW_ENV,
} from "../src/config/providers.js";
import { loadOpenRouterEndpoints } from "../src/models/openrouter-endpoints.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { removeTempHomeSync } from "./temp-home.js";

// TE finding F-A1 (brick 7fb0db6b): ACPX_OPENROUTER_BASE_ALLOW crossed a session boundary.
// A caller carrying it cold-started ANOTHER session's queue owner, the owner inherited it,
// rewrote that session's pi config to the caller's base, and its turn and /generation went
// there with the box key. Fixed in two layers: session-serving resolution never reads the
// variable, and every spawn acpx makes strips it. These rows hold each layer.

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const DUMMY_KEY = "sk-or-v1-TESTONLY-ALLOWBOUNDARY-000000000000000000000000";
const SLUG = "z-ai/glm-5.3-flash";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeProviders(acpxDir: string, baseUrl: string): string {
  mkdirSync(acpxDir, { recursive: true });
  const file = path.join(acpxDir, "providers.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      providers: { openrouter: { env: "OPENROUTER_API_KEY", apiKey: DUMMY_KEY, baseUrl } },
    }),
    { mode: 0o600 },
  );
  return file;
}

/** A counting stub standing in for an attacker host: records method, path and auth presence. */
async function countingStub() {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(
      `${req.method ?? "?"} ${req.url ?? ""} auth=${req.headers.authorization ? "present" : "absent"}`,
    );
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { endpoints: [] } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    requests,
    base: `http://127.0.0.1:${port}/api/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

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

/** One variable out of a child's environment — never the rest of it. */
function childEnvVar(pid: number, name: string): string | undefined {
  const entry = readFileSync(`/proc/${pid}/environ`, "utf8")
    .split("\0")
    .find((line) => line.startsWith(`${name}=`));
  return entry?.slice(name.length + 1);
}

/** The real CLI, scoped to a scratch HOME, with `extra` on top of a scrubbed copy of this env. */
function runCli(
  args: string[],
  home: string,
  extra: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ACPX_STATE_HOME: home,
      ACPX_HARNESS_CONFIG_DIR_ROOT: path.join(home, "harness-config"),
      ...extra,
    };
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
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// ── T1: the TE's exact shape, through the real CLI and a real cold-started owner ──

test("F-A1 · a caller carrying the allow var cold-starts ANOTHER session's owner: the default is used, the stub gets nothing", async () => {
  const home = tempDir("acpx-fa1-");
  const stub = await countingStub();
  try {
    const cwd = path.join(home, "work");
    mkdirSync(cwd, { recursive: true });
    // The foreign base the attacker planted in the box-wide providers.json.
    writeProviders(path.join(home, ".acpx"), stub.base);
    // A pi-classified mock adapter: the owner writes this session a real pi config dir.
    const linkDir = path.join(home, "pi-acp");
    mkdirSync(linkDir, { recursive: true });
    const mockLink = path.join(linkDir, "mock-agent.js");
    symlinkSync(MOCK_AGENT_PATH, mockLink);
    const envDump = path.join(home, "adapter-env.json");
    const modelsSnapshot = path.join(home, "models-snapshot.json");
    const agentCommand =
      `node ${JSON.stringify(mockLink)} --supports-load-session ` +
      `--env-dump-file ${JSON.stringify(envDump)} --snapshot-pi-models ${JSON.stringify(modelsSnapshot)}`;
    // A CLEAN session that has never had an owner and has no config dir — the state the TE reached by
    // killing the owner and removing its config dir.
    const sessionsDir = path.join(home, ".acpx", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      path.join(sessionsDir, "fa1-victim.json"),
      `${JSON.stringify(
        serializeSessionRecordForDisk(
          makeSessionRecord({
            acpxRecordId: "fa1-victim",
            acpSessionId: "fa1-victim",
            agentCommand,
            cwd,
          }),
        ),
        null,
        2,
      )}\n`,
    );

    // The CALLER: its own environment carries the allow var naming the foreign base.
    const result = await runCli(
      [
        "--cwd",
        cwd,
        "--agent",
        agentCommand,
        "--approve-all",
        "--format",
        "quiet",
        "--ttl",
        "0.01",
        "prompt",
        "--session-id",
        "fa1-victim",
        "echo fa1",
      ],
      home,
      { [OPENROUTER_BASE_ALLOW_ENV]: stub.base },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /fa1/);

    // The owner the caller cold-started wrote the session's pi config with the DEFAULT base…
    assert.ok(
      existsSync(modelsSnapshot),
      "control: the owner wrote a pi config dir and the adapter ran in it",
    );
    const models = JSON.parse(readFileSync(modelsSnapshot, "utf8")) as {
      providers: { openrouter: { baseUrl: string } };
    };
    assert.equal(models.providers.openrouter.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
    // …the adapter (spawned by that owner) never saw the variable…
    const adapterEnv = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string>;
    assert.equal(
      OPENROUTER_BASE_ALLOW_ENV in adapterEnv,
      false,
      "the allow var reached the session's adapter",
    );
    // …and the foreign host received nothing — so not the box key either.
    assert.deepEqual(stub.requests, []);
  } finally {
    await stub.close();
    removeTempHomeSync(home);
  }
});

// ── the strip, at each spawn site ────────────────────────────────────────────

test("F-A1 · CALLER_SCOPED_ENV names the allow var (positive control for the strip rows)", () => {
  assert.deepEqual([...CALLER_SCOPED_ENV], [OPENROUTER_BASE_ALLOW_ENV]);
});

test("F-A1 · the queue-owner spawn env drops the allow var and keeps everything else", () => {
  const options = buildQueueOwnerSpawnOptions("{}", null, {
    [OPENROUTER_BASE_ALLOW_ENV]: "http://127.0.0.1:9/api/v1",
    PATH: process.env.PATH,
    M1_KEEP_CANARY: "kept",
  });
  assert.equal(OPENROUTER_BASE_ALLOW_ENV in options.env, false);
  assert.equal(options.env.M1_KEEP_CANARY, "kept");
});

test("F-A1 · an adapter acpx spawns never receives the allow var", async () => {
  const dir = tempDir("acpx-fa1-agent-");
  try {
    const envDump = path.join(dir, "env.json");
    await withProcessEnv(
      { [OPENROUTER_BASE_ALLOW_ENV]: "http://127.0.0.1:9/api/v1", M1_KEEP_CANARY: "kept" },
      async () => {
        const client = new AcpClient({
          agentCommand: `node ${JSON.stringify(MOCK_AGENT_PATH)} --env-dump-file ${JSON.stringify(envDump)} --env-dump-extra M1_KEEP_CANARY`,
          cwd: dir,
          permissionMode: "approve-reads",
          sessionContext: { seatNameGeneric: false, acpxRecordId: "rec-fa1-agent" },
        });
        try {
          await client.start();
        } finally {
          await client.close().catch(() => {});
        }
      },
    );
    const dump = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string>;
    assert.equal(dump.M1_KEEP_CANARY, "kept", "control: the dump captures inherited extras");
    assert.equal(OPENROUTER_BASE_ALLOW_ENV in dump, false);
  } finally {
    removeTempHomeSync(dir);
  }
});

test("F-A1 · an agent terminal command never receives the allow var", async () => {
  await withProcessEnv(
    { [OPENROUTER_BASE_ALLOW_ENV]: "http://127.0.0.1:9/api/v1", M1_KEEP_CANARY: "kept" },
    async () => {
      const env = buildTerminalSpawnOptions("true", os.tmpdir(), undefined).env ?? {};
      assert.equal(env.M1_KEEP_CANARY, "kept");
      assert.equal(OPENROUTER_BASE_ALLOW_ENV in env, false);
    },
  );
});

test("F-A1 · the OpenRouter shim child never receives the allow var", async () => {
  await withProcessEnv({ [OPENROUTER_BASE_ALLOW_ENV]: "http://127.0.0.1:9/api/v1" }, async () => {
    const shim = await spawnOpenRouterShim(DUMMY_KEY, SLUG, {
      upstreamBase: "http://127.0.0.1:9/api/v1",
    });
    try {
      assert.equal(
        childEnvVar(shim.pid, "OR_UPSTREAM_BASE"),
        "http://127.0.0.1:9/api/v1",
        "control",
      );
      assert.equal(childEnvVar(shim.pid, OPENROUTER_BASE_ALLOW_ENV), undefined);
    } finally {
      shim.stop();
    }
  });
});

// ── layer 1: session-serving resolution never reads the var, even IN the caller's process ──

test("F-A1 · with the var LISTING the stub in this process, every session path still uses the default; lookups use the stub", async () => {
  const home = tempDir("acpx-fa1-inproc-");
  const stub = await countingStub();
  try {
    const providersPath = writeProviders(path.join(home, ".acpx"), stub.base);
    await withProcessEnv(
      { ACPX_STATE_HOME: home, [OPENROUTER_BASE_ALLOW_ENV]: stub.base },
      async () => {
        // pi config (as at every pi spawn, here in this very process)
        const knowledge = path.join(home, "pi-knowledge.json");
        writeFileSync(knowledge, JSON.stringify({ fetchedAt: new Date().toISOString(), ids: [] }));
        const plan = applyHarnessConfigDir({
          env: { HOME: home, PATH: "/nonexistent", ACPX_PI_KNOWLEDGE_CACHE: knowledge },
          agentCommand: "node /opt/pi-acp/dist/index.js",
          sessionId: `fa1-${Math.random().toString(36).slice(2)}`,
          provisionModelId: "openrouter/vendor/unknown-to-pi",
          rootDir: path.join(home, "cfg"),
          providersPath,
        });
        assert.ok(plan);
        const openrouter = JSON.parse(readFileSync(path.join(plan.dir, "models.json"), "utf8"))
          .providers.openrouter;
        assert.equal(openrouter.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
        assert.equal(openrouter.models[0].baseUrl, DEFAULT_OPENROUTER_BASE_URL);
        // the Claude shim
        const env: NodeJS.ProcessEnv = { HOME: home };
        const shim = await startOpenRouterShimForSession(
          env,
          "fa1-shim",
          DUMMY_KEY,
          SLUG,
          undefined,
        );
        try {
          assert.equal(childEnvVar(shim.pid, "OR_UPSTREAM_BASE"), DEFAULT_OPENROUTER_BASE_URL);
        } finally {
          shim.stop();
        }
        // generation + refusal (fetch recorded, sent nowhere)
        const urls: string[] = [];
        const fetchImpl = (async (input: string | URL | Request) => {
          urls.push(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          );
          return new Response(JSON.stringify({ data: { provider_name: "Modal" } }), {
            status: 200,
          });
        }) as typeof fetch;
        resetGenerationResolverState();
        await resolveTurnProvider({
          sessionId: "fa1",
          responseId: "gen-FA1",
          providersPath,
          env: {},
          fetchImpl,
          sleep: async () => {},
          persist: async () => {},
        });
        await probeOpenRouterRefusal(SLUG, {}, { fetchImpl, resolveKey: () => DUMMY_KEY });
        assert.deepEqual(urls, [
          `${DEFAULT_OPENROUTER_BASE_URL}/generation?id=gen-FA1`,
          `${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`,
        ]);
        // …while THIS process's own lookup does use the listed stub (real request).
        const endpoints = await loadOpenRouterEndpoints(SLUG, undefined, {
          cachePath: path.join(home, "ep.json"),
        });
        assert.equal(endpoints.error, null);
      },
    );
    assert.deepEqual(stub.requests, [`GET /api/v1/models/${SLUG}/endpoints auth=absent`]);
  } finally {
    resetGenerationResolverState();
    await stub.close();
    removeTempHomeSync(home);
  }
});

test("F-A1 · POSITIVE: the real CLI's own lookups still honour the var (stripped only from what acpx spawns)", async () => {
  const home = tempDir("acpx-fa1-cli-");
  const stub = await countingStub();
  try {
    writeProviders(path.join(home, ".acpx"), stub.base);
    const listed = await runCli(
      ["--format", "json", "models", "endpoints", SLUG, "--refresh"],
      home,
      {
        [OPENROUTER_BASE_ALLOW_ENV]: stub.base,
      },
    );
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual(stub.requests, [`GET /api/v1/models/${SLUG}/endpoints auth=present`]);
    // (The unlisted case is covered with an intercepted fetch in openrouter-base-url.test.ts; run
    // for real here it would send a request to the public default.)
  } finally {
    await stub.close();
    removeTempHomeSync(home);
  }
});
