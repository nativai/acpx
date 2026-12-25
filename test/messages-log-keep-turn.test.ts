// Brick f67f8d57 — entries in the messages log past the record's pointer. A load (and the next write) took them for the
// record's first inline entries and dropped as many of those, unseen: with two foreign entries a whole unfinished turn was
// in neither file after a close. An inline entry goes only when it IS an entry of the log.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cloneSessionConversation } from "../src/session/conversation-model.js";
import { inlineEntriesNotLogged } from "../src/session/messages-log-same-entry.js";
import {
  hydrateSessionMessagesFromBuffer,
  hydrateSessionMessagesFromLog,
  messagesLogPath,
} from "../src/session/messages-log.js";
import {
  resolveSessionRecord,
  writeSessionRecord,
  writeSessionRecordAtBoundary,
  writeSessionRecordAtBoundaryWithLifecycle,
} from "../src/session/persistence.js";
import type { SessionAgentMessage, SessionMessage } from "../src/types.js";
import { makeSessionRecord, sessionFilePath, withTempHome } from "./runtime-test-helpers.js";

const user = (id: string, text = id): SessionMessage => ({
  User: { id, content: [{ Text: text }] },
});
const agent = (text: string, more: Partial<SessionAgentMessage> = {}): SessionMessage => ({
  Agent: { content: [{ Text: text }], tool_results: {}, ...more },
});

type Tool = { id: string; output?: unknown; done?: boolean; input?: unknown };

/** An agent entry with tool calls, as the stream builds it: a result stands beside each call. */
function toolTurn(text: string, tools: Tool[], uuid?: string): SessionMessage {
  return {
    Agent: {
      content: [
        { Text: text },
        ...tools.map((tool) => ({
          ToolUse: {
            id: tool.id,
            name: "Read",
            raw_input: "{}",
            input: tool.input ?? {},
            is_input_complete: tool.done ?? true,
          },
        })),
      ],
      tool_results: Object.fromEntries(
        tools.map((tool) => [
          tool.id,
          {
            tool_use_id: tool.id,
            tool_name: "Read",
            is_error: false,
            content: { Text: typeof tool.output === "string" ? tool.output : "" },
            ...(tool.output === undefined ? {} : { output: tool.output }),
          },
        ]),
      ),
      ...(uuid === undefined ? {} : { claude_uuid: uuid }),
    },
  };
}

const BASE = [user("u0"), agent("a0")];
const TURN = [
  user("u-turn", "read the pages"),
  toolTurn("reading", [
    { id: "toolu_1", output: "x".repeat(5_000) },
    { id: "toolu_2", output: [{ type: "image", source: { type: "base64", data: "eA==" } }] },
  ]),
];

type Disk = { log: SessionMessage[]; inline: SessionMessage[]; count: number; bytes: number };

/** A record with BASE logged, `inline` in the record and `past` in the log behind the pointer. */
async function store(
  homeDir: string,
  id: string,
  inline: readonly SessionMessage[],
  past: readonly SessionMessage[],
): Promise<{ logPath: string; disk: () => Promise<Disk> }> {
  await writeSessionRecordAtBoundary(
    makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: id,
      agentCommand: "agent",
      cwd: "/tmp",
      messages: structuredClone(BASE),
    }),
  );
  const file = sessionFilePath(homeDir, id);
  const raw = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
  await fs.writeFile(file, JSON.stringify({ ...raw, messages: inline }));
  const logPath = messagesLogPath(path.join(homeDir, ".acpx", "sessions"), id);
  await fs.appendFile(logPath, past.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const disk = async (): Promise<Disk> => {
    const now = JSON.parse(await fs.readFile(file, "utf8")) as {
      messages: SessionMessage[];
      messages_log: { count: number; bytes: number };
    };
    const lines = (await fs.readFile(logPath, "utf8")).split("\n").filter((line) => line !== "");
    return {
      log: lines.map((line) => JSON.parse(line) as SessionMessage),
      inline: now.messages,
      count: now.messages_log.count,
      bytes: now.messages_log.bytes,
    };
  };
  return { logPath, disk };
}

