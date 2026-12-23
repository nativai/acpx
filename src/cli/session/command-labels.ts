/**
 * brick 43f79392 — what the agent itself called its commands: the `description` it gave a Bash or Monitor call,
 * read from the inbound stream. For the running command, for a background task by its id, and for a
 * `workbench-exec --detach` job by the log it printed.
 *
 * 🛑 A command line can carry a password. It is kept only to compare: the harness names a task without a
 * description by its command, and such a name is dropped here (row "password" in test/command-labels.test.ts).
 */

const MAX_LABEL_CHARS = 80;
const MAX_KEPT = 200;
const DETACHED_LOG = /workbench-exec: detached pid=\d+ log=(\S+)/gu;

type Call = { description?: string; command?: string; running: boolean };

export type CommandLabels = {
  observe: (message: unknown) => void;
  /** The command the agent waits for now. */
  running: () => string | undefined;
  /** By task id. `fallback`: the harness's own name for it. */
  task: (taskId: string, fallback: string, runsCommand: boolean) => string | undefined;
  /** By the log of a detached job. */
  detached: (log: string) => string | undefined;
};

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

export function clipLabel(label: string | undefined): string | undefined {
  const clean = label?.replaceAll(/[\s\p{Cc}]+/gu, " ").trim();
  return clean ? Array.from(clean).slice(0, MAX_LABEL_CHARS).join("") : undefined;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_KEPT) {
    map.delete(map.keys().next().value as string);
  }
}

function describe(call: Call | undefined): string | undefined {
  return call?.description !== undefined && call.description !== call.command
    ? clipLabel(call.description)
    : undefined;
}

export function createCommandLabels(): CommandLabels {
  const calls = new Map<string, Call>();
  const byTask = new Map<string, Call>();
  const byLog = new Map<string, Call>();

  const noteResult = (call: Call, claudeCode: Fields): void => {
    const response = fields(claudeCode.toolResponse);
    const task = text(response.backgroundTaskId) ?? text(response.taskId);
    if (task) {
      remember(byTask, task, call);
    }
    if (task || claudeCode.toolResponse !== undefined) {
      call.running = false;
    }
    for (const output of [response.stdout, response.stderr]) {
      for (const [, log] of (text(output) ?? "").matchAll(DETACHED_LOG)) {
        remember(byLog, log, call);
      }
    }
  };

  const noteToolCall = (update: Fields): void => {
    const claudeCode = fields(fields(update._meta).claudeCode);
    const id = text(update.toolCallId);
    if (!id || !["Bash", "Monitor"].includes(String(claudeCode.toolName))) {
      return;
    }
    const call = calls.get(id) ?? { running: true };
    const input = fields(update.rawInput);
    call.description = text(input.description) ?? call.description;
    call.command = text(input.command) ?? call.command;
    remember(calls, id, call);
    noteResult(call, claudeCode);
    if (update.status === "completed" || update.status === "failed") {
      call.running = false;
    }
  };

  return {
    observe: (message) => {
      const { method, params } = fields(message);
      const update = fields(fields(params).update);
      if (
        method === "session/update" &&
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
      ) {
        noteToolCall(update);
      }
    },
    running: () => {
      const running = [...calls.values()].filter((call) => call.running);
      const remote = running.filter((call) => /\bworkbench(?:-exec)?\b/u.test(call.command ?? ""));
      return describe(remote.at(-1) ?? running.at(-1));
    },
    task: (taskId, fallback, runsCommand) => {
      // Without the call we cannot tell the harness's name from a command line.
      return runsCommand ? describe(byTask.get(taskId)) : clipLabel(fallback);
    },
    detached: (log) => describe(byLog.get(log)),
  };
}
