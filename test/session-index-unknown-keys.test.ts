import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildArchiveIndexEntry,
  mutateArchiveIndexShard,
  readArchiveIndexShard,
  shardPath,
  type ArchiveIndexEntry,
} from "../src/session/archive/archive-index.js";
import { writeSessionRecord } from "../src/session/persistence.js";
import { flushPendingSessionIndexUpdates } from "../src/session/persistence/index-update-queue.js";
import {
  readSessionIndex,
  RETIRED_SESSION_INDEX_KEYS,
  SESSION_INDEX_ENTRY_KEYS,
} from "../src/session/persistence/index.js";
import { parseSessionRecord } from "../src/session/persistence/parse.js";
import type { SessionRecord } from "../src/types.js";
import { makeSessionRecord, sessionFilePath, withTempHome } from "./runtime-test-helpers.js";

// brick 38e495f3 — an index entry keeps the keys this build does not know.
//
// The incident (ebfe4c3c P-1): an owner still on the PREVIOUS build rewrote the whole index every
// ~5 s, rebuilding every untouched entry from its own field list, and so stripped the new build's
// fields from ALL ~2,239 entries on every write. These rows drive the production write path —
// `writeSessionRecord` of a DIFFERENT session → the index-update-queue flush → `writeSessionIndex`
// of every other entry AS PARSED — against an entry carrying keys no build declares.
//
// ⚠️ "forward-compat" below is THE row that goes red if the pass-through in `parseIndexEntry`
// (`carryUnknownIndexKeys`) is removed: every unknown key is then gone after B's write.

/** Keys no build declares, one per JSON value type. */
const UNKNOWN_KEYS: Record<string, unknown> = {
  futureString: "opus 9",
  futureNumber: 42.5,
  futureBoolean: false,
  futureNull: null,
  futureObject: { nested: { deep: [1, "two"] }, flag: true },
  futureArray: [1, "two", { three: 3 }, null],
};

function sessionsDir(home: string): string {
  return path.join(home, ".acpx", "sessions");
}

function indexPath(home: string): string {
  return path.join(sessionsDir(home), "index.json");
}

function record(home: string, id: string): SessionRecord {
  return makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}`,
    agentCommand: "node mock-agent.js",
    cwd: home,
  });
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

/**
 * Two sessions A and B through `writeSessionRecord`, then `extra` planted on A's entry in
 * `index.json` the way a NEWER build would have written it. Returns A's raw entry as planted.
 */
async function plantOnA(
  home: string,
  a: string,
  b: string,
  extra: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  await writeSessionRecord(record(home, a));
  await writeSessionRecord(record(home, b));
  await flushPendingSessionIndexUpdates(sessionsDir(home));
  const index = await readRawIndex(home);
  const entry = rawEntry(index, a);
  Object.assign(entry, extra);
  await fsp.writeFile(indexPath(home), `${JSON.stringify(index)}\n`, "utf8");
  return structuredClone(entry);
}

/** A record write of `id` through the production path, flushed to `index.json`. */
async function rewriteThroughRecordWrite(home: string, id: string, title: string): Promise<void> {
  const raw = JSON.parse(fs.readFileSync(sessionFilePath(home, id), "utf8")) as unknown;
  const parsed = parseSessionRecord(raw);
  assert.ok(parsed, `record ${id} parses`);
  parsed.title = title;
  await writeSessionRecord(parsed);
  await flushPendingSessionIndexUpdates(sessionsDir(home));
  assert.equal(
    rawEntry(await readRawIndex(home), id).title,
    title,
    `${id}'s write reached index.json (the rewrite under test happened)`,
  );
}

test("forward-compat: an untouched entry keeps every unknown key through another session's record write", async () => {
  await withTempHome("acpx-38e495f3-fwd-", async (home) => {
    const a = "38e495f3-fwd-a";
    const b = "38e495f3-fwd-b";
    const planted = await plantOnA(home, a, b, UNKNOWN_KEYS);

    const parsed = await readSessionIndex(sessionsDir(home));
    assert.ok(parsed, "the index parses with unknown keys present");
    const parsedA = parsed.entries.find((entry) => entry.acpxRecordId === a) as unknown as Record<
      string,
      unknown
    >;
    for (const [key, value] of Object.entries(UNKNOWN_KEYS)) {
      assert.deepEqual(parsedA[key], value, `readSessionIndex keeps ${key}`);
    }

    await rewriteThroughRecordWrite(home, b, "a rewrite of B");

    assert.deepEqual(
      rawEntry(await readRawIndex(home), a),
      planted,
      "A's entry is value-identical after B's write — unknown keys included",
    );
  });
});

