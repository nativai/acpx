// Brick 40fcb96b: `acpx seats list` loaded every holder's record WITH its conversation, one seat after the other, and
// read the index again for each holder outside the hot folder. On devbox (4,110 seats) that took 193 s. Reading each
// record without its conversation still took an agent pod 14 to 58 s, so the list takes open/closed from the index.
//
// The rows drive the registered command in-process against one store that holds every holder state, and record each file
// read. They count reads, never time.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { Command } from "commander";
import type { ResolvedAcpxConfig } from "../src/cli/config.js";
import { registerSeatsCommand } from "../src/cli/seats-command.js";
import { sessionArchiveDirFor } from "../src/session/archive/paths.js";
import { messagesLogFileName, messagesLogPath } from "../src/session/messages-log.js";
import {
  rebuildSessionIndex,
  serializeSessionRecordForDisk,
  sessionBaseDir,
} from "../src/session/persistence.js";
import { sessionIndexPath } from "../src/session/persistence/index.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";
import { settledSeatStoreFileIn } from "./seat-store-fixture.js";

const BRICK = "40fcb96b-3705-429a-8591-03d91a5b50d3";
const uuid = (kind: string, n: number): string =>
  `${kind.repeat(8)}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const seat = (n: number): string => uuid("5", n);
const holder = (n: number): string => uuid("a", n);

/** `<dir>/<id>.json` with a one-message log beside it, so a load that hydrates has a log to read. */
async function writeRecord(
  dir: string,
  id: string,
  closed: boolean,
  acpSessionId = `acp-${id}`,
): Promise<void> {
  const line = `${JSON.stringify({ Agent: { content: [{ Text: id }], tool_results: {} } })}\n`;
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId,
    agentCommand: "agent",
    cwd: dir,
    closed,
  });
  await fs.writeFile(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      ...serializeSessionRecordForDisk(record),
      messages_log: { v: 1, count: 1, base_index: 0, bytes: Buffer.byteLength(line) },
    }),
  );
  await fs.writeFile(messagesLogPath(dir, id), line);
}

type Holder = { id: string | null; state: string };
type Row = { n: number; closed?: boolean; holder: Holder };

// Every state, and the two ways an index entry can say something else than its record.
const ROWS: readonly Row[] = [
  { n: 1, holder: { id: null, state: "vacant" } },
  { n: 2, holder: { id: holder(2), state: "active" } },
  { n: 3, holder: { id: holder(3), state: "held-by-closed-session" } },
  { n: 4, holder: { id: holder(4), state: "holder-record-missing" } },
  { n: 5, closed: true, holder: { id: holder(5), state: "held-by-closed-session" } },
  { n: 6, holder: { id: holder(6), state: "held-by-closed-session" } }, // archived
  { n: 7, holder: { id: holder(7), state: "active" } }, // archived, never closed
  { n: 8, holder: { id: "acp-of-8", state: "held-by-closed-session" } }, // found through the index
  { n: 9, holder: { id: holder(9), state: "active" } }, // the index says open, its record closed
  { n: 10, holder: { id: holder(10), state: "held-by-closed-session" } }, // the index says closed, its record open
  { n: 11, closed: true, holder: { id: holder(11), state: "holder-record-missing" } },
];

async function seedStore(): Promise<void> {
  const dir = sessionBaseDir();
  const archive = sessionArchiveDirFor(dir);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(archive, { recursive: true });
  for (const [n, closed] of [
    [2, false],
    [3, true],
    [5, true],
    [9, true],
    [10, false],
  ] as const) {
    await writeRecord(dir, holder(n), closed);
  }
  await writeRecord(dir, holder(8), true, "acp-of-8");
  await writeRecord(archive, holder(6), true);
  await writeRecord(archive, holder(7), false);
  await rebuildSessionIndex(dir, "test seed");

  const indexFile = sessionIndexPath(dir);
  const index = JSON.parse(await fs.readFile(indexFile, "utf8")) as {
    entries: { acpxRecordId: string; closed: boolean }[];
  };
  const flipped = index.entries.filter((e) => [holder(9), holder(10)].includes(e.acpxRecordId));
  assert.equal(flipped.length, 2, "precondition: both records have an index entry to falsify");
  for (const entry of flipped) {
    entry.closed = !entry.closed;
  }
  await fs.writeFile(indexFile, JSON.stringify(index));

  const seats = ROWS.map(({ n, closed, holder: { id } }) => ({
    seat_id: seat(n),
    created_at: "2026-12-23T00:00:00.000Z",
    active_holder_id: id,
    next_ordinal: 2,
    closed_at: closed ? "2026-12-23T01:00:00.000Z" : null,
    favorite: n === 2,
    ...(n === 2 ? { name: "alpha", brick_id: BRICK, brick_id_validated: true } : {}),
  }));
  await fs.writeFile(
    settledSeatStoreFileIn(dir),
    JSON.stringify(Object.fromEntries(seats.map((row) => [row.seat_id, row]))),
  );
}

type Run = { stdout: string; reads: string[] };

/** Run `acpx <args>` in-process; `reads` names every file opened, read or stat-ed through `fs`, in order. */
async function runSeats(...args: string[]): Promise<Run> {
  const reads: string[] = [];
  let stdout = "";
  for (const api of ["readFile", "open", "stat"] as const) {
    const original = fs[api] as (...a: unknown[]) => unknown;
    mock.method(fs, api, (...a: unknown[]) => {
      reads.push(path.basename(String(a[0])));
      return original(...a);
    });
  }
  mock.method(process.stdout, "write", (chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  try {
    const program = new Command().option("--format <format>");
    registerSeatsCommand(program, { format: "text" } as ResolvedAcpxConfig);
    await program.parseAsync(args, { from: "user" });
  } finally {
    mock.restoreAll();
  }
  return { stdout, reads };
}

const logsIn = (reads: readonly string[]): string[] =>
  reads.filter((name) => name.includes(messagesLogFileName("")));
const countOf = (reads: readonly string[], file: string): number =>
  reads.filter((name) => name === file).length;

function expectedJson(rows: readonly Row[]): unknown[] {
  return rows.map(({ n, closed, holder: activeHolder }) => ({
    seatId: seat(n),
    name: n === 2 ? "alpha" : null,
    brickId: n === 2 ? BRICK : null,
    brickIdValidated: n === 2 ? true : null,
    favorite: n === 2,
    closed: closed === true,
    holderCount: 0,
    activeHolder,
  }));
}

const TEXT_SUFFIX: Record<string, string> = {
  active: "",
  "held-by-closed-session": " (held by a closed session)",
  "holder-record-missing": " (holder record missing)",
};

function expectedText(rows: readonly Row[]): string {
  return rows
    .map(({ n, closed, holder: { id, state } }) => {
      const active = id === null ? "vacant" : `${id}${TEXT_SUFFIX[state]}`;
      return (
        `${seat(n)}  ${n === 2 ? "alpha" : "(unnamed)"}  brick=${n === 2 ? "40fcb96b" : "-"}  ` +
        `active=${active}  holders=0  favorite=${n === 2 ? "yes" : "no"}  ${closed ? "CLOSED" : "open"}\n`
      );
    })
    .join("");
}

test("40fcb96b: every holder state in one store, in JSON and text, unfiltered, --open and --closed", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    await seedStore();
    for (const [flags, rows] of [
      [[], ROWS],
      [["--open"], ROWS.filter((row) => !row.closed)],
      [["--closed"], ROWS.filter((row) => row.closed)],
      [["--open", "--closed"], ROWS],
    ] as const) {
      const json = await runSeats("--format", "json", "seats", "list", ...flags);
      assert.deepEqual(JSON.parse(json.stdout), {
        ok: true,
        seats: expectedJson(rows),
        malformed: [],
      });
      const text = await runSeats("seats", "list", ...flags);
      assert.equal(text.stdout, expectedText(rows));
    }
  });
});

test("40fcb96b: the list reads the index once, no conversation log, and no record of a holder the index knows", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    await seedStore();
    const { reads } = await runSeats("--format", "json", "seats", "list");
    assert.deepEqual(logsIn(reads), []);
    // Seats 4, 6, 7, 8 and 11 have no index entry under their holder's id: each of them used to read the index again.
    assert.equal(countOf(reads, "index.json"), 1);
    for (const n of [2, 3, 5, 9, 10]) {
      assert.equal(countOf(reads, `${holder(n)}.json`), 0, `holder ${n}`);
    }
    // The fallback: a holder the index does not know is looked up by its record.
    for (const n of [4, 6, 7, 11]) {
      assert.ok(countOf(reads, `${holder(n)}.json`) > 0, `holder ${n}`);
    }
  });
});

test("40fcb96b: where index and record differ, `seats show` says what the record says", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    await seedStore();
    for (const [n, state] of [
      [9, "held-by-closed-session"],
      [10, "active"],
    ] as const) {
      const { stdout } = await runSeats("--format", "json", "seats", "show", seat(n));
      const { activeHolder } = JSON.parse(stdout) as { activeHolder: Holder };
      assert.deepEqual(activeHolder, { state, id: holder(n) });
    }
  });
});

test("40fcb96b: with the index missing or broken the list is still right, by the records", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    // No entry is false any more, so seats 9 and 10 read as their records do.
    const byRecord = ROWS.map((row) =>
      row.n === 9 || row.n === 10
        ? {
            ...row,
            holder: { ...row.holder, state: row.n === 9 ? "held-by-closed-session" : "active" },
          }
        : row,
    );
    for (const damage of [
      async (file: string) => await fs.rm(file),
      async (file: string) => await fs.writeFile(file, "{broken"),
    ]) {
      await seedStore();
      await damage(sessionIndexPath(sessionBaseDir()));
      const { stdout } = await runSeats("--format", "json", "seats", "list");
      assert.deepEqual((JSON.parse(stdout) as { seats: unknown[] }).seats, expectedJson(byRecord));
    }
  });
});

test("40fcb96b: a holder whose record is broken but which the index still knows is listed from the index", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    await seedStore();
    await fs.writeFile(path.join(sessionBaseDir(), `${holder(2)}.json`), "{broken");
    const { stdout } = await runSeats("--format", "json", "seats", "list");
    assert.deepEqual((JSON.parse(stdout) as { seats: unknown[] }).seats, expectedJson(ROWS));
  });
});

test("40fcb96b control: the counter sees a record, a hydrated log and a second index read (`seats show` does all three)", async () => {
  await withTempHome("acpx-seats-list-", async () => {
    await seedStore();
    const hot = await runSeats("--format", "json", "seats", "show", seat(2));
    assert.ok(countOf(hot.reads, `${holder(2)}.json`) > 0);
    assert.ok(logsIn(hot.reads).includes(messagesLogFileName(holder(2))));
    const archived = await runSeats("--format", "json", "seats", "show", seat(6));
    assert.ok(countOf(archived.reads, "index.json") > 1);
    assert.ok(logsIn(archived.reads).length > 0, "the archived holder's log");
  });
});
