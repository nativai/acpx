import type { BackgroundTaskSet, ReapReport, ReapSnapshot } from "../../process-tree-reap.js";
import { isProcessBackedTask, reapSnapshot } from "../../process-tree-reap.js";
import type { AcpJsonRpcMessage } from "../../types.js";
import type { LiveBackgroundTask } from "./background-task-tracker.js";
import { clipLabel, type CommandLabels } from "./command-labels.js";
import type { FoundJob, JobsAnswer, JobsRequest } from "./session-jobs-script.js";
import {
  askShell,
  askWorkbench,
  seatRoute,
  workbenchPod,
  type EndingAnswer,
  type EndingArgs,
  type PodState,
  type WorkbenchRoute,
} from "./workbench-call.js";
import {
  findWorkbenchClients,
  isAlive,
  noteConnection,
  uptimeMs,
  type Client,
} from "./workbench-clients.js";

/**
 * brick 43f79392 — what of an agent still runs, and ending what a person chose of it.
 * Contract: BUILD-2A.md of brick be6af6a4 (`acpx/stop`, `acpx/jobs`, `acpx jobs list|end`).
 *
 * ⚠️ NOTHING LOOKS ON A CLOCK. Each look counts as use of the workbench and would keep it alive for ever. Only
 * a Stop, `jobs list` and `jobs end` come here; a new message, a settings change, a failover and an owner's
 * restart never do (rows 14 and 14b in test/workbench-stop-owner.test.ts).
 */

export type Job = {
  id: string;
  where: "shell" | "workbench";
  kind: "command" | "server" | "monitor" | "agent" | "task";
  label?: string;
  startedAt: string;
  ports?: number[];
  taskId?: string;
  endable: boolean;
  whyNot?: "owner-unproven" | "no-process";
};

export type UnknownReason = "starting" | "no-answer";

export type JobList = {
  known: boolean;
  reason?: UnknownReason;
  checkedAt: string;
  shellSeen: boolean;
  jobs: Job[];
};

export type JobOutcome = "ended" | "not-ended" | "cannot-tell";
export type JobResult = { id: string; outcome: JobOutcome };
export type EndJobsResult = { results: JobResult[]; jobs: JobList };

/** What the workbench said, or why it said nothing. */
export type WorkbenchLook =
  | { state: "answered"; jobs: JobsAnswer }
  | { state: "none" }
  | { state: UnknownReason };

export type StopCommand = {
  state: "ended" | "checking" | "not-confirmed";
  label?: string;
  reason?: "no-answer" | "left" | "unsure";
};

const MAX_JOBS = 20;
/** Under atrium's 12 s, with room for the CLI's start and the way into the agent's pod. */
const END_BUDGET_MS = 9_000;
const SHELL_BUDGET_MS = 3_000;
const TASK_PREFIX = "task:";
export const JOB_ID = /^(?:task|wb|sh):[A-Za-z0-9._:-]{1,200}$/u;

export function stopMessage(
  sessionId: string,
  stopId: string,
  command: StopCommand | null,
): AcpJsonRpcMessage {
  const params = { sessionId, stopId, at: new Date().toISOString(), command };
  return { jsonrpc: "2.0", method: "acpx/stop", params } as AcpJsonRpcMessage;
}

export function jobsMessage(sessionId: string, list: JobList): AcpJsonRpcMessage {
  return {
    jsonrpc: "2.0",
    method: "acpx/jobs",
    params: { sessionId, ...list },
  } as AcpJsonRpcMessage;
}

export type SessionJobs = {
  seatId: string;
  /** Asks only whether there is a workbench at all. */
  pod: () => Promise<PodState>;
  /** After a call without an answer. "none" only ever comes from the API server. */
  whyNoAnswer: () => Promise<WorkbenchLook>;
  look: (pod?: Promise<PodState>, limitMs?: number) => Promise<WorkbenchLook>;
  request: (ids?: string[]) => JobsRequest;
  compose: (look: WorkbenchLook) => Promise<JobList>;
  list: () => Promise<JobList>;
  /** A background task of the last list is no longer live. False once a prompt came (`forgetList`). */
  listedTaskIsOver: () => boolean;
  forgetList: () => void;
  /** Nothing could be asked. */
  unknown: () => JobList;
  end: (ids: string[]) => Promise<EndJobsResult & { endedLabels: string[] }>;
};

