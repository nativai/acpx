import { randomUUID } from "node:crypto";
import type { AcpJsonRpcMessage } from "../../types.js";
import {
  jobsMessage,
  stopMessage,
  type JobList,
  type SessionJobs,
  type StopCommand,
  type WorkbenchLook,
} from "./session-jobs.js";
import { askWorkbench, type EndingAnswer, type PodState } from "./workbench-call.js";
import {
  findWorkbenchClients,
  isCut,
  noteConnection,
  uptimeMs,
  type Client,
} from "./workbench-clients.js";

/**
 * brick be6af6a4 — a person's Stop also ends the command the agent waits for in its WORKBENCH, and (brick
 * 43f79392) says what of the agent still runs.
 *
 * On a cancel the harness kills its local `workbench-exec` client. Over the shared ssh connection the
 * remote command gets no signal and runs on, while atrium says "Stopped". So the Stop (and only the Stop:
 * `cancelPrompt` in queue-owner-runtime.ts) notes the session's clients BEFORE the cancel goes out,
 * watches which of them the cancel cuts, and ends exactly those calls in the workbench they ran in
 * (`workbench-end-script.ts`). The same call lists what else runs there. The turn's idle marker, which is what
 * atrium stamps "Stopped" from, waits for both, at most `HOLD_MS`.
 *
 * Every accepted Stop writes `acpx/stop` and then `acpx/jobs` into the stream; one that is not confirmed in time
 * says `checking` and writes both once more when it is settled, at the latest after `GIVE_UP_MS`.
 *
 * Nothing local is ever signalled except this module's own `workbench-exec` child, nothing here throws
 * into the cancel or the turn's end, and no workbench is ever started (`workbench-call.ts`).
 */

const POLL_MS = 50;
/** How long the turn's idle marker waits, counted from the Stop. */
const HOLD_MS = 6_000;
/** A look that starts late still gets this: a turn that took 6 s to answer a cancel is no reason not to look. */
const LEAST_LOOK_MS = 1_500;
/** How long an unconfirmed ending step is tried again, counted from the Stop. */
const GIVE_UP_MS = 60_000;
/** A client still alive this long after the turn's answer is background work. */
const BACKGROUND_AFTER_MS = 1_000;
const RETRY_MS = 500;
const SLOW_RETRY_MS = 2_000;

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
  last?: EndingAnswer;
  /** The session's own workbench only: what the last attempt saw there. */
  look?: WorkbenchLook;
};

export type WorkbenchStop = {
  /** Before the cancel goes out. Sync: one /proc scan. */
  press: () => void;
  /** The cancel was not accepted: there was nothing to stop, and nothing is said. */
  drop: () => void;
  /** The turn is about to write its idle marker: waits, and writes the lines. Nothing without an open Stop. */
  settle: () => Promise<void>;
  /** The same for a Stop no turn will settle; the next press is a Stop of its own at once. */
  settleWithoutTurn: () => void;
  /** The owner exits: every Stop that is still open ends unconfirmed. Returns the lines still due. */
  abandon: () => AcpJsonRpcMessage[];
};

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

function isClean(answer: EndingAnswer | undefined): boolean {
  return answer !== undefined && answer.left + answer.unknown === 0;
}

function noAnswer(seat: Seat): EndingAnswer {
  return { left: 0, unknown: 0, stuck: seat.last?.stuck ?? [] };
}

class StopCheck {
  private readonly stopId = randomUUID();
  private readonly open: Client[] = [];
  private readonly seats = new Map<string, Seat>();
  private readonly podAtStop: Promise<PodState>;
  private answeredAt: number | undefined;
  private running = false;
  private closed = false;
  private label: string | undefined;
  private wakeOutcome: () => void = () => {};
  private readonly outcome = new Promise<void>((resolve) => (this.wakeOutcome = resolve));

  constructor(
    private readonly recordId: string,
    private stopAt: number,
    private readonly jobs: SessionJobs,
  ) {
    this.podAtStop = jobs.pod();
  }

  /** A press adds what it found; a second one while the first is open is the same Stop. */
  add(clients: Client[], stopAt: number, label: string | undefined): void {
    const known = new Set(this.open.map((client) => client.pid));
    const fresh = clients.filter((client) => !known.has(client.pid));
    if (fresh.length === 0) {
      return;
    }
    this.label ??= label ?? fresh.find((client) => client.name)?.name;
    this.open.push(...fresh);
    this.stopAt = stopAt;
    if (!this.running) {
      this.running = true;
      void this.watch();
    }
  }

  private get confirmed(): boolean {
    return this.open.length === 0 && [...this.seats.values()].every((seat) => !seat.due);
  }

  /** Both lines, once more when it was not confirmed the first time. `write` may be called after the return. */
  async settle(write: (messages: AcpJsonRpcMessage[]) => Promise<void>): Promise<void> {
    await this.holdTurnEnd();
    const over = this.confirmed || !this.running; // the minute can be over before the turn is
    const state = this.confirmed ? "ended" : over ? "not-confirmed" : "checking";
    const command = this.command(state);
    const list = await this.list();
    if (this.closed) {
      return; // the owner's exit has said it
    }
    this.closed = over;
    await write(this.lines(command, list));
    if (!over) {
      void this.follow(write);
    }
  }

  private async holdTurnEnd(): Promise<void> {
    this.answeredAt ??= uptimeMs();
    while (!this.confirmed && uptimeMs() < this.stopAt + HOLD_MS) {
      await pause(POLL_MS);
    }
  }

