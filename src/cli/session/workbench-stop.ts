import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { harnessIdForAgentCommand } from "../../acp/harness-capabilities.js";
import {
  isLiveState,
  parseProcStat,
  scanProcTable,
  type ProcEntry,
} from "../../process-tree-reap.js";
import { appendStreamTextSync, SessionEventWriter } from "../../session/events.js";
import { resolveSessionRecord } from "../../session/persistence.js";
import type { AcpJsonRpcMessage, SessionRecord } from "../../types.js";
import {
  ENDING_STEP_ENV,
  ENDING_STEP_LIMIT_S,
  WORKBENCH_END_SCRIPT,
} from "./workbench-end-script.js";

/**
 * brick be6af6a4 — a person's Stop also ends the command the agent waits for in its WORKBENCH.
 *
 * On a cancel the harness kills its local `workbench-exec` client. Over the shared ssh connection the
 * remote command gets no signal and runs on, while atrium says "Stopped". So the Stop (and only the Stop:
 * `cancelPrompt` in queue-owner-runtime.ts) notes the session's clients BEFORE the cancel goes out,
 * watches which of them the cancel cuts, and ends exactly those calls in the workbench they ran in
 * (`workbench-end-script.ts`). The turn's idle marker, which is what atrium stamps "Stopped" from, waits
 * for the confirmation, at most `HOLD_MS`.
 *
 * Nothing local is ever signalled except this module's own `workbench-exec` child, nothing here throws
 * into the cancel or the turn's end, and no workbench is ever started (`NV_WBX_BROKER_URL`).
 * 🛑 argv and environ of other processes are match-only: never printed or logged.
 */

const POLL_MS = 50;
/** How long the turn's idle marker waits for the confirmation, counted from the Stop. */
const HOLD_MS = 6_000;
/** How long an unconfirmed ending step is tried again, counted from the Stop. */
const GIVE_UP_MS = 60_000;
/** A client still alive this long after the turn's answer is background work. */
const BACKGROUND_AFTER_MS = 1_000;
/** A killed client's stdin keeper closes the pipe within ~1 s when only the client itself was killed. */
const KEEPER_LAG_MS = 1_500;
const ATTEMPT_MS = 5_000;
const RETRY_MS = 500;
const SLOW_RETRY_MS = 2_000;
const CLOCK_TICK_MS = 10;
/** A payload ssh this old has its TCP socket, if it opens one at all. */
const SOCKET_AFTER_MS = 500;
/** 2222, the workbench's sshd, as `/proc/net/tcp` writes a port. */
const WORKBENCH_SSH_PORT = ":08AE";
const CLAUDE_STATE_METHOD = "_claude/sessionState";

type Identity = { pid: number; startTicks: string };

type Client = Identity & {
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
};

type Answer = { left: number; unknown: number; stuck: string[] };

/** The cut calls of one workbench. */
type Seat = {
  client: Client;
  sentAt: number;
  /** A cut client had a connection of its own: its command sits under pid 1 now. */
  ownConnection: boolean;
  /** Calls were cut (or an attempt failed) since the last confirmed ending step. */
  due: boolean;
  busy: boolean;
  nextAt: number;
  last?: Answer;
};

export type WorkbenchStop = {
  /** Before the cancel goes out. Sync: one /proc scan. */
  press: () => void;
  /** No turn (any more) that `settleTurn` could be called for: the check goes on without one. */
  release: () => void;
  /** The turn is about to write its idle marker. Holds it, and returns the lines to write before it. */
  settleTurn: () => Promise<string[]>;
  /** The outcome lines due now, each returned once. */
  takeLines: () => string[];
  /** The owner exits: an open check ends unconfirmed. Returns every line still due. */
  abandon: () => string[];
};

// ---------------------------------------------------------------------------
// Local /proc reads (match-only)
// ---------------------------------------------------------------------------

function readNulList(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split("\0").slice(0, -1);
  } catch {
    return [];
  }
}

function isAlive(id: Identity): boolean {
  try {
    const entry = parseProcStat(fs.readFileSync(`/proc/${id.pid}/stat`, "utf8"));
    return entry !== undefined && entry.startTicks === id.startTicks && isLiveState(entry.state);
  } catch {
    return false;
  }
}

