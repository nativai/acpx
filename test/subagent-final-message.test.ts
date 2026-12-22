/**
 * A sub-agent's record keeps the real conversation, final answer included
 * (brick 99464f8c).
 *
 * Claude writes a child's last text line seconds after the child's end event,
 * often behind a thinking-only line that already says `end_turn`; and it writes
 * under the config dir of the ADAPTER, which the queue owner's own env need not
 * name. Every row drives the real `runQueuedTask` handler chain, the real tailer
 * and a real transcript file.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AcpClient } from "../src/acp/client.js";
import type { QueueTask } from "../src/cli/queue/ipc.js";
import * as ownerRuntime from "../src/cli/session/queue-owner-runtime.js";
import { runQueuedTask } from "../src/cli/session/runtime.js";
import { transcriptCwdHash } from "../src/config/subscription-transcript.js";
import { textPrompt } from "../src/prompt-content.js";
import { resolveSessionRecord } from "../src/session/persistence.js";
import type { AcpJsonRpcMessage, SessionNotification } from "../src/types.js";
import {
  makeSessionRecord,
  withTempHome as withTempHomeFixture,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";

// Loaded at run time so that the rows still RUN, and fail on behaviour, against
// a source tree that has no such module.
const finishModule = await import("../src/cli/session/subagent-finish.js").catch(() => undefined);

const PARENT_ACP_ID = "parent-session-acp";
// Never reached by a row that expects finality to end the read.
const GRACE_NEVER_MS = 600_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(probe: () => Promise<boolean> | boolean, timeoutMs = 20_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (
      await Promise.resolve()
        .then(probe)
        .catch(() => false)
    ) {
      return true;
    }
    await sleep(25);
  }
  return false;
}

const userLine = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const assistantLine = (block: Record<string, unknown>, stopReason: string | null) => ({
  type: "assistant",
  message: { id: "msg_final", role: "assistant", content: [block], stop_reason: stopReason },
});
const thinkingLine = (text: string) =>
  assistantLine({ type: "thinking", thinking: text, signature: "s" }, "end_turn");
const textLine = (text: string) => assistantLine({ type: "text", text }, "end_turn");
const toolUseLine = (name: string) =>
  assistantLine({ type: "tool_use", id: `toolu_${name}`, name, input: {} }, "tool_use");
const jsonl = (...lines: unknown[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

interface Child {
  id: string;
  transcript: string;
  complete: () => void;
  append: (data: string | Buffer) => Promise<void>;
}

/** The fake adapter of one turn: what `runQueuedTask` needs of an `AcpClient`. */
function mockClient(
  claudeConfigDir: string | undefined,
  prompt: (handlers: Handlers) => Promise<void>,
): AcpClient {
  let handlers: Handlers = {};
  return {
    ...(claudeConfigDir === undefined ? {} : { claudeConfigDir }),
    hasReusableSession: () => true,
    supportsLoadSession: () => false,
    supportsResumeSession: () => false,
    start: async () => {},
    markAdvertisement: () => 0,
    advertisedConfigOptionsSince: () => undefined,
    getAgentLifecycleSnapshot: () => ({ running: true }),
    getPermissionStats: () => ({ requested: 0, approved: 0, denied: 0, cancelled: 0 }),
    initializeResult: undefined,
    updateRuntimeOptions: () => {},
    setEventHandlers: (h: Handlers) => {
      handlers = h;
    },
    clearEventHandlers: () => {},
    hasActivePrompt: () => false,
    requestCancelActivePrompt: async () => false,
    cancelActivePrompt: async () => {},
    setSessionMode: async () => {},
    setSessionModel: async () => {},
    setSessionConfigOption: async () => ({ configOptions: [] }),
    close: async () => {},
    waitForSessionUpdatesIdle: async () => {},
    getEffectiveAccountMetadata: () => undefined,
    prompt: async () => {
      await prompt(handlers);
      return { stopReason: "end_turn" as const };
    },
  } as unknown as AcpClient;
}

interface Handlers {
  onSessionUpdate?: (n: SessionNotification) => void;
  onAcpMessage?: (direction: "outbound" | "inbound", m: AcpJsonRpcMessage) => void;
}

/**
 * One parent turn that spawns a child and hands it to `during`. The child's
 * transcript lives under `clientDir` when the client exposes one, else under the
 * owner env's dir.
 */
