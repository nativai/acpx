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

// A new connection's sshd: younger than the Stop, it runs the ending step.
const NEW_SSHD = `
import subprocess, sys
open("/proc/self/comm", "w").write("sshd")
sys.exit(subprocess.run(sys.argv[1:], start_new_session=True).returncode)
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

async function end(
  record: string,
  options: {
    from?: number;
    stopAt?: number;
    clock?: number;
    reconnected?: boolean;
    stuck?: string[];
  } = {},
) {
  const now = Date.now() / 1_000;
  const args = [options.from ?? now - 60, options.stopAt ?? now, options.clock ?? now].map((at) =>
    at.toFixed(3),
  );
  const step = ["-c", WORKBENCH_END_SCRIPT, record, ...args, ...(options.stuck ?? [])];
  const child = spawn(
    "python3",
    options.reconnected ? ["-c", NEW_SSHD, "python3", ...step] : step,
    { detached: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0);
  return JSON.parse(out) as Answer;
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
  assert.deepEqual(await end(record), answer(0));
  assert.deepEqual(pids.map(alive), [true, true]);
});

test("4: a setsid child of the running command survives; a nohup child ends with it", async () => {
  const record = randomUUID();
  const [own, nohup] = [file("own"), file("nohup")];
  const run = await call(
    `setsid sh -c 'echo $$ > ${own}; exec sleep 300' & nohup sleep 300 >/dev/null 2>&1 & echo $! > ${nohup}; sleep 300`,
    record,
  );
  const [ownPid, nohupPid] = [Number(await appears(own)), Number(await appears(nohup))];
  sids.add(ownPid);
  await run.hangUp();
  assert.deepEqual(await end(record), answer(1));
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

test("6: a call abandoned before the window → untouched; the same call inside it → ended", async () => {
  const record = randomUUID();
  const log = file("old");
  const old = await call(loop(log), record);
  await appears(log);
  await old.hangUp();
  assert.deepEqual(await end(record, { from: Date.now() / 1_000 + 5 }), answer(0));
  assert.ok(alive(old.sid));
  assert.deepEqual(await end(record), answer(1));
  assert.equal(alive(old.sid), false);
});

test("6b: the owner's clock is a minute off, either way → the cut call is still found and ended", async () => {
  for (const off of [-60, 60]) {
    const record = randomUUID();
    const log = file("clock");
    const run = await call(loop(log), record);
    await appears(log);
    await run.hangUp();
    const now = Date.now() / 1_000 + off; // the owner's
    const window = { from: now - 5, stopAt: now };
    // The opposite: the same window from a clock that is right finds nothing.
    assert.deepEqual(await end(record, window), answer(0), `precondition, ${off} s`);
    assert.deepEqual(await end(record, { ...window, clock: now }), answer(1), `${off} s`);
    assert.equal(alive(run.sid), false);
  }
});

test("6c: a normal delay of the step moves nothing", async () => {
  const record = randomUUID();
  const log = file("delay");
  const run = await call(loop(log), record);
  await appears(log);
  await run.hangUp();
  const now = Date.now() / 1_000;
  // Sent 4 s ago, for a window that closed 3 s ago. Moved by those 4 s it would hold the call.
  assert.deepEqual(await end(record, { stopAt: now - 13, clock: now - 4 }), answer(0));
  assert.ok(alive(run.sid));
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
  assert.deepEqual(await end(record), answer(1));
  assert.deepEqual([alive(pid), alive(b.sid)], [true, false]);
});

test("22: the connection broke — output still the call's pipe → ended; own output → unknown, untouched", async () => {
  const [record, other] = [randomUUID(), randomUUID()];
  const [cut, own] = [file("cut"), file("own")];
  const first = await call(loop(cut), record);
  const second = await call(`exec >/dev/null 2>&1; ${loop(own)}`, other);
  await Promise.all([appears(cut), appears(own)]);
  await Promise.all([first.disconnect(), second.disconnect()]);
  // The opposite: on the connection the Stop found, nothing under pid 1 is looked at.
  assert.deepEqual(
    await end(record, { reconnected: true, stopAt: Date.now() / 1_000 + 5 }),
    answer(0),
  );
  assert.ok(alive(first.sid));
  assert.deepEqual(await end(record, { reconnected: true }), answer(1));
  assert.equal(alive(first.sid), false);
  assert.deepEqual(await end(other, { reconnected: true }), answer(0, 0, 1));
  assert.ok(alive(second.sid));
});

test("22b: the connection broke — a server a finished call left behind → untouched", async () => {
  const record = randomUUID();
  const server = file("server");
  const done = await call(
    `setsid sh -c 'echo $$ > ${server}; exec sleep 300' >/dev/null 2>&1 &`,
    record,
  );
  const pid = Number(await appears(server));
  sids.add(pid);
  await waitFor(() => (alive(done.sid) ? undefined : true), "the call to end");
  await done.disconnect();
  assert.equal((await end(record, { reconnected: true })).ended, 0);
  assert.ok(alive(pid));
});
