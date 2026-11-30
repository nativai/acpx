import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeOutputError } from "../src/acp/error-normalization.js";
import { buildJsonRpcErrorResponse } from "../src/acp/jsonrpc-error.js";
import { capacityRefusal } from "../src/capacity/admission.js";
import { CapacityRefusedError } from "../src/errors.js";
import { routedCallsLogFile } from "../src/pod/admission-busy-log.js";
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
    // The real argv leads with the program name (ROUTED_PROGRAM): a verb read from argv[0] would be "acpx".
    argv: ["acpx", "prompt", "--file", "-"],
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
  return refusal.capacityRefusal.detail;
}

/** A routed call whose box log is a file of its own: the `payloadDir` seam moves `routed-calls.log` beside it. */
function logTo(name: string): Partial<RoutedCallOptions> {
  return { payloadDir: path.join(TMP, name.replace(/\.log$/u, ""), "routed") };
}
function logFile(name: string): string {
  return path.join(TMP, name.replace(/\.log$/u, ""), "routed-calls.log");
}
function logLines(name: string): Array<Record<string, unknown>> {
  const file = logFile(name);
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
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

test("the token line of a leg-bearing refusal is byte-identical to the pre-F4 builder's; only `detail` is added", () => {
  // The reference is the shared builder the pod-plane one wraps: its line is the bytes atrium parses (A-79).
  const reference = capacityRefusal("admission_busy", undefined, 0);
  assert.equal(reference.stderrLine, TOKEN_LINE, "the literal bytes");
  for (const leg of ADMISSION_BUSY_LEGS) {
    const named = admissionBusyRefusal({ leg });
    assert.equal(named.stderrLine, reference.stderrLine, leg);
    assert.equal(named.message.split("\n")[0], reference.stderrLine, `${leg}: first printed line`);
    const { detail, ...rest } = named.capacityRefusal;
    assert.equal(detail, leg);
    assert.deepEqual(
      Object.keys(rest).toSorted(),
      [...Object.keys(reference.capacityRefusal), "message", "queued", "tokenLine"].toSorted(),
      `${leg}: no key but \`detail\` was added`,
    );
  }
  // queued_ahead (the wake gate's) still lands on the token line, after the same fields as before.
  assert.equal(
    admissionBusyRefusal({ queuedAhead: 3, leg: "agents_read_failed" }).stderrLine,
    "acpx: REFUSED reason=admission_busy nothing_started=true protocol=1 retry_after_s=5 queued_ahead=3",
  );
});

test("`detail` is only on admission_busy: a routed pod_starting refusal carries none", async () => {
  // A broker whose stream hangs at `scheduling` past the wake bound: pod_starting phase=scheduling (not admission_busy).
  const broker = await startFakeBroker({ default: { steps: ["scheduling"], hang: true } });
  try {
    const refusal = await refusalOf(
      options({ broker: { origin: broker.url, wakeBoundMs: 300 }, ...logTo("pod-starting.log") }),
    );
    assert.equal(refusal.capacityRefusal.reason, "pod_starting");
    assert.equal("detail" in refusal.capacityRefusal, false);
    assert.equal(admissionBusyLegOf(refusal), undefined);
    assert.equal(
      logLines("pod-starting.log").length,
      0,
      "and no admission_busy line is logged for it",
    );
  } finally {
    await broker.close();
  }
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

// Brick f7690fae (C10): `detail` is a field of `CapacityRefusalDetail`, so nothing reaches for it through a cast. A cast
// is how a field that the type does not know slips past the compiler — the shape this brick removed from pod-refusal.ts.
const CAST_AT_THE_REFUSAL = /\bcapacityRefusal\)?\s+as\s|\bas\s+CapacityRefusalDetail\b/u;

test("the typed path: `detail` reaches the refusal line, the JSON wire and `admissionBusyLegOf` with no cast; a cast onto the refusal is flagged (negative case)", () => {
  for (const leg of ADMISSION_BUSY_LEGS) {
    const refusal = admissionBusyRefusal({ leg });
    // The type itself: this line does not compile unless `detail?: string` is declared on CapacityRefusalDetail.
    const typed: string | undefined = refusal.capacityRefusal.detail;
    assert.equal(typed, leg);
    assert.equal(admissionBusyLegOf(refusal), typed);
    const normalized = normalizeOutputError(refusal);
    assert.equal(normalized.capacityRefusal?.detail, leg, `${leg}: normalization keeps it`);
    const response = buildJsonRpcErrorResponse({
      outputCode: normalized.code,
      detailCode: normalized.detailCode,
      origin: normalized.origin,
      message: normalized.message,
      retryable: normalized.retryable,
      capacityRefusal: normalized.capacityRefusal,
    });
    assert.equal((response.error.data as { detail?: string }).detail, leg, `${leg}: on the wire`);
    // The printed line is still the token line alone: the leg is JSON-only.
    assert.equal(refusal.message.split("\n")[0], TOKEN_LINE);
    assert.doesNotMatch(refusal.message, new RegExp(leg, "u"), `${leg}: not in the printed text`);
  }
  // A well-formed refusal whose `detail` is NOT one of the legs (an old or foreign build's) reads as no leg.
  const foreign = new CapacityRefusedError({
    tokenLine: TOKEN_LINE,
    sentence: "x",
    detail: { ...admissionBusyRefusal({ leg: "no_origin" }).capacityRefusal, detail: "not_a_leg" },
  });
  assert.equal(admissionBusyLegOf(foreign), undefined);
  // No file under src/ casts onto a refusal; the scan flags a fresh cast it was never told about.
  const root = new URL("../../src/", import.meta.url);
  for (const file of sourceFiles(root.pathname)) {
    assert.doesNotMatch(
      fs.readFileSync(file, "utf8"),
      CAST_AT_THE_REFUSAL,
      `${file} casts a refusal`,
    );
  }
  assert.match("(error.capacityRefusal as { detail?: unknown })", CAST_AT_THE_REFUSAL);
  assert.match("{ ...base, detail: leg } as CapacityRefusalDetail,", CAST_AT_THE_REFUSAL);
  assert.doesNotMatch("const refusal: CapacityRefusalDetail = base;", CAST_AT_THE_REFUSAL);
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
    if (!/\bleg\s*[:,}]/u.test(source.slice(at, end + 1))) {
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

test("every `admissionBusyRefusal(` call in src/ passes a leg and sits at a site that logs it; the scan finds a fresh unnamed one (negative case)", () => {
  // `test/` runs from dist-test/test; the sources sit at ../../src (the repo's other source-scanning rows do the same).
  const root = new URL("../../src/", import.meta.url);
  const perFile: Record<string, number> = {};
  for (const file of sourceFiles(root.pathname)) {
    const found = callsWithoutLeg(fs.readFileSync(file, "utf8"));
    assert.equal(found.without, 0, `${file} calls admissionBusyRefusal without a leg`);
    if (found.calls > 0) {
      perFile[path.relative(root.pathname, file)] = found.calls;
    }
  }
  // The inventory: routed-call.ts has ONE (inside `busyRefusal`, which also writes the log line) and the wake gate ONE
  // (which logs beside it). A new direct call changes this and must go through a logging site, or be argued here.
  assert.deepEqual(perFile, { "capacity/admission.ts": 1, "pod/routed-call.ts": 1 });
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
  // The shorthand `{ leg }` names one too; a field that merely STARTS with it (`legacy`) does not.
  assert.deepEqual(callsWithoutLeg("admissionBusyRefusal({ queuedAhead: 1, leg });"), {
    calls: 1,
    without: 0,
  });
  assert.deepEqual(callsWithoutLeg("admissionBusyRefusal({ legacy: 1 });"), {
    calls: 1,
    without: 1,
  });
});

// ───────────────────────── the box's log: the leg is recoverable AFTER the call (atrium prints no JSON) ─────────────────────────

test("every routed leg leaves EXACTLY ONE line in routed-calls.log naming it — the dispatched calls' own file", async () => {
  const silent = await rawHttp(() => undefined);
  const brokenStream = await rawHttp((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("scheduling\n");
    setTimeout(() => response.socket?.destroy(), 50);
  });
  const fivexx = await startFakeBroker({ default: { respond: { status: 503, body: "x" } } });
  const cut = await startFakeBroker({ default: { steps: ["scheduling"], truncate: true } });
  const noFigures = await rawHttp((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ live: "x" }));
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("pool-at-maximum\n");
  });
  const cases: Array<[AdmissionBusyLeg, Partial<RoutedCallOptions>]> = [
    ["lookup_unknown", { lookup: UNKNOWN }],
    ["no_origin", { broker: { originSources: {} } }],
    ["broker_no_headers", { broker: { origin: silent.url, wakeBoundMs: 200 } }],
    ["broker_connection_failed", { broker: { origin: await refusedUrl() } }],
    ["broker_5xx", { broker: { origin: fivexx.url } }],
    ["broker_stream_broke", { broker: { origin: brokenStream.url } }],
    ["broker_no_result", { broker: { origin: cut.url } }],
    ["agents_read_failed", { broker: { origin: noFigures.url, wakeBoundMs: 1000 } }],
  ];
  try {
    for (const [leg, over] of cases) {
      const log = `log-${leg}.log`;
      const refusal = await refusalOf(options({ ...over, ...logTo(log) }));
      assert.equal(admissionBusyLegOf(refusal), leg);
      const lines = logLines(log);
      assert.equal(lines.length, 1, `${leg}: exactly one line, got ${lines.length}`);
      assert.deepEqual(
        { ...lines[0], at: undefined },
        {
          at: undefined,
          outcome: "refused",
          reason: "admission_busy",
          detail: leg,
          verb: "owner-ensure",
          key: KEY,
          session_id: SESSION,
        },
        leg,
      );
      assert.notEqual(lines[0]?.verb, "acpx", `${leg}: the verb is not the program name`);
      assert.match(String(lines[0]?.at), /^\d{4}-\d\d-\d\dT/u);
    }
  } finally {
    silent.close();
    brokenStream.close();
    await fivexx.close();
    await cut.close();
    noFigures.close();
  }
});

test("owner-if-pod and a utility one-shot log their leg too (the sites the read did not list)", async () => {
  await refusalOf(options({ class: "owner-if-pod", lookup: UNKNOWN, ...logTo("log-if-pod.log") }));
  assert.deepEqual(
    logLines("log-if-pod.log").map((line) => [line.detail, line.verb]),
    [["lookup_unknown", "owner-if-pod"]],
  );
  await refusalOf(
    options({
      class: "one-shot",
      key: "util-pool",
      target: { sessionId: "", seat: "", harness: "utility" },
      deadlineMs: 5_000,
      lookup: UNKNOWN,
      ...logTo("log-utility.log"),
    }),
  );
  const [line] = logLines("log-utility.log");
  assert.equal(line?.detail, "lookup_unknown");
  assert.equal(line?.verb, "one-shot");
  assert.equal(line?.key, "util-pool");
  assert.equal("session_id" in (line ?? {}), false, "a utility pod has no session");
});

test("NEGATIVE: an unwritable log leaves the refusal, its token line and its sentence exactly as they are", async () => {
  // The log's directory cannot be made: its parent is a regular file (fails the same for root).
  const blocker = path.join(TMP, "a-file");
  fs.writeFileSync(blocker, "x");
  const unwritable = options({ lookup: UNKNOWN, payloadDir: path.join(blocker, "sub", "routed") });
  const withLog = await refusalOf(options({ lookup: UNKNOWN, ...logTo("log-same.log") }));
  const withoutLog = await refusalOf(unwritable);
  assert.equal(withoutLog.stderrLine, TOKEN_LINE);
  assert.equal(withoutLog.message, withLog.message, "both printed lines");
  assert.deepEqual(withoutLog.capacityRefusal, withLog.capacityRefusal);
  assert.equal(admissionBusyLegOf(withoutLog), "lookup_unknown");
  assert.equal(fs.statSync(blocker).isFile(), true, "nothing was made over the blocker");
});

test("under node --test no row writes the real home: without the seam variable nothing is logged", () => {
  assert.equal(routedCallsLogFile({ NODE_TEST_CONTEXT: "child" }), undefined);
  assert.equal(
    routedCallsLogFile({ NODE_TEST_CONTEXT: "child", ACPX_ROUTED_CALLS_LOG: "/x/y" }),
    "/x/y",
  );
  assert.equal(routedCallsLogFile({}), "/home/node/.acpx/routed-calls.log");
});

test("admit-wake logs its leg once, beside the unchanged refusal", async () => {
  const f = makeBox({});
  writeRecord(f, "wake-log-1");
  const log = path.join(f.root, "routed-calls.log");
  const run = await runCli(
    [
      "--format",
      "json",
      "capacity",
      "admit-wake",
      "--session-id",
      "wake-log-1",
      "--class",
      "delivery",
    ],
    { ...podEnv(f, await refusedUrl()), ACPX_ROUTED_CALLS_LOG: log },
    f.root,
  );
  assert.equal(run.code, 75, run.stderr);
  assert.match(run.stderr, new RegExp(`^${TOKEN_LINE}$`, "mu"));
  const lines = fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.detail, "agents_read_failed");
  assert.equal(lines[0]?.verb, "capacity admit-wake");
  assert.equal(lines[0]?.session_id, "wake-log-1");
  assert.equal(lines[0]?.reason, "admission_busy");
});