async function runTurn(
  homeDir: string,
  options: {
    graceMs?: number;
    ownerEnvDir?: string | null;
    clientDir?: string;
    during: (child: Child) => Promise<void>;
  },
): Promise<{ child: Child; client: AcpClient }> {
  const cwd = path.join(homeDir, "workspace");
  await fs.mkdir(cwd, { recursive: true });
  const ownerEnvDir =
    options.ownerEnvDir === undefined ? path.join(homeDir, "claude-config") : options.ownerEnvDir;
  const transcriptDir = path.join(
    options.clientDir ?? ownerEnvDir ?? path.join(homeDir, ".claude"),
    "projects",
    transcriptCwdHash(cwd),
    PARENT_ACP_ID,
    "subagents",
  );
  await fs.mkdir(transcriptDir, { recursive: true });
  await writeSessionRecordFile(
    homeDir,
    makeSessionRecord({
      acpxRecordId: "parent-session",
      acpSessionId: PARENT_ACP_ID,
      agentCommand: "node mock-agent.js",
      cwd,
    }),
  );
  const sessionsDir = path.join(homeDir, ".acpx", "sessions");
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  if (ownerEnvDir === null) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = ownerEnvDir;
  }
  finishModule?.setSubagentFinishGraceForTests(options.graceMs ?? GRACE_NEVER_MS);

  let spawned: Child | undefined;
  const client = mockClient(options.clientDir, async (handlers) => {
    handlers.onSessionUpdate?.({
      sessionId: PARENT_ACP_ID,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        _meta: {
          claudeCode: {
            status: "teammate_spawned",
            subagentId: "worker-1",
            subagentName: "worker",
          },
        },
      },
    } as unknown as SessionNotification);
    let childId: string | undefined;
    await waitFor(async () => {
      for (const name of await fs.readdir(sessionsDir)) {
        if (!name.endsWith(".json") || name === "index.json") {
          continue;
        }
        const raw = await fs.readFile(path.join(sessionsDir, name), "utf8");
        if (/"kind": ?"subagent"/.test(raw)) {
          childId = name.slice(0, -".json".length);
        }
      }
      return childId !== undefined;
    });
    assert.ok(childId, "no sub-agent shadow record reached disk");
    const transcript = path.join(transcriptDir, "agent-worker-1.jsonl");
    spawned = {
      id: childId,
      transcript,
      complete: () =>
        handlers.onAcpMessage?.("inbound", {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: PARENT_ACP_ID,
            _meta: { claudeCode: { subagentId: "worker-1", status: "task_completed" } },
            update: { sessionUpdate: "tool_call_update", toolCallId: "t1" },
          },
        } as unknown as AcpJsonRpcMessage),
      append: async (data) => await fs.appendFile(transcript, data),
    };
    await options.during(spawned);
  });

  const task: QueueTask = {
    requestId: "req-1",
    message: "spawn a subagent",
    prompt: textPrompt("spawn a subagent"),
    permissionMode: "approve-all",
    timeoutMs: 60_000,
    waitForCompletion: true,
    enqueuedAt: Date.now(),
    send: () => {},
    close: () => {},
  };
  try {
    await runQueuedTask("parent-session", [task], {
      sharedClient: client,
      suppressSdkConsoleErrors: true,
    });
  } finally {
    if (previousConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  }
  assert.ok(spawned, "the turn did not run");
  return { child: spawned, client };
}

async function withTurnHome(run: (homeDir: string) => Promise<void>): Promise<void> {
  await withTempHomeFixture("acpx-subagent-final-", async (homeDir) => {
    try {
      await run(homeDir);
    } finally {
      // No reader may outlive the home it writes into.
      await finishModule?.settleFinishingSubagents();
      finishModule?.setSubagentFinishGraceForTests(undefined);
    }
  });
}

