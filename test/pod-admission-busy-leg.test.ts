import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeOutputError } from "../src/acp/error-normalization.js";
import { buildJsonRpcErrorResponse } from "../src/acp/jsonrpc-error.js";
import { CapacityRefusedError } from "../src/errors.js";
import { ensureAgentPod, type BrokerAgentRequest } from "../src/pod/broker-client.js";
import {
  ADMISSION_BUSY_LEGS,
  admissionBusyLegOf,
  admissionBusyRefusal,
  agentsReadLeg,
  refusalForCaller,
  withHoldPromise,
  type AdmissionBusyLeg,
} from "../src/pod/pod-refusal.js";
import {
  agentPodKey,
  runRoutedCall,
  type AgentPodLookup,
  type RoutedCallOptions,
} from "../src/pod/routed-call.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { RELEASE_TOOLS, startFakeBroker } from "./pod-kit/fake-broker.js";
import { rawHttp } from "./pod-raw-http.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { makeBox, refusedUrl, runCli, type Fixture } from "./umq-rig.js";

// brick 9c316c74 F4 — a pod-plane `admission_busy` names the leg that failed, as the JSON field `detail`; the TOKEN
// LINE stays byte-identical (A-79: atrium parses it). One row per leg forces that leg with the rig's fakes.

const SESSION = "11111111-1111-4111-8111-111111111111";
const SEAT = "22222222-2222-4222-8222-222222222222";
const KEY = agentPodKey(SESSION);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "f4-busy-leg-"));
const FULL_RELEASES: Record<string, string> = Object.fromEntries(
  RELEASE_TOOLS.map((tool) => [tool, "rel-1"]),
);
/** The token line of every pod-plane admission_busy, before this brick and after it. Literal on purpose. */
const TOKEN_LINE =
  "acpx: REFUSED reason=admission_busy nothing_started=true protocol=1 retry_after_s=5 queued_ahead=0";

const UNKNOWN: AgentPodLookup = async () => ({ state: "unknown" });
const ABSENT: AgentPodLookup = async () => ({ state: "absent" });

/** A routed call that is refused before anything is sent: the transport is never reached, so none is needed. */
function options(over: Partial<RoutedCallOptions> = {}): RoutedCallOptions {
  const sink = fs.createWriteStream(path.join(TMP, "sink.txt"));
  return {
    class: "owner-ensure",
    key: KEY,
    target: { sessionId: SESSION, seat: SEAT, harness: "claude" },
    argv: ["prompt", "--file", "-"],
    cwd: "/workspace",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/node" },
    lookup: ABSENT,
    callId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    stdout: sink,
    stderr: sink,
    transportPath: path.join(TMP, "no-such-agent-exec"),
    payloadDir: path.join(TMP, "routed"),
    releases: { ok: true, releases: FULL_RELEASES },
    ...over,
  };
}

async function refusalOf(call: RoutedCallOptions): Promise<CapacityRefusedError> {
  const caught = await runRoutedCall(call).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(
    caught instanceof CapacityRefusedError,
    `expected a capacity refusal, got ${String(caught)}`,
  );
  return caught;
}

function wireDetail(refusal: CapacityRefusedError): unknown {
  return (refusal.capacityRefusal as Record<string, unknown>).detail;
}

function assertLeg(refusal: CapacityRefusedError, leg: AdmissionBusyLeg): void {
  assert.equal(refusal.capacityRefusal.reason, "admission_busy");
  assert.equal(wireDetail(refusal), leg, "the JSON field `detail` names the leg");
  assert.equal(admissionBusyLegOf(refusal), leg);
  assert.equal(refusal.stderrLine, TOKEN_LINE, "the token line is byte-identical");
  assert.equal(refusal.message.split("\n")[0], TOKEN_LINE);
  assert.doesNotMatch(refusal.message, new RegExp(leg), "the leg is not on any printed line");
}

// ───────────────────────── one row per leg, each forced with the rig's fakes ─────────────────────────

