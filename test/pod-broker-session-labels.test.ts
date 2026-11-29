import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyArgv } from "../src/pod/command-classes.js";
import type { PlacementDecision } from "../src/pod/placement-step.js";
import type { RoutedCallOptions } from "../src/pod/routed-call.js";
import { agentPodKey } from "../src/pod/routed-call.js";
import { dispatchUtility, type UtilityDeps } from "../src/pod/utility-branch.js";
import { startFakeApiServer } from "./pod-kit/fake-apiserver.js";
import { startFakeBroker } from "./pod-kit/fake-broker.js";
import { makeSessionRecord, writeSessionRecordFile } from "./runtime-test-helpers.js";

// Brick 8dc8170f — acpx puts the session's display name and brick in the broker request, so the broker's
// `session-name` / `brick` annotations on the agent pod are no longer "" (Atlas names the pod with them).
// The rows drive the REAL CLI in pod mode (A1's seam) against the kit's fake broker and read the POST body
// the broker received — the fake judges the body as `broker.py` does — plus the one OTHER path that builds a
// routed target (the utility branch), which must send neither field. A session has no name of its own: its
// SEAT's name is what atrium shows (`seat-display-name.ts`), and its brick is the seat's link, with
// `metadata.brick` as the cache (`seat-brick.ts`).

const SESSION = "11111111-1111-4111-8111-111111111111";
const SEAT = "22222222-2222-4222-8222-222222222222";
const UID = "33333333-3333-4333-8333-333333333333";
const BRICK = "8dc8170f-d93a-454b-a2f8-ef30c88e2541";
const KEY = agentPodKey(SESSION);
const CLAUDE = "node /opt/claude-agent-acp/dist/index.js";
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "broker-labels-"));
const READY = `ready ip=10.1.2.3 pod=ag-${KEY}-abcde uid=${UID} node=n1 placement=pool`;

const STUB = `#!/usr/bin/env node
process.exitCode = 0;
`;

type SeatRow = { name?: string; brickRef?: string };

type Fixture = {
  env: NodeJS.ProcessEnv;
  bodies: () => Array<Record<string, unknown>>;
  close: () => Promise<void>;
};

function saFixture(): string {
  const dir = fs.mkdtempSync(path.join(ROOT, "sa-"));
  fs.writeFileSync(path.join(dir, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(dir, "token"), "tok-1\n");
  return dir;
}

/**
 * A pod-mode box with NO pod for the session, so the CLI asks the broker. `seat` writes the seat store row
 * (raw bytes, like test/close-child-never-closes-caller.test.ts, so the fixture cannot mask a writer defect);
 * `record.seatId` / `record.metadata` seed the record.
 */
async function fixture(opts: {
  seat?: SeatRow;
  record?: { seatId?: string; metadata?: Record<string, string> };
}): Promise<Fixture> {
  const home = fs.mkdtempSync(path.join(ROOT, "home-"));
  const stubDir = fs.mkdtempSync(path.join(ROOT, "stub-"));
  fs.writeFileSync(path.join(stubDir, "agent-exec"), STUB, { mode: 0o755 });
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
  const api = await startFakeApiServer({ namespace: "dev-devbox", token: "tok-1" });
  const broker = await startFakeBroker({ default: { steps: ["scheduling"], final: READY } });
  await writeSessionRecordFile(
    home,
    makeSessionRecord({
      acpxRecordId: SESSION,
      acpSessionId: SESSION,
      agentCommand: CLAUDE,
      cwd: "/workspace",
      ...opts.record,
    }),
  );
  if (opts.seat) {
    const row: Record<string, unknown> = {
      seat_id: SEAT,
      created_at: "2026-11-29T00:00:00.000Z",
      active_holder_id: SESSION,
      next_ordinal: 2,
      closed_at: null,
      ...(opts.seat.name === undefined ? {} : { name: opts.seat.name }),
      ...(opts.seat.brickRef === undefined
        ? {}
        : { brick_id: opts.seat.brickRef, brick_id_validated: true }),
    };
    fs.writeFileSync(
      path.join(home, ".acpx", "sessions", "seats.json"),
      `${JSON.stringify({ [SEAT]: row })}\n`,
    );
  }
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
    "ACPX_BRICK",
  ]) {
    delete env[name];
  }
  return {
    env,
    bodies: () => broker.requests.filter((r) => r.method === "POST").map((r) => r.body ?? {}),
    close: async () => {
      await api.close();
      await broker.close();
    },
  };
}

function prompt(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [CLI, "claude", "prompt", "--session-id", SESSION, "hello"],
      { env, cwd: "/workspace", stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end("");
  });
}