async function recordText(childId: string): Promise<string> {
  return JSON.stringify((await resolveSessionRecord(childId)).messages);
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function sidecar(homeDir: string, childId: string, suffix: string): Promise<string> {
  return await fs.readFile(path.join(homeDir, ".acpx", "sessions", `${childId}${suffix}`), "utf8");
}

/** Wait until the record holds `marker` and, where the module exists, the child is closed. */
async function waitForStored(childId: string, marker: string): Promise<boolean> {
  return await waitFor(
    async () =>
      (await recordText(childId)).includes(marker) &&
      (finishModule?.finishingSubagentCount() ?? 0) === 0,
  );
}

test("R1: a text line written after the thinking end_turn line and task_completed is stored once", async () => {
  await withTurnHome(async (homeDir) => {
    const marker = "FINAL-ANSWER-R1";
    const { child } = await runTurn(homeDir, {
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing"), thinkingLine("THINKING-R1")));
        spawned.complete();
        // Several polls: the thinking line is read and must not count as final.
        await sleep(1_200);
        await spawned.append(jsonl(textLine(marker)));
        await waitForStored(spawned.id, marker);
      },
    });

    assert.equal(count(await recordText(child.id), marker), 1, "record");
    assert.equal(count(await sidecar(homeDir, child.id, ".messages.ndjson"), marker), 1, "log");
    assert.equal(count(await sidecar(homeDir, child.id, ".stream.ndjson"), marker), 1, "stream");
  });
});

test("R2: a text written only after the parent's turn has returned is stored once", async () => {
  await withTurnHome(async (homeDir) => {
    const marker = "FINAL-ANSWER-R2";
    const { child } = await runTurn(homeDir, {
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing"), thinkingLine("THINKING-R2")));
        spawned.complete();
      },
    });
    // The turn has returned, and the text does not exist yet: it did not wait.
    assert.ok(!(await fs.readFile(child.transcript, "utf8")).includes(marker));
    await sleep(1_000);
    await child.append(jsonl(textLine(marker)));

    assert.ok(await waitForStored(child.id, marker), "the late text never reached the record");
    assert.equal(count(await recordText(child.id), marker), 1, "record");
    assert.equal(count(await sidecar(homeDir, child.id, ".messages.ndjson"), marker), 1, "log");
    assert.equal(count(await sidecar(homeDir, child.id, ".stream.ndjson"), marker), 1, "stream");
  });
});

test("R3: with no final message the reader goes after the grace, keeping what was there", async () => {
  await withTurnHome(async (homeDir) => {
    const graceMs = 4_000;
    const { child } = await runTurn(homeDir, {
      graceMs,
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing")));
        spawned.complete();
        await sleep(600);
        // Written within the grace, and not final.
        await spawned.append(jsonl(toolUseLine("LateTool-R3")));
      },
    });

    assert.ok(
      await waitForStored(child.id, "LateTool-R3"),
      "what was written within the grace is not in the record",
    );
    assert.equal(finishModule?.finishingSubagentCount(), 0, "the reader outlived its grace");
    await child.append(jsonl(textLine("TOO-LATE-R3")));
    await sleep(1_000);
    assert.ok(!(await recordText(child.id)).includes("TOO-LATE-R3"), "the reader is still there");
  });
});

test("R4: closing the owner while a child is finishing persists what is on disk and ends it", async () => {
  await withTurnHome(async (homeDir) => {
    const { child, client } = await runTurn(homeDir, {
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing")));
        spawned.complete();
      },
    });
    await child.append(jsonl(toolUseLine("ON-DISK-R4")));

    await ownerRuntime.closeQueueOwnerRuntime?.({
      lease: {} as never,
      owner: undefined,
      heartbeat: { markClosing: () => {}, stop: () => {}, isSuperseded: () => true } as never,
      socketContinuityTimer: undefined,
      turnController: { beginClosing: () => {} } as never,
      sharedClient: client,
      sessionId: "parent-session",
      exitKind: "other",
    });

    const atShutdown = await recordText(child.id);
    assert.ok(atShutdown.includes("ON-DISK-R4"), "bytes on disk at shutdown are not stored");
    assert.equal(typeof ownerRuntime.closeQueueOwnerRuntime, "function");
    assert.equal(finishModule?.finishingSubagentCount(), 0, "a child is still finishing");
    await child.append(jsonl(textLine("AFTER-CLOSE-R4")));
    await sleep(1_000);
    assert.ok(!(await recordText(child.id)).includes("AFTER-CLOSE-R4"), "read after shutdown");
  });
});

