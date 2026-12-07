import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { queueOwnerHeartbeatFresh } from "../src/cli/queue/lease-store.js";
import { queueLockFilePath } from "../src/cli/queue/paths.js";
import { RoutedCallError } from "../src/pod/pod-refusal.js";
import {
  agentPodKey,
  OWNER_ENSURE_COLD_DEADLINE_MS,
  OWNER_ENSURE_DEADLINE_MS,
  OWNER_IF_POD_DEADLINE_MS,
  runRoutedCall,
  type AgentPodLookup,
  type RoutedCallOptions,
} from "../src/pod/routed-call.js";
import { RELEASE_TOOLS, startFakeBroker } from "./pod-kit/fake-broker.js";
import { withTempHome, writeQueueOwnerLock } from "./queue-test-helpers.js";

// brick 22e669c7 (F3 of 30f5e778): a routed `owner-ensure` must fit a COLD owner start inside its deadline.
//
// The slow owner is FAKED, not waited for: the stub `agent-exec` is told how long the owner start takes in
// SIMULATED milliseconds (`ownerStartMs`) and the call's own start (`callStartMs`, the injected clock). It does what
// the real transport does at its deadline — exit 124 — when `callStartMs + ownerStartMs` is past the `--deadline-ms`
// it was given, and answers (exit 0, the prompt delivered) when it is not. No wall-clock wait, no flake.

const SESSION = "11111111-1111-4111-8111-111111111111";
const SEAT = "22222222-2222-4222-8222-222222222222";
const UID = "33333333-3333-4333-8333-333333333333";
const KEY = agentPodKey(SESSION);
const READY = `ready ip=10.1.2.3 pod=ag-${KEY} uid=${UID} node=n1 placement=pool`;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "owner-cold-deadline-"));
const BASE = 1_800_000_000_000;
const FULL_RELEASES: Record<string, string> = Object.fromEntries(
  RELEASE_TOOLS.map((tool) => [tool, "rel-1"]),
);

