// brick 7312b7d5 — setters that need a new agent process must not end a session's live background
// tasks without a person's consent; automatic kills must never be silent.
//
// ⚠️ WHY REAL PROCESSES (as test/owner-switch-keeps-background-tasks.test.ts): a task dies when its
// ADAPTER PROCESS dies, so most rows run the real CLI, a real queue owner and the mock adapter
// launched from a `claude-agent-acp/` path, and read the adapter pid, owner.log, the messages log
// and the prompts the adapter received. The kill-point logic itself is also pinned at unit level.
//
//   N1/T1  gated set, live task, no flag → exit 7, nothing written, the task survives the next turn
//   N2/T2  same with --kill-background-tasks on an idle owner → ended now, reported, K5 sinks
//   T3/T9  the retry commands run literally; a waiting value re-sent takes the consent path; the
//          applied value sent back is ungated
//   N3/T5  a task started after the gate, outside the consent, survives the turn-end rebind (defer)
//   N5/T6/T7 a same-route `set model` and the policy flags end nothing; spawn-time --model loses
//   T10    --when-tasks-end binds at the first turn after the task ended (TE floor #3)
//   T4/N4  a lock switch is loud (acpx_event + agent line); every automatic kill path reports
//   T8     account race → rebuild, the late task named consented:false (unit)
//   T11    an owner without bind_settings → consentDelivered:false + WARNING
//   T12    cwd-missing with a task → the owner stays, nothing is killed
//   N6-N8  Amendment A-4: a model/effort the agent sets itself MID-TURN (e18c10a3) is applied live at
//          the next turn start; a refused apply defers; a route change stays gated mid-turn
//   N9     Amendment A-5: cancelling a waiting style (default over an unset slot) ends nothing
//   T13    set-owner with a task → no rebuild until it ends
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fss from "node:fs";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  liveBackgroundTasksRefusalText,
  backgroundTasksRefusal,
} from "../src/cli/background-task-gate.js";
import {
  isProcessAlive,
  ownerSupportsSettingsDefer,
  readQueueOwnerProcessIdentity,
  readQueueOwnerRecord,
  releaseQueueOwnerLease,
  tryAcquireQueueOwnerLease,
} from "../src/cli/queue/lease-store.js";
import {
  createOwnerSettingsBinder,
  forcingSetting,
  reportBackgroundTasksEnded,
  settingsKillReason,
  type BackgroundTasksEndedReason,
} from "../src/cli/session/owner-settings-binder.js";
import { setSessionOutputStyle } from "../src/cli/session/session-control.js";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { takeBackgroundTaskNotices } from "../src/session/background-task-notices.js";
import { resolveSessionRecord } from "../src/session/persistence/repository.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { settingsBindingFingerprint } from "../src/session/settings-binding.js";
import type { SessionAcpxState } from "../src/types.js";
import { scopeHarnessConfigDirRootForCli } from "./config-dir-root-isolation.js";
import {
  closeServer,
  createSingleRequestServer,
  listenServer,
  queuePaths,
  startKeeperProcess,
  stopProcess,
  withTempHome,
  writeQueueOwnerLock,
} from "./queue-test-helpers.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { removeTempHome } from "./temp-home.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const SRC_DIR = fileURLToPath(new URL("../../src/", import.meta.url));
const WAIT_MS = 45_000;

type Run = { code: number | null; stdout: string; stderr: string };
type Rig = {
  homeDir: string;
  cwd: string;
  subsDir: string;
  ops: string;
  bin: string;
  /** `at`: the CLI's own cwd (default: the session's folder). */
  cli: (args: string[], at?: string) => Promise<Run>;
  sh: (command: string) => Promise<Run>;
};

function startProbeServer(): Promise<{ server: Server; url: string }> {
  // Both subscriptions healthy: selection has no forced reason to move anything.
  return new Promise((resolve) => {
    const server = createServer((_request, response) => {
      response
        .writeHead(200, {
          "anthropic-ratelimit-unified-5h-utilization": "0.1",
          "anthropic-ratelimit-unified-7d-utilization": "0.1",
          "anthropic-ratelimit-unified-7d-reset": "1893456000",
        })
        .end("{}");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert(address && typeof address === "object");
      resolve({ server, url: `http://127.0.0.1:${address.port}/v1/messages` });
    });
  });
}

function rigEnv(homeDir: string, probeUrl: string, bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    ACPX_STATE_HOME: homeDir,
    ACPX_NO_CATALOGUE_WARM: "1",
    CLAUDE_MESSAGES_ENDPOINT: probeUrl,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ACPX_SESSION_") ||
      key.startsWith("ACPX_PARENT_") ||
      key.startsWith("ACPX_EFFECTIVE_") ||
      key.startsWith("ACPX_SEAT") ||
      key.startsWith("ACPX_BRICK") ||
      key === "ACPX_SUBSCRIPTION" ||
      key === "ACPX_SUBSCRIPTION_AUTO_SELECT" ||
      key === "ACPX_OWNER_LOG" ||
      key === "ACPX_TASK_FOLDER" ||
      key === "CLAUDE_CONFIG_DIR"
    ) {
      delete env[key];
    }
  }
  return env;
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function withRig(body: (rig: Rig) => Promise<void>, mockFlags = ""): Promise<void> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-setter-gate-"));
  const { server, url } = await startProbeServer();
  try {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const adapterDir = path.join(homeDir, "claude-agent-acp", "dist");
    await fs.mkdir(adapterDir, { recursive: true });
    const adapterPath = path.join(adapterDir, "index.js");
    await fs.symlink(MOCK_AGENT_PATH, adapterPath);
    const ops = path.join(homeDir, "ops.jsonl");
    const command =
      `node ${adapterPath} --claude-agent-acp --supports-load-session --advertise-models ` +
      `--advertise-config-options --advertise-output-style --log-config-option-ops ` +
      `--operation-log ${ops} ${mockFlags}`;
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { claude: { command } } }, null, 2)}\n`,
    );
    const subsDir = path.join(homeDir, ".acpx", "subscriptions");
    for (const id of ["dflt", "target"]) {
      await fs.mkdir(path.join(subsDir, id), { recursive: true });
      await fs.writeFile(
        path.join(subsDir, id, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: `token-${id}` } }),
      );
    }
    await writeRegistry(subsDir, {});
    // The retry commands start with a bare `acpx`: this shim is that command (T3).
    const bin = path.join(homeDir, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, "acpx"),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_PATH)} "$@"\n`,
      { mode: 0o755 },
    );
    const env = rigEnv(homeDir, url, bin);
    const cli = async (args: string[], at: string = cwd) => {
      const scoped = { ...env };
      scopeHarnessConfigDirRootForCli(args, scoped, homeDir);
      return await run(process.execPath, [CLI_PATH, ...args], scoped, at);
    };
    const sh = async (commandLine: string) => {
      const scoped = { ...env };
      scopeHarnessConfigDirRootForCli([], scoped, homeDir);
      return await run("/bin/sh", ["-c", commandLine], scoped, cwd);
    };
    await body({ homeDir, cwd, subsDir, ops, bin, cli, sh });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempHome(homeDir);
  }
}

async function writeRegistry(subsDir: string, locked: Record<string, boolean>): Promise<void> {
  await fs.writeFile(
    path.join(subsDir, "registry.json"),
    JSON.stringify({
      version: 3,
      default: "dflt",
      profiles: ["dflt", "target"].map((id) => ({
        id,
        label: id,
        authMode: "subscription",
        adapter: "claude",
        account: `${id}-account`,
        credentialSource: path.join(subsDir, id),
        locked: Object.hasOwn(locked, id) && locked[id],
      })),
    }),
    { mode: 0o600 },
  );
}

const sessionFile = (rig: Pick<Rig, "homeDir">, id: string, suffix: string) =>
  path.join(rig.homeDir, ".acpx", "sessions", `${encodeURIComponent(id)}${suffix}`);
const readText = async (file: string) => await fs.readFile(file, "utf8").catch(() => "");

type RecordView = {
  pid?: number;
  acp_session_id: string;
  acpx?: SessionAcpxState;
};
async function readRecord(rig: Rig, id: string): Promise<RecordView> {
  return JSON.parse(await fs.readFile(sessionFile(rig, id, ".json"), "utf8")) as RecordView;
}
const ownerLog = async (rig: Rig, id: string) => await readText(sessionFile(rig, id, ".owner.log"));

type Op = {
  method?: string;
  text?: string;
  turnContext?: string;
  modelId?: string;
  configId?: string;
  value?: unknown;
};
function readOps(rig: Rig): Op[] {
  try {
    return fss
      .readFileSync(rig.ops, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Op);
  } catch {
    return [];
  }
}
const promptOp = (rig: Rig, text: string) =>
  readOps(rig).find((op) => op.method === "session/prompt" && op.text === text);

