import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { connectAndLoadSession } from "../src/runtime/engine/reconnect.js";
import type { SessionAcpxState, SessionRecord } from "../src/types.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import {
  type Fixture,
  makeBox,
  operations,
  readRecord,
  runCli,
  startStubAtrium,
} from "./umq-rig.js";

// brick a3e0ca0c — a record-only (pod-mode) create dropped a `mode`-mechanism `--reasoning-effort`.
//
// Measured live (TE of brick 9ced8148, RC-HINT): `acpx --model <id> --reasoning-effort low pi sessions new`
// in pod mode recorded `effort: low` with `desired_mode_id: null`, and the first start's wire was
// `initialize, session/new, set_model, prompt` — no `session/set_mode`, so the turn ran at pi's default.
// A live create applies the depth through the mode arm (`persistAndApplyRequestedEffort`), but a record-only
// create has no adapter, so nothing ever applied it; the first wake's preference replay restores only a
// `desired_mode_id`, which nothing had written.
//
// The guarantee pinned here: the FIRST WAKE of a record that never ran applies its recorded depth through the
// same mode arm a live create uses — AFTER the model (so the projection reads the pinned model's ladder), before
// the prompt — and records the outcome; a depth the ladder cannot serve is a recorded projection, never a failed
// wake. The depth is deliberately NOT written as a mode id at create: there is no ladder then, and the ordinary
// replay sends `set_mode` BEFORE `set_model`, where pi clamps to its default model's ladder (backlog e7651d5f).
//
// ⚠️ THE AGENT COMMANDS ARE THE REAL SHAPES. `node /opt/pi-acp/dist/index.js` (pi, live store sample in
// test/first-turn-model.test.ts) and `node /opt/claude-agent-acp/dist/index.js` (claude): the mechanism predicate
// (`depthMechanismForAgentCommand`) classifies on that shape, so a synthetic `"agent"` would stand aside in
// every row and pass in both directions. The CLI rows run the mock under a `pi-acp/` path segment for the same
// reason (the device of test/cli.test.ts `linkMockUnderPiAcpDir`).

const PI_COMMAND = "node /opt/pi-acp/dist/index.js";
const CLAUDE_COMMAND = "node /opt/claude-agent-acp/dist/index.js";

// ─── unit rows: connectAndLoadSession on a sleeping record, a stub adapter ─────────────────────────

/** pi-acp's `thought_level` select for a model whose ladder is `low … high` (no xhigh, no max). */
function thoughtLevel(currentValue: string, rungs: string[]): SessionConfigOption {
  return {
    type: "select",
    id: "thought_level",
    category: "thought_level",
    name: "Thinking",
    currentValue,
    options: rungs.map((value) => ({ value, name: `Thinking: ${value}` })),
  } as unknown as SessionConfigOption;
}

type StubOptions = {
  /** The ladder the adapter advertises once the pinned model is set. */
  ladder?: string[];
  /** Mode ids the adapter answers -32602 for. */
  rejectModes?: string[];
  /** Fail the connect AFTER the depth was applied (the advertisement read that follows it). */
  failAfterDepth?: boolean;
};

const advertisedModels = () => ({
  currentModelId: "openrouter/default-model",
  availableModels: [
    { modelId: "openrouter/default-model", name: "default" },
    { modelId: "openrouter/pinned-model", name: "pinned" },
  ],
});

function stubClient(calls: string[], options: StubOptions = {}) {
  const ladder = options.ladder ?? ["off", "minimal", "low", "medium", "high"];
  let modelSet = false;
  let reads = 0;
  return {
    hasReusableSession: () => false,
    start: async () => {
      calls.push("start");
    },
    markAdvertisement: () => 0,
    advertisedConfigOptionsSince: () => {
      reads += 1;
      if (options.failAfterDepth && reads > 1) {
        throw new Error("adapter went away after the depth was applied");
      }
      // Before the model: pi's DEFAULT model's ladder (off..high). After: the pinned model's.
      return [
        thoughtLevel("high", modelSet ? ladder : ["off", "minimal", "low", "medium", "high"]),
      ];
    },
    getAgentLifecycleSnapshot: () => ({ running: true }),
    supportsLoadSession: () => true,
    supportsResumeSession: () => true,
    resumeSession: async () => {
      calls.push("session/resume");
      return { sessionId: "resumed-acp-session", models: advertisedModels() };
    },
    loadSessionWithOptions: async () => {
      calls.push("session/load");
      return { agentSessionId: undefined };
    },
    createSession: async () => {
      calls.push("session/new");
      return {
        sessionId: "fresh-acp-session",
        agentSessionId: "fresh-agent-session",
        models: advertisedModels(),
      };
    },
    setSessionMode: async (_sessionId: string, modeId: string) => {
      calls.push(`mode=${modeId}`);
      if (options.rejectModes?.includes(modeId)) {
        throw new Error(`-32602 Unknown modeId: ${modeId}`);
      }
    },
    setSessionModel: async (_sessionId: string, modelId: string) => {
      calls.push(`model=${modelId}`);
      modelSet = true;
    },
    setSessionConfigOption: async (_sessionId: string, configId: string, value: string) => {
      calls.push(`config:${configId}=${value}`);
      return { configOptions: [] };
    },
  };
}