const STUB_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const script = JSON.parse(fs.readFileSync(path.join(dir, "script.json"), "utf8"));
const argv = process.argv.slice(2);
const deadlineAt = Number(argv[argv.indexOf("--deadline-ms") + 1]);
fs.writeFileSync(path.join(dir, "deadline.txt"), String(deadlineAt));
if (script.callStartMs + script.ownerStartMs > deadlineAt) {
  process.stderr.write("agent-exec: DEADLINE command_ended=false\\n");
  process.exitCode = 124;
} else {
  process.stdout.write("delivered\\n");
  process.exitCode = 0;
}
`;

type Stub = { path: string; dir: string; deadlineAt(): number; payloadDir: string };

/** A transport whose owner takes `ownerStartMs` (simulated) to start, for a call that started at BASE. */
function makeStub(ownerStartMs: number): Stub {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "stub-"));
  const stubPath = path.join(dir, "agent-exec");
  fs.writeFileSync(stubPath, STUB_SOURCE, { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, "script.json"),
    JSON.stringify({ callStartMs: BASE, ownerStartMs }),
  );
  return {
    path: stubPath,
    dir,
    payloadDir: path.join(dir, "routed"),
    deadlineAt: () => Number(fs.readFileSync(path.join(dir, "deadline.txt"), "utf8")),
  };
}

class Sink extends Writable {
  text = "";
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: () => void): void {
    this.text += chunk.toString("utf8");
    cb();
  }
}

const READY_POD: AgentPodLookup = async () => ({
  state: "exists",
  uid: UID,
  ready: true,
  readyAtMs: BASE,
});
const NOT_READY_POD: AgentPodLookup = async () => ({
  state: "exists",
  uid: UID,
  ready: false,
});
const NO_POD: AgentPodLookup = async () => ({ state: "absent" });

function promptOptions(stub: Stub, overrides: Partial<RoutedCallOptions> = {}): RoutedCallOptions {
  return {
    class: "owner-ensure",
    key: KEY,
    target: { sessionId: SESSION, seat: SEAT, harness: "claude" },
    argv: ["acpx", "prompt", "--no-wait", "hello"],
    cwd: "/workspace",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/node" },
    lookup: READY_POD,
    releases: { ok: true, releases: FULL_RELEASES },
    callId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    stdout: new Sink(),
    stderr: new Sink(),
    transportPath: stub.path,
    payloadDir: stub.payloadDir,
    now: () => BASE,
    ...overrides,
  };
}

const NO_LIVE_OWNER = async () => false;
const LIVE_OWNER = async () => true;

async function unknownDeadline(call: Promise<unknown>): Promise<RoutedCallError> {
  const caught = await call.then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(caught instanceof RoutedCallError, `expected a RoutedCallError, got ${String(caught)}`);
  assert.equal(
    caught.stderrLine,
    "acpx: ROUTED outcome=unknown reason=deadline call_id=cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  );
  return caught;
}

test("the constants: 45 s with a live owner, 120 s cold, owner-if-pod untouched at 20 s", () => {
  assert.equal(OWNER_ENSURE_DEADLINE_MS, 45_000);
  assert.equal(OWNER_ENSURE_COLD_DEADLINE_MS, 120_000);
  assert.equal(OWNER_IF_POD_DEADLINE_MS, 20_000);
});

// ── (a) a cold start under 120 s is a KNOWN delivered outcome, never `unknown` ──────────────────────────────

test("(a) cold: no live owner on a Ready pod, an owner start of 100 s (> 45 s, < 120 s) is DELIVERED, never unknown", async () => {
  const stub = makeStub(100_000);
  const result = await runRoutedCall(promptOptions(stub, { ownerLive: NO_LIVE_OWNER }));
  assert.deepEqual(result, {
    kind: "completed",
    exitCode: 0,
    callId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  });
  assert.equal(stub.deadlineAt(), BASE + OWNER_ENSURE_COLD_DEADLINE_MS);
});

test("(a) cold: a pod that was not Ready (the broker is asked) gets 120 s even when a lease claims a live owner", async () => {
  const broker = await startFakeBroker({ default: { steps: ["scheduling"], final: READY } });
  try {
    for (const lookup of [NO_POD, NOT_READY_POD]) {
      const stub = makeStub(100_000);
      const result = await runRoutedCall(
        promptOptions(stub, { lookup, ownerLive: LIVE_OWNER, broker: { origin: broker.url } }),
      );
      assert.equal(result.kind, "completed");
      assert.equal(stub.deadlineAt(), BASE + OWNER_ENSURE_COLD_DEADLINE_MS);
    }
    assert.equal(broker.requests.length, 2, "both calls asked the broker: the pod was not Ready");
  } finally {
    await broker.close();
  }
});

test("(a) cold by default: no `ownerLive` seam, or one that throws, is cold — no information never shortens the deadline", async () => {
  for (const ownerLive of [
    undefined,
    async () => {
      throw new Error("lease unreadable");
    },
  ]) {
    const stub = makeStub(100_000);
    const result = await runRoutedCall(promptOptions(stub, { ownerLive }));
    assert.equal(result.kind, "completed");
    assert.equal(stub.deadlineAt(), BASE + OWNER_ENSURE_COLD_DEADLINE_MS);
  }
});

test("(a) the owner is asked about THIS session", async () => {
  const stub = makeStub(1_000);
  const asked: string[] = [];
  await runRoutedCall(
    promptOptions(stub, {
      ownerLive: async (sessionId) => {
        asked.push(sessionId);
        return true;
      },
    }),
  );
  assert.deepEqual(asked, [SESSION]);
});

// ── (b) the control: a live owner keeps 45 s ───────────────────────────────────────────────────────────────

test("(b) control: a live owner on a Ready pod keeps the 45 s deadline — a 30 s answer is delivered, a 50 s one ends `unknown reason=deadline`", async () => {
  const quick = makeStub(30_000);
  assert.equal(
    (await runRoutedCall(promptOptions(quick, { ownerLive: LIVE_OWNER }))).kind,
    "completed",
  );
  assert.equal(quick.deadlineAt(), BASE + OWNER_ENSURE_DEADLINE_MS);

  const slow = makeStub(50_000);
  await unknownDeadline(runRoutedCall(promptOptions(slow, { ownerLive: LIVE_OWNER })));
  assert.equal(slow.deadlineAt(), BASE + OWNER_ENSURE_DEADLINE_MS);
});

test("(b) control: `owner-if-pod` is never cold — 20 s whatever `ownerLive` says (it starts no owner)", async () => {
  const stub = makeStub(1_000);
  await runRoutedCall(
    promptOptions(stub, {
      class: "owner-if-pod",
      argv: ["acpx", "sessions", "recover", SESSION],
      releases: undefined,
      ownerLive: NO_LIVE_OWNER,
    }),
  );
  assert.equal(stub.deadlineAt(), BASE + OWNER_IF_POD_DEADLINE_MS);
});

// ── (c) the bound holds: a cold start beyond 120 s still ends `unknown` ────────────────────────────────────

test("(c) a cold start of 130 s (> 120 s) still ends `ROUTED outcome=unknown reason=deadline`", async () => {
  const stub = makeStub(130_000);
  await unknownDeadline(runRoutedCall(promptOptions(stub, { ownerLive: NO_LIVE_OWNER })));
  assert.equal(stub.deadlineAt(), BASE + OWNER_ENSURE_COLD_DEADLINE_MS);
});

test("(c) the cold deadline counts from the CALL START, not from the transport's launch", async () => {
  const stub = makeStub(1_000);
  let reads = 0;
  const now = () => BASE + (reads++ === 0 ? 0 : 20_000); // the first read is the call start; later ones are 20 s on
  await runRoutedCall(promptOptions(stub, { ownerLive: NO_LIVE_OWNER, now }));
  assert.equal(stub.deadlineAt(), BASE + OWNER_ENSURE_COLD_DEADLINE_MS);
});

// ── the classification's own state: the session's lease (`queueOwnerHeartbeatFresh`) ───────────────────────

test("lease: no lease, a stale heartbeat (16 s) and an unreadable lease are NOT a live owner; a fresh heartbeat is", async () => {
  await withTempHome(async (home) => {
    const lockPath = queueLockFilePath(SESSION);
    const socketPath = path.join(home, ".acpx", "q", "x.sock");
    assert.equal(await queueOwnerHeartbeatFresh(SESSION), false, "no lease at all");

    const write = (ageMs: number) =>
      writeQueueOwnerLock({
        lockPath,
        pid: process.pid,
        sessionId: SESSION,
        socketPath,
        createdAt: new Date(Date.now() - 600_000).toISOString(),
        heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
      });
    await write(2_000);
    assert.equal(await queueOwnerHeartbeatFresh(SESSION), true, "a 2 s heartbeat is live");
    await write(16_000);
    assert.equal(await queueOwnerHeartbeatFresh(SESSION), false, "past three missed 5 s beats");
    fs.writeFileSync(lockPath, "{ not json");
    assert.equal(await queueOwnerHeartbeatFresh(SESSION), false, "an unreadable lease");
  });
});
