import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentPodLookup, podFacts } from "../src/pod/agent-pod-lookup.js";
import { classifyArgv } from "../src/pod/command-classes.js";
import { RoutedCallError } from "../src/pod/pod-refusal.js";
import {
  planPayload,
  PROMPT_REQUIRED_MESSAGE,
  routedArgv,
  routedBranchHandlers,
  type BranchDeps,
  type RoutedRecord,
} from "../src/pod/routed-branches.js";
import { agentPodKey, type RoutedCallOptions } from "../src/pod/routed-call.js";
import { refuseRoutedTwice, ROUTED_TWICE_REFUSAL } from "../src/pod/routed-twice.js";
import { startFakeApiServer, type ApiScript, type PodSeed } from "./pod-kit/fake-apiserver.js";
import { startFakeBroker, type BrokerScript } from "./pod-kit/fake-broker.js";
import { rawHttp } from "./pod-raw-http.js";
import { makeSessionRecord, writeSessionRecordFile } from "./runtime-test-helpers.js";

// A6.1 — the routed-ensure / routed-if-pod branches (C1.2) on A1's placement step: unit rows with
// injected dependencies, the pod lookup against a fake API server (C3.3's `unknown` rule), and the
// REAL CLI end to end in pod mode (A1's seam: ACPX_POD_TEST_HOME) with a stub transport.

const SESSION = "11111111-1111-4111-8111-111111111111";
const UID = "33333333-3333-4333-8333-333333333333";
const KEY = agentPodKey(SESSION);
const CLAUDE = "node /opt/claude-agent-acp/dist/index.js";
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "a6-branches-"));

// ───────────────────────── unit rows: the handlers with injected dependencies ─────────────────────────

type Harness = {
  deps: BranchDeps;
  runs: RoutedCallOptions[];
  failures: unknown[];
  stderr: string[];
  stdinReads: number;
};

function harness(
  over: Partial<BranchDeps> & {
    record?: RoutedRecord | undefined;
    outcome?: "no_pod" | number | Error;
  } = {},
): Harness {
  const h: Harness = {
    deps: undefined as unknown as BranchDeps,
    runs: [],
    failures: [],
    stderr: [],
    stdinReads: 0,
  };
  const record: RoutedRecord | undefined =
    "record" in over
      ? over.record
      : { acpxRecordId: SESSION, agentCommand: CLAUDE, seatId: "seat-1" };
  const outcome = over.outcome ?? 0;
  h.deps = {
    argv: () => ["claude", "prompt", "--session-id", SESSION, "hello"],
    env: { PATH: "/usr/bin" },
    cwd: () => "/workspace",
    isTty: () => false,
    readStdin: async () => {
      h.stdinReads += 1;
      return "from stdin";
    },
    resolveTarget: async () => (record ? record.acpxRecordId : null),
    loadRecord: async () => record,
    harnessOf: (command) => (command.includes("claude-agent-acp") ? "claude" : undefined),
    lookup: async () => ({ state: "absent" }),
    releases: () => ({ ok: true, releases: { acpx: "r1" } }),
    admissionClass: () => "delivery",
    run: async (options) => {
      h.runs.push(options);
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome === "no_pod"
        ? { kind: "no_pod" }
        : { kind: "completed", exitCode: outcome, callId: "c" };
    },
    fail: async (error) => {
      h.failures.push(error);
      return 1;
    },
    stderr: (text) => h.stderr.push(text),
    ...over,
  };
  return h;
}

const ctx = (writes: string[] = []) => ({
  argv: [] as string[],
  write: (line: string) => {
    writes.push(line);
  },
  writeStdout: () => undefined,
});

function decisionFor(argv: string[]) {
  const classification = classifyArgv(argv, { builtInAgents: ["claude", "pi", "codex"] });
  assert.equal(classification.kind, "classified");
  return {
    kind: "branch" as const,
    branch: "routed-ensure" as const,
    classification,
    place: "control" as const,
    output: classification.output,
  };
}

test("routed-ensure: the call goes to the session's key as class owner-ensure, with the argv, releases, class and harness", async () => {
  const h = harness({ outcome: 7 });
  const handlers = routedBranchHandlers(h.deps);
  const argv = ["claude", "prompt", "--session-id", SESSION, "hello"];
  assert.equal(
    await handlers["routed-ensure"](decisionFor(argv), ctx()),
    7,
    "the pod command's exit code",
  );
  const [run] = h.runs;
  assert.ok(run);
  assert.equal(run.class, "owner-ensure");
  assert.equal(run.key, KEY);
  assert.deepEqual(
    run.argv,
    ["acpx", ...argv],
    "argv[0] is the string acpx, never a path (C2 A-24)",
  );
  assert.deepEqual(run.releases, { ok: true, releases: { acpx: "r1" } });
  assert.deepEqual(run.target, {
    sessionId: SESSION,
    seat: "seat-1",
    harness: "claude",
    placement: "auto", // A-45: Claude is not home-only
    admissionClass: "delivery",
  });
  assert.equal(h.stdinReads, 0, "text given: stdin is not read");
});

test('routed-if-pod: class owner-if-pod, never asks for releases, `no_pod` → "proceed" (answered from the record)', async () => {
  const h = harness({ outcome: "no_pod", argv: () => ["cancel", "--session-id", SESSION] });
  const handlers = routedBranchHandlers(h.deps);
  const result = await handlers["routed-if-pod"](
    decisionFor(["cancel", "--session-id", SESSION]),
    ctx(),
  );
  assert.equal(result, "proceed");
  assert.equal(h.runs[0]?.class, "owner-if-pod");
  assert.equal(
    h.runs[0]?.releases,
    undefined,
    "only owner-ensure may reach the broker, and only it needs releases",
  );
  // And the pod command's own exit code when there is a pod.
  const h2 = harness({ outcome: 5, argv: () => ["cancel", "--session-id", SESSION] });
  assert.equal(
    await routedBranchHandlers(h2.deps)["routed-if-pod"](
      decisionFor(["cancel", "--session-id", SESSION]),
      ctx(),
    ),
    5,
  );
});

