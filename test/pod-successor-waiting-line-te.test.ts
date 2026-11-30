import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { queueLockFilePath } from "../src/cli/queue/paths.js";
import { predecessorOwnerIsLive } from "../src/pod/waiting-line.js";
import { putNode, putPod, startKitApi } from "./pod-kit-api-helpers.js";
import { startFakeBroker } from "./pod-kit/fake-broker.js";
import { KIT_TOKEN } from "./pod-kit/two-pods.js";
import {
  admissionDir,
  createdRecordIds,
  makeBox,
  readRecord,
  refusedUrl,
  runCli,
  type Fixture,
  type Run,
} from "./umq-rig.js";

// Brick cd28a5d5 — the independent test-engineer's rows, beside the implementer's
// `pod-successor-waiting-line.test.ts`. Same rig (the real CLI in pod mode, run as the CONTROL pod — where a
// create runs in production: an agent pod passes every create through to it — against the kit's fake broker
// and a waiting dir that shows the line FULL: 21 waiting, cap 10). These rows cover what the first file does
// not:
//   - every answer the control pod's death proof can give for a STALE pod lease (exists, terminal, gone-on-a-
//     NotReady-node), not only "API unreachable" and "gone";
//   - a lease that cannot be parsed (no owner can be named → gated), and a `pod` key naming no pod (A-68 →
//     "cannot be told" → fail open);
//   - the refusal's own recovery advice (`retry_after_s`) executed: the same command after the line drains;
//   - three rows that PIN TODAY'S LOOSENESS of the successor definition, which is the non-pod gate's own
//     (`capacity/admission.ts` `notGatedReason` tests only `successorOf ∈ live owners`, never the seat): a
//     `--from` into ANOTHER seat is exempt, and so is every one of several `--from` creates naming one
//     predecessor. If the successor definition is ever tightened (both gates together), flip these rows.

const WAITING_FULL = 21;
const STALE = "2026-01-01T00:00:00.000Z";
const AGENT_POD = {
  name: "ag-te-cd28a5d5",
  uid: "33333333-3333-4333-8333-333333333333",
  node: "node-b",
  namespace: "dev-devbox",
};
const REFUSAL =
  /^acpx: REFUSED reason=agent_cap nothing_started=true protocol=1 retry_after_s=60 live=3 cap=10 box=\S+ why=waiting-line$/u;
const live = { live: 3, cap: 10 };

function podEnv(f: Fixture, brokerUrl: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(sa, "token"), `${KIT_TOKEN}\n`);
  return {
    ...f.env,
    NODE_TEST_CONTEXT: "child",
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
    NV_AGENT_BROKER_URL: brokerUrl,
    ...extra,
  };
}

function writeWaiting(f: Fixture, count: number): void {
  const dir = path.join(admissionDir(f), "waiting");
  fs.mkdirSync(dir, { recursive: true });
  const since = new Date().toISOString();
  const items = Array.from({ length: count }, (_, i) => ({
    key: `delivery:${i}`,
    kind: "delivery",
    ref: String(i),
    label: "",
    harness: "claude",
    since,
  }));
  fs.writeFileSync(
    path.join(dir, "atrium.json"),
    JSON.stringify({ schema: 1, writer: "atrium-a9", writtenAt: since, items }),
  );
}

type Json = Record<string, unknown>;
const lastJson = (stdout: string): Json =>
  JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Json;

const cliArgs = (f: Fixture, ...verb: string[]): string[] => [
  "--agent",
  f.agent,
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
  ...verb,
];

async function makeSession(f: Fixture, url: string, name: string): Promise<string> {
  const run = await runCli(cliArgs(f, "sessions", "new", "--name", name), podEnv(f, url), f.root);
  assert.equal(run.code, 0, `fixture: ${name} is created: ${run.stderr}`);
  const id = String(lastJson(run.stdout).acpxRecordId);
  assert.ok(id, "fixture: the create answered its record id");
  return id;
}

