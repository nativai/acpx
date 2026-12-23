// Brick 40fcb96b, rows of the independent tester. The repair split the shared session lookup into "find the record" and
// "load its conversation". These rows hold what the split must keep, and the one behaviour it changed on purpose:
//   - the full lookup returns the WHOLE conversation on every leg (id, ACP id, suffix, archive plain and compressed);
//   - `seats list` survives a holder whose LOG cannot be read, and still fails on one whose RECORD cannot be read;
//   - `seats close` decides by the holder's record, also when the index claims "closed", and never closes a seat whose
//     holder it could not load.
// Faults are a DIRECTORY at the file's path (EISDIR), which holds for root too.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { Command } from "commander";
import type { ResolvedAcpxConfig } from "../src/cli/config.js";
import { registerSeatsCommand } from "../src/cli/seats-command.js";
import { SessionLookupError } from "../src/errors.js";
import { encodeArchiveZst, zstNameFor } from "../src/session/archive/compressed.js";
import { sessionArchiveDirFor } from "../src/session/archive/paths.js";
import { messagesLogFileName, messagesLogPath } from "../src/session/messages-log.js";
import {
  isArchivedRecord,
  rebuildSessionIndex,
  resolveSessionRecord,
  serializeSessionRecordForDisk,
  sessionBaseDir,
} from "../src/session/persistence.js";
import { sessionIndexPath } from "../src/session/persistence/index.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";
import { settledSeatStoreFileIn } from "./seat-store-fixture.js";

const holder = (n: number): string => `40fcb96b-0000-4000-8000-${String(n).padStart(12, "0")}`;
const seat = (n: number): string => `5ea70000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A record with `texts.length - 1` messages in its log and the last one inline, as after a turn. */
async function writeRecord(
  dir: string,
  n: number,
  texts: readonly string[],
  options: { closed?: boolean; compressed?: boolean } = {},
): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const id = holder(n);
  const messages = texts.map((Text) => ({ Agent: { content: [{ Text }], tool_results: {} } }));
  const log = messages
    .slice(0, -1)
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}-x${n}`,
    agentCommand: "agent",
    cwd: dir,
    closed: options.closed ?? false,
  });
  await fs.writeFile(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      ...serializeSessionRecordForDisk(record),
      messages: messages.slice(-1),
      messages_log: { v: 1, count: texts.length - 1, base_index: 0, bytes: Buffer.byteLength(log) },
    }),
  );
  if (options.compressed) {
    await fs.writeFile(
      path.join(dir, zstNameFor(messagesLogFileName(id))),
      encodeArchiveZst(Buffer.from(log)),
    );
  } else {
    await fs.writeFile(messagesLogPath(dir, id), log);
  }
}

async function writeSeats(holders: readonly number[]): Promise<string> {
  const file = settledSeatStoreFileIn(sessionBaseDir());
  const rows = holders.map((n) => ({
    seat_id: seat(n),
    created_at: "2026-12-23T00:00:00.000Z",
    active_holder_id: holder(n),
    next_ordinal: 2,
    closed_at: null,
    favorite: false,
  }));
  await fs.writeFile(file, JSON.stringify(Object.fromEntries(rows.map((r) => [r.seat_id, r]))));
  return file;
}

async function makeUnreadable(file: string): Promise<void> {
  await fs.rm(file);
  await fs.mkdir(file);
}

