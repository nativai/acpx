import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentPodKey } from "../src/pod/routed-call.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { startFakeApiServer } from "./pod-kit/fake-apiserver.js";
import { startFakeBroker } from "./pod-kit/fake-broker.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { stampedSeatStoreFileIn } from "./seat-store-fixture.js";
import { removeTempHome } from "./temp-home.js";
// brick 6ea6485d — a stdin reader that decodes each read separately turns a multi-byte character that
// straddles two reads into U+FFFD: silent, exit 0. Three readers had the shape
// (`routed-branches.ts` and `utility-branch.ts` on the control pod, `readPromptInputFromStdin` in
// `command-handlers.ts` for the local call). EVERY row here runs the BUILT bundle (`dist/cli.js`, the
// shape that ships) as a real child process reading a real pipe — never an in-memory stream, which
// has no read boundary to straddle.
//
// Every row feeds ONE big write then EOF — what atrium does with a >64 KiB prompt or batch. The child's
// pipe holds 64 KiB, the writer blocks on the rest, and node's first read takes exactly 65536 bytes, so a
// multi-byte character that STARTS 1..width-1 bytes before offset 65536 is cut by the first read however
// the reader is written. The "boundary" rows place a character there on purpose (3-byte `€`, 4-byte `😀`,
// at every cut position); the "bulk" rows are the brick's own shape (a long run of `€`, 65536 mod 3 = 1).
// An earlier draft cut the input with a timed pause between two writes: the child needs ~0.4 s to start, so
// the pause let both pieces sit in the pipe and the row passed on the unfixed reader. Never time a boundary.
//
// ⚠️ The rows assert on the bytes the SHIPPED bundle delivers: a pod-mode call hands the stub pod a
// payload file whose sha256 must equal the sha256 of what the caller wrote; a local call must print the
// text back unchanged. `build` runs before `build:test` in `pnpm test`, so `dist/cli.js` is the tree's own.

const SHIPPED_CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const MOCK_AGENT = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const MOCK_AGENT_COMMAND = `node ${JSON.stringify(MOCK_AGENT)}`;
const CLAUDE = "node /opt/claude-agent-acp/release-2/dist/index.js";
const SESSION = "5e55c0de-0000-4000-8000-0000000006ea";
const SEAT = "6ea6485d-1111-4111-8111-111111111111";
const UID = "44444444-4444-4444-8444-44444444446e";
const KEY = agentPodKey(SESSION);
const READ = 64 * 1024;

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A text whose UTF-8 form is over 64 KiB and has multi-byte characters across the first read boundary. */
const bigText = (unit: string, count: number) => unit.repeat(count);
const batchOf = (text: string) =>
  JSON.stringify({
    v: 1,
    messages: [
      {
        messageId: "11111111-1111-4111-8111-aaaaaaaaaaaa",
        prompt: [{ type: "text", text }],
      },
    ],
  });

/** `bytes` with the first `unit` character cut by the 64 KiB read: it starts `cut` bytes before offset 65536. */
function straddling(
  bodyOf: (text: string) => Buffer,
  unit: string,
  cut: number,
): { body: Buffer; text: string } {
  const lead = bodyOf(unit).indexOf(Buffer.from(unit));
  const text = `${"x".repeat(READ - cut - lead)}${unit.repeat(200)}`;
  const body = bodyOf(text);
  assert.equal(body.indexOf(Buffer.from(unit)), READ - cut, "the character starts where it must");
  return { body, text };
}
const CUTS = [
  ["3-byte €", "€", [1, 2]],
  ["4-byte 😀", "😀", [1, 2, 3]],
] as const;

type Done = { code: number | null; signal: string | null; stdout: Buffer; stderr: string };

function spawnCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin: Buffer,
  cwd = "/workspace",
): Promise<Done> {
  assert.ok(fs.existsSync(SHIPPED_CLI), `the built bundle must exist: ${SHIPPED_CLI}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SHIPPED_CLI, ...args], { env, cwd, stdio: "pipe" });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(out), stderr });
    });
    child.stdin.end(stdin);
  });
}

// ----------------------------------------------------------------------------------------------------
// Pod mode ON: the control pod reads stdin HERE and ships it as the payload file; the stub pod records
// the sha256 and length of the bytes it can read.
const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const argv = process.argv.slice(2);
const rest = argv.slice(argv.indexOf("--") + 1);
let value;
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i] === "--batch-file" || rest[i] === "--file" || rest[i] === "-f") value = rest[i + 1];
  else if (rest[i].startsWith("--batch-file=")) value = rest[i].slice("--batch-file=".length);
  else if (rest[i].startsWith("--file=")) value = rest[i].slice("--file=".length);
}
let bytes = Buffer.alloc(0);
let source = "none";
if (value === "-") source = "stdin";
else if (value !== undefined) {
  try { bytes = fs.readFileSync(value); source = "file"; } catch { source = "unreadable"; }
}
fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify({ rest, source, len: bytes.length, sha: crypto.createHash("sha256").update(bytes).digest("hex") }) + "\\n");
`;

type Call = { rest: string[]; source: string; len: number; sha: string };

async function podRun(args: string[], stdin: Buffer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-6ea6-"));
  const home = path.join(root, "home");
  const sessions = path.join(home, ".acpx", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const record = makeSessionRecord({
    acpxRecordId: SESSION,
    acpSessionId: `acp-${SESSION}`,
    agentCommand: CLAUDE,
    cwd: "/workspace",
    seatId: SEAT,
  });
  fs.writeFileSync(
    path.join(sessions, `${SESSION}.json`),
    `${JSON.stringify(serializeSessionRecordForDisk(record))}\n`,
  );
  fs.writeFileSync(
    stampedSeatStoreFileIn(sessions),
    JSON.stringify({
      [SEAT]: {
        seat_id: SEAT,
        created_at: "2026-11-25T10:00:00.000Z",
        active_holder_id: SESSION,
        next_ordinal: 2,
        closed_at: null,
      },
    }),
  );
  const broker = await startFakeBroker({
    default: {
      final: {
        ready: {
          ip: "10.9.8.7",
          pod: `ag-${KEY}-abcde`,
          uid: UID,
          node: "node-a",
          placement: "home",
        },
      },
    },
  });
  const api = await startFakeApiServer({ namespace: "dev-devbox", token: "tok-1", pods: [] });
  const sa = path.join(root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(sa, "token"), "tok-1\n");
  const stubDir = path.join(root, "stub");
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, "agent-exec"), STUB, { mode: 0o755 });
  const runtime = path.join(root, "runtime");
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NODE_TEST_CONTEXT: "child",
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: home,
    ACPX_POD_SA_DIR: sa,
    ACPX_POD_API_URL: api.url,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
    NV_AGENT_BROKER_URL: broker.url,
    ACPX_AGENT_EXEC: path.join(stubDir, "agent-exec"),
    ACPX_TEST_RUNTIME_DIR: runtime,
    ACPX_ADMISSION_CLASS: "delivery",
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
    "ACPX_DEFAULT_OWNER",
    "ACPX_SESSION_ROOT",
  ]) {
    delete env[name];
  }
  try {
    const done = await spawnCli(args, env, stdin);
    const callsFile = path.join(stubDir, "calls.jsonl");
    const calls: Call[] = fs.existsSync(callsFile)
      ? fs
          .readFileSync(callsFile, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as Call)
      : [];
    return { done, calls };
  } finally {
    await Promise.all([broker.close(), api.close()]);
    await removeTempHome(root);
  }
}

/** The three routed shapes: a prompt with `--file -` and a batch (routed-branches), and `exec` (utility-branch). */
const POD_SHAPES: Array<{
  label: string;
  args: string[];
  bodyOf: (text: string) => Buffer;
}> = [
  {
    label: "prompt --file - (session pod, routed-branches reader)",
    args: [
      "--approve-all",
      "--cwd",
      "/workspace",
      "claude",
      "prompt",
      "--session-id",
      SESSION,
      "--file",
      "-",
    ],
    bodyOf: (text) => Buffer.from(text),
  },
  {
    label: "prompt --batch-file - (atrium's batch spawn, routed-branches reader)",
    args: [
      "--approve-all",
      "--cwd",
      "/workspace",
      "claude",
      "prompt",
      "--no-wait",
      "--session-id",
      SESSION,
      "--batch-file",
      "-",
    ],
    bodyOf: (text) => Buffer.from(batchOf(text)),
  },
  {
    label: "exec --file - (utility pod, utility-branch reader)",
    args: ["--agent", CLAUDE, "--cwd", "/workspace", "exec", "--file", "-"],
    bodyOf: (text) => Buffer.from(text),
  },
];