/** Milliseconds since boot: every time in this module. The clock start ticks are on, and nobody can set it. */
function uptimeMs(): number {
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

/** `--seat X` / `--seat=X` among the client's own options, as `workbench-exec` reads them. */
export function seatOption(args: readonly string[]): string {
  let seat = "";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--" || !arg.startsWith("--")) {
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
  return seat;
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

const FORWARDED_ENV = [
  "PATH",
  "HOME",
  "ACPX_SEAT_URL",
  "ACPX_WORKBENCH_HOST",
  "ACPX_WORKBENCH_HOST_TEMPLATE",
];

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

function noteConnection(client: Client, now: number): void {
  if (client.payload && !client.ownConnection) {
    client.ownConnection = hasOwnConnection(client.payload, now) ?? client.ownConnection;
  }
}

function isCut(client: Client, now: number): boolean {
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

// ---------------------------------------------------------------------------
// The ending step
// ---------------------------------------------------------------------------

function parseAnswer(stdout: string): Answer | undefined {
  try {
    const raw = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
    if (raw.v !== 1 || typeof raw.left !== "number" || typeof raw.unknown !== "number") {
      return undefined;
    }
    const stuck = Array.isArray(raw.stuck) ? raw.stuck.map(String) : [];
    return {
      left: raw.left,
      unknown: raw.unknown,
      stuck: stuck.filter((id) => /^\d+:\d+$/.test(id)),
    };
  } catch {
    return undefined;
  }
}

/** One attempt. `undefined`: the workbench gave no answer. Never rejects. */
async function runEndingStep(
  recordId: string,
  seat: Seat,
  stopAt: number,
): Promise<Answer | undefined> {
  const { client } = seat;
  const args = [
    "-s",
    "KILL",
    String(ENDING_STEP_LIMIT_S), // for the attempt whose owner exits before `ATTEMPT_MS`
    client.command,
    ...(client.seat ? ["--seat", client.seat] : []),
    "--",
    "python3",
    "-c",
    WORKBENCH_END_SCRIPT,
    recordId,
    ((uptimeMs() - seat.sentAt) / 1_000).toFixed(3),
    ((uptimeMs() - stopAt) / 1_000).toFixed(3),
    seat.ownConnection ? "1" : "0",
    ...(seat.last?.stuck ?? []),
  ];
  return await new Promise((resolve) => {
    const child = spawn("timeout", args, {
      cwd: "/workspace",
      detached: true, // its own process group, so a timeout takes the whole client
      stdio: ["ignore", "pipe", "ignore"],
      // The broker is out of reach on purpose: this may use a live workbench, never start one.
      env: { ...client.env, NV_WBX_BROKER_URL: "http://127.0.0.1:9", [ENDING_STEP_ENV]: "1" },
    });
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        process.kill(-(child.pid ?? Number.NaN), "SIGKILL");
      } catch {
        // already gone
      }
      child.stdout.destroy();
      resolve(undefined);
    }, ATTEMPT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.once("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? parseAnswer(stdout) : undefined);
    });
  });
}

// ---------------------------------------------------------------------------
// One Stop
// ---------------------------------------------------------------------------

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

class StopCheck {
  private readonly open: Client[] = [];
  private readonly seats = new Map<string, Seat>();
  private answeredAt: number | undefined;
  private running = false;
  private abandoned = false;
  /** The person was told it is not confirmed, so the outcome is owed to them. */
  private warned = false;

  constructor(
    private readonly recordId: string,
    private stopAt: number,
    private readonly say: (line: string) => void,
  ) {}

  /** A press adds what it found; a second one while the first is open is the same Stop. */
  add(clients: Client[], stopAt: number): void {
    const known = new Set(this.open.map((client) => client.pid));
    const fresh = clients.filter((client) => !known.has(client.pid));
    if (fresh.length === 0) {
      return;
    }
    this.open.push(...fresh);
    this.stopAt = stopAt;
    if (!this.running) {
      this.running = true;
      void this.watch();
    }
  }

  get confirmed(): boolean {
    return this.open.length === 0 && [...this.seats.values()].every((seat) => !seat.due);
  }

  /** Waits for the confirmation, at most `HOLD_MS` after the Stop. Returns the warning if it did not come. */
  async holdTurnEnd(): Promise<string | undefined> {
    this.answered();
    while (!this.confirmed && uptimeMs() < this.stopAt + HOLD_MS) {
      await pause(POLL_MS);
    }
    if (this.confirmed) {
      return undefined;
    }
    this.warned = true;
    if (!this.running) {
      this.say(this.outcomeLine()); // the minute was over before the turn was
    }
    return this.warning();
  }

  /** The turn is over. */
  answered(): void {
    this.answeredAt ??= uptimeMs();
  }

  get isRunning(): boolean {
    return this.running;
  }

  abandon(): void {
    this.abandoned = true;
    this.warned ||= this.running && !this.confirmed;
    this.finish();
  }

