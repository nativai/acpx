// brick be6af6a4 — a person's Stop, through a REAL `__queue-owner` with the mock adapter. A stand-in
// `workbench-exec` first in PATH is the client: it keeps the real one's shape (a bash whose argv[1] is
// `workbench-exec`, a child whose comm is `ssh` and whose argv ends in `bash -s`), and records every ending
// step it is asked for.
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { scopeHarnessConfigDirRootForCli } from "./config-dir-root-isolation.js";
import { allEntries, rigTaskFile, waitFor as waitForWithin } from "./reap-rig.js";
import { removeTempHome } from "./temp-home.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

// `ending.sh` in the rig decides what an ending step answers; the row writes it. The "remote" command is a
// process of its own session, as deaf to the client's end as the real one.
const STAND_IN = `#!/usr/bin/env bash
rig="$(dirname "$(dirname "$0")")" # an ending step gets none of our environment
if [[ -n "\${ACPX_WORKBENCH_ENDING_STEP:-}" ]]; then
  echo "$(date +%s%3N) broker=$NV_WBX_BROKER_URL record=\${ACPX_SESSION_RECORD_ID:-none} own=$8 $1" >> "$rig/calls"
  . "$rig/ending.sh"
  exit
fi
setsid sh -c 'echo $$ > "$0/remote"; while :; do sleep 0.1; done' "$rig" >/dev/null 2>&1 &
own=""
[ -e "$rig/own-connection" ] && own="exec 9<>/dev/tcp/127.0.0.1/2222; " # a TCP socket of its own
"$rig/ssh" -c "$own"'echo $$ > "$0"; while :; do sleep 0.05; done' "$rig/payload" bash -s &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null || true' INT TERM HUP
while :; do wait "$pid"; kill -0 "$pid" 2>/dev/null || break; done
`;

const CONFIRMS = `kill -9 -- -$(cat "$rig/remote" 2>/dev/null) 2>/dev/null; echo '{"v":1,"ended":1,"left":0,"unknown":0}'`;
const REFUSES = "exit 75";
const REFUSES_UNTIL_UP = `[ -e "$rig/up" ] || exit 75; ${CONFIRMS}`;
const ENDED = "The command has ended.";
const UNCONFIRMED = "Still not confirmed: the workbench does not answer.";
const WARNING =
  "⚠️ **The agent is stopped, but a command it was running may still be going.** Its workbench did not answer. " +
  "This is checked again for one minute. To be sure, tell the agent to run `workbench-exec --reset`: " +
  "that ends everything in its workbench, also jobs you want to keep.";

const waitFor = async <T>(check: () => T | undefined, what: string, timeoutMs = 60_000) =>
  await waitForWithin(check, what, timeoutMs);

type Frame = { method?: string; params?: Record<string, unknown> };
type Rig = {
  dir: string;
  id: string;
  cli: (args: string[]) => Promise<string>;
  prompt: (text: string) => Promise<void>;
  /** A turn that runs one command in the "workbench" and waits for it. */
  runCommand: () => Promise<number>;
  stop: () => Promise<void>;
  calls: () => string[];
  stream: () => Frame[];
  /** acpx's own lines and the turn markers, in stream order. */
  story: () => string[];
  /** The stream line right before the one that says `text`. */
  lineBefore: (text: string) => { method: string | undefined; state: unknown };
  /** `<id>.messages.ndjson` alone. */
  log: () => string;
  /** The conversation file. */
  messages: () => string;
  /** A client no tool call of this turn started; `out` is its stdout. */
  spawnClient: (out?: string) => Promise<ChildProcess>;
  acpSessionId: () => string;
};

function isAlive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) [ZX]/u.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