test("a refusal or failure thrown by the call goes to acpx's own failure printing, with the exit code it returns", async () => {
  const error = new RoutedCallError({ outcome: "unknown", reason: "deadline", callId: "c" });
  const h = harness({ outcome: error });
  assert.equal(
    await routedBranchHandlers(h.deps)["routed-ensure"](
      decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
      ctx(),
    ),
    1,
  );
  assert.deepEqual(h.failures, [error]);
});

test("a target acpx cannot resolve → `ROUTED outcome=not_run reason=target_unresolved`, nothing run", async () => {
  for (const h of [harness({ record: undefined }), harness({ resolveTarget: async () => null })]) {
    assert.equal(
      await routedBranchHandlers(h.deps)["routed-ensure"](
        decisionFor(["claude", "prompt", "--session-id", "nope", "x"]),
        ctx(),
      ),
      1,
    );
    assert.equal(h.runs.length, 0);
    const failure = h.failures[0];
    assert.ok(failure instanceof RoutedCallError);
    assert.match(
      failure.stderrLine,
      /^acpx: ROUTED outcome=not_run reason=target_unresolved call_id=\S+$/,
    );
  }
});

test("a session on an adapter the broker has no harness for is refused before anything is asked (harness_unsupported)", async () => {
  const h = harness({
    record: { acpxRecordId: SESSION, agentCommand: "node ./some-other-agent.js" },
  });
  await routedBranchHandlers(h.deps)["routed-ensure"](
    decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
    ctx(),
  );
  assert.equal(h.runs.length, 0);
  const failure = h.failures[0];
  assert.ok(failure instanceof RoutedCallError);
  assert.equal(failure.reason, "harness_unsupported");
});

// A-39 (brick b69eeecf): the terminal harness is not in phase 1.
test("A-39: a `claude-pty` harness is refused by name before anything is asked — even if the adapter classifier ever names it; claude, codex and pi still route", async () => {
  const classifiedAs = (kind: string) =>
    harness({
      record: { acpxRecordId: SESSION, agentCommand: `node /opt/${kind}/dist/index.js` },
      harnessOf: () => kind,
    });
  const refused = classifiedAs("claude-pty");
  await routedBranchHandlers(refused.deps)["routed-ensure"](
    decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
    ctx(),
  );
  assert.equal(refused.runs.length, 0, "nothing was routed, so nothing was asked");
  const failure = refused.failures[0];
  assert.ok(failure instanceof RoutedCallError);
  assert.equal(failure.reason, "harness_unsupported");
  assert.equal(failure.outcome, "not_run");
  for (const kind of ["claude", "codex", "pi"]) {
    const routed = classifiedAs(kind);
    await routedBranchHandlers(routed.deps)["routed-ensure"](
      decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
      ctx(),
    );
    assert.equal(routed.failures.length, 0, kind);
    assert.equal(routed.runs.length, 1, `${kind} still routes`);
  }
});

// A-45 (brick 25e97206): a session's placement follows the SAME home-only function as a one-shot's pod key.
test("A-45 unit: a home-only harness is placed `home`, anything else `auto`; with P1's per-box fact Pi is `auto` for sessions — codex never leaves home", async () => {
  const placementOf = async (kind: string, env: NodeJS.ProcessEnv = {}) => {
    const h = harness({
      record: { acpxRecordId: SESSION, agentCommand: `node /opt/${kind}/dist/index.js` },
      harnessOf: () => kind,
      env: { PATH: "/usr/bin", ...env },
    });
    await routedBranchHandlers(h.deps)["routed-ensure"](
      decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
      ctx(),
    );
    assert.equal(h.runs.length, 1, kind);
    return h.runs[0]?.target.placement;
  };
  assert.equal(await placementOf("codex"), "home");
  assert.equal(await placementOf("pi"), "home", "before P1");
  assert.equal(await placementOf("claude"), "auto");
  const p1 = { NODE_TEST_CONTEXT: "child", ACPX_TEST_P1_ON_BOX: "1" };
  assert.equal(await placementOf("pi", p1), "auto", "with P1's fact");
  assert.equal(await placementOf("codex", p1), "home", "codex stays home");
  assert.equal(await placementOf("claude", p1), "auto");
  // The seam outside a test, or with another value, is no signal: the acpx release alone never moves Pi.
  assert.equal(await placementOf("pi", { ACPX_TEST_P1_ON_BOX: "1" }), "home");
  assert.equal(
    await placementOf("pi", { NODE_TEST_CONTEXT: "child", ACPX_TEST_P1_ON_BOX: "0" }),
    "home",
  );
});

