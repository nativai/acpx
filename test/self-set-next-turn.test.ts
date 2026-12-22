// brick e18c10a3 — an agent sets its OWN model and thinking depth: `acpx <agent> set model` /
// `set effort` issued while the session's turn runs are accepted for the NEXT turn.
//
// An agent acts only inside its own turn, so the old turn-in-flight refusal meant it could never
// set itself. Mid-turn the setters now write the record exactly as the idle path does, send the
// owner NOTHING (never inside the turn), and report `pending`; the owner's pre-turn rebind (brick
// 6e27669f) serves the value from the next turn on.
//
//   SS1/SS2  accepted mid-turn, pending, record written — and NO set request reached the owner (a)
//   SS3/SS4  an invalid value mid-turn is still refused, nothing written (b)
//   SS5      `set mode` mid-turn on the path the CLI takes: NOT taken by the next-turn arm (no
//            `pending`); it stays the pre-existing live apply, which this item does not change
//   SS6      the record cannot vouch (unclassified adapter) → the refusal stays, with the reason
//   C1       the sets survive a REAL turn's own record writes (runQueuedTask) (c)
//   S1       `served` describes the turn by the pins it STARTED under; the next turn by the new ones
//   F1       the turn-end floor check judges the turn by the pins it STARTED under
//   L1       model then effort in one turn: the stale snapshot falls back to the model's ladder
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import type { QueueTask } from "../src/cli/queue/ipc.js";
import { isProcessAlive, readQueueOwnerProcessIdentity } from "../src/cli/queue/lease-store.js";
import { runQueuedTask } from "../src/cli/session/runtime.js";
import { setSessionConfigOption, setSessionModel } from "../src/cli/session/session-control.js";
import {
  activeTranscriptConfigDir,
  transcriptCwdHash,
} from "../src/config/subscription-transcript.js";
import { buildCatalogue } from "../src/models/catalogue.js";
import { textPrompt } from "../src/prompt-content.js";
import { setDesiredConfigOption } from "../src/session/mode-preference.js";
import { enforceModelFloorPostServe } from "../src/session/model-floor-enforce.js";
import { turnStartPins } from "../src/session/model-floor.js";
import { resolveSessionRecord, writeSessionRecord } from "../src/session/persistence.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { nextTurnConfigOptionVerdict, writeModelPin } from "../src/session/record-only-set.js";
import type { SessionAcpxState, SessionRecord } from "../src/types.js";
import {
  CLAUDE_AGENT_COMMAND,
  MAIN_PROMPT_TEXT,
  createDeferred,
  makePathologicalClient,
} from "./pathological-adapter-helpers.js";
import {
  closeServer,
  createSingleRequestServer,
  listenServer,
  queuePaths,
  startKeeperProcess,
  stopProcess,
  withTempHome,
  writeQueueOwnerLock,
} from "./queue-test-helpers.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";

type OwnerRequest = { type: string; requestId: string };

function select(id: string, category: string, currentValue: string, values: readonly string[]) {
  return {
    id,
    name: id,
    category,
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  } as SessionConfigOption;
}

const EFFORTS = ["default", "low", "medium", "high", "xhigh", "max"];
const CLAUDE_MODELS = ["default", "opus", "fable", "sonnet", "haiku"];

/** A real-shaped claude record (record-only-set.test.ts, c8a61971) on `model`, snapshot naming it. */
function claudeAcpx(model = "haiku"): SessionAcpxState {
  return {
    current_model_id: model,
    available_models: CLAUDE_MODELS,
    session_options: { model, effort: "high" },
    desired_config_options: { effort: "high" },
    config_options: [
      select("mode", "mode", "default", ["default", "plan"]),
      select("model", "model", model, CLAUDE_MODELS),
      select("effort", "thought_level", "high", EFFORTS),
    ],
  };
}

function claudeRecord(id: string, cwd: string, acpx: SessionAcpxState, agentCommand?: string) {
  return makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `${id}-acp`,
    agentCommand: agentCommand ?? CLAUDE_AGENT_COMMAND,
    cwd,
    acpx,
  });
}

