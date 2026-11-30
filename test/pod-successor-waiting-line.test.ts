import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { queueLockFilePath } from "../src/cli/queue/paths.js";
import { predecessorOwnerIsLive } from "../src/pod/waiting-line.js";
import { putNode, startKitApi } from "./pod-kit-api-helpers.js";
import { type BrokerStatus, startFakeBroker } from "./pod-kit/fake-broker.js";
import { KIT_TOKEN } from "./pod-kit/two-pods.js";
import {
  admissionDir,
  createdRecordIds,
  makeBox,
  readRecord,
  refusedUrl,
  runCli,
  type Fixture,
} from "./umq-rig.js";

// Brick cd28a5d5 — in POD MODE a succession is never refused by the waiting line.
//
// Every create in pod mode is record-only, and `admitNewSessionCreate`'s record-only branch used to call
// `admitRecordOnlyCreate()` with no successor test, so `sessions new --from <id>` — the `sessions handover`
// successor included — was refused `agent_cap why=waiting-line` (exit 75) once more than 2 × cap sessions
// waited for a pod, at exactly the overload moment a handover happens. The non-pod gate
// (`capacity/admission.ts` `notGatedReason`) lets a `--from` create through while that predecessor has a LIVE
// owner; the pod-mode analogue of "live owner" is the lease store's own read-only judgement
// (`readQueueOwnerLiveness`), standing the line aside for `alive !== false` — a fresh pod heartbeat, or "cannot
// be told" (`null`, a degraded platform: fail OPEN); only no lease or a PROVEN-gone owner stays gated. Everything below drives the real CLI
// in pod mode against the kit's fake broker and a waiting dir that shows the line FULL (21 waiting, cap 10).
//
// The predecessor is a real record made by the product's own pod-mode `sessions new` (on an EMPTY line, so
// it has a seat), then given a lease the way an owner in its agent pod writes it: `pod` = another pod's
// uid, a fresh `heartbeatAt`.

const WAITING_FULL = 21; // cap 10 × WAITING_LINE_FACTOR 2 = 20: 21 is over the line
const STALE = "2026-01-01T00:00:00.000Z";
const AGENT_POD = {
  name: "ag-cd28a5d5",
  uid: "22222222-2222-4222-8222-222222222222",
  node: "node-a",
  namespace: "dev-devbox",
};
const REFUSAL =
  /^acpx: REFUSED reason=agent_cap nothing_started=true protocol=1 retry_after_s=60 live=3 cap=10 box=\S+ why=waiting-line$/u;

const BROKER = (status: BrokerStatus) => startFakeBroker({ status });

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

/** What atrium publishes: one held item per session that needs a pod, in the box's waiting dir. */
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

/** A real record in its own seat, created through the product on an empty line. */
async function makePredecessor(f: Fixture, url: string): Promise<string> {
  const run = await runCli(
    cliArgs(f, "sessions", "new", "--name", "predecessor"),
    podEnv(f, url),
    f.root,
  );
  assert.equal(run.code, 0, `fixture: the predecessor is created: ${run.stderr}`);
  const id = String(lastJson(run.stdout).acpxRecordId);
  assert.ok(id, "fixture: the create answered its record id");
  return id;
}

/** The lease an owner in an agent pod writes: `pod` = that pod, and a heartbeat at `heartbeatAt`. */
function plantPodLease(f: Fixture, id: string, heartbeatAt: string): string {
  const file = queueLockFilePath(id, f.root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        sessionId: id,
        pid: 4242,
        socketPath: "/run/acpx/q/predecessor.sock",
        createdAt: STALE,
        heartbeatAt,
        ownerGeneration: 1,
        queueDepth: 0,
        pod: AGENT_POD,
        placement: "pool",
        routedContract: 1,
      },
      null,
      2,
    )}\n`,
  );
  return file;
}

const fresh = (): string => new Date().toISOString();

async function newFrom(f: Fixture, url: string, from: string, extra: NodeJS.ProcessEnv = {}) {
  return await runCli(cliArgs(f, "sessions", "new", "--from", from), podEnv(f, url, extra), f.root);
}

/** The acpx-ui stand-in a handover's one turn is POSTed to (the same shape `sessions-handover.test.ts` uses). */
async function withAcpxUi(run: (origin: string, posted: string[]) => Promise<void>): Promise<void> {
  const posted: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      posted.push(req.url ?? "");
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ delivery_id: `delivery-${posted.length}`, status: "queued" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, posted);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function writeBrief(f: Fixture): string {
  const brief = path.join(f.root, "HANDOVER.md");
  fs.writeFileSync(brief, `# Handover\n${"x".repeat(2_000)}`);
  return brief;
}