// P1 (brick e9f71106, contract §2): the production signal through the real session branch (deps.env is
// process.env in production, routed-branches.ts `env: process.env`).
test("P1: a Pi session is placed `auto` with ACPX_PI_PLACEMENT=pool and `home` with it absent, empty, home or garbage; codex stays home", async () => {
  const placementOf = async (kind: string, env: NodeJS.ProcessEnv) => {
    const h = harness({
      record: { acpxRecordId: SESSION, agentCommand: `node /opt/${kind}/dist/index.js` },
      harnessOf: () => kind,
      env: { PATH: "/usr/bin", ...env },
    });
    await routedBranchHandlers(h.deps)["routed-ensure"](
      decisionFor(["claude", "prompt", "--session-id", SESSION, "x"]),
      ctx(),
    );
    return h.runs[0]?.target.placement;
  };
  assert.equal(await placementOf("pi", { ACPX_PI_PLACEMENT: "pool" }), "auto");
  assert.equal(await placementOf("codex", { ACPX_PI_PLACEMENT: "pool" }), "home");
  for (const value of [undefined, "", "home", "Pool"]) {
    const env: NodeJS.ProcessEnv =
      value === undefined
        ? { NODE_TEST_CONTEXT: "child", ACPX_TEST_PI_PLACEMENT_FILE: "/nonexistent/pi-placement" }
        : { ACPX_PI_PLACEMENT: value };
    assert.equal(await placementOf("pi", env), "home", String(value));
  }
  // The control's source (contract §2 amended): the release-pins file, followed home → pool → home in this
  // one process, and the env winning over it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-p1-routed-"));
  const file = path.join(dir, "pi-placement");
  const fileEnv = { NODE_TEST_CONTEXT: "child", ACPX_TEST_PI_PLACEMENT_FILE: file };
  try {
    const seen: Array<string | undefined> = [];
    for (const value of ["home\n", "pool\n", "home\n"]) {
      fs.writeFileSync(file, value);
      seen.push(await placementOf("pi", fileEnv));
    }
    assert.deepEqual(seen, ["home", "auto", "home"]);
    fs.writeFileSync(file, "pool\n");
    assert.equal(await placementOf("pi", { ...fileEnv, ACPX_PI_PLACEMENT: "home" }), "home");
    assert.equal(await placementOf("codex", fileEnv), "home");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── stdin (the routed command has none) ─────────────────────────

async function plan(argv: string[], over: { tty?: boolean } = {}) {
  const h = harness({ isTty: () => over.tty === true });
  const classification = decisionFor(argv).classification;
  assert.equal(classification.kind, "classified");
  const result = await planPayload(classification as never, argv, h.deps);
  return { result, h };
}

test("stdin: `--file -` (both spellings) is read here and travels as the payload; the argument points at the file", async () => {
  const split = await plan(["claude", "prompt", "--session-id", SESSION, "--file", "-"]);
  assert.ok(split.result && split.result !== "prompt_required");
  assert.equal(split.result.text, "from stdin");
  assert.deepEqual(split.result.argvFor("/p/x.payload"), [
    "claude",
    "prompt",
    "--session-id",
    SESSION,
    "--file",
    "/p/x.payload",
  ]);
  const inline = await plan(["claude", "prompt", "--session-id", SESSION, "--file=-"]);
  assert.ok(inline.result && inline.result !== "prompt_required");
  assert.deepEqual(inline.result.argvFor("/p/x.payload"), [
    "claude",
    "prompt",
    "--session-id",
    SESSION,
    "--file=/p/x.payload",
  ]);
});

test("stdin (da4b08ec): atrium's `--batch-file -` (both spellings) is read here and travels as the payload; the argument points at the file, `--no-wait` and the session are kept", async () => {
  const split = await plan([
    "claude",
    "prompt",
    "--no-wait",
    "--session-id",
    SESSION,
    "--batch-file",
    "-",
  ]);
  assert.ok(split.result && split.result !== "prompt_required");
  assert.equal(split.result.text, "from stdin");
  assert.deepEqual(split.result.argvFor("/p/x.payload"), [
    "claude",
    "prompt",
    "--no-wait",
    "--session-id",
    SESSION,
    "--batch-file",
    "/p/x.payload",
  ]);
  const inline = await plan([
    "claude",
    "prompt",
    "--no-wait",
    "--session-id",
    SESSION,
    "--batch-file=-",
  ]);
  assert.ok(inline.result && inline.result !== "prompt_required");
  assert.deepEqual(inline.result.argvFor("/p/x.payload"), [
    "claude",
    "prompt",
    "--no-wait",
    "--session-id",
    SESSION,
    "--batch-file=/p/x.payload",
  ]);
  // After `--` it is prompt text, not the flag (O-1): nothing is read for it.
  const text = await plan(["claude", "prompt", "--session-id", SESSION, "--", "--batch-file", "-"]);
  assert.equal(text.result, undefined);
  assert.equal(text.h.stdinReads, 0);
});

test("stdin: no text, no --file, stdin not a terminal (what the local CLI does) → read here, `--file <payload>` added", async () => {
  const bare = await plan(["claude", "prompt", "--session-id", SESSION]);
  assert.ok(bare.result && bare.result !== "prompt_required");
  assert.equal(bare.result.text, "from stdin");
  assert.deepEqual(bare.result.argvFor("/p/x.payload"), [
    "claude",
    "prompt",
    "--session-id",
    SESSION,
    "--file",
    "/p/x.payload",
  ]);
  const agentForm = await plan(["claude", "--session-id", SESSION]);
  assert.ok(agentForm.result && agentForm.result !== "prompt_required");
});

test("stdin NEGATIVES: text present, a file named, or a batch file → stdin is NOT read; a command that is no prompt never reads it", async () => {
  for (const argv of [
    ["claude", "prompt", "--session-id", SESSION, "hello", "world"],
    ["claude", "prompt", "--session-id", SESSION, "--file", "prompt.md"],
    ["claude", "prompt", "--session-id", SESSION, "--batch-file", "b.json"],
    ["claude", "--session-id", SESSION, "hello"],
  ]) {
    const { result, h } = await plan(argv);
    assert.equal(result, undefined, argv.join(" "));
    assert.equal(h.stdinReads, 0, argv.join(" "));
  }
  const { result, h } = await plan(["cancel", "--session-id", SESSION]);
  assert.equal(result, undefined);
  assert.equal(h.stdinReads, 0);
});

test("stdin: no text and a terminal → acpx's own usage line, said HERE (exit 2), never an 'empty stdin' from inside the pod", async () => {
  const h = harness({ isTty: () => true });
  const argv = ["claude", "prompt", "--session-id", SESSION];
  h.deps.argv = () => argv;
  const exit = await routedBranchHandlers(h.deps)["routed-ensure"](decisionFor(argv), ctx());
  assert.equal(exit, 2);
  assert.deepEqual(h.stderr, [`${PROMPT_REQUIRED_MESSAGE}\n`]);
  assert.equal(h.runs.length, 0);
  assert.equal(h.stdinReads, 0);
});

test("stdin: no text and a terminal in JSON mode → acpx's usage error through the failure printer (exit 2 by its code), nothing run", async () => {
  const h = harness({ isTty: () => true });
  const argv = ["claude", "prompt", "--session-id", SESSION, "--json-strict"];
  h.deps.argv = () => argv;
  const exit = await routedBranchHandlers(h.deps)["routed-ensure"](decisionFor(argv), ctx());
  assert.equal(exit, 1, "the stub printer returns 1; the real one maps USAGE to 2");
  assert.equal(h.runs.length, 0);
  assert.equal(h.stderr.length, 0, "json-strict keeps stderr clean: the printer owns the output");
  assert.equal((h.failures[0] as { outputCode?: string }).outputCode, "USAGE");
});

test("classifyArgv carries the operand count the stdin rule reads", () => {
  const count = (argv: string[]) => {
    const c = classifyArgv(argv, { builtInAgents: ["claude"] });
    return c.kind === "classified" ? c.operandIndexes.length : -1;
  };
  assert.equal(count(["claude", "prompt", "--session-id", "x"]), 0);
  assert.equal(count(["claude", "prompt", "--session-id", "x", "hi", "there"]), 2);
  assert.equal(count(["claude", "prompt", "--session-id", "x", "--file", "-"]), 0);
  assert.equal(count(["claude", "--session-id", "x", "hi"]), 1);
});

test("routedArgv: the same normalization as cli.ts (a lifecycle `--` is dropped)", () => {
  assert.deepEqual(routedArgv(["node", "acpx", "a", "b"], {}), ["a", "b"]);
  assert.deepEqual(routedArgv(["node", "acpx", "--", "a"], { npm_lifecycle_event: "x" }), ["a"]);
  assert.deepEqual(routedArgv(["node", "acpx", "--", "a"], {}), ["--", "a"]);
});

// ───────────────────────── the pod lookup against a fake API server (C3.3) ─────────────────────────

function saFixture(): string {
  const dir = fs.mkdtempSync(path.join(ROOT, "sa-"));
  fs.writeFileSync(path.join(dir, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(dir, "token"), "tok-1\n");
  return dir;
}

/** The pod the kit's API server shows for `KEY` (it filters by the session-key label, as the real API does). */
const readyPod = (over: Partial<PodSeed> = {}): PodSeed => ({
  name: `ag-${KEY}-abcde`,
  uid: UID,
  podIP: "10.9.8.7",
  readyTransitionTime: "2026-11-21T12:00:00Z",
  labels: { "workbench.nativai.de/session-key": KEY },
  ...over,
});

/** The kit's API server for the lookup rows: namespace `dev-devbox`, the token the service-account fixture holds. */
const kitApi = (script: ApiScript = {}) =>
  startFakeApiServer({ namespace: "dev-devbox", token: "tok-1", ...script });

function lookupEnv(url: string, sa: string): NodeJS.ProcessEnv {
  return { NODE_TEST_CONTEXT: "child", ACPX_POD_API_URL: url, ACPX_POD_SA_DIR: sa };
}

test("lookup: a Ready pod → exists{ready, readyAtMs from the Ready condition, ip}; the key's label is the selector, the token is sent", async () => {
  const api = await kitApi({ pods: [readyPod()] });
  try {
    const answer = await createAgentPodLookup(lookupEnv(api.url, saFixture()))(KEY);
    assert.deepEqual(answer, {
      state: "exists",
      uid: UID,
      ready: true,
      readyAtMs: Date.parse("2026-11-21T12:00:00Z"),
      ip: "10.9.8.7",
    });
    const [request] = api.requests;
    assert.equal(request?.method, "GET");
    assert.equal(request?.path, "/api/v1/namespaces/dev-devbox/pods");
    assert.match(
      request?.query ?? "",
      /^labelSelector=workbench\.nativai\.de%2Fsession-key%3D[0-9a-f]{24}$/,
    );
    assert.equal(request?.headers.authorization, "Bearer tok-1");
  } finally {
    await api.close();
  }
});

test("lookup: not Ready, terminating, terminal, several — each says what it is", async () => {
  const OTHER_UID = "44444444-4444-4444-8444-444444444444";
  const notReady = readyPod({ ready: "False" });
  const terminating = readyPod({ deleting: true });
  const terminal = readyPod({ phase: "Succeeded" });
  const cases: Array<[PodSeed[], string, boolean?]> = [
    [[notReady], "exists", false],
    [[terminating], "exists", false],
    [[terminal], "absent"],
    [[], "absent"],
    // A terminating pod beside its Ready successor: the Ready one wins.
    [[terminating, readyPod({ name: `ag-${KEY}-fghij`, uid: OTHER_UID })], "exists", true],
  ];
  for (const [pods, state, ready] of cases) {
    const api = await kitApi({ pods });
    try {
      const answer = await createAgentPodLookup(lookupEnv(api.url, saFixture()))(KEY);
      assert.equal(answer.state, state, JSON.stringify(pods));
      if (answer.state === "exists") {
        assert.equal(answer.ready, ready);
      }
    } finally {
      await api.close();
    }
  }
  assert.equal(podFacts({ status: {} }), undefined, "an object with no uid is not a pod");
});

test("lookup NEGATIVES — any failure is `unknown`, NEVER `absent` (an API outage must not send a prompt to the broker as if the pod were gone)", async () => {
  const sa = saFixture();
  const faults: ApiScript[] = [
    { faults: [{ mode: "status", status: 500 }] },
    { faults: [{ mode: "status", status: 403 }] },
    { faults: [{ mode: "status", status: 429 }] },
    { faults: [{ mode: "malformed" }] }, // 200, not JSON
    // A5 round 1 (death-proof's 404 rule): a 404 — in every wrong shape the kit models — is never `absent`
    // for a LIST (only a 200 with an items list can say so); a proxy answering 404 to every path would
    // otherwise send every prompt to the broker.
    ...(["text", "empty", "other_reason", "other_name", "other_kind"] as const).map(
      (variant): ApiScript => ({ faults: [{ mode: "notfound", variant }] }),
    ),
    { faults: [{ mode: "reset" }] },
  ];
  for (const script of faults) {
    const api = await kitApi(script);
    try {
      assert.equal(
        (await createAgentPodLookup(lookupEnv(api.url, sa))(KEY)).state,
        "unknown",
        JSON.stringify(script),
      );
    } finally {
      await api.close();
    }
  }
  // A 200 whose body is no pod list (no `items`, or `items` not a list) — the real API always sends a list, so this is a raw
  // row for acpx's own strictness.
  for (const raw of [JSON.stringify({ kind: "PodList" }), JSON.stringify({ items: "nope" })]) {
    const api = await rawHttp((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(raw);
    });
    try {
      assert.equal((await createAgentPodLookup(lookupEnv(api.url, sa))(KEY)).state, "unknown", raw);
    } finally {
      api.close();
    }
  }
  // Connection refused.
  const dead = await kitApi();
  const url = dead.url;
  await dead.close();
  assert.equal((await createAgentPodLookup(lookupEnv(url, sa))(KEY)).state, "unknown");
  // No credentials / no namespace / a key that is not a key.
  const noToken = fs.mkdtempSync(path.join(ROOT, "sa-empty-"));
  assert.equal((await createAgentPodLookup(lookupEnv(url, noToken))(KEY)).state, "unknown");
  const live = await kitApi({ pods: [] });
  try {
    assert.equal((await createAgentPodLookup(lookupEnv(live.url, sa))("../x")).state, "unknown");
    assert.equal(live.requests.length, 0, "a bad key is never sent");
    // The control: the same server with a good key says `absent` — so `unknown` above was not a blanket.
    assert.equal((await createAgentPodLookup(lookupEnv(live.url, sa))(KEY)).state, "absent");
  } finally {
    await live.close();
  }
});

test("lookup: the API address seam is honoured only under node --test (production reads the in-pod service)", async () => {
  const api = await kitApi({ pods: [] });
  try {
    const env = { ACPX_POD_API_URL: api.url, ACPX_POD_SA_DIR: saFixture() }; // no NODE_TEST_CONTEXT
    assert.equal((await createAgentPodLookup(env)(KEY)).state, "unknown");
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

// ───────────────────────── the REAL CLI in pod mode (A1's seam) ─────────────────────────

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

test("CLI pod mode: a prompt with no pod → the broker is asked, the call goes to the broker's uid and IP; the pod command's exit code is the CLI's", async () => {
  const pod = await podFixture({
    api: {},
    broker: { default: { steps: ["scheduling"], final: READY } },
    stub: { exit: 0, stdout: "queued\n" },
  });
  try {
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], pod.env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "queued\n");
    assert.equal(pod.brokerSeen(), 1);
    const [call] = pod.calls();
    assert.ok(call);
    // C2 (A-24): the routed argv is the WHOLE command — `acpx` (the string, never a path) and then
    // acpx's own arguments unchanged. Without the program the pod ran `claude …` as a program (TE F-1).
    assert.deepEqual(call.argv.slice(call.argv.indexOf("--") + 1), [
      "acpx",
      "claude",
      "prompt",
      "--session-id",
      SESSION,
      "hello",
    ]);
    assert.equal(call.argv[call.argv.indexOf("--expect-uid") + 1], UID);
    assert.equal(call.argv[call.argv.indexOf("--address") + 1], "10.1.2.3");
    assert.equal(call.argv[call.argv.indexOf("--key") + 1], KEY);
  } finally {
    await pod.closeAll();
  }
});

test("CLI pod mode: a READY pod never touches the broker; `--file -` travels as the payload file", async () => {
  const pod = await podFixture({ api: { pods: [readyPod()] }, stub: { exit: 0 } });
  try {
    const result = await cli(
      ["claude", "prompt", "--session-id", SESSION, "--file", "-"],
      pod.env,
      "text from stdin",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(pod.brokerSeen(), 0);
    const [call] = pod.calls();
    assert.ok(call);
    assert.equal(call.payload, "text from stdin");
    const tail = call.argv.slice(call.argv.indexOf("--") + 1);
    assert.equal(tail[0], "acpx");
    assert.equal(
      tail[tail.length - 1],
      call.argv[call.argv.indexOf("--payload") + 1],
      "the argument names the payload file",
    );
    // Implicit piped stdin, no text, no file.
    const implicit = await cli(
      ["claude", "prompt", "--session-id", SESSION],
      pod.env,
      "implicit text",
    );
    assert.equal(implicit.code, 0, implicit.stderr);
    assert.equal(pod.calls()[1]?.payload, "implicit text");
    // The payload files are gone once the calls returned.
    assert.deepEqual(fs.readdirSync(path.join(pod.home, ".acpx", "routed")), []);
  } finally {
    await pod.closeAll();
  }
});

test("CLI pod mode: an API server that does not answer → admission_busy (exit 75), the broker is NOT asked, nothing is sent", async () => {
  const pod = await podFixture({
    api: { faults: [{ mode: "status", status: 500 }] },
    broker: { default: { final: READY } },
  });
  try {
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], pod.env);
    assert.equal(result.code, 75);
    assert.match(
      result.stderr.split("\n")[0] ?? "",
      /^acpx: REFUSED reason=admission_busy nothing_started=true protocol=1 /,
    );
    assert.equal(pod.brokerSeen(), 0);
    assert.equal(pod.calls().length, 0);
  } finally {
    await pod.closeAll();
  }
});

test("CLI pod mode: the pod is not ready within the wake bound → the first stderr line is the pod_starting token, exit 75", async () => {
  const pod = await podFixture({
    api: {},
    broker: { default: { steps: ["pulling"], hang: true } },
  });
  try {
    // The wake bound is 20 s in production; the test seam shortens it for the stalled broker.
    const env = { ...pod.env, ACPX_TEST_WAKE_BOUND_MS: "400" };
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], env);
    assert.equal(result.code, 75);
    assert.equal(
      result.stderr.split("\n")[0],
      `acpx: REFUSED reason=pod_starting nothing_started=true protocol=1 retry_after_s=15 phase=pulling wake=${SESSION}`,
    );
    assert.equal(pod.calls().length, 0);
  } finally {
    await pod.closeAll();
  }
});

test("CLI pod mode: owner-if-pod with a pod goes to it (cancel); with NO pod it runs LOCALLY and its exit code and output are the local command's", async () => {
  const withPod = await podFixture({
    api: { pods: [readyPod()] },
    stub: { exit: 0, stdout: "cancelled-in-pod\n" },
  });
  try {
    const routed = await cli(["cancel", "--session-id", SESSION], withPod.env);
    assert.equal(routed.code, 0, routed.stderr);
    assert.equal(routed.stdout, "cancelled-in-pod\n");
    const cancelCall = withPod.calls()[0];
    assert.ok(cancelCall);
    assert.deepEqual(cancelCall.argv.slice(cancelCall.argv.indexOf("--") + 1), [
      "acpx",
      "cancel",
      "--session-id",
      SESSION,
    ]);
    assert.equal(withPod.brokerSeen(), 0, "owner-if-pod never asks the broker");
  } finally {
    await withPod.closeAll();
  }
  const noPod = await podFixture({
    api: {},
    stub: { exit: 9, stdout: "must-not-run\n" },
  });
  try {
    const local = await cli(["cancel", "--session-id", SESSION], noPod.env);
    assert.equal(noPod.calls().length, 0, "nothing was sent to a pod");
    assert.equal(noPod.brokerSeen(), 0);
    // The reference: the same command with pod mode off, in an identical home.
    const off = { ...noPod.env };
    delete off.ACPX_OWNER_PLACEMENT;
    const reference = await cli(["cancel", "--session-id", SESSION], off);
    assert.equal(local.code, reference.code);
    assert.equal(local.stdout, reference.stdout);
  } finally {
    await noPod.closeAll();
  }
});

test("CLI pod mode: a session acpx cannot resolve → `ROUTED outcome=not_run reason=target_unresolved`, exit 1, nothing asked", async () => {
  const pod = await podFixture({ api: {}, broker: { default: { final: READY } } });
  try {
    const result = await cli(
      ["claude", "prompt", "--session-id", "00000000-0000-4000-8000-00000000dead", "hi"],
      pod.env,
    );
    assert.equal(result.code, 1);
    assert.match(
      result.stderr.split("\n")[0] ?? "",
      /^acpx: ROUTED outcome=not_run reason=target_unresolved call_id=\S+$/,
    );
    assert.equal(pod.brokerSeen(), 0);
    assert.equal(pod.calls().length, 0);
  } finally {
    await pod.closeAll();
  }
});

test("A-39 CLI pod mode: a REAL claude-pty record's prompt gives ROUTED not_run harness_unsupported (exit 1); the broker sees zero requests, nothing reaches a pod", async () => {
  const pod = await podFixture({
    command: "node /opt/claude-pty-acp/dist/index.js",
    api: {},
    broker: { default: { steps: ["scheduling"], final: READY } },
    stub: { exit: 0, stdout: "must-not-run\n" },
  });
  try {
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], pod.env);
    assert.equal(result.code, 1, result.stderr);
    assert.match(
      result.stderr.split("\n")[0] ?? "",
      /^acpx: ROUTED outcome=not_run reason=harness_unsupported call_id=\S+$/,
    );
    assert.equal(pod.brokerSeen(), 0, "no broker request");
    assert.equal(pod.brokerBodies().length, 0, "not even a POST");
    assert.equal(pod.calls().length, 0);
    assert.equal(result.stdout.includes("must-not-run"), false);
  } finally {
    await pod.closeAll();
  }
});