test("leg lookup_unknown: the pod lookup at the API server answers `unknown` (owner-ensure, one-shot and owner-if-pod)", async () => {
  assertLeg(await refusalOf(options({ lookup: UNKNOWN })), "lookup_unknown");
  const utility = await refusalOf(
    options({
      class: "one-shot",
      key: "util-pool",
      target: { sessionId: "", seat: "", harness: "utility" },
      deadlineMs: 5_000,
      lookup: UNKNOWN,
    }),
  );
  assertLeg(utility, "lookup_unknown");
  assert.match(utility.message, /utility pod/u, "a utility refusal keeps its own sentence");
  assert.equal(utility.capacityRefusal.queued, undefined);
  // owner-if-pod has its own site (`resolvePod`), the one the read did not list.
  assertLeg(await refusalOf(options({ class: "owner-if-pod", lookup: UNKNOWN })), "lookup_unknown");
});

test("leg no_origin: no broker address could be resolved, so nothing was asked", async () => {
  // `originSources: {}` stands in for a pod with no namespace file and no resolv.conf search line; the env carries no seam.
  const refusal = await refusalOf(options({ broker: { originSources: {} } }));
  assertLeg(refusal, "no_origin");
});

test("leg broker_no_headers: a broker that accepts the request and sends no response headers", async () => {
  const silent = await rawHttp(() => undefined);
  try {
    const refusal = await refusalOf(options({ broker: { origin: silent.url, wakeBoundMs: 200 } }));
    assertLeg(refusal, "broker_no_headers");
    assert.equal(silent.requests.length, 1, "the request reached the broker; no answer came back");
  } finally {
    silent.close();
  }
});

test("leg broker_connection_failed: the broker's port refuses the connection — told apart from `no headers`", async () => {
  const refusal = await refusalOf(options({ broker: { origin: await refusedUrl() } }));
  assertLeg(refusal, "broker_connection_failed");
});

test("leg broker_5xx: the broker answers a server error", async () => {
  const broker = await startFakeBroker({
    default: { respond: { status: 503, body: "upstream unavailable" } },
  });
  try {
    assertLeg(await refusalOf(options({ broker: { origin: broker.url } })), "broker_5xx");
  } finally {
    await broker.close();
  }
});

test("leg broker_stream_broke: the stream breaks off after the headers", async () => {
  const broker = await rawHttp((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("scheduling\n");
    setTimeout(() => response.socket?.destroy(), 50);
  });
  try {
    assertLeg(await refusalOf(options({ broker: { origin: broker.url } })), "broker_stream_broke");
  } finally {
    broker.close();
  }
});

test("leg broker_no_result: the answer ends without a final line", async () => {
  const broker = await startFakeBroker({
    default: { steps: ["scheduling", "starting"], truncate: true },
  });
  try {
    assertLeg(await refusalOf(options({ broker: { origin: broker.url } })), "broker_no_result");
  } finally {
    await broker.close();
  }
});

test("leg agents_read_failed: the wake bound passes with the pool at its maximum and `GET /v1/agents` has no usable answer", async () => {
  const broker = await rawHttp((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ live: "x" }));
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("pool-at-maximum\n");
  });
  try {
    const refusal = await refusalOf(options({ broker: { origin: broker.url, wakeBoundMs: 1000 } }));
    assertLeg(refusal, "agents_read_failed");
  } finally {
    broker.close();
  }
});

test("ensureAgentPod itself types the leg of every `unavailable` — no caller matches the free-text detail", async () => {
  const request: BrokerAgentRequest = {
    contract: 1,
    sessionId: SESSION,
    seat: SEAT,
    harness: "claude",
    placement: "pool",
    class: "interactive",
    releases: FULL_RELEASES,
  };
  const legs = new Map<string, string | undefined>();
  const silent = await rawHttp(() => undefined);
  const down = await refusedUrl();
  const fivexx = await startFakeBroker({ default: { respond: { status: 500, body: "x" } } });
  const cut = await startFakeBroker({ default: { steps: ["scheduling"], truncate: true } });
  try {
    for (const [name, origin, wakeBoundMs] of [
      ["silent", silent.url, 150],
      ["down", down, undefined],
      ["5xx", fivexx.url, undefined],
      ["cut", cut.url, undefined],
    ] as const) {
      const result = await ensureAgentPod(KEY, request, { origin, wakeBoundMs });
      assert.equal(result.kind, "unavailable", name);
      legs.set(name, result.kind === "unavailable" ? result.leg : undefined);
    }
  } finally {
    silent.close();
    await fivexx.close();
    await cut.close();
  }
  assert.deepEqual(Object.fromEntries(legs), {
    silent: "broker_no_headers",
    down: "broker_connection_failed",
    "5xx": "broker_5xx",
    cut: "broker_no_result",
  });
});