async function handover(f: Fixture, url: string, callerId: string, origin: string) {
  return await runCli(
    cliArgs(f, "sessions", "handover", "--brief", writeBrief(f)),
    podEnv(f, url, {
      ACPX_SESSION_URL: `https://atrium.example.test/?session=${callerId}`,
      ACPX_UI_INTERNAL_URL: origin,
      ACPX_UI_BASE_URL: "https://atrium.example.test",
    }),
    f.root,
  );
}

const live = { live: 3, cap: 10 };

test("pod mode: `sessions new --from <live predecessor>` is created on a FULL waiting line; the same line refuses a plain create (the control)", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await BROKER(live);
  try {
    const predecessor = await makePredecessor(f, broker.url);
    plantPodLease(f, predecessor, fresh());
    writeWaiting(f, WAITING_FULL);
    const before = createdRecordIds(f);

    // The control: nothing says this create is a succession, so the full line refuses it.
    const plain = await runCli(cliArgs(f, "sessions", "new"), podEnv(f, broker.url), f.root);
    assert.equal(plain.code, 75, plain.stderr);
    assert.match(plain.stderr.split("\n")[0] ?? "", REFUSAL);
    assert.deepEqual(createdRecordIds(f), before, "the refused create left no record");

    const successor = await newFrom(f, broker.url, predecessor);
    assert.equal(successor.code, 0, `${successor.stdout}\n${successor.stderr}`);
    const id = String(lastJson(successor.stdout).acpxRecordId);
    assert.deepEqual(createdRecordIds(f).toSorted(), [...before, id].toSorted());
    assert.equal(readRecord(f, id).seat_id, readRecord(f, predecessor).seat_id, "in its seat");
  } finally {
    await broker.close();
  }
});

test("pod mode: `sessions handover` with the line FULL creates and activates its successor end to end", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await BROKER(live);
  try {
    const predecessor = await makePredecessor(f, broker.url);
    plantPodLease(f, predecessor, fresh());
    writeWaiting(f, WAITING_FULL);
    const before = createdRecordIds(f);
    const seat = readRecord(f, predecessor).seat_id;

    await withAcpxUi(async (origin, posted) => {
      const run = await handover(f, broker.url, predecessor, origin);
      assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
      const successorId = String(lastJson(run.stdout).successorId);
      assert.deepEqual(
        createdRecordIds(f)
          .filter((id) => !before.includes(id))
          .toSorted(),
        [successorId],
        "exactly one new record",
      );
      const successor = readRecord(f, successorId);
      assert.equal(successor.seat_id, seat, "in the predecessor's seat");
      assert.equal(successor.holder_active, true, "activated");
      assert.equal(readRecord(f, predecessor).holder_active, false, "the predecessor is retired");
      assert.deepEqual(posted, [`/api/sessions/${successorId}/message`], "its one turn is queued");
    });
  } finally {
    await broker.close();
  }
});