const close = async (id: string): Promise<void> => {
  await writeSessionRecordAtBoundaryWithLifecycle(await resolveSessionRecord(id), {
    messageWrite: "adopt",
  });
};

async function stderrOf(run: () => Promise<unknown>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr);
  let captured = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    captured += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stderr.write = original;
  }
  return captured;
}

async function withCompaction(run: () => Promise<void>): Promise<void> {
  const previous = process.env.ACPX_MESSAGES_LOG_COMPACT_BYTES;
  process.env.ACPX_MESSAGES_LOG_COMPACT_BYTES = "1";
  try {
    await run();
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_MESSAGES_LOG_COMPACT_BYTES;
    } else {
      process.env.ACPX_MESSAGES_LOG_COMPACT_BYTES = previous;
    }
  }
}

/** After a close: everything in the log, once, in this order, nothing inline, the pointer at the end. */
async function assertClosed(
  stored: Awaited<ReturnType<typeof store>>,
  expected: readonly SessionMessage[],
): Promise<void> {
  const disk = await stored.disk();
  assert.deepEqual(disk.log, expected);
  assert.deepEqual(disk.inline, []);
  assert.equal(disk.count, expected.length);
  assert.equal(disk.bytes, (await fs.stat(stored.logPath)).size);
}

for (const ahead of [0, 1, 2, 3]) {
  test(`a log ${ahead} foreign entries ahead: the unfinished turn survives the load and the close, behind them`, async () => {
    await withTempHome("acpx-keep-turn-", async (homeDir) => {
      const foreign = Array.from({ length: ahead }, (_, index) => user(`later-${index}`));
      const id = `ahead-${ahead}`;
      const stored = await store(homeDir, id, TURN, foreign);
      const expected = [...BASE, ...foreign, ...TURN];
      const warned = await stderrOf(async () => {
        assert.deepEqual((await resolveSessionRecord(id)).messages, expected);
        await close(id);
      });
      await assertClosed(stored, expected);
      assert.deepEqual((await resolveSessionRecord(id)).messages, expected);
      assert.equal(warned, "", "a foreign entry is no doubt");
    });
  });
}

test("the archived reader keeps the turn as the file reader does", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const { logPath } = await store(homeDir, "archived", TURN, [user("later-0"), user("later-1")]);
    const bytes = Buffer.byteLength(BASE.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    const load = () => ({
      ...makeSessionRecord({
        acpxRecordId: "archived",
        acpSessionId: "archived",
        agentCommand: "agent",
        cwd: "/tmp",
        messages: structuredClone(TURN),
      }),
      messagesLog: { v: 1 as const, count: BASE.length, base_index: 0, bytes },
    });
    const file = await hydrateSessionMessagesFromLog(load(), logPath);
    const memory = await hydrateSessionMessagesFromBuffer(load(), await fs.readFile(logPath));
    assert.deepEqual(file.messages, [...BASE, user("later-0"), user("later-1"), ...TURN]);
    assert.deepEqual(memory.messages, file.messages);
  });
});

test("a crash between the append and the record write: the same entries stand once", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const stored = await store(homeDir, "crash", TURN, TURN);
    assert.deepEqual((await resolveSessionRecord("crash")).messages, [...BASE, ...TURN]);
    await close("crash");
    await assertClosed(stored, [...BASE, ...TURN]);
  });
});

test("the log holds the finished turn, the record an earlier checkpoint: the finished one stands once, also behind a foreign entry", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const checkpoint = [
      user("u-turn"),
      toolTurn("read", [{ id: "toolu_1", done: false, output: "half" }], "uuid-early"),
    ];
    const finished = [
      user("u-turn"),
      toolTurn(
        "read",
        [
          { id: "toolu_1", output: "another, whole result", input: { file: "a" } },
          { id: "toolu_2", output: "b" },
        ],
        "uuid-late",
      ),
    ];
    for (const [id, foreign] of [
      ["finished", []],
      ["finished-foreign", [agent("a notice", { synthetic: true })]],
    ] as const) {
      const stored = await store(homeDir, id, checkpoint, [...foreign, ...finished]);
      const expected = [...BASE, ...foreign, ...finished];
      assert.deepEqual((await resolveSessionRecord(id)).messages, expected);
      await close(id);
      await assertClosed(stored, expected);
    }
  });
});

