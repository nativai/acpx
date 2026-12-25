/**
 * Bricks 5a2a705b / 924237e7: the answer of a second attempt under the same message id (a limit in mid-turn, a second
 * delivery) reaches the messages log, once. Such an attempt adds no User entry, so its output went into the last Agent
 * entry, which was logged already and is not written again. "Lost on 675bb417" marks the rows that were red there.
 */
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { NEXT, done, input, show, until, withRig } from "./scripted-agent-rig.js";
import type { AgentScript, AgentStep } from "./scripted-agent.js";

const FIRST_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

for (const [name, before] of [
  ["after output", [{ say: "half" }, { call: "c1", input: "c1" }]],
  ["before any output", []],
] as Array<[string, AgentStep[]]>) {
  test(`B: a limit ${name}, the same message again: the second attempt's answer is logged, once (lost on 675bb417)`, async () => {
    await withRig(async (rig) => {
      const again: AgentStep[] = [{ call: "c2", input: "c2" }, done("c2", "out"), { say: "whole" }];
      const script = { turn: before, again, limitOnce: path.join(rig.home, "hit") };
      await rig.ask(script, FIRST_ID);
      const first = (await rig.entries()).map(show);
      await rig.ask(script, FIRST_ID);
      await rig.ask(NEXT);
      const all = (await rig.entries()).map(show);
      assert.deepEqual(all.slice(0, first.length), first, "logged entries stay as they are");
      const answer = `A(${input("c2")} whole c2=out)`;
      assert.deepEqual(all.slice(first.length), [answer, "U", "A(next)"]);
      assert.equal(all.filter((entry) => entry === "U").length, 2, "one User entry per message");
    });
  });
}

test("B: the same message delivered again after another turn: the answer is logged, once (924237e7, lost on 675bb417)", async () => {
  await withRig(async (rig) => {
    const slow: AgentScript = { turn: [{ say: "half" }, { wait: 60_000 }] };
    const dying = rig.ask(slow, FIRST_ID);
    const checkpointed = async () => (await fs.readFile(rig.recordFile, "utf8")).includes('"half"');
    await until(checkpointed, "the first attempt is checkpointed");
    await rig.killOwner();
    await dying;
    await rig.ask(NEXT, OTHER_ID);
    await rig.ask({ turn: [{ say: "whole" }] }, FIRST_ID);
    const all = (await rig.entries()).map(show);
    assert.deepEqual(all, ["U", "A(half)", "U", "A(next)", "A(whole)"]);
  });
});
