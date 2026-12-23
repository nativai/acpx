import { ENDING_STEP_ENV, ENDING_STEP_SCRIPT, PROC_SCRIPT } from "./workbench-end-script.js";

/**
 * brick 43f79392 — what of a session still runs, and ending exactly the chosen part of it: the second half of
 * the Python script a Stop, `acpx jobs list` and `acpx jobs end` run. It runs in the workbench, and once more in
 * the agent's own pod for what a command left there with `setsid` or `nohup`. Its last argument is one JSON
 * object (`JobsRequest`); it prints one JSON line (`JobsAnswer`).
 *
 * A JOB is the processes of one session id that nobody waits for, plus everything that descends from them.
 *   - `where: "workbench"`: every process there, except what pid 1 and sshd run themselves.
 *   - `where: "shell"`: processes that carry this session's record id, except the owner and its tree, another
 *     session's queue owner, ssh connections and the agent's browser. ⚠️ A session id that also holds one of
 *     those is never taken as a whole: a harness may run commands in the OWNER's own session.
 *
 * ⚠️ ENDS ONLY IDS IT WAS GIVEN, and only a job whose own `ACPX_SEAT_URL` names this seat. An id holds the pod,
 * the pid and its start ticks, so an old one can never hit another process. Rows in test/session-jobs-script.test.ts.
 *
 * 🛑 The only words that leave a command line are the program's file name and, if one of the first arguments is an
 * existing file, that file's name. Nothing of an environment ever does. `log` is for the owner alone.
 */
export type JobsRequest = {
  where: "workbench" | "shell";
  seat: string;
  ids: string[];
  /** `shell`: this session, and the process whose tree is the agent itself. */
  record?: string;
  owner?: number;
  /** `shell`: the processes of each own background task, for its fallback name and its ports. */
  tasks?: Record<string, number[]>;
};

export type FoundJob = {
  id: string;
  name?: string;
  /** Unix milliseconds. */
  started: number;
  ports: number[];
  endable: boolean;
  /** The output file of a `workbench-exec --detach` job. */
  log?: string;
};

export type JobsAnswer = {
  jobs: FoundJob[];
  results: Record<string, "ended" | "gone" | "not-ended">;
  tasks: Record<string, { name?: string; ports: number[] }>;
};