function killGroup(pid: number): void {
  try {
    if (pid > 1) {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // it ended already
  }
}

/** An ending step the owner left behind when it exited. */
function hanging(dir: string): boolean {
  return allEntries().some((entry) => {
    try {
      return (
        entry.comm === "timeout" &&
        fs.readFileSync(`/proc/${entry.pid}/cmdline`, "utf8").includes(dir)
      );
    } catch {
      return false;
    }
  });
}

function read(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function rigEnv(dir: string, args: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir,
    ACPX_STATE_HOME: dir,
    ACPX_NO_CATALOGUE_WARM: "1",
    PATH: `${dir}/bin:${process.env.PATH}`,
  };
  for (const key of Object.keys(env)) {
    // The launching agent's own identity must not reach the rig.
    if (
      /^(?:ACPX_(?:SESSION_|PARENT_|EFFECTIVE_|SEAT|BRICK|SUBSCRIPTION|OWNER_LOG)|CLAUDE)/u.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  scopeHarnessConfigDirRootForCli(args, env, dir);
  return env;
}

/** What a usage probe asks of a subscription: far from its limit. */
async function startProbeServer(): Promise<{ url: string; close: () => void }> {
  const server = createServer((_request, response) => {
    response
      .writeHead(200, {
        "anthropic-ratelimit-unified-5h-utilization": "0.1",
        "anthropic-ratelimit-unified-7d-utilization": "0.1",
        "anthropic-ratelimit-unified-7d-reset": "1893456000",
      })
      .end("{}");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}/v1/messages`, close: () => server.close() };
}

function writeSubscriptions(dir: string): void {
  const subs = path.join(dir, ".acpx", "subscriptions");
  const profiles = ["dflt", "target"].map((id) => {
    fs.mkdirSync(path.join(subs, id), { recursive: true });
    fs.writeFileSync(
      path.join(subs, id, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: `token-${id}` } }),
    );
    return {
      id,
      label: id,
      authMode: "subscription",
      adapter: "claude",
      account: `${id}-account`,
      credentialSource: path.join(subs, id),
    };
  });
  fs.writeFileSync(
    path.join(subs, "registry.json"),
    JSON.stringify({ version: 3, default: "dflt", profiles }),
    { mode: 0o600 },
  );
}

async function withRig(
  ending: string,
  run: (rig: Rig) => Promise<void>,
  extraEnv: NodeJS.ProcessEnv = {},
  adapterName = "claude-agent-acp",
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-wb-stop-"));
  const cwd = path.join(dir, "workspace");
  for (const sub of ["bin", "workspace", ".acpx"]) {
    fs.mkdirSync(path.join(dir, sub));
  }
  fs.writeFileSync(path.join(dir, "bin", "workbench-exec"), STAND_IN, { mode: 0o755 });
  fs.copyFileSync("/bin/bash", path.join(dir, "ssh"));
  fs.chmodSync(path.join(dir, "ssh"), 0o755);
  fs.writeFileSync(path.join(dir, "ending.sh"), ending);
  // The adapter path must read as claude-agent-acp: that is what turns mid-turn messages on.
  const adapter = path.join(dir, adapterName, "dist", "index.js");
  fs.mkdirSync(path.dirname(adapter), { recursive: true });
  fs.symlinkSync(MOCK_AGENT_PATH, adapter);
  // Either sign makes acpx read the command as the Claude adapter's.
  const claude = adapterName === "claude-agent-acp" ? "--claude-agent-acp " : "";
  const command = `node ${adapter} ${claude}--supports-load-session --park-concurrent-prompts`;
  writeSubscriptions(dir);
  const probe = await startProbeServer();
  const spawned: ChildProcess[] = [];
  fs.writeFileSync(
    path.join(dir, ".acpx", "config.json"),
    JSON.stringify({ agents: { claude: { command } } }),
  );
  const cli = async (args: string[]) =>
    await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        env: { ...rigEnv(dir, args), CLAUDE_MESSAGES_ENDPOINT: probe.url, ...extraEnv },
        cwd,
      });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
      child.stdin.end();
      child.once("close", (code) =>
        code === 0
          ? resolve(out)
          : reject(new Error(`rc ${code}: ${args.join(" ")}\n${out}${err}`)),
      );
    });
  const created = await cli(["--format", "json", "claude", "sessions", "new"]);
  const id = (JSON.parse(created.trim()) as { acpxRecordId: string }).acpxRecordId;
  const sessions = path.join(dir, ".acpx", "sessions");
  const stream = () =>
    read(path.join(sessions, `${id}.stream.ndjson`))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Frame);
  const rig: Rig = {
    dir,
    id,
    cli,
    prompt: async (text) => {
      await cli(["--approve-all", "claude", "prompt", "--no-wait", "--session-id", id, text]);
    },
    runCommand: async () => {
      fs.rmSync(path.join(dir, "payload"), { force: true });
      await rig.prompt("tool-shell workbench-exec sh -c work");
      return Number(
        await waitFor(() => read(path.join(dir, "payload")).trim() || undefined, "the command"),
      );
    },
    stop: async () => {
      await cli(["claude", "cancel", "--session-id", id]);
    },
    calls: () => read(path.join(dir, "calls")).split("\n").filter(Boolean),
    stream,
    story: () =>
      stream().flatMap((frame) => {
        if (frame.method === "acpx/turn") {
          return [String(frame.params?.phase)];
        }
        const update = frame.params?.update as { content?: { text?: string } } | undefined;
        const text = update?.content?.text?.trim();
        return text ? [text] : [];
      }),
    lineBefore: (text) => {
      const frames = stream();
      const before = frames[frames.findIndex((frame) => JSON.stringify(frame).includes(text)) - 1];
      return { method: before?.method, state: before?.params?.state };
    },
    log: () => read(path.join(sessions, `${id}.messages.ndjson`)),
    messages: () =>
      fs
        .readdirSync(sessions)
        .filter((name) => name === `${id}.json` || name === `${id}.messages.ndjson`)
        .map((name) => read(path.join(sessions, name)))
        .join("\n"),
    spawnClient: async (out) => {
      fs.rmSync(path.join(dir, "payload"), { force: true });
      const fd = out === undefined ? "ignore" : fs.openSync(out, "a");
      const child = spawn("workbench-exec", ["sh", "-c", "work"], {
        cwd,
        detached: true,
        stdio: ["ignore", fd, "ignore"],
        env: { ...rigEnv(dir, []), ACPX_SESSION_RECORD_ID: id },
      });
      spawned.push(child);
      if (typeof fd === "number") {
        fs.closeSync(fd); // whoever holds a task's output open for writing is reaped as that task
      }
      await waitFor(() => read(path.join(dir, "payload")).trim() || undefined, "the client");
      return child;
    },
    acpSessionId: () =>
      (JSON.parse(read(path.join(sessions, `${id}.json`))) as { acp_session_id: string })
        .acp_session_id,
  };
  try {
    await run(rig);
  } finally {
    await cli(["claude", "sessions", "close", "--session-id", id]).catch(() => {});
    // Groups, not pids: each holds a `sleep` besides. The "remote" command and a spawned client lead theirs.
    const remote = Number(read(path.join(dir, "remote")).trim());
    const groups = [remote, ...spawned.map((child) => child.pid ?? 0)].filter((pid) => pid > 1);
    groups.forEach(killGroup);
    // A killed process can still be read for a moment on a loaded box, and `removeTempHome` refuses at once.
    await waitFor(
      () => (allEntries().some((entry) => groups.includes(entry.pgid)) ? undefined : true),
      "the killed stand-ins to be gone",
      10_000,
    );
    probe.close();
    await waitFor(
      () => (hanging(dir) ? undefined : true),
      "a hanging ending step to end by itself",
      10_000,
    );
    await removeTempHome(dir);
  }
}

/** When the turn's idle marker was written. */
async function idleAt(rig: Rig, turn = 1): Promise<number> {
  return await waitFor(() => {
    const marker = rig
      .stream()
      .filter((frame) => frame.method === "acpx/turn" && frame.params?.phase === "idle")[turn - 1];
    return marker ? Date.parse(String(marker.params?.at)) : undefined;
  }, "the idle marker");
}

const count = (list: string[], line: string) => list.filter((entry) => entry === line).length;
const cut = async (pid: number) =>
  await waitFor(() => (isAlive(pid) ? undefined : true), "the cancel to cut the client");
const remote = (rig: Rig) => Number(read(path.join(rig.dir, "remote")).trim());
const tells = async (rig: Rig, line: string) =>
  await waitFor(() => (rig.story().includes(line) ? true : undefined), line, 90_000);
const filed = async (rig: Rig, line: string) =>
  await waitFor(
    () => (rig.messages().includes(line) ? true : undefined),
    "the conversation file",
    10_000,
  );
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Something that accepts on 2222: the workbench's own sshd where there is one. */
async function listenOn2222(): Promise<() => void> {
  const server = net.createServer(() => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" ? resolve() : reject(error),
    );
    server.listen(2222, "127.0.0.1", resolve);
  });
  return () => server.close();
}

describe("a person's Stop and the command in the workbench", { concurrency: 4 }, () => {
  test("11: the idle marker comes only after the ending step confirmed", async () => {
    await withRig(`sleep 1.5; date +%s%3N > "$rig/confirmed"; ${CONFIRMS}`, async (rig) => {
      const pid = await rig.runCommand();
      await rig.stop();
      const idle = await idleAt(rig);
      assert.equal(isAlive(pid), false, "precondition: the cancel cut the client");
      assert.ok(
        idle >= Number(read(path.join(rig.dir, "confirmed"))),
        "not before the confirmation",
      );
      assert.equal(isAlive(remote(rig)), false);
      assert.equal(rig.calls().length, 1);
      assert.match(rig.calls()[0], /broker=http:\/\/127\.0\.0\.1:9 record=none own=0 --$/u);
      const told = rig.story();
      assert.deepEqual([told.includes(WARNING), told.includes(ENDED)], [false, false]);
    });
  });

  for (const [name, ending] of [
    ["refuses", REFUSES],
    ["hangs", "sleep 100"],
  ]) {
    test(`12: the workbench ${name} → the cancel goes out at once, warning, idle marker`, async () => {
      await withRig(ending, async (rig) => {
        const pid = await rig.runCommand();
        const stopping = rig.stop();
        await cut(pid);
        const cutAt = Date.now();
        await stopping;
        assert.equal(
          rig.story().includes("idle"),
          false,
          "the cancel does not wait for the workbench",
        );
        const held = (await idleAt(rig)) - cutAt;
        assert.ok(held > 5_000 && held < 7_000, `held ${held} ms after the cut`);
        assert.deepEqual(rig.story().slice(-2), [WARNING, "idle"]);
        await filed(rig, "may still be going");
      });
    });
  }

  test("13: no client → no call, no added wait", async () => {
    await withRig(CONFIRMS, async (rig) => {
      await rig.prompt("sleep 30000");
      await waitFor(() => (rig.story().includes("active") ? true : undefined), "the turn");
      await rig.stop();
      const cancelledAt = Date.now();
      const idle = await idleAt(rig);
      assert.ok(idle - cancelledAt < 3_000, `${idle - cancelledAt} ms after the cancel went out`);
      assert.deepEqual(rig.calls(), []);
    });
  });

  test("14: a new message and a settings change in the middle of a command → no call", async () => {
    await withRig(CONFIRMS, async (rig) => {
      const pid = await rig.runCommand();
      await rig.prompt("echo meanwhile");
      await rig.cli(["claude", "set-mode", "plan", "--session-id", rig.id]);
      await settle(2_000);
      assert.ok(isAlive(pid), "the command runs on");
      assert.deepEqual(rig.calls(), []);
      await rig.stop(); // the opposite: the Stop does call
      await waitFor(() => (rig.calls().length > 0 ? true : undefined), "the ending step");
    });
  });

  test("14b: a failover in the middle of a command → no call, though its client ends then", async () => {
    await withRig(CONFIRMS, async (rig) => {
      await rig.cli(["claude", "set", "auto-subscription", "off", "--session-id", rig.id]);
      await rig.cli(["--approve-all", "claude", "prompt", "--session-id", rig.id, "echo warm"]);
      const subscription = path.join(rig.dir, ".acpx", "subscriptions", "dflt");
      const cwd = path.join(rig.dir, "workspace");
      const transcript = transcriptJsonlPath(subscription, cwd, rig.acpSessionId());
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, '{"type":"assistant","text":"context"}\n');
      const client = await rig.spawnClient();
      const served = await rig.cli([
        "--approve-all",
        "claude",
        "prompt",
        "--session-id",
        rig.id,
        "rate-limited-on /dflt",
      ]);
      assert.match(served, /served after failover/u, "precondition: it failed over");
      client.kill("SIGTERM");
      await settle(2_000);
      assert.deepEqual(rig.calls(), []);
    });
  });

  for (const known of [true, false]) {
    test(`15: a client of ${known ? "a live background task" : "no known task"}, ended right after the Stop → ${known ? "no" : "a"} call`, async () => {
      await withRig(CONFIRMS, async (rig) => {
        const task = "bgtask15";
        await rig.cli([
          "--approve-all",
          "claude",
          "prompt",
          "--session-id",
          rig.id,
          known ? `bg-task 60000 ${task}` : "echo no task",
        ]);
        const out = rigTaskFile(rig.dir, rig.acpSessionId(), task);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        const client = await rig.spawnClient(out);
        await rig.prompt("sleep 30000");
        await waitFor(() => (count(rig.story(), "active") === 2 ? true : undefined), "the turn");
        const stopping = rig.stop();
        if (known) {
          await idleAt(rig, 2);
          assert.ok(isAlive(client.pid ?? 0), "it survives the Stop");
        }
        await waitFor(
          () =>
            rig.stream().some((frame) => frame.method === "session/cancel") ? true : undefined,
          "the cancel",
        ).catch(() => {});
        client.kill("SIGTERM");
        await stopping;
        await idleAt(rig, 2);
        await settle(1_500);
        assert.equal(rig.calls().length, known ? 0 : 1);
      });
    });
  }

  for (const own of [true, false]) {
    test(`25: a client ${own ? "with its own connection sets" : "over the shared connection does not set"} the flag`, async () => {
      const stopListening = await listenOn2222();
      try {
        await withRig(CONFIRMS, async (rig) => {
          if (own) {
            fs.writeFileSync(path.join(rig.dir, "own-connection"), "");
          }
          await rig.runCommand();
          await rig.stop();
          await idleAt(rig);
          assert.equal(rig.calls().length, 1);
          assert.ok(rig.calls()[0].includes(` own=${own ? 1 : 0} `), rig.calls()[0]);
        });
      } finally {
        stopListening();
      }
    });
  }

  test("16 and 17: Stop pressed twice, the workbench answers again within the minute → one warning, one outcome", async () => {
    await withRig(REFUSES_UNTIL_UP, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await rig.stop();
      await idleAt(rig);
      assert.ok(isAlive(remote(rig)), "precondition: the command still runs");
      fs.writeFileSync(path.join(rig.dir, "up"), "");
      await tells(rig, ENDED);
      assert.equal(isAlive(remote(rig)), false, "the command is gone");
      const calls = rig.calls().length;
      await settle(4_000);
      assert.equal(rig.calls().length, calls, "confirmed: no further call");
      assert.deepEqual(rig.story().slice(-3), [WARNING, "idle", ENDED]);
      assert.equal(count(rig.story(), WARNING), 1);
      assert.deepEqual(rig.lineBefore(ENDED), { method: "_claude/sessionState", state: "idle" });
      await filed(rig, ENDED);
    });
  });

  test("17b: the outcome is in the conversation file at once, and still exactly once after another turn", async () => {
    await withRig(REFUSES_UNTIL_UP, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      fs.writeFileSync(path.join(rig.dir, "up"), "");
      await tells(rig, ENDED);
      await filed(rig, ENDED);
      await rig.cli(["--approve-all", "claude", "prompt", "--session-id", rig.id, "echo AFTER-IT"]);
      await idleAt(rig, 2);
      await filed(rig, "AFTER-IT");
      const file = rig.log();
      assert.equal(file.split(ENDED).length - 1, 1);
      assert.equal(file.split("may still be going").length - 1, 1);
      assert.ok(file.indexOf(ENDED) < file.indexOf("AFTER-IT"), "in its place");
    });
  });

  test("17c: an agent that is not Claude gets the outcome without a Claude state line", async () => {
    await withRig(
      REFUSES_UNTIL_UP,
      async (rig) => {
        await rig.runCommand();
        await rig.stop();
        await idleAt(rig);
        fs.writeFileSync(path.join(rig.dir, "up"), "");
        await tells(rig, ENDED);
        assert.deepEqual(rig.lineBefore(ENDED), { method: "acpx/turn", state: undefined });
      },
      {},
      "some-other-acp",
    );
  });

  test("18: it never answers → 'Still not confirmed', once, at one minute", async () => {
    await withRig(REFUSES, async (rig) => {
      const pid = await rig.runCommand();
      const stopping = rig.stop();
      await cut(pid);
      const cutAt = Date.now();
      await stopping;
      await tells(rig, UNCONFIRMED);
      const after = Date.now() - cutAt;
      assert.ok(after > 58_000 && after < 63_000, `${after} ms after the Stop`);
      await settle(3_000);
      assert.deepEqual(rig.story().slice(-3), [WARNING, "idle", UNCONFIRMED]);
      await filed(rig, UNCONFIRMED);
    });
  });

  test("19: a new turn runs when the outcome is known → the line comes after its text, before its idle marker", async () => {
    await withRig(REFUSES_UNTIL_UP, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      const release = path.join(rig.dir, "release");
      await rig.prompt(`stream-hold ${release} NEXT-TURN`);
      await waitFor(() => (rig.story().includes("NEXT-TURN") ? true : undefined), "its text");
      const calls = rig.calls().length;
      fs.writeFileSync(path.join(rig.dir, "up"), "");
      await waitFor(() => (rig.calls().length > calls ? true : undefined), "the ending step");
      await settle(1_500);
      assert.equal(rig.story().includes(ENDED), false, "not inside the running turn's words");
      fs.writeFileSync(release, "");
      await idleAt(rig, 2);
      assert.deepEqual(rig.story().slice(-3), ["FINAL-AFTER-HOLD NEXT-TURN", ENDED, "idle"]);
      await filed(rig, ENDED);
      const file = rig.messages();
      assert.ok(file.lastIndexOf(ENDED) > file.lastIndexOf("FINAL-AFTER-HOLD NEXT-TURN"));
    });
  });

  test("20: the session is closed while the check is open → 'Still not confirmed' is there", async () => {
    await withRig(REFUSES, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      await rig.cli(["claude", "sessions", "close", "--session-id", rig.id]);
      assert.equal(count(rig.story(), UNCONFIRMED), 1);
      await filed(rig, UNCONFIRMED);
    });
  });

  for (const [answer, warned, last] of [
    [
      '{"v":1,"ended":0,"left":2,"unknown":0,"stuck":["9:9","8:8"]}',
      "2 of its processes did not end.",
      "2 of its processes did not end.",
    ],
    [
      '{"v":1,"ended":0,"left":0,"unknown":1,"stuck":[]}',
      "It could not be told whose process it is.",
      "it cannot be told whose process it is.",
    ],
  ]) {
    test(`both lines say why, by the last attempt: ${last}`, async () => {
      await withRig(`echo '${answer}'`, async (rig) => {
        await rig.runCommand();
        await rig.stop();
        await idleAt(rig);
        const why = WARNING.replace("Its workbench did not answer.", warned);
        assert.deepEqual(rig.story().slice(-2), [why, "idle"]);
        await rig.cli(["claude", "sessions", "close", "--session-id", rig.id]);
        assert.equal(count(rig.story(), `Still not confirmed: ${last}`), 1);
        assert.equal(count(rig.story(), UNCONFIRMED), 0);
      });
    });
  }

  test("20b: the owner releases itself while the check is open → the line is there", async () => {
    await withRig(
      REFUSES,
      async (rig) => {
        await rig.runCommand();
        await rig.stop();
        const idle = await idleAt(rig);
        await tells(rig, UNCONFIRMED);
        assert.ok(Date.now() - idle < 45_000, "precondition: the exit wrote it, not the minute");
        assert.equal(count(rig.story(), UNCONFIRMED), 1);
        await filed(rig, UNCONFIRMED);
      },
      { ACPX_OWNER_IDLE_RELEASE_MS: "2000" },
    );
  });

  test("20c: the owner gets a SIGTERM while the check is open → the line is in the stream", async () => {
    await withRig(REFUSES, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      const status = await rig.cli(["claude", "status", "--session-id", rig.id]);
      const owner = Number(/pid: (\d+)/u.exec(status)?.[1]);
      assert.ok(owner > 1, status);
      process.kill(owner, "SIGTERM");
      await waitFor(() => (isAlive(owner) ? undefined : true), "the owner's end");
      assert.equal(count(rig.story(), UNCONFIRMED), 1);
      assert.deepEqual(rig.lineBefore(UNCONFIRMED), {
        method: "_claude/sessionState",
        state: "idle",
      });
    });
  });
});