type RemoteEnd = { since: number; ids: string[]; deadline: number; reserveMs: number };

export function createSessionJobs(params: {
  recordId: string;
  seatId: string;
  /** This agent type reports its own background tasks. */
  shellSeen: boolean;
  /** The process whose tree is the agent. */
  ownerPid: number;
  tasks: () => LiveBackgroundTask[];
  /** The processes the reaper's proofs give those tasks, or only the named ones. */
  snapshot: (taskIds?: ReadonlySet<string>) => ReapSnapshot;
  labels: CommandLabels;
}): SessionJobs {
  const { recordId, seatId, labels } = params;
  /** Tasks a person ended: the adapter's own list follows a moment later. */
  const endedTasks = new Set<string>();
  const lastLabels = new Map<string, string>();
  let listedTasks: string[] = [];
  const liveTasks = () => params.tasks().filter((task) => !endedTasks.has(task.taskId));

  const request = (ids: string[] = []): JobsRequest => ({ where: "workbench", seat: seatId, ids });
  const shell = async (
    ids: string[],
    tasks: Record<string, number[]> = {},
  ): Promise<JobsAnswer | undefined> =>
    process.platform === "linux"
      ? await askShell({
          where: "shell",
          seat: seatId,
          ids,
          record: recordId,
          owner: params.ownerPid,
          tasks,
        })
      : { jobs: [], results: {}, tasks: {} };

  const pod = async (): Promise<PodState> =>
    seatRoute(seatId) ? await workbenchPod(seatId) : "none";

  const whyNoAnswer = async (): Promise<WorkbenchLook> => {
    // ⚠️ Not `pod()`: where the box has no workbench per seat, "none" would say of a silent one that it is gone.
    const now = await workbenchPod(seatId); // it may have ended meanwhile
    return { state: now === "none" || now === "starting" ? now : "no-answer" };
  };

  /** One call to the seat's own workbench. */
  const ask = async (
    call: () => ReturnType<typeof askWorkbench>,
    before?: Promise<PodState>,
  ): Promise<{ look: WorkbenchLook; answer?: Awaited<ReturnType<typeof askWorkbench>> }> => {
    if ((await (before ?? pod())) === "none") {
      return { look: { state: "none" } };
    }
    const answer = await call();
    if (answer?.jobs) {
      return { look: { state: "answered", jobs: answer.jobs }, answer };
    }
    return { look: await whyNoAnswer() };
  };

  const look: SessionJobs["look"] = async (before, limitMs) => {
    const route = seatRoute(seatId);
    if (!route) {
      return { state: "none" };
    }
    return (await ask(async () => await askWorkbench(route, { jobs: request() }, limitMs), before))
      .look;
  };

  const foundJob = (where: Job["where"], found: FoundJob): Job => {
    const label = (found.log && labels.detached(found.log)) || clipLabel(found.name);
    return {
      id: found.id,
      where,
      kind: found.ports.length > 0 ? "server" : "command",
      ...(label ? { label } : {}),
      startedAt: new Date(found.started).toISOString(),
      ...portsField(found.ports),
      ...endability(found.endable, "owner-unproven"),
    };
  };

  const taskKind = (task: LiveBackgroundTask, ports: number[]): Job["kind"] => {
    if (task.toolName === "Monitor") {
      return "monitor";
    }
    if (isProcessBackedTask(task)) {
      return ports.length > 0 ? "server" : "command";
    }
    return isAgentTask(task) ? "agent" : "task";
  };

  const taskLabel = (task: LiveBackgroundTask, backed: boolean, name?: string) =>
    labels.task(task.taskId, task.description, backed || task.taskType === "unknown") ??
    clipLabel(name);

  const taskJob = (
    task: LiveBackgroundTask,
    proven: ReadonlySet<string>,
    seen: { name?: string; ports: number[] } | undefined,
    checkedAt: string,
  ): Job => {
    const backed = isProcessBackedTask(task);
    const label = taskLabel(task, backed, seen?.name);
    const ports = seen?.ports ?? [];
    return {
      id: `${TASK_PREFIX}${task.taskId}`,
      where: "shell",
      kind: taskKind(task, ports),
      ...(label ? { label } : {}),
      startedAt: task.startedAt ?? checkedAt,
      ...portsField(ports),
      taskId: task.taskId,
      ...endability(proven.has(task.taskId), backed ? "owner-unproven" : "no-process"),
    };
  };

  const rememberLabels = (jobs: Job[]): void => {
    for (const job of jobs) {
      if (job.label) {
        lastLabels.set(job.id, job.label);
      }
    }
  };

  const compose = async (workbench: WorkbenchLook): Promise<JobList> => {
    const tasks = liveTasks();
    const snapshot = params.snapshot();
    const own = await shell([], pidsByTask(snapshot));
    const checkedAt = new Date().toISOString();
    const proven = new Set(snapshot.provenTaskIds);
    const found = [
      ...(workbench.state === "answered" ? workbench.jobs.jobs : []).map((job) =>
        foundJob("workbench", job),
      ),
      ...(own?.jobs ?? []).map((job) => foundJob("shell", job)),
    ];
    // Of more than fit, those a person can end stay, the newest first.
    const jobs = [
      ...tasks.map((task) => taskJob(task, proven, own?.tasks[task.taskId], checkedAt)),
      ...found.toSorted(
        (a, b) => Number(b.endable) - Number(a.endable) || b.startedAt.localeCompare(a.startedAt),
      ),
    ].slice(0, MAX_JOBS);
    rememberLabels(jobs);
    listedTasks = tasks.map((task) => task.taskId);
    const reason = unknownReason(workbench, own);
    return {
      known: reason === undefined,
      ...(reason ? { reason } : {}),
      checkedAt,
      shellSeen: params.shellSeen,
      jobs,
    };
  };

  /** Own tasks by the reaper's proofs. Which client belonged to which task comes from the same proofs. */
  const endTasks = async (chosen: string[]) => {
    const live = new Set(liveTasks().map((task) => task.taskId));
    const outcomes = new Map<string, JobOutcome>();
    const taskOfPid = new Map<number, string>();
    const running = chosen.filter((taskId) => live.has(taskId));
    for (const taskId of chosen) {
      outcomes.set(taskId, "ended");
    }
    if (running.length > 0) {
      const snapshot = params.snapshot(new Set(running));
      for (const member of snapshot.members) {
        taskOfPid.set(member.pid, member.taskId);
      }
      const report = await reapSnapshot(snapshot);
      for (const taskId of running) {
        outcomes.set(taskId, taskOutcome(taskId, report));
      }
    }
    return { outcomes, taskOfPid, running };
  };

  /** One workbench of an End: the ending step for its cut calls, and in the seat's own the ids and the list. */
  const endSeat = async (seat: string, clients: Client[], end: RemoteEnd) => {
    const isOwn = seat === seatId;
    const [first] = clients;
    const route: WorkbenchRoute | undefined = first ?? seatRoute(seat);
    if (!route) {
      return { look: { state: "none" } as WorkbenchLook, outcome: "ended" as JobOutcome };
    }
    const ending = first && endingArgs(recordId, clients, end.since);
    const limitMs = end.deadline - uptimeMs() - end.reserveMs;
    if (!isOwn) {
      const answer = await askWorkbench(route, { ending }, limitMs);
      return { look: { state: "none" } as WorkbenchLook, outcome: stepOutcome(answer?.ending) };
    }
    const { look: seen, answer } = await ask(
      async () => await askWorkbench(route, { ending, jobs: request(end.ids) }, limitMs),
      first && Promise.resolve("running"), // a call was cut there a moment ago
    );
    return { look: seen, outcome: ownOutcome(seen, answer?.ending) };
  };

  /** For the calls that lost their caller just now, in the seat's own workbench and in others. */
  const endCut = async (cut: Client[], end: RemoteEnd) => {
    const outcomes = new Map<number, JobOutcome>();
    const seats = new Map<string, Client[]>([[seatId, []]]);
    for (const client of cut) {
      const seat = client.seat.toLowerCase() || seatId;
      seats.set(seat, [...(seats.get(seat) ?? []), client]);
    }
    const looks = new Map<string, WorkbenchLook>();
    await Promise.all(
      [...seats].map(async ([seat, clients]) => {
        const { look: seen, outcome } = await endSeat(seat, clients, end);
        looks.set(seat, seen);
        for (const client of clients) {
          outcomes.set(client.pid, outcome);
        }
      }),
    );
    return { outcomes, own: looks.get(seatId) ?? { state: "no-answer" as const } };
  };

  /** One End: what is known of each id so far, and what this End itself ended. */
  type Run = {
    since: number;
    deadline: number;
    clients: Client[];
    results: Map<string, JobOutcome>;
    reallyEnded: Set<string>;
  };

  const take = (run: Run, ids: string[], answer: JobsAnswer | undefined, gone = false): void => {
    for (const id of ids) {
      const said = answer?.results[id];
      run.results.set(id, gone || said === "gone" ? "ended" : (said ?? "cannot-tell"));
      if (said === "ended") {
        run.reallyEnded.add(id);
      }
    }
  };

  const noteTasks = (run: Run, outcomes: Map<string, JobOutcome>, running: string[]): void => {
    for (const [taskId, outcome] of outcomes) {
      run.results.set(TASK_PREFIX + taskId, outcome);
      if (outcome === "ended" && running.includes(taskId)) {
        endedTasks.add(taskId);
        run.reallyEnded.add(TASK_PREFIX + taskId);
      }
    }
  };

  /** Own tasks, then their calls in the workbench, then workbench jobs. */
  const endTasksAndRemote = async (
    run: Run,
    taskIds: string[],
    workbenchIds: string[],
    reserveMs: number,
  ): Promise<WorkbenchLook> => {
    const { outcomes, taskOfPid, running } = await endTasks(taskIds);
    const cut = run.clients.filter((client) => taskOfPid.has(client.pid) && !isAlive(client));
    const { own, ...remote } = await endCut(cut, {
      since: run.since,
      ids: workbenchIds,
      deadline: run.deadline,
      reserveMs,
    });
    for (const [pid, outcome] of remote.outcomes) {
      const taskId = taskOfPid.get(pid);
      if (taskId !== undefined && outcome !== "ended") {
        outcomes.set(taskId, outcome);
      }
    }
    noteTasks(run, outcomes, running);
    take(run, workbenchIds, own.state === "answered" ? own.jobs : undefined, own.state === "none");
    return own;
  };

  /** What is left in the own shell, then the calls those had in the workbench: a new look there, if any. */
  const endShell = async (run: Run, ids: string[]): Promise<WorkbenchLook | undefined> => {
    if (ids.length === 0) {
      return undefined;
    }
    const before = uptimeMs();
    const rest = run.clients.filter((client) => isAlive(client));
    take(run, ids, await shell(ids));
    const cut = rest.filter((client) => !isAlive(client));
    if (cut.length === 0) {
      return undefined;
    }
    const remote = await endCut(cut, {
      since: before,
      ids: [],
      deadline: run.deadline,
      reserveMs: 0,
    });
    const open = [...remote.outcomes.values()].find((outcome) => outcome !== "ended");
    if (open) {
      for (const id of ids) {
        run.results.set(id, open); // which of them it was is not known
        run.reallyEnded.delete(id);
      }
    }
    return remote.own;
  };

  const end: SessionJobs["end"] = async (ids) => {
    const since = uptimeMs();
    const clients = process.platform === "linux" ? findWorkbenchClients(recordId, since) : [];
    for (const client of clients) {
      noteConnection(client, since);
    }
    const run: Run = {
      since,
      deadline: since + END_BUDGET_MS,
      clients,
      results: new Map(),
      reallyEnded: new Set(),
    };
    const idsOf = (prefix: string) => ids.filter((id) => id.startsWith(prefix));
    const taskIds = idsOf(TASK_PREFIX).map((id) => id.slice(TASK_PREFIX.length));
    const shellIds = idsOf("sh:");
    const reserveMs = shellIds.length > 0 ? SHELL_BUDGET_MS : 0;
    const first = await endTasksAndRemote(run, taskIds, idsOf("wb:"), reserveMs);
    const second = await endShell(run, shellIds);
    return {
      results: ids.map((id) => ({ id, outcome: run.results.get(id) ?? "cannot-tell" })),
      jobs: await compose(second ?? first),
      endedLabels: [...run.reallyEnded].map((id) => lastLabels.get(id) ?? "a background command"),
    };
  };

  return {
    seatId,
    pod,
    whyNoAnswer,
    look,
    request,
    compose,
    list: async () => await compose(await look()),
    listedTaskIsOver: () => {
      const live = new Set(liveTasks().map((task) => task.taskId));
      return listedTasks.some((taskId) => !live.has(taskId));
    },
    forgetList: () => {
      listedTasks = [];
    },
    unknown: () => ({
      known: false,
      reason: "no-answer",
      checkedAt: new Date().toISOString(),
      shellSeen: params.shellSeen,
      jobs: [],
    }),
    end,
  };
}