  /** Why it is not confirmed, by the last attempts: as the warning says it, and as the last line does. */
  private reason(): { warning: string; last: string } {
    const due = [...this.seats.values()].filter((seat) => seat.due);
    const left = due.reduce((sum, seat) => sum + (seat.last?.left ?? 0), 0);
    if (left > 0) {
      const why = `${left} of its processes did not end.`;
      return { warning: why, last: why };
    }
    if (due.some((seat) => (seat.last?.unknown ?? 0) > 0)) {
      return {
        warning: "It could not be told whose process it is.",
        last: "it cannot be told whose process it is.",
      };
    }
    return { warning: "Its workbench did not answer.", last: "the workbench does not answer." };
  }

  private outcomeLine(): string {
    return this.confirmed ? "The command has ended." : `Still not confirmed: ${this.reason().last}`;
  }

  private warning(): string {
    return (
      `⚠️ **The agent is stopped, but a command it was running may still be going.** ${this.reason().warning} ` +
      "This is checked again for one minute. To be sure, tell the agent to run `workbench-exec --reset`: " +
      "that ends everything in its workbench, also jobs you want to keep."
    );
  }

  private async watch(): Promise<void> {
    while (!this.confirmed && !this.abandoned && !this.isOver(uptimeMs())) {
      this.step(uptimeMs());
      await pause(POLL_MS);
    }
    this.finish();
  }

  /** The minute is over. While the turn itself still runs, the harness may not have cut anything yet. */
  private isOver(now: number): boolean {
    return this.answeredAt !== undefined && now >= this.stopAt + GIVE_UP_MS;
  }

  private step(now: number): void {
    for (const client of this.open.splice(0)) {
      noteConnection(client, now);
      if (isCut(client, now)) {
        this.addCut(client);
      } else if (!this.isBackground(now)) {
        this.open.push(client);
      }
    }
    for (const seat of this.seats.values()) {
      if (seat.due && !seat.busy && now >= seat.nextAt) {
        void this.attempt(seat);
      }
    }
  }

  /** What still lives now was not cut by the cancel. */
  private isBackground(now: number): boolean {
    return this.answeredAt !== undefined && now - this.answeredAt > BACKGROUND_AFTER_MS;
  }

  private addCut(client: Client): void {
    // No payload: nothing was sent, whatever connection it would have used.
    const ownConnection = client.payload !== undefined && client.ownConnection !== false;
    const seat = this.seats.get(client.seat);
    if (seat) {
      seat.ownConnection ||= ownConnection;
      seat.sentAt = Math.min(seat.sentAt, client.sentAt);
      seat.due = true;
      seat.nextAt = 0;
      return;
    }
    const { sentAt } = client;
    this.seats.set(client.seat, {
      client,
      sentAt,
      ownConnection,
      due: true,
      busy: false,
      nextAt: 0,
    });
  }

  private async attempt(seat: Seat): Promise<void> {
    seat.busy = true;
    // `addCut` sets it back to 0: the mark of a client cut while this attempt runs.
    seat.nextAt = Number.POSITIVE_INFINITY;
    const answer = await runEndingStep(this.recordId, seat, this.stopAt).catch(() => undefined);
    // No answer: keep what an earlier one left, the next attempt must still look for it.
    seat.last = answer ?? { left: 0, unknown: 0, stuck: seat.last?.stuck ?? [] };
    const clean = answer !== undefined && answer.left + answer.unknown === 0;
    const moreCut = seat.nextAt === 0;
    seat.due = !clean || moreCut;
    const retryMs = uptimeMs() < this.stopAt + HOLD_MS ? RETRY_MS : SLOW_RETRY_MS;
    seat.nextAt = moreCut ? 0 : uptimeMs() + retryMs;
    seat.busy = false;
  }

  private finish(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    if (this.seats.size > 0) {
      const outcome = this.confirmed ? "ended" : "NOT confirmed";
      process.stderr.write(
        `[acpx] stop: the workbench command(s) session ${this.recordId} waited for: ${outcome} ` +
          `${Math.round(uptimeMs() - this.stopAt)} ms after the stop\n`,
      );
    }
    if (this.warned) {
      this.say(this.outcomeLine());
    }
  }
}

