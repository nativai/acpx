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

// The admission class through the routed hop, on the REAL CLI entry in pod mode (brick 07575918). The rig
// (stub transport, fake API server, fake broker) is the one `pod-routed-branches.test.ts` uses, copied here so
// these rows live in a file of their own.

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

// ───────────── the admission class survives the routed hop (brick 07575918, staging row (a) RED) ─────────────
//
// ⚠️ THE HOP THAT LOST IT: `src/cli.ts` ran the placement step — and with it the routed branch, which reads
// `declaredAdmissionClass()` for the call's target — BEFORE `main()` called `takeAdmissionClassFromEnv()`. The
// captured class was still empty there, so `buildTransportEnv` sent none and the in-pod acpx (and its owner) never
// saw atrium's `interactive`: the person keep never armed from atrium (3 of 3 staging turns). `start()` now takes
// it first. The rows drive the REAL CLI entry (`src/cli.js`, routed, pod mode) with atrium's exact prompt argv
// (`spawnPrompt.ts` → `buildPromptInvocation`: `--approve-all --cwd <cwd> <agent> prompt --no-wait --session-id <id>
// --message-id <mid> --file -`, the text on stdin) and read what the stub transport — the process that stands for
// agent-exec — received, and the class the fake broker was asked for.
//
// WHAT THE FIX CHANGES AT THE BROKER (authority ruling, 2026-11-29): an ABSENT class already mapped to
// `interactive` (`brokerClassOf`, routed-call.ts), so until now EVERY routed call passed as a person's. The
// person's call reads `interactive` as before; an agent's message (`delivery` → `spawn`), a create (`spawn`) and
// a wakeup (`automation`) read as such for the first time. The broker uses the class only for its reserve.
const ATRIUM_ARGV = [
  "--approve-all",
  "--cwd",
  "/workspace",
  "claude",
  "prompt",
  "--no-wait",
  "--session-id",
  SESSION,
  "--message-id",
  "m-1",
  "--file",
  "-",
];

for (const [declared, brokerClass] of [
  ["interactive", "interactive"],
  ["delivery", "spawn"],
  ["spawn", "spawn"],
  ["automation", "automation"],
] as const) {
  test(`routed class: ACPX_ADMISSION_CLASS=${declared} on atrium's prompt reaches the pod's command, and the broker is asked as ${brokerClass}`, async () => {
    const pod = await podFixture({
      api: {},
      broker: { default: { steps: ["scheduling"], final: READY } },
      stub: { exit: 0 },
    });
    try {
      const result = await cli(
        ATRIUM_ARGV,
        { ...pod.env, ACPX_ADMISSION_CLASS: declared },
        "hello from atrium",
      );
      assert.equal(result.code, 0, result.stderr);
      const [call] = pod.calls();
      assert.ok(call, "the call reached the transport");
      assert.equal(call.env.ACPX_ADMISSION_CLASS, declared, "the class travels into the pod");
      assert.equal(call.payload, "hello from atrium");
      assert.equal(pod.brokerBodies()[0]?.class, brokerClass, "the class the broker is asked for");
    } finally {
      await pod.closeAll();
    }
  });
}

test("routed class NEGATIVE: the same argv with NO class (or an unknown one) sends none into the pod; the broker's own default for an absent class stays `interactive`", async () => {
  for (const declared of [undefined, "person", "INTERACTIVE", ""]) {
    const pod = await podFixture({
      api: {},
      broker: { default: { steps: ["scheduling"], final: READY } },
      stub: { exit: 0 },
    });
    try {
      const env = declared === undefined ? pod.env : { ...pod.env, ACPX_ADMISSION_CLASS: declared };
      const result = await cli(ATRIUM_ARGV, env, "hello");
      assert.equal(result.code, 0, `${declared}: ${result.stderr}`);
      const [call] = pod.calls();
      assert.ok(call);
      assert.equal(
        "ACPX_ADMISSION_CLASS" in call.env,
        false,
        `class ${JSON.stringify(declared)} must not reach the pod`,
      );
      assert.equal(pod.brokerBodies()[0]?.class, "interactive", `${declared}: unchanged default`);
    } finally {
      await pod.closeAll();
    }
  }
});