test("retired keys are stripped on that same rewrite, while unknown keys survive it", async () => {
  await withTempHome("acpx-38e495f3-retired-", async (home) => {
    const a = "38e495f3-retired-a";
    const b = "38e495f3-retired-b";
    assert.deepEqual(
      [...RETIRED_SESSION_INDEX_KEYS].toSorted(),
      ["appliedOutputStyle", "metadataTaskFolder", "outputStyle"],
      "the seeded retired set",
    );
    await plantOnA(home, a, b, {
      futureString: "kept",
      metadataTaskFolder: "/wisdom/tasks/old",
      outputStyle: "explanatory",
      appliedOutputStyle: "default",
    });

    await rewriteThroughRecordWrite(home, b, "a rewrite of B");

    const entryA = rawEntry(await readRawIndex(home), a);
    assert.equal(entryA.futureString, "kept", "an unknown key survives");
    for (const retired of RETIRED_SESSION_INDEX_KEYS) {
      assert.equal(Object.hasOwn(entryA, retired), false, `${retired} is stripped`);
    }
  });
});

test("a known key with a bad value is dropped, never resurrected by the pass-through", async () => {
  await withTempHome("acpx-38e495f3-known-", async (home) => {
    const a = "38e495f3-known-a";
    const b = "38e495f3-known-b";
    await plantOnA(home, a, b, {
      favorite: "yes",
      name: "",
      // a helper-parsed group (`parseBrickFieldsFromIndexEntry`) that emits NOTHING for this
      // input: a validation state with no brick reads as no state.
      metadataBrickValidation: "validated",
      // a helper-parsed seat field of the wrong type (`parseSeatFieldsFromIndexEntry`).
      holderActive: "yes",
      // a known object-valued key that fails its own validation.
      subscriptionSwitch: { bogus: true },
      futureString: "kept",
    });

    const parsed = await readSessionIndex(sessionsDir(home));
    assert.ok(parsed);
    const parsedA = parsed.entries.find((entry) => entry.acpxRecordId === a);
    assert.ok(parsedA);
    for (const key of [
      "favorite",
      "name",
      "metadataBrickValidation",
      "holderActive",
      "subscriptionSwitch",
    ]) {
      assert.equal(
        (parsedA as Record<string, unknown>)[key],
        undefined,
        `parse leg drops bad ${key}`,
      );
    }

    await rewriteThroughRecordWrite(home, b, "a rewrite of B");

    const entryA = rawEntry(await readRawIndex(home), a);
    assert.equal(entryA.futureString, "kept", "the unknown key survives beside them");
    for (const key of [
      "favorite",
      "name",
      "metadataBrickValidation",
      "holderActive",
      "subscriptionSwitch",
    ]) {
      assert.equal(
        Object.hasOwn(entryA, key),
        false,
        `bad ${key} is not on disk after the rewrite`,
      );
    }
  });
});

test("the TOUCHED session's entry is a pure projection: it does not inherit its previous entry's unknown key", async () => {
  await withTempHome("acpx-38e495f3-touched-", async (home) => {
    const a = "38e495f3-touched-a";
    const b = "38e495f3-touched-b";
    await plantOnA(home, a, b, { futureString: "on A's old entry" });

    await rewriteThroughRecordWrite(home, a, "a rewrite of A itself");

    const entryA = rawEntry(await readRawIndex(home), a);
    assert.equal(Object.hasOwn(entryA, "futureString"), false, "A's own write re-projects A");
  });
});

test("a JSON __proto__ key is carried as a key, not turned into the entry's prototype", async () => {
  await withTempHome("acpx-38e495f3-proto-", async (home) => {
    const a = "38e495f3-proto-a";
    const b = "38e495f3-proto-b";
    await writeSessionRecord(record(home, a));
    await writeSessionRecord(record(home, b));
    await flushPendingSessionIndexUpdates(sessionsDir(home));
    // JSON.stringify cannot produce an own `__proto__` key from an object literal; splice it in.
    const text = (await fsp.readFile(indexPath(home), "utf8")).replace(
      `"acpxRecordId":"${a}"`,
      `"acpxRecordId":"${a}","__proto__":{"polluted":true}`,
    );
    await fsp.writeFile(indexPath(home), text, "utf8");

    const parsed = await readSessionIndex(sessionsDir(home));
    const parsedA = parsed?.entries.find((entry) => entry.acpxRecordId === a);
    assert.ok(parsedA);
    assert.equal((parsedA as Record<string, unknown>).polluted, undefined, "no prototype set");
    assert.equal(Object.getPrototypeOf(parsedA), Object.prototype);

    await rewriteThroughRecordWrite(home, b, "a rewrite of B");
    assert.ok(
      (await fsp.readFile(indexPath(home), "utf8")).includes('"__proto__":{"polluted":true}'),
      "the key is written back verbatim",
    );
  });
});