export function createWorkbenchStop(params: {
  recordId: string;
  /** Pids proven to belong to the session's live background tasks. */
  backgroundPids: () => ReadonlySet<number>;
  /** An outcome line is due: `takeLines`. */
  onLine: () => void;
}): WorkbenchStop {
  let current: StopCheck | undefined;
  const checks = new Set<StopCheck>();
  const lines: string[] = [];
  let exiting = false;
  const say = (line: string) => {
    lines.push(line);
    if (!exiting) {
      params.onLine();
    }
  };
  const forgetFinished = () => {
    for (const check of checks) {
      if (!check.isRunning) {
        checks.delete(check);
      }
    }
  };
  return {
    press: () => {
      if (process.platform !== "linux") {
        return; // no /proc, no workbench
      }
      try {
        const stopAt = uptimeMs();
        const clients = findWorkbenchClients(params.recordId, stopAt);
        if (clients.length === 0) {
          return;
        }
        const background = params.backgroundPids();
        const waitedFor = clients.filter((client) => !background.has(client.pid));
        if (waitedFor.length === 0) {
          return;
        }
        current ??= new StopCheck(params.recordId, stopAt, say);
        forgetFinished();
        checks.add(current);
        current.add(waitedFor, stopAt);
      } catch (error) {
        process.stderr.write(
          `[acpx] stop: could not look for workbench commands of session ${params.recordId}: ` +
            `${error instanceof Error ? error.name : "error"}\n`,
        );
      }
    },
    release: () => {
      current?.answered();
      current = undefined;
    },
    settleTurn: async () => {
      const check = current;
      const warning = await check?.holdTurnEnd().catch(() => undefined);
      if (current === check) {
        current = undefined;
      }
      const due = lines.splice(0);
      return warning === undefined ? due : [warning, ...due];
    },
    takeLines: () => lines.splice(0),
    abandon: () => {
      exiting = true;
      for (const check of checks) {
        check.abandon();
      }
      return lines.splice(0);
    },
  };
}

/** A line of acpx's own on the agent's text channel, as a paragraph of its own. */
export function stopLineUpdate(acpSessionId: string, line: string): SessionNotification {
  return {
    sessionId: acpSessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `\n\n${line}\n\n` },
    },
  };
}

export function stopLineMessage(update: SessionNotification): AcpJsonRpcMessage {
  return { jsonrpc: "2.0", method: "session/update", params: update } as AcpJsonRpcMessage;
}

type StopLineSession = Pick<SessionRecord, "agentCommand" | "acpSessionId">;

/**
 * The stream lines between turns. ⚠️ THE STATE LINE STANDS FIRST, for a Claude agent: atrium reads agent text
 * after an idle marker as the agent working on its own, unless the stream says since that marker that its state
 * is idle, and the Claude adapter says so only when its state changes. After the text, the page would flicker.
 */
function betweenTurnsMessages(
  session: StopLineSession,
  lines: string[],
  agentWorks = false,
): AcpJsonRpcMessage[] {
  const texts = lines.map((line) => stopLineMessage(stopLineUpdate(session.acpSessionId, line)));
  if (agentWorks || harnessIdForAgentCommand(session.agentCommand) !== "claude") {
    return texts;
  }
  const params = { sessionId: session.acpSessionId, at: new Date().toISOString(), state: "idle" };
  return [{ jsonrpc: "2.0", method: CLAUDE_STATE_METHOD, params } as AcpJsonRpcMessage, ...texts];
}

/** The agent's own state line, if `message` is one. */
export function claudeStateOf(message: AcpJsonRpcMessage): unknown {
  const { method, params } = message as { method?: unknown; params?: { state?: unknown } };
  return method === CLAUDE_STATE_METHOD ? params?.state : undefined;
}

/**
 * Between turns: records the lines in `record`'s conversation; returns them for its stream. `agentWorks`: the
 * agent has said since the turn's end that it runs again, on its own.
 * ⚠️ AN ENTRY OF THEIR OWN, not the agent's last text: that entry is in the messages log already, and a boundary
 * write appends only entries it has not logged, so an addition to it never reaches the file.
 */
export function recordStopLines(
  record: SessionRecord,
  lines: string[],
  agentWorks = false,
): AcpJsonRpcMessage[] {
  record.messages.push({
    Agent: { content: lines.map((line) => ({ Text: line })), tool_results: {} },
  });
  record.updated_at = new Date().toISOString();
  return betweenTurnsMessages(record, lines, agentWorks);
}

/** Outside any writer that is open: the owner's exit. */
export async function appendStopLines(sessionId: string, lines: string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  const record = await resolveSessionRecord(sessionId);
  const messages = recordStopLines(record, lines);
  const writer = await SessionEventWriter.open(record);
  await writer.appendMessages(messages, { checkpoint: false });
  await writer.close({ checkpoint: true });
}

/** From a signal handler: the stream only, nothing asynchronous runs there. Never throws. */
export function appendStopLinesSync(
  sessionId: string,
  session: StopLineSession,
  lines: string[],
): void {
  if (lines.length === 0) {
    return;
  }
  try {
    const messages = betweenTurnsMessages(session, lines);
    appendStreamTextSync(
      sessionId,
      messages.map((message) => `${JSON.stringify(message)}\n`).join(""),
    );
  } catch {
    // never throw from a signal handler
  }
}
