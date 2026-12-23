/**
 * brick be6af6a4 — the ENDING STEP of a Stop: a Python 3 script run INSIDE the workbench, through the
 * stopped client's own `workbench-exec`. Python because the workbench image guarantees it (its idle loop
 * uses it).
 *
 *   python3 -c <script> <record id> <s since it was sent> <s since the Stop> <own connection: 0|1> [<pid>:<start ticks> …]
 *
 * It ends the calls of ONE session whose caller is gone, and prints one JSON line:
 *   {"v":1,"ended":<calls>,"left":<processes>,"unknown":<calls>,"stuck":["<pid>:<start ticks>", …]}
 * `stuck` names the processes in `left`; the next attempt gets them as arguments, because once their
 * root is gone nothing else tells them from a server a finished call left behind.
 *
 * A CALL SOMEBODY WAITS FOR has a root process: a child of sshd, pid = session id, with
 * `NV_WB_FD7=pipe:[N]` in its environ and fd 7 still that pipe. EOF on the pipe = the caller is gone
 * (contract: `wb_clients_gone` in `/usr/local/bin/workbench-idle`; same test here).
 * ⚠️ DO NOT DROP THE sshd-PARENT CHECK. A process the command started with `setsid` is also its own
 * session leader and INHERITS the variable, the pipe and its EOF: only the parent tells it from the
 * root. Rows "setsid child" and "server left behind" in test/workbench-end-script.test.ts.
 *
 * ⚠️ NO WALL CLOCK, on either side. Two pods' clocks can differ, and a difference cannot be told from travel
 * time: either one would put a cut command outside the window, and "nothing found" reads as "ended". So the
 * owner sends durations, and a call's age here is this pod's uptime minus its start ticks. The durations are
 * older by the attempt's travel, at most `ENDING_STEP_LIMIT_S`: the window is wider by that. Row "no wall clock".
 *
 * ⚠️ UNDER PID 1 NOTHING IS EVER ENDED. A cut root sits there when its connection is gone, but so does a server
 * the command or a finished call left, and once the root itself is gone no mark tells the two apart (its output
 * pipe does not: a `setsid` child inherits that too). Such a leader is `unknown`. It is looked at only when the
 * cut root can be there, so that a left server causes no warning otherwise:
 *   - the connection broke: this step's own sshd started after that process;
 *   - `own connection` is 1: a cut client did not share the connection (sshd allows 10 calls on one), so
 *     its command moved under pid 1 the moment the client was killed.
 * Rows 22 to 24.
 *
 * ⚠️ DO NOT DROP THE FREEZE. TERM alone lets a shell whose `sleep` died first run its next command,
 * which can be the next deletion. Row "freeze".
 *
 * 🛑 environ and argv are match-only: nothing of them is printed.
 */

/** The longest an attempt can live, on its way or running, its owner gone or not. */
export const ENDING_STEP_LIMIT_S = 6;

/** Marks an ending step's own processes, so another attempt skips them. */
export const ENDING_STEP_ENV = "ACPX_WORKBENCH_ENDING_STEP";

/** /proc reads, and the one way a process group of any kind is ended. Shared with `session-jobs-script.ts`. */
export const PROC_SCRIPT = String.raw`
import fcntl, json, os, signal, struct, sys, termios, time

TICKS = os.sysconf("SC_CLK_TCK")
TERM_S, KILL_S = 2.0, 1.0

def read(path):
    with open(path, "rb") as f: return f.read()

UPTIME = float(read("/proc/uptime").split()[0])

class Proc:
    def __init__(self, pid):
        head, tail = read("/proc/%d/stat" % pid).decode("utf8", "replace").rsplit(")", 1)
        f = tail.split()
        self.pid, self.comm = pid, head.split("(", 1)[1]
        self.state, self.ppid, self.sid, self.start = f[0], int(f[1]), int(f[3]), f[19]

def look(pid):
    try: p = Proc(pid)
    except (OSError, ValueError, IndexError): return None
    return None if p.state in "ZXx" else p

def scan():
    return {p.pid: p for p in (look(int(n)) for n in os.listdir("/proc") if n.isdigit()) if p}

def same(p):
    q = look(p.pid)
    return q is not None and q.start == p.start and q.sid == p.sid

def send(p, sig):
    if p.pid > 1 and same(p):
        try: os.kill(p.pid, sig)
        except OSError: pass

def value(env, name):
    return next((v[len(name) + 1:] for v in env if v.startswith(name + b"=")), None)

def is_sshd(p): return p is not None and p.comm.startswith("sshd")

class Ending:
    # what one ending ends: "members" names its live processes in a fresh table
    def __init__(self):
        members = self.freeze()
        for p in members: send(p, signal.SIGTERM)
        for p in members: send(p, signal.SIGCONT)
        self.kill_at = time.monotonic() + TERM_S
    def freeze(self):
        seen, until = set(), time.monotonic() + 1
        while True:
            now = self.members(scan())
            new = [p for p in now if (p.pid, p.start) not in seen]
            for p in new: send(p, signal.SIGSTOP)
            seen.update((p.pid, p.start) for p in new)
            # a STOP is delivered asynchronously: until all are seen stopped, one may still fork
            if not new and all(p.state in "TtD" for p in now) or time.monotonic() > until: return now
            if not new: time.sleep(0.005)
`;

