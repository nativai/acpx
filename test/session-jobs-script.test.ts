// brick 43f79392 — the job half of the script, against REAL processes: what it lists, what it ends, and what it
// must never touch. Calls are built as in test/workbench-end-script.test.ts: a process named `sshd` starts them in
// a session of their own. The script lists the whole machine, so each row looks only at its own processes.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  SESSION_JOBS_SCRIPT,
  type FoundJob,
  type JobsAnswer,
  type JobsRequest,
} from "../src/cli/session/session-jobs-script.js";
import { allEntries, readEntry, waitFor } from "./reap-rig.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-jobs-script-"));
const started: ChildProcess[] = [];
const mark = `ACPX_JOBS_TEST=${randomUUID()}`;

function marked(): number[] {
  return allEntries()
    .map((entry) => entry.pid)
    .filter((pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(mark);
      } catch {
        return false;
      }
    });
}

after(() => {
  for (const pid of [...marked(), ...started.map((child) => child.pid ?? 0)]) {
    try {
      if (pid > 1) {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // it ended already
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const SEAT = randomUUID();
const alive = (pid: number) => !["Z", "X", undefined].includes(readEntry(pid)?.state);
const file = (name: string) => path.join(dir, `${name}-${randomUUID()}`);
const size = (name: string) => fs.statSync(name, { throwIfNoEntry: false })?.size ?? 0;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Who = { seat?: string | null; record?: string };

function identity({ seat = SEAT, record = "rec" }: Who): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    ...(seat === null
      ? {}
      : { ACPX_SEAT_URL: `https://a.example/?seat=${seat}`, ACPX_SESSION_RECORD_ID: record }),
    [mark.split("=")[0]]: mark.split("=")[1],
  };
}

/** A process that leads a session of its own under pid 1, as `workbench-exec --detach` leaves one. */
async function left(command: string[], who: Who = {}): Promise<number> {
  const out = file("pid");
  const script = `echo $$ > ${out}.tmp && mv ${out}.tmp ${out}; exec "$@"`;
  execFileSync("setsid", ["-f", "sh", "-c", script, "sh", ...command], {
    env: identity(who),
    stdio: "ignore",
    cwd: dir,
  });
  return Number(await waitFor(() => (size(out) ? fs.readFileSync(out, "utf8") : undefined), out));
}

function ask(request: Partial<JobsRequest> = {}): JobsAnswer {
  const full = { where: "workbench", seat: SEAT, ids: [], ...request };
  const out = execFileSync("python3", ["-c", SESSION_JOBS_SCRIPT, JSON.stringify(full)], {
    encoding: "utf8",
  });
  return JSON.parse(out) as JobsAnswer;
}

const jobOf = (answer: JobsAnswer, pid: number): FoundJob | undefined =>
  answer.jobs.find((job) => job.id.split(":")[2] === String(pid));

async function job(pid: number, request: Partial<JobsRequest> = {}): Promise<FoundJob> {
  return await waitFor(() => jobOf(ask(request), pid), `the job ${pid}`);
}

test("a detached job is listed with program and script, and ends with its setsid child; its neighbour lives", async () => {
  const log = file("log");
  const child = file("child");
  const script = path.join(dir, "suite.sh");
  fs.writeFileSync(
    script,
    `setsid sh -c 'echo $$ > ${child}; sleep 600' & while :; do sleep 1; done`,
  );
  const wrapper = 'l=$1; shift; "$@"; rc=$?; echo "workbench-exec: exit=$rc"';
  fs.writeFileSync(log, "half a line");
  const pid = await left([
    "sh",
    "-c",
    `exec sh -c '${wrapper.replaceAll("'", "'\\''")}' workbench-exec-job ${log} bash ${script} >> ${log} 2>&1`,
  ]);
  const neighbour = await left(["sleep", "600"]);
  const childPid = Number(
    await waitFor(() => (size(child) ? fs.readFileSync(child, "utf8") : undefined), "the child"),
  );
  const found = await waitFor(() => {
    const now = jobOf(ask(), pid);
    return now?.log ? now : undefined;
  }, "the job with its log");
  assert.deepEqual(
    [found.name, found.endable, found.log, found.ports],
    ["bash suite.sh", true, log, []],
  );
  assert.equal(
    jobOf(ask(), childPid),
    undefined,
    "its setsid child is part of it, not a second row",
  );
  assert.ok(Math.abs(found.started - Date.now()) < 60_000);

  const answer = ask({ ids: [found.id] });
  assert.deepEqual(answer.results, { [found.id]: "ended" });
  assert.deepEqual([alive(pid), alive(childPid), alive(neighbour)], [false, false, true]);
  assert.ok(jobOf(answer, neighbour), "the neighbour is still listed");
  assert.equal(
    fs.readFileSync(log, "utf8"),
    "half a line\nworkbench-exec: exit=143 (ended from atrium)\n",
  );
  // The second click, and an id of another pod with this neighbour's pid and start.
  assert.deepEqual(ask({ ids: [found.id] }).results, { [found.id]: "gone" });
  const [, , at, ticks] = (await job(neighbour)).id.split(":");
  const elsewhere = `wb:${randomUUID()}:${at}:${ticks}`;
  const older = (await job(neighbour)).id.replace(/\d+$/u, "1");
  assert.deepEqual(ask({ ids: [elsewhere, older] }).results, {
    [elsewhere]: "gone",
    [older]: "gone",
  });
  assert.ok(alive(neighbour), "neither hits the process with the same pid");
});

test("no proof, or another seat's: listed, not endable, untouched when asked", async () => {
  const bare = await left(["sleep", "600"], { seat: null });
  const other = await left(["sleep", "600"], { seat: randomUUID() });
  for (const pid of [bare, other]) {
    const found = await job(pid);
    assert.equal(found.endable, false);
    assert.deepEqual(ask({ ids: [found.id] }).results, { [found.id]: "not-ended" });
    assert.ok(alive(pid));
  }
});

test("a job whose child names another seat is not endable", async () => {
  const foreign = `https://a.example/?seat=${randomUUID()}`;
  const pid = await left(["sh", "-c", `ACPX_SEAT_URL='${foreign}' sleep 600 & wait`]);
  await waitFor(() => (jobOf(ask(), pid)?.endable === false ? true : undefined), "the child");
  const found = await job(pid);
  assert.deepEqual(ask({ ids: [found.id] }).results, { [found.id]: "not-ended" });
  assert.ok(alive(pid));
});

test("a listening process is a server with its port", async () => {
  const script = path.join(dir, "server.py");
  const port = file("port");
  fs.writeFileSync(
    script,
    `import socket, time\ns = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen()\nopen("${port}", "w").write(str(s.getsockname()[1]))\ntime.sleep(600)\n`,
  );
  const pid = await left(["python3", script]);
  const at = Number(
    await waitFor(() => (size(port) ? fs.readFileSync(port, "utf8") : undefined), "the port"),
  );
  const found = await job(pid);
  assert.deepEqual(found.ports, [at]);
  assert.match(found.name ?? "", /^python3[\d.]* server\.py$/u);
});

test("password: nothing of a command line or an environment but program and script", async () => {
  const secret = `hunter2-${randomUUID()}`;
  const pids = [
    await left(["python3", "-c", "import time; time.sleep(600)", `--password=${secret}`]),
    await left(["sleep", "600"], { record: `rec-${secret}` }),
    await left(["env", `TOKEN=${secret}`, "sleep", "601"]),
  ];
  for (const pid of pids) {
    await job(pid);
  }
  const answer = JSON.stringify(ask());
  assert.equal(answer.includes("hunter2"), false);
  assert.equal(answer.includes("import time"), false);
});

test("freeze: the command after the running one never starts, 20 runs; one that ignores TERM is killed", async () => {
  const runs = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const marker = file("marker");
      return { marker, pid: await left(["sh", "-c", `sleep 600; touch ${marker}; sleep 600`]) };
    }),
  );
  const deaf = await left(["sh", "-c", "trap '' TERM; while :; do sleep 1; done"]);
  const listed = ask();
  const ids = [...runs.map(({ pid }) => pid), deaf].map((pid) => jobOf(listed, pid)?.id ?? "?");
  const { results } = ask({ ids });
  assert.deepEqual(new Set(Object.values(results)), new Set(["ended"]));
  await settle(300);
  assert.deepEqual(
    runs.filter(({ marker }) => fs.existsSync(marker)),
    [],
  );
  assert.equal(alive(deaf), false);
});

