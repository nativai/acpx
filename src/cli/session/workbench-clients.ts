import fs from "node:fs";
import path from "node:path";
import {
  isLiveState,
  parseProcStat,
  scanProcTable,
  type ProcEntry,
} from "../../process-tree-reap.js";
import { FORWARDED_ENV } from "./workbench-call.js";

/**
 * brick be6af6a4 — a session's live `workbench-exec` clients, read from /proc.
 * 🛑 argv and environ of other processes are match-only: never printed or logged. The two file names of
 * `commandName` are the exception (brick 43f79392).
 */

/** A killed client's stdin keeper closes the pipe within ~1 s when only the client itself was killed. */
const KEEPER_LAG_MS = 1_500;
const CLOCK_TICK_MS = 10;
/** A payload ssh this old has its TCP socket, if it opens one at all. */
const SOCKET_AFTER_MS = 500;
/** 2222, the workbench's sshd, as `/proc/net/tcp` writes a port. */
const WORKBENCH_SSH_PORT = ":08AE";

type Identity = { pid: number; startTicks: string };

export type Client = Identity & {
  /** The client's own `argv[1]`, absolute. */
  command: string;
  /** Its `--seat`, or "" for the session's own. */
  seat: string;
  env: NodeJS.ProcessEnv;
  payload?: Identity;
  /** When its command was sent to the workbench (`uptimeMs`); the Stop's moment when it was not yet. */
  sentAt: number;
  /** Its payload ssh does not share the seat's connection. Undefined: not known (yet), which counts as own. */
  ownConnection?: boolean;
  goneSince?: number;
  /** Program and script of the command it carries, for a Stop that knows no description. */
  name?: string;
};

function readNulList(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
  } catch {
    return [];
  }
}

export function isAlive(id: Identity): boolean {
  try {
    const entry = parseProcStat(fs.readFileSync(`/proc/${id.pid}/stat`, "utf8"));
    return entry !== undefined && entry.startTicks === id.startTicks && isLiveState(entry.state);
  } catch {
    return false;
  }
}

/** Milliseconds since boot: every time in this module. The clock start ticks are on, and nobody can set it. */
export function uptimeMs(): number {
  return Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1_000;
}

function clientArgv(entry: ProcEntry): string[] | undefined {
  if (entry.comm !== "bash" || !isLiveState(entry.state)) {
    return undefined;
  }
  const argv = readNulList(`/proc/${entry.pid}/cmdline`);
  return ["workbench-exec", "workbench"].includes(path.basename(argv[1] ?? "")) ? argv : undefined;
}

/** The `ssh … bash -s` that carries the command. A preflight's or a broker call's child is not one. */
function isPayload(entry: ProcEntry): boolean {
  if (entry.comm !== "ssh" || !isLiveState(entry.state)) {
    return false;
  }
  const argv = readNulList(`/proc/${entry.pid}/cmdline`);
  return argv.at(-2) === "bash" && argv.at(-1) === "-s";
}

const VALUE_OPTIONS = new Set(["--env", "--wait", "--size", "--log"]);

/** The client's `--seat X` / `--seat=X`, and where its command starts, as `workbench-exec` reads them. */
function clientOptions(args: readonly string[]): { seat: string; commandAt: number } {
  let seat = "";
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      return { seat, commandAt: index + 1 };
    }
    if (!arg.startsWith("--")) {
      break;
    }
    if (arg === "--seat") {
      index += 1;
      seat = args[index] ?? "";
    } else if (arg.startsWith("--seat=")) {
      seat = arg.slice("--seat=".length);
    } else if (VALUE_OPTIONS.has(arg)) {
      index += 1;
    }
  }
  return { seat, commandAt: index };
}

export function seatOption(args: readonly string[]): string {
  return clientOptions(args).seat;
}

/** Program and script name of a command; the script only if that argument is an existing file. */
function commandName(command: readonly string[], cwd: string): string | undefined {
  const [program, ...rest] = command;
  if (!program || program.includes("=")) {
    return undefined;
  }
  const first = rest.slice(0, 3).find((arg) => arg !== "" && !arg.startsWith("-"));
  const isFile =
    first !== undefined &&
    fs.statSync(path.resolve(cwd, first), { throwIfNoEntry: false })?.isFile() === true;
  return [path.basename(program), ...(isFile ? [path.basename(first)] : [])].join(" ");
}

function nameOf(args: readonly string[], pid: number): string | undefined {
  try {
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    return commandName(args.slice(clientOptions(args).commandAt), cwd);
  } catch {
    return undefined;
  }
}