type AcpxEvent = {
  kind: string;
  reason: string;
  summary?: string;
  from?: string;
  to?: string;
  setting?: string;
  value?: unknown;
  tasks: Array<{ task_id: string; consented: boolean }>;
  reap?: Record<string, unknown>;
};
/** Every `acpx_event` in the session's messages log, in order. */
async function acpxEvents(rig: Pick<Rig, "homeDir">, id: string): Promise<AcpxEvent[]> {
  const found: AcpxEvent[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") {
      return;
    }
    const record = value as Record<string, unknown>;
    if (record.acpx_event && typeof record.acpx_event === "object") {
      found.push(record.acpx_event as AcpxEvent);
    }
    for (const child of Object.values(record)) {
      visit(child);
    }
  };
  for (const line of (await readText(sessionFile(rig, id, ".messages.ndjson"))).split("\n")) {
    if (line.includes('"acpx_event"')) {
      visit(JSON.parse(line));
    }
  }
  return found;
}

function lastJson(result: Run): Record<string, unknown> {
  const last = result.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(last) as Record<string, unknown>;
  } catch {
    return assert.fail(`no JSON (rc ${result.code}): ${result.stdout}\n${result.stderr}`);
  }
}

async function waitFor(
  what: string,
  ready: () => boolean | Promise<boolean>,
  waitMs = WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (!(await ready())) {
    assert.ok(Date.now() < deadline, `${what} never happened within ${waitMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Waits for an entry of this kind in the session's messages log; red, by name, when it never comes. */
async function waitForEvent(
  rig: Pick<Rig, "homeDir">,
  id: string,
  kind: string,
  waitMs = WAIT_MS,
): Promise<void> {
  await waitFor(
    `a ${kind} entry in the session's messages`,
    async () => (await acpxEvents(rig, id)).some((event) => event.kind === kind),
    waitMs,
  );
}

async function diag(rig: Rig, id: string): Promise<string> {
  const record = await readRecord(rig, id).catch(() => undefined);
  return `\nacpx=${JSON.stringify(record?.acpx?.session_options)} applied=${String(record?.acpx?.applied_output_style)}\nowner.log:\n${await ownerLog(rig, id)}`;
}

async function newSession(rig: Rig): Promise<string> {
  const created = await rig.cli(["--format", "json", "claude", "sessions", "new"]);
  assert.equal(created.code, 0, created.stderr);
  const id = String((JSON.parse(created.stdout.trim()) as { acpxRecordId?: string }).acpxRecordId);
  // No proactive selection: these rows are about the setters and the lock, not usage ranking.
  const off = await rig.cli(["claude", "set", "auto-subscription", "off", "--session-id", id]);
  assert.equal(off.code, 0, off.stderr);
  return id;
}

async function prompt(rig: Rig, id: string, text: string, flags: string[] = []): Promise<Run> {
  const result = await rig.cli([
    "--approve-all",
    ...flags,
    "claude",
    "prompt",
    "--session-id",
    id,
    text,
  ]);
  assert.equal(result.code, 0, `prompt "${text}" failed: ${result.stdout}\n${result.stderr}`);
  return result;
}

const setJson = async (rig: Rig, id: string, args: string[]) =>
  await rig.cli(["--format", "json", "claude", "set", ...args, "--session-id", id]);

/** The tasks the owner still tracks, read through the close gate (a refusal changes nothing). */
async function liveTaskIds(rig: Rig, id: string): Promise<string[]> {
  const probe = await rig.cli([
    "--format",
    "json",
    "claude",
    "sessions",
    "close",
    "--session-id",
    id,
  ]);
  if (probe.code !== 7) {
    return assert.fail(
      `the close gate did not refuse (rc ${probe.code}): ${probe.stdout}${probe.stderr}`,
    );
  }
  const json = lastJson(probe) as { liveBackgroundTasks?: Array<{ taskId: string }> };
  return (json.liveBackgroundTasks ?? []).map((task) => task.taskId).toSorted();
}

async function closeSession(rig: Rig, id: string): Promise<void> {
  await rig.cli(["claude", "sessions", "close", "--session-id", id, "--kill-background-tasks"]);
}

async function writeTranscript(rig: Rig, id: string, subscription: string): Promise<void> {
  const record = await readRecord(rig, id);
  const file = transcriptJsonlPath(
    path.join(rig.subsDir, subscription),
    rig.cwd,
    record.acp_session_id,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{"type":"assistant","text":"context"}\n');
}

// ---------------------------------------------------------------------------------------------
// N1 / T1 — refused, nothing written, the task survives
// ---------------------------------------------------------------------------------------------

test("N1/T1: a gated set with a live task and no flag refuses exit 7, writes nothing, and the task survives the next turn", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 n1task");
      const before = await readRecord(rig, id);
      assert.ok(before.pid && isProcessAlive(before.pid), "turn 1 left a warm adapter");

      const refused = await setJson(rig, id, ["outputStyle", "Explanatory"]);
      assert.equal(refused.code, 7, `${refused.stdout}\n${refused.stderr}`);
      const json = lastJson(refused) as Record<string, unknown> & {
        liveBackgroundTasks: Array<{ taskId: string }>;
      };
      assert.equal(json.code, "LIVE_BACKGROUND_TASKS");
      assert.equal(json.setting, "outputStyle");
      assert.equal(json.sessionId, id);
      assert.deepEqual(
        json.liveBackgroundTasks.map((task) => task.taskId),
        ["n1task"],
      );
      assert.equal(json.forceFlag, "--kill-background-tasks");
      assert.equal(json.whenTasksEndFlag, "--when-tasks-end");
      assert.match(
        String(json.retryCommand),
        /set outputStyle Explanatory --session-id \S+ --kill-background-tasks$/,
      );

      const after = await readRecord(rig, id);
      assert.equal(
        after.acpx?.session_options?.output_style,
        before.acpx?.session_options?.output_style,
        "the style was written",
      );
      assert.equal(
        after.acpx?.desired_config_options?.outputStyle,
        before.acpx?.desired_config_options?.outputStyle,
      );

      // The account and route setters refuse the same way, and offer no wait.
      const account = await setJson(rig, id, ["profile", "target"]);
      assert.equal(account.code, 7, `${account.stdout}\n${account.stderr}`);
      assert.equal(lastJson(account).setting, "profile");
      assert.equal(lastJson(account).whenTasksEndFlag, undefined);
      assert.equal(
        (await readRecord(rig, id)).acpx?.session_options?.profile,
        before.acpx?.session_options?.profile,
      );

      // Text mode: the K2 block on stderr.
      const text = await rig.cli([
        "claude",
        "set",
        "outputStyle",
        "Explanatory",
        "--session-id",
        id,
      ]);
      assert.equal(text.code, 7);
      assert.match(
        text.stderr,
        /^set outputStyle: LIVE_BACKGROUND_TASKS: refused: session \S+ has 1 live background task that applying this output style would end/m,
      );
      assert.match(text.stderr, /Nothing was changed\. To change it now and end these tasks, run:/);
      assert.match(
        text.stderr,
        /To change it once these tasks have ended, run:\n {2}acpx claude set outputStyle Explanatory --session-id \S+ --when-tasks-end/,
      );

      await prompt(rig, id, "echo next");
      assert.equal(
        (await readRecord(rig, id)).pid,
        before.pid,
        "the next turn ran on a new adapter",
      );
      assert.doesNotMatch(await ownerLog(rig, id), /\(reason=settings\)/);
      assert.deepEqual(await liveTaskIds(rig, id), ["n1task"], "the task did not survive");
    } finally {
      await closeSession(rig, id);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// N2 / T2 — consent on an idle owner: ended now and reported, on every sink
// ---------------------------------------------------------------------------------------------

test("N2/T2: --kill-background-tasks on an idle owner ends the task now and reports backgroundTasks + reap, the acpx_event and the agent line", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 n2task");
      const adapter = (await readRecord(rig, id)).pid;
      assert.ok(adapter);

      const set = await setJson(rig, id, ["outputStyle", "Explanatory", "--kill-background-tasks"]);
      assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
      const bg = lastJson(set).backgroundTasks as {
        queried: boolean;
        killed: boolean;
        tasks: Array<{ taskId: string; outcome: string }>;
        reap: { measured: boolean };
      };
      assert.ok(bg, `no backgroundTasks: ${set.stdout}`);
      assert.equal(bg.queried, true);
      assert.equal(bg.killed, true);
      assert.deepEqual(
        bg.tasks.map((task) => task.taskId),
        ["n2task"],
      );
      assert.ok(["ended", "unverified"].includes(bg.tasks[0]?.outcome ?? ""), JSON.stringify(bg));
      assert.equal(typeof bg.reap.measured, "boolean", "no reap in the report");
      // Bound NOW, not at the next turn: the old adapter is already gone.
      await waitFor("the old adapter to exit", () => !isProcessAlive(adapter));
      assert.match(
        await ownerLog(rig, id),
        /queue owner rebound session \S+ before the turn \(reason=settings\); replaced its adapter client in \d+ ms, killing 1 live/,
      );

      const events = await acpxEvents(rig, id);
      const ended = events.find((event) => event.kind === "background_tasks_ended");
      assert.ok(ended, JSON.stringify(events));
      assert.equal(ended.reason, "setting-consented");
      assert.equal(ended.setting, "outputStyle");
      assert.equal(ended.value, "Explanatory");
      assert.deepEqual(
        ended.tasks.map((task) => [task.task_id, task.consented]),
        [["n2task", true]],
      );
      // The chip clears after the entry.
      const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
      assert.match(stream, /"method":"_claude\/backgroundTasks","params":\{[^}]*"tasks":\[\]/);

      await prompt(rig, id, "echo after-consent");
      assert.match(
        `${promptOp(rig, "echo after-consent")?.turnContext ?? ""}${await diag(rig, id)}\nprompts: ${JSON.stringify(readOps(rig).filter((op) => op.method === "session/prompt"))}`,
        /⟦BACKGROUND-TASKS-ENDED⟧ acpx ended 1 of this session's background tasks \(output style changed, with confirmation\): .*\(task n2task\)\. Restart any you still need\./,
      );
      assert.equal((await readRecord(rig, id)).acpx?.applied_output_style, "Explanatory");
    } finally {
      await closeSession(rig, id);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// T3 / T9 — the retry commands run literally; A4
// ---------------------------------------------------------------------------------------------

test("T3/T9/T10: whenTasksEndCommand then retryCommand run through a shell; a waiting value re-sent takes the consent path; the applied value is ungated", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 t3task");
      const adapter = (await readRecord(rig, id)).pid;
      assert.ok(adapter);
      const refusal = lastJson(await setJson(rig, id, ["outputStyle", "Explanatory"]));
      const wait = await rig.sh(String(refusal.whenTasksEndCommand));
      assert.equal(wait.code, 0, `${wait.stdout}\n${wait.stderr}`);
      assert.match(wait.stderr, /the change waits for 1 live background task of \S+ to end/);
      assert.equal((await readRecord(rig, id)).acpx?.session_options?.output_style, "Explanatory");

      // The next turn defers, loudly, and the task lives.
      await prompt(rig, id, "echo waiting");
      assert.equal((await readRecord(rig, id)).pid, adapter, "the waiting style ended the task");
      assert.match(
        await ownerLog(rig, id),
        /deferred rebinding session \S+ \(slots=[^)]*output_style[^)]*\): 1 live background task\(s\) not covered by a consent \(t3task\)/,
      );
      assert.match(
        promptOp(rig, "echo waiting")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧ output style "Explanatory" waits for .*\(task t3task\) to end; this turn runs with "default"\. Apply now: acpx set outputStyle Explanatory --session-id \S+ --kill-background-tasks/,
      );
      const pending = (await acpxEvents(rig, id)).filter(
        (event) => event.kind === "setting_pending",
      );
      assert.equal(pending.length, 1, "one entry per blocking set, not per turn");
      assert.equal(pending[0]?.setting, "outputStyle");
      assert.equal(pending[0]?.value, "Explanatory");

      // T9 (A4): the waiting value is still gated — re-sending it refuses, and the retry ends the task.
      const resent = await setJson(rig, id, ["outputStyle", "Explanatory"]);
      assert.equal(
        resent.code,
        7,
        `a waiting value was a no-op: ${resent.stdout}${await diag(rig, id)}`,
      );
      const now = await rig.sh(String(refusal.retryCommand));
      assert.equal(now.code, 0, `${now.stdout}\n${now.stderr}`);
      assert.match(now.stderr, /\[acpx\] killed 1 live background task of \S+: .*\(t3task\); /);
      await waitFor("the old adapter to exit", () => !isProcessAlive(adapter));

      // T9 second half: the applied value sent back with a task live is ungated and rebuilds nothing.
      await prompt(rig, id, "bg-task 120000 t9task");
      assert.equal((await readRecord(rig, id)).acpx?.applied_output_style, "Explanatory");
      const adapter2 = (await readRecord(rig, id)).pid;
      const back = await setJson(rig, id, ["outputStyle", "Explanatory"]);
      assert.equal(back.code, 0, `${back.stdout}\n${back.stderr}`);
      assert.equal(lastJson(back).backgroundTasks, undefined);
      await prompt(rig, id, "echo still");
      assert.equal((await readRecord(rig, id)).pid, adapter2);
      assert.deepEqual(await liveTaskIds(rig, id), ["t9task"]);
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("T10 (TE floor 3): --when-tasks-end applies the style at the first turn after the task ended — never dropped", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 20000 t10task");
      const set = await setJson(rig, id, ["outputStyle", "Explanatory", "--when-tasks-end"]);
      assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
      const bg = lastJson(set).backgroundTasks as { appliesAt?: string; killed?: boolean };
      assert.ok(bg, `no backgroundTasks: ${set.stdout}${await diag(rig, id)}`);
      assert.equal(bg.appliesAt, "when-tasks-end");
      assert.equal(bg.killed, false);
      // The task completes on its own (the adapter is untouched) ...
      await waitFor("the task's completion", async () =>
        (await readText(sessionFile(rig, id, ".stream.ndjson"))).includes('"subagentId":"t10task"'),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      // ... and the next turn binds the style.
      await prompt(rig, id, "echo applied");
      assert.equal((await readRecord(rig, id)).acpx?.applied_output_style, "Explanatory");
      assert.match(
        await ownerLog(rig, id),
        /rebound session \S+ before the turn \(reason=settings\); .*killing 0 live/,
      );
      // Both flags at once: a usage error.
      const both = await setJson(rig, id, [
        "outputStyle",
        "default",
        "--when-tasks-end",
        "--kill-background-tasks",
      ]);
      assert.notEqual(both.code, 0, `${both.stdout}\n${both.stderr}`);
      assert.match(both.stdout + both.stderr, /cannot be used with option '--when-tasks-end'/);
      const notStyle = await setJson(rig, id, ["profile", "target", "--when-tasks-end"]);
      assert.notEqual(notStyle.code, 0);
      assert.match(
        notStyle.stdout + notStyle.stderr,
        /--when-tasks-end applies to `set outputStyle` only/,
      );
    } finally {
      await closeSession(rig, id);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// N3 / T5 — the kill point defers for a task outside the consent
// ---------------------------------------------------------------------------------------------

test("N3/T5: a consent given mid-turn binds at turn end; a task started after the gate survives the rebind (defer, loud)", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 n3a");
      const adapter = (await readRecord(rig, id)).pid;
      const held = heldTurn(rig, "n3", [120000, "n3b"]);
      const turnText = held.text;
      const turn = rig.cli(["--approve-all", "claude", "prompt", "--session-id", id, turnText]);
      await waitFor("turn two to start", () => promptOp(rig, turnText) !== undefined);

      const set = await setJson(rig, id, ["outputStyle", "Explanatory", "--kill-background-tasks"]);
      assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
      const bg = lastJson(set).backgroundTasks as {
        appliesAt?: string;
        killed?: boolean;
        tasks: Array<{ taskId: string }>;
      };
      assert.equal(bg.appliesAt, "turn-end", JSON.stringify(bg));
      assert.equal(bg.killed, false);
      assert.deepEqual(
        bg.tasks.map((task) => task.taskId),
        ["n3a"],
        "the consent names the gate's set only",
      );

      await held.release();
      assert.equal((await turn).code, 0);
      await waitFor("the turn-end deferral", async () =>
        (await ownerLog(rig, id)).includes("deferred rebinding session"),
      );
      assert.match(await ownerLog(rig, id), /not covered by a consent \(n3b\)/);
      assert.doesNotMatch(
        await ownerLog(rig, id),
        /\(reason=settings\)/,
        "the late task was ended",
      );
      assert.equal((await readRecord(rig, id)).pid, adapter, "the client was replaced");
      // The owner says the log line first and writes the entry afterwards, asynchronously (`reportDeferral`, then
      // `writePendingEvent`): the line is no proof that the entry is there yet, so the entry is waited for itself.
      await waitForEvent(rig, id, "setting_pending");

      await prompt(rig, id, "echo after-defer");
      assert.match(
        promptOp(rig, "echo after-defer")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧ output style "Explanatory"/,
      );
      assert.equal((await readRecord(rig, id)).pid, adapter);
      assert.deepEqual(await liveTaskIds(rig, id), ["n3a", "n3b"]);
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("N3/T5 negative: the wait for the setting_pending entry goes red when only another entry is written, and passes once it is", async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-setter-gate-wait-"));
  try {
    const id = "11111111-1111-4111-8111-111111111111";
    const file = sessionFile({ homeDir }, id, ".messages.ndjson");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const entry = (kind: string) => `${JSON.stringify({ acpx_event: { kind, tasks: [] } })}\n`;
    await fs.writeFile(file, entry("background_tasks_ended"));
    await assert.rejects(
      waitForEvent({ homeDir }, id, "setting_pending", 300),
      /a setting_pending entry in the session's messages never happened within 300 ms/,
    );
    const late = waitForEvent({ homeDir }, id, "setting_pending");
    await fs.appendFile(file, entry("setting_pending"));
    await late;
  } finally {
    await removeTempHome(homeDir);
  }
});

// ---------------------------------------------------------------------------------------------
// N5 / T6 / T7 — LIVE and NO-BIND changes end nothing
// ---------------------------------------------------------------------------------------------

test("N5/T6/T7: a same-route set model and the policy flags with a live task end nothing; the spawn-time --model does not win back", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      // The owner is spawned WITH a model flag: it must not win the live-set value back.
      await prompt(rig, id, "bg-task 120000 n5task", ["--model", "fast-model"]);
      const adapter = (await readRecord(rig, id)).pid;
      for (const args of [
        ["model", "smart-model"],
        ["auto-failover", "off"],
        ["fable-degrade", "on"],
      ]) {
        const set = await setJson(rig, id, args);
        assert.equal(set.code, 0, `${args.join(" ")}: ${set.stdout}\n${set.stderr}`);
        assert.equal(lastJson(set).backgroundTasks, undefined, args.join(" "));
      }
      await prompt(rig, id, "echo next");
      assert.equal((await readRecord(rig, id)).pid, adapter, "a live set rebuilt the client");
      const log = await ownerLog(rig, id);
      assert.doesNotMatch(log, /\(reason=settings\)/);
      assert.match(
        log,
        /bound session \S+ without a rebuild \(slots=[^)]*session_options\.model[^)]*\)/,
      );
      assert.match(log, /session_options\.auto_failover/);
      assert.equal((await readRecord(rig, id)).acpx?.session_options?.model, "smart-model");
      const models = readOps(rig)
        .filter((op) => op.method === "session/set_model")
        .map((op) => op.modelId);
      assert.equal(
        models.at(-1),
        "smart-model",
        `the spawn-time flag won back: ${JSON.stringify(models)}`,
      );
      assert.deepEqual(await liveTaskIds(rig, id), ["n5task"]);
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("N9 (A-5, TE F-6): cancelling a waiting style writes default over an unset slot → no rebuild, no pending line, the task lives", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 600000 n9task");
      const { pid: adapter, acpx } = await readRecord(rig, id);
      assert.equal(acpx?.session_options?.output_style, undefined, "the slot must start unset");
      const wait = await setJson(rig, id, ["outputStyle", "Explanatory", "--when-tasks-end"]);
      assert.equal(wait.code, 0, `${wait.stdout}\n${wait.stderr}`);
      await prompt(rig, id, "echo waiting");
      assert.match(promptOp(rig, "echo waiting")?.turnContext ?? "", /⟦SETTING-PENDING⟧/);

      const cancel = await setJson(rig, id, ["outputStyle", "default"]);
      assert.equal(cancel.code, 0, `${cancel.stdout}\n${cancel.stderr}`);
      await prompt(rig, id, "echo cancelled");
      assert.equal((await readRecord(rig, id)).pid, adapter, await diag(rig, id));
      assert.doesNotMatch(await ownerLog(rig, id), /\(reason=settings\)/);
      assert.doesNotMatch(
        promptOp(rig, "echo cancelled")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧|⟦BACKGROUND-TASKS-ENDED⟧/,
      );
      assert.deepEqual(await liveTaskIds(rig, id), ["n9task"]);
    } finally {
      await closeSession(rig, id);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// N6 / N7 / N8 — Amendment A-4: composing with the mid-turn sets of brick e18c10a3
// ---------------------------------------------------------------------------------------------

const b64 = (spec: unknown) => Buffer.from(JSON.stringify(spec)).toString("base64url");

/** A prompt whose agent runs `script` with sh INSIDE its own turn, as Claude Code's Bash tool does. */
function agentRuns(rig: Rig, script: string, bgTask?: [number, string]): string {
  const prelude = `export HOME='${rig.homeDir}' ACPX_STATE_HOME='${rig.homeDir}' ACPX_NO_CATALOGUE_WARM=1; PATH='${rig.bin}':"$PATH"; `;
  return `run-then-say ${b64({ argv: ["sh", "-c", prelude + script], say: "turn done", ...(bgTask ? { bgTask } : {}) })}`;
}

/** A turn that stays open until `release()` — no sleep to race under load. */
function heldTurn(rig: Rig, name: string, bgTask?: [number, string]) {
  const gate = path.join(rig.homeDir, `${name}.go`);
  return {
    text: agentRuns(rig, `while [ ! -e '${gate}' ]; do sleep 0.1; done`, bgTask),
    release: async () => await fs.writeFile(gate, ""),
  };
}

const isSetOp = (op: Op) =>
  op.method === "session/set_model" || op.method === "session/set_config_option";

test("N6 (A-4): the agent sets its own model and effort mid-turn behind a live task → served from the next turn, same process, task alive, no consent asked", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 600000 n6task");
      const adapter = (await readRecord(rig, id)).pid;
      const before = readOps(rig).length;
      const selfSet = agentRuns(
        rig,
        `acpx --format json claude set effort low --session-id ${id} && acpx --format json claude set model smart-model --session-id ${id}`,
      );
      const turn = await prompt(rig, id, selfSet);
      assert.equal(
        turn.stdout.match(/"pending":true/g)?.length,
        2,
        `not taken mid-turn: ${turn.stdout}`,
      );
      assert.doesNotMatch(turn.stdout, /LIVE_BACKGROUND_TASKS|backgroundTasks/);
      assert.deepEqual(readOps(rig).slice(before).filter(isSetOp), [], "applied inside the turn");

      await prompt(rig, id, "echo served");
      const after = readOps(rig).slice(before);
      const sets = after
        .filter(isSetOp)
        .map((op) => op.modelId ?? `${op.configId}=${String(op.value)}`);
      // Set effort-first, applied model-first: applying a model can clamp the adapter's effort.
      assert.deepEqual(sets, ["smart-model", "effort=low"], await diag(rig, id));
      assert.equal(promptOp(rig, "echo served")?.modelId, "smart-model", "served by the old model");
      assert.equal((await readRecord(rig, id)).pid, adapter, "a new agent process");
      const log = await ownerLog(rig, id);
      assert.doesNotMatch(log, /\(reason=settings\)|deferred rebinding/);
      assert.match(log, /bound session \S+ without a rebuild \(slots=[^)]*session_options\.model/);
      assert.deepEqual(await acpxEvents(rig, id), []);
      assert.deepEqual(await liveTaskIds(rig, id), ["n6task"]);

      await prompt(rig, id, "echo settled");
      assert.equal(
        readOps(rig).slice(before).filter(isSetOp).length,
        2,
        "re-applied on every turn",
      );
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("N7 (A-4): the live process refuses the self-set model → deferred, loud, the turn is served, the task lives", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 600000 n7task");
      const adapter = (await readRecord(rig, id)).pid;
      await prompt(rig, id, agentRuns(rig, `acpx claude set model smart-model --session-id ${id}`));
      await prompt(rig, id, "echo deferred");
      const log = await ownerLog(rig, id);
      assert.match(log, /could not apply model "smart-model" to the live session/);
      assert.match(log, /deferred rebinding session \S+ \(slots=session_options\.model\)/);
      assert.doesNotMatch(log, /\(reason=settings\)/);
      const pending = (await acpxEvents(rig, id)).filter(
        (event) => event.kind === "setting_pending",
      );
      assert.deepEqual(
        pending.map((event) => [event.setting, event.value]),
        [["model", "smart-model"]],
      );
      assert.match(
        promptOp(rig, "echo deferred")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧ model "smart-model" waits for .*n7task/,
      );
      assert.equal((await readRecord(rig, id)).pid, adapter);
      assert.deepEqual(await liveTaskIds(rig, id), ["n7task"]);
    } finally {
      await closeSession(rig, id);
    }
  }, "--set-session-model-fails");
});

/** Makes `smart-model` an OpenRouter-only id of this home: setting it changes the provider route. */
async function routeSmartModelToOpenRouter(rig: Rig): Promise<void> {
  await fs.writeFile(
    path.join(rig.homeDir, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [{ id: "smart-model", name: "Smart" }],
    }),
  );
}

test("N8 (A-4): a route-changing model mid-turn with a live task is refused without the flag, and bound at the turn's end with it", async () => {
  await withRig(async (rig) => {
    await routeSmartModelToOpenRouter(rig);
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 600000 n8task");
      const { pid: adapter, acpx } = await readRecord(rig, id);
      assert.ok(adapter);
      const held = heldTurn(rig, "n8");
      const turn = rig.cli(["--approve-all", "claude", "prompt", "--session-id", id, held.text]);
      await waitFor("the turn to start", () => promptOp(rig, held.text) !== undefined);

      const refused = await setJson(rig, id, ["model", "smart-model"]);
      assert.equal(refused.code, 7, `${refused.stdout}\n${refused.stderr}`);
      assert.equal(lastJson(refused).setting, "model");
      assert.equal(lastJson(refused).whenTasksEndFlag, undefined);
      assert.equal(
        (await readRecord(rig, id)).acpx?.session_options?.model,
        acpx?.session_options?.model,
      );

      const set = await setJson(rig, id, ["model", "smart-model", "--kill-background-tasks"]);
      assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
      const json = lastJson(set) as {
        pending?: boolean;
        backgroundTasks?: { appliesAt?: string; killed?: boolean };
      };
      assert.equal(json.pending, true);
      assert.equal(json.backgroundTasks?.appliesAt, "turn-end", set.stdout);
      assert.equal(json.backgroundTasks?.killed, false);
      assert.equal(isProcessAlive(adapter), true, "ended inside the turn");

      await held.release();
      assert.equal((await turn).code, 0);
      await waitFor("the turn-end bind", () => !isProcessAlive(adapter));
      await waitFor("its entry", async () => (await acpxEvents(rig, id)).length > 0);
      const [ended] = await acpxEvents(rig, id);
      assert.deepEqual(
        [ended?.kind, ended?.reason, ended?.setting, ended?.value],
        ["background_tasks_ended", "setting-consented", "model", "smart-model"],
      );
      assert.equal(
        readOps(rig).filter((op) => op.method === "session/set_model").length,
        0,
        "sent to the old process",
      );
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("N8 race (A-4): a route change taken mid-turn with no task live, then a task starts in that turn → the kill point defers, loudly; its own Apply-now command binds it", async () => {
  await withRig(async (rig) => {
    await routeSmartModelToOpenRouter(rig);
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "echo warm");
      const adapter = (await readRecord(rig, id)).pid;
      assert.ok(adapter);
      const held = heldTurn(rig, "n8race", [600000, "n8late"]);
      const turn = rig.cli(["--approve-all", "claude", "prompt", "--session-id", id, held.text]);
      await waitFor("the turn to start", () => promptOp(rig, held.text) !== undefined);
      const set = await setJson(rig, id, ["model", "smart-model"]);
      assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
      assert.equal(lastJson(set).pending, true);
      await held.release();
      assert.equal((await turn).code, 0);

      await prompt(rig, id, "echo deferred");
      assert.equal((await readRecord(rig, id)).pid, adapter, await diag(rig, id));
      const notice = promptOp(rig, "echo deferred")?.turnContext ?? "";
      assert.match(notice, /⟦SETTING-PENDING⟧ model "smart-model" waits for .*n8late/);
      assert.equal((await acpxEvents(rig, id))[0]?.kind, "setting_pending");
      assert.deepEqual(await liveTaskIds(rig, id), ["n8late"]);
      const applyNow = /Apply now: (acpx .*--kill-background-tasks)/.exec(notice)?.[1];
      assert.ok(applyNow, notice);
      const now = await rig.sh(applyNow);
      assert.equal(now.code, 0, `${now.stdout}\n${now.stderr}`);
      assert.match(now.stderr, /killed 1 live background task/);
      await waitFor("the old adapter to exit", () => !isProcessAlive(adapter));
    } finally {
      await closeSession(rig, id);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// T4 / N4 — automatic kills are never silent
// ---------------------------------------------------------------------------------------------

test("T4/N4: a lock switch before a turn ends the task loudly — owner.log, acpx_event lock-switch, the agent line in that very turn", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 t4task");
      assert.equal((await readRecord(rig, id)).acpx?.session_options?.profile, "dflt");
      await writeTranscript(rig, id, "dflt");
      // F-7: a style waits for the very task the switch is about to end.
      const waiting = await setJson(rig, id, ["outputStyle", "Explanatory", "--when-tasks-end"]);
      assert.equal(waiting.code, 0, `${waiting.stdout}\n${waiting.stderr}`);
      await writeRegistry(rig.subsDir, { dflt: true });
      await prompt(rig, id, "echo locked");
      const log = await ownerLog(rig, id);
      assert.match(log, /switched session \S+ to target before the turn \(by lock\)/, log);
      assert.match(
        log,
        /ended 1 live background task\(s\) of session \S+ \(reason=lock-switch\): t4task \(not consented\)/,
      );
      const ended = (await acpxEvents(rig, id)).find(
        (event) => event.kind === "background_tasks_ended",
      );
      assert.ok(ended);
      assert.equal(ended.reason, "lock-switch");
      assert.equal(ended.to, "target");
      assert.deepEqual(
        ended.tasks.map((task) => [task.task_id, task.consented]),
        [["t4task", false]],
      );
      assert.match(
        promptOp(rig, "echo locked")?.turnContext ?? "",
        /⟦BACKGROUND-TASKS-ENDED⟧ .*the subscription .* is locked/,
      );
      assert.doesNotMatch(
        promptOp(rig, "echo locked")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧/,
        "one turn said the task is waited for AND ended",
      );
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("F-1/R4: an UNCONSENTED account write (a CLI without the gate) with a live task → setting-changed, named after the profile, no 'person'", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 r4task");
      assert.equal((await readRecord(rig, id)).acpx?.session_options?.profile, "dflt");
      await writeTranscript(rig, id, "dflt");
      await writeTranscript(rig, id, "target");
      // What an older CLI (or the gate's 2 s fail-open) leaves behind: a pending style, then a profile
      // move written to the record — no consent, no bind_settings, the owner untouched.
      const file = sessionFile(rig, id, ".json");
      const disk = JSON.parse(await fs.readFile(file, "utf8")) as {
        acpx: {
          session_options?: Record<string, unknown>;
          desired_config_options?: Record<string, unknown>;
        };
      };
      disk.acpx.session_options = {
        ...disk.acpx.session_options,
        output_style: "Explanatory",
        profile: "target",
      };
      disk.acpx.desired_config_options = {
        ...disk.acpx.desired_config_options,
        outputStyle: "Explanatory",
      };
      await fs.writeFile(file, `${JSON.stringify(disk, null, 2)}\n`);

      await prompt(rig, id, "echo after-old-cli");
      const log = await ownerLog(rig, id);
      assert.match(
        log,
        /ended 1 live background task\(s\) of session \S+ \(reason=setting-changed\): r4task \(not consented\)/,
        log,
      );
      const ended = (await acpxEvents(rig, id)).find(
        (event) => event.kind === "background_tasks_ended",
      );
      assert.ok(ended, await diag(rig, id));
      assert.equal(ended.reason, "setting-changed");
      assert.equal(
        ended.setting,
        "profile",
        "named after the first differing slot, not the forcing one",
      );
      assert.equal(ended.value, "target");
      assert.deepEqual(
        ended.tasks.map((task) => [task.task_id, task.consented]),
        [["r4task", false]],
      );
      const summary = ended.summary ?? "";
      assert.match(
        summary,
        /profile changed without a confirmation covering these background tasks/,
      );
      const line = promptOp(rig, "echo after-old-cli")?.turnContext ?? "";
      assert.match(
        line,
        /⟦BACKGROUND-TASKS-ENDED⟧ .*\(profile changed without a confirmation covering these tasks\)/,
      );
      for (const text of [summary, line]) {
        assert.doesNotMatch(text, /person/i);
      }
    } finally {
      await closeSession(rig, id);
    }
  });
});

test("N4 structural: the one turn-boundary exit and every in-place client replacement report through K5; a planted silent site is flagged", async () => {
  const source = await fs.readFile(
    path.join(SRC_DIR, "cli/session/queue-owner-runtime.ts"),
    "utf8",
  );
  const silentSites = (text: string): string[] => {
    const found: string[] = [];
    const exit = text.indexOf("if (recycleOwnerAfterTask) {");
    const exitEnd = text.indexOf("break;", exit);
    if (exit < 0 || !text.slice(exit, exitEnd).includes("reportBackgroundTasksEnded(")) {
      found.push("turn-boundary exit");
    }
    for (
      let at = text.indexOf("replaceSharedClientInPlace(");
      at >= 0;
      at = text.indexOf("replaceSharedClientInPlace(", at + 1)
    ) {
      if (text.slice(Math.max(0, at - 15), at).endsWith("function ")) {
        continue;
      }
      const call = text.slice(at, text.indexOf("});", at));
      if (!call.includes("onEnded:")) {
        found.push(`replaceSharedClientInPlace at line ${text.slice(0, at).split("\n").length}`);
      }
    }
    return found;
  };
  assert.deepEqual(silentSites(source), []);
  const planted = `${source}\nasync function plantedSwitch(x: never) {\n  await replaceSharedClientInPlace({ options: x });\n}\n`;
  assert.equal(
    silentSites(planted).length,
    1,
    "the guard did not flag a planted silent replacement",
  );
});

test("N4 unit: every kill reason writes its acpx_event (snake_case, synthetic) and only a surviving owner arms the agent line", async () => {
  await withTempHome(async (homeDir) => {
    const reasons: BackgroundTasksEndedReason[] = [
      "setting-consented",
      "setting-changed",
      "lock-switch",
      "selection",
      "failover",
      "fable-degrade",
      "lock-blocked",
      "agent-command-refused",
    ];
    const sessionId = "n4-unit";
    const file = path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const record = makeSessionRecord({
      acpxRecordId: sessionId,
      acpSessionId: `${sessionId}-acp`,
      agentCommand: "node /opt/claude-agent-acp/dist/index.js",
      cwd: homeDir,
    });
    await fs.writeFile(file, `${JSON.stringify(serializeSessionRecordForDisk(record), null, 2)}\n`);
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      for (const reason of reasons) {
        await reportBackgroundTasksEnded({
          sessionId,
          reason,
          tasks: [
            {
              taskId: `t-${reason}`,
              taskType: "local_bash",
              toolName: "Bash",
              description: "watch",
            },
          ],
          consentedTaskIds: reason === "setting-consented" ? [`t-${reason}`] : [],
          from: "a",
          to: "b",
          ownerSurvives: reason === "lock-switch",
        });
      }
    } finally {
      process.stderr.write = stderr;
    }
    const messages = (await resolveSessionRecord(sessionId)).messages;
    const events = messages.flatMap((message) =>
      message !== "Resume" && "Agent" in message && message.Agent.acpx_event ? [message.Agent] : [],
    );
    assert.deepEqual(
      events.map((agent) => agent.acpx_event?.reason),
      reasons,
    );
    for (const agent of events) {
      assert.equal(agent.synthetic, true, "an untagged breadcrumb counts as real history");
      assert.ok(
        Object.keys(agent.acpx_event?.tasks[0] ?? {}).every((key) => /^[a-z][a-z0-9_]*$/.test(key)),
      );
    }
    assert.equal(events[0]?.acpx_event?.tasks[0]?.consented, true);
    assert.equal(events[1]?.acpx_event?.tasks[0]?.consented, false);
    for (const agent of events) {
      // Amendment A-2 / TE R6: acpx cannot know who passed the flag — an agent may.
      assert.doesNotMatch(agent.acpx_event?.summary ?? "", /person/i, agent.acpx_event?.reason);
    }
    const notice = takeBackgroundTaskNotices(sessionId);
    assert.match(
      notice ?? "",
      /^⟦BACKGROUND-TASKS-ENDED⟧ acpx ended 1 of this session's background tasks \(the subscription a is locked; the session moved to b\)/,
    );
    assert.doesNotMatch(
      notice ?? "",
      /hit its limit/,
      "an exiting owner armed a line it cannot deliver",
    );
  });
});

test("A-2 unit (TE F-1, R3, R6): the reason splits on consent coverage, the forcing slot names the change, no 'person'", async () => {
  const task = (taskId: string) => ({ taskId, taskType: "local_bash", description: taskId });
  // R3: consent for {A}, B started late → at least one ended task was not covered.
  const consentA = { taskIds: ["A"], slots: { "session_options.profile": "subB" } };
  assert.equal(settingsKillReason([task("A"), task("B")], consentA), "setting-changed");
  assert.equal(settingsKillReason([task("A")], consentA), "setting-consented");
  // F-1: no consent at all (an old CLI's `set profile`, or the gate's fail-open).
  assert.equal(settingsKillReason([task("A")], undefined), "setting-changed");

  const base = makeSessionRecord({
    acpxRecordId: "a2",
    acpSessionId: "a2",
    agentCommand: "node /opt/claude-agent-acp/dist/index.js",
    cwd: "/",
    acpx: {
      session_options: { profile: "subA", model: "sonnet" },
      applied_output_style: "default",
    },
  });
  const bound = settingsBindingFingerprint(base);
  const style = {
    session_options: { ...base.acpx?.session_options, output_style: "Explanatory" },
    desired_config_options: { outputStyle: "Explanatory" },
  };
  // F-1: a pending style AND an account change → the account forced the rebuild.
  const both = {
    ...base,
    acpx: {
      ...base.acpx,
      ...style,
      session_options: { ...style.session_options, profile: "subB" },
    },
  };
  assert.deepEqual(forcingSetting(bound, both), {
    setting: "profile",
    label: "profile",
    value: "subB",
  });
  assert.deepEqual(forcingSetting(bound, { ...base, acpx: { ...base.acpx, ...style } }), {
    setting: "outputStyle",
    label: "output style",
    value: "Explanatory",
  });
  const model = {
    ...base,
    acpx: { ...base.acpx, session_options: { ...base.acpx?.session_options, model: "or/x" } },
  };
  assert.equal(forcingSetting(bound, model)?.setting, "model");

  await withTempHome(async (homeDir) => {
    const sessionId = "a2-wording";
    const file = path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const record = makeSessionRecord({
      acpxRecordId: sessionId,
      acpSessionId: `${sessionId}-acp`,
      agentCommand: "node /opt/claude-agent-acp/dist/index.js",
      cwd: homeDir,
    });
    await fs.writeFile(file, `${JSON.stringify(serializeSessionRecordForDisk(record), null, 2)}\n`);
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const notices: string[] = [];
    try {
      for (const reason of ["setting-consented", "setting-changed"] as const) {
        await reportBackgroundTasksEnded({
          sessionId,
          reason,
          tasks: [task("A")],
          consentedTaskIds: reason === "setting-consented" ? ["A"] : [],
          setting: { setting: "profile", label: "profile", value: "subB" },
          ownerSurvives: true,
        });
        notices.push(takeBackgroundTaskNotices(sessionId) ?? "");
      }
    } finally {
      process.stderr.write = stderr;
    }
    // R6: the flag may have been passed by an agent — "with confirmation", never "a person".
    assert.match(notices[0] ?? "", /\(profile changed, with confirmation\)/);
    assert.match(
      notices[1] ?? "",
      /\(profile changed without a confirmation covering these tasks\)/,
    );
    const events = (await resolveSessionRecord(sessionId)).messages.flatMap((message) =>
      message !== "Resume" && "Agent" in message && message.Agent.acpx_event
        ? [message.Agent.acpx_event]
        : [],
    );
    assert.deepEqual(
      events.map((event) => [event.reason, event.setting, event.value]),
      [
        ["setting-consented", "profile", "subB"],
        ["setting-changed", "profile", "subB"],
      ],
    );
    for (const text of [...notices, ...events.map((event) => event.summary)]) {
      assert.doesNotMatch(text, /person/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// T5 / T8 — the kill-point decision, unit level
// ---------------------------------------------------------------------------------------------

test("T5/T8 unit: consent covers {A}; with B live a style waits, an account rebuilds now", async () => {
  const base = makeSessionRecord({
    acpxRecordId: "kp",
    acpSessionId: "kp",
    agentCommand: "node /opt/claude-agent-acp/dist/index.js",
    cwd: "/",
    acpx: { session_options: { profile: "subA" }, applied_output_style: "default" },
  });
  const task = (taskId: string) => ({ taskId, taskType: "local_bash", description: taskId });
  let live = [task("A"), task("B")];
  const binder = () =>
    createOwnerSettingsBinder({
      sessionId: "kp",
      initialRecord: base,
      liveTasks: () => live,
      isRouted: async () => false,
      applyLive: async () => false,
    });
  const style = {
    ...base,
    acpx: {
      ...base.acpx,
      session_options: { ...base.acpx?.session_options, output_style: "Explanatory" },
      desired_config_options: { outputStyle: "Explanatory" },
    },
  };
  const consent = {
    taskIds: ["A"],
    slots: {
      "session_options.output_style": "Explanatory",
      "desired_config_options.outputStyle": "Explanatory",
    },
  };
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const styleBinder = binder();
    styleBinder.setConsent(consent);
    assert.equal(await styleBinder.check(style), "folded", "a task outside the consent was ended");
    assert.notEqual(styleBinder.bound(), settingsBindingFingerprint(style), "the style was bound");
    live = [task("A")];
    assert.equal(await styleBinder.check(style), "rebind", "a covering consent did not rebuild");
    // A consent for another value does not cover this one.
    styleBinder.setConsent({ ...consent, slots: { "session_options.output_style": "Learning" } });
    assert.equal(await styleBinder.check(style), "folded");
    // No consent at all: waits.
    const bare = binder();
    assert.equal(await bare.check(style), "folded");

    live = [task("A"), task("B")];
    const account = { ...base, acpx: { ...base.acpx, session_options: { profile: "subB" } } };
    const accountBinder = binder();
    accountBinder.setConsent({ taskIds: ["A"], slots: { "session_options.profile": "subB" } });
    assert.equal(await accountBinder.check(account), "rebind", "D6: an account rebind waited");

    // A principal alone waits, consent or not; with 0 tasks everything rebinds as before.
    const owner = { ...base, metadata: { principal_id: "p-1" } };
    const principalBinder = binder();
    principalBinder.setConsent({ taskIds: ["A", "B"], slots: {} });
    assert.equal(await principalBinder.check(owner), "folded");
    live = [];
    assert.equal(await principalBinder.check(owner), "rebind");
  } finally {
    process.stderr.write = stderr;
    takeBackgroundTaskNotices("kp");
  }
});

test("A-4 unit: model before effort; an unchanged effort is re-sent after a model move; the memo ends with each check", async () => {
  const withModel = (model: string, effort?: string) =>
    makeSessionRecord({
      acpxRecordId: "a4",
      acpSessionId: "a4",
      agentCommand: "node /opt/claude-agent-acp/dist/index.js",
      cwd: "/",
      acpx: {
        session_options: { model, ...(effort ? { effort } : {}) },
        ...(effort ? { desired_config_options: { effort } } : {}),
      },
    });
  const sent: string[] = [];
  const binder = createOwnerSettingsBinder({
    sessionId: "a4",
    initialRecord: withModel("sonnet", "low"),
    liveTasks: () => [{ taskId: "A", taskType: "local_bash", description: "watch" }],
    isRouted: async () => false,
    applyLive: async (setting) => {
      sent.push(setting.value);
      return true;
    },
  });
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    assert.equal(await binder.check(withModel("opus", "high")), "folded");
    assert.deepEqual(sent.splice(0), ["opus", "high"]);
    assert.equal(await binder.check(withModel("haiku", "high")), "folded");
    assert.deepEqual(sent.splice(0), ["haiku", "high"], "a model move can clamp the effort");

    // An idle set applied opus live; a one-turn `--model sonnet` then moved the process away from it.
    binder.noteLiveApplied("session_options.model", "opus");
    assert.equal(await binder.check(withModel("opus", "high")), "folded");
    sent.length = 0;
    binder.setBound(settingsBindingFingerprint(withModel("sonnet", "high")));
    assert.equal(await binder.check(withModel("opus", "high")), "folded");
    assert.deepEqual(sent, ["opus", "high"], "a stale memo vouched for a model nobody sent");
  } finally {
    process.stderr.write = stderr;
  }
});

// ---------------------------------------------------------------------------------------------
// T11 — an owner that cannot take the consent
// ---------------------------------------------------------------------------------------------

test("T11: an owner answering QUEUE_REQUEST_INVALID to bind_settings → consentDelivered:false and a WARNING", async () => {
  await withTempHome(async (homeDir) => {
    const sessionId = "t11-old-owner";
    const file = path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const record = makeSessionRecord({
      acpxRecordId: sessionId,
      acpSessionId: `${sessionId}-acp`,
      agentCommand: "node /opt/claude-agent-acp/dist/index.js",
      cwd: homeDir,
      acpx: { applied_output_style: "default" },
    });
    await fs.writeFile(file, `${JSON.stringify(serializeSessionRecordForDisk(record), null, 2)}\n`);
    const seen: string[] = [];
    const server = createSingleRequestServer((socket, request) => {
      seen.push(request.type);
      if (request.type === "bind_settings") {
        // Exactly what a pre-7312b7d5 owner answers an unknown verb.
        socket.write(
          `${JSON.stringify({ type: "error", requestId: "unknown", code: "RUNTIME", detailCode: "QUEUE_REQUEST_INVALID", origin: "queue", message: "Invalid queue request" })}\n`,
        );
      } else {
        socket.write(`${JSON.stringify({ type: "accepted", requestId: request.requestId })}\n`);
        socket.write(
          `${JSON.stringify({ type: "query_active_turn_result", requestId: request.requestId, active: false })}\n`,
        );
      }
      socket.end();
    });
    const keeper = await startKeeperProcess();
    const { lockPath, socketPath } = queuePaths(homeDir, sessionId);
    await listenServer(server, socketPath);
    const processIdentity = keeper.pid
      ? await readQueueOwnerProcessIdentity(keeper.pid)
      : undefined;
    await writeQueueOwnerLock({
      lockPath,
      pid: keeper.pid,
      sessionId,
      socketPath,
      processIdentity,
    });
    const stderr = process.stderr.write;
    let warned = "";
    process.stderr.write = ((chunk: string) => {
      warned += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      const result = await setSessionOutputStyle({
        sessionId,
        outputStyle: "Explanatory",
        backgroundTaskConsent: {
          tasks: [{ taskId: "t11", taskType: "local_bash", description: "watch" }],
          slots: { "session_options.output_style": "Explanatory" },
        },
      });
      assert.ok(seen.includes("bind_settings"), `the consent was never sent: ${seen.join(",")}`);
      assert.equal(
        result.backgroundTasks?.consentDelivered,
        false,
        JSON.stringify(result.backgroundTasks),
      );
      assert.equal(result.backgroundTasks?.killed, false);
      assert.equal(result.ownerRebind, "next-turn");
      assert.match(warned, /WARNING: the owner of t11-old-owner could not take the consent/);
    } finally {
      process.stderr.write = stderr;
      await closeServer(server);
      stopProcess(keeper);
    }
  });
});

test("T11 text: the K2 refusal text, verbatim shape", () => {
  const record = makeSessionRecord({
    acpxRecordId: "rid",
    acpSessionId: "rid",
    agentCommand: "node /opt/claude-agent-acp/dist/index.js",
    cwd: "/",
  });
  const refusal = backgroundTasksRefusal(
    {
      record,
      explicitAgentName: "claude",
      verb: "set",
      set: { setting: "outputStyle", value: "Explanatory" },
    },
    [
      {
        taskId: "b1gq8csg3",
        taskType: "monitor",
        toolName: "Monitor",
        description: "sleep watcher",
        startedAt: new Date(0).toISOString(),
      },
    ],
  );
  assert.equal(
    liveBackgroundTasksRefusalText(refusal, 444_000),
    [
      "set outputStyle: LIVE_BACKGROUND_TASKS: refused: session rid has 1 live background task that applying this output style would end (it needs a new agent process):",
      '  - Monitor "sleep watcher" (task b1gq8csg3, running 7m24s)',
      "Nothing was changed. To change it now and end these tasks, run:",
      "  acpx claude set outputStyle Explanatory --session-id rid --kill-background-tasks",
      "To change it once these tasks have ended, run:",
      "  acpx claude set outputStyle Explanatory --session-id rid --when-tasks-end",
      "",
    ].join("\n"),
  );
});

// ---------------------------------------------------------------------------------------------
// Amendment A-3 (TE F-5) — "waits" only where the owner can wait
// ---------------------------------------------------------------------------------------------

test("A-3: a new owner's lease lists bind_settings (ownerSupportsSettingsDefer); one without it does not", async () => {
  await withTempHome(async () => {
    const lease = await tryAcquireQueueOwnerLease("a3-new-owner");
    assert(lease);
    try {
      const record = await readQueueOwnerRecord("a3-new-owner");
      assert.ok(record?.protocolFeatures?.includes("bind_settings"), JSON.stringify(record));
      assert.equal(ownerSupportsSettingsDefer(record), true);
    } finally {
      await releaseQueueOwnerLease(lease);
    }
    assert.equal(ownerSupportsSettingsDefer(undefined), false);
    assert.equal(
      ownerSupportsSettingsDefer({ protocolFeatures: ["submit_prompt_batch"] } as never),
      false,
    );
  });
});

test("A-3 (F-5): owner lease WITHOUT bind_settings + a live task — --when-tasks-end refuses WHEN_TASKS_END_UNAVAILABLE and writes nothing; the plain refusal offers no wait; --kill-background-tasks is unchanged", async () => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-a3-old-owner-"));
  const sessionId = "a3-old-owner";
  const seen: string[] = [];
  const server = createSingleRequestServer((socket, request) => {
    seen.push(request.type);
    if (request.type === "bind_settings") {
      // What a pre-7312b7d5 owner answers an unknown verb.
      socket.write(
        `${JSON.stringify({ type: "error", requestId: "unknown", code: "RUNTIME", detailCode: "QUEUE_REQUEST_INVALID", origin: "queue", message: "Invalid queue request" })}\n`,
      );
      socket.end();
      return;
    }
    socket.write(`${JSON.stringify({ type: "accepted", requestId: request.requestId })}\n`);
    socket.write(
      `${JSON.stringify(
        request.type === "query_background_tasks"
          ? {
              type: "query_background_tasks_result",
              requestId: request.requestId,
              source: "adapter",
              tasks: [
                {
                  taskId: "a3task",
                  taskType: "local_bash",
                  toolName: "Bash",
                  description: "watch",
                },
              ],
              monitorCommands: [],
            }
          : { type: "query_active_turn_result", requestId: request.requestId, active: false },
      )}\n`,
    );
    socket.end();
  });
  const keeper = await startKeeperProcess();
  try {
    const record = makeSessionRecord({
      acpxRecordId: sessionId,
      acpSessionId: sessionId,
      agentCommand: "node /opt/claude-agent-acp/dist/index.js",
      cwd: homeDir,
      acpx: {
        applied_output_style: "default",
        config_options: [
          {
            id: "outputStyle",
            name: "Output style",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "default" },
              { value: "Explanatory", name: "Explanatory" },
            ],
          },
        ] as never,
      },
    });
    const file = path.join(homeDir, ".acpx", "sessions", `${sessionId}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(serializeSessionRecordForDisk(record), null, 2)}\n`);
    const { lockPath, socketPath } = queuePaths(homeDir, sessionId);
    await listenServer(server, socketPath);
    const processIdentity = keeper.pid
      ? await readQueueOwnerProcessIdentity(keeper.pid)
      : undefined;
    // A lease as a pre-7312b7d5 owner writes it: protocolFeatures without bind_settings.
    await writeQueueOwnerLock({
      lockPath,
      pid: keeper.pid,
      sessionId,
      socketPath,
      processIdentity,
    });
    const lease = JSON.parse(await fs.readFile(lockPath, "utf8")) as Record<string, unknown>;
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ ...lease, protocolFeatures: ["submit_prompt_batch"] })}\n`,
    );
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
    for (const key of Object.keys(env)) {
      if (
        key.startsWith("ACPX_SESSION_") ||
        key.startsWith("ACPX_PARENT_") ||
        key === "ACPX_STATE_HOME" ||
        key === "ACPX_BRICK" ||
        key === "ACPX_SUBSCRIPTION"
      ) {
        delete env[key];
      }
    }
    const cli = async (args: string[]) =>
      await run(process.execPath, [CLI_PATH, "--format", "json", ...args], env, homeDir);
    const styleOnDisk = async () =>
      (JSON.parse(await fs.readFile(file, "utf8")) as { acpx?: SessionAcpxState }).acpx
        ?.session_options?.output_style;

    const wait = await cli([
      "set",
      "outputStyle",
      "Explanatory",
      "--when-tasks-end",
      "--session-id",
      sessionId,
    ]);
    assert.equal(wait.code, 7, `${wait.stdout}\n${wait.stderr}`);
    const waitJson = lastJson(wait);
    assert.equal(waitJson.code, "WHEN_TASKS_END_UNAVAILABLE");
    assert.equal(waitJson.setting, "outputStyle");
    assert.match(
      String(waitJson.error),
      /older acpx and cannot hold the change until its tasks end/,
    );
    assert.equal(await styleOnDisk(), undefined, "a refused --when-tasks-end wrote the style");
    assert.ok(!seen.includes("bind_settings"));

    const plain = await cli(["set", "outputStyle", "Explanatory", "--session-id", sessionId]);
    assert.equal(plain.code, 7, `${plain.stdout}\n${plain.stderr}`);
    const plainJson = lastJson(plain);
    assert.equal(plainJson.code, "LIVE_BACKGROUND_TASKS");
    assert.equal(
      plainJson.whenTasksEndFlag,
      undefined,
      "a wait was offered on an owner that cannot wait",
    );
    assert.equal(plainJson.whenTasksEndCommand, undefined);
    assert.doesNotMatch(String(plainJson.error), /--when-tasks-end/);
    assert.equal(await styleOnDisk(), undefined);

    const kill = await cli([
      "set",
      "outputStyle",
      "Explanatory",
      "--kill-background-tasks",
      "--session-id",
      sessionId,
    ]);
    assert.equal(kill.code, 0, `${kill.stdout}\n${kill.stderr}`);
    const bg = lastJson(kill).backgroundTasks as { consentDelivered?: boolean } | undefined;
    assert.equal(bg?.consentDelivered, false, kill.stdout);
    assert.match(kill.stderr, /WARNING: the owner of a3-old-owner could not take the consent/);
    assert.equal(await styleOnDisk(), "Explanatory");
  } finally {
    await closeServer(server);
    stopProcess(keeper);
    await removeTempHome(homeDir);
  }
});

// ---------------------------------------------------------------------------------------------
// T12 / T13 — the waits
// ---------------------------------------------------------------------------------------------

test("T12: cwd-missing with a live task keeps the owner; turns stay refused; nothing is killed", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 t12task");
      const ownerPid = (
        JSON.parse(await fs.readFile(queuePaths(rig.homeDir, id).lockPath, "utf8")) as {
          pid: number;
        }
      ).pid;
      const adapter = (await readRecord(rig, id)).pid;
      await fs.rm(rig.cwd, { recursive: true, force: true });
      const refused = await rig.cli(
        ["claude", "prompt", "--session-id", id, "echo gone"],
        rig.homeDir,
      );
      assert.notEqual(refused.code, 0, "the turn ran in a missing folder");
      await waitFor("the keep line", async () =>
        /keeps session \S+ \(reason=session-cwd-missing\): 1 live/.test(await ownerLog(rig, id)),
      );
      assert.doesNotMatch(
        await ownerLog(rig, id),
        /recycling session \S+ after turn \(reason=session-cwd-missing\)/,
      );
      assert.equal(isProcessAlive(ownerPid), true, "the owner exited");
      assert.ok(adapter && isProcessAlive(adapter), "the adapter (and its task) died");
    } finally {
      await fs.mkdir(rig.cwd, { recursive: true });
      await closeSession(rig, id);
    }
  });
});

test("T13: set-owner with a live task rebuilds nothing until the task has ended", async () => {
  await withRig(async (rig) => {
    const person = {
      id: "p-fb566154c0bf245b7538",
      name: "Daniel Laatz",
      handle: "laatz",
      former_handles: [],
    };
    await fs.writeFile(
      path.join(rig.homeDir, ".acpx", "people.json"),
      JSON.stringify({ v: 1, people: { [person.id]: person } }),
    );
    const id = await newSession(rig);
    try {
      await prompt(rig, id, "bg-task 120000 t13task");
      const adapter = (await readRecord(rig, id)).pid;
      const set = await rig.cli([
        "--format",
        "json",
        "people",
        "set-owner",
        "laatz",
        "--session",
        id,
      ]);
      assert.equal(set.code, 0, set.stderr);
      await prompt(rig, id, "echo owner-after");
      assert.equal((await readRecord(rig, id)).pid, adapter, "the owner change ended the task");
      const log = await ownerLog(rig, id);
      assert.match(
        log,
        /deferred rebinding session \S+ \(slots=metadata\.principal_id,metadata\.principal_name\)/,
      );
      assert.equal((await acpxEvents(rig, id)).length, 0, "a principal wait wrote an entry");
      assert.doesNotMatch(
        promptOp(rig, "echo owner-after")?.turnContext ?? "",
        /⟦SETTING-PENDING⟧|⟦BACKGROUND-TASKS-ENDED⟧/,
      );
    } finally {
      await closeSession(rig, id);
    }
  });
});