test("A-39 CLI pod mode, the controls in the same rig: claude, codex and pi records still route — the broker is asked once and the call reaches the pod", async () => {
  for (const command of [
    CLAUDE,
    "node /opt/codex-acp/dist/index.js",
    "node /opt/pi-acp/dist/index.js",
  ]) {
    const pod = await podFixture({
      command,
      api: {},
      // The kit's home cap is the real broker's default, 0: a home-placed wake (Codex, and Pi before P1 —
      // A-45) is `home_full` unless the box has a home cap. A rollout fact, named in brick 557fb3e7's report.
      broker: { default: { steps: ["scheduling"], final: READY }, status: { home: { cap: 5 } } },
      stub: { exit: 0, stdout: "queued\n" },
    });
    try {
      const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], pod.env);
      assert.equal(result.code, 0, `${command}: ${result.stderr}`);
      assert.equal(result.stdout, "queued\n", command);
      assert.equal(pod.brokerSeen(), 1, command);
      assert.equal(pod.calls().length, 1, command);
    } finally {
      await pod.closeAll();
    }
  }
});

test("A-39 off pod mode: a claude-pty record behaves exactly as today — no harness refusal, no broker, the local path runs", async () => {
  const pod = await podFixture({
    command: "node /opt/claude-pty-acp/dist/index.js",
    api: {},
    broker: { default: { final: READY } },
  });
  try {
    const off = { ...pod.env };
    delete off.ACPX_OWNER_PLACEMENT;
    // `cancel` is local without a pod: it answers from the record and never mentions the harness.
    const result = await cli(["cancel", "--session-id", SESSION], off);
    assert.equal(result.stderr.includes("harness_unsupported"), false, result.stderr);
    assert.equal(result.stderr.includes("ROUTED"), false, result.stderr);
    assert.equal(pod.brokerSeen(), 0);
    assert.equal(pod.calls().length, 0);
  } finally {
    await pod.closeAll();
  }
});