function hasAncestorIn(
  entry: ProcEntry,
  among: ReadonlySet<number>,
  byPid: ReadonlyMap<number, ProcEntry>,
): boolean {
  const seen = new Set<number>();
  for (let pid = entry.ppid; pid > 1 && !seen.has(pid); pid = byPid.get(pid)?.ppid ?? 0) {
    if (among.has(pid)) {
      return true;
    }
    seen.add(pid);
  }
  return false;
}

function absoluteCommand(command: string, pid: number): string {
  return path.isAbsolute(command)
    ? command
    : path.resolve(fs.readlinkSync(`/proc/${pid}/cwd`), command);
}

function describeClient(
  entry: ProcEntry,
  argv: string[],
  environ: string[],
  children: ProcEntry[],
  stopAt: number,
): Client {
  const payload = children.find(isPayload);
  const env: NodeJS.ProcessEnv = {};
  for (const name of FORWARDED_ENV) {
    env[name] = environ.find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
  }
  return {
    pid: entry.pid,
    startTicks: entry.startTicks,
    command: absoluteCommand(argv[1], entry.pid),
    seat: seatOption(argv.slice(2)),
    name: nameOf(argv.slice(2), entry.pid),
    env,
    ...(payload ? { payload: { pid: payload.pid, startTicks: payload.startTicks } } : {}),
    sentAt: payload ? Number(payload.startTicks) * CLOCK_TICK_MS : stopAt,
  };
}

/** This session's live `workbench-exec` clients: one /proc scan. */
export function findWorkbenchClients(recordId: string, stopAt: number): Client[] {
  const { byPid } = scanProcTable();
  const entries = [...byPid.values()];
  const found = entries.flatMap((entry) => {
    const argv = clientArgv(entry);
    const environ = argv ? readNulList(`/proc/${entry.pid}/environ`) : [];
    return argv && environ.includes(`ACPX_SESSION_RECORD_ID=${recordId}`)
      ? [{ entry, argv, environ }]
      : [];
  });
  const pids = new Set(found.map(({ entry }) => entry.pid));
  return found.flatMap(({ entry, argv, environ }) => {
    if (hasAncestorIn(entry, pids, byPid)) {
      return []; // the client's own stdin helper
    }
    const children = entries.filter((child) => child.ppid === entry.pid);
    try {
      return [describeClient(entry, argv, environ, children, stopAt)];
    } catch {
      return []; // it ended while it was read
    }
  });
}

/** A payload that started after the scan: read from the client's own child list. */
function findLatePayload(client: Client): Identity | undefined {
  try {
    const pids = fs.readFileSync(`/proc/${client.pid}/task/${client.pid}/children`, "utf8");
    return pids
      .split(" ")
      .filter(Boolean)
      .map((pid) => parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8")))
      .find((entry) => entry !== undefined && isPayload(entry));
  } catch {
    return undefined;
  }
}

/** Socket inodes of the TCP connections to a workbench's sshd. Throws when they cannot be read. */
function workbenchSockets(): Set<string> {
  const tables = ["/proc/net/tcp", "/proc/net/tcp6"].filter((file) => fs.existsSync(file));
  const rows = tables.flatMap((file) => fs.readFileSync(file, "utf8").split("\n").slice(1));
  return new Set(
    rows
      .map((row) => row.trim().split(/\s+/u))
      .filter((fields) => fields[2]?.endsWith(WORKBENCH_SSH_PORT))
      .map((fields) => `socket:[${fields[9]}]`),
  );
}

function linkOf(file: string): string {
  try {
    return fs.readlinkSync(file);
  } catch {
    return ""; // closed meanwhile
  }
}

/**
 * Whether a live payload ssh talks TCP itself. ⚠️ "No socket" says nothing about a young one: it opens a moment
 * after the start. Undefined then, and when the process went while it was read.
 */
function hasOwnConnection(payload: Identity, now: number): boolean | undefined {
  try {
    const sockets = workbenchSockets();
    const fds = `/proc/${payload.pid}/fd`;
    if (fs.readdirSync(fds).some((fd) => sockets.has(linkOf(`${fds}/${fd}`)))) {
      return true;
    }
    return now - Number(payload.startTicks) * CLOCK_TICK_MS >= SOCKET_AFTER_MS ? false : undefined;
  } catch {
    return isAlive(payload) ? true : undefined;
  }
}

export function noteConnection(client: Client, now: number): void {
  if (client.payload && !client.ownConnection) {
    client.ownConnection = hasOwnConnection(client.payload, now) ?? client.ownConnection;
  }
}

export function isCut(client: Client, now: number): boolean {
  if (client.payload && !isAlive(client.payload)) {
    return true;
  }
  if (isAlive(client)) {
    client.payload ??= findLatePayload(client);
    return false;
  }
  client.goneSince ??= now;
  return client.payload === undefined || now - client.goneSince >= KEEPER_LAG_MS;
}
