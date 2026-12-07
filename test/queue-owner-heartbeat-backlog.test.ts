import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { trySubmitToRunningOwner } from "../src/cli/queue/ipc.js";
import { setQueueLeaseGuardHoldMsForTests } from "../src/cli/queue/lease-mutation.js";
import {
  queueOwnerHeartbeatFresh,
  readQueueOwnerRecord,
  tryAcquireQueueOwnerLease,
  type QueueOwnerLease,
} from "../src/cli/queue/lease-store.js";
import {
  createQueueOwnerHeartbeat,
  stopHeartbeatAndRelease,
  type QueueOwnerHeartbeat,
} from "../src/cli/session/queue-owner-runtime.js";
import { QueueConnectionError } from "../src/errors.js";
import type { OutputFormatter } from "../src/types.js";
import { withTempHome } from "./queue-test-helpers.js";

// brick 1fc4cd36 — the owner heartbeat backlog (diagnosis: /wisdom/Bricks/1fc4cd36-…/diagnosis/DIAG.md).
//
// PRODUCTION SHAPE, scaled 1:125: in an agent pod one guarded lease mutation (NFS-backed ~/.acpx/queues) takes
// longer than the owner's 5 s heartbeat interval. Here the interval is 40 ms and EVERY guarded mutation holds the
// real file guard for 120 ms (`setQueueLeaseGuardHoldMsForTests`, 3× the interval) — real lease files, the real
// guard and the real in-process queue (`localTails`), over 30 intervals. Nothing is faked but the guard's duration.
// Before the fix the in-process queue grew without bound (every beat stamped the time it was QUEUED), and the
// release waited behind all of it.

const INTERVAL_MS = 40;
const OP_MS = 120;
const INTERVALS = 30;
/** One in-flight beat (OP) + the release's own op (OP) + slack for the fs: the fixed bound, independent of run length. */
const RELEASE_BOUND_MS = 3 * OP_MS + 300;

const NOOP_OUTPUT_FORMATTER: OutputFormatter = {
  setContext() {},
  onAcpMessage() {},
  onError() {},
  onPermissionEscalation() {},
  flush() {},
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withSlowGuard(run: (home: string) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    setQueueLeaseGuardHoldMsForTests(OP_MS);
    try {
      await run(home);
    } finally {
      setQueueLeaseGuardHoldMsForTests(undefined);
    }
  });
}

async function startOwner(
  sessionId: string,
): Promise<{ lease: QueueOwnerLease; heartbeat: QueueOwnerHeartbeat }> {
  setQueueLeaseGuardHoldMsForTests(undefined); // acquiring is not under test
  const lease = await tryAcquireQueueOwnerLease(sessionId);
  assert.ok(lease, "the lease was acquired");
  setQueueLeaseGuardHoldMsForTests(OP_MS);
  const heartbeat = createQueueOwnerHeartbeat({
    lease,
    onSuperseded: () => assert.fail("not superseded"),
    intervalMs: INTERVAL_MS,
  });
  heartbeat.start(() => 0);
  return { lease, heartbeat };
}

/** Runs the owner for `intervals` beat intervals; returns the most beats ever pending at once. */
async function runFor(heartbeat: QueueOwnerHeartbeat, intervals: number): Promise<number> {
  let maxPending = 0;
  const end = Date.now() + intervals * INTERVAL_MS;
  while (Date.now() < end) {
    maxPending = Math.max(maxPending, heartbeat.pendingBeats());
    await sleep(5);
  }
  return maxPending;
}

test("heartbeat under a guard 3× slower than its interval: ≤ 1 beat pending, honest heartbeatAt, release within a fixed bound", async () => {
  await withSlowGuard(async () => {
    const sessionId = "hb-backlog-1";
    const { lease, heartbeat } = await startOwner(sessionId);

    const maxPending = await runFor(heartbeat, INTERVALS);
    assert.ok(maxPending <= 1, `at most one beat queued or in flight; saw ${maxPending}`);

    // The written heartbeatAt is the time of the WRITE (the file's mtime), within one interval + one op of it.
    const record = await readQueueOwnerRecord(sessionId);
    assert.ok(record);
    const mtimeMs = (await fs.stat(lease.lockPath)).mtimeMs;
    const lagMs = mtimeMs - Date.parse(record.heartbeatAt);
    assert.ok(
      lagMs <= INTERVAL_MS + OP_MS + 100,
      `heartbeatAt lags its own write by ${Math.round(lagMs)} ms (bound ${INTERVAL_MS + OP_MS + 100})`,
    );

    // The release line: the lease is gone within the bound, however long the owner lived.
    const startedAt = Date.now();
    await stopHeartbeatAndRelease(heartbeat, lease, undefined);
    const tookMs = Date.now() - startedAt;
    assert.equal(await readQueueOwnerRecord(sessionId), undefined, "the lease is gone");
    assert.ok(tookMs <= RELEASE_BOUND_MS, `release took ${tookMs} ms (bound ${RELEASE_BOUND_MS})`);
    assert.equal(heartbeat.pendingBeats(), 0, "no beat outlives the release");
  });
});