  private async follow(write: (messages: AcpJsonRpcMessage[]) => Promise<void>): Promise<void> {
    await this.outcome;
    const command = this.command(this.confirmed ? "ended" : "not-confirmed");
    const list = await this.list();
    if (!this.closed) {
      this.closed = true;
      await write(this.lines(command, list));
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  drop(): void {
    this.closed = true;
  }

  /** Synchronous: a signal handler calls it. Nothing can be asked any more. */
  abandon(): AcpJsonRpcMessage[] {
    if (this.closed) {
      return [];
    }
    this.closed = true;
    const command = this.command(this.confirmed ? "ended" : "not-confirmed");
    this.finish();
    return this.lines(command, this.jobs.unknown());
  }

  private lines(command: StopCommand | null, list: JobList): AcpJsonRpcMessage[] {
    return [stopMessage(this.recordId, this.stopId, command), jobsMessage(this.recordId, list)];
  }

  private command(state: StopCommand["state"]): StopCommand | null {
    if (this.seats.size === 0 && this.open.length === 0) {
      return null;
    }
    const label = this.label ? { label: this.label } : {};
    return state === "ended" ? { state, ...label } : { state, ...label, reason: this.reason() };
  }

  /** Why it is not confirmed, by the last attempts. */
  private reason(): "left" | "unsure" | "no-answer" {
    const due = [...this.seats.values()].filter((seat) => seat.due);
    if (due.some((seat) => (seat.last?.left ?? 0) > 0)) {
      return "left";
    }
    return due.some((seat) => (seat.last?.unknown ?? 0) > 0) ? "unsure" : "no-answer";
  }

  /** What the last ending step saw, or a look of its own when none ran in the session's workbench. */
  private async list(): Promise<JobList> {
    const own = [...this.seats.values()].find((seat) => this.isOwn(seat));
    const limitMs = Math.max(LEAST_LOOK_MS, this.stopAt + HOLD_MS - uptimeMs());
    try {
      return await this.jobs.compose(own?.look ?? (await this.jobs.look(this.podAtStop, limitMs)));
    } catch {
      return this.jobs.unknown();
    }
  }

  private isOwn(seat: Seat): boolean {
    return ["", this.jobs.seatId].includes(seat.client.seat.toLowerCase());
  }

  private async watch(): Promise<void> {
    while (!this.confirmed && !this.closed && !this.isOver(uptimeMs())) {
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
    const { answer, look } = await this.ask(seat);
    if (this.isOwn(seat)) {
      seat.look = look;
    }
    // No answer: keep what an earlier one left, the next attempt must still look for it.
    seat.last = answer ?? noAnswer(seat);
    const clean = look.state === "none" || isClean(answer);
    const moreCut = seat.nextAt === 0;
    seat.due = !clean || moreCut;
    const retryMs = uptimeMs() < this.stopAt + HOLD_MS ? RETRY_MS : SLOW_RETRY_MS;
    seat.nextAt = moreCut ? 0 : uptimeMs() + retryMs;
    seat.busy = false;
  }

  /** Ends the cut calls of one workbench, and lists what else runs there if it is the session's own. */
  private async ask(seat: Seat): Promise<{ answer?: EndingAnswer; look: WorkbenchLook }> {
    const isOwn = this.isOwn(seat);
    const ending = {
      recordId: this.recordId,
      sentAgoMs: uptimeMs() - seat.sentAt,
      stopAgoMs: uptimeMs() - this.stopAt,
      ownConnection: seat.ownConnection,
      stuck: seat.last?.stuck ?? [],
    };
    const jobs = isOwn ? this.jobs.request() : undefined;
    const said = await askWorkbench(seat.client, { ending, jobs }).catch(() => undefined);
    if (said) {
      const look: WorkbenchLook = said.jobs
        ? { state: "answered", jobs: said.jobs }
        : { state: "no-answer" };
      return { answer: said.ending, look };
    }
    // Only the API server can say that a workbench that gives no answer is gone, and its command with it.
    return { look: isOwn ? await this.jobs.whyNoAnswer() : { state: "no-answer" } };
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
    this.wakeOutcome();
  }
}

export function createWorkbenchStop(params: {
  recordId: string;
  jobs: SessionJobs;
  /** Pids proven to belong to the session's live background tasks. */
  backgroundPids: () => ReadonlySet<number>;
  /** What the agent calls the command it waits for. */
  commandLabel: () => string | undefined;
  /** Into the session's stream. Never rejects. */
  write: (messages: AcpJsonRpcMessage[]) => Promise<void>;
}): WorkbenchStop {
  let current: StopCheck | undefined;
  const checks = new Set<StopCheck>();

  const waitedFor = (stopAt: number): Client[] => {
    const clients = findWorkbenchClients(params.recordId, stopAt);
    const background = clients.length > 0 ? params.backgroundPids() : new Set<number>();
    return clients.filter((client) => !background.has(client.pid));
  };

  return {
    press: () => {
      if (process.platform !== "linux") {
        return; // no /proc, no workbench
      }
      try {
        const stopAt = uptimeMs();
        for (const check of checks) {
          if (check.isClosed) {
            checks.delete(check);
          }
        }
        current ??= new StopCheck(params.recordId, stopAt, params.jobs);
        checks.add(current);
        current.add(waitedFor(stopAt), stopAt, params.commandLabel());
      } catch (error) {
        process.stderr.write(
          `[acpx] stop: could not look for workbench commands of session ${params.recordId}: ` +
            `${error instanceof Error ? error.name : "error"}\n`,
        );
      }
    },
    drop: () => {
      current?.drop();
      current = undefined;
    },
    settle: async () => {
      const check = current; // stays the current one meanwhile: a second click is the same Stop
      await check?.settle(params.write).catch(() => {});
      if (current === check) {
        current = undefined;
      }
    },
    settleWithoutTurn: () => {
      const check = current;
      current = undefined;
      void check?.settle(params.write).catch(() => {});
    },
    abandon: () => [...checks].flatMap((check) => check.abandon()),
  };
}
