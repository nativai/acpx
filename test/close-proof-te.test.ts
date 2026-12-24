import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isLiveState } from "../src/process-tree-reap.js";
import { newSessionId, readEntry, waitFor } from "./reap-rig.js";
import { removeTempHome } from "./temp-home.js";

// brick c099bd3d, independent test — a close and its background commands through the REAL queue owner:
// the built CLI spawns it, it runs `close-proof-agent.ts`, and the close goes the whole production way
// (`queue-owner-runtime.ts` takes the owner's own early look, which no other row runs).
// "Runs on" is always read from /proc by pid and start time, never from the answer.

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const AGENT_PATH = fileURLToPath(new URL("./close-proof-agent.js", import.meta.url));
const linux = process.platform === "linux";
const QUIET = ">/dev/null 2>&1";
/** `$1` = a file name in the rig's folder: records the pid just started there, whole or not at all. */
const NOTE = 'note() { echo $! > "$1.tmp"; mv "$1.tmp" "$1"; };';

type Command = { id: string; script: string; hidden?: boolean };
type Closed = { outcomes: Record<string, string>; stderr: string; ownerLog: string };
type Rig = {
  /** Waits for a process a command noted under `name`; true while exactly that one lives. */
  noted: (name: string) => Promise<() => boolean>;
  prompt: (commands: Command[]) => Promise<void>;
  close: () => Promise<Closed>;
};

async function runCli(dir: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: path.join(dir, "home") };
  for (const name of Object.keys(env)) {
    if (/^(CLAUDE_CODE_|ACPX_(SESSION|PARENT|BRICK|SUBSCRIPTION|STATE_HOME))/.test(name)) {
      delete env[name];
    }
  }
  const agent = `${process.execPath} ${AGENT_PATH} ${path.join(dir, "config.json")}`;
  const child = spawn(
    process.execPath,
    [CLI_PATH, "--agent", agent, "--approve-all", "--format", "json", ...args],
    { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString("utf8")));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, `acpx ${args[0]} ${args[1]}: ${output.stderr}${output.stdout}`);
  return output;
}

async function closeSession(dir: string, sessionId: string): Promise<Closed> {
  const args = ["sessions", "close", "--session-id", sessionId, "--kill-background-tasks"];
  const { stdout, stderr } = await runCli(dir, args);
  const line = stdout.split("\n").find((text) => text.includes('"session_closed"'));
  assert.ok(line, stdout);
  const { backgroundTasks } = JSON.parse(line) as {
    backgroundTasks: { tasks: Array<{ taskId: string; outcome: string }> };
  };
  const log = path.join(dir, "home", ".acpx", "sessions", `${sessionId}.owner.log`);
  return {
    outcomes: Object.fromEntries(backgroundTasks.tasks.map((task) => [task.taskId, task.outcome])),
    stderr,
    ownerLog: fs.readFileSync(log, "utf8"),
  };
}

