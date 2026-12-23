// brick be6af6a4 — a person's Stop, through a REAL `__queue-owner` with the mock adapter. A stand-in
// `workbench-exec` first in PATH is the client: it keeps the real one's shape (a bash whose argv[1] is
// `workbench-exec`, a child whose comm is `ssh` and whose argv ends in `bash -s`), and records every ending
// step it is asked for.
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EndJobsResult, JobList } from "../src/cli/session/session-jobs.js";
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
  if [[ "$1" == --seat ]]; then # a look of its own: nothing was cut
    echo "$2" >> "$rig/looks"
  else
    echo "$(date +%s%3N) broker=$NV_WBX_BROKER_URL record=\${ACPX_SESSION_RECORD_ID:-none} own=$8 $1" >> "$rig/calls"
    . "$rig/ending.sh"
  fi
  . "$rig/jobs.sh"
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
const NOTHING = `echo '{"v":1,"jobs":[],"results":{},"tasks":{}}'`;
/** The real script, over this machine: what the workbench would answer. */
const REAL = 'while [ "$1" != -- ]; do shift; done; shift; "$@"';
// The two lines of a Stop, as `story` writes them.
const ENDED = ["stop ended", "jobs known"];
const CHECKING = ["stop checking no-answer", "jobs no-answer"];
const UNCONFIRMED = ["stop not-confirmed no-answer", "jobs no-answer"];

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
  /** The `acpx/jobs` lines. */
  lists: () => JobList[];
  looks: () => string[];
  seat: () => string;
  /** `<id>.messages.ndjson` alone. */
  log: () => string;
  /** The conversation file. */
  messages: () => string;
  /** A client no tool call of this turn started; `out` is its stdout. */
  spawnClient: (out?: string) => Promise<ChildProcess>;
  acpSessionId: () => string;
  /** Session ids of what `leaveJob` left: killed when the row ends. */
  left: number[];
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
      /^(?:ACPX_(?:WORKBENCH_|SESSION_|PARENT_|EFFECTIVE_|SEAT|BRICK|SUBSCRIPTION|OWNER_LOG)|CLAUDE)/u.test(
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
  fs.writeFileSync(path.join(dir, "jobs.sh"), NOTHING);
  // The API server: `pods` says what it knows of the seat, else it knows a running one.
  fs.writeFileSync(
    path.join(dir, "bin", "kubectl"),
    `#!/bin/sh\ncat "${dir}/pods" 2>/dev/null || echo "Running=True #"\n`,
    { mode: 0o755 },
  );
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
    left: [],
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
        if (frame.method === "acpx/stop") {
          const command = frame.params?.command as { state: string; reason?: string } | null;
          return [
            ["stop", command?.state ?? "nothing-cut", command?.reason ?? ""].join(" ").trim(),
          ];
        }
        if (frame.method === "acpx/jobs") {
          return [`jobs ${frame.params?.known ? "known" : String(frame.params?.reason)}`];
        }
        const update = frame.params?.update as { content?: { text?: string } } | undefined;
        const text = update?.content?.text?.trim();
        return text ? [text] : [];
      }),
    lists: () =>
      stream()
        .filter((frame) => frame.method === "acpx/jobs")
        .map((frame) => frame.params as unknown as JobList),
    looks: () => read(path.join(dir, "looks")).split("\n").filter(Boolean),
    seat: () =>
      (JSON.parse(read(path.join(sessions, `${id}.json`))) as { seat_id: string }).seat_id,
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
    const groups = [remote, ...rig.left, ...spawned.map((child) => child.pid ?? 0)].filter(
      (pid) => pid > 1,
    );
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
/** With a workbench of the seat's own, as on every box. */
const PER_SEAT = { ACPX_WORKBENCH_HOST_TEMPLATE: "wb-{seat}.example" };
const cut = async (pid: number) =>
  await waitFor(() => (isAlive(pid) ? undefined : true), "the cancel to cut the client");
const remote = (rig: Rig) => Number(read(path.join(rig.dir, "remote")).trim());
const tells = async (rig: Rig, [line]: string[], times = 1) =>
  await waitFor(() => (count(rig.story(), line) >= times ? true : undefined), line, 90_000);
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the agent said of its own turns. */
const states = (rig: Rig) =>
  rig
    .stream()
    .filter((frame) => frame.method === "_claude/sessionState")
    .map((frame) => frame.params?.state);

