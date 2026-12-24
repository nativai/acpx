// brick c099bd3d — a stand-in Claude agent (ACP over stdio) for `close-proof-te.test.ts`. Not a test file.
//
// Unlike `bg-task-owner-child.ts` it stands BEHIND the real queue owner, so a close runs the production
// path end to end. A prompt is JSON `{tasks:[{id, script, hidden?}]}`; every command starts as Claude
// Code's do (measured): a detached bash, fds 1/2 the task's output file (append), its session id in
// CLAUDE_CODE_SESSION_ID. A `hidden` one is a foreground call: it runs, but is no listed task.
//
// `session/close` touches `<dir>/closing`, waits for `<dir>/<waitFor>` when one is configured (so the
// order is certain, not timed), SIGKILLs the listed commands' trees, and lists no task from then on.
//
// argv: <config file: {session, dir, waitFor?, shellOnly?}> (`shellOnly`: only the shells are killed). Never prints argv or environ.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { scanProcTable } from "../src/process-tree-reap.js";

type Command = { id: string; script: string; hidden?: boolean };
type Message = {
  id?: number | string;
  method?: string;
  params?: { prompt?: Array<{ text?: string }> };
};

const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8")) as {
  session: string;
  dir: string;
  waitFor?: string;
  shellOnly?: boolean;
};
const live = new Map<string, number>();

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function announce(): void {
  const tasks = [...live.keys()].map((taskId) => ({
    taskId,
    taskType: "local_bash",
    description: taskId,
    toolName: "Bash",
  }));
  send({
    method: "_claude/backgroundTasks",
    params: { sessionId: config.session, at: new Date().toISOString(), tasks },
  });
}

function start(command: Command): void {
  const uid = os.userInfo().uid;
  const dir = path.join(config.dir, `claude-${uid}`, "proj", config.session, "tasks");
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, `${command.id}.output`), "a");
  const child = spawn("bash", ["-c", command.script], {
    cwd: config.dir,
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: config.session },
  });
  fs.closeSync(out);
  if (!command.hidden) {
    live.set(command.id, child.pid as number);
  }
}

function tree(root: number): number[] {
  const entries = [...scanProcTable().byPid.values()];
  const found = [root];
  for (const pid of found) {
    found.push(...entries.filter((entry) => entry.ppid === pid).map((entry) => entry.pid));
  }
  return found;
}

async function endCommands(): Promise<void> {
  fs.writeFileSync(path.join(config.dir, "closing"), "");
  const awaited = config.waitFor ? path.join(config.dir, config.waitFor) : undefined;
  const deadline = Date.now() + 8_000;
  const pending = () => awaited !== undefined && !fs.existsSync(awaited);
  while (pending() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  for (const pid of [...live.values()].flatMap((pid) => (config.shellOnly ? [pid] : tree(pid)))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone meanwhile
    }
  }
  live.clear();
  announce();
}

function prompt(message: Message): { stopReason: string } {
  // The last block is the caller's own; acpx may put its turn context in front of it.
  const text = message.params?.prompt?.at(-1)?.text ?? "";
  (JSON.parse(text) as { tasks: Command[] }).tasks.forEach(start);
  announce();
  const update = {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "started" },
  };
  // A turn without any output is an error to the CLI.
  send({ method: "session/update", params: { sessionId: config.session, update } });
  return { stopReason: "end_turn" };
}

const handlers: Record<string, (message: Message) => unknown> = {
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
    authMethods: [],
  }),
  "session/new": () => ({ sessionId: config.session }),
  "session/load": () => ({}),
  "session/prompt": prompt,
  "session/close": async () => {
    await endCommands();
    return {};
  },
};

async function answer(message: Message): Promise<void> {
  if (message.id === undefined || !message.method) {
    return;
  }
  const handler = handlers[message.method];
  if (!handler) {
    send({ id: message.id, error: { code: -32601, message: "not supported" } });
    return;
  }
  send({ id: message.id, result: await handler(message) });
}

const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => void answer(JSON.parse(line) as Message));
input.on("close", () => process.exit(0));