// A stand-in sshd that starts one call and keeps or closes its input pipe.
const SSHD = `
import os, sys
open("/proc/self/comm", "w").write("sshd")
r, w = os.pipe()
pid = os.fork()
if pid == 0:
    os.setsid(); os.dup2(r, 7); os.close(r); os.close(w)
    os.environ["NV_WB_FD7"] = os.readlink("/proc/self/fd/7")
    os.execvp("sleep", ["sleep", "600"])
os.close(r); print(pid, flush=True)
sys.stdin.readline(); os.close(w); print("closed", flush=True)
os.waitpid(pid, 0)
`;

test("a call somebody waits for is no job; once its caller is gone it is one", async () => {
  const sshd = spawn("python3", ["-c", SSHD], {
    env: identity({}),
    stdio: ["pipe", "pipe", "ignore"],
  });
  started.push(sshd);
  let out = "";
  sshd.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  const pid = Number(await waitFor(() => out.split("\n")[0] || undefined, "the call"));
  await waitFor(() => (readEntry(pid)?.comm === "sleep" ? true : undefined), "the command");
  assert.equal(jobOf(ask(), pid), undefined);
  sshd.stdin.end("\n");
  await waitFor(() => (out.includes("closed") ? true : undefined), "the hang-up");
  assert.equal((await job(pid)).endable, true);
});

