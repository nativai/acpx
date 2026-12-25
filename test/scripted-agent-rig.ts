/** A real CLI and queue owner on {@link file://./scripted-agent.ts}, and the messages log's entries as comparable lines. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionMessage } from "../src/types.js";
import { withTempHome } from "./runtime-test-helpers.js";
import type { AgentScript, AgentStep } from "./scripted-agent.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const AGENT_PATH = fileURLToPath(new URL("./scripted-agent.js", import.meta.url));
export type Rig = {
  id: string;
  home: string;
  cli: (args: string[]) => Promise<number | null>;
  ask: (script: AgentScript, messageId?: string) => Promise<number | null>;
  entries: () => Promise<SessionMessage[]>;
  recordFile: string;
  logFile: string;
  streamFile: string;
  killOwner: () => Promise<void>;
};

function cliEnv(home: string): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(
    ([key]) => !/^(ACPX_(?!TEST_|OWNER_IDLE)|CLAUDE)/u.test(key),
  );
  return { ...Object.fromEntries(kept), HOME: home, ACPX_STATE_HOME: home };
}

async function runCli(home: string, args: string[]): Promise<number | null> {
  const agent = `${process.execPath} ${AGENT_PATH}`;
  const child = spawn(
    process.execPath,
    [CLI_PATH, "--agent", agent, "--approve-all", "--ttl", "60", ...args],
    { env: cliEnv(home), cwd: home, stdio: "ignore" },
  );
  return await new Promise((resolve) => child.once("close", resolve));
}

async function readEntries(logFile: string): Promise<SessionMessage[]> {
  const text = await fs.readFile(logFile, "utf8").catch(() => "");
  const lines = text.split("\n").filter((line) => line.length > 0);
  return lines.map((line) => JSON.parse(line) as SessionMessage);
}

async function ownerPid(home: string): Promise<number> {
  const queues = path.join(home, ".acpx", "queues");
  for (const name of await fs.readdir(queues)) {
    if (name.endsWith(".lock")) {
      const lease = JSON.parse(await fs.readFile(path.join(queues, name), "utf8"));
      return (lease as { pid: number }).pid;
    }
  }
  throw new Error("no queue owner lease");
}

export async function withRig(body: (rig: Rig) => Promise<void>): Promise<void> {
  await withTempHome("acpx-answer-kept-", async (home) => {
    const cli = async (args: string[]) => await runCli(home, args);
    assert.equal(await cli(["sessions", "new"]), 0);
    const sessions = path.join(home, ".acpx", "sessions");
    const file = (await fs.readdir(sessions)).find((name) => /^[0-9a-f-]{36}\.json$/u.test(name));
    const id = String(file).slice(0, 36);
    const logFile = path.join(sessions, `${id}.messages.ndjson`);
    try {
      await body({
        id,
        home,
        cli,
        ask: async (script, messageId) => {
          const named = messageId === undefined ? [] : ["--message-id", messageId];
          return await cli(["prompt", "--session-id", id, ...named, JSON.stringify(script)]);
        },
        entries: async () => await readEntries(logFile),
        recordFile: path.join(sessions, `${id}.json`),
        logFile,
        streamFile: path.join(sessions, `${id}.stream.ndjson`),
        killOwner: async () => {
          const pid = await ownerPid(home);
          process.kill(-pid, "SIGKILL");
          await until(async () => await gone(pid), "the owner is dead");
        },
      });
    } finally {
      await cli(["sessions", "close", "--session-id", id]);
    }
  });
}

async function gone(pid: number): Promise<boolean> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return stat === "" || /\) Z /u.test(stat);
}

export async function until(done: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await done())) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** An entry in one line: `U`, or `A` with its texts, its calls with their input, and its results. */
export function show(entry: SessionMessage): string {
  if (entry === "Resume" || "User" in entry) {
    return "U";
  }
  const parts = entry.Agent.content.map((part) => {
    if ("Text" in part) {
      return part.Text.trim();
    }
    return "ToolUse" in part ? `${part.ToolUse.id}<${part.ToolUse.raw_input}>` : "thought";
  });
  const results = Object.values(entry.Agent.tool_results)
    .filter((result) => result.output !== undefined)
    .map((result) => `${result.tool_use_id}=${String(result.output)}`);
  return `A(${[...parts, ...results].join(" ")})`;
}

/** The pieces of a `count` step in the agent's lines of a file, in the file's order. */
export async function pieces(file: string): Promise<string> {
  const lines = (await fs.readFile(file, "utf8")).split("\n");
  const agents = lines.filter((line) => !/^\{"User"|"session\/prompt"/u.test(line)).join("\n");
  return (agents.match(/<p\d+>/gu) ?? []).join("");
}

/** An agent's entry with this word in it (the prompts hold every word of the script). */
export function says(word: string): (entry: SessionMessage) => boolean {
  return (entry) => show(entry).includes(word);
}

export const done = (id: string, output: string): AgentStep => ({
  update: id,
  status: "completed",
  rawOutput: output,
});
export const input = (id: string): string => `${id}<{"command":"${id}"}>`;
export const NEXT: AgentScript = { turn: [{ say: "next" }] };
