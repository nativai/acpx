import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyArgv } from "../src/pod/command-classes.js";
import type { PlacementDecision } from "../src/pod/placement-step.js";
import {
  agentPodKey,
  LABELS_BOUND_MS,
  runRoutedCall,
  type RoutedCallOptions,
} from "../src/pod/routed-call.js";
import { dispatchUtility, type UtilityDeps } from "../src/pod/utility-branch.js";
import { startFakeApiServer } from "./pod-kit/fake-apiserver.js";
import { RELEASE_TOOLS, startFakeBroker } from "./pod-kit/fake-broker.js";
import { makeSessionRecord, writeSessionRecordFile } from "./runtime-test-helpers.js";
import { stampedSeatStoreFileIn } from "./seat-store-fixture.js";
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
  /** Make seats.json a FIFO nobody writes: a read of it never completes (a stalled `hard` NFS mount). */
  seatStoreFifo?: boolean;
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
  if (opts.seat && !opts.seatStoreFifo) {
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
      stampedSeatStoreFileIn(path.join(home, ".acpx", "sessions")),
      `${JSON.stringify({ [SEAT]: row })}\n`,
    );
  }
  if (opts.seatStoreFifo) {
    execFileSync("mkfifo", [stampedSeatStoreFileIn(path.join(home, ".acpx", "sessions"))]);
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

/** The CLI is killed at `killAfterMs`: a call that hangs is a red row (`code: null`), never a hung suite. */
function prompt(
  env: NodeJS.ProcessEnv,
  killAfterMs = 60_000,
): Promise<{ code: number | null; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      [CLI, "claude", "prompt", "--session-id", SESSION, "hello"],
      { env, cwd: "/workspace", stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    const killer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stderr, ms: Date.now() - startedAt });
    });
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

// ───────────────── the labels never cost the call (TE of 8dc8170f: F2 hang, F3 size, F4 cost) ─────────────────

test("a seat store whose read NEVER completes (a FIFO, as a stalled hard NFS mount): the call completes, asks the broker once, without the fields", async () => {
  const f = await fixture({
    seat: { name: "never read", brickRef: BRICK },
    seatStoreFifo: true,
    record: { seatId: SEAT },
  });
  try {
    const result = await prompt(f.env, 30_000);
    assert.equal(
      result.code,
      0,
      `${result.stderr} (code null = killed: the call hung; broker POSTs seen: ${f.bodies().length})`,
    );
    assert.ok(
      result.ms < 25_000,
      `finished in ${result.ms} ms; the labels' bound is ${LABELS_BOUND_MS} ms`,
    );
    const [body, ...rest] = f.bodies();
    assert.equal(rest.length, 0);
    assert.ok(body);
    assert.equal(body.sessionId, SESSION, "the control: the request is the session's");
    assert.equal("sessionName" in body, false);
    assert.equal("brick" in body, false);
  } finally {
    await f.close();
  }
});

test("a seat name over the broker's whole body limit (70,000 chars): truncated to 256 code points, the call still exits 0", async () => {
  const body = await brokerBodyOf(
    await fixture({
      seat: { name: "n".repeat(70_000), brickRef: BRICK },
      record: { seatId: SEAT },
    }),
  );
  assert.equal(body.sessionName, "n".repeat(256));
  assert.equal(body.brick, BRICK);
});

test("a name of 300 emoji is cut at 256 CODE POINTS — no surrogate pair is split", async () => {
  const body = await brokerBodyOf(
    await fixture({ seat: { name: "😀".repeat(300) }, record: { seatId: SEAT } }),
  );
  const name = String(body.sessionName);
  assert.equal(Array.from(name).length, 256);
  assert.equal(name, "😀".repeat(256));
  // a lone surrogate does not survive a UTF-8 round trip (it becomes U+FFFD)
  assert.equal(Buffer.from(name, "utf8").toString("utf8"), name);
});

test("a seat link AND a different metadata.brick: the seat's link wins (the record's field is only the cache)", async () => {
  const OTHER = "99999999-9999-4999-8999-999999999999";
  const body = await brokerBodyOf(
    await fixture({
      seat: { name: "linked", brickRef: BRICK },
      record: { seatId: SEAT, metadata: { brick: OTHER } },
    }),
  );
  assert.equal(body.brick, BRICK);
});

