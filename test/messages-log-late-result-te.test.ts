/**
 * Brick 5a2a705b, the independent test's findings F5 and F1 on 3a575040.
 * F5: the result of a call that was open when a message came in stood ALONE in the later entry. Atrium's page of a copy
 *     takes the call's own (empty) result first, so the output was shown nowhere; on 675bb417 it stood with its call.
 * F1: the agent was idle, ran again and was idle again while the log write of the first idle still ran: the second
 *     answer reached the log only with the next message.
 */
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { recordBetweenTurnsOutput } from "../src/cli/session/between-turns-output.js";
import {
  createSessionConversation,
  recordPromptSubmission,
  recordSessionUpdate,
} from "../src/session/conversation-model.js";
import { markAllMessagesLogged } from "../src/session/messages-log-bookkeeping.js";
import type { SessionMessage } from "../src/types.js";
import { createDeferred } from "./pathological-adapter-helpers.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { show } from "./scripted-agent-rig.js";

function update(fields: Record<string, unknown>): SessionNotification {
  return { sessionId: "s", update: fields } as unknown as SessionNotification;
}
const say = (text: string): SessionNotification =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const call = (id: string): SessionNotification =>
  update({
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: "Bash",
    kind: "execute",
    status: "pending",
    rawInput: { command: id },
  });
const change = (id: string, fields: Record<string, unknown>): SessionNotification =>
  update({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields });

/** The outputs of a call as a reader finds them that looks for them in the call's own entry. */
function outputsBesideTheirCall(messages: readonly SessionMessage[], id: string): unknown[] {
  return messages.flatMap((entry) => {
    if (entry === "Resume" || !("Agent" in entry)) {
      return [];
    }
    const { content, tool_results: results } = entry.Agent;
    const here = content.some((part) => "ToolUse" in part && part.ToolUse.id === id);
    const output = results[id]?.output;
    return here && output !== undefined ? [output] : [];
  });
}

for (const [when, middle] of [
  ["a steered message", ["prompt"]],
  ["the end of the turn", ["logged"]],
] as const) {
  test(`F5: a result that comes after ${when} stands beside its call; a mark that brings nothing adds nothing`, () => {
    const conversation = createSessionConversation();
    const steps = [
      "prompt",
      say("before"),
      call("c1"),
      ...middle,
      change("c1", { status: "completed", rawOutput: "LATE" }),
      say("after"),
      "logged",
    ] as const;
    for (const step of steps) {
      if (step === "prompt") {
        recordPromptSubmission(conversation, "a prompt");
      } else if (step === "logged") {
        markAllMessagesLogged(conversation);
      } else {
        recordSessionUpdate(conversation, undefined, step);
      }
    }
    assert.deepEqual(outputsBesideTheirCall(conversation.messages, "c1"), ["LATE"]);
    const before = structuredClone(conversation.messages);
    recordSessionUpdate(
      conversation,
      undefined,
      change("c1", { _meta: { claudeCode: { toolName: "Bash" } } }),
    );
    assert.deepEqual(conversation.messages, before);
  });
}

test("F1: idle again while the log write of the first idle still runs: the second answer is logged too, with no message", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "idle-twice",
    acpSessionId: "s",
    agentCommand: "agent",
    cwd: "/",
  });
  const release = createDeferred<void>();
  const logged: string[] = [];
  let from = 0;
  const output = recordBetweenTurnsOutput({
    record,
    checkpoint: async () => {},
    boundary: async () => {
      const taken = record.messages.slice(from).map(show);
      await release.promise;
      logged.push(...taken);
      markAllMessagesLogged(record);
      from = record.messages.length;
    },
  });
  const send = (text: string): void =>
    output.observe("inbound", { method: "session/update", params: say(text) });
  send("first");
  const first = output.agentIsIdle();
  await new Promise((resolve) => setImmediate(resolve));
  send("second");
  const second = output.agentIsIdle(); // the first write has not ended yet
  release.resolve();
  await Promise.all([first, second]);
  // Not `stop()`: the agent stays idle and nobody writes.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(logged, ["A(first)", "A(second)"]);
});