export const ENDING_STEP_SCRIPT = String.raw`
RECORD, SENT_AGO, STOP_AGO = os.fsencode(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])
OLDEST, YOUNGEST = SENT_AGO + 2 + ${ENDING_STEP_LIMIT_S}, STOP_AGO - 10
OWN_CONNECTION = sys.argv[4] == "1"
STUCK = dict(a.split(":") for a in sys.argv[5:])
STARTING_S, SETTLE_S = 3.0, 0.3 # SETTLE_S: a hang-up that is still on its way
def judge(p):
    # "end", "starting", "unknown", "waited" (ours, its caller lives), or None: not ours
    try:
        env = read("/proc/%d/environ" % p.pid).split(b"\0")
        argv = read("/proc/%d/cmdline" % p.pid).split(b"\0")[:-1]
    except OSError: return "unknown" if same(p) else None
    record, pipe = value(env, b"ACPX_SESSION_RECORD_ID"), value(env, b"NV_WB_FD7")
    if value(env, b"${ENDING_STEP_ENV}") is not None: return None
    if pipe is None:
        prelude = p.comm == "bash" and (argv[-2:] == [b"bash", b"-s"] or argv[-1:] == [b"bash -s"])
        return "starting" if record is None and prelude else None
    if record != RECORD: return None
    path = "/proc/%d/fd/7" % p.pid
    try:
        if os.fsencode(os.readlink(path)) != pipe or not pipe.startswith(b"pipe:"): return "unknown"
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    except OSError: return "unknown" if same(p) else None
    try:
        empty = struct.unpack("i", fcntl.ioctl(fd, termios.FIONREAD, b"\0\0\0\0"))[0] == 0
        return "end" if empty and os.read(fd, 1) == b"" else "waited"
    except OSError: return "waited" # EAGAIN: the pipe has a writer
    finally: os.close(fd)

def age(p): return UPTIME - int(p.start) / TICKS

MINE = look(os.getppid())

def lost_its_connection(p):
    return p.ppid == 1 and (OWN_CONNECTION or is_sshd(MINE) and int(MINE.start) > int(p.start))

def may_be_call(p, table):
    return (p.pid == p.sid and p.sid != os.getsid(0) and not is_sshd(p) and YOUNGEST <= age(p) <= OLDEST
            and (is_sshd(table.get(p.ppid)) or lost_its_connection(p)))

class Call(Ending):
    def __init__(self, root):
        self.root = root
        super().__init__()
    def members(self, table):
        leader = table.get(self.root.sid)
        if leader is not None and leader.start != self.root.start: return []
        return [p for p in table.values() if p.sid == self.root.sid]

class Stuck:
    kill_at = 0.0
    def members(self, table):
        return [p for p in table.values() if STUCK.get(str(p.pid)) == p.start]

began, calls, stuck = time.monotonic(), {}, Stuck()
while True:
    table, waiting = scan(), time.monotonic() - began
    starting = unknown = waited = 0
    for p in table.values():
        if p.pid in calls or not may_be_call(p, table): continue
        verdict = judge(p)
        if verdict == "end" and not is_sshd(table.get(p.ppid)): verdict = "unknown"
        if verdict == "end": calls[p.pid] = Call(p)
        elif verdict == "starting": starting += 1
        elif verdict == "unknown": unknown += 1
        elif verdict == "waited": waited += 1
    table, now, left, busy = scan(), time.monotonic(), [], False
    for c in [stuck, *calls.values()]:
        c.kill_at = c.kill_at or now
        for p in c.members(table):
            left.append(p)
            if now >= c.kill_at: send(p, signal.SIGKILL)
            busy = busy or now < c.kill_at + KILL_S
    if not busy and (not starting or waiting > STARTING_S) and (not unknown + waited or waiting > SETTLE_S): break
    time.sleep(0.03)
print(json.dumps({"v": 1, "ended": len(calls), "left": len(left), "unknown": unknown + starting,
                  "stuck": ["%d:%s" % (p.pid, p.start) for p in left]}))
`;

export const WORKBENCH_END_SCRIPT = PROC_SCRIPT + ENDING_STEP_SCRIPT;
