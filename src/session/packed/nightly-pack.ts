import fs from "node:fs/promises";
import path from "node:path";
import { assertBoxWideWriteAllowed } from "../../pod/foreign-write-guard.js";
import { freeBytesAt } from "../archive/compress-sweep.js";
import { withIdentityFileLock } from "../persistence/identity-file-lock.js";
import { removeStampsOlderThan } from "./conversation-lock.js";
import { inOwnFolder, NotOwnFileError } from "./own-files.js";
import {
  packConversation,
  PackProofError,
  removeLeftover,
  settleAside,
  settleBoth,
  type OwnFile,
  type PackDeps,
} from "./pack-one.js";
import {
  IDLE_MS,
  LINK,
  selectConversations,
  type Candidate,
  type Selection,
} from "./pack-select.js";
import {
  PackList,
  packLockPath,
  packStateDir,
  readKnownOrigins,
  readPackLimit,
  type PackLimit,
} from "./pack-state.js";
import {
  claudeDirsAStartKnows,
  placesOfConversation,
  readRecordNames,
  whyNotNow,
  type SessionFolders,
  type StateDeps,
} from "./session-state.js";

/**
 * The nightly packing of old conversations of Claude and Codex (brick 234fb6c8, CONTRACT.md): the last
 * step of `sessions archive --compress`, in the same child process of atrium, niced, after the archive's
 * own work. It never waits for a lock, starts no file past its limits, and writes a list per night.
 */
export type PackReport = {
  outcome: "applied" | "dry-run" | "off" | "failed";
  limit?: PackLimit;
  /** Why the night ended: everything looked at, or which limit was reached. */
  ended?: "done" | "bytes" | "time" | "disk full" | "too many failures" | "packing is off";
  eligible: Record<Candidate["harness"], { files: number; bytes: number }>;
  packed: { files: number; bytes: number; packedBytes: number };
  /** Originals of earlier nights, compared once more and removed: this is the room gained tonight. */
  removed: { files: number; bytes: number };
  leftOut: Record<string, number>;
  bothForms: number;
  failures: Array<{ path: string; error: string }>;
  list?: string;
  error?: string;
};

export type NightlyPackOptions = {
  folders: SessionFolders;
  apply: boolean;
  now?: () => number;
  /** SEAMS, NOT API: the free room, and how long this process has run. */
  freeBytes?: (dir: string) => Promise<number>;
  uptimeS?: () => number;
};

/** atrium ends the whole child after 30 minutes; no new file is begun after this. */
const LATEST_START_UPTIME_S = 25 * 60;
/** ⚠️ The search alone takes about 3 minutes on devbox. Begun later, atrium could end it, report and all. */
const LATEST_SEARCH_UPTIME_S = 20 * 60;
const MAX_FAILURES = 10;
/** Read at most this fast, on average: atrium and every agent use the same disk. */
const BYTES_PER_MS = 40_000;
/** Beside the packed file itself, which is never larger than the plain one. */
const RESERVE_BYTES = 64 * 2 ** 20;

function emptyReport(outcome: PackReport["outcome"]): PackReport {
  return {
    outcome,
    eligible: { claude: { files: 0, bytes: 0 }, codex: { files: 0, bytes: 0 } },
    packed: { files: 0, bytes: 0, packedBytes: 0 },
    removed: { files: 0, bytes: 0 },
    leftOut: {},
    bothForms: 0,
    failures: [],
  };
}

/** Never throws: the archive's own result must not be lost over it. A failure is in the report. */
export async function packOldConversations(options: NightlyPackOptions): Promise<PackReport> {
  const report = emptyReport(options.apply ? "applied" : "dry-run");
  try {
    const limit = await readPackLimit();
    if (limit === "off") {
      return { ...report, outcome: "off" };
    }
    report.limit = limit;
    if (uptimeOf(options) >= LATEST_SEARCH_UPTIME_S) {
      return { ...report, ended: "time" };
    }
    if (!options.apply) {
      await look(options, report);
      return report;
    }
    assertBoxWideWriteAllowed("index", packLockPath());
    await fs.mkdir(packStateDir(), { recursive: true, mode: 0o700 });
    await inOwnFolder(packStateDir(), async () => {}); // a link: refused before anything is written there
    await withIdentityFileLock(
      packLockPath(),
      PACKER_LOCK,
      async () => await night(options, report),
    );
  } catch (error) {
    report.outcome = "failed";
    report.error = (error as Error).message;
  }
  return report;
}

