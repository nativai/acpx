/**
 * Brick 5a2a705b: what the agent says and does BETWEEN two turns (background work reports, it wakes itself, works and
 * answers) reaches the messages log, once and in its place. It was written to the raw stream only. "Lost on 675bb417"
 * marks the rows that were red there; the others hold what must not change.
 */
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { recordBetweenTurnsOutput } from "../src/cli/session/between-turns-output.js";
import { markAllMessagesLogged } from "../src/session/messages-log-bookkeeping.js";
import { resolveSessionRecord, writeSessionRecordAtBoundary } from "../src/session/persistence.js";
import { createDeferred } from "./pathological-adapter-helpers.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { NEXT, done, input, pieces, says, show, until, withRig } from "./scripted-agent-rig.js";
import type { AgentStep } from "./scripted-agent.js";

/** Longer than the owner takes to end the turn: what comes earlier still belongs to it. */
const TURN_IS_OVER: AgentStep = { wait: 2_000 };

test("A: what the agent does between turns is logged when it is idle again, before any next message (lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [
      TURN_IS_OVER,
      { state: "running" },
      { say: "woke " },
      { say: "up" },
      { call: "c1", input: "c1" },
      done("c1", "out"),
      { say: "all green" },
      { state: "idle" },
    ];
    await rig.ask({ turn: [{ say: "started" }], after });
    await until(async () => (await rig.entries()).some(says("all green")), "the answer is logged");
    const expected = ["U", "A(started)", `A(woke up ${input("c1")} all green c1=out)`];
    assert.deepEqual((await rig.entries()).map(show), expected);
    const record = await resolveSessionRecord(rig.id);
    assert.equal(record.acpx?.last_complete_turn_end, 3, "a full copy holds the answer too");
    await rig.ask(NEXT);
    assert.deepEqual((await rig.entries()).map(show), [...expected, "U", "A(next)"]);
  });
});

test("A: a message that arrives while the agent works on its own stands after what was said before it (lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [
      TURN_IS_OVER,
      { state: "running" },
      { say: "looking" },
      { call: "c1", input: "c1" },
      { wait: 5_000 },
      { update: "c1", _meta: { claudeCode: { toolName: "Bash" } } },
      done("c1", "late"),
      { say: "found" },
    ];
    await rig.ask({ turn: [{ say: "started" }], after });
    const looked = async () => (await fs.readFile(rig.recordFile, "utf8")).includes("looking");
    await until(looked, "the work is checkpointed");
    await rig.ask({ turn: [{ say: "answer. " }, { wait: 6_000 }, { say: "end" }] });
    // The result came inside the turn: it stands there with its call, as after a steered message.
    assert.deepEqual((await rig.entries()).map(show), [
      "U",
      "A(started)",
      `A(looking ${input("c1")})`,
      "U",
      "A(answer. c1<{}> foundend c1=late)",
    ]);
  });
});

test("A: a call begun inside the turn gets its result after it: the result stands with its call, once (lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [TURN_IS_OVER, done("c1", "late"), { state: "idle" }];
    await rig.ask({ turn: [{ call: "c1", input: "c1" }], after });
    await until(async () => (await rig.entries()).some(says("late")), "the result is logged");
    await rig.ask(NEXT);
    const all = (await rig.entries()).map(show);
    assert.deepEqual(all, ["U", `A(${input("c1")})`, "A(c1<{}> c1=late)", "U", "A(next)"]);
  });
});

test("A: the agent dies in the middle of its own work: what was checkpointed is kept, once (lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [
      TURN_IS_OVER,
      { say: "halfway" },
      { call: "c1", input: "c1" },
      { wait: 60_000 },
    ];
    await rig.ask({ turn: [{ say: "started" }], after });
    const kept = async () => (await fs.readFile(rig.recordFile, "utf8")).includes("halfway");
    await until(kept, "the work is checkpointed");
    await rig.killOwner();
    await rig.ask(NEXT);
    const own = `A(halfway ${input("c1")})`;
    assert.deepEqual((await rig.entries()).map(show), ["U", "A(started)", own, "U", "A(next)"]);
  });
});

test("A: a setting and an entry another writer stored meanwhile both stay", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [
      TURN_IS_OVER,
      { say: "one " },
      { wait: 4_000 },
      { say: "two" },
      { state: "idle" },
    ];
    await rig.ask({ turn: [{ say: "started" }], after });
    const kept = async () => (await fs.readFile(rig.recordFile, "utf8")).includes('"one ');
    await until(kept, "the work is checkpointed");
    const other = await resolveSessionRecord(rig.id);
    other.messages.push({
      Agent: { content: [{ Text: "from another writer" }], tool_results: {} },
    });
    other.acpx = { ...other.acpx, desired_mode_id: "plan" };
    await writeSessionRecordAtBoundary(other);
    await until(async () => (await rig.entries()).some(says("two")), "the answer is logged");
    await rig.ask(NEXT);
    const all = (await rig.entries()).map(show);
    assert.deepEqual(all, [
      "U",
      "A(started)",
      "A(from another writer)",
      "A(one two)",
      "U",
      "A(next)",
    ]);
    assert.equal((await resolveSessionRecord(rig.id)).acpx?.desired_mode_id, "plan");
  });
});

