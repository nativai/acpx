// brick 43f79392 — after a person's Stop or End the agent stays stopped until its next message.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOwnTurnHold } from "../src/cli/session/own-turn-hold.js";

const state = (state: string) => ({
  method: "_claude/sessionState",
  params: { sessionId: "s1", state },
});

function rig() {
  const cuts: string[] = [];
  const hold = createOwnTurnHold({ cut: async (id) => void cuts.push(id) });
  return { cuts, hold };
}

test("held: every turn it starts itself is cut, the next message ends that", () => {
  const { cuts, hold } = rig();
  hold.hold();
  for (const said of ["running", "idle", "running", "idle"]) {
    hold.observe(state(said));
  }
  assert.deepEqual(cuts, ["s1", "s1"]);
  hold.promptTaken();
  hold.observe(state("running"));
  assert.deepEqual(cuts, ["s1", "s1"]);
  assert.equal(hold.running(), true);
});

test("not held: nothing is cut; a Stop that was not accepted holds nothing", () => {
  const { cuts, hold } = rig();
  hold.observe(state("running"));
  hold.observe(state("idle"));
  hold.hold().undo();
  hold.observe(state("running"));
  hold.observe({ method: "session/update", params: { sessionId: "s1", state: "running" } });
  assert.deepEqual(cuts, []);
});
