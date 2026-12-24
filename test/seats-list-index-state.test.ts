// Brick 40fcb96b step 2, rows of the independent tester. `seats list` takes open/closed from the session index. Held here:
//   - a holder whose record is there but cannot be READ (EACCES) keeps its index entry and is listed from it, while
//     `seats show` and `seats close` still fail on the record and close nothing;
// The fault is injected at `fs.readFile`, so the index keeps its entry and the row holds for root too.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { Command } from "commander";
import type { ResolvedAcpxConfig } from "../src/cli/config.js";
import { registerSeatsCommand } from "../src/cli/seats-command.js";
import { SessionLookupError } from "../src/errors.js";
import {
  rebuildSessionIndex,
  serializeSessionRecordForDisk,
  sessionBaseDir,
} from "../src/session/persistence.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";
import { settledSeatStoreFileIn } from "./seat-store-fixture.js";

const holder = (n: number): string => `40fcb96b-0002-4000-8000-${String(n).padStart(12, "0")}`;
const seat = (n: number): string => `5ea70000-0002-4000-8000-${String(n).padStart(12, "0")}`;

async function writeRecord(dir: string, n: number, closed: boolean, file?: string): Promise<void> {
  const id = holder(n);
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}`,
    agentCommand: "agent",
    cwd: dir,
    closed,
  });
  await fs.writeFile(
    path.join(dir, file ?? `${id}.json`),
    JSON.stringify(serializeSessionRecordForDisk(record)),
  );
}

async function writeSeats(holders: readonly number[]): Promise<string> {
  const file = settledSeatStoreFileIn(sessionBaseDir());
  const rows = holders.map((n) => ({
    seat_id: seat(n),
    created_at: "2026-12-24T00:00:00.000Z",
    active_holder_id: holder(n),
    next_ordinal: 2,
    closed_at: null,
    favorite: false,
  }));
  await fs.writeFile(file, JSON.stringify(Object.fromEntries(rows.map((r) => [r.seat_id, r]))));
  return file;
}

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
    (process.stdout.write as unknown as { mock: { restore: () => void } }).mock.restore();
    process.exitCode = exitCode;
  }
  return JSON.parse(stdout) as Record<string, unknown>;
}

const holdersOf = (listed: Record<string, unknown>): unknown[] =>
  (listed.seats as { activeHolder: unknown }[]).map((row) => row.activeHolder);

test("40fcb96b: a holder record that cannot be read, index entry intact: listed from the index; show and close still fail on it", async () => {
  await withTempHome("acpx-index-eacces-", async () => {
    const dir = sessionBaseDir();
    await fs.mkdir(dir, { recursive: true });
    await writeRecord(dir, 1, false);
    await writeRecord(dir, 2, true);
    await rebuildSessionIndex(dir, "test seed");
    const store = await writeSeats([1, 2]);
    const before = await fs.readFile(store, "utf8");
    const denied = new Set([`${holder(1)}.json`, `${holder(2)}.json`]);
    const readFile = fs.readFile.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const fault = mock.method(fs, "readFile", async (...a: unknown[]) => {
      if (denied.has(path.basename(String(a[0])))) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return await readFile(...a);
    });
    try {
      assert.deepEqual(holdersOf(await runSeats("list")), [
        { state: "active", id: holder(1) },
        { state: "held-by-closed-session", id: holder(2) },
      ]);
      for (const n of [1, 2]) {
        await assert.rejects(runSeats("show", seat(n)), SessionLookupError, `show ${n}`);
        await assert.rejects(runSeats("close", seat(n)), SessionLookupError, `close ${n}`);
      }
    } finally {
      fault.mock.restore();
    }
    assert.equal(await fs.readFile(store, "utf8"), before, "nothing was closed");
  });
});

// ⚠️ RED ON 49f5755a. A second file in `sessions/` holding the same record id (a copy left by hand) gives the index two
// entries for one id; the list takes the LAST one, whatever file it came from. The base read `<id>.json`.
test("40fcb96b: a second file with the same record id does not decide a holder's state", async () => {
  await withTempHome("acpx-index-copy-", async () => {
    const dir = sessionBaseDir();
    await fs.mkdir(dir, { recursive: true });
    await writeRecord(dir, 1, false);
    await writeRecord(dir, 1, true, "zz-copy.json");
    await rebuildSessionIndex(dir, "test seed");
    await writeSeats([1]);
    assert.deepEqual(holdersOf(await runSeats("list")), [{ state: "active", id: holder(1) }]);
  });
});