// ───────────────────────── the token line, and everything that is not `detail`, is unchanged ─────────────────────────

test("the token line of a leg-bearing refusal is byte-identical to one without a leg; only `detail` is added", () => {
  const bare = admissionBusyRefusal();
  assert.equal(bare.stderrLine, TOKEN_LINE, "the literal bytes atrium parses (A-79)");
  const { detail: _no, ...withoutDetail } = bare.capacityRefusal as Record<string, unknown>;
  assert.equal(_no, undefined, "a refusal built without a leg carries no `detail`");
  for (const leg of ADMISSION_BUSY_LEGS) {
    const named = admissionBusyRefusal({ leg });
    assert.equal(named.stderrLine, bare.stderrLine, leg);
    assert.equal(named.message, bare.message, `${leg}: both printed lines`);
    const { detail, ...rest } = named.capacityRefusal as Record<string, unknown>;
    assert.equal(detail, leg);
    assert.deepEqual(rest, withoutDetail, `${leg}: no other field moved`);
  }
  // queued_ahead (the wake gate's) still lands on the token line, after the same fields as before.
  assert.equal(
    admissionBusyRefusal({ queuedAhead: 3, leg: "agents_read_failed" }).stderrLine,
    "acpx: REFUSED reason=admission_busy nothing_started=true protocol=1 retry_after_s=5 queued_ahead=3",
  );
});

test("the hold/prompt rewrites keep `detail`: refusalForCaller and withHoldPromise change only the sentence", () => {
  const original = admissionBusyRefusal({ leg: "broker_no_headers" });
  const held = refusalForCaller(original, ["prompt", "--message-id", "m1", "x"], true);
  const told = refusalForCaller(original, ["prompt", "x"], false);
  const hold = withHoldPromise(original);
  for (const rewritten of [held, told, hold]) {
    assert.equal(rewritten.stderrLine, TOKEN_LINE);
    assert.equal(wireDetail(rewritten), "broker_no_headers");
  }
  assert.notEqual(held.message, told.message, "the sentence DID change (the rewrite ran)");
});

test("the wire: `error.data.detail` carries the leg in the JSON error the CLI prints", () => {
  const refusal = admissionBusyRefusal({ leg: "lookup_unknown" });
  const normalized = normalizeOutputError(refusal);
  const response = buildJsonRpcErrorResponse({
    outputCode: normalized.code,
    detailCode: normalized.detailCode,
    origin: normalized.origin,
    message: normalized.message,
    retryable: normalized.retryable,
    capacityRefusal: normalized.capacityRefusal,
  });
  const data = response.error.data as Record<string, unknown>;
  assert.equal(data.detail, "lookup_unknown");
  assert.equal(data.detailCode, "admission-busy", "detailCode is another field and unchanged");
  assert.equal(data.tokenLine, TOKEN_LINE);
  assert.equal(data.reason, "admission_busy");
});

// ───────────────────────── capacity admit-wake (the pod-plane wake probe) ─────────────────────────

test("agentsReadLeg: an unresolved origin is `no_origin`; every other failed read is `agents_read_failed`", () => {
  assert.equal(agentsReadLeg("no broker address"), "no_origin");
  for (const detail of ["http 503", "malformed answer", "no answer", ""]) {
    assert.equal(agentsReadLeg(detail), "agents_read_failed", detail);
  }
});

function podEnv(f: Fixture, brokerUrl: string): NodeJS.ProcessEnv {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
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
  };
}

async function admitWake(f: Fixture, url: string, id: string) {
  const run = await runCli(
    ["--format", "json", "capacity", "admit-wake", "--session-id", id, "--class", "delivery"],
    podEnv(f, url),
    f.root,
  );
  const json = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as {
    refusal?: Record<string, unknown>;
  };
  return { run, refusal: json.refusal };
}

