import { spawn } from "node:child_process";
import fs from "node:fs";
import {
  END_AND_JOBS_SCRIPT,
  SESSION_JOBS_SCRIPT,
  type JobsAnswer,
  type JobsRequest,
} from "./session-jobs-script.js";
import {
  ENDING_STEP_ENV,
  ENDING_STEP_LIMIT_S,
  WORKBENCH_END_SCRIPT,
} from "./workbench-end-script.js";

/**
 * brick be6af6a4 / 43f79392 — one question to a workbench, or to this pod: the only place that spawns one.
 * ⚠️ NEVER STARTS A WORKBENCH: the broker is out of reach on purpose (`NV_WBX_BROKER_URL`), so
 * `workbench-exec` can only use a live one. Nothing here rejects: no answer is `undefined`.
 */

const CALL_LIMIT_MS = 5_000;
const LOOKUP_LIMIT_MS = 3_000;

/** What a call needs of the agent's environment. Never its record id. */
export const FORWARDED_ENV = [
  "PATH",
  "HOME",
  "ACPX_SEAT_URL",
  "ACPX_WORKBENCH_HOST",
  "ACPX_WORKBENCH_HOST_TEMPLATE",
];

export type EndingAnswer = { left: number; unknown: number; stuck: string[] };

/** How a workbench is reached: a cut client's own way, or the seat's. */
export type WorkbenchRoute = { command: string; seat: string; env: NodeJS.ProcessEnv };

export type EndingArgs = {
  recordId: string;
  sentAgoMs: number;
  stopAgoMs: number;
  ownConnection: boolean;
  stuck: string[];
};

const SEAT_KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/**
 * The seat's own workbench; undefined only where there can be none: not on a dev box, or no seat key.
 * ⚠️ A MISSING `ACPX_WORKBENCH_HOST_TEMPLATE` IS NO SIGN OF THAT. A login shell on the control pod lacks it, and
 * "nothing runs" was said there of a workbench with two jobs (staging, 12-23). `workbench-exec --seat` does without.
 */
export function seatRoute(seatId: string): WorkbenchRoute | undefined {
  if (boxNamespace() === undefined || !SEAT_KEY.test(seatId)) {
    return undefined;
  }
  const { PATH, HOME, ACPX_WORKBENCH_HOST_TEMPLATE } = process.env;
  return {
    command: "workbench-exec",
    seat: seatId,
    env: { PATH, HOME, ACPX_WORKBENCH_HOST_TEMPLATE },
  };
}

type Run = { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string };

async function run({ command, args, env, cwd }: Run, limitMs: number): Promise<string | undefined> {
  return await new Promise((resolve) => {
    // Its own process group, so a timeout takes the whole client.
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env,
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
    }, limitMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.once("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? stdout : undefined);
    });
  });
}

function parseLines(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .trim()
    .split("\n")
    .flatMap((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        return value.v === 1 ? [value] : [];
      } catch {
        return [];
      }
    });
}

function endingOf(lines: Array<Record<string, unknown>>): EndingAnswer | undefined {
  const raw = lines.find((line) => "left" in line);
  if (typeof raw?.left !== "number" || typeof raw.unknown !== "number") {
    return undefined;
  }
  const stuck = Array.isArray(raw.stuck) ? raw.stuck.map(String) : [];
  return {
    left: raw.left,
    unknown: raw.unknown,
    stuck: stuck.filter((id) => /^\d+:\d+$/.test(id)),
  };
}

function jobsOf(lines: Array<Record<string, unknown>>): JobsAnswer | undefined {
  const raw = lines.find((line) => Array.isArray(line.jobs));
  return raw as JobsAnswer | undefined;
}

export type WorkbenchAnswer = { ending?: EndingAnswer; jobs?: JobsAnswer };

type Ask = { ending?: EndingArgs; jobs?: JobsRequest };

function scriptArgs({ ending, jobs }: Ask): string[] {
  const request = jobs ? [JSON.stringify(jobs)] : [];
  if (!ending) {
    return [SESSION_JOBS_SCRIPT, ...request];
  }
  return [
    jobs ? END_AND_JOBS_SCRIPT : WORKBENCH_END_SCRIPT,
    ending.recordId,
    (ending.sentAgoMs / 1_000).toFixed(3),
    (ending.stopAgoMs / 1_000).toFixed(3),
    ending.ownConnection ? "1" : "0",
    ...ending.stuck,
    ...request,
  ];
}

function answersAll(ask: Ask, answer: WorkbenchAnswer): boolean {
  return (!ask.ending || !!answer.ending) && (!ask.jobs || !!answer.jobs);
}

/** One call. `ending`: the ending step for cut calls; `jobs`: list, and end the ids it names. */
export async function askWorkbench(
  route: WorkbenchRoute,
  ask: Ask,
  limitMs = CALL_LIMIT_MS,
): Promise<WorkbenchAnswer | undefined> {
  if (limitMs <= 0) {
    return undefined;
  }
  const args = [
    "-s",
    "KILL",
    String(ENDING_STEP_LIMIT_S), // for the call whose owner exits before its limit
    route.command,
    ...(route.seat ? ["--seat", route.seat] : []),
    "--",
    "python3",
    "-c",
    ...scriptArgs(ask),
  ];
  const env = { ...route.env, NV_WBX_BROKER_URL: "http://127.0.0.1:9", [ENDING_STEP_ENV]: "1" };
  const call = { command: "timeout", args, env, cwd: "/workspace" };
  const stdout = await run(call, Math.min(limitMs, CALL_LIMIT_MS));
  const lines = parseLines(stdout ?? "");
  const answer = { ending: endingOf(lines), jobs: jobsOf(lines) };
  return answersAll(ask, answer) ? answer : undefined;
}

/** The same look and the same ending in this pod, for what a command left in the agent's own shell. */
export async function askShell(request: JobsRequest): Promise<JobsAnswer | undefined> {
  const { PATH, HOME } = process.env;
  const args = ["-c", SESSION_JOBS_SCRIPT, JSON.stringify(request)];
  const stdout = await run({ command: "python3", args, env: { PATH, HOME }, cwd: "/" }, 4_000);
  return stdout === undefined ? undefined : jobsOf(parseLines(stdout));
}

export type PodState = "none" | "starting" | "running" | "unknown";

function boxNamespace(): string | undefined {
  try {
    const search = /^search\s+(\S+)/mu.exec(fs.readFileSync("/etc/resolv.conf", "utf8"))?.[1];
    const namespace = search?.split(".")[0];
    return namespace?.startsWith("dev-") ? namespace : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the seat has a workbench pod, by the API server: only it can say "none". */
export async function workbenchPod(seatId: string): Promise<PodState> {
  const namespace = boxNamespace();
  if (namespace === undefined) {
    return "unknown";
  }
  const args = [
    "-n",
    namespace,
    "get",
    "pods",
    "-l",
    `workbench.nativai.de/seat=${seatId}`,
    "-o",
    'jsonpath={range .items[*]}{.status.phase}={.status.conditions[?(@.type=="Ready")].status} {end}#',
  ];
  const stdout = await run(
    { command: "kubectl", args, env: process.env, cwd: "/" },
    LOOKUP_LIMIT_MS,
  );
  if (!stdout?.trimEnd().endsWith("#")) {
    return "unknown";
  }
  const pods = stdout
    .replace("#", "")
    .trim()
    .split(/\s+/u)
    .filter((pod) => pod !== "" && !/^(?:Succeeded|Failed)=/u.test(pod));
  if (pods.length === 0) {
    return "none";
  }
  return pods.some((pod) => pod === "Running=True") ? "running" : "starting";
}