test("an inline entry that goes further than the logged one is kept, with one warning line", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const shorter = toolTurn("read", [{ id: "toolu_1", output: "one" }]);
    const longer = toolTurn("read", [
      { id: "toolu_1", output: "one" },
      { id: "toolu_2", output: "two" },
    ]);
    const stored = await store(homeDir, "further", [longer], [shorter]);
    const warned = await stderrOf(async () => {
      await resolveSessionRecord("further");
      await close("further");
    });
    await assertClosed(stored, [...BASE, shorter, longer]);
    assert.equal(warned.match(/may also be in its messages log/g)?.length, 1);
  });
});

test("the turn after a crash: the unfinished turn stands once, in the log and not inline as well", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const foreign = [user("later-0"), user("later-1")];
    for (const [id, past] of [
      ["next-plain", []],
      ["next-ahead", foreign],
    ] as const) {
      const stored = await store(homeDir, id, TURN, past);
      // As the queue owner starts a turn: on a clone of the loaded conversation, logged through the prompt.
      const record = await resolveSessionRecord(id);
      record.messages = cloneSessionConversation(record).messages;
      const prompt = user("u-next");
      record.messages.push(prompt);
      await writeSessionRecordAtBoundary(record, { logThrough: prompt });
      record.messages.push(agent("the next reply"));
      await writeSessionRecordAtBoundary(record);
      const expected = [...BASE, ...past, ...TURN, prompt, agent("the next reply")];
      assert.deepEqual((await resolveSessionRecord(id)).messages, expected);
      await close(id);
      await assertClosed(stored, expected);
    }
  });
});

test("an outside writer's notice on a log that is ahead leaves the unfinished turn inline", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const foreign = [user("later-0"), user("later-1")];
    const stored = await store(homeDir, "notice", TURN, foreign);
    const outside = await resolveSessionRecord("notice");
    outside.messages.push(agent("a notice"));
    await writeSessionRecordAtBoundary(outside);
    const disk = await stored.disk();
    assert.deepEqual(disk.log, [...BASE, ...foreign, agent("a notice")]);
    assert.deepEqual(disk.inline, TURN);
    await close("notice");
    await assertClosed(stored, [...BASE, ...foreign, agent("a notice"), ...TURN]);
  });
});

test("a compaction in a write with nothing to append keeps the entries past the pointer", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const crash = await store(homeDir, "compact-crash", [agent("fin")], [agent("final text")]);
    const outside = await store(homeDir, "compact-outside", [], [user("later-0")]);
    await withCompaction(async () => {
      await close("compact-crash");
      await writeSessionRecordAtBoundary(await resolveSessionRecord("compact-outside"));
    });
    await assertClosed(crash, [...BASE, agent("final text")]);
    await assertClosed(outside, [...BASE, user("later-0")]);
  });
});

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function cli(homeDir: string, args: string[]): Promise<void> {
  await promisify(execFile)(process.execPath, [CLI_PATH, ...args], {
    cwd: homeDir,
    env: { ...process.env, HOME: homeDir },
    timeout: 60_000,
  });
}

