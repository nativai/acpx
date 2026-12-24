import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  compactMessagesLog,
  hydrateSessionMessagesFromBuffer,
  hydrateSessionMessagesFromLog,
  messagesLogPath,
  readMessagesLogEntries,
} from "../src/session/messages-log.js";
import { resolveSessionRecord, writeSessionRecordAtBoundary } from "../src/session/persistence.js";
import type { SessionMessage, SessionRecord } from "../src/types.js";
import { makeSessionRecord, sessionFilePath, withTempHome } from "./runtime-test-helpers.js";

// brick a1f604df — one turn is ONE line of the messages log, and a turn whose sub-agents read page images is a line of
// tens of MB. The backward readers used to join everything read of the line again for every 64 KB chunk (quadratic), so
// `sessions close`, which loads the log six times, ran past the 60 s its caller waits.

const CHUNK = 64 * 1024;
const MB = 1024 * 1024;

function text(value: string): SessionMessage {
  return { Agent: { content: [{ Text: value }], tool_results: {} } };
}

/** An agent turn of the reported shape: each tool result carries one image as a base64 field. */
function imageTurn(images: number, bytesPerImage: number): SessionMessage {
  const ids = Array.from({ length: images }, (_, index) => `toolu_${index}`);
  return {
    Agent: {
      content: ids.map((id) => ({
        ToolUse: { id, name: "Read", raw_input: "{}", input: {}, is_input_complete: true },
      })),
      tool_results: Object.fromEntries(
        ids.map((id, index) => [
          id,
          {
            tool_use_id: id,
            tool_name: "Read",
            is_error: false,
            content: { Text: "image" },
            output: [
              {
                type: "image",
                source: { type: "base64", data: String(index % 10).repeat(bytesPerImage) },
              },
            ],
          },
        ]),
      ),
    },
  };
}

function record(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    ...makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: id,
      agentCommand: "agent",
      cwd: "/tmp",
    }),
    ...overrides,
  };
}

async function writeLog(
  homeDir: string,
  id: string,
  lines: string[],
): Promise<{ logPath: string; loaded: SessionRecord }> {
  const logPath = messagesLogPath(path.join(homeDir, ".acpx", "sessions"), id);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const payload = lines.map((line) => `${line}\n`).join("");
  await fs.writeFile(logPath, payload);
  const loaded = record(id, {
    messagesLog: { v: 1, count: lines.length, base_index: 0, bytes: Buffer.byteLength(payload) },
  });
  return { logPath, loaded };
}

/** The bytes `Buffer.concat` copies while `run` runs. */
async function bytesJoined(run: () => Promise<unknown>): Promise<number> {
  const real = Buffer.concat;
  let joined = 0;
  Buffer.concat = ((list: readonly Uint8Array[], total?: number) => {
    const result = real(list, total);
    joined += result.length;
    return result;
  }) as typeof Buffer.concat;
  try {
    await run();
  } finally {
    Buffer.concat = real;
  }
  return joined;
}

/** Bytes joined by one load and by one compaction of a log that is one line of `size` bytes. */
async function joinedFor(
  homeDir: string,
  size: number,
): Promise<{ load: number; compact: number }> {
  const { logPath, loaded } = await writeLog(homeDir, `grow-${size}`, [
    JSON.stringify(text("x".repeat(size))),
  ]);
  const load = await bytesJoined(() => hydrateSessionMessagesFromLog(loaded, logPath));
  const compact = await bytesJoined(() => compactMessagesLog(loaded, logPath, 1));
  return { load, compact };
}

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("loading a log joins a long line once, not once per chunk", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const line = JSON.stringify(text("x".repeat(8 * MB)));
    const { logPath, loaded } = await writeLog(homeDir, "long-load", [line]);
    const joined = await bytesJoined(() => hydrateSessionMessagesFromLog(loaded, logPath));
    assert.equal(loaded.messages.length, 1);
    // One join of the line and one of its start; per chunk it was 64 times the line.
    assert.ok(joined <= 3 * line.length, `joined ${joined} bytes for a line of ${line.length}`);
  });
});

test("compacting a log joins a long line once, not once per chunk", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const line = JSON.stringify(text("x".repeat(8 * MB)));
    const { logPath, loaded } = await writeLog(homeDir, "long-compact", [line]);
    const before = await fs.readFile(logPath);
    let compacted = false;
    const joined = await bytesJoined(async () => {
      compacted = await compactMessagesLog(loaded, logPath, 1);
    });
    assert.equal(compacted, true);
    assert.ok(before.equals(await fs.readFile(logPath)), "the kept line is byte-identical");
    // The line, and the payload written back.
    assert.ok(joined <= 4 * line.length, `joined ${joined} bytes for a line of ${line.length}`);
  });
});