for (const [label, ownerEnv] of [
  ["the owner env has no CLAUDE_CONFIG_DIR", "absent"],
  ["the owner env names another dir", "other"],
] as const) {
  test(`R5: the transcript is read from the adapter's config dir when ${label}`, async () => {
    await withTurnHome(async (homeDir) => {
      const marker = "FINAL-ANSWER-R5";
      const clientDir = path.join(homeDir, "subscriptions", "sub7");
      const { child } = await runTurn(homeDir, {
        ownerEnvDir: ownerEnv === "absent" ? null : path.join(homeDir, "other-config"),
        clientDir,
        during: async (spawned) => {
          await spawned.append(jsonl(userLine("do the thing"), textLine(marker)));
          spawned.complete();
          await waitForStored(spawned.id, marker);
        },
      });

      assert.equal(count(await recordText(child.id), marker), 1, "conversation not stored");
      let jsonlPath: string | undefined;
      await waitFor(async () => {
        jsonlPath = (await resolveSessionRecord("parent-session")).subagents?.[0]?.claudeJsonlPath;
        return jsonlPath !== undefined;
      });
      assert.ok(
        jsonlPath?.startsWith(`${clientDir}${path.sep}`),
        `claude_jsonl_path: ${jsonlPath}`,
      );
    });
  });
}

test("R5: a real AcpClient spawn exposes the config dir its child process received", async () => {
  await withTurnHome(async (homeDir) => {
    const subsRoot = path.join(homeDir, ".acpx", "subscriptions");
    const credentialSource = path.join(subsRoot, "sub2");
    await fs.mkdir(credentialSource, { recursive: true });
    await fs.writeFile(
      path.join(subsRoot, "registry.json"),
      JSON.stringify({
        version: 3,
        profiles: [
          {
            id: "sub2",
            label: "sub2",
            authMode: "subscription",
            adapter: "claude",
            account: "acct-sub2",
            credentialSource,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const dumpPath = path.join(homeDir, "adapter-env.json");
    // A Claude adapter's path shape, so acpx applies the subscription to it.
    const adapterEntry = path.join(homeDir, "claude-agent-acp", "dist", "index.mjs");
    await fs.mkdir(path.dirname(adapterEntry), { recursive: true });
    const mockAgent = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
    await fs.writeFile(
      adapterEntry,
      `await import(${JSON.stringify(pathToFileURL(mockAgent).href)});\n`,
    );
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    const client = new AcpClient({
      agentCommand: `node ${JSON.stringify(adapterEntry)} --env-dump-file ${JSON.stringify(dumpPath)}`,
      cwd: homeDir,
      permissionMode: "approve-reads",
      sessionContext: { seatNameGeneric: false, acpxRecordId: "rec-r5", subscriptionId: "sub2" },
    });
    try {
      assert.equal(client.claudeConfigDir, undefined, "nothing spawned yet");
      await client.start();
      await client.createSession();
      const dump = JSON.parse(await fs.readFile(dumpPath, "utf8")) as Record<string, string>;
      assert.equal(dump.CLAUDE_CONFIG_DIR, credentialSource, "control: the child got sub2's dir");
      assert.equal(client.claudeConfigDir, dump.CLAUDE_CONFIG_DIR);
    } finally {
      await client.close().catch(() => {});
      if (previousConfigDir !== undefined) {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
    }
  });
});

test("R6: a final text already there at task_completed ends the read without the grace", async () => {
  await withTurnHome(async (homeDir) => {
    let drained = false;
    await runTurn(homeDir, {
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing"), textLine("FINAL-ANSWER-R6")));
        await sleep(700);
        spawned.complete();
        // The grace is ten minutes, so only finality can end it.
        drained = await waitFor(() => finishModule?.finishingSubagentCount() === 0, 10_000);
      },
    });
    assert.ok(drained, "the reader waited out the grace although the text was there");
  });
});

test("R7: a line delivered in two writes, split inside a character, is stored once and intact", async () => {
  await withTurnHome(async (homeDir) => {
    const marker = "FINAL-ANSWER-R7 Grüße 🚀 done";
    const line = Buffer.from(jsonl(textLine(marker)), "utf8");
    // One byte into the four of the rocket.
    const cut = line.indexOf(Buffer.from("🚀", "utf8")) + 1;
    const { child } = await runTurn(homeDir, {
      during: async (spawned) => {
        await spawned.append(jsonl(userLine("do the thing")));
        await spawned.append(line.subarray(0, cut));
        await sleep(1_000);
        await spawned.append(line.subarray(cut));
        spawned.complete();
        await waitForStored(spawned.id, "FINAL-ANSWER-R7");
      },
    });

    assert.equal(count(await recordText(child.id), marker), 1);
  });
});
