import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentPodKey } from "../src/pod/routed-call.js";
import { startFakeApiServer, type ApiScript } from "./pod-kit/fake-apiserver.js";
import { startFakeBroker, type BrokerScript } from "./pod-kit/fake-broker.js";
import { makeSessionRecord, writeSessionRecordFile } from "./runtime-test-helpers.js";

// An AGENT's raw `acpx prompt` is marked as an agent's call at the pod broker (brick 6b0bdd55, konsiq R16): on the
// REAL CLI entry in pod mode, with no ACPX_ADMISSION_CLASS, a caller carrying an agent identity reads `spawn` where
// it used to read `interactive` (a person's — the one place a box keeps for people). The rig (stub transport,
// fake API server, fake broker) is `pod-routed-class.test.ts`'s, copied so these rows live in a file of their own.

const SESSION = "11111111-1111-4111-8111-111111111111";
const UID = "33333333-3333-4333-8333-333333333333";
const KEY = agentPodKey(SESSION);
const CLAUDE = "node /opt/claude-agent-acp/dist/index.js";
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "routed-class-"));

function saFixture(): string {
  const dir = fs.mkdtempSync(path.join(ROOT, "sa-"));
  fs.writeFileSync(path.join(dir, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(dir, "token"), "tok-1\n");
  return dir;
}

const kitApi = (script: ApiScript = {}) =>
  startFakeApiServer({ namespace: "dev-devbox", token: "tok-1", ...script });

const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const script = JSON.parse(fs.readFileSync(path.join(dir, "script.json"), "utf8"));
const argv = process.argv.slice(2);
const at = argv.indexOf("--payload");
const payload = at >= 0 && fs.existsSync(argv[at + 1]) ? fs.readFileSync(argv[at + 1], "utf8") : undefined;
const calls = path.join(dir, "calls.jsonl");
fs.appendFileSync(calls, JSON.stringify({ argv, payload, env: process.env }) + "\\n");
if (script.stdout) process.stdout.write(script.stdout);
process.exitCode = script.exit ?? 0;
`;

type Pod = {
  home: string;
  env: NodeJS.ProcessEnv;
  calls(): Array<{ argv: string[]; payload?: string; env: Record<string, string> }>;
  closeAll(): Promise<void>;
  brokerSeen: () => number;
  brokerBodies: () => Array<Record<string, unknown>>;
};

async function podFixture(opts: {
  /** The record's agent command (default: the Claude SDK adapter). */
  command?: string;
  /** The kit API server's script: the pods it shows and its faults. */
  api: ApiScript;
  broker?: BrokerScript;
  stub?: { exit?: number; stdout?: string };
}): Promise<Pod> {
  const home = fs.mkdtempSync(path.join(ROOT, "home-"));
  const stubDir = fs.mkdtempSync(path.join(ROOT, "stub-"));
  fs.writeFileSync(path.join(stubDir, "agent-exec"), STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(stubDir, "script.json"), JSON.stringify(opts.stub ?? {}));
  const runtime = fs.mkdtempSync(path.join(ROOT, "runtime-"));
  for (const tool of [
    "acpx",
    "acpx-ui",
    "claude-agent-acp",
    "codex-acp",
    "claude-pty-acp",
    "pi",
    "pi-acp",
  ]) {
    fs.mkdirSync(path.join(runtime, ".releases", tool, "r"), { recursive: true });
    fs.symlinkSync(`.releases/${tool}/r`, path.join(runtime, tool));
  }
  const api = await kitApi(opts.api);
  const broker = await startFakeBroker(opts.broker ?? {});
  await writeSessionRecordFile(
    home,
    makeSessionRecord({
      acpxRecordId: SESSION,
      acpSessionId: SESSION,
      agentCommand: opts.command ?? CLAUDE,
      cwd: "/workspace",
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NODE_TEST_CONTEXT: "child",
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: home,
    NV_POD_NAME: "dev-server-abc",
    NV_POD_UID: "ctl-uid-1",
    NV_NODE_NAME: "node-a",
    ACPX_POD_SA_DIR: saFixture(),
    ACPX_POD_API_URL: api.url,
    NV_AGENT_BROKER_URL: broker.url,
    ACPX_AGENT_EXEC: path.join(stubDir, "agent-exec"),
    ACPX_TEST_RUNTIME_DIR: runtime,
  };
  for (const name of [
    "ACPX_SESSION_URL",
    "ACPX_SESSION_NAME",
    "ACPX_SEAT_URL",
    "ACPX_SESSION_RECORD_ID",
    "ACPX_PARENT_SESSION_URL",
    "ACPX_PARENT_SEAT_URL",
    "ACPX_STATE_HOME",
    "ACPX_ROUTED",
    "ACPX_ADMISSION_CLASS",
    "NV_WORKBENCH_SEAT",
  ]) {
    delete env[name];
  }
  return {
    home,
    env,
    calls: () => {
      const file = path.join(stubDir, "calls.jsonl");
      return fs.existsSync(file)
        ? fs
            .readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .map(
              (l) =>
                JSON.parse(l) as { argv: string[]; payload?: string; env: Record<string, string> },
            )
        : [];
    },
    closeAll: async () => {
      await api.close();
      await broker.close();
    },
    brokerSeen: () => broker.requests.length,
    brokerBodies: () => broker.requests.filter((r) => r.method === "POST").map((r) => r.body ?? {}),
  };
}

type Cli = { code: number | null; stdout: string; stderr: string };

function cli(args: string[], env: NodeJS.ProcessEnv, stdin?: string): Promise<Cli> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      cwd: "/workspace",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });
}

const READY = `ready ip=10.1.2.3 pod=ag-${KEY}-abcde uid=${UID} node=n1 placement=pool`;

// An agent's own shell: `acpx --cwd /workspace claude prompt --session-id <id> <text>` (no atrium marks).
const RAW_ARGV = [
  "--cwd",
  "/workspace",
  "claude",
  "prompt",
  "--session-id",
  SESSION,
  "--file",
  "-",
];
const SESSION_URL = `https://atrium.example/?session=${SESSION}`;
const SEAT_UUID = "44444444-4444-4444-8444-444444444444";

type Seen = { brokerClass: unknown; transportClass: string | undefined };

/** Runs one raw prompt through the real CLI and reads the broker's class and the transport env's. */
async function rawPrompt(extraEnv: Record<string, string>): Promise<Seen> {
  const pod = await podFixture({
    api: {},
    broker: { default: { steps: ["scheduling"], final: READY } },
    stub: { exit: 0 },
  });
  try {
    const result = await cli(RAW_ARGV, { ...pod.env, ...extraEnv }, "hello");
    assert.equal(result.code, 0, result.stderr);
    const [call] = pod.calls();
    assert.ok(call, "the call reached the transport");
    return {
      brokerClass: pod.brokerBodies()[0]?.class,
      transportClass: call.env.ACPX_ADMISSION_CLASS,
    };
  } finally {
    await pod.closeAll();
  }
}

for (const [name, identity] of [
  ["ACPX_SESSION_URL", { ACPX_SESSION_URL: SESSION_URL }],
  ["ACPX_SESSION_RECORD_ID", { ACPX_SESSION_RECORD_ID: SESSION }],
  ["both", { ACPX_SESSION_URL: SESSION_URL, ACPX_SESSION_RECORD_ID: SESSION }],
] as const) {
  test(`agent shell class: ${name} and no class → the broker is asked as spawn, and the transport carries spawn`, async () => {
    assert.deepEqual(await rawPrompt(identity), { brokerClass: "spawn", transportClass: "spawn" });
  });
}

test("agent shell class: no identity and no class → the broker is asked as interactive, the transport carries none (a person at a bare terminal, as before)", async () => {
  assert.deepEqual(await rawPrompt({}), { brokerClass: "interactive", transportClass: undefined });
});

for (const [declared, brokerClass] of [
  ["interactive", "interactive"],
  ["delivery", "spawn"],
  ["automation", "automation"],
] as const) {
  test(`agent shell class: an explicit ${declared} WINS over an agent identity (atrium's word is never overridden)`, async () => {
    assert.deepEqual(
      await rawPrompt({
        ACPX_SESSION_URL: SESSION_URL,
        ACPX_SESSION_RECORD_ID: SESSION,
        ACPX_ADMISSION_CLASS: declared,
      }),
      { brokerClass, transportClass: declared },
    );
  });
}

test("agent shell class: an empty or whitespace identity counts as ABSENT → interactive, none", async () => {
  for (const blank of ["", " ", "  \t "]) {
    assert.deepEqual(
      await rawPrompt({ ACPX_SESSION_URL: blank, ACPX_SESSION_RECORD_ID: blank }),
      { brokerClass: "interactive", transportClass: undefined },
      JSON.stringify(blank),
    );
  }
});

test("agent shell class NEGATIVE: identity alone NEVER makes interactive — every identity shape reads a class that is not the person's", async () => {
  const shapes: Array<Record<string, string>> = [
    { ACPX_SESSION_URL: SESSION_URL },
    { ACPX_SESSION_RECORD_ID: SESSION },
    {
      ACPX_SESSION_URL: SESSION_URL,
      ACPX_SESSION_RECORD_ID: SESSION,
      NV_WORKBENCH_SEAT: SEAT_UUID,
    },
  ];
  for (const identity of shapes) {
    const seen = await rawPrompt(identity);
    assert.notEqual(seen.brokerClass, "interactive", JSON.stringify(Object.keys(identity)));
    assert.notEqual(seen.transportClass, "interactive", JSON.stringify(Object.keys(identity)));
  }
});

// ───────────── a PERSON's terminal is not an agent's, whatever its environment carries ─────────────
// The control's entrypoint starts ttyd and VS Code's serve-web with NV_WORKBENCH_SEAT=terminal (an `env` prefix on
// those two commands only — `tests/entrypoint-switch.sh` in argocd-master-application holds that scope). The two
// identity names are NOT set there today; if something ever sets them (an agent-started tmux a person attaches
// to, a pasted export), the person's prompt must still read `interactive`.

test("agent shell class: identity + NV_WORKBENCH_SEAT=terminal (a person's ttyd / VS Code terminal) → interactive, none", async () => {
  for (const seat of ["terminal", " terminal "]) {
    assert.deepEqual(
      await rawPrompt({
        ACPX_SESSION_URL: SESSION_URL,
        ACPX_SESSION_RECORD_ID: SESSION,
        NV_WORKBENCH_SEAT: seat,
      }),
      { brokerClass: "interactive", transportClass: undefined },
      JSON.stringify(seat),
    );
  }
});

test("agent shell class: identity + NV_WORKBENCH_SEAT=<a uuid> (an agent's workbench shell) → spawn: only the value `terminal` is a person's", async () => {
  assert.deepEqual(
    await rawPrompt({
      ACPX_SESSION_URL: SESSION_URL,
      ACPX_SESSION_RECORD_ID: SESSION,
      NV_WORKBENCH_SEAT: SEAT_UUID,
    }),
    { brokerClass: "spawn", transportClass: "spawn" },
  );
});

test("agent shell class: an explicit class from a terminal still wins (the veto only stops the INFERENCE)", async () => {
  assert.deepEqual(
    await rawPrompt({
      ACPX_SESSION_URL: SESSION_URL,
      NV_WORKBENCH_SEAT: "terminal",
      ACPX_ADMISSION_CLASS: "automation",
    }),
    { brokerClass: "automation", transportClass: "automation" },
  );
});