// ───────────────── lazy: only a call that ASKS THE BROKER reads the labels ─────────────────

class Sink extends Writable {
  override _write(_chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    cb();
  }
}

const RELEASES: Record<string, string> = Object.fromEntries(
  RELEASE_TOOLS.map((tool) => [tool, "rel-1"]),
);

async function routed(
  cls: "owner-ensure" | "owner-if-pod",
  pod: "ready" | "absent",
  labels: (() => Promise<{ sessionName?: string; brick?: string }>) | undefined,
) {
  const dir = fs.mkdtempSync(path.join(ROOT, "lazy-"));
  const transport = path.join(dir, "agent-exec");
  fs.writeFileSync(transport, STUB, { mode: 0o755 });
  const broker = await startFakeBroker({ default: { steps: ["scheduling"], final: READY } });
  try {
    const options: RoutedCallOptions = {
      class: cls,
      key: KEY,
      target: { sessionId: SESSION, seat: SEAT, harness: "claude", ...(labels ? { labels } : {}) },
      argv: ["prompt", "--file", "-"],
      cwd: "/workspace",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/node" },
      lookup: async () =>
        pod === "ready"
          ? { state: "exists", uid: UID, ready: true, readyAtMs: Date.now() }
          : { state: "absent" },
      releases: { ok: true, releases: RELEASES },
      broker: { origin: broker.url },
      callId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      stdout: new Sink(),
      stderr: new Sink(),
      transportPath: transport,
      payloadDir: path.join(dir, "routed"),
    };
    const startedAt = Date.now();
    const result = await runRoutedCall(options);
    return {
      result,
      ms: Date.now() - startedAt,
      posts: broker.requests.filter((r) => r.method === "POST").map((r) => r.body ?? {}),
    };
  } finally {
    await broker.close();
  }
}

test("lazy: a call to a READY pod never reads the labels (and never asks the broker)", async () => {
  let reads = 0;
  const r = await routed("owner-ensure", "ready", async () => {
    reads += 1;
    return { sessionName: "x" };
  });
  assert.equal(r.result.kind, "completed");
  assert.equal(r.posts.length, 0, "the control: the broker was not asked");
  assert.equal(reads, 0);
});

test("lazy: owner-if-pod never reads the labels", async () => {
  let reads = 0;
  await routed("owner-if-pod", "absent", async () => {
    reads += 1;
    return { sessionName: "x" };
  });
  assert.equal(reads, 0);
});

test("lazy: owner-ensure with no pod reads the labels ONCE and sends them (the positive control of the two rows above)", async () => {
  let reads = 0;
  const r = await routed("owner-ensure", "absent", async () => {
    reads += 1;
    return { sessionName: "  asked  ", brick: BRICK };
  });
  assert.equal(r.result.kind, "completed");
  assert.equal(reads, 1);
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0]?.sessionName, "asked");
  assert.equal(r.posts[0]?.brick, BRICK);
});

test("bounded: a labels read that never settles costs the call at most the bound, and the request goes without the fields", async () => {
  const r = await routed("owner-ensure", "absent", () => new Promise(() => undefined));
  assert.equal(r.result.kind, "completed");
  assert.equal(r.posts.length, 1);
  assert.equal("sessionName" in (r.posts[0] ?? {}), false);
  assert.equal("brick" in (r.posts[0] ?? {}), false);
  assert.ok(r.ms >= LABELS_BOUND_MS - 50, `waited the bound (${r.ms} ms)`);
  assert.ok(r.ms < LABELS_BOUND_MS + 10_000, `and no longer (${r.ms} ms)`);
});

test("bounded: a labels read that REJECTS sends the request without the fields", async () => {
  const r = await routed("owner-ensure", "absent", async () => {
    throw new Error("seats.json: EIO");
  });
  assert.equal(r.result.kind, "completed");
  assert.equal("sessionName" in (r.posts[0] ?? {}), false);
});