function portsField(ports: number[]): Pick<Job, "ports"> {
  return ports.length > 0 ? { ports } : {};
}

function isAgentTask(task: LiveBackgroundTask): boolean {
  return /agent|teammate/iu.test(`${task.taskType} ${task.toolName ?? ""}`);
}

function endability(
  endable: boolean,
  whyNot: NonNullable<Job["whyNot"]>,
): Pick<Job, "endable" | "whyNot"> {
  return endable ? { endable } : { endable, whyNot };
}

function unknownReason(
  workbench: WorkbenchLook,
  own: JobsAnswer | undefined,
): UnknownReason | undefined {
  if (workbench.state === "starting" || workbench.state === "no-answer") {
    return workbench.state;
  }
  return own === undefined ? "no-answer" : undefined;
}

function pidsByTask(snapshot: ReapSnapshot): Record<string, number[]> {
  const pids: Record<string, number[]> = {};
  for (const member of snapshot.members) {
    (pids[member.taskId] ??= []).push(member.pid);
  }
  return pids;
}

function endingArgs(recordId: string, clients: Client[], since: number): EndingArgs {
  return {
    recordId,
    sentAgoMs: uptimeMs() - Math.min(...clients.map((client) => client.sentAt)),
    stopAgoMs: uptimeMs() - since,
    ownConnection: clients.some((c) => c.payload !== undefined && c.ownConnection !== false),
    stuck: [],
  };
}