const JOBS_SCRIPT = String.raw`
import re, select

STEP_MARK = b"${ENDING_STEP_ENV}"
SHELL_JOBS = JOBS["where"] == "shell"
SEAT, OWNER = JOBS["seat"].lower().encode(), JOBS.get("owner") or 0
ME = os.getsid(0)

def link(path):
    try: return os.readlink(path)
    except OSError: return ""

def first_env(name):
    try: return (value(read("/proc/1/environ").split(b"\0"), name) or b"").decode("ascii", "replace")
    except OSError: return ""

# The pod: its uid where it is told, else this boot and this pid namespace, which name it as well.
POD = first_env(b"NV_POD_UID") if not SHELL_JOBS else ""
if not re.fullmatch(r"[0-9a-f-]{8,40}", POD):
    POD = read("/proc/sys/kernel/random/boot_id").decode()[:8] + "-" + re.sub(r"\D", "", link("/proc/self/ns/pid"))
PREFIX = ("sh:" if SHELL_JOBS else "wb:") + POD + ":"
BOOT = next(int(l.split()[1]) for l in read("/proc/stat").splitlines() if l.startswith(b"btime"))

ENVS = {}
def env_of(p):
    # seat, record and marks of a process; None: not readable
    key = (p.pid, p.start)
    if key not in ENVS:
        try: env = read("/proc/%d/environ" % p.pid).split(b"\0")
        except OSError: env = None
        if env is not None:
            url = re.search(rb"[?&]seat=([0-9a-fA-F-]{36})", value(env, b"ACPX_SEAT_URL") or b"")
            env = {"seat": url and url.group(1).lower(), "record": value(env, b"ACPX_SESSION_RECORD_ID"),
                   "pipe": value(env, b"NV_WB_FD7"), "step": value(env, STEP_MARK) is not None}
        ENVS[key] = env
    return ENVS[key] or {"seat": None, "record": None, "pipe": None, "step": False}

def argv_of(p):
    try: return read("/proc/%d/cmdline" % p.pid).split(b"\0")[:-1]
    except OSError: return []

def program(p):
    exe = os.path.basename(link("/proc/%d/exe" % p.pid).replace(" (deleted)", ""))
    return exe or p.comm

def children(table):
    kids = {}
    for p in table.values(): kids.setdefault(p.ppid, []).append(p)
    return kids

def tree(pids, kids):
    out, todo = set(), list(pids)
    while todo:
        pid = todo.pop()
        if pid in out: continue
        out.add(pid)
        todo += [k.pid for k in kids.get(pid, [])]
    return out

def by_root(p):
    try: return os.stat("/proc/%d" % p.pid).st_uid == 0
    except OSError: return False

def set_apart(table):
    # pids that are never part of a job
    kids = children(table)
    if SHELL_JOBS:
        roots = [OWNER] + [p.pid for p in table.values() if p.comm == "ssh" or program(p).startswith("agent-browser")
                           or p.comm.startswith("agent-browser") or b"__queue-owner" in argv_of(p)]
        apart = tree([r for r in roots if r > 1], kids) | {1}
        up = table.get(OWNER)
        while up and up.pid > 1:
            apart.add(up.pid); up = table.get(up.ppid)
        return apart
    # Whatever shares a session id with pid 1 or with an sshd of root's: the idle loop, its helpers, the connections.
    sids = {1}
    for p in table.values():
        if is_sshd(p) and by_root(p): sids.add(p.sid)
    return {p.pid for p in table.values() if p.sid in sids}

def is_ours(p):
    return not SHELL_JOBS or env_of(p)["record"] == JOBS["record"].encode()

def waited_for(p, table):
    # a call's root whose caller still holds the other end of its input
    if not is_sshd(table.get(p.ppid)): return False
    pipe, fd = env_of(p)["pipe"], 7
    if pipe is None: pipe, fd = os.fsencode(link("/proc/%d/fd/0" % p.pid)), 0
    path = "/proc/%d/fd/%d" % (p.pid, fd)
    if not pipe.startswith(b"pipe:") or os.fsencode(link(path)) != pipe: return False
    try: f = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    except OSError: return False
    try:
        q = select.poll(); q.register(f, select.POLLIN)
        return not any(e & select.POLLHUP for _, e in q.poll(0))
    finally: os.close(f)

class Job(Ending):
    def __init__(self, seeds, shared):
        # sids: session id -> its leader's start ticks, None when the leader is gone already
        self.seen, self.shared = {(p.pid, p.start) for p in seeds}, shared
        self.sids = {}
        self.lead = min(seeds, key=lambda p: (int(p.start), p.pid))
    def add_sids(self, table, members):
        for p in members:
            if p.sid not in self.shared and p.sid not in self.sids:
                leader = table.get(p.sid)
                self.sids[p.sid] = leader.start if leader else None
    def members(self, table):
        apart, kids = set_apart(table), children(table)
        found = {p.pid: p for p in table.values() if (p.pid, p.start) in self.seen}
        self.add_sids(table, found.values())
        while True:
            known = {s for s, start in self.sids.items() if s not in table or table[s].start == start}
            more = [p for p in table.values() if p.pid not in found and p.pid not in apart and p.sid != ME
                    and (p.sid in known or p.ppid in found)]
            if not more: break
            for p in more: found[p.pid] = p
            self.add_sids(table, more)
        found = {k: p for k, p in found.items() if k not in apart}
        self.seen |= {(p.pid, p.start) for p in found.values()}
        return list(found.values())
    def id(self): return PREFIX + "%d:%s" % (self.lead.pid, self.lead.start)
    def ours(self, members):
        seats = {env_of(p)["seat"] for p in members} - {None}
        return env_of(self.lead)["seat"] == SEAT and seats == {SEAT}

def only_keeper(members, table):
    # the input helper of a workbench-exec client that is gone: it notices within a second. A client has an ssh.
    def is_client(p): return any(os.path.basename(a) in (b"workbench-exec", b"workbench") for a in argv_of(p)[1:2])
    pids = {p.pid for p in members}
    return (all(p.comm == "sleep" or is_client(p) for p in members) and any(is_client(p) for p in members)
            and not any(p.comm in ("ssh", "curl") and p.ppid in pids for p in table.values()))

def find_jobs():
    table = scan()
    apart = set_apart(table)
    shared = {table[p].sid for p in apart if p in table}
    mine = {p.pid: p for p in table.values() if p.pid not in apart and p.sid != ME and is_ours(p)}
    def key(p):
        # its session id, or, where that is shared with the agent itself, the topmost process of its tree
        if p.sid not in shared: return p.sid
        while p.ppid in mine and mine[p.ppid].sid == p.sid: p = mine[p.ppid]
        return -p.pid
    units = {}
    for p in mine.values(): units.setdefault(key(p), []).append(p)
    def above(unit):
        # the unit this one's first process was started from, if that one still runs
        lead = min(units[unit], key=lambda p: (p.pid != p.sid, int(p.start), p.pid))
        up = table.get(lead.ppid)
        return key(up) if up and up.pid in mine and key(up) != unit else None
    tops = {}
    for unit in units:
        top, seen = unit, {unit}
        while above(top) is not None and above(top) not in seen:
            top = above(top); seen.add(top)
        tops.setdefault(top, []).extend(units[unit])
    out = []
    for top, members in tops.items():
        if all(p.comm.startswith("workbench-ssh-") for p in members): continue # the box's own watcher of a call
        if SHELL_JOBS and only_keeper(members, table): continue
        if any(waited_for(p, table) or env_of(p)["step"] for p in units[top]): continue
        out.append((Job(members, shared), members))
    return out, table

def listening(pids):
    ports, out = {}, {}
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try: rows = read(path).decode().splitlines()[1:]
        except OSError: continue
        for row in rows:
            f = row.split()
            if f[3] == "0A": ports["socket:[%s]" % f[9]] = int(f[1].rsplit(":", 1)[1], 16)
    for pid in pids:
        try: fds = os.listdir("/proc/%d/fd" % pid)
        except OSError: continue
        found = {ports.get(link("/proc/%d/fd/%s" % (pid, fd))) for fd in fds} - {None}
        if found: out[pid] = found
    return out

SHELLS, WRAPPERS = ("sh", "bash", "dash", "zsh"), ("timeout", "env", "setsid", "nohup", "sudo", "capped-run", "perl")
def script_of(p):
    cwd = link("/proc/%d/cwd" % p.pid) or "/"
    for raw in argv_of(p)[1:4]:
        if not raw or raw.startswith(b"-"): continue
        path = os.path.join(os.fsencode(cwd), raw)
        try: return os.path.basename(raw).decode("utf8", "replace") if os.path.isfile(path) else None
        except (OSError, ValueError): return None

def name_of(members):
    # the first process that says something: a shell only with its script, a sleep only if nothing else is there
    order = sorted(members, key=lambda p: (int(p.start), p.pid))
    names = [(program(p), script_of(p)) for p in order]
    pick = next((n for n in names if n[0] not in WRAPPERS and n[0] != "sleep" and (n[0] not in SHELLS or n[1])), None)
    pick = pick or next((n for n in names if n[0] == "sleep"), None) or (names[0] if names else None)
    return pick and " ".join(w for w in pick if w)

def log_of(lead):
    # the wrapper of workbench-exec --detach: sh -c <script> workbench-exec-job <log> <command>
    argv = argv_of(lead)
    if SHELL_JOBS or argv[3:4] != [b"workbench-exec-job"] or not argv[4:]: return None
    out = os.fsencode(link("/proc/%d/fd/1" % lead.pid))
    return os.fsdecode(out) if out == argv[4] and os.path.isfile(out) else None

def describe(found):
    ports = listening({p.pid for _, members in found for p in members})
    return [{"id": job.id(), "name": name_of(members), "started": int((BOOT + int(job.lead.start) / TICKS) * 1000),
             "ports": sorted(set().union(*[ports.get(p.pid, set()) for p in members])),
             "endable": job.ours(members), "log": log_of(job.lead)} for job, members in found]

def say_ended(log):
    # a job's reader waits for this last line
    try:
        with open(log, "ab+") as f:
            f.seek(0, 2); size = f.tell(); last = b"\n"
            if size: f.seek(size - 1); last = f.read(1)
            f.write((b"" if last == b"\n" else b"\n") + b"workbench-exec: exit=143 (ended from atrium)\n")
    except OSError: pass

def end_jobs(ids):
    results, chosen = {}, []
    if not ids: return results
    by_id = {job.id(): (job, members) for job, members in find_jobs()[0]}
    for i in ids:
        found = by_id.get(i)
        if found and found[0].ours(found[1]): chosen.append((i, found[0], log_of(found[0].lead)))
        elif found: results[i] = "not-ended"
        else:
            m = re.fullmatch(re.escape(PREFIX) + r"(\d{1,10}):(\d{1,20})", i)
            p = look(int(m.group(1))) if m else None
            results[i] = "not-ended" if p and p.start == m.group(2) else "gone"
    for _, job, _ in chosen: Ending.__init__(job)
    while True:
        table, now, busy = scan(), time.monotonic(), False
        for _, job, _ in chosen:
            left = job.members(table)
            if now >= job.kill_at:
                for p in left: send(p, signal.SIGKILL)
            busy = busy or bool(left) and now < job.kill_at + KILL_S
        if not busy: break
        time.sleep(0.03)
    table = scan()
    for i, job, log in chosen:
        results[i] = "not-ended" if job.members(table) else "ended"
        if log and results[i] == "ended": say_ended(log)
    return results

def tasks_of(table):
    out, kids = {}, children(table)
    for task, pids in (JOBS.get("tasks") or {}).items():
        members = [table[p] for p in tree(pids, kids) if p in table]
        ports = listening([p.pid for p in members])
        out[task] = {"name": name_of(members), "ports": sorted(set().union(*ports.values()))}
    return out

results = end_jobs(JOBS["ids"])
found, table = find_jobs()
print(json.dumps({"v": 1, "jobs": describe(found), "results": results, "tasks": tasks_of(table)}))
`;

// Before the ending step reads its own arguments.
const TAKE_REQUEST = "\nJOBS = json.loads(sys.argv.pop())\n";

/** Lists, and ends what `ids` names. Arguments: the request. */
export const SESSION_JOBS_SCRIPT = PROC_SCRIPT + TAKE_REQUEST + JOBS_SCRIPT;

/** The ending step first, then the same. Arguments: the ending step's, then the request. Prints two lines. */
export const END_AND_JOBS_SCRIPT = PROC_SCRIPT + TAKE_REQUEST + ENDING_STEP_SCRIPT + JOBS_SCRIPT;
