import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  compactMessagesLog,
  hydrateSessionMessagesFromBuffer,
  hydrateSessionMessagesFromLog,
} from "../src/session/messages-log.js";
import type { SessionMessage, SessionRecord } from "../src/types.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";

// brick a1f604df — the backward readers take a log apart in 64 KB chunks counted from the watermark. These rows put
// what the chunking can get wrong exactly on a border, and compare with the in-memory reader, which has no chunks.

const CHUNK = 64 * 1024;

function user(id: string, size = 0): SessionMessage {
  return { User: { id, content: [{ Text: "x".repeat(size) }] } };
}

/** A line of exactly `bytes` bytes, without its newline. */
function line(id: string, bytes: number): string {
  return JSON.stringify(user(id, bytes - JSON.stringify(user(id)).length));
}

function record(bytes: number, count: number): SessionRecord {
  return {
    ...makeSessionRecord({
      acpxRecordId: "borders",
      acpSessionId: "borders",
      agentCommand: "agent",
      cwd: "/tmp",
    }),
    messagesLog: { v: 1, count, base_index: 0, bytes },
  };
}

test("runs of newlines on a chunk border, and a watermark inside a line: the chunked readers agree with the unchunked one", async () => {
  await withTempHome("acpx-borders-", async (homeDir) => {
    const logPath = path.join(homeDir, "log.ndjson");
    let cases = 0;
    for (const chunks of [1, 2, 3]) {
      for (let offset = -4; offset <= 3; offset += 1) {
        for (let newlines = 1; newlines <= 4; newlines += 1) {
          // The run of newlines ends `chunks * CHUNK + offset` bytes before the end of the file.
          const tail = `${line("c", chunks * CHUNK + offset - 1)}\n`;
          const log = Buffer.from(
            `${line("a", 90)}\n${line("b", CHUNK + 40)}${"\n".repeat(newlines)}${tail}`,
          );
          await fs.writeFile(logPath, log);
          // The whole file, a watermark before the last newline, and one inside the last line.
          for (const watermark of [log.length, log.length - 1, log.length - 100]) {
            const name = `chunks ${chunks} offset ${offset} newlines ${newlines} watermark ${watermark}`;
            const file = record(watermark, 3);
            const memory = record(watermark, 3);
            // Only the bytes up to the watermark, so that no line past it is adopted.
            await fs.writeFile(logPath, log.subarray(0, watermark));
            await hydrateSessionMessagesFromLog(file, logPath);
            await hydrateSessionMessagesFromBuffer(memory, log.subarray(0, watermark));
            assert.deepEqual(file.messages, memory.messages, name);
            assert.equal(file.messages.length, watermark === log.length - 100 ? 2 : 3, name);

            const compacted = record(watermark, 3);
            assert.equal(await compactMessagesLog(compacted, logPath, 1), true, name);
            const kept = file.messages.map((entry) => `${JSON.stringify(entry)}\n`).join("");
            assert.equal(await fs.readFile(logPath, "utf8"), kept, name);
            assert.equal(compacted.messagesLog?.count, file.messages.length, name);
            cases += 1;
          }
        }
      }
    }
    assert.equal(cases, 288);
  });
});

test("a log replaced by a compaction, or appended to, in the middle of a load gives the conversation the load began with", async () => {
  await withTempHome("acpx-borders-", async (homeDir) => {
    const logPath = path.join(homeDir, "log.ndjson");
    const lines = [100, 3 * CHUNK + 7, 50, 2 * CHUNK, 90].map((size, i) => line(`m${i}`, size));
    const whole = lines.map((entry) => `${entry}\n`).join("");
    const expected = lines.map((entry) => JSON.parse(entry) as SessionMessage);
    const writers: Record<string, () => Promise<void>> = {
      "compaction by rename": async () => {
        await fs.writeFile(`${logPath}.tmp`, `${lines.slice(3).join("\n")}\n`);
        await fs.rename(`${logPath}.tmp`, logPath);
      },
      "append of half a line": async () => {
        await fs.appendFile(logPath, line("late", 2 * CHUNK).slice(0, CHUNK + 3));
      },
    };
    const realOpen = fs.open;
    for (const [writer, act] of Object.entries(writers)) {
      // Before each read of the load in turn; the log is several chunks, so there are several.
      let fired = 0;
      for (let at = 0; fired === at; at += 1) {
        await fs.writeFile(logPath, whole);
        let reads = 0;
        fs.open = (async (...args: Parameters<typeof realOpen>) => {
          const handle = await realOpen(...args);
          if (args[0] === logPath && args[1] === "r") {
            const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<unknown>;
            handle.read = (async (...a: unknown[]) => {
              if (reads++ === at) {
                fired += 1;
                await act();
              }
              return await read(...a);
            }) as typeof handle.read;
          }
          return handle;
        }) as typeof fs.open;
        const loaded = record(Buffer.byteLength(whole), lines.length);
        try {
          await hydrateSessionMessagesFromLog(loaded, logPath);
        } finally {
          fs.open = realOpen;
        }
        assert.deepEqual(loaded.messages, expected, `${writer} before read ${at}`);
      }
      assert.ok(fired > 3, `${writer}: the writer acted during ${fired} different reads`);
    }
  });
});