test("the release bound does not depend on how long the owner lived (8 intervals vs 30)", async () => {
  await withSlowGuard(async () => {
    const took: number[] = [];
    for (const intervals of [8, INTERVALS]) {
      const sessionId = `hb-backlog-len-${intervals}`;
      const { lease, heartbeat } = await startOwner(sessionId);
      await runFor(heartbeat, intervals);
      const startedAt = Date.now();
      await stopHeartbeatAndRelease(heartbeat, lease, undefined);
      took.push(Date.now() - startedAt);
      assert.equal(await readQueueOwnerRecord(sessionId), undefined);
    }
    for (const ms of took) {
      assert.ok(ms <= RELEASE_BOUND_MS, `release took ${ms} ms (bound ${RELEASE_BOUND_MS})`);
    }
  });
});

test("an explicit beat (queue depth changed) during a slow beat is coalesced: still ≤ 1 pending, and the LAST depth is written", async () => {
  await withSlowGuard(async () => {
    const sessionId = "hb-backlog-depth";
    const { lease, heartbeat } = await startOwner(sessionId);
    const beats = [1, 2, 3, 4, 5, 6].map((depth) => heartbeat.beat(depth));
    assert.ok(heartbeat.pendingBeats() <= 1);
    await Promise.all(beats);
    assert.equal((await readQueueOwnerRecord(sessionId))?.queueDepth, 6);
    await stopHeartbeatAndRelease(heartbeat, lease, undefined);
  });
});

test("A2: a client submitting while the owner is RELEASING gets the retryable QUEUE_OWNER_RELEASING, never QUEUE_NOT_ACCEPTING_REQUESTS; once the lease is gone it falls through (cold start)", async () => {
  await withSlowGuard(async () => {
    const sessionId = "hb-backlog-closing";
    const { lease, heartbeat } = await startOwner(sessionId);
    heartbeat.markClosing(); // what `closeQueueOwnerRuntime` does at `beginClosing`
    await heartbeat.beat(0); // …and the published lease says so
    assert.equal((await readQueueOwnerRecord(sessionId))?.closing, true);

    const submit = () =>
      trySubmitToRunningOwner({
        sessionId,
        message: "hello",
        permissionMode: "approve-reads",
        outputFormatter: NOOP_OUTPUT_FORMATTER,
        waitForCompletion: false,
      });
    // The owner has no socket (its IPC server is closed first): a live lease with no listener.
    await assert.rejects(submit(), (error: unknown) => {
      assert.ok(error instanceof QueueConnectionError);
      assert.equal(error.detailCode, "QUEUE_OWNER_RELEASING");
      assert.equal(error.retryable, true);
      // The deployed atrium (acpx-ui) classifies a text that holds this phrase as `owner-not-accepting`
      // (retried, never held): nothing was submitted. It must NOT say "session is closed" (terminal there).
      assert.match(error.message, /running but not accepting queue requests/);
      assert.doesNotMatch(error.message, /session is closed/i);
      return true;
    });

    await stopHeartbeatAndRelease(heartbeat, lease, undefined);
    assert.equal(await submit(), undefined, "no lease: the caller falls through to a cold start");
  });
});

test("A2 control: a live, NOT closing owner without a listener still answers QUEUE_NOT_ACCEPTING_REQUESTS", async () => {
  await withSlowGuard(async () => {
    const sessionId = "hb-backlog-starting";
    const { lease, heartbeat } = await startOwner(sessionId);
    await assert.rejects(
      trySubmitToRunningOwner({
        sessionId,
        message: "hello",
        permissionMode: "approve-reads",
        outputFormatter: NOOP_OUTPUT_FORMATTER,
        waitForCompletion: false,
      }),
      (error: unknown) =>
        error instanceof QueueConnectionError &&
        error.detailCode === "QUEUE_NOT_ACCEPTING_REQUESTS",
    );
    await stopHeartbeatAndRelease(heartbeat, lease, undefined);
  });
});

test("F1 (22e669c7) × A2: queueOwnerHeartbeatFresh reads a timely owner live, a closing owner NOT live", async () => {
  await withSlowGuard(async () => {
    const sessionId = "hb-backlog-f1";
    const { lease, heartbeat } = await startOwner(sessionId);
    await runFor(heartbeat, 10);
    assert.equal(
      await queueOwnerHeartbeatFresh(sessionId),
      true,
      "a beating owner under a slow guard is live",
    );
    heartbeat.markClosing();
    await heartbeat.beat(0);
    assert.equal(await queueOwnerHeartbeatFresh(sessionId), false, "a releasing owner is not live");
    await stopHeartbeatAndRelease(heartbeat, lease, undefined);
  });
});