const controller = {
  hasActivePrompt: () => false,
  requestCancelActivePrompt: async () => false,
  setSessionMode: async () => {},
  setSessionModel: async () => {},
  setSessionConfigOption: async () => ({ configOptions: [] }),
};

/** A record as a record-only create writes it: never ran, model + effort pinned, no mode id. */
function sleepingRecord(
  agentCommand: string,
  effort: string,
  extra: Partial<SessionAcpxState> = {},
): SessionRecord {
  return makeSessionRecord(
    {
      acpxRecordId: "first-wake-depth",
      acpSessionId: "",
      agentCommand,
      cwd: process.cwd(),
      acpx: {
        sleeping: { since: "2026-11-30T10:00:00.000Z", plan: 1 },
        session_options: { model: "openrouter/pinned-model", effort },
        desired_config_options: { effort },
        ...extra,
      },
    },
    { defaultAcpx: false },
  );
}

async function wake(record: SessionRecord, calls: string[], options: StubOptions = {}) {
  await connectAndLoadSession({
    client: stubClient(calls, options) as never,
    record,
    timeoutMs: 1_000,
    activeController: controller,
  });
}

test("a3e0 U1: pi, record-only create, first wake — set_model, THEN set_mode{requested}, desired_mode_id written, outcome exact", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "low");
  await wake(record, calls);
  assert.deepEqual(calls, ["start", "session/new", "model=openrouter/pinned-model", "mode=low"]);
  assert.equal(record.acpx?.desired_mode_id, "low", "the replayable mode id is written");
  assert.equal(record.acpx?.desired_config_options?.effort, "low");
  assert.deepEqual(record.acpx?.depth_projection, {
    requested: "low",
    outcome: "exact",
    served: "low",
  });
  assert.equal(record.acpx?.sleeping, undefined, "the wake completed");
});

test("a3e0 U2: an effort ABOVE the pinned model's ladder projects onto THAT ladder (applied after the model) — the wake succeeds, the outcome says so", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "max");
  // The pinned model tops out at `medium`; pi's default model would have offered `high`.
  await wake(record, calls, { ladder: ["off", "low", "medium"] });
  assert.deepEqual(calls, ["start", "session/new", "model=openrouter/pinned-model", "mode=medium"]);
  assert.equal(record.acpx?.desired_mode_id, "medium");
  assert.equal(record.acpx?.depth_projection?.requested, "max");
  assert.equal(record.acpx?.depth_projection?.served, "medium");
  assert.notEqual(record.acpx?.depth_projection?.outcome, "exact", "a moved request is not exact");
  assert.equal(record.acpx?.sleeping, undefined);
});

test("a3e0 U3: an effort outside every ladder (`bogus`) — nothing is sent, the wake succeeds, the outcome is recorded unavailable", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "bogus");
  await wake(record, calls);
  assert.deepEqual(calls, ["start", "session/new", "model=openrouter/pinned-model"]);
  assert.equal(record.acpx?.desired_mode_id, undefined, "no mode id for a request nothing served");
  assert.equal(record.acpx?.depth_projection?.outcome, "unavailable");
  assert.equal(record.acpx?.depth_projection?.requested, "bogus");
  assert.equal(record.acpx?.sleeping, undefined);
});

test("a3e0 U4: the adapter REJECTS the projected mode — the wake still succeeds; the rejection is the recorded outcome, no mode id", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "low");
  await wake(record, calls, { rejectModes: ["low"] });
  assert.deepEqual(calls, ["start", "session/new", "model=openrouter/pinned-model", "mode=low"]);
  assert.equal(record.acpx?.desired_mode_id, undefined);
  assert.equal(record.acpx?.depth_projection?.outcome, "unavailable");
  assert.match(String(record.acpx?.depth_projection?.reason), /Unknown modeId: low/u);
  assert.equal(record.acpx?.sleeping, undefined);
});