function writeLease(f: Fixture, id: string, body: string): void {
  const file = queueLockFilePath(id, f.root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function podLease(id: string, heartbeatAt: string, pod: unknown = AGENT_POD): string {
  return `${JSON.stringify(
    {
      sessionId: id,
      pid: 4242,
      socketPath: "/run/acpx/q/predecessor.sock",
      createdAt: STALE,
      heartbeatAt,
      ownerGeneration: 1,
      queueDepth: 0,
      pod,
      placement: "pool",
      routedContract: 1,
    },
    null,
    2,
  )}\n`;
}

async function newFrom(f: Fixture, url: string, from: string, extra: NodeJS.ProcessEnv = {}) {
  return await runCli(cliArgs(f, "sessions", "new", "--from", from), podEnv(f, url, extra), f.root);
}

async function plainNew(f: Fixture, url: string, extra: NodeJS.ProcessEnv = {}) {
  return await runCli(cliArgs(f, "sessions", "new"), podEnv(f, url, extra), f.root);
}

function assertRefusedByLine(run: Run, label: string) {
  assert.equal(run.code, 75, `${label}: ${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr.split("\n")[0] ?? "", REFUSAL, label);
}

test("TE: a STALE pod lease is judged by every death-proof answer — exists → created; terminal → refused; gone on a NotReady node (unknown) → created", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({ status: live });
  const api = await startKitApi("dev-devbox");
  try {
    const running = await makeSession(f, broker.url, "pred-running");
    const terminal = await makeSession(f, broker.url, "pred-terminal");
    const partitioned = await makeSession(f, broker.url, "pred-partitioned");
    writeLease(f, running, podLease(running, STALE, AGENT_POD));
    const terminalPod = {
      ...AGENT_POD,
      name: "ag-te-terminal",
      uid: "44444444-4444-4444-8444-444444444444",
    };
    writeLease(f, terminal, podLease(terminal, STALE, terminalPod));
    const lostPod = {
      ...AGENT_POD,
      name: "ag-te-lost",
      uid: "55555555-5555-4555-8555-555555555555",
      node: "node-c",
    };
    writeLease(f, partitioned, podLease(partitioned, STALE, lostPod));
    putNode(api, AGENT_POD.node, "True");
    putNode(api, "node-c", "False");
    putPod(api, AGENT_POD.name, { uid: AGENT_POD.uid, phase: "Running", node: AGENT_POD.node });
    putPod(api, terminalPod.name, { uid: terminalPod.uid, phase: "Failed", node: AGENT_POD.node });
    writeWaiting(f, WAITING_FULL);
    const env = { ACPX_POD_API_URL: api.url };

    // the control: the full line refuses a plain create under the very same environment
    assertRefusedByLine(await plainNew(f, broker.url, env), "plain create (control)");

    const before = createdRecordIds(f);
    const ok = await newFrom(f, broker.url, running, env);
    assert.equal(ok.code, 0, `exists: ${ok.stdout}\n${ok.stderr}`);
    const okId = String(lastJson(ok.stdout).acpxRecordId);
    assert.equal(readRecord(f, okId).seat_id, readRecord(f, running).seat_id, "in its seat");

    assertRefusedByLine(await newFrom(f, broker.url, terminal, env), "pod phase Failed = gone");

    const unknown = await newFrom(f, broker.url, partitioned, env);
    assert.equal(
      unknown.code,
      0,
      `gone-on-NotReady = unknown: ${unknown.stdout}\n${unknown.stderr}`,
    );
    assert.equal(createdRecordIds(f).length, before.length + 2, "exactly the two exempt creates");
  } finally {
    await api.close();
    await broker.close();
  }
});

test("TE: an UNPARSABLE lease names no owner — the `--from` create stays gated; a `pod` key naming no pod (A-68) is 'cannot be told' — created", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({ status: live });
  try {
    const garbage = await makeSession(f, broker.url, "pred-garbage");
    const noPod = await makeSession(f, broker.url, "pred-pod-unreadable");
    writeLease(f, garbage, "{not json");
    writeLease(f, noPod, podLease(noPod, STALE, { name: 7 }));
    writeWaiting(f, WAITING_FULL);
    // the verdict itself, read the way the CLI reads it (this process's lease root is the box's — so only
    // through the CLI below do the planted leases count; here: no such session id → false)
    assert.equal(await predecessorOwnerIsLive("te-no-such-session"), false);

    const before = createdRecordIds(f);
    assertRefusedByLine(await newFrom(f, broker.url, garbage), "unparsable lease");
    assert.deepEqual(createdRecordIds(f), before, "the refusal created nothing");

    const run = await newFrom(f, broker.url, noPod);
    assert.equal(run.code, 0, `pod key naming no pod: ${run.stdout}\n${run.stderr}`);
    assert.equal(createdRecordIds(f).length, before.length + 1);
  } finally {
    await broker.close();
  }
});

test("TE: the refusal's recovery advice works — a gated `--from` retried after the line drains is created", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({ status: live });
  try {
    const noLease = await makeSession(f, broker.url, "pred-no-lease");
    writeWaiting(f, WAITING_FULL);
    const refused = await newFrom(f, broker.url, noLease);
    assertRefusedByLine(refused, "no lease, full line");
    // the advice is `retry_after_s=60`: what changes in that time is the line. Drain it below 2 × cap, retry.
    writeWaiting(f, 5);
    const retried = await newFrom(f, broker.url, noLease);
    assert.equal(retried.code, 0, `${retried.stdout}\n${retried.stderr}`);
    const id = String(lastJson(retried.stdout).acpxRecordId);
    assert.equal(
      readRecord(f, id).seat_id,
      readRecord(f, noLease).seat_id,
      "the retry is its successor",
    );
  } finally {
    await broker.close();
  }
});

test("TE PARITY (pins today's looseness): `--from <live> --seat <ANOTHER seat>` is not a succession yet is exempt, as in the non-pod gate", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({ status: live });
  try {
    const pred = await makeSession(f, broker.url, "pred-live");
    const other = await makeSession(f, broker.url, "other-seat");
    const otherSeat = String(readRecord(f, other).seat_id);
    assert.notEqual(otherSeat, String(readRecord(f, pred).seat_id), "fixture: two different seats");
    writeLease(f, pred, podLease(pred, new Date().toISOString()));
    writeWaiting(f, WAITING_FULL);
    assertRefusedByLine(
      await runCli(
        cliArgs(f, "sessions", "new", "--seat", otherSeat),
        podEnv(f, broker.url),
        f.root,
      ),
      "a plain create into that seat (control)",
    );
    const run = await runCli(
      cliArgs(f, "sessions", "new", "--from", pred, "--seat", otherSeat),
      podEnv(f, broker.url),
      f.root,
    );
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
    const id = String(lastJson(run.stdout).acpxRecordId);
    assert.equal(
      readRecord(f, id).seat_id,
      otherSeat,
      "it landed in the OTHER seat: not a succession",
    );
  } finally {
    await broker.close();
  }
});

test("TE PARITY (pins today's looseness): several `--from` creates naming ONE predecessor all pass the full line — live, and while the death proof cannot answer", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({ status: live });
  try {
    const livePred = await makeSession(f, broker.url, "pred-live");
    const stalePred = await makeSession(f, broker.url, "pred-stale");
    writeLease(f, livePred, podLease(livePred, new Date().toISOString()));
    writeLease(f, stalePred, podLease(stalePred, STALE));
    writeWaiting(f, WAITING_FULL);
    const dead = { ACPX_POD_API_URL: await refusedUrl() };
    const before = createdRecordIds(f);
    for (let i = 0; i < 3; i += 1) {
      const a = await newFrom(f, broker.url, livePred);
      assert.equal(a.code, 0, `live #${i}: ${a.stderr}`);
      const b = await newFrom(f, broker.url, stalePred, dead);
      assert.equal(b.code, 0, `stale+unknown #${i}: ${b.stderr}`);
    }
    assert.equal(createdRecordIds(f).length, before.length + 6, "six records past one full line");
    assertRefusedByLine(await plainNew(f, broker.url, dead), "plain create (control)");
  } finally {
    await broker.close();
  }
});
