import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildArchiveIndexEntry,
  mutateArchiveIndexShard,
  readArchiveIndexShard,
  shardPath,
} from "../src/session/archive/archive-index.js";
import { writeSessionRecord } from "../src/session/persistence.js";
import { flushPendingSessionIndexUpdates } from "../src/session/persistence/index-update-queue.js";
import { backfillSeatRow } from "../src/session/persistence/seat-store.js";
import type { SessionRecord } from "../src/types.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";

// brick 38e495f3 — test-engineer rows for two paths the implementer's
// `session-index-unknown-keys.test.ts` does not enter:
//
// 1. THE SEAT-NAME PROJECTION. Every `writeSessionIndex` re-projects each seated entry's `name` from
//    the seat store (`projectSeatNames` → `withProjectedName`), and when the name differs it REBUILDS
//    the entry (`{ ...entry }`, `delete`, `{ ...projected, name }`). The implementer's rows use
//    seat-less records, so on them `withProjectedName` returns the entry untouched and that rebuild
//    never runs. Here the entry is seated and carries a stale name, so the rebuild runs on the very
//    entry that carries the unknown keys, `__proto__` included.
// 2. A JSON `__proto__` key on an ARCHIVE shard entry. `buildArchiveIndexEntry` documents
//    "`defineProperty`, so a JSON `__proto__` key stays a key"; the shard rows did not hold it.

const SEAT = "5ea70000-0000-4000-8000-000000000001";
const SEAT_NAME = "the-seat-name";

function sessionsDir(home: string): string {
  return path.join(home, ".acpx", "sessions");
}

function indexPath(home: string): string {
  return path.join(sessionsDir(home), "index.json");
}

type RawIndex = { entries: Array<Record<string, unknown>> };

async function readRawIndex(home: string): Promise<RawIndex> {
  return JSON.parse(await fsp.readFile(indexPath(home), "utf8")) as RawIndex;
}

function rawEntry(index: RawIndex, id: string): Record<string, unknown> {
  const entry = index.entries.find((candidate) => candidate.acpxRecordId === id);
  assert.ok(entry, `index carries an entry for ${id}`);
  return entry;
}

function record(home: string, id: string, seated: boolean): SessionRecord {
  return makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}`,
    agentCommand: "node mock-agent.js",
    cwd: home,
    ...(seated ? { seatId: SEAT, holderOrdinal: 1, holderActive: true } : {}),
  });
}

test("the seat-name projection rebuilds a seated entry and keeps its unknown keys, __proto__ included", async () => {
  await withTempHome("acpx-38e495f3-te-seat-", async (home) => {
    const a = "38e495f3-te-seat-a";
    const b = "38e495f3-te-seat-b";
    await fsp.mkdir(sessionsDir(home), { recursive: true });
    await backfillSeatRow(sessionsDir(home), {
      seatId: SEAT,
      createdAt: "2026-01-01T00:00:00.000Z",
      activeHolderId: a,
      nextOrdinal: 2,
      closedAt: null,
      name: SEAT_NAME,
      brickId: undefined,
      favorite: false,
    });
    await writeSessionRecord(record(home, a, true));
    await writeSessionRecord(record(home, b, false));
    await flushPendingSessionIndexUpdates(sessionsDir(home));
    assert.equal(
      rawEntry(await readRawIndex(home), a).name,
      SEAT_NAME,
      "positive control: A's name is projected from its seat",
    );

    // A stale name (so `withProjectedName` must rebuild A) plus keys no build declares. `__proto__`
    // is spliced into the text: JSON.stringify cannot emit an own `__proto__` key from a literal.
    const index = await readRawIndex(home);
    Object.assign(rawEntry(index, a), {
      name: "STALE",
      futureString: "kept",
      futureObject: { nested: [1, "two"] },
    });
    const text = JSON.stringify(index).replace(
      `"acpxRecordId":"${a}"`,
      `"acpxRecordId":"${a}","__proto__":{"polluted":true}`,
    );
    assert.notEqual(text, JSON.stringify(index), "the __proto__ splice found its anchor");
    await fsp.writeFile(indexPath(home), `${text}\n`, "utf8");

    // A record write of B, the production path: queue flush → parse every other entry →
    // writeSessionIndex → projectSeatNames.
    const recordB = record(home, b, false);
    recordB.title = "a rewrite of B";
    await writeSessionRecord(recordB);
    await flushPendingSessionIndexUpdates(sessionsDir(home));

    const after = await readRawIndex(home);
    assert.equal(rawEntry(after, b).title, "a rewrite of B", "B's write reached index.json");
    const entryA = rawEntry(after, a);
    assert.equal(entryA.name, SEAT_NAME, "the projection REBUILT A (the stale name was replaced)");
    assert.equal(entryA.futureString, "kept");
    assert.deepEqual(entryA.futureObject, { nested: [1, "two"] });
    assert.ok(
      (await fsp.readFile(indexPath(home), "utf8")).includes('"__proto__":{"polluted":true}'),
      "the __proto__ key is written back verbatim through the rebuild",
    );
    assert.equal(
      Object.hasOwn(entryA, "polluted"),
      false,
      "no prototype was set on the way through",
    );
  });
});

test("archive: a JSON __proto__ key on a shard entry is carried as a key through a read-modify-write", async () => {
  const archiveDir = await fsp.mkdtemp(path.join(os.tmpdir(), "acpx-38e495f3-te-archive-"));
  try {
    const entry = (id: string, bytes = 100) =>
      buildArchiveIndexEntry({
        id,
        archivedAt: "2026-12-01T00:00:00.000Z",
        reason: "retention",
        wave: "w1",
        kind: "session",
        cwd: "/workspace",
        files: 1,
        bytes,
      });
    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [entry("arch-a"), entry("arch-b")] },
      "2026-12-01T00:00:00.000Z",
    );
    const file = shardPath(archiveDir, "2026-12");
    const original = await fsp.readFile(file, "utf8");
    const spliced = original.replace(
      `"id":"arch-a"`,
      `"id":"arch-a","__proto__":{"polluted":true},"constructor":"c"`,
    );
    assert.notEqual(spliced, original, "the __proto__ splice found its anchor");
    await fsp.writeFile(file, spliced, "utf8");

    const read = await readArchiveIndexShard(archiveDir, "2026-12");
    assert.equal(read.status, "ok");
    const parsedA =
      read.status === "ok" ? read.shard.entries.find((e) => e.id === "arch-a") : undefined;
    assert.ok(parsedA, "the entry is kept, not dropped");
    assert.equal(Object.getPrototypeOf(parsedA), Object.prototype, "no prototype set");
    assert.equal((parsedA as Record<string, unknown>).polluted, undefined);

    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [entry("arch-b", 200)] },
      "2026-12-02T00:00:00.000Z",
    );
    const text = await fsp.readFile(file, "utf8");
    assert.ok(text.includes('"bytes":200'), "B's upsert landed (the rewrite under test happened)");
    assert.ok(text.includes('"__proto__":{"polluted":true}'), "__proto__ is written back as a key");
    assert.ok(text.includes('"constructor":"c"'), "constructor is written back as a key");
  } finally {
    await fsp.rm(archiveDir, { recursive: true, force: true });
  }
});
