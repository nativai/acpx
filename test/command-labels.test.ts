// brick 43f79392 — the agent's own words for its commands, and never a command line in their place.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandLabels } from "../src/cli/session/command-labels.js";

type Call = { id: string; input?: object; response?: object; status?: string; tool?: string };

function call({ id, input, response, status, tool = "Bash" }: Call) {
  return {
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        ...(status ? { status } : {}),
        ...(input ? { rawInput: input } : {}),
        _meta: { claudeCode: { toolName: tool, ...(response ? { toolResponse: response } : {}) } },
      },
    },
  };
}

test("the running command, the one in the workbench first; none once it returned", () => {
  const labels = createCommandLabels();
  labels.observe(
    call({ id: "a", input: { command: "workbench-exec x", description: "Delete old" } }),
  );
  labels.observe(call({ id: "b", input: { command: "ls", description: "List files" } }));
  assert.equal(labels.running(), "Delete old");
  labels.observe(call({ id: "a", response: { stdout: "" } }));
  assert.equal(labels.running(), "List files");
  labels.observe(call({ id: "b", status: "completed" }));
  assert.equal(labels.running(), undefined);
});

test("a background task by its id, a detached job by its log", () => {
  const labels = createCommandLabels();
  labels.observe(call({ id: "a", input: { command: "x", description: "Watch  the\nbuild" } }));
  labels.observe(call({ id: "a", response: { backgroundTaskId: "t1" } }));
  labels.observe(
    call({ id: "b", input: { command: "y", description: "Run the full test suite" } }),
  );
  const stderr = "workbench-exec: detached pid=90 log=/workspace/j/1.log — follow with: …";
  labels.observe(call({ id: "b", response: { stdout: "", stderr } }));
  assert.equal(labels.task("t1", "ignored", true), "Watch the build");
  assert.equal(labels.detached("/workspace/j/1.log"), "Run the full test suite");
  assert.equal(labels.detached("/workspace/j/2.log"), undefined);
  assert.equal(
    labels.task("a1", "Review the diff", false),
    "Review the diff",
    "a sub-agent's own name",
  );
});

test("password: a task the harness names by its command line has no label", () => {
  const labels = createCommandLabels();
  const command = "mysql -phunter2 < dump.sql";
  labels.observe(call({ id: "a", input: { command } }));
  labels.observe(call({ id: "a", response: { backgroundTaskId: "t1" } }));
  labels.observe(call({ id: "b", input: { command, description: command } }));
  assert.equal(labels.running(), undefined);
  assert.equal(labels.task("t1", command, true), undefined);
  assert.equal(labels.task("t2", command, true), undefined, "a task whose call was never seen");
});

test("80 characters", () => {
  const labels = createCommandLabels();
  labels.observe(call({ id: "a", input: { command: "x", description: "ä".repeat(200) } }));
  assert.equal(labels.running()?.length, 80);
});