const uptimeOf = (options: NightlyPackOptions): number => options.uptimeS?.() ?? process.uptime();

const PACKER_LOCK = {
  label: "packer lock",
  budgetMs: 1_000,
  staleMs: 6 * 60 * 60 * 1000,
  legacyBody: () => ({ pid: process.pid }),
  makeTimeoutError: (lock: string) => new Error(`another packer is at work (${lock})`),
};

async function look(options: NightlyPackOptions, report: PackReport): Promise<Selection> {
  const now = options.now ?? Date.now;
  const selection = await selectConversations(now(), await readKnownOrigins());
  for (const { harness, size } of selection.candidates) {
    report.eligible[harness].files += 1;
    report.eligible[harness].bytes += size;
  }
  report.leftOut = selection.leftOut;
  report.bothForms = selection.both.length;
  return selection;
}

async function night(options: NightlyPackOptions, report: PackReport): Promise<void> {
  const now = options.now ?? Date.now;
  const selection = await look(options, report);
  if (uptimeOf(options) >= LATEST_START_UPTIME_S) {
    report.ended = "time";
    return;
  }
  const wanted = [
    ...[...selection.candidates, ...selection.both].flatMap(({ chain }) => chain),
    ...[...selection.asides, ...selection.leftovers].map(({ id }) => id),
  ];
  const state = {
    folders: options.folders,
    records: await readRecordNames(options.folders, new Set(wanted)),
    claudeDirs: await claudeDirsAStartKnows(),
    now,
  };
  const list = new PackList(new Date(now()).toISOString());
  const deps: NightDeps = {
    failed: 0,
    list,
    whyNot: async (candidate, mtimeMs) => await whyNotNow(candidate, mtimeMs, state),
  };
  try {
    for (const seen of selection.newlySeen) {
      await list.add({ action: "seen", id: seen.id, path: seen.path, ...seen.origin });
    }
    await cleanUp(selection, options, report, list, state);
    report.ended = await packAll(selection, options, report, deps);
    await removeStampsOlderThan(Math.max(...Object.values(IDLE_MS)), now());
  } finally {
    report.list = await list.close();
  }
}

/** What earlier runs left: temporary files of killed ones, and the originals set aside a night ago. */
async function cleanUp(
  selection: Selection,
  options: NightlyPackOptions,
  report: PackReport,
  list: PackList,
  state: StateDeps,
): Promise<void> {
  const placesOf =
    ({ id, plainPath }: OwnFile) =>
    async () =>
      await placesOfConversation(id, plainPath, state);
  const timeLeft = (): boolean => uptimeOf(options) < LATEST_START_UPTIME_S;
  for (const own of selection.leftovers) {
    await settle(own.plainPath, report, async () => await removeLeftover(own, placesOf(own)));
  }
  for (const own of selection.asides) {
    if (!timeLeft()) {
      return;
    }
    await settle(own.plainPath, report, async () => {
      const outcome = await settleAside(own, { places: placesOf(own), list });
      if (outcome.status === "removed") {
        report.removed.files += 1;
        report.removed.bytes += outcome.size;
      }
      return outcome;
    });
  }
}

async function settle(
  plainPath: string,
  report: PackReport,
  action: () => Promise<{ status: "removed" } | { status: "left"; why: string }>,
): Promise<void> {
  try {
    const outcome = await action();
    if (outcome.status === "left") {
      leave(report, outcome.why);
    }
  } catch (error) {
    if (error instanceof NotOwnFileError) {
      leave(report, LINK);
    } else {
      report.failures.push({ path: plainPath, error: (error as Error).message });
    }
  }
}

/** ⚠️ Only the packing's own failures end it: old cases of the clean-up must not stop every later night. */
type NightDeps = PackDeps & { failed: number };

type Work = { candidate: Candidate; run: typeof packConversation };