/** Run `acpx --format json seats <args>` in-process. A lookup failure is thrown by the command, not printed. */
async function runSeats(...args: string[]): Promise<Record<string, unknown>> {
  let stdout = "";
  const exitCode = process.exitCode;
  mock.method(process.stdout, "write", (chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  try {
    const program = new Command().option("--format <format>");
    registerSeatsCommand(program, { format: "text" } as ResolvedAcpxConfig);
    await program.parseAsync(["--format", "json", "seats", ...args], { from: "user" });
  } finally {
    mock.restoreAll();
    process.exitCode = exitCode;
  }
  return JSON.parse(stdout) as Record<string, unknown>;
}

const textsOf = (messages: readonly unknown[]): string[] =>
  messages.map(
    (m) => (m as { Agent: { content: { Text: string }[] } }).Agent.content[0]?.Text ?? "",
  );

test("40fcb96b: the full lookup returns the whole conversation on every leg, and the hot record beats the archived one", async () => {
  await withTempHome("acpx-split-legs-", async () => {
    const dir = sessionBaseDir();
    const archive = sessionArchiveDirFor(dir);
    const hot = ["hot 1", "hot 2", "hot 3"];
    const cold = ["cold 1", "cold 2", "cold 3", "cold 4"];
    await writeRecord(dir, 1, hot);
    await writeRecord(archive, 1, cold, { closed: true });
    await writeRecord(archive, 2, cold, { closed: true });
    await writeRecord(archive, 3, cold, { closed: true, compressed: true });
    await rebuildSessionIndex(dir, "test seed");
    for (const [leg, operand, texts, archived] of [
      ["id", holder(1), hot, false],
      ["ACP id", `acp-${holder(1)}-x1`, hot, false],
      ["suffix", "0001-x1", hot, false],
      ["archive, plain log", holder(2), cold, true],
      ["archive, compressed log", holder(3), cold, true],
    ] as const) {
      const record = await resolveSessionRecord(operand);
      assert.deepEqual(textsOf(record.messages), texts, leg);
      assert.equal(isArchivedRecord(record), archived, leg);
    }
  });
});

test("40fcb96b: a holder whose conversation log cannot be read no longer fails the whole list — hot and archived", async () => {
  await withTempHome("acpx-split-log-", async () => {
    const dir = sessionBaseDir();
    const archive = sessionArchiveDirFor(dir);
    await writeRecord(dir, 1, ["a", "b"]);
    await writeRecord(archive, 2, ["a", "b"], { closed: true });
    await rebuildSessionIndex(dir, "test seed");
    await writeSeats([1, 2]);
    await makeUnreadable(messagesLogPath(dir, holder(1)));
    await makeUnreadable(messagesLogPath(archive, holder(2)));
    // the fault is real: the full lookup still refuses both
    await assert.rejects(resolveSessionRecord(holder(1)), SessionLookupError);
    await assert.rejects(resolveSessionRecord(holder(2)), SessionLookupError);
    const { seats } = (await runSeats("list")) as { seats: { activeHolder: unknown }[] };
    assert.deepEqual(
      seats.map((row) => row.activeHolder),
      [
        { state: "active", id: holder(1) },
        { state: "held-by-closed-session", id: holder(2) },
      ],
    );
  });
});

test("40fcb96b: a holder whose RECORD cannot be read still fails the list, naming the file — never 'record missing'", async () => {
  await withTempHome("acpx-split-record-", async () => {
    const dir = sessionBaseDir();
    await writeRecord(dir, 1, ["a", "b"]);
    await writeRecord(dir, 2, ["a", "b"]);
    await rebuildSessionIndex(dir, "test seed");
    await writeSeats([1, 2]);
    const file = path.join(dir, `${holder(2)}.json`);
    await makeUnreadable(file);
    await assert.rejects(
      runSeats("list"),
      (error: unknown) => error instanceof SessionLookupError && error.filePath === file,
    );
  });
});

test("40fcb96b: `seats close` refuses an open holder the index calls closed, and closes nothing when it cannot load the holder", async () => {
  await withTempHome("acpx-split-close-", async () => {
    const dir = sessionBaseDir();
    await writeRecord(dir, 1, ["a", "b"]);
    await writeRecord(dir, 2, ["a", "b"], { closed: true });
    await writeRecord(dir, 3, ["a", "b"], { closed: true });
    await rebuildSessionIndex(dir, "test seed");
    const indexFile = sessionIndexPath(dir);
    const index = JSON.parse(await fs.readFile(indexFile, "utf8")) as {
      entries: { closed: boolean }[];
    };
    assert.equal(index.entries.length, 3, "precondition: every holder has an entry to falsify");
    for (const entry of index.entries) {
      entry.closed = !entry.closed;
    }
    await fs.writeFile(indexFile, JSON.stringify(index));
    const store = await writeSeats([1, 2, 3]);
    await makeUnreadable(messagesLogPath(dir, holder(3)));

    const refused = await runSeats("close", seat(1));
    assert.equal(refused.code, "SEAT_HOLDER_OPEN", JSON.stringify(refused));
    await assert.rejects(runSeats("close", seat(3)), SessionLookupError);
    const closed = await runSeats("close", seat(2)); // control: a closed holder the index calls open
    assert.equal(closed.ok, true, JSON.stringify(closed));

    const rows = JSON.parse(await fs.readFile(store, "utf8")) as Record<
      string,
      { closed_at: string | null }
    >;
    assert.deepEqual(
      [1, 2, 3].map((n) => rows[seat(n)]?.closed_at === null),
      [true, false, true],
    );
  });
});
