import { InvalidArgumentError, type Command } from "commander";
import { harnessIdForAgentCommand } from "../acp/harness-capabilities.js";
import { snapshotSessionTree } from "../process-tree-reap.js";
import type { ResolvedAcpxConfig } from "./config.js";
import {
  addSeatSelectorOption,
  addSessionNameOption,
  resolveAgentInvocation,
  resolveGlobalFlags,
  type StatusFlags,
} from "./flags.js";
import { emitJsonResult } from "./output/json-output.js";
import { trySessionJobsOnRunningOwner } from "./queue/ipc.js";
import { requireExplicitSessionRecord, resolveSessionTargetSelector } from "./session-selector.js";
import { createCommandLabels } from "./session/command-labels.js";
import { createSessionJobs, JOB_ID, type EndJobsResult } from "./session/session-jobs.js";

/**
 * brick 43f79392 — `acpx jobs list` and `acpx jobs end --job <id>…`: what of an agent still runs, and ending the
 * named part of it. The live owner answers when there is one: only it knows the agent's own background tasks.
 * Without one those are gone, and the same look runs from here (on the control pod for an agent that sleeps).
 */

const LIST_TIMEOUT_MS = 8_000;
const END_TIMEOUT_MS = 11_000;
/** `jobs end`: at least one job has not ended, or it cannot be told. */
const NOT_ALL_ENDED = 8;
const MAX_IDS = 20;

type EndFlags = StatusFlags & { job: string[] };

function collectJobId(value: string, previous: string[] = []): string[] {
  return previous.includes(value) ? previous : [...previous, value];
}

function assertJobIds(ids: string[] | undefined): void {
  if (ids?.some((id) => !JOB_ID.test(id))) {
    throw new InvalidArgumentError("--job: not a job id; take it from `acpx jobs list`");
  }
  if (ids && ids.length > MAX_IDS) {
    throw new InvalidArgumentError(`--job: at most ${MAX_IDS} jobs at once`);
  }
}

async function withoutOwner(
  record: { acpxRecordId: string; seatId?: string; agentCommand: string },
  ids: string[] | undefined,
): Promise<EndJobsResult> {
  const jobs = createSessionJobs({
    recordId: record.acpxRecordId,
    seatId: (record.seatId ?? record.acpxRecordId).toLowerCase(),
    shellSeen: harnessIdForAgentCommand(record.agentCommand) === "claude",
    ownerPid: process.pid,
    tasks: () => [],
    snapshot: () =>
      snapshotSessionTree({
        bg: { tasks: [], monitorCommands: [] },
        acpSessionId: "",
        ownerPid: process.pid,
      }),
    labels: createCommandLabels(),
  });
  if (ids === undefined) {
    return { results: [], jobs: await jobs.list() };
  }
  const { results, jobs: list } = await jobs.end(ids);
  return { results, jobs: list };
}

function printText({ results, jobs }: EndJobsResult): void {
  for (const { id, outcome } of results) {
    process.stdout.write(`${id}\t${outcome}\n`);
  }
  for (const job of jobs.jobs) {
    const ports = job.ports ? ` port ${job.ports.join(", ")}` : "";
    const end = job.endable ? "" : ` (cannot be ended: ${job.whyNot})`;
    process.stdout.write(`${job.id}\t${job.kind}\t${job.label ?? "-"}${ports}${end}\n`);
  }
  if (!jobs.known) {
    process.stdout.write(`the workbench does not answer (${jobs.reason}): there may be more\n`);
  } else if (jobs.jobs.length === 0) {
    process.stdout.write("nothing is still running\n");
  }
}

async function handleJobs(
  ids: string[] | undefined,
  flags: StatusFlags,
  command: Command,
  config: ResolvedAcpxConfig,
): Promise<void> {
  assertJobIds(ids);
  const globalFlags = resolveGlobalFlags(command, config);
  const agent = resolveAgentInvocation(undefined, globalFlags, config);
  const selector = resolveSessionTargetSelector({ flags, command });
  const record = await requireExplicitSessionRecord(selector, agent.agentName, config);
  if (record.holderActive === false) {
    // The seat's workbench and everything in it belongs to the successor.
    throw new Error(
      `session ${record.acpxRecordId} no longer holds its seat; ask its current holder`,
    );
  }
  const timeoutMs = ids === undefined ? LIST_TIMEOUT_MS : END_TIMEOUT_MS;
  const result =
    (await trySessionJobsOnRunningOwner(record.acpxRecordId, ids, timeoutMs)) ??
    (await withoutOwner(record, ids));
  const body =
    ids === undefined
      ? { action: "jobs_list", jobs: result.jobs }
      : { action: "jobs_end", results: result.results, jobs: result.jobs };
  if (!emitJsonResult(globalFlags.format, body)) {
    printText(result);
  }
  if (result.results.some(({ outcome }) => outcome !== "ended")) {
    process.exitCode = NOT_ALL_ENDED;
  }
}

export function registerJobsCommand(program: Command, config: ResolvedAcpxConfig): void {
  const jobs = program
    .command("jobs")
    .description("What an agent still runs in the background, and ending it");
  const list = jobs.command("list").description("List what still runs");
  addSessionNameOption(list);
  addSeatSelectorOption(list);
  list.action(async function (this: Command, flags: StatusFlags) {
    await handleJobs(undefined, flags, this, config);
  });
  const end = jobs
    .command("end")
    .description("End the named jobs (exit 0: all ended, 8: otherwise)")
    .requiredOption("--job <id>", "Id from `jobs list`; may be given more than once", collectJobId);
  addSessionNameOption(end);
  addSeatSelectorOption(end);
  end.action(async function (this: Command, flags: EndFlags) {
    await handleJobs(flags.job, flags, this, config);
  });
}