test("A-45 rows 45.1/45.2 (CLI, pod mode): the wake of a Codex session posts `placement: home`, a Claude session `auto`, a Pi session `home` before P1 and `auto` with P1's fact", async () => {
  const wake = async (command: string, extra: NodeJS.ProcessEnv = {}) => {
    const pod = await podFixture({
      command,
      api: {},
      // The kit's home cap is the real broker's default, 0: a home-placed wake (Codex, and Pi before P1 —
      // A-45) is `home_full` unless the box has a home cap. A rollout fact, named in brick 557fb3e7's report.
      broker: { default: { steps: ["scheduling"], final: READY }, status: { home: { cap: 5 } } },
      stub: { exit: 0, stdout: "queued\n" },
    });
    try {
      const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], {
        ...pod.env,
        ...extra,
      });
      assert.equal(result.code, 0, `${command}: ${result.stderr}`);
      const [body, ...rest] = pod.brokerBodies();
      assert.equal(rest.length, 0, command);
      return body?.placement;
    } finally {
      await pod.closeAll();
    }
  };
  assert.equal(await wake("node /opt/codex-acp/dist/index.js"), "home", "45.1");
  assert.equal(await wake(CLAUDE), "auto", "45.1 control");
  assert.equal(await wake("node /opt/pi-acp/dist/index.js"), "home", "45.2 before P1");
  assert.equal(
    await wake("node /opt/pi-acp/dist/index.js", { ACPX_TEST_P1_ON_BOX: "1" }),
    "auto",
    "45.2 with P1's fact",
  );
  assert.equal(
    await wake("node /opt/codex-acp/dist/index.js", { ACPX_TEST_P1_ON_BOX: "1" }),
    "home",
  );
});