/** A workbench that is gone has taken its calls with it. */
function ownOutcome(look: WorkbenchLook, step: EndingAnswer | undefined): JobOutcome {
  return look.state === "none" ? "ended" : stepOutcome(step);
}

function stepOutcome(step: EndingAnswer | undefined): JobOutcome {
  if (!step || step.unknown > 0) {
    return "cannot-tell";
  }
  return step.left > 0 ? "not-ended" : "ended";
}

function taskOutcome(taskId: string, report: ReapReport): JobOutcome {
  if (!report.measured) {
    return "cannot-tell";
  }
  // Without a proof nothing was touched: it still runs.
  return report.provenTaskIds.includes(taskId) && !report.survivingTaskIds.includes(taskId)
    ? "ended"
    : "not-ended";
}

/** The task set, or only the named tasks of it. */
export function onlyTasks(
  set: BackgroundTaskSet,
  taskIds: ReadonlySet<string> | undefined,
): BackgroundTaskSet {
  return taskIds === undefined
    ? set
    : {
        tasks: set.tasks.filter((task) => taskIds.has(task.taskId)),
        monitorCommands: set.monitorCommands.filter((entry) => taskIds.has(entry.taskId)),
      };
}

/** What the agent reads at its next turn after a person ended something. */
export function endedByPersonNotice(labels: readonly string[]): string {
  const names = labels.map((label) => `"${label}"`).join(", ");
  const it = labels.length === 1 ? "it" : "them";
  return `A person ended ${names}. Do not start ${it} again unless you are asked.`;
}