/** What `workbench-exec --detach` leaves: a process of its own session, with the seat in its environment. */
async function leaveJob(rig: Rig, seat: string): Promise<number> {
  const out = path.join(rig.dir, `job-${randomUUID()}`);
  // `-f`: under pid 1. A child of this file would be part of the call that runs the tests.
  spawn("setsid", ["-f", "sh", "-c", `echo $$ > ${out}; exec sleep 600`], {
    stdio: "ignore",
    env: { PATH: process.env.PATH, ACPX_SEAT_URL: `https://a.example/?seat=${seat}` },
  });
  const pid = Number(await waitFor(() => read(out).trim() || undefined, "the job"));
  rig.left.push(pid);
  return pid;
}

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
      assert.deepEqual(rig.story().slice(-3), [...ENDED, "idle"]);
      assert.deepEqual(rig.looks(), [], "the list came with the ending step");
    });
  });

  for (const [name, ending] of [
    ["refuses", REFUSES],
    ["hangs", "sleep 100"],
  ]) {
    test(`12: the workbench ${name} → the cancel goes out at once, "checking", idle marker`, async () => {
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
        assert.deepEqual(rig.story().slice(-3), [...CHECKING, "idle"]);
      });
    });
  }

  test("13: no client, no workbench → both lines, no call, no added wait", async () => {
    await withRig(CONFIRMS, async (rig) => {
      fs.writeFileSync(path.join(rig.dir, "pods"), "#");
      await rig.prompt("sleep 30000");
      await waitFor(() => (rig.story().includes("active") ? true : undefined), "the turn");
      await rig.stop();
      const cancelledAt = Date.now();
      const idle = await idleAt(rig);
      assert.ok(idle - cancelledAt < 3_000, `${idle - cancelledAt} ms after the cancel went out`);
      assert.deepEqual([rig.calls(), rig.looks()], [[], []]);
      assert.deepEqual(rig.story().slice(-3), ["stop nothing-cut", "jobs known", "idle"]);
    });
  });

  test("14: a new message and a settings change in the middle of a command → no call", async () => {
    await withRig(
      CONFIRMS,
      async (rig) => {
        const pid = await rig.runCommand();
        await rig.prompt("echo meanwhile");
        await rig.cli(["claude", "set-mode", "plan", "--session-id", rig.id]);
        await settle(2_000);
        assert.ok(isAlive(pid), "the command runs on");
        assert.deepEqual([rig.calls(), rig.looks(), rig.lists()], [[], [], []]);
        await rig.stop(); // the opposite: the Stop does call
        await waitFor(() => (rig.calls().length > 0 ? true : undefined), "the ending step");
      },
      PER_SEAT,
    );
  });

  test("14b: a failover in the middle of a command → no call, though its client ends then", async () => {
    await withRig(
      CONFIRMS,
      async (rig) => {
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
        assert.deepEqual([rig.calls(), rig.looks(), rig.lists()], [[], [], []]);
      },
      PER_SEAT,
    );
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

  test("16 and 17: Stop pressed twice, the workbench answers again within the minute → one check, one outcome", async () => {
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
      assert.deepEqual(rig.story().slice(-5), [...CHECKING, "idle", ...ENDED]);
      assert.equal(count(rig.story(), CHECKING[0]), 1);
      const ids = rig.stream().filter((frame) => frame.method === "acpx/stop");
      assert.equal(new Set(ids.map((frame) => frame.params?.stopId)).size, 1, "one Stop");
    });
  });

  test("17b: nothing of it is agent text: not in the stream, not in the conversation", async () => {
    await withRig(REFUSES_UNTIL_UP, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      fs.writeFileSync(path.join(rig.dir, "up"), "");
      await tells(rig, ENDED);
      const all = rig.messages() + JSON.stringify(rig.stream());
      assert.doesNotMatch(all, /may still be going|has ended|not confirmed/u);
    });
  });

  test("18: it never answers → 'not-confirmed', once, at one minute", async () => {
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
      assert.deepEqual(rig.story().slice(-5), [...CHECKING, "idle", ...UNCONFIRMED]);
    });
  });

  test("19: a new turn runs when the outcome is known → both lines at once, the turn is not disturbed", async () => {
    await withRig(REFUSES_UNTIL_UP, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      const release = path.join(rig.dir, "release");
      await rig.prompt(`stream-hold ${release} NEXT-TURN`);
      await waitFor(() => (rig.story().includes("NEXT-TURN") ? true : undefined), "its text");
      fs.writeFileSync(path.join(rig.dir, "up"), "");
      await tells(rig, ENDED);
      fs.writeFileSync(release, "");
      await idleAt(rig, 2);
      assert.deepEqual(rig.story().slice(-4), [...ENDED, "FINAL-AFTER-HOLD NEXT-TURN", "idle"]);
    });
  });

  test("20: the session is closed while the check is open → 'not-confirmed' is there", async () => {
    await withRig(REFUSES, async (rig) => {
      await rig.runCommand();
      await rig.stop();
      await idleAt(rig);
      await rig.cli(["claude", "sessions", "close", "--session-id", rig.id]);
      assert.equal(count(rig.story(), UNCONFIRMED[0]), 1);
    });
  });

  for (const [answer, reason] of [
    ['{"v":1,"ended":0,"left":2,"unknown":0,"stuck":["9:9","8:8"]}', "left"],
    ['{"v":1,"ended":0,"left":0,"unknown":1,"stuck":[]}', "unsure"],
  ]) {
    test(`both say why, by the last attempt: ${reason}; the workbench answered, so the list is known`, async () => {
      await withRig(`echo '${answer}'`, async (rig) => {
        await rig.runCommand();
        await rig.stop();
        await idleAt(rig);
        assert.deepEqual(rig.story().slice(-3), [`stop checking ${reason}`, "jobs known", "idle"]);
        await rig.cli(["claude", "sessions", "close", "--session-id", rig.id]);
        assert.equal(count(rig.story(), `stop not-confirmed ${reason}`), 1);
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
        assert.equal(count(rig.story(), UNCONFIRMED[0]), 1);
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
      assert.equal(count(rig.story(), UNCONFIRMED[0]), 1);
    });
  });

  test("26: Stop lists what still runs; End ends the named one, the others live, a second click is fine", async () => {
    await withRig(
      CONFIRMS,
      async (rig) => {
        fs.writeFileSync(path.join(rig.dir, "jobs.sh"), REAL);
        const jobs = await Promise.all([leaveJob(rig, rig.seat()), leaveJob(rig, rig.seat())]);
        const foreign = await leaveJob(rig, randomUUID());
        const idOf = (list: JobList, pid: number) =>
          list.jobs.find((job) => job.id.split(":")[2] === String(pid));
        await rig.runCommand();
        await rig.stop();
        await idleAt(rig);
        const [list] = rig.lists();
        assert.deepEqual([list.known, list.shellSeen], [true, true]);
        const [first, second] = jobs.map((pid) => idOf(list, pid));
        assert.ok(first?.endable && second?.endable);
        assert.deepEqual([first.where, first.kind, first.label], ["workbench", "command", "sleep"]);
        const other = idOf(list, foreign);
        assert.deepEqual([other?.endable, other?.whyNot], [false, "owner-unproven"]);

        const end = async (id: string) =>
          JSON.parse(
            await rig.cli(["--format", "json", "jobs", "end", "--session-id", rig.id, "--job", id]),
          ) as EndJobsResult & { action: string };
        const ended = await end(first.id);
        assert.deepEqual(
          [ended.action, ended.results],
          ["jobs_end", [{ id: first.id, outcome: "ended" }]],
        );
        assert.equal(idOf(ended.jobs, jobs[0]), undefined);
        assert.deepEqual([...jobs, foreign].map(isAlive), [false, true, true]);
        assert.deepEqual(rig.lists().at(-1)?.jobs, ended.jobs.jobs, "the page hears it too");
        assert.deepEqual((await end(first.id)).results, [{ id: first.id, outcome: "ended" }]);
        await assert.rejects(end(other?.id ?? ""), /rc 8/u);
        assert.ok(isAlive(foreign));
        // The agent reads it at its next turn, and only once.
        await rig.cli(["--approve-all", "claude", "prompt", "--session-id", rig.id, "echo NEXT"]);
        const notice = 'A person ended \\"sleep\\". Do not start it again unless you are asked.';
        assert.equal(JSON.stringify(rig.stream()).split(notice.slice(18)).length > 1, true);
      },
      PER_SEAT,
    );
  });

  for (const [name, pods, story] of [
    ["is gone", "#", "jobs known"],
    ["is starting", "Pending= #", "jobs starting"],
    ["does not answer", "Running=True #", "jobs no-answer"],
    ["cannot be asked for", "", "jobs no-answer"],
  ]) {
    test(`27: nothing was cut and the workbench ${name} → ${story}`, async () => {
      await withRig(
        CONFIRMS,
        async (rig) => {
          fs.writeFileSync(path.join(rig.dir, "jobs.sh"), "exit 75");
          fs.writeFileSync(path.join(rig.dir, "pods"), pods);
          await rig.prompt("sleep 30000");
          await waitFor(() => (rig.story().includes("active") ? true : undefined), "the turn");
          await rig.stop();
          await idleAt(rig);
          assert.deepEqual(rig.story().slice(-3), ["stop nothing-cut", story, "idle"]);
          assert.equal(rig.looks().length, name === "is gone" ? 0 : 1);
          const list = await rig.cli(["--format", "json", "jobs", "list", "--session-id", rig.id]);
          assert.equal((JSON.parse(list) as { action: string }).action, "jobs_list");
        },
        PER_SEAT,
      );
    });
  }

  test("28: without an owner, and in a shell without the workbench address, the same verb answers from here; an own task is over then", async () => {
    await withRig(CONFIRMS, async (rig) => {
      fs.writeFileSync(path.join(rig.dir, "jobs.sh"), REAL);
      const pid = await leaveJob(rig, rig.seat());
      const list = async () =>
        (
          JSON.parse(
            await rig.cli(["--format", "json", "jobs", "list", "--session-id", rig.id]),
          ) as EndJobsResult
        ).jobs;
      const found = (await list()).jobs.find((job) => job.id.split(":")[2] === String(pid));
      assert.ok(found);
      const ids = ["--job", found.id, "--job", "task:gone"];
      await rig.cli(["--format", "json", "jobs", "end", "--session-id", rig.id, ...ids]);
      assert.equal(isAlive(pid), false);
      assert.deepEqual(rig.lists(), [], "no owner, no line");
    });
  });

  test("29: a stopped agent that wakes by itself is cut at once; its next message ends the hold", async () => {
    await withRig(CONFIRMS, async (rig) => {
      await rig.prompt("wake-after 4000 sleep");
      await waitFor(() => (rig.story().includes("active") ? true : undefined), "the turn");
      await rig.stop();
      await idleAt(rig);
      await waitFor(() => (states(rig).includes("running") ? true : undefined), "the wake");
      await settle(3_000);
      assert.deepEqual(states(rig), ["running", "idle"]);
      assert.equal(rig.story().includes("OWN-TURN-DONE"), false);
      await rig.cli([
        "--approve-all",
        "claude",
        "prompt",
        "--session-id",
        rig.id,
        "wake-after 200",
      ]);
      await waitFor(() => (rig.story().includes("OWN-TURN-DONE") ? true : undefined), "its end");
    });
  });

  test("29b: it wakes while the Stop still holds the turn's end → cut as well", async () => {
    await withRig("sleep 100", async (rig) => {
      await rig.runCommand();
      fs.writeFileSync(path.join(rig.dir, "wake-on-cancel"), "");
      await rig.stop();
      const idle = await idleAt(rig);
      const wake = rig.stream().find((frame) => frame.method === "_claude/sessionState");
      assert.deepEqual(states(rig), ["running", "idle"]);
      assert.ok(Date.parse(String(wake?.params?.at)) < idle, "precondition: before the marker");
      await settle(500);
      assert.equal(rig.story().includes("OWN-TURN-DONE"), false);
    });
  });

  test("30: Stop in a turn the agent started itself ends it, with both lines; with nothing running it changes nothing", async () => {
    await withRig(CONFIRMS, async (rig) => {
      const cancel = async () =>
        (
          JSON.parse(
            await rig.cli(["--format", "json", "claude", "cancel", "--session-id", rig.id]),
          ) as { cancelled: boolean }
        ).cancelled;
      await rig.cli(["--approve-all", "claude", "prompt", "--session-id", rig.id, "echo warm"]);
      assert.equal(await cancel(), false);
      await rig.cli([
        "--approve-all",
        "claude",
        "prompt",
        "--session-id",
        rig.id,
        "wake-after 200 endless",
      ]);
      await waitFor(() => (states(rig).includes("running") ? true : undefined), "the wake");
      assert.deepEqual(rig.lists(), []);
      assert.equal(await cancel(), true);
      await tells(rig, ["stop nothing-cut"]);
      await waitFor(() => (states(rig).includes("idle") ? true : undefined), "its end");
      await settle(2_500);
      assert.equal(rig.story().includes("OWN-TURN-DONE"), false);
      assert.deepEqual(rig.story().slice(-2), ["stop nothing-cut", "jobs known"]);
      assert.equal(await cancel(), false);
      assert.equal(count(rig.story(), "stop nothing-cut"), 1);
    });
  });

  test("31: End on a background task spares the shared ssh connection, though it holds the task's output open", async () => {
    await withRig(
      CONFIRMS,
      async (rig) => {
        const task = "bgtask31";
        await rig.cli([
          "--approve-all",
          "claude",
          "prompt",
          "--session-id",
          rig.id,
          `bg-task 600000 ${task}`,
        ]);
        const out = rigTaskFile(rig.dir, rig.acpSessionId(), task);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        // Both are named ssh and hold the task's output open; only the title tells them apart, as in the real case.
        const ssh = async (title: string) => {
          const file = path.join(rig.dir, `pid-${title.length}`);
          const fd = fs.openSync(out, "a");
          const loop = "while :; do sleep 1; done";
          const run = `echo $$ > ${file}; exec "${rig.dir}/ssh" -c '${loop}' '${title}'`;
          spawn("setsid", ["-f", "bash", "-c", run], { stdio: ["ignore", fd, "ignore"] });
          fs.closeSync(fd);
          const pid = Number(await waitFor(() => read(file).trim() || undefined, title));
          rig.left.push(pid);
          return pid;
        };
        const shared = await ssh("ssh: /tmp/x [mux]");
        const own = await ssh("ssh");
        const id = `task:${task}`;
        const said = JSON.parse(
          await rig.cli(["--format", "json", "jobs", "end", "--session-id", rig.id, "--job", id]),
        ) as EndJobsResult;
        assert.deepEqual(said.results, [{ id, outcome: "ended" }]);
        assert.equal(isAlive(own), false, "the task's own process");
        assert.ok(isAlive(shared), "the connection every other call uses");
        assert.deepEqual(
          said.jobs.jobs.filter((job) => job.taskId === task),
          [],
        );
      },
      PER_SEAT,
    );
  });

  test("32: a background task that ends right at the turn's end leaves the page, one way or the other", async () => {
    await withRig(CONFIRMS, async (rig) => {
      const stream = path.join(rig.dir, ".acpx", "sessions", `${rig.id}.stream.ndjson`);
      await rig.cli([
        "--approve-all",
        "claude",
        "prompt",
        "--session-id",
        rig.id,
        `bg-task-idle ${stream} gap32`,
      ]);
      await rig.prompt("sleep 30000");
      await waitFor(() => (count(rig.story(), "active") === 2 ? true : undefined), "the turn");
      await rig.stop();
      await idleAt(rig, 2);
      await waitFor(() => {
        const frames = rig.stream();
        const listed = frames.findLastIndex((frame) => frame.method === "acpx/jobs");
        const isListed = JSON.stringify(frames[listed]).includes("gap32");
        const ended = frames
          .slice(listed)
          .some((frame) => JSON.stringify(frame).includes("task_completed"));
        return !isListed || ended ? true : undefined;
      }, "the row to leave");
    });
  });

  test("33: Stop in the turn's first moment → its prompt line stands before the Stop's, never after", async () => {
    await withRig(CONFIRMS, async (rig) => {
      let accepted = false;
      const press = async (afterMs: number) => {
        await settle(afterMs);
        const said = await rig.cli([
          "--format",
          "json",
          "claude",
          "cancel",
          "--session-id",
          rig.id,
        ]);
        accepted ||= (JSON.parse(said) as { cancelled: boolean }).cancelled;
      };
      // Presses from before the turn begins until well into it: the first accepted one is as early as it can be.
      const presses = Array.from({ length: 12 }, (_, index) => press(index * 150));
      await rig.prompt("sleep 30000");
      await Promise.all(presses);
      if (!accepted) {
        await rig.stop();
      }
      await idleAt(rig);
      const methods = rig.stream().map((frame) => frame.method);
      assert.equal(methods.filter((method) => method === "session/prompt").length, 1);
      assert.ok(
        methods.indexOf("session/prompt") < methods.indexOf("acpx/stop"),
        methods.join(" "),
      );
      assert.equal(methods.filter((method) => method === "acpx/stop").length, 1, "one Stop");
    });
  });
});