/** Run one prompt on the fixture and return the ONE broker POST body (asserting there was exactly one). */
async function brokerBodyOf(f: Fixture): Promise<Record<string, unknown>> {
  try {
    const result = await prompt(f.env);
    assert.equal(result.code, 0, result.stderr);
    const bodies = f.bodies();
    assert.equal(bodies.length, 1, "the broker was asked exactly once");
    const [body] = bodies;
    assert.ok(body);
    // The positive control for every absence below: the request itself is the well-formed one.
    assert.equal(body.sessionId, SESSION);
    assert.equal(body.seat, SEAT);
    return body;
  } finally {
    await f.close();
  }
}

test("a seated session whose seat has a name and a brick link: the broker request carries both", async () => {
  const body = await brokerBodyOf(
    await fixture({
      seat: { name: "acpx broker sessionName impl (8dc8170f)", brickRef: BRICK },
      record: { seatId: SEAT },
    }),
  );
  assert.equal(body.sessionName, "acpx broker sessionName impl (8dc8170f)");
  assert.equal(body.brick, BRICK);
});

test("a seat's name is what atrium shows — the record's own metadata never supplies a name", async () => {
  const body = await brokerBodyOf(
    await fixture({
      seat: { name: "the seat's name", brickRef: BRICK },
      record: { seatId: SEAT, metadata: { name: "a metadata name", title: "a title" } },
    }),
  );
  assert.equal(body.sessionName, "the seat's name");
});

test('NEGATIVE: a seat with no name and no brick link → both fields ABSENT from the request, never ""', async () => {
  const body = await brokerBodyOf(await fixture({ seat: {}, record: { seatId: SEAT } }));
  assert.equal("sessionName" in body, false, `sessionName must be absent: ${JSON.stringify(body)}`);
  assert.equal("brick" in body, false, `brick must be absent: ${JSON.stringify(body)}`);
});

test("NEGATIVE: a whitespace-only seat name is absent, not sent as spaces", async () => {
  const body = await brokerBodyOf(
    await fixture({ seat: { name: "   ", brickRef: BRICK }, record: { seatId: SEAT } }),
  );
  assert.equal("sessionName" in body, false);
  assert.equal(body.brick, BRICK, "the control: the brick next to it still travels");
});

test("a seat with a name and NO link falls back to the record's metadata.brick cache", async () => {
  const body = await brokerBodyOf(
    await fixture({
      seat: { name: "named" },
      record: { seatId: SEAT, metadata: { brick: BRICK } },
    }),
  );
  assert.equal(body.sessionName, "named");
  assert.equal(body.brick, BRICK);
});

test("NEGATIVE: an unseated record has no name (no record-side fallback) and no brick → neither field is sent", async () => {
  // The record names no seat; the broker needs a `seat` label value, so the call falls back to the record id.
  const f = await fixture({ record: {} });
  try {
    const result = await prompt(f.env);
    assert.equal(result.code, 0, result.stderr);
    const [body] = f.bodies();
    assert.ok(body);
    assert.equal(body.sessionId, SESSION, "the control: the request is the session's");
    assert.equal("sessionName" in body, false);
    assert.equal("brick" in body, false);
  } finally {
    await f.close();
  }
});

test("the utility branch (a one-shot's pod belongs to no session) builds a target with NEITHER field", async () => {
  const argv = ["claude", "exec", "hi"];
  const classification = classifyArgv(argv, { builtInAgents: ["claude", "codex", "pi"] });
  assert.equal(classification.kind, "classified");
  const runs: RoutedCallOptions[] = [];
  const deps: UtilityDeps = {
    argv: () => argv,
    env: { PATH: "/usr/bin" },
    cwd: () => "/workspace",
    isTty: () => false,
    readStdin: async () => "",
    agentCommandOf: async () => CLAUDE,
    harnessOf: () => "claude",
    poolPlacement: async () => "pool",
    recordsCanAnswer: async () => false,
    lookup: async () => ({ state: "absent" }),
    releases: () => ({ ok: true, releases: { acpx: "r1" } }),
    admissionClass: () => undefined,
    run: async (options) => {
      runs.push(options);
      return { kind: "completed", exitCode: 0, callId: options.callId ?? "c" };
    },
    fail: async () => 1,
    stderr: () => undefined,
  };
  const decision = {
    kind: "branch",
    branch: "utility-pod",
    place: "control",
    classification,
    output: classification.kind === "classified" ? classification.output : "text",
  } as unknown as PlacementDecision & { kind: "branch" };
  const exit = await dispatchUtility(
    decision,
    { argv: [], write: () => undefined, writeStdout: () => undefined },
    deps,
  );
  assert.equal(exit, 0);
  assert.equal(runs.length, 1, "the control: the one-shot did reach `run`");
  const [options] = runs;
  assert.equal(options?.target.harness, "utility");
  assert.equal("sessionName" in (options?.target ?? {}), false);
  assert.equal("brick" in (options?.target ?? {}), false);
});