test("SESSION_INDEX_ENTRY_KEYS lists no retired key and no duplicate", () => {
  assert.equal(new Set(SESSION_INDEX_ENTRY_KEYS).size, SESSION_INDEX_ENTRY_KEYS.length);
  for (const key of SESSION_INDEX_ENTRY_KEYS) {
    assert.equal(RETIRED_SESSION_INDEX_KEYS.has(key), false, key);
  }
});

// ── ARCHIVE-INDEX shards: read-modify-written by `mutateArchiveIndexShard`, so the same class ──

function archiveEntry(id: string): ArchiveIndexEntry {
  return buildArchiveIndexEntry({
    id,
    archivedAt: "2026-12-01T00:00:00.000Z",
    reason: "retention",
    wave: "w1",
    kind: "session",
    cwd: "/workspace",
    files: 1,
    bytes: 100,
  });
}

async function withArchiveDir<T>(run: (archiveDir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "acpx-38e495f3-archive-"));
  try {
    return await run(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

type RawShard = { entries: Array<Record<string, unknown>> };

async function plantOnShardEntry(
  archiveDir: string,
  id: string,
  extra: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const file = shardPath(archiveDir, "2026-12");
  const shard = JSON.parse(await fsp.readFile(file, "utf8")) as RawShard;
  const entry = shard.entries.find((candidate) => candidate.id === id);
  assert.ok(entry);
  Object.assign(entry, extra);
  await fsp.writeFile(file, `${JSON.stringify(shard)}\n`, "utf8");
  return structuredClone(entry);
}

async function readRawShardEntry(archiveDir: string, id: string): Promise<Record<string, unknown>> {
  const shard = JSON.parse(
    await fsp.readFile(shardPath(archiveDir, "2026-12"), "utf8"),
  ) as RawShard;
  const entry = shard.entries.find((candidate) => candidate.id === id);
  assert.ok(entry, `shard carries ${id}`);
  return entry;
}

test("archive forward-compat: an untouched shard entry keeps every unknown key through another entry's upsert", async () => {
  await withArchiveDir(async (archiveDir) => {
    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [archiveEntry("arch-a"), archiveEntry("arch-b")] },
      "2026-12-01T00:00:00.000Z",
    );
    const planted = await plantOnShardEntry(archiveDir, "arch-a", UNKNOWN_KEYS);
    const read = await readArchiveIndexShard(archiveDir, "2026-12");
    assert.equal(read.status, "ok");

    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [{ ...archiveEntry("arch-b"), bytes: 200 }] },
      "2026-12-02T00:00:00.000Z",
    );

    assert.equal((await readRawShardEntry(archiveDir, "arch-b")).bytes, 200, "B's upsert landed");
    const after = await readRawShardEntry(archiveDir, "arch-a");
    assert.deepEqual(after, planted, "A's shard entry is value-identical");
    assert.deepEqual(
      Object.keys(after).slice(0, 8),
      ["id", "archivedAt", "reason", "wave", "kind", "cwd", "files", "bytes"],
      "the format's key order still leads; unknown keys follow `bytes`",
    );
  });
});

test("archive: a known key with a bad value is dropped, never resurrected; a rebuilt-from-parsed entry keeps unknown keys", async () => {
  await withArchiveDir(async (archiveDir) => {
    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [archiveEntry("arch-a"), archiveEntry("arch-b")] },
      "2026-12-01T00:00:00.000Z",
    );
    await plantOnShardEntry(archiveDir, "arch-a", {
      closed: "yes",
      lastSeq: "many",
      futureString: "kept",
    });
    const read = await readArchiveIndexShard(archiveDir, "2026-12");
    assert.equal(read.status, "ok");
    const parsedA =
      read.status === "ok" ? read.shard.entries.find((e) => e.id === "arch-a") : undefined;
    assert.ok(parsedA);
    assert.equal(Object.hasOwn(parsedA, "closed"), false);
    assert.equal(Object.hasOwn(parsedA, "lastSeq"), false);

    // The compress sweep's shape: an entry rebuilt from a PARSED entry (`{ ...entry, bytes }`).
    await mutateArchiveIndexShard(
      archiveDir,
      "2026-12",
      { upsert: [buildArchiveIndexEntry({ ...parsedA, bytes: 50 })] },
      "2026-12-02T00:00:00.000Z",
    );
    const after = await readRawShardEntry(archiveDir, "arch-a");
    assert.equal(after.bytes, 50);
    assert.equal(after.futureString, "kept", "the rebuilt entry keeps its unknown key");
    assert.equal(Object.hasOwn(after, "closed"), false, "bad closed is not resurrected");
    assert.equal(Object.hasOwn(after, "lastSeq"), false, "bad lastSeq is not resurrected");
  });
});