test("pod mode NEGATIVE: a `--from` predecessor with NO owner (no lease, or one PROVEN gone) is still gated by the full line", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await BROKER(live);
  const api = await startKitApi("dev-devbox");
  try {
    // (a) a record with no lease at all: no owner
    const noLease = await makePredecessor(f, broker.url);
    // (b) a lease whose heartbeat is stale and whose pod the control pod's death proof finds GONE (the API
    //     answers, no pod of that name, its node Ready): provably dead, not "cannot be told"
    const gone = await makePredecessor(f, broker.url);
    plantPodLease(f, gone, STALE);
    putNode(api, AGENT_POD.node, "True");
    writeWaiting(f, WAITING_FULL);
    const before = createdRecordIds(f);

    for (const [label, from] of [
      ["no lease", noLease],
      ["stale heartbeat, pod gone", gone],
    ] as const) {
      const run = await newFrom(f, broker.url, from, { ACPX_POD_API_URL: api.url });
      assert.equal(run.code, 75, `${label}: ${run.stdout}\n${run.stderr}`);
      assert.match(run.stderr.split("\n")[0] ?? "", REFUSAL, label);
    }
    assert.deepEqual(createdRecordIds(f), before, "nothing was created by either refusal");

    // the handover of a caller with no owner is refused the same way, and moves nothing
    const seatBefore = JSON.stringify(readRecord(f, noLease));
    await withAcpxUi(async (origin, posted) => {
      const run = await handover(f, broker.url, noLease, origin);
      assert.equal(run.code, 75, `${run.stdout}\n${run.stderr}`);
      assert.deepEqual(posted, [], "no turn was queued");
    });
    assert.deepEqual(createdRecordIds(f), before, "the refused handover created no successor");
    assert.equal(JSON.stringify(readRecord(f, noLease)), seatBefore, "the caller is untouched");

    // the verdict itself, without the CLI: an unknown id has no owner, nor is there a `--from` at all
    assert.equal(await predecessorOwnerIsLive(undefined), false);
    assert.equal(await predecessorOwnerIsLive("no-such-session"), false);
  } finally {
    await api.close();
    await broker.close();
  }
});

test("pod mode FAILS OPEN: a stale-heartbeat predecessor whose death proof answers `unknown` is a succession — created, handover included", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await BROKER(live);
  try {
    const predecessor = await makePredecessor(f, broker.url);
    plantPodLease(f, predecessor, STALE);
    writeWaiting(f, WAITING_FULL);
    // The degraded platform: the API server the death proof asks does not answer (connection refused), so
    // the lease reads alive:null "cannot be told" — a successor is never refused for that.
    const dead = { ACPX_POD_API_URL: await refusedUrl() };
    const before = createdRecordIds(f);
    const plain = await runCli(cliArgs(f, "sessions", "new"), podEnv(f, broker.url, dead), f.root);
    assert.equal(plain.code, 75, "the control: a plain create on the same line is refused");

    const run = await newFrom(f, broker.url, predecessor, dead);
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(createdRecordIds(f).length, before.length + 1, "the successor was created");

    await withAcpxUi(async (origin) => {
      const h = await runCli(
        cliArgs(f, "sessions", "handover", "--brief", writeBrief(f)),
        podEnv(f, broker.url, {
          ...dead,
          ACPX_SESSION_URL: `https://atrium.example.test/?session=${predecessor}`,
          ACPX_UI_INTERNAL_URL: origin,
          ACPX_UI_BASE_URL: "https://atrium.example.test",
        }),
        f.root,
      );
      assert.equal(h.code, 0, `${h.stdout}\n${h.stderr}`);
    });
  } finally {
    await broker.close();
  }
});

test("pod mode NEGATIVE: copy / fork of a LIVE session are not successions — the full line still refuses them", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await BROKER(live);
  try {
    const source = await makePredecessor(f, broker.url);
    // A record that has RUN (a pod-mode create is "sleeping" and has nothing to copy): so the refusal below
    // can only be the line's, never `nothing to copy yet`.
    const file = path.join(f.root, ".acpx", "sessions", `${source}.json`);
    const ran = JSON.parse(fs.readFileSync(file, "utf8")) as Json;
    ran.acp_session_id = "acp-copy-source";
    delete (ran.acpx as Json | undefined)?.sleeping;
    fs.writeFileSync(file, `${JSON.stringify(ran)}\n`);
    plantPodLease(f, source, fresh());
    writeWaiting(f, WAITING_FULL);
    const before = createdRecordIds(f);
    const copy = await runCli(
      cliArgs(f, "sessions", "copy", "--from", source),
      podEnv(f, broker.url),
      f.root,
    );
    assert.equal(copy.code, 75, `${copy.stdout}\n${copy.stderr}`);
    assert.match(copy.stderr.split("\n")[0] ?? "", REFUSAL);
    assert.deepEqual(createdRecordIds(f), before, "the refused copy left no record");
  } finally {
    await broker.close();
  }
});