test("seams: the release directory and payload directory seams are honoured only under node --test", async () => {
  const pod = await podFixture({ api: {}, broker: { default: { final: READY } } });
  try {
    const env = { ...pod.env };
    delete env.NODE_TEST_CONTEXT;
    // Without NODE_TEST_CONTEXT the stub transport, broker address and API address are all ignored:
    // acpx reads the production sources, which do not exist here, so nothing reaches the stub.
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], env);
    assert.notEqual(result.code, 0);
    assert.equal(pod.calls().length, 0);
    assert.equal(pod.brokerSeen(), 0);
  } finally {
    await pod.closeAll();
  }
});

test("CLI pod mode: the failure keeps the command's output mode — json: error object on stdout AND the ROUTED line first on stderr; --json-strict: stderr empty", async () => {
  const pod = await podFixture({ api: {} });
  try {
    const target = ["--session-id", "00000000-0000-4000-8000-00000000dead"];
    const json = await cli(["--format", "json", "claude", "prompt", ...target, "hi"], pod.env);
    assert.equal(json.code, 1);
    assert.match(
      json.stderr.split("\n")[0] ?? "",
      /^acpx: ROUTED outcome=not_run reason=target_unresolved call_id=\S+$/,
    );
    assert.ok(
      JSON.parse(json.stdout.trim().split("\n")[0] ?? "{}").error,
      "an error object on stdout",
    );
    const strict = await cli(
      ["--format", "json", "--json-strict", "claude", "prompt", ...target, "hi"],
      pod.env,
    );
    assert.equal(strict.code, 1);
    assert.equal(strict.stderr, "");
    assert.ok(JSON.parse(strict.stdout.trim().split("\n")[0] ?? "{}").error);
  } finally {
    await pod.closeAll();
  }
});

