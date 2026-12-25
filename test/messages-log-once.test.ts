/**
 * Bricks 5a2a705b / 924237e7: nothing stands twice in the stored conversation. The rows feed updates into the
 * conversation as a turn does; "logged" is a boundary write's effect on the count.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import {
  createSessionConversation,
  recordPromptSubmission,
  recordSessionUpdate,
} from "../src/session/conversation-model.js";
import { markAllMessagesLogged } from "../src/session/messages-log-bookkeeping.js";
import type { SessionConversation } from "../src/types.js";
import { input, show } from "./scripted-agent-rig.js";

function notification(update: Record<string, unknown>): SessionNotification {
  return { sessionId: "s", update } as unknown as SessionNotification;
}
const say = (text: string): SessionNotification =>
  notification({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const call = (id: string, rawInput: unknown = { command: id }): SessionNotification =>
  notification({
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: id,
    kind: "execute",
    rawInput,
  });
const update = (id: string, fields: Record<string, unknown>): SessionNotification =>
  notification({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields });
const result = (id: string, rawOutput: string): SessionNotification =>
  update(id, { status: "completed", rawOutput });
const mark = (id: string): SessionNotification =>
  update(id, { _meta: { claudeUuid: "uuid-late", claudeCode: { toolName: "Bash" } } });

function conversationOf(
  steps: Array<SessionNotification | "prompt" | "logged">,
): SessionConversation {
  const conversation = createSessionConversation();
  for (const step of steps) {
    if (step === "prompt") {
      recordPromptSubmission(conversation, "a prompt");
    } else if (step === "logged") {
      markAllMessagesLogged(conversation);
    } else {
      recordSessionUpdate(conversation, undefined, step);
    }
  }
  return conversation;
}
const shown = (steps: Parameters<typeof conversationOf>[0]): string[] =>
  conversationOf(steps).messages.map(show);

test("ordinary turn: one entry, the call with its result, a late mark adds nothing", () => {
  // The first entry holds an EMPTY result, and a reader takes an entry's own result first: alone, the late one is not shown.
  const turn = [say("a"), call("c1"), mark("c1"), result("c1", "out"), say("b")];
  const entry = `A(a ${input("c1")} b c1=out)`;
  assert.deepEqual(shown(["prompt", ...turn]), ["U", entry]);
  assert.deepEqual(shown(["prompt", ...turn, "logged", mark("c1")]), ["U", entry]);
  assert.deepEqual(shown(["prompt", ...turn, "logged", say("\n"), "prompt", say("c")]), [
    "U",
    entry,
    "U",
    "A(c)",
  ]);
});

test("steered turn: a late result stands with its call after the message; a late mark adds nothing", () => {
  const steps = [
    say("a"),
    call("c1"),
    "prompt",
    mark("c1"),
    result("c1", "out"),
    say("b"),
  ] as const;
  assert.deepEqual(shown(["prompt", ...steps]), [
    "U",
    `A(a ${input("c1")})`,
    "U",
    "A(c1<{}> b c1=out)",
  ]);
});

test("steered turn: a call whose input came only after the message is written again, with its input", () => {
  const steps = [call("c1", {}), "prompt", update("c1", { rawInput: { command: "c1" } })] as const;
  assert.deepEqual(shown(["prompt", ...steps]), ["U", "A(c1<{}>)", "U", `A(${input("c1")})`]);
});