// ───────────────────────── `capacity --need` — the probe atrium's drainer reads ─────────────────────────

async function capacityNeed(f: Fixture, url: string, extra: string[], format: string[]) {
  return await runCli(
    [...format, "capacity", ...extra],
    { ...podEnv(f, url), ACPX_ROUTED_CALLS_LOG: path.join(f.root, "routed-calls.log") },
    f.root,
  );
}

test("capacity --need with a broker that does not answer: JSON `detail` names the leg, ONE log line, text and exit unchanged", async () => {
  const f = makeBox({});
  const url = await refusedUrl();
  const json = await capacityNeed(f, url, ["--need", "1"], ["--format", "json"]);
  assert.equal(json.code, 75, json.stderr);
  const body = JSON.parse(json.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  assert.equal(body.detail, "agents_read_failed");
  assert.match(
    String((body.need as { reason?: string } | undefined)?.reason ?? body.needMetReason),
    /^admission_busy: /u,
  );
  assert.equal(
    (body.pod as { detail?: string }).detail,
    "no answer",
    "pod.detail keeps its free text",
  );
  const lines = fs
    .readFileSync(path.join(f.root, "routed-calls.log"), "utf8")
    .split("\n")
    .filter((line) => line !== "");
  assert.equal(lines.length, 1);
  assert.deepEqual(
    { ...(JSON.parse(lines[0] ?? "{}") as Record<string, unknown>), at: undefined },
    {
      at: undefined,
      outcome: "refused",
      reason: "admission_busy",
      detail: "agents_read_failed",
      verb: "capacity --need",
    },
  );
  // The text form: a line of text with no `detail` anywhere on it, identical to what it printed before this brick.
  const text = await capacityNeed(f, url, ["--need", "1"], []);
  assert.equal(text.code, 75, text.stderr);
  assert.doesNotMatch(text.stdout + text.stderr, /agents_read_failed|detail/u);
  assert.match(
    text.stdout,
    /pod plane: ⚠ the broker did not answer \(no answer\); the room for a pod cannot be read/u,
  );
});

test("capacity (no --need): the JSON names the leg but nothing is logged — it is an answer, not a refusal", async () => {
  const f = makeBox({});
  const plain = await capacityNeed(f, await refusedUrl(), [], ["--format", "json"]);
  assert.equal(plain.code, 0, plain.stderr);
  const body = JSON.parse(plain.stdout.trim().split("\n").at(-1) ?? "{}") as Record<
    string,
    unknown
  >;
  assert.equal(body.detail, "agents_read_failed");
  assert.equal(fs.existsSync(path.join(f.root, "routed-calls.log")), false);
});