// ───────────────────────── G-2: routed_twice ─────────────────────────

test("routed_twice (A-8): a command that arrives ROUTED (ACPX_ROUTED=1) is never routed again — refused before anything is resolved or run, by the helper block A3 shares", async () => {
  const argv = ["claude", "prompt", "--session-id", SESSION, "hello"];
  for (const branch of ["routed-ensure", "routed-if-pod"] as const) {
    const twice = harness({ env: { PATH: "/usr/bin", ACPX_ROUTED: "1" } });
    const lines: string[] = [];
    const exit = await routedBranchHandlers(twice.deps)[branch](decisionFor(argv), ctx(lines));
    assert.equal(exit, 2, "exit 2, like unclassified_command");
    assert.equal(lines[0], "acpx: REFUSED reason=routed_twice");
    assert.equal(lines.length, 2, "both lines in text mode");
    assert.equal(twice.runs.length, 0);
    assert.equal(twice.stdinReads, 0);
  }
  // ONE helper: the lines are exactly the ones A3's pass-through prints.
  assert.deepEqual(ROUTED_TWICE_REFUSAL.lines[0], "acpx: REFUSED reason=routed_twice");
  assert.equal(
    refuseRoutedTwice(
      "json",
      () => undefined,
      () => undefined,
    ),
    2,
  );
  const jsonLines: string[] = [];
  refuseRoutedTwice(
    "json",
    (line) => jsonLines.push(line),
    () => undefined,
  );
  assert.deepEqual(jsonLines, [ROUTED_TWICE_REFUSAL.lines[0]], "json: line 1 only");
  // The negative: the same command WITHOUT the marker is routed as usual (and ACPX_ROUTED=0 is no marker).
  for (const env of [{ PATH: "/usr/bin" }, { PATH: "/usr/bin", ACPX_ROUTED: "0" }]) {
    const normal = harness({ env });
    await routedBranchHandlers(normal.deps)["routed-ensure"](decisionFor(argv), ctx());
    assert.equal(normal.runs.length, 1, JSON.stringify(env));
  }
});

test("CLI pod mode: ACPX_ROUTED=1 → `acpx: REFUSED reason=routed_twice` first line, exit 2, nothing asked, nothing sent", async () => {
  const pod = await podFixture({
    api: { pods: [readyPod()] },
    broker: { default: { final: READY } },
  });
  try {
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], {
      ...pod.env,
      ACPX_ROUTED: "1",
    });
    assert.equal(result.code, 2);
    assert.equal(result.stderr.split("\n")[0], "acpx: REFUSED reason=routed_twice");
    assert.equal(pod.brokerSeen(), 0);
    assert.equal(pod.calls().length, 0);
    // Control: without the marker the same command is routed.
    const routed = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], pod.env);
    assert.equal(routed.code, 0, routed.stderr);
    assert.equal(pod.calls().length, 1);
  } finally {
    await pod.closeAll();
  }
});