/** Interrupted ones first; then the oldest of Claude and of Codex in turns, by bytes, so that neither waits
 *  for the other's backlog. */
function inOrder(selection: Selection): Work[] {
  const work: Work[] = selection.both.map((candidate) => ({ candidate, run: settleBoth }));
  const oldest = (harness: Candidate["harness"]): Candidate[] =>
    selection.candidates
      .filter((candidate) => candidate.harness === harness)
      .toSorted((a, b) => b.mtimeMs - a.mtimeMs); // taken from the end
  const lanes = [
    { bytes: 0, files: oldest("claude") },
    { bytes: 0, files: oldest("codex") },
  ];
  for (;;) {
    const lane = lanes
      .filter(({ files }) => files.length > 0)
      .toSorted((a, b) => a.bytes - b.bytes)[0];
    const candidate = lane?.files.pop();
    if (!lane || !candidate) {
      return work;
    }
    lane.bytes += candidate.size;
    work.push({ candidate, run: packConversation });
  }
}

async function packAll(
  selection: Selection,
  options: NightlyPackOptions,
  report: PackReport,
  deps: NightDeps,
): Promise<PackReport["ended"]> {
  const limit = report.limit as PackLimit;
  if (limit.maxBytes === 0) {
    return "packing is off";
  }
  const started = performance.now();
  let read = 0;
  let over = false;
  for (const work of inOrder(selection)) {
    if (timeIsUp(started, limit, options)) {
      return "time";
    }
    if (report.packed.bytes + work.candidate.size > limit.maxBytes) {
      over = true; // a smaller one further on may still fit
      continue;
    }
    if (!(await hasRoom(work.candidate, options))) {
      leave(report, "no room for the packed file");
      continue;
    }
    const stop = await packNext(work, report, deps);
    if (stop) {
      return stop;
    }
    read += work.candidate.size;
    const ahead = read / BYTES_PER_MS - (performance.now() - started);
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, ahead)));
  }
  return over ? "bytes" : "done";
}

function timeIsUp(started: number, limit: PackLimit, options: NightlyPackOptions): boolean {
  const elapsed = performance.now() - started;
  return elapsed >= limit.maxMinutes * 60_000 || uptimeOf(options) >= LATEST_START_UPTIME_S;
}

async function hasRoom(
  { plainPath, size }: Candidate,
  options: NightlyPackOptions,
): Promise<boolean> {
  const free = await (options.freeBytes ?? freeBytesAt)(path.dirname(plainPath));
  return free > size + RESERVE_BYTES;
}

function leave(report: PackReport, why: string): void {
  report.leftOut[why] = (report.leftOut[why] ?? 0) + 1;
}

/** One file; a value ends the night. */
async function packNext(
  { candidate, run }: Work,
  report: PackReport,
  deps: NightDeps,
): Promise<PackReport["ended"]> {
  try {
    const outcome = await run(candidate, deps);
    if (outcome.status === "left") {
      leave(report, outcome.why);
      if (outcome.warning) {
        report.failures.push({ path: candidate.plainPath, error: outcome.warning });
      }
    } else {
      report.packed.files += 1;
      report.packed.bytes += outcome.size;
      report.packed.packedBytes += outcome.packedSize;
    }
    return undefined;
  } catch (error) {
    if (error instanceof NotOwnFileError) {
      leave(report, LINK);
      return undefined;
    }
    return await noteFailure(candidate, error, report, deps);
  }
}

async function noteFailure(
  candidate: Candidate,
  error: unknown,
  report: PackReport,
  deps: NightDeps,
): Promise<PackReport["ended"]> {
  const { message, code } = error as NodeJS.ErrnoException;
  report.failures.push({ path: candidate.plainPath, error: message });
  if (code === "ENOSPC" || code === "EDQUOT") {
    return "disk full";
  }
  await deps.list.add({
    action: "failed",
    id: candidate.id,
    path: candidate.plainPath,
    ...candidate.origin,
    detail: message,
  });
  if (error instanceof PackProofError) {
    throw error;
  }
  deps.failed += 1;
  return deps.failed >= MAX_FAILURES ? "too many failures" : undefined;
}