for (const shape of POD_SHAPES) {
  test(`6ea6 · pod mode ON · ${shape.label}: a >64 KiB input with a 3-byte character straddling the first read arrives byte-identical`, async () => {
    const body = shape.bodyOf(bigText("€", 400_000));
    assert.ok(body.length > READ);
    const { done, calls } = await podRun(shape.args, body);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(calls.length, 1, "one routed call");
    assert.equal(calls[0].source, "file", JSON.stringify(calls[0]));
    assert.equal(calls[0].len, body.length, "the pod reads as many bytes as the caller wrote");
    assert.equal(calls[0].sha, sha(body), "and the same bytes");
  });

  for (const [name, unit, cuts] of CUTS) {
    for (const cut of cuts) {
      test(`6ea6 · pod mode ON · ${shape.label}: the first read cuts a ${name} after ${cut} byte(s) — delivered byte-identical`, async () => {
        const { body } = straddling(shape.bodyOf, unit, cut);
        const { done, calls } = await podRun(shape.args, body);
        assert.equal(done.code, 0, done.stderr);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].len, body.length);
        assert.equal(calls[0].sha, sha(body));
      });
    }
  }
}

// ----------------------------------------------------------------------------------------------------
// Pod mode OFF: the local call reads stdin itself (`readPromptInputFromStdin`) and the mock agent
// echoes the prompt back.
function localEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ACPX_STATE_HOME: home };
  for (const name of [
    "ACPX_OWNER_PLACEMENT",
    "ACPX_SESSION_URL",
    "ACPX_SESSION_NAME",
    "ACPX_SEAT_URL",
    "ACPX_PARENT_SESSION_URL",
    "ACPX_PARENT_SEAT_URL",
    "ACPX_TASK_FOLDER",
    "ACPX_BRICK",
    "ACPX_BRICK_PATH",
    "ACPX_OWNER_LOG",
    "ACPX_DEFAULT_OWNER",
  ]) {
    delete env[name];
  }
  return env;
}

async function localRun(args: string[], stdin: Buffer) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-6ea6-local-"));
  fs.mkdirSync(path.join(home, "workspace"));
  try {
    return await spawnCli(
      [
        "--agent",
        MOCK_AGENT_COMMAND,
        "--cwd",
        path.join(home, "workspace"),
        "--format",
        "quiet",
        ...args,
      ],
      localEnv(home),
      stdin,
      path.join(home, "workspace"),
    );
  } finally {
    await removeTempHome(home);
  }
}

const LOCAL_SHAPES: Array<{ label: string; args: string[] }> = [
  { label: "exec with the prompt on stdin", args: ["exec"] },
  { label: "exec --file -", args: ["exec", "--file", "-"] },
];

for (const shape of LOCAL_SHAPES) {
  test(`6ea6 · pod mode OFF · ${shape.label}: a >64 KiB prompt with a 3-byte character straddling the first read is echoed back byte-identical`, async () => {
    const text = bigText("€", 200_000);
    const stdin = Buffer.from(`echo ${text}`);
    assert.ok(stdin.length > READ);
    const done = await localRun(shape.args, stdin);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(done.stdout.toString("utf8").trimEnd(), text);
  });

  for (const [name, unit, cuts] of CUTS) {
    for (const cut of cuts) {
      test(`6ea6 · pod mode OFF · ${shape.label}: the first read cuts a ${name} after ${cut} byte(s) — echoed back unchanged`, async () => {
        const { body, text } = straddling((t) => Buffer.from(`echo ${t}`), unit, cut);
        const done = await localRun(shape.args, body);
        assert.equal(done.code, 0, done.stderr);
        assert.equal(done.stdout.toString("utf8").trimEnd(), text);
      });
    }
  }
}

// ----------------------------------------------------------------------------------------------------
// Negatives: well-formed inputs the fix must not disturb.
test("6ea6 · negative (control): a >64 KiB ASCII input is delivered byte-identical in both modes — the instrument itself does not corrupt", async () => {
  const text = "a".repeat(300_000);
  const done = await localRun(["exec"], Buffer.from(`echo ${text}`));
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.stdout.toString("utf8").trimEnd(), text);
  const body = Buffer.from(text);
  const { done: pod, calls } = await podRun(POD_SHAPES[0].args, body);
  assert.equal(pod.code, 0, pod.stderr);
  assert.equal(calls[0]?.sha, sha(body));
});

test("6ea6 · mixed 1-, 2-, 3- and 4-byte characters over 64 KiB (boundaries fall inside several kinds) are echoed back unchanged", async () => {
  const text = bigText("aä€😀", 40_000);
  const done = await localRun(["exec"], Buffer.from(`echo ${text}`));
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.stdout.toString("utf8").trimEnd(), text);
});