test("a3e0 U5: a first wake that FAILS after the depth was applied leaves desired_mode_id unwritten — the record is still sleeping, its acpx byte for byte", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "low");
  const before = JSON.stringify(record.acpx);
  await assert.rejects(wake(record, calls, { failAfterDepth: true }), (error: unknown) => {
    assert.equal((error as { detailCode?: string }).detailCode, "SESSION_MATERIALISATION_FAILED");
    return true;
  });
  assert.ok(
    calls.includes("mode=low"),
    `the depth WAS applied before the failure: ${calls.join(",")}`,
  );
  assert.equal(record.acpx?.desired_mode_id, undefined);
  assert.equal(JSON.stringify(record.acpx), before, "the failed wake rolled the record back");
  assert.equal(record.acpSessionId, "");
});

test("a3e0 U6 (claude control): a config-option harness's first wake is unchanged — effort replayed as set_config_option, no set_mode, no mode id", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(CLAUDE_COMMAND, "high");
  await wake(record, calls);
  assert.ok(calls.includes("config:effort=high"), calls.join(","));
  assert.equal(calls.filter((call) => call.startsWith("mode=")).length, 0, calls.join(","));
  assert.equal(record.acpx?.desired_mode_id, undefined);
  assert.equal(record.acpx?.depth_projection, undefined, "claude records no depth projection");
});

test("a3e0 U7: a sleeping pi record that ALREADY carries desired_mode_id gets exactly ONE set_mode (the replay) — never a second", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "low", { desired_mode_id: "low" });
  await wake(record, calls);
  assert.equal(calls.filter((call) => call.startsWith("mode=")).length, 1, calls.join(","));
});

test("a3e0 U8 (scope): an ORDINARY reconnect of a pi record with an effort but no mode id adds no set_mode — the apply belongs to the first wake only", async () => {
  const calls: string[] = [];
  const record = sleepingRecord(PI_COMMAND, "low");
  delete record.acpx?.sleeping;
  record.acpSessionId = "ran-before";
  await wake(record, calls);
  assert.equal(calls.filter((call) => call.startsWith("mode=")).length, 0, calls.join(","));
});

// ─── CLI rows: a real record-only (pod-mode) create, then the real first start ───────────────────

/** Pod mode through A1's seams, as test/pod-create-plan.test.ts: no pod file ⇒ a RECORD-ONLY create. */
function pod(f: Fixture, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  return {
    ...env,
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
  };
}

/** The rig's mock, launched from a `…/pi-acp/…` path so acpx classifies it as pi, advertising a ladder. */
function piAgent(f: Fixture): string {
  const wrapper = path.join(f.root, "agent.mjs");
  const dir = path.join(f.root, "pi-acp");
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, "agent.mjs");
  fs.symlinkSync(wrapper, link);
  const command = f.agent.replace(JSON.stringify(wrapper), JSON.stringify(link));
  assert.notEqual(command, f.agent, "the wrapper path was not found in the rig's agent command");
  return `${command} --advertise-config-options --push-config-on-set-model --log-mode-ops`;
}

const cliBase = (f: Fixture, agent: string, global: string[] = []): string[] => [
  "--agent",
  agent,
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
  ...global,
];

type DepthRecord = {
  acp_session_id: string;
  acpx: {
    sleeping?: unknown;
    desired_mode_id?: string;
    desired_config_options?: Record<string, string>;
    depth_projection?: { requested: string; outcome: string; served?: string };
  };
};

async function podCreate(f: Fixture, agent: string, effort: string): Promise<string> {
  const stub = await startStubAtrium(() => ({
    status: 202,
    body: { delivery_id: "d-1", to: "x", status: "queued" },
  }));
  try {
    const run = await runCli(
      [
        ...cliBase(f, agent, ["--model", "smart-model", "--reasoning-effort", effort]),
        "sessions",
        "new",
      ],
      pod(f, { ...f.env, ACPX_UI_INTERNAL_URL: stub.url }),
      f.root,
    );
    assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
    const created = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as {
      acpxRecordId: string;
      acpxSessionId: string;
    };
    assert.equal(created.acpxSessionId, "", "record-only: nothing started");
    assert.deepEqual(operations(f), [], "the create sent no ACP operation");
    return created.acpxRecordId;
  } finally {
    await stub.close();
  }
}

async function firstStart(f: Fixture, agent: string, id: string) {
  const run = await runCli(
    [...cliBase(f, agent), "prompt", "--session-id", id, "hello"],
    f.env,
    f.root,
  );
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  const ops = operations(f).map((op) =>
    op.method === "session/set_mode" ? `session/set_mode:${String(op.modeId)}` : String(op.method),
  );
  return { ops, record: readRecord(f, id) as DepthRecord };
}