test("a whole life: a turn, a death in the next, foreign entries, a new turn, a compaction, a real close and reopen: each entry once, in order", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const id = "f67f8d57-0000-4000-8000-000000000001";
    const stored = await store(homeDir, id, [], []);
    // The turn that dies: checkpointed inline, never logged.
    const dying = await resolveSessionRecord(id);
    dying.messages.push(...structuredClone(TURN));
    await writeSessionRecord(dying);
    assert.deepEqual((await stored.disk()).inline, TURN);
    const foreign = [user("later-0"), user("later-1")];
    await fs.appendFile(
      stored.logPath,
      foreign.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
    );
    assert.deepEqual((await resolveSessionRecord(id)).messages, [...BASE, ...foreign, ...TURN]);

    const next = [user("u-next"), agent("the next reply")];
    const expected = [...BASE, ...foreign, ...TURN, ...next];
    await withCompaction(async () => {
      const owner = await resolveSessionRecord(id);
      owner.messages = cloneSessionConversation(owner).messages;
      owner.messages.push(next[0]);
      await writeSessionRecordAtBoundary(owner, { logThrough: next[0] });
      owner.messages.push(next[1]);
      await writeSessionRecordAtBoundary(owner);
      await assertClosed(stored, expected);
      await cli(homeDir, ["sessions", "close", "--session-id", id]);
      await assertClosed(stored, expected);
      await cli(homeDir, ["sessions", "reopen", id]);
    });
    await assertClosed(stored, expected);
    assert.deepEqual((await resolveSessionRecord(id)).messages, expected);
  });
});

test("a compaction in the close keeps foreign entries and the unfinished turn", async () => {
  await withTempHome("acpx-keep-turn-", async (homeDir) => {
    const foreign = [user("later-0"), user("later-1")];
    const ahead = await store(homeDir, "compact-ahead", TURN, foreign);
    await withCompaction(async () => await close("compact-ahead"));
    await assertClosed(ahead, [...BASE, ...foreign, ...TURN]);
  });
});

test("the comparison: what is the same entry, what is not, and what is a doubt", () => {
  const result = (output: unknown, done = true) => toolTurn("t", [{ id: "toolu_1", output, done }]);
  const rows: Array<[string, SessionMessage[], SessionMessage[], SessionMessage[], number]> = [
    // name, inline, logged past the pointer, kept, doubtful
    [
      "the same short message sent twice",
      [user("2", "ok")],
      [user("1", "ok")],
      [user("2", "ok")],
      0,
    ],
    ["one id, other content", [user("1", "b")], [user("1", "a")], [user("1", "b")], 1],
    ["a user entry is found at any place", [user("1")], [user("x"), user("1")], [], 0],
    ["users without an id: by place", [user("", "ok")], [user("", "ok")], [], 0],
    ["the same, elsewhere", [user("", "ok")], [user("x"), user("", "ok")], [user("", "ok")], 1],
    ["a text at the same place", [agent("par")], [agent("partial")], [], 0],
    ["an equal text elsewhere", [agent("ok")], [user("x"), agent("ok")], [agent("ok")], 1],
    [
      "behind a pair that matched",
      [user("1"), agent("o")],
      [user("x"), user("1"), agent("ok")],
      [],
      0,
    ],
    ["another text", [agent("mine")], [agent("theirs")], [agent("mine")], 0],
    [
      "a notice is no later version",
      [agent("⚠")],
      [agent("⚠ x", { synthetic: true })],
      [agent("⚠")],
      0,
    ],
    [
      "one logged entry covers one inline entry",
      [agent("a"), agent("a")],
      [agent("a")],
      [agent("a")],
      0,
    ],
    ["Resume at the same place", ["Resume"], ["Resume"], [], 0],
    ["Resume elsewhere", ["Resume"], [user("x"), "Resume"], ["Resume"], 1],
    [
      "an equal uuid",
      [agent("o", { claude_uuid: "c" })],
      [user("x"), agent("ok", { claude_uuid: "c" })],
      [],
      0,
    ],
    ["a result that goes on", [result("on")], [result("one")], [], 0],
    ["a call that got its result", [result(undefined, false)], [result("r")], [], 0],
    ["two finished, other results", [result("one")], [result("two")], [result("one")], 1],
    ["the inline call is the finished one", [result("r")], [result("", false)], [result("r")], 1],
  ];
  for (const [name, inline, logged, kept, doubtful] of rows) {
    assert.deepEqual(inlineEntriesNotLogged(inline, logged), { kept, doubtful }, name);
  }
});