test("the bytes joined grow in proportion to the line, in the load and in the compaction", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const small = await joinedFor(homeDir, 2 * MB);
    const large = await joinedFor(homeDir, 8 * MB);
    // Four times the line: four times the bytes. Joined per chunk it was sixteen times.
    for (const loop of ["load", "compact"] as const) {
      const factor = large[loop] / small[loop];
      assert.ok(factor > 3 && factor < 5, `${loop}: factor ${factor.toFixed(1)}`);
    }
  });
});

test("both backward readers find the same entries as the forward reader, wherever the chunk borders fall", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const empty = JSON.stringify(text("")).length;
    // Lines (with their newline) that end on, just before and just after a chunk border; two-byte characters across it.
    const sizes = [1, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK, 3 * CHUNK + 7, 40, 5 * CHUNK - 1, 2];
    const lines = sizes.map((size, index) =>
      JSON.stringify(
        text(index % 2 === 0 ? "a".repeat(Math.max(0, size - empty - 1)) : "ä".repeat(size / 2)),
      ),
    );
    for (let skip = 0; skip < lines.length; skip += 1) {
      const used = lines.slice(skip);
      const { logPath, loaded } = await writeLog(homeDir, `borders-${skip}`, used);
      const forward = await readMessagesLogEntries(logPath, loaded.messagesLog?.bytes ?? 0);
      assert.equal(forward.messages.length, used.length);
      await hydrateSessionMessagesFromLog(loaded, logPath);
      assert.deepEqual(loaded.messages, forward.messages, `load, first line ${skip}`);
      const before = await fs.readFile(logPath);
      await compactMessagesLog(loaded, logPath, 1);
      assert.ok(before.equals(await fs.readFile(logPath)), `compaction, first line ${skip}`);
    }
  });
});

/** Loads the log file and, as the reference, the same bytes through the in-memory reader, which has no chunks. */
async function loadBoth(
  logPath: string,
  state: { count: number; bytes: number },
): Promise<{ file: SessionMessage[]; memory: SessionMessage[] }> {
  const messagesLog = { v: 1 as const, base_index: 0, ...state };
  const file = record("ref", { messagesLog: { ...messagesLog } });
  const memory = record("ref", { messagesLog: { ...messagesLog } });
  const bytes = await fs.readFile(logPath);
  await hydrateSessionMessagesFromLog(file, logPath);
  await hydrateSessionMessagesFromBuffer(memory, bytes);
  return { file: file.messages, memory: memory.messages };
}

async function rawLog(homeDir: string, name: string, payload: string | Buffer): Promise<string> {
  const logPath = path.join(homeDir, `${name}.messages.ndjson`);
  await fs.writeFile(logPath, payload);
  return logPath;
}

const LONG = "x".repeat(3 * CHUNK + 11);
const row = (value: string): string => JSON.stringify(text(value));

test("a character of several bytes cut by a chunk border is read whole", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    for (const char of ["ä", "€", "😀"]) {
      let cuts = 0;
      for (let shift = 0; shift < 4; shift += 1) {
        const message = text(`${char.repeat(CHUNK)}${"a".repeat(shift)}`);
        const payload = Buffer.from(`${JSON.stringify(message)}\n`);
        cuts += (payload[payload.length - CHUNK] & 0xc0) === 0x80 ? 1 : 0;
        const logPath = await rawLog(homeDir, "utf8", payload);
        const { file } = await loadBoth(logPath, { count: 1, bytes: payload.length });
        assert.deepEqual(file, [message]);
      }
      assert.ok(cuts > 0, `the border cuts ${char} in at least one of the shifts`);
    }
  });
});

test("an empty line, a broken line in the middle and a missing last newline: every whole entry is read, in order", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const broken = `{"Agent":${"y".repeat(2 * CHUNK)}`;
    const cases: Array<[string, string, string[]]> = [
      ["empty line", `${row(LONG)}\n\n${row("b")}\n`, [LONG, "b"]],
      ["empty first line", `\n${row(LONG)}\n${row("b")}\n`, [LONG, "b"]],
      ["broken line", `${row("a")}\n${broken}\n${row(LONG)}\n`, ["a", LONG]],
      ["no last newline", `${row("a")}\n${row(LONG)}`, ["a", LONG]],
      ["one line, no newline", row(LONG), [LONG]],
    ];
    for (const [name, payload, expected] of cases) {
      const logPath = await rawLog(homeDir, "odd", payload);
      const state = { count: 3, bytes: Buffer.byteLength(payload) };
      const { file, memory } = await loadBoth(logPath, state);
      assert.deepEqual(file, expected.map(text), name);
      assert.deepEqual(file, memory, name);
    }
  });
});