test("a3e0 C1: pi in POD MODE — record-only create with --reasoning-effort low, then the first start: session/new, set_model, set_mode{low}, prompt; the mode id survives the real turn", async () => {
  const f = makeBox({ requestMib: 4000 });
  const agent = piAgent(f);
  const id = await podCreate(f, agent, "low");
  const created = readRecord(f, id) as DepthRecord;
  assert.equal(
    created.acpx.desired_config_options?.effort,
    "low",
    "the create recorded the request",
  );
  assert.equal(created.acpx.desired_mode_id, undefined, "no mode id at create (no ladder there)");

  const { ops, record } = await firstStart(f, agent, id);
  const newAt = ops.indexOf("session/new");
  const modelAt = ops.indexOf("session/set_model");
  const modeAt = ops.indexOf("session/set_mode:low");
  const promptAt = ops.indexOf("session/prompt");
  assert.ok(newAt >= 0 && modelAt > newAt, ops.join(","));
  assert.ok(modeAt > modelAt, `set_mode follows set_model: ${ops.join(",")}`);
  assert.ok(promptAt > modeAt, `set_mode precedes the prompt: ${ops.join(",")}`);
  assert.equal(ops.filter((op) => op.startsWith("session/set_mode:")).length, 1, ops.join(","));
  // Read AFTER the turn: `cloneSessionAcpxState` re-bases record.acpx on the turn path.
  assert.equal(record.acpx.sleeping, undefined);
  assert.notEqual(record.acp_session_id, "");
  assert.equal(record.acpx.desired_mode_id, "low", "survives the real turn");
  assert.equal(record.acpx.depth_projection?.outcome, "exact");
});

test("a3e0 C2: pi in POD MODE — an effort that is no depth at all (`bogus`) is refused at create, as before this lane: exit 2, no record", async () => {
  const f = makeBox({ requestMib: 4000 });
  const agent = piAgent(f);
  const before = fs.readdirSync(path.join(f.root, ".acpx", "sessions")).toSorted();
  const run = await runCli(
    [
      ...cliBase(f, agent, ["--model", "smart-model", "--reasoning-effort", "bogus"]),
      "sessions",
      "new",
    ],
    pod(f, f.env),
    f.root,
  );
  assert.equal(run.code, 2, `${run.stderr}\n${run.stdout}`);
  assert.match(`${run.stderr}${run.stdout}`, /Invalid reasoning effort "bogus"/u);
  assert.deepEqual(fs.readdirSync(path.join(f.root, ".acpx", "sessions")).toSorted(), before);
  assert.deepEqual(operations(f), []);
});

test("a3e0 C3: pi in POD MODE — `max` above the advertised ladder (low..xhigh): projected onto it, set before the prompt, recorded as moved", async () => {
  const f = makeBox({ requestMib: 4000 });
  const agent = piAgent(f);
  const id = await podCreate(f, agent, "max");
  const { ops, record } = await firstStart(f, agent, id);
  const mode = ops.find((op) => op.startsWith("session/set_mode:"));
  assert.equal(mode, "session/set_mode:xhigh", ops.join(","));
  assert.ok(ops.indexOf(mode) < ops.indexOf("session/prompt"), ops.join(","));
  assert.equal(record.acpx.desired_mode_id, "xhigh");
  assert.equal(record.acpx.depth_projection?.requested, "max");
  assert.notEqual(record.acpx.depth_projection?.outcome, "exact");
});

test("a3e0 C4 (non-pod live create, control): exactly ONE set_mode at create; the first turn adds at most the ordinary reconnect replay — never a second, first-wake apply", async () => {
  const f = makeBox({ requestMib: 4000 });
  const agent = piAgent(f);
  const run = await runCli(
    [
      ...cliBase(f, agent, ["--model", "smart-model", "--reasoning-effort", "low"]),
      "sessions",
      "new",
    ],
    f.env,
    f.root,
  );
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  const id = (JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { acpxRecordId: string })
    .acpxRecordId;
  const atCreate = readRecord(f, id) as DepthRecord;
  assert.equal(atCreate.acpx.sleeping, undefined, "a live create, not a sleeping one");
  assert.equal(atCreate.acpx.desired_mode_id, "low");
  const createModes = operations(f).filter((op) => op.method === "session/set_mode");
  assert.deepEqual(
    createModes.map((op) => op.modeId),
    ["low"],
    "the live create sent exactly one set_mode",
  );
  const { ops } = await firstStart(f, agent, id);
  const turnModes =
    ops.filter((op) => op.startsWith("session/set_mode:")).length - createModes.length;
  // A respawned adapter replays desired_mode_id once (the ordinary reconnect, unchanged by this lane);
  // the first-wake apply must never add a second.
  assert.ok(turnModes <= 1, `the first turn sent ${turnModes} set_mode: ${ops.join(",")}`);
});
