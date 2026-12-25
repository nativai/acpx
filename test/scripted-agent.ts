/**
 * An ACP agent that does what the prompt says, for tests that compare the stored conversation piece by piece. The prompt
 * is JSON: `turn` runs before the answer to the prompt, `after` when the turn is over (work nobody asked for in a turn).
 * `limitOnce`: a file; while it does not exist the turn ends with a subscription limit after `turn`, later runs do `again`.
 */
import fs from "node:fs";
import readline from "node:readline";

export type AgentStep =
  | { say: string }
  | { call: string; input?: string }
  | { update: string; [field: string]: unknown }
  | { raw: Record<string, unknown> }
  | { sub: string }
  | { state: "idle" | "running" }
  | { count: number; every: number }
  | { wait: number };

export type AgentScript = {
  turn: AgentStep[];
  after?: AgentStep[];
  again?: AgentStep[];
  limitOnce?: string;
};

type Incoming = { id?: number; method?: string; params?: Record<string, unknown> };

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function updateFor(step: AgentStep): Record<string, unknown> | undefined {
  if ("say" in step) {
    return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.say } };
  }
  if ("call" in step) {
    return {
      sessionUpdate: "tool_call",
      toolCallId: step.call,
      title: "run",
      kind: "execute",
      status: "pending",
      ...(step.input === undefined ? {} : { rawInput: { command: step.input } }),
    };
  }
  if ("update" in step) {
    const { update, ...fields } = step;
    return { sessionUpdate: "tool_call_update", toolCallId: update, ...fields };
  }
  if ("raw" in step) {
    return step.raw;
  }
  if ("sub" in step) {
    return {
      sessionUpdate: "tool_call",
      toolCallId: step.sub,
      title: "sub-agent's own call",
      kind: "read",
      status: "pending",
      _meta: { claudeCode: { parentToolUseId: "toolu_parent" } },
    };
  }
  return undefined;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** `<p0><p1>…`, one piece at a time: shows what is lost, doubled or moved, and the prompt does not hold the pieces. */
async function count(sessionId: unknown, pieces: number, every: number): Promise<void> {
  for (let piece = 0; piece < pieces; piece += 1) {
    await perform(sessionId, [{ say: `<p${piece}>` }]);
    await sleep(every);
  }
}

async function perform(sessionId: unknown, steps: AgentStep[]): Promise<void> {
  for (const step of steps) {
    if ("wait" in step) {
      await sleep(Number(step.wait));
    } else if ("count" in step) {
      await count(sessionId, Number(step.count), Number(step.every));
    } else if ("state" in step) {
      const params = { sessionId, state: step.state, at: new Date().toISOString() };
      send({ method: "_claude/sessionState", params });
    } else {
      send({ method: "session/update", params: { sessionId, update: updateFor(step) } });
    }
  }
}

async function prompt(message: Incoming): Promise<void> {
  const blocks = (message.params?.prompt ?? []) as Array<{ text?: string }>;
  const text = blocks.map((block) => block.text ?? "").join("");
  const script = JSON.parse(
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  ) as AgentScript;
  const sessionId = message.params?.sessionId;
  const second = script.limitOnce !== undefined && fs.existsSync(script.limitOnce);
  await perform(sessionId, second ? (script.again ?? []) : script.turn);
  if (script.limitOnce !== undefined && !second) {
    fs.writeFileSync(script.limitOnce, "");
    const error = { code: -32603, message: "Internal error: You've hit your limit" };
    send({ id: message.id, error: { ...error, data: { errorKind: "rate_limit" } } });
    return;
  }
  send({ id: message.id, result: { stopReason: "end_turn" } });
  await perform(sessionId, script.after ?? []);
}

function answer(message: Incoming): void {
  if (message.method === "session/prompt") {
    void prompt(message);
  } else if (message.method === "initialize") {
    const agentCapabilities = { loadSession: true };
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } });
  } else if (message.method === "session/new") {
    send({ id: message.id, result: { sessionId: crypto.randomUUID() } });
  } else if (message.id !== undefined && message.method !== undefined) {
    send({ id: message.id, result: {} });
  }
}

if (process.argv[1]?.endsWith("scripted-agent.js")) {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    answer(JSON.parse(line) as Incoming);
  });
}