test("own shell: what a command left with setsid or nohup is listed and ends; the agent, ssh, its browser and another owner are not", async () => {
  const record = randomUUID();
  const ssh = path.join(dir, "ssh");
  const browser = path.join(dir, "agent-browser-linux");
  for (const copy of [ssh, browser]) {
    fs.copyFileSync("/bin/sleep", copy);
    fs.chmodSync(copy, 0o755);
  }
  // The agent: a leader whose own session also holds what `nohup … &` leaves (the shell in between exits).
  const inner = file("inner");
  const nohup = file("nohup");
  const agent = spawn(
    "sh",
    [
      "-c",
      `sh -c 'nohup sleep 600 >/dev/null 2>&1 & echo $! > ${nohup}'; sleep 600 & echo $! > ${inner}; wait`,
    ],
    { env: identity({ record }), stdio: "ignore", detached: true },
  );
  started.push(agent);
  const owner = agent.pid ?? 0;
  const read = async (name: string) =>
    Number(await waitFor(() => (size(name) ? fs.readFileSync(name, "utf8") : undefined), name));
  const [innerPid, nohupPid] = [await read(inner), await read(nohup)];
  const server = await left(["sleep", "600"], { record });
  const never = [
    await left([ssh, "600"], { record }),
    await left([browser, "600"], { record }),
    await left(["sh", "-c", "sleep 600; true", "__queue-owner"], { record }),
    await left(["sleep", "600"], { record: randomUUID() }),
    innerPid,
    owner,
  ];
  const request: Partial<JobsRequest> = { where: "shell", record, owner };
  const answer = ask(request);
  assert.deepEqual(
    answer.jobs.map((found) => Number(found.id.split(":")[2])).toSorted((a, b) => a - b),
    [server, nohupPid].toSorted((a, b) => a - b),
  );
  assert.ok(answer.jobs.every((found) => found.endable && found.id.startsWith("sh:")));
  const ids = answer.jobs.map((found) => found.id);
  assert.deepEqual(Object.values(ask({ ...request, ids }).results), ["ended", "ended"]);
  assert.deepEqual([alive(server), alive(nohupPid)], [false, false]);
  assert.ok(never.every(alive), "everything else lives, the agent whose session id it shared too");
});

test("own shell: the input helper a cut workbench-exec leaves is no job; a client that still runs is one", async () => {
  const record = randomUUID();
  const client = path.join(dir, "workbench-exec");
  const ssh = path.join(dir, "ssh-of-client", "ssh");
  fs.mkdirSync(path.dirname(ssh));
  fs.copyFileSync("/bin/sleep", ssh);
  fs.chmodSync(ssh, 0o755);
  fs.writeFileSync(client, '[ "$1" = keeper ] && while :; do sleep 1; done; "$1" 600; true');
  const keeper = await left(["bash", client, "keeper"], { record });
  const running = await left(["bash", client, ssh], { record });
  const request: Partial<JobsRequest> = { where: "shell", record, owner: 0 };
  await job(running, request);
  assert.equal(jobOf(ask(request), keeper), undefined);
});

test("own shell: a background task's processes give its name and ports, and are no job", async () => {
  const record = randomUUID();
  const agent = spawn("sh", ["-c", "sleep 600 & wait"], {
    env: identity({ record }),
    stdio: "ignore",
    detached: true,
  });
  started.push(agent);
  await settle(200);
  const answer = ask({ where: "shell", record, owner: agent.pid, tasks: { t1: [agent.pid ?? 0] } });
  assert.deepEqual(answer.tasks, { t1: { name: "sleep", ports: [] } });
  assert.deepEqual(answer.jobs, []);
});