/** A session with `commands` running, for `check`; every noted process is ended afterwards, by pid. */
async function withSession(
  commands: Command[],
  check: (rig: Rig) => Promise<void>,
  shutdown: { waitFor?: string; shellOnly?: boolean } = {},
): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "acpx-close-proof-"));
  const home = path.join(dir, "home");
  const sessionId = newSessionId("te");
  const ends: Array<() => void> = [];
  const noted = async (name: string) => {
    const file = path.join(dir, name);
    const text = await waitFor(
      () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined),
      `the process noted as ${name}`,
    );
    const pid = Number(text);
    const startTicks = readEntry(pid)?.startTicks;
    assert.ok(startTicks, `${name} never ran`);
    const lives = () => {
      const entry = readEntry(pid);
      return entry?.startTicks === startTicks && isLiveState(entry.state);
    };
    ends.push(() => void (lives() && process.kill(pid, "SIGKILL")));
    return lives;
  };
  try {
    await fsp.mkdir(home);
    const config = { session: sessionId, dir, ...shutdown };
    await fsp.writeFile(path.join(dir, "config.json"), JSON.stringify(config));
    await runCli(dir, ["sessions", "new"]);
    const prompt = async (tasks: Command[]) => {
      await runCli(dir, ["prompt", "--session-id", sessionId, JSON.stringify({ tasks })]);
    };
    await prompt(commands);
    await check({ noted, prompt, close: () => closeSession(dir, sessionId) });
  } finally {
    ends.forEach((end) => end());
    await removeTempHome(home);
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

const row = (name: string, run: () => Promise<void>) =>
  test(`c099bd3d TE: ${name}`, { skip: linux ? false : "linux /proc" }, run);

row(
  "a command that ends on the shutdown reads ended, and the owner's log holds no false alarm",
  async () => {
    await withSession(
      [{ id: "bt1", script: `${NOTE} sleep 300 & note command; wait` }],
      async (rig) => {
        const lives = await rig.noted("command");
        const closed = await rig.close();
        assert.equal(lives(), false);
        assert.deepEqual(closed.outcomes, { bt1: "ended" });
        assert.doesNotMatch(closed.stderr + closed.ownerLog, /proof matched/);
      },
    );
  },
);

row("a daemon started during the close runs on: unverified, and it is not killed", async () => {
  const script = `${NOTE} while [ ! -e closing ]; do sleep 0.02; done; (setsid sleep 300 ${QUIET} & note daemon); sleep 300`;
  await withSession(
    [{ id: "bt1", script }],
    async (rig) => {
      const closed = await rig.close();
      const lives = await rig.noted("daemon");
      assert.deepEqual(closed.outcomes, { bt1: "unverified" });
      assert.equal(lives(), true);
    },
    { waitFor: "daemon" },
  );
});

row(
  "a daemon whose shell is gone, older than the process that proves the task: unverified",
  async () => {
    const script = `${NOTE} (setsid sleep 300 ${QUIET} & note daemon); sleep 0.1; sleep 300 & note command; wait`;
    await withSession([{ id: "bt1", script }], async (rig) => {
      const daemon = await rig.noted("daemon");
      const command = await rig.noted("command");
      const closed = await rig.close();
      assert.deepEqual([daemon(), command()], [true, false]);
      assert.deepEqual(closed.outcomes, { bt1: "unverified" });
    });
  },
);

row(
  "servers an EARLIER foreground call left are not killed, and do not cost a later command its ended",
  async () => {
    const left = `${NOTE} nohup sleep 300 ${QUIET} & note same-session; setsid sleep 300 ${QUIET} & note own-session`;
    await withSession([{ id: "fg1", hidden: true, script: left }], async (rig) => {
      const servers = [await rig.noted("same-session"), await rig.noted("own-session")];
      // The second command starts after both servers, as a later turn's would.
      await rig.prompt([{ id: "bt1", script: `${NOTE} sleep 300 & note command; wait` }]);
      const command = await rig.noted("command");
      const closed = await rig.close();
      assert.deepEqual([servers[0](), servers[1](), command()], [true, true, false]);
      assert.deepEqual(closed.outcomes, { bt1: "ended" });
    });
  },
);

row(
  "a process seen before the close that then leaves for a session of its own is not killed: unverified",
  async () => {
    // `setsid` as a subshell's own exec does not fork: the pid the first look saw is the one that left.
    const loose = `(while [ ! -e closing ]; do sleep 0.02; done; exec setsid bash -c 'echo > left; exec sleep 300')`;
    await withSession(
      [{ id: "bt1", script: `${NOTE} ${loose} ${QUIET} & note loose; wait` }],
      async (rig) => {
        const lives = await rig.noted("loose");
        const closed = await rig.close();
        assert.equal(lives(), true);
        assert.deepEqual(closed.outcomes, { bt1: "unverified" });
      },
      { waitFor: "left", shellOnly: true },
    );
  },
);
