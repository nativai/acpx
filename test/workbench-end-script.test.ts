// brick be6af6a4 — the ending step a Stop runs in the workbench, against REAL processes built the way
// `workbench-exec`'s prelude builds a call: a child of a process named `sshd`, its own session, the stdin
// pipe moved to fd 7, `NV_WB_FD7` naming it. The caller "goes" when the pipe's only writer closes.
// Each guarantee stands beside its opposite: what must be ended, and what must never be touched.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { WORKBENCH_END_SCRIPT } from "../src/cli/session/workbench-end-script.js";
import { allEntries, readEntry, waitFor } from "./reap-rig.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-end-script-"));
const sids = new Set<number>();
const sshds: ChildProcess[] = [];

function killSession(sid: number): void {
  for (const entry of allEntries().filter((candidate) => candidate.sid === sid)) {
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      // it ended meanwhile
    }
  }
}

after(() => {
  sids.forEach(killSession);
  for (const sshd of sshds) {
    sshd.kill("SIGKILL");
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// A stand-in sshd: named so, it starts the call in its own session with a real pipe as stdin (node's own
// child stdin is a socket), feeds it what we write, closes it when we close, and reaps the call.
const SSHD = `
import os, threading
open("/proc/self/comm", "w").write("sshd")
r, w = os.pipe()
out, err = os.pipe()
pid = os.fork()
if pid == 0:
    os.setsid()
    os.dup2(r, 0); os.dup2(err, 1); os.dup2(err, 2)
    for fd in (r, w, out, err): os.close(fd)
    os.execvp("bash", ["bash", "-s"])
os.close(r); os.close(err)
print(pid, flush=True)
def feed():
    try:
        while True:
            data = os.read(0, 65536)
            if not data: break
            os.write(w, data)
    except OSError: pass
    os.close(w)
    print('closed', flush=True)
threading.Thread(target=feed, daemon=True).start()
os.waitpid(pid, 0)
`;

// The sshd of a connection an ending step comes over: open from `connect` on, it runs one step.
const STEP_SSHD = `
import json, subprocess, sys
open("/proc/self/comm", "w").write("sshd")
print("open", flush=True)
sys.exit(subprocess.run(json.loads(sys.stdin.readline()), start_new_session=True).returncode)
`;

type CallOptions = {
  record?: string | null;
  detached?: boolean;
  /** Bash source run by the prelude before it execs the command. */
  prelude?: string;
  /** Replaces fd 7 before the command starts. */
  replaceFd7?: boolean;
};

type Call = {
  sid: number;
  hangUp: () => Promise<void>;
  /** The connection dies: the call's sshd is gone, the call sits under pid 1. */
  disconnect: () => Promise<void>;
};

async function call(command: string, record: string, options: CallOptions = {}): Promise<Call> {
  const { ACPX_SESSION_RECORD_ID: _own, NV_WB_FD7: _pipe, ...env } = process.env;
  const sshd = spawn("python3", ["-c", SSHD], { env, stdio: ["pipe", "pipe", "ignore"] });
  sshds.push(sshd);
  let out = "";
  sshd.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  const quoted = `'${command.replaceAll("'", "'\\''")}'`;
  const identity = `export ACPX_SESSION_RECORD_ID=${options.record ?? record}`;
  const last = options.detached
    ? `setsid sh -c ${quoted} </dev/null 7<&- & exit 0`
    : `exec 7<&0 0</dev/null; export NV_WB_FD7="$(readlink /proc/self/fd/7)"; ` +
      `${options.replaceFd7 ? "exec 7</dev/null; " : ""}exec -- bash -c ${quoted}`;
  sshd.stdin.write(`${options.prelude ?? ":"}\n${identity}\n${last}\n`);
  sshd.stdin.on("error", () => {});
  const sid = Number(
    await waitFor(() => (out.includes("\n") ? out.trim() : undefined), "the call"),
  );
  sids.add(sid);
  const hangUp = async () => {
    sshd.stdin.end();
    await waitFor(() => (out.includes("closed") || !alive(sid) ? true : undefined), "the hang-up");
  };
  const disconnect = async () => {
    sshd.kill("SIGKILL");
    await waitFor(() => (readEntry(sid)?.ppid === 1 || !alive(sid) ? true : undefined), "pid 1");
  };
  return { sid, hangUp, disconnect };
}

type Answer = { v: number; ended: number; left: number; unknown: number; stuck: string[] };

type Connection = { sshd: ChildProcess; output: () => string };

/**
 * ⚠️ A row about a call that OUTLIVES ITS ROOT under pid 1 opens its connection before the call, as in
 * production, where both use the same one. Opened after, it is the broken-connection case (row 22).
 */
async function connect(): Promise<Connection> {
  const sshd = spawn("python3", ["-c", STEP_SSHD], { stdio: ["pipe", "pipe", "inherit"] });
  sshds.push(sshd);
  let out = "";
  sshd.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  await waitFor(() => (out.includes("open") ? true : undefined), "the connection");
  return { sshd, output: () => out };
}

type EndOptions = {
  /** Seconds since the cut client sent its command, and since the Stop, as the owner measured them. */
  sentAgo?: number;
  stopAgo?: number;
  /** A cut client had a connection of its own. */
  ownConnection?: boolean;
  via?: Connection;
  stuck?: string[];
};

async function end(record: string, options: EndOptions = {}): Promise<Answer> {
  const { sshd, output } = options.via ?? (await connect());
  const ago = [options.sentAgo ?? 60, options.stopAgo ?? 0].map(String);
  const own = options.ownConnection ? "1" : "0";
  const step = [WORKBENCH_END_SCRIPT, record, ...ago, own, ...(options.stuck ?? [])];
  const closed = new Promise((resolve) => {
    sshd.once("close", resolve);
  });
  sshd.stdin?.write(`${JSON.stringify(["python3", "-c", ...step])}\n`);
  assert.equal(await closed, 0);
  return JSON.parse(output().trim().split("\n").at(-1) ?? "") as Answer;
}

const file = (name: string) => path.join(dir, `${name}-${randomUUID()}`);
const members = (sid: number) => allEntries().filter((entry) => entry.sid === sid);
const alive = (pid: number) => !["Z", "X", undefined].includes(readEntry(pid)?.state);
const size = (name: string) => fs.statSync(name, { throwIfNoEntry: false })?.size ?? 0;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function appears(name: string): Promise<string> {
  return await waitFor(
    () => (size(name) > 0 ? fs.readFileSync(name, "utf8").trim() : undefined),
    name,
  );
}

function answer(ended: number, left = 0, unknown = 0): Answer {
  return { v: 1, ended, left, unknown, stuck: [] };
}

const loop = (log: string) => `while :; do echo x >> ${log}; sleep 0.05; done`;

test("1: caller gone → ended, its log grows no further; caller alive → untouched", async () => {
  const record = randomUUID();
  const [goneLog, liveLog] = [file("gone"), file("live")];
  const gone = await call(loop(goneLog), record);
  const live = await call(loop(liveLog), record);
  await Promise.all([appears(goneLog), appears(liveLog)]);
  await gone.hangUp();
  assert.deepEqual(await end(record), answer(1));
  assert.deepEqual(members(gone.sid), []);
  const [goneSize, liveSize] = [size(goneLog), size(liveLog)];
  await settle(300);
  assert.equal(size(goneLog), goneSize);
  assert.ok(size(liveLog) > liveSize, "the call whose caller lives runs on");
  assert.ok(alive(live.sid));
});

test("1b: a hang-up still on its way when the step looks → ended", async () => {
  const record = randomUUID();
  const log = file("lag");
  const run = await call(loop(log), record);
  await appears(log);
  const answered = end(record);
  await waitFor(
    () => (allEntries().some((entry) => entry.comm === "python3") ? true : undefined),
    "it",
  );
  await run.hangUp();
  assert.deepEqual(await answered, answer(1));
});

test("2: a detached job (no NV_WB_FD7) → untouched", async () => {
  const record = randomUUID();
  const log = file("detached");
  const job = await call(`echo $$ > ${log}; exec sleep 300`, record, { detached: true });
  const pid = Number(await appears(log));
  sids.add(pid);
  await job.hangUp();
  assert.deepEqual(await end(record), answer(0));
  assert.ok(alive(pid));
});

test("3: a server a finished call left behind → untouched, with and without setsid", async () => {
  const record = randomUUID();
  const via = await connect();
  const [plain, own] = [file("plain"), file("own")];
  const first = await call(`sleep 300 & echo $! > ${plain}`, record);
  const second = await call(`setsid sh -c 'echo $$ > ${own}; exec sleep 300' &`, record);
  const pids = [Number(await appears(plain)), Number(await appears(own))];
  pids.forEach((pid) => sids.add(readEntry(pid)?.sid ?? pid));
  await waitFor(
    () => (!alive(first.sid) && !alive(second.sid) ? true : undefined),
    "both calls end",
  );
  await first.hangUp();
  await second.hangUp();
  assert.deepEqual(await end(record, { via }), answer(0));
  assert.deepEqual(pids.map(alive), [true, true]);
});

test("4: a setsid child of the running command survives; a nohup child ends with it", async () => {
  const record = randomUUID();
  const via = await connect();
  const [own, nohup] = [file("own"), file("nohup")];
  const run = await call(
    `setsid sh -c 'echo $$ > ${own}; exec sleep 300' & nohup sleep 300 >/dev/null 2>&1 & echo $! > ${nohup}; sleep 300`,
    record,
  );
  const [ownPid, nohupPid] = [Number(await appears(own)), Number(await appears(nohup))];
  sids.add(ownPid);
  await run.hangUp();
  assert.deepEqual(await end(record, { via }), answer(1));
  assert.deepEqual([alive(ownPid), alive(nohupPid), alive(run.sid)], [true, false, false]);
});

test("5: another session's call → untouched, its caller gone too", async () => {
  const record = randomUUID();
  const log = file("other");
  const other = await call(loop(log), record, { record: randomUUID() });
  await appears(log);
  await other.hangUp();
  assert.deepEqual(await end(record), answer(0));
  assert.ok(alive(other.sid));
});

test("6: a call abandoned 15 s before the cut one was sent → untouched; inside the window → ended", async () => {
  const record = randomUUID();
  const log = file("old");
  const old = await call(loop(log), record);
  await appears(log);
  await old.hangUp();
  await settle(15_000);
  assert.deepEqual(await end(record, { sentAgo: 0 }), answer(0));
  assert.ok(alive(old.sid));
  assert.deepEqual(await end(record, { sentAgo: 15 }), answer(1));
  assert.equal(alive(old.sid), false);
});

test("6b: the attempt was 5 s on its way → the cut call is found", async () => {
  const record = randomUUID();
  const log = file("slow");
  const run = await call(loop(log), record);
  await appears(log);
  await run.hangUp();
  await settle(5_000); // the owner measured before them, right after the call was sent
  assert.deepEqual(await end(record, { sentAgo: 0.1, stopAgo: 0 }), answer(1));
  assert.equal(alive(run.sid), false);
});

test("6c: a call that started more than 10 s after the Stop → untouched", async () => {
  const record = randomUUID();
  const log = file("later");
  const run = await call(loop(log), record);
  await appears(log);
  await run.hangUp();
  assert.deepEqual(await end(record, { stopAgo: 20 }), answer(0));
  assert.ok(alive(run.sid));
});

test("no wall clock: two pods' clocks may differ, so the step never reads its own", () => {
  assert.doesNotMatch(
    WORKBENCH_END_SCRIPT,
    /time\.(?:time|localtime|gmtime|clock_gettime)|datetime|btime/u,
  );
  assert.match(WORKBENCH_END_SCRIPT, /\/proc\/uptime/u);
});

test("7: ignores TERM → KILLed; has a TERM handler → the handler ran", async () => {
  const record = randomUUID();
  const [deaf, polite, handled] = [file("deaf"), file("polite"), file("handled")];
  const first = await call(`trap '' TERM; ${loop(deaf)}`, record);
  const second = await call(`trap 'echo done > ${handled}; exit 0' TERM; ${loop(polite)}`, record);
  await Promise.all([appears(deaf), appears(polite)]);
  await first.hangUp();
  await second.hangUp();
  assert.deepEqual(await end(record), answer(2));
  assert.deepEqual([alive(first.sid), alive(second.sid)], [false, false]);
  assert.equal(fs.readFileSync(handled, "utf8"), "done\n");
});

test("8: freeze — the command after the one that is running never starts, 50 runs", async () => {
  const run = async () => {
    const record = randomUUID();
    const [ready, marker] = [file("ready"), file("marker")];
    const shell = await call(`echo r > ${ready}; sleep 30; touch ${marker}`, record);
    await appears(ready);
    await waitFor(() => (members(shell.sid).length > 1 ? true : undefined), "the sleep");
    await shell.hangUp();
    assert.deepEqual(await end(record), answer(1));
    assert.equal(fs.existsSync(marker), false, "the next command ran");
  };
  for (let batch = 0; batch < 10; batch += 1) {
    await Promise.all(Array.from({ length: 5 }, run));
  }
});

test("9: still in the prelude → found and ended; one that never leaves it → unknown, untouched", async () => {
  const record = randomUUID();
  const log = file("late");
  const late = await call(loop(log), record, { prelude: "sleep 1" });
  await late.hangUp();
  assert.deepEqual(await end(record), answer(1));
  assert.equal(alive(late.sid), false);
  const never = await call(loop(log), record, { prelude: "sleep 300" });
  await never.hangUp();
  assert.deepEqual(await end(record), answer(0, 0, 1));
  assert.ok(alive(never.sid));
  // Any session's ending step would wait for it: it must not outlive this row.
  killSession(never.sid);
});

test("10: fd 7 replaced → unknown, untouched", async () => {
  const record = randomUUID();
  const log = file("replaced");
  const run = await call(loop(log), record, { replaceFd7: true });
  await appears(log);
  await run.hangUp();
  assert.deepEqual(await end(record), answer(0, 0, 1));
  assert.ok(alive(run.sid));
});

test("a process an earlier attempt could not end is found again by pid and start, never by pid alone", async () => {
  const record = randomUUID();
  const child = file("child");
  const run = await call(`sleep 300 & echo $! > ${child}`, record);
  const pid = Number(await appears(child));
  await waitFor(() => (alive(run.sid) ? undefined : true), "the root to end");
  const start = readEntry(pid)?.startTicks;
  assert.deepEqual(await end(record, { stuck: [`${pid}:1`] }), answer(0));
  assert.ok(alive(pid), "another process under that pid is not touched");
  assert.deepEqual(await end(record, { stuck: [`${pid}:${start}`] }), answer(0));
  assert.equal(alive(pid), false);
});

test("21: A leaves a setsid server and returns while B runs → B ends, the server lives, nothing unknown", async () => {
  const record = randomUUID();
  const via = await connect();
  const [server, log] = [file("server"), file("b")];
  const [a, b] = await Promise.all([
    call(`setsid sh -c 'echo $$ > ${server}; exec sleep 300' >/dev/null 2>&1 &`, record),
    call(loop(log), record),
  ]);
  const pid = Number(await appears(server));
  sids.add(pid);
  await appears(log);
  await waitFor(() => (alive(a.sid) ? undefined : true), "A to end");
  await Promise.all([a.hangUp(), b.hangUp()]);
  assert.deepEqual(await end(record, { via }), answer(1));
  assert.deepEqual([alive(pid), alive(b.sid)], [true, false]);
});

test("22: the connection broke, the root is under pid 1 → unknown, untouched, whatever its output is", async () => {
  for (const output of ["", "exec >/dev/null 2>&1; "]) {
    const record = randomUUID();
    const log = file("cut");
    const older = await connect();
    const run = await call(`${output}${loop(log)}`, record);
    await appears(log);
    await run.disconnect();
    // The opposite: over a connection that was there before the call, nothing under pid 1 is looked at.
    assert.deepEqual(await end(record, { via: older }), answer(0));
    assert.deepEqual(await end(record), answer(0, 0, 1));
    assert.ok(alive(run.sid));
  }
});

test("23: the connection broke, the command ended by itself, its setsid child holds its output → never ended", async () => {
  const record = randomUUID();
  const server = file("server");
  const run = await call(`setsid sh -c 'echo $$ > ${server}; exec sleep 300' & sleep 2`, record);
  const pid = Number(await appears(server));
  sids.add(pid);
  await run.disconnect();
  assert.deepEqual(await end(record), answer(0, 0, 1), "the command itself, still running");
  await waitFor(() => (alive(run.sid) ? undefined : true), "the command to end");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.deepEqual(await end(record), answer(0, 0, 1));
    assert.ok(alive(pid), `attempt ${attempt}`);
  }
});

test("24: a cut client had its own connection, the step comes over an older one → unknown with the flag; without it a left server is no reason to warn", async () => {
  const [record, other] = [randomUUID(), randomUUID()];
  const [log, server] = [file("own"), file("server")];
  const shared = [await connect(), await connect(), await connect()];
  const run = await call(loop(log), record);
  const done = await call(
    `setsid sh -c 'echo $$ > ${server}; exec sleep 300' >/dev/null 2>&1 &`,
    other,
  );
  await appears(log);
  const pid = Number(await appears(server));
  sids.add(pid);
  await waitFor(() => (alive(done.sid) ? undefined : true), "the finished call to end");
  await run.disconnect();
  assert.deepEqual(await end(record, { via: shared[0], ownConnection: true }), answer(0, 0, 1));
  assert.ok(alive(run.sid));
  assert.deepEqual(await end(other, { via: shared[1] }), answer(0));
  assert.deepEqual(await end(other, { via: shared[2], ownConnection: true }), answer(0, 0, 1));
  assert.ok(alive(pid));
});