async function seed(homeDir: string, record: SessionRecord): Promise<string> {
  const file = path.join(
    homeDir,
    ".acpx",
    "sessions",
    `${encodeURIComponent(record.acpxRecordId)}.json`,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(serializeSessionRecordForDisk(record), null, 2)}\n`);
  return file;
}

/** A live owner whose turn is IN FLIGHT; it records every request it is sent. */
async function plantBusyOwner(homeDir: string, sessionId: string) {
  const requests: OwnerRequest[] = [];
  const server = createSingleRequestServer((socket, request) => {
    requests.push(request as OwnerRequest);
    socket.write(`${JSON.stringify({ type: "accepted", requestId: request.requestId })}\n`);
    if (request.type === "query_active_turn") {
      socket.write(
        `${JSON.stringify({ type: "query_active_turn_result", requestId: request.requestId, active: true })}\n`,
      );
    } else if (request.type === "set_config_option") {
      socket.write(
        `${JSON.stringify({ type: "set_config_option_result", requestId: request.requestId, response: { configOptions: [] } })}\n`,
      );
    } else if (request.type === "set_model") {
      socket.write(
        `${JSON.stringify({ type: "set_model_result", requestId: request.requestId, modelId: "" })}\n`,
      );
    }
    socket.end();
  });
  const keeper = await startKeeperProcess();
  const { lockPath, socketPath } = queuePaths(homeDir, sessionId);
  await listenServer(server, socketPath);
  const processIdentity = keeper.pid ? await readQueueOwnerProcessIdentity(keeper.pid) : undefined;
  await writeQueueOwnerLock({ lockPath, pid: keeper.pid, sessionId, socketPath, processIdentity });
  return {
    requests,
    keeper,
    stop: async () => {
      await closeServer(server);
      stopProcess(keeper);
    },
  };
}

/** (a): nothing but the turn-state probe may reach a busy owner — no set is applied inside the turn. */
function assertOnlyProbed(requests: OwnerRequest[]): void {
  assert.ok(
    requests.length > 0,
    "the instrument saw no request at all — the owner was never asked",
  );
  assert.deepEqual(
    [...new Set(requests.map((request) => request.type))],
    ["query_active_turn"],
    `a set reached the owner inside its turn: ${JSON.stringify(requests)}`,
  );
}

test("SS1 (a): set model while the turn runs — accepted for the next turn, record written, owner sent nothing", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss1-model";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku")));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      const result = await setSessionModel({ sessionId: id, modelId: "opus", recycleOwner: true });
      assert.equal(result.pending, true);
      assert.equal(result.ownerRebind, "next-turn");
      assert.equal(result.ownerRestarted, false);
      assert.equal(result.validatedAgainst, "record");
      assertOnlyProbed(owner.requests);
      assert.equal(isProcessAlive(owner.keeper.pid), true, "the owner was stopped mid-turn");
      const onDisk = await resolveSessionRecord(id);
      assert.equal(onDisk.acpx?.session_options?.model, "opus");
      assert.equal(onDisk.acpx?.session_options?.model_source, "explicit");
      assert.equal(onDisk.acpx?.current_model_id, "opus");
    } finally {
      await owner.stop();
    }
  });
});

test("SS2 (a): set effort while the turn runs — accepted for the next turn, both slots written, owner sent nothing", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss2-effort";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku")));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      const result = await setSessionConfigOption({
        sessionId: id,
        configId: "effort",
        value: "xhigh",
        recycleOwner: true,
      });
      assert.equal(result.pending, true);
      assert.equal(result.ownerRebind, "next-turn");
      assert.equal(result.validatedAgainst, "record");
      assertOnlyProbed(owner.requests);
      const onDisk = await resolveSessionRecord(id);
      assert.equal(onDisk.acpx?.desired_config_options?.effort, "xhigh");
      assert.equal(onDisk.acpx?.session_options?.effort, "xhigh");
    } finally {
      await owner.stop();
    }
  });
});

test("SS3 (b): an unknown model mid-turn is still refused, and nothing is written", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss3-bad-model";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku")));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      await assert.rejects(
        async () =>
          await setSessionModel({ sessionId: id, modelId: "gpt-9-nope", recycleOwner: true }),
        (error: unknown) => error instanceof Error && error.name !== "AssertionError",
      );
      const onDisk = await resolveSessionRecord(id);
      assert.equal(onDisk.acpx?.session_options?.model, "haiku");
      assert.equal(
        owner.requests.some((request) => request.type === "set_model"),
        false,
        "an invalid model reached the owner",
      );
    } finally {
      await owner.stop();
    }
  });
});

test("SS4 (b): an effort the record does not advertise mid-turn is still refused, nothing written", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss4-bad-effort";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku")));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      await assert.rejects(
        async () =>
          await setSessionConfigOption({
            sessionId: id,
            configId: "effort",
            value: "ultra",
            recycleOwner: true,
          }),
        (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.name, "ConfigOptionTurnInFlightError");
          assert.equal((error as Error & { detailCode?: string }).detailCode, "TURN_IN_FLIGHT");
          assert.match(error.message, /value-not-advertised/);
          return true;
        },
      );
      const onDisk = await resolveSessionRecord(id);
      assert.equal(onDisk.acpx?.desired_config_options?.effort, "high");
      assertOnlyProbed(owner.requests);
    } finally {
      await owner.stop();
    }
  });
});

test("SS5: `set mode` mid-turn on the CLI's own path is not taken by the next-turn arm (pre-existing live apply, unchanged)", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss5-mode";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku")));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      // The exact call `handleSetConfigOption` makes for `set mode`: `recycleOwner` is false for
      // every non-depth option (`isDepthConfigOption`), so the turn-state probe never runs and the
      // set goes to the owner as before. Only the absence of the next-turn arm is this item's claim.
      const result = await setSessionConfigOption({
        sessionId: id,
        configId: "mode",
        value: "plan",
        recycleOwner: false,
      });
      assert.equal(result.pending, undefined, "mode was taken by the next-turn arm");
      assert.equal(result.validatedAgainst, "adapter");
      assert.deepEqual(
        owner.requests.map((request) => request.type),
        ["set_config_option"],
        "the CLI path for mode changed",
      );
    } finally {
      await owner.stop();
    }
  });
});

test("SS6: a record that cannot vouch (unclassified adapter) keeps the refusal and names why", async () => {
  await withTempHome(async (homeDir) => {
    const id = "ss6-unvouched";
    await seed(homeDir, claudeRecord(id, homeDir, claudeAcpx("haiku"), "agent"));
    const owner = await plantBusyOwner(homeDir, id);
    try {
      await assert.rejects(
        async () => await setSessionModel({ sessionId: id, modelId: "opus", recycleOwner: true }),
        (error: unknown) => {
          assert(error instanceof Error);
          assert.equal(error.name, "ModelTurnInFlightError");
          assert.match(error.message, /unclassified-adapter/);
          return true;
        },
      );
      assert.equal((await resolveSessionRecord(id)).acpx?.session_options?.model, "haiku");
    } finally {
      await owner.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// C1 (c) — the sets survive the running turn's own record writes. A REAL turn (runQueuedTask): the
// mid-turn arm's exact writes land while the prompt is in flight, then the turn checkpoints and
// finishes and writes its record back.
// ---------------------------------------------------------------------------------------------

function makeTask(requestId: string, text: string, messageId: string): QueueTask {
  return {
    requestId,
    messageId,
    message: text,
    prompt: textPrompt(text),
    permissionMode: "approve-all",
    timeoutMs: 10_000,
    waitForCompletion: true,
    enqueuedAt: Date.now(),
    send: () => {},
    close: () => {},
  } satisfies QueueTask;
}

test("C1 (c): model and effort set while a real turn runs survive that turn's own record writes", async () => {
  await withTempHome(async (homeDir) => {
    const record = claudeRecord("c1-turn", homeDir, claudeAcpx("haiku"));
    const file = await seed(homeDir, record);
    const control = makePathologicalClient({ acpSessionId: record.acpSessionId });
    const connected = createDeferred<void>();
    const run = runQueuedTask(
      record.acpxRecordId,
      [makeTask("req-main", MAIN_PROMPT_TEXT, "c1000000-0000-4000-8000-000000000000")],
      {
        sharedClient: control.client,
        onClientAvailable: () => connected.resolve(),
        suppressSdkConsoleErrors: true,
      },
    );
    await connected.promise;
    await control.mainPromptInFlight;

    // What acceptModelForNextTurn / acceptConfigOptionForNextTurn write, from their own load.
    const cliCopy = await resolveSessionRecord(record.acpxRecordId);
    writeModelPin(cliCopy, "opus");
    setDesiredConfigOption(cliCopy, "effort", "max");
    await writeSessionRecord(cliCopy);

    control.resolveMainPrompt({ stopReason: "end_turn" });
    await run;

    const raw = JSON.parse(await fs.readFile(file, "utf8")) as { acpx: SessionAcpxState };
    assert.equal(raw.acpx.session_options?.model, "opus", "the turn put the model back");
    assert.equal(raw.acpx.current_model_id, "opus");
    assert.equal(raw.acpx.session_options?.effort, "max", "the turn put the effort back");
    assert.equal(raw.acpx.desired_config_options?.effort, "max");
  });
});

// ---------------------------------------------------------------------------------------------
// S1 — `served` (TE finding F-served): the turn that set itself is described by what it ran with.
// ---------------------------------------------------------------------------------------------

async function appendTranscriptModel(record: SessionRecord, model: string): Promise<void> {
  const dir = path.join(
    activeTranscriptConfigDir(record),
    "projects",
    transcriptCwdHash(record.cwd),
  );
  await fs.mkdir(dir, { recursive: true });
  const entry = { type: "assistant", message: { role: "assistant", model, content: [] } };
  await fs.appendFile(path.join(dir, `${record.acpSessionId}.jsonl`), `${JSON.stringify(entry)}\n`);
}

/** One real turn (runQueuedTask); `duringTurn` runs while its prompt is in flight. */
async function runTurn(
  record: SessionRecord,
  messageId: string,
  duringTurn: () => Promise<void>,
): Promise<void> {
  const control = makePathologicalClient({ acpSessionId: record.acpSessionId });
  const connected = createDeferred<void>();
  const run = runQueuedTask(
    record.acpxRecordId,
    [makeTask(`req-${messageId}`, MAIN_PROMPT_TEXT, messageId)],
    {
      sharedClient: control.client,
      onClientAvailable: () => connected.resolve(),
      suppressSdkConsoleErrors: true,
    },
  );
  await connected.promise;
  await control.mainPromptInFlight;
  await duringTurn();
  control.resolveMainPrompt({ stopReason: "end_turn" });
  await run;
}

test("S1: served reports the turn-start model and effort on the turn that set itself, the new ones on the next turn", async () => {
  await withTempHome(async (homeDir) => {
    const record = claudeRecord("s1-served", homeDir, claudeAcpx("haiku")); // starts haiku / high
    const file = await seed(homeDir, record);
    const served = async () =>
      (JSON.parse(await fs.readFile(file, "utf8")) as { acpx: SessionAcpxState }).acpx.served;

    await runTurn(record, "51000000-0000-4000-8000-000000000001", async () => {
      await appendTranscriptModel(record, "claude-haiku-5-5");
      const cliCopy = await resolveSessionRecord(record.acpxRecordId);
      writeModelPin(cliCopy, "opus");
      setDesiredConfigOption(cliCopy, "effort", "max");
      await writeSessionRecord(cliCopy);
    });
    const first = await served();
    assert.equal(first?.model, "claude-haiku-5-5");
    assert.equal(first?.effort, "high", "the turn that set max is described as served at max");

    await runTurn(record, "51000000-0000-4000-8000-000000000002", async () => {
      await appendTranscriptModel(record, "claude-opus-5-5");
    });
    const second = await served();
    assert.equal(second?.model, "claude-opus-5-5");
    assert.equal(second?.effort, "max", "the next turn does not report the new depth");
  });
});

// ---------------------------------------------------------------------------------------------
// F1 — the floor check at turn end judges the turn by what it was STARTED with.
// ---------------------------------------------------------------------------------------------

test("F1: a self-set model does not mark the turn that set it as served below its floor (also under --floor-hard)", async () => {
  await withTempHome(async (homeDir) => {
    for (const floorHard of [false, true]) {
      const acpx = claudeAcpx("haiku");
      acpx.session_options = { ...acpx.session_options, floor_hard: floorHard };
      const record = claudeRecord(`f1-${floorHard}`, homeDir, acpx);
      await seed(homeDir, record);
      const pinsAtTurnStart = turnStartPins(record);
      // The turn-end merge from disk brings in the set accepted mid-turn.
      writeModelPin(record, "opus");
      const messagesBefore = record.messages.length;

      const verdict = await enforceModelFloorPostServe(record, {
        servedModel: "claude-haiku-5-5",
        pinsAtTurnStart,
      });
      assert.equal(
        verdict.accept,
        true,
        `floorHard=${floorHard}: the agent's own turn was refused`,
      );
      assert.equal(record.messages.length, messagesBefore, "a below-floor warning was mirrored");

      // Control: judged against the merged pin, the same turn reads below floor — the hazard.
      const control = await enforceModelFloorPostServe(
        claudeRecord(`f1c-${floorHard}`, homeDir, structuredClone(record.acpx ?? {})),
        { servedModel: "claude-haiku-5-5" },
      );
      assert.equal(control.accept, !floorHard, `floorHard=${floorHard}: control did not trip`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// L1 — model then effort in ONE turn: after a mid-turn `set model` the stored advertisement still
// names the old model (stale), so the effort is checked against the new model's own ladder.
// ---------------------------------------------------------------------------------------------

const META = { fetchedAt: "2026-12-19T23:40:00.000Z", stale: false, error: null };
const warmCatalogue = {
  loadCatalogue: () =>
    Promise.resolve(
      buildCatalogue(
        [
          {
            id: "z-ai/glm-5.3-flash",
            name: "Z.AI: GLM 5.3 Flash",
            supported_parameters: ["tools"],
            reasoning: { mandatory: true, supported_efforts: ["max", "high", "low"] },
          },
        ],
        META,
      ),
    ),
};

test("L1: after a mid-turn set model, effort is vouched for by the NEW model's own ladder", async () => {
  const record = claudeRecord("l1", "/", claudeAcpx("haiku"));
  writeModelPin(record, "opus"); // the snapshot still names haiku
  assert.deepEqual(await nextTurnConfigOptionVerdict(record, "effort", "xhigh", warmCatalogue), {
    kind: "record",
  });

  // Sonnet's own ladder stops at `high`: xhigh is refused although the union snapshot lists it.
  const sonnet = claudeRecord("l1-sonnet", "/", claudeAcpx("haiku"));
  writeModelPin(sonnet, "sonnet");
  const refused = await nextTurnConfigOptionVerdict(sonnet, "effort", "xhigh", warmCatalogue);
  assert.equal(refused.kind, "live");
  assert.match(refused.kind === "live" ? refused.reason : "", /does not list it/);

  // A cold catalogue answers nothing: the refusal stays.
  const cold = { loadCatalogue: () => Promise.resolve(buildCatalogue([], META)) };
  const unknown = await nextTurnConfigOptionVerdict(record, "effort", "xhigh", cold);
  assert.equal(unknown.kind, "live");
});