test("a log cut short of its watermark: the lines that are there are read, the torn one is not", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const whole = `${row("a")}\n${row(LONG)}\n${row(LONG)}\n`;
    const logPath = await rawLog(homeDir, "cut", whole.slice(0, whole.length - CHUNK));
    const { file, memory } = await loadBoth(logPath, { count: 3, bytes: whole.length });
    assert.deepEqual(file, ["a", LONG].map(text));
    assert.deepEqual(file, memory);
  });
});

test("a log that grows between its measurement and its reading gives the entries of the measurement", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const payload = `${row("a")}\n${row(LONG)}\n`;
    const logPath = await rawLog(homeDir, "grows", payload);
    const loaded = record("grows", {
      messagesLog: { v: 1, count: 2, base_index: 0, bytes: payload.length },
    });
    const realOpen = fs.open;
    let grown = 0;
    fs.open = (async (...args: Parameters<typeof realOpen>) => {
      if (args[0] === logPath) {
        grown += 1;
        await fs.appendFile(logPath, `${row("late")}\n`);
      }
      return await realOpen(...args);
    }) as typeof fs.open;
    try {
      await hydrateSessionMessagesFromLog(loaded, logPath);
    } finally {
      fs.open = realOpen;
    }
    assert.equal(grown, 1, "the log grew before the reader opened it");
    assert.deepEqual(loaded.messages, ["a", LONG].map(text));
    // The next load, with the old watermark, adopts the late line.
    const { file } = await loadBoth(logPath, { count: 2, bytes: payload.length });
    assert.deepEqual(file, ["a", LONG, "late"].map(text));
  });
});

test("the limits of the tail: the last 200 entries, and never a byte past the watermark", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    // Long lines stand at both sides of the 200th entry from the end.
    const values = Array.from({ length: 230 }, (_, i) =>
      i >= 28 && i <= 32 ? `${i}${LONG}` : `${i}`,
    );
    const payload = values.map((value) => `${row(value)}\n`).join("");
    const logPath = await rawLog(homeDir, "limits", payload);
    const { file, memory } = await loadBoth(logPath, { count: 230, bytes: payload.length });
    assert.deepEqual(file, values.slice(30).map(text));
    assert.deepEqual(file, memory);

    // An incomplete line past the watermark is not read.
    await fs.appendFile(logPath, row(LONG).slice(0, 2 * CHUNK));
    const torn = await loadBoth(logPath, { count: 230, bytes: payload.length });
    assert.deepEqual(torn.file, values.slice(30).map(text));

    const loaded = record("limits", {
      messagesLog: { v: 1, count: 230, base_index: 0, bytes: payload.length },
    });
    await compactMessagesLog(loaded, logPath, 1);
    const kept = values
      .slice(30)
      .map((value) => `${row(value)}\n`)
      .join("");
    assert.equal(await fs.readFile(logPath, "utf8"), kept);
    assert.deepEqual(loaded.messagesLog, { v: 1, count: 200, base_index: 30, bytes: kept.length });
  });
});

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/** The time atrium gives the acpx it starts for a caller in an agent pod (`PASS_THROUGH_DEADLINE_MS`). */
const DEADLINE_MS = 60_000;

async function runCli(
  args: string[],
  homeDir: string,
): Promise<{ code: number | null; err: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, HOME: homeDir },
      cwd: homeDir,
      stdio: ["ignore", "ignore", "pipe"],
      timeout: DEADLINE_MS,
      killSignal: "SIGKILL",
    });
    let err = "";
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, err }));
  });
}

test("`sessions close` of the reported shape (a 55 MB turn) ends within the caller's deadline, and the conversation is whole after a reopen", async () => {
  await withTempHome("acpx-long-line-", async (homeDir) => {
    const id = "a1f604df-0000-4000-8000-000000000001";
    const messages: SessionMessage[] = [
      { User: { id: "u1", content: [{ Text: "read the pages" }] } },
      imageTurn(253, 217_000),
      { User: { id: "u2", content: [{ Text: "and the rest" }] } },
      imageTurn(20, 217_000),
    ];
    const expected = digest(messages);
    await writeSessionRecordAtBoundary(record(id, { messages }));
    const logPath = messagesLogPath(path.join(homeDir, ".acpx", "sessions"), id);
    assert.ok((await fs.stat(logPath)).size > 55 * MB);

    const closed = await runCli(["sessions", "close", "--session-id", id], homeDir);
    assert.equal(closed.code, 0, closed.err);
    const onDisk = async () =>
      JSON.parse(await fs.readFile(sessionFilePath(homeDir, id), "utf8")) as { closed?: boolean };
    assert.equal((await onDisk()).closed, true);

    const reopened = await runCli(["sessions", "reopen", id], homeDir);
    assert.equal(reopened.code, 0, reopened.err);
    assert.equal((await onDisk()).closed, false);
    assert.equal(digest((await resolveSessionRecord(id)).messages), expected);
  });
});