function writeRecord(f: Fixture, id: string): void {
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}`,
    agentCommand: "node /opt/claude-agent-acp/release-2/dist/index.js",
    cwd: f.root,
  });
  fs.writeFileSync(
    path.join(f.root, ".acpx", "sessions", `${id}.json`),
    `${JSON.stringify(serializeSessionRecordForDisk(record))}\n`,
  );
}

test("admit-wake: a broker that does not answer refuses admission_busy with `refusal.detail=agents_read_failed`; the token line is unchanged", async () => {
  const f = makeBox({});
  writeRecord(f, "wake-leg-1");
  const { run, refusal } = await admitWake(f, await refusedUrl(), "wake-leg-1");
  assert.equal(run.code, 75, run.stderr);
  assert.equal(refusal?.reason, "admission_busy");
  assert.equal(refusal?.detail, "agents_read_failed");
  assert.equal(refusal?.tokenLine, TOKEN_LINE);
  assert.match(run.stderr, new RegExp(`^${TOKEN_LINE}$`, "mu"));
  assert.doesNotMatch(run.stderr, /agents_read_failed/u, "the leg is not printed on stderr");
});

test("admit-wake: a broker whose `GET /v1/agents` answers 5xx is the same leg", async () => {
  const f = makeBox({});
  writeRecord(f, "wake-leg-2");
  const broker = await startFakeBroker({ statusFails: true });
  try {
    const { run, refusal } = await admitWake(f, broker.url, "wake-leg-2");
    assert.equal(run.code, 75, run.stderr);
    assert.equal(refusal?.detail, "agents_read_failed");
    assert.equal(refusal?.tokenLine, TOKEN_LINE);
  } finally {
    await broker.close();
  }
});

test("admit-wake: a refusal that is not admission_busy carries no `detail` (agent_cap is unchanged)", async () => {
  const f = makeBox({});
  writeRecord(f, "wake-leg-3");
  const broker = await startFakeBroker({
    status: {
      live: 9,
      cap: 10,
      reserve: 1,
      quota: { used: 9, hard: 10 },
      home: { live: 0, cap: 2 },
      pool: { state: "at-max" },
    },
  });
  try {
    const { run, refusal } = await admitWake(f, broker.url, "wake-leg-3");
    assert.equal(run.code, 75, run.stderr);
    assert.equal(refusal?.reason, "agent_cap");
    assert.equal("detail" in (refusal ?? {}), false);
  } finally {
    await broker.close();
  }
});

// ───────────────────────── completeness: every call site names its leg (a DISCOVERING check) ─────────────────────────

/** How many calls of `admissionBusyRefusal(` in `source` pass no `leg` — the definition itself is not a call. */
function callsWithoutLeg(source: string): { calls: number; without: number } {
  let calls = 0;
  let without = 0;
  for (const match of source.matchAll(/admissionBusyRefusal\(/gu)) {
    const at = match.index ?? 0;
    if (/function\s+$/u.test(source.slice(Math.max(0, at - 12), at))) {
      continue;
    }
    let depth = 0;
    let end = at + match[0].length - 1;
    for (; end < source.length; end += 1) {
      depth += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
      if (depth === 0) {
        break;
      }
    }
    calls += 1;
    if (!/\bleg\s*:/u.test(source.slice(at, end + 1))) {
      without += 1;
    }
  }
  return { calls, without };
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

test("every `admissionBusyRefusal(` call in src/ passes a leg; the scan finds a fresh unnamed one (negative case)", () => {
  // `test/` runs from dist-test/test; the sources sit at ../../src (the repo's other source-scanning rows do the same).
  const root = new URL("../../src/", import.meta.url);
  const total = { calls: 0, without: 0 };
  for (const file of sourceFiles(root.pathname)) {
    const found = callsWithoutLeg(fs.readFileSync(file, "utf8"));
    total.calls += found.calls;
    assert.equal(found.without, 0, `${file} calls admissionBusyRefusal without a leg`);
  }
  assert.ok(total.calls >= 6, `the scan found only ${total.calls} calls: it is not looking`);
  // The negative cases, never registered anywhere: the scan must flag them.
  assert.deepEqual(callsWithoutLeg("throw admissionBusyRefusal();"), { calls: 1, without: 1 });
  assert.deepEqual(callsWithoutLeg("throw admissionBusyRefusal({ utility: true });"), {
    calls: 1,
    without: 1,
  });
  assert.deepEqual(
    callsWithoutLeg("throw admissionBusyRefusal({ utility: f(), leg: answer.leg });"),
    { calls: 1, without: 0 },
  );
});