test("C4 request: sessionUrl (the target's URL on the box's base URL) is sent; `seat` and `sessionId` too", async () => {
  const pod = await podFixture({
    api: {},
    broker: { default: { steps: ["scheduling"], final: READY } },
    stub: { exit: 0 },
  });
  try {
    const env = { ...pod.env, ACPX_UI_BASE_URL: "https://atrium.test.invalid" };
    const result = await cli(["claude", "prompt", "--session-id", SESSION, "hello"], env);
    assert.equal(result.code, 0, result.stderr);
    const body = pod.brokerBodies()[0];
    assert.equal(body?.sessionUrl, `https://atrium.test.invalid/?session=${SESSION}`);
    assert.equal(body?.sessionId, SESSION);
  } finally {
    await pod.closeAll();
  }
});

// ───────────────────────── G-1: caller identity (C2) ─────────────────────────

const IDENTITY_ENV = {
  ACPX_SESSION_URL: "https://h/?session=caller-s",
  ACPX_SEAT_URL: "https://h/?seat=caller-t",
  ACPX_SESSION_RECORD_ID: "caller-record",
  ACPX_PARENT_SESSION_URL: "https://h/?session=parent-s",
  ACPX_PARENT_SEAT_URL: "https://h/?seat=parent-t",
};

test("caller identity (C2): handed to the call exactly when the environment carries it (an agent caused the call through the pass-through) — and only those five names", async () => {
  const argv = ["claude", "prompt", "--session-id", SESSION, "hello"];
  const agent = harness({
    env: { PATH: "/usr/bin", ...IDENTITY_ENV, ANTHROPIC_API_KEY: "k", ACPX_SOMETHING_ELSE: "x" },
  });
  await routedBranchHandlers(agent.deps)["routed-ensure"](decisionFor(argv), ctx());
  assert.deepEqual(agent.runs[0]?.callerIdentity, IDENTITY_ENV);
  // Negative: no identity in the environment (a person, a delivery atrium spawned) → none is handed over.
  const person = harness({ env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k" } });
  await routedBranchHandlers(person.deps)["routed-ensure"](decisionFor(argv), ctx());
  assert.deepEqual(person.runs[0]?.callerIdentity, {});
  // Empty values are no identity.
  const empty = harness({ env: { PATH: "/usr/bin", ACPX_SESSION_URL: "  ", ACPX_SEAT_URL: "" } });
  await routedBranchHandlers(empty.deps)["routed-if-pod"](decisionFor(argv), ctx());
  assert.deepEqual(empty.runs[0]?.callerIdentity, {});
});

test("CLI pod mode, identity each way: an agent-caused call (identity in the environment) carries it into the pod; a call without it carries none", async () => {
  const pod = await podFixture({ api: { pods: [readyPod()] }, stub: { exit: 0 } });
  try {
    const withIdentity = await cli(["cancel", "--session-id", SESSION], {
      ...pod.env,
      ...IDENTITY_ENV,
      ANTHROPIC_API_KEY: "must-not-travel",
    });
    assert.equal(withIdentity.code, 0, withIdentity.stderr);
    const first = pod.calls()[0];
    assert.ok(first);
    for (const [name, value] of Object.entries(IDENTITY_ENV)) {
      assert.equal(first.env[name], value, name);
    }
    assert.equal(
      "ANTHROPIC_API_KEY" in first.env,
      false,
      "nothing else of the environment travels",
    );
    const without = await cli(["cancel", "--session-id", SESSION], pod.env);
    assert.equal(without.code, 0, without.stderr);
    const second = pod.calls()[1];
    assert.ok(second);
    for (const name of Object.keys(IDENTITY_ENV)) {
      assert.equal(name in second.env, false, `${name} must not travel without an agent cause`);
    }
  } finally {
    await pod.closeAll();
  }
});

test("L-6: routed_twice honours the output mode like A1's refusals — text: both lines on stderr; json: the error object on stdout and line 1 on stderr; json-strict: stderr empty", async () => {
  const pod = await podFixture({ api: { pods: [readyPod()] } });
  try {
    const base = ["claude", "prompt", "--session-id", SESSION, "hello"];
    const env = { ...pod.env, ACPX_ROUTED: "1" };
    const text = await cli(base, env);
    assert.equal(text.code, 2);
    assert.equal(text.stdout, "");
    assert.equal(text.stderr.trim().split("\n").length, 2);
    for (const [flags, stderrLines] of [
      [["--format", "json"], 1],
      [["--format", "json", "--json-strict"], 0],
    ] as const) {
      const result = await cli([...flags, ...base], env);
      assert.equal(result.code, 2, flags.join(" "));
      const error = (
        JSON.parse(result.stdout.trim()) as {
          error: { code: number; data: Record<string, unknown> };
        }
      ).error;
      assert.equal(error.code, -32602);
      assert.equal(error.data.reason, "routed_twice");
      assert.equal(error.data.tokenLine, "acpx: REFUSED reason=routed_twice");
      const lines = result.stderr.trim() === "" ? [] : result.stderr.trim().split("\n");
      assert.equal(lines.length, stderrLines, flags.join(" "));
    }
    assert.equal(pod.calls().length, 0);
  } finally {
    await pod.closeAll();
  }
});

test("G-1 direct call: an agent calling directly on the control pod (identity in its own environment) sends the identity variables; a caller with none sends none", async () => {
  const pod = await podFixture({ api: { pods: [readyPod()] }, stub: { exit: 0 } });
  try {
    const direct = await cli(["claude", "prompt", "--session-id", SESSION, "hi"], {
      ...pod.env,
      ...IDENTITY_ENV,
    });
    assert.equal(direct.code, 0, direct.stderr);
    const sent = pod.calls()[0];
    assert.ok(sent);
    for (const [name, value] of Object.entries(IDENTITY_ENV)) {
      assert.equal(sent.env[name], value, name);
    }
    const none = await cli(["claude", "prompt", "--session-id", SESSION, "hi"], pod.env);
    assert.equal(none.code, 0, none.stderr);
    const second = pod.calls()[1];
    assert.ok(second);
    for (const name of Object.keys(IDENTITY_ENV)) {
      assert.equal(name in second.env, false, name);
    }
  } finally {
    await pod.closeAll();
  }
});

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