test("A: an owner that is only idle writes nothing: echoes, empty updates, separators, sub-agents' output", async () => {
  await withRig(async (rig) => {
    const after: AgentStep[] = [
      TURN_IS_OVER,
      { update: "c1", _meta: { claudeCode: { toolName: "Bash", status: "completed" } } },
      { raw: { sessionUpdate: "usage_update", used: 5, size: 100 } },
      { raw: { sessionUpdate: "current_mode_update", currentModeId: "plan" } },
      { say: "\n" },
      { sub: "toolu_sub" },
      { state: "idle" },
      { update: "c1", _meta: { claudeCode: { toolName: "marker-end" } } },
    ];
    const turn: AgentStep[] = [{ call: "c1", input: "c1" }, done("c1", "out"), { say: "ok" }];
    await rig.ask({ turn, after });
    const files = async () => [
      await fs.readFile(rig.logFile, "utf8"),
      await fs.readFile(rig.recordFile, "utf8"),
    ];
    // The owner's own end-of-turn writes settle well before the agent's first line.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const before = await files();
    const seen = async () => (await fs.readFile(rig.streamFile, "utf8")).includes("marker-end");
    await until(seen, "the agent's lines are in the stream");
    await new Promise((resolve) => setTimeout(resolve, 800)); // longer than a checkpoint's interval
    assert.deepEqual(await files(), before);
    await rig.ask(NEXT);
    const all = (await rig.entries()).map(show);
    assert.deepEqual(all, ["U", `A(${input("c1")} ok c1=out)`, "U", "A(next)"]);
  });
});

test("A: a message arrives while the agent talks: the log holds what the stream holds, in order, once (lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    await rig.ask({ turn: [{ say: "started" }], after: [TURN_IS_OVER, { count: 250, every: 20 }] });
    await until(async () => (await pieces(rig.streamFile)).includes("<p50>"), "the agent talks");
    await rig.ask({ turn: [{ wait: 5_000 }, { say: "second" }] });
    const streamed = await pieces(rig.streamFile);
    assert.ok(streamed.includes("<p249>"), "the agent went on through the second turn's start");
    assert.equal(await pieces(rig.logFile), streamed);
    // The text goes on across the message, so it stands in entries before and after it, as a steered turn's does.
    const order = (await rig.entries()).map((entry) => show(entry).slice(0, 4)).join(" ");
    assert.match(order, /^U A\(st (A\(<p )+U A\(<p$/u);
  });
});

/** The recorder over a boundary write that ends only when the test lets it, and fails when the test says so. */
function recorderWithSlowWrites() {
  const record = makeSessionRecord({
    acpxRecordId: "between",
    acpSessionId: "s",
    agentCommand: "agent",
    cwd: "/",
  });
  const logged: string[] = [];
  const writes: Array<(error?: Error) => void> = [];
  let from = 0;
  const output = recordBetweenTurnsOutput({
    record,
    checkpoint: async () => {},
    boundary: async () => {
      const taken = record.messages.slice(from).map(show); // what the file gets …
      const end = createDeferred<Error | undefined>();
      writes.push(end.resolve);
      const error = await end.promise; // … before the entries count as logged
      if (error) {
        throw error;
      }
      logged.push(...taken);
      markAllMessagesLogged(record);
      from = record.messages.length;
    },
  });
  const send = (text: string): void => {
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    const params = { sessionId: "s", update } as SessionNotification;
    output.observe("inbound", { method: "session/update", params });
  };
  return { output, send, logged, writes };
}
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 20));
};

test("output that arrives while the between-turns log write runs waits for it: nothing lost, nothing twice", async () => {
  const { output, send, logged, writes } = recorderWithSlowWrites();
  send("before");
  void output.agentIsIdle();
  await settle();
  send("during");
  writes[0]?.();
  await settle();
  assert.deepEqual(logged, ["A(before)"], "the agent still works: nothing more is logged yet");
  send(" and after");
  void output.agentIsIdle();
  await settle();
  writes[1]?.();
  await output.stop();
  assert.deepEqual(logged, ["A(before)", "A(during and after)"]);
});

test("the agent works and is idle again while the write runs: that answer is logged too, without a next message", async () => {
  const { output, send, logged, writes } = recorderWithSlowWrites();
  send("first");
  void output.agentIsIdle();
  await settle();
  send("second");
  void output.agentIsIdle();
  writes[0]?.();
  await settle();
  writes[1]?.();
  await settle();
  assert.deepEqual(logged, ["A(first)", "A(second)"]);
  assert.equal(writes.length, 2, "and nothing is written once all is logged");
});

test("a failed write is not tried again at once, but when the agent is idle the next time", async () => {
  const { output, send, logged, writes } = recorderWithSlowWrites();
  send("first");
  void output.agentIsIdle();
  await settle();
  send("second");
  void output.agentIsIdle();
  writes[0]?.(new Error("disk full"));
  await settle();
  assert.equal(writes.length, 1);
  void output.agentIsIdle();
  await settle();
  writes[1]?.();
  await output.stop();
  assert.deepEqual(logged, ["A(firstsecond)"]);
});
