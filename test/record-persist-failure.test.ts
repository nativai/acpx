// Brick dce67687 — a session record that cannot be written is said OUT LOUD (CONCEPTION §5, acpx rows).
//
// The planted input everywhere is the 2026-09-08 shape: a record well-formed in every respect except one
// camelCase key, `acpx.cost_units: [{ cacheRead: 1 }]`. It survives load (cost_units is passed through
// whole) and trips the key policy inside `serializeSessionRecordForDisk`, so EVERY record write throws.
// The control is the same record without that key.
//
// G1  a failed write leaves the last good record on disk PLUS `persist_failure`, and the index entry
//     carries `persistFailure` — plain and spawn-owned (ledger) records.
// G2  the first successful write clears it, in the record and the index — including a record LOADED with
//     the mark (the index half needs the in-memory clear).
// G3  the mark survives index rewrites caused by other sessions (the `parseIndexEntry` leg).
// G4b the delivery mapper decides on the chokepoint's MARK, not the wording.
// G5  the agent's ⟦RECORD-NOT-SAVED⟧ line: once after an in-process episode; never without one.
// G6  (acpx registry row) failures are counted per 5-second window, not per write.
// The production-shape rows (G4a, G5 b) run a real queue owner: `test/queue-owner-turn-start-wedge.test.ts`.

import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { turnContextProviders, type TurnContextRequest } from "../src/acp/turn-context.js";
import { QUEUE_TURN_START_FAILED_DETAIL_CODE } from "../src/cli/queue/delivery-terminals.js";
import { applyTestPersistPoison, deliveryErrorFrom } from "../src/cli/session/runtime.js";
import { SessionMaterialisationError } from "../src/errors.js";
import { projectRecordText } from "../src/index-projection.js";
import { assertPersistedKeyPolicy } from "../src/persisted-key-policy.js";
import { writeSessionRecord } from "../src/session/persistence.js";
import { flushPendingSessionIndexUpdates } from "../src/session/persistence/index-update-queue.js";
import { readSessionIndex, type SessionIndexEntry } from "../src/session/persistence/index.js";
import { parseSessionRecord } from "../src/session/persistence/parse.js";
import {
  armRecordPersistNotice,
  awaitPersistFailureMarkersForTesting,
  isRecordPersistError,
  markRecordPersistAuthority,
  recordPersistEpisodeForTesting,
  RECORD_PERSIST_FAILURE_WINDOW_MS,
  setRecordPersistClockForTesting,
} from "../src/session/persistence/persist-health.js";
import { writePersistFailureOnFreshRecord } from "../src/session/persistence/repository.js";
import { SpawnLedger, type DiskRecord } from "../src/spawn-ledger.js";
import type { RecordPersistFailure, SessionAcpxState, SessionRecord } from "../src/types.js";
import { makeSessionRecord, sessionFilePath, withTempHome } from "./runtime-test-helpers.js";

const KEY_PATH = /acpx\.cost_units\S*cacheRead/;

/** HoD call B: only a TURN's record clears the mark (`runSessionPrompt` marks it); rows that model one mark theirs. */
function asTurn(record: SessionRecord): SessionRecord {
  markRecordPersistAuthority(record);
  return record;
}

function sessionsDir(home: string): string {
  return path.join(home, ".acpx", "sessions");
}

function readDisk(home: string, id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(sessionFilePath(home, id), "utf8")) as Record<string, unknown>;
}

function withoutMark(raw: Record<string, unknown>): Record<string, unknown> {
  const { persist_failure: _mark, ...rest } = raw;
  return rest;
}

async function indexEntry(home: string, id: string): Promise<SessionIndexEntry | undefined> {
  await flushPendingSessionIndexUpdates(sessionsDir(home));
  const index = await readSessionIndex(sessionsDir(home));
  assert.ok(index, "the session index exists");
  return index.entries.find((entry) => entry.acpxRecordId === id);
}

function cleanRecord(home: string, id: string): SessionRecord {
  return makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `acp-${id}`,
    agentCommand: "node mock-agent.js",
    cwd: home,
  });
}

/** The poison, in MEMORY only — what a release that re-introduces a camelCase key produces. */
function plant(record: SessionRecord): SessionRecord {
  record.acpx = {
    ...record.acpx,
    cost_units: [{ cacheRead: 1 }] as unknown as SessionAcpxState["cost_units"],
  };
  return record;
}

function unplant(record: SessionRecord): SessionRecord {
  const { cost_units: _units, ...acpx } = record.acpx ?? {};
  record.acpx = acpx;
  return record;
}

/** The error a policy violation on exactly this key throws, built by the policy itself. */
function policyErrorMessage(): string {
  try {
    assertPersistedKeyPolicy({ acpx: { cost_units: [{ cacheRead: 1 }] } });
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the policy accepted a camelCase key — this fixture is dead");
}

async function failedWrite(record: SessionRecord): Promise<unknown> {
  const outcome = await writeSessionRecord(record).then(
    () => ({ rejected: false as const }),
    (error: unknown) => ({ rejected: true as const, error }),
  );
  assert.ok(outcome.rejected, "the planted write resolved — the plant did not bite");
  return outcome.error;
}

const markSchema = (mark: unknown): RecordPersistFailure => {
  assert.ok(
    mark && typeof mark === "object",
    `a persist_failure mark; got ${JSON.stringify(mark)}`,
  );
  return mark as RecordPersistFailure;
};

test("G1: a failed write rejects with the ORIGINAL policy error, and leaves the last good record on disk plus persist_failure, projected into the index", async () => {
  await withTempHome("acpx-dce67687-g1-", async (home) => {
    const id = "dce67687-g1";
    await writeSessionRecord(cleanRecord(home, id));
    const before = readDisk(home, id);

    const error = await failedWrite(plant(parseSessionRecord(before)!));
    // Rethrown UNCHANGED: the policy's own Error, its own message — not a wrapper.
    assert.equal(Object.getPrototypeOf(error), Error.prototype, "a plain Error, never wrapped");
    assert.equal((error as Error).message, policyErrorMessage());
    assert.ok(isRecordPersistError(error), "the chokepoint marked the escaping error (D4)");

    await awaitPersistFailureMarkersForTesting();
    const after = readDisk(home, id);
    const mark = markSchema(after.persist_failure);
    assert.equal(mark.cause, "key_policy");
    assert.equal(mark.failures, 1);
    assert.match(mark.detail, KEY_PATH);
    assert.equal(mark.since, mark.last_failure_at);
    assert.deepEqual(withoutMark(after), before, "every other key is the last good state");
    assert.deepEqual(
      projectRecordText(JSON.stringify(after), `${id}.json`)?.persistFailure,
      mark,
      "atrium's pod-mode projection carries it",
    );
    assert.deepEqual((await indexEntry(home, id))?.persistFailure, mark, "the index entry too");
  });
});

test("G1 control: the same record without the planted key writes, and carries no mark", async () => {
  await withTempHome("acpx-dce67687-g1c-", async (home) => {
    const id = "dce67687-g1c";
    await writeSessionRecord(cleanRecord(home, id));
    await writeSessionRecord(parseSessionRecord(readDisk(home, id))!);
    await awaitPersistFailureMarkersForTesting();
    assert.equal(readDisk(home, id).persist_failure, undefined);
    assert.equal((await indexEntry(home, id))?.persistFailure, undefined);
    assert.equal(recordPersistEpisodeForTesting(id), undefined);
  });
});

test("G1 spawn-owned: the mark reaches a ledger-owned record too (written through the spawn ledger)", async () => {
  await withTempHome("acpx-dce67687-g1s-", async (home) => {
    const id = "44444444-4444-4444-8444-444444444444";
    fs.mkdirSync(sessionsDir(home), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".acpx", "instance.json"),
      JSON.stringify({ instance_id: "i-444444444444", home }),
    );
    const ledger = new SpawnLedger();
    ledger.bindIdentity({ instance_id: "i-444444444444" });
    const attempt = ledger.reserveSpawn({
      run_id: "run-g1s",
      fence: 1,
      trigger_id: "t-g1s",
      parent_brick_id: "55555555-5555-4555-8555-555555555555",
      child_brick_id: "66666666-6666-4666-8666-666666666666",
      target_record_id: id,
    });
    ledger.recordSpawnChild("run-g1s", 1, process.pid);
    ledger.saveRecord({
      schema: "acpx.session.v1",
      kind: "session",
      acpx_record_id: id,
      acp_session_id: "adapter-independent-id",
      agent_command: "node /opt/codex-acp/dist/index.js",
      agent_name: "codex",
      cwd: home,
      created_at: "2026-12-12T00:00:00.000Z",
      last_used_at: "2026-12-12T00:00:00.000Z",
      updated_at: "2026-12-12T00:00:00.000Z",
      last_seq: 0,
      messages: [],
      metadata: { spawn_key: attempt.idempotency_key, spawn_state: "pending" },
      closed: false,
    } as unknown as DiskRecord);
    ledger.close();
    const before = readDisk(home, id);
    assert.ok((before.metadata as Record<string, string>).spawn_key, "the record is spawn-owned");

    const error = await failedWrite(plant(parseSessionRecord(before)!));
    assert.equal((error as Error).message, policyErrorMessage());
    await awaitPersistFailureMarkersForTesting();
    const after = readDisk(home, id);
    const mark = markSchema(after.persist_failure);
    assert.equal(mark.cause, "key_policy");
    assert.match(mark.detail, KEY_PATH);
    assert.deepEqual(withoutMark(after), before, "every other key is the last good state");
  });
});

test("G2: the first successful write clears the mark from the record and the index", async () => {
  await withTempHome("acpx-dce67687-g2-", async (home) => {
    const id = "dce67687-g2";
    await writeSessionRecord(cleanRecord(home, id));
    const record = asTurn(plant(parseSessionRecord(readDisk(home, id))!));
    await failedWrite(record);
    await awaitPersistFailureMarkersForTesting();
    assert.ok(readDisk(home, id).persist_failure, "precondition: the mark is on disk");
    assert.ok((await indexEntry(home, id))?.persistFailure, "precondition: and on the entry");

    await writeSessionRecord(unplant(record));
    await awaitPersistFailureMarkersForTesting();
    assert.equal(readDisk(home, id).persist_failure, undefined, "the write dropped it");
    assert.equal((await indexEntry(home, id))?.persistFailure, undefined);
  });
});

test("G2 loaded: a record LOADED with the mark writes it away from the record AND from the index entry", async () => {
  await withTempHome("acpx-dce67687-g2l-", async (home) => {
    const id = "dce67687-g2l";
    await writeSessionRecord(cleanRecord(home, id));
    const mark: RecordPersistFailure = {
      since: "2026-12-12T10:00:00.000Z",
      last_failure_at: "2026-12-12T10:00:06.000Z",
      failures: 2,
      cause: "key_policy",
      detail: "acpx.cost_units.0.cacheRead",
    };
    // An earlier owner's episode: the mark on disk and on the entry, written by the real marker writer.
    await writePersistFailureOnFreshRecord(id, mark, () => false);
    assert.deepEqual(readDisk(home, id).persist_failure, mark);
    assert.deepEqual((await indexEntry(home, id))?.persistFailure, mark);

    const loaded = asTurn(parseSessionRecord(readDisk(home, id))!);
    assert.deepEqual(loaded.persistFailure, mark, "the parse leg carries it into memory");
    await writeSessionRecord(loaded);
    assert.equal(readDisk(home, id).persist_failure, undefined, "record half: not carried (KNOWN)");
    assert.equal(
      (await indexEntry(home, id))?.persistFailure,
      undefined,
      "index half: needs the in-memory clear before the projection",
    );
  });
});

test("call B: a NON-owner write carries the mark over from disk, in the record and the index", async () => {
  await withTempHome("acpx-dce67687-carry-", async (home) => {
    const id = "dce67687-carry";
    await writeSessionRecord(cleanRecord(home, id));
    const mark: RecordPersistFailure = {
      since: "2026-12-12T10:00:00.000Z",
      last_failure_at: "2026-12-12T10:00:06.000Z",
      failures: 2,
      cause: "key_policy",
      detail: "acpx.cost_units.0.cacheRead",
    };
    await writePersistFailureOnFreshRecord(id, mark, () => false);
    // A non-turn write (atrium's CLI pre-submit write, the owner's idle drain): the turn is still failing.
    const record = parseSessionRecord(readDisk(home, id))!;
    record.title = "a CLI write";
    await writeSessionRecord(record);
    assert.equal(readDisk(home, id).title, "a CLI write", "the write landed");
    assert.deepEqual(readDisk(home, id).persist_failure, mark, "the mark is carried, not cleared");
    assert.deepEqual((await indexEntry(home, id))?.persistFailure, mark);
  });
});

test("G2 race: a mark scheduled before a successful write never lands on the healthy record", async () => {
  await withTempHome("acpx-dce67687-g2r-", async (home) => {
    const id = "dce67687-g2r";
    await writeSessionRecord(cleanRecord(home, id));
    const mark: RecordPersistFailure = {
      since: "2026-12-12T10:00:00.000Z",
      last_failure_at: "2026-12-12T10:00:00.000Z",
      failures: 1,
      cause: "other",
      detail: "x",
    };
    await writePersistFailureOnFreshRecord(id, mark, () => true);
    assert.equal(readDisk(home, id).persist_failure, undefined, "superseded ⇒ nothing written");
    // No hot record file (archived or deleted) ⇒ the writer never re-creates one.
    await writePersistFailureOnFreshRecord("dce67687-absent", mark, () => false);
    assert.equal(fs.existsSync(sessionFilePath(home, "dce67687-absent")), false);
  });
});

test("G3: the mark survives index rewrites caused by OTHER sessions (parseIndexEntry leg)", async () => {
  await withTempHome("acpx-dce67687-g3-", async (home) => {
    const a = "dce67687-g3-a";
    const b = "dce67687-g3-b";
    await writeSessionRecord(cleanRecord(home, a));
    await writeSessionRecord(cleanRecord(home, b));
    await failedWrite(plant(parseSessionRecord(readDisk(home, a))!));
    await awaitPersistFailureMarkersForTesting();
    const mark = (await indexEntry(home, a))?.persistFailure;
    assert.ok(mark, "precondition: A's entry carries the mark");

    const recordB = parseSessionRecord(readDisk(home, b))!;
    recordB.title = "a rewrite of B";
    await writeSessionRecord(recordB);
    assert.equal(
      (await indexEntry(home, b))?.title,
      "a rewrite of B",
      "B's write reached the index",
    );
    assert.deepEqual((await indexEntry(home, a))?.persistFailure, mark, "A's mark survived it");
  });
});

test("lenient parse: a malformed mark reads as none and never rejects the record or the entry", async () => {
  await withTempHome("acpx-dce67687-lenient-", async (home) => {
    const id = "dce67687-lenient";
    await writeSessionRecord(cleanRecord(home, id));
    for (const malformed of [
      "yes",
      [],
      { since: 1 },
      { since: "a", last_failure_at: "b", failures: 0, cause: "key_policy", detail: "" },
      { since: "a", last_failure_at: "b", failures: 1, cause: "nonsense", detail: "" },
    ]) {
      const raw = { ...readDisk(home, id), persist_failure: malformed };
      const parsed = parseSessionRecord(raw);
      assert.ok(parsed, `the record still loads with persist_failure=${JSON.stringify(malformed)}`);
      assert.equal(parsed.persistFailure, undefined);
    }
    const index = path.join(sessionsDir(home), "index.json");
    await flushPendingSessionIndexUpdates(sessionsDir(home));
    const text = JSON.parse(await fsp.readFile(index, "utf8")) as {
      entries: Array<Record<string, unknown>>;
    };
    text.entries[0].persistFailure = { failures: "many" };
    await fsp.writeFile(index, JSON.stringify(text));
    const reread = await readSessionIndex(sessionsDir(home));
    assert.ok(reread, "the index still parses");
    assert.equal(reread.entries.length, 1, "the entry is kept");
    assert.equal(reread.entries[0].persistFailure, undefined, "only the field is dropped");
  });
});

test("G4b: the escaped write error maps to QUEUE_TURN_START_FAILED; the SAME text on a plain Error does not", async () => {
  await withTempHome("acpx-dce67687-g4b-", async (home) => {
    const id = "dce67687-g4b";
    await writeSessionRecord(cleanRecord(home, id));
    const escaped = await failedWrite(plant(parseSessionRecord(readDisk(home, id))!));
    await awaitPersistFailureMarkersForTesting();

    const mapped = deliveryErrorFrom(escaped);
    assert.equal(mapped.detailCode, QUEUE_TURN_START_FAILED_DETAIL_CODE);
    assert.match(mapped.message, /Persisted key policy violation/);
    assert.match(mapped.message, KEY_PATH);

    // The MARK decides, never the wording.
    const lookalike = deliveryErrorFrom(new Error((escaped as Error).message));
    assert.equal(
      lookalike.detailCode,
      "",
      "an unmarked error with the same text is not a failed write",
    );

    // One level of `.cause` is looked through …
    const wrapped = deliveryErrorFrom(new Error("turn failed", { cause: escaped }));
    assert.equal(wrapped.detailCode, QUEUE_TURN_START_FAILED_DETAIL_CODE);
    // … but never a failed wake, which keeps its own contracted code.
    const wake = deliveryErrorFrom(new SessionMaterialisationError(id, escaped));
    assert.notEqual(wake.detailCode, QUEUE_TURN_START_FAILED_DETAIL_CODE);
  });
});

function recordPersistProvider() {
  const provider = turnContextProviders().find((entry) => entry.id === "record-persist");
  assert.ok(provider, "the record-persist provider is registered");
  assert.equal(provider.attribution.kind, "requires-mitigation");
  return (id: string) =>
    provider.resolve({
      sessionId: `acp-${id}`,
      harness: undefined,
      agentCommand: "node mock-agent.js",
      sessionEnv: { ACPX_SESSION_RECORD_ID: id },
    } satisfies TurnContextRequest);
}

test("G5 a: failure then success in-process ⇒ the provider resolves ⟦RECORD-NOT-SAVED⟧ ONCE, then nothing", async () => {
  await withTempHome("acpx-dce67687-g5a-", async (home) => {
    const id = "dce67687-g5a";
    const resolve = recordPersistProvider();
    await writeSessionRecord(cleanRecord(home, id));
    const record = asTurn(plant(parseSessionRecord(readDisk(home, id))!));
    await failedWrite(record);
    await awaitPersistFailureMarkersForTesting();
    assert.equal(resolve(id), undefined, "nothing while the failure lasts");

    await writeSessionRecord(unplant(record));
    const line = resolve(id);
    assert.equal(typeof line, "string");
    assert.match(line as string, /^⟦RECORD-NOT-SAVED⟧ /);
    assert.match(line as string, /\(key_policy: acpx\.cost_units\S*cacheRead\)/);
    assert.equal(resolve(id), undefined, "consumed on read: delivered once");

    await writeSessionRecord(record);
    assert.equal(resolve(id), undefined, "a later healthy write arms nothing");
  });
});

test("G5 c: a healthy session never gets the line", async () => {
  await withTempHome("acpx-dce67687-g5c-", async (home) => {
    const id = "dce67687-g5c";
    const resolve = recordPersistProvider();
    await writeSessionRecord(cleanRecord(home, id));
    await writeSessionRecord(parseSessionRecord(readDisk(home, id))!);
    assert.equal(resolve(id), undefined);
    assert.equal(resolve("dce67687-never-written"), undefined);
  });
});

test("G6 (acpx registry): three failed writes within 50 ms are ONE window; a failure > 5 s later is the second", async () => {
  await withTempHome("acpx-dce67687-g6-", async (home) => {
    const id = "dce67687-g6";
    const start = Date.parse("2026-12-12T12:00:00.000Z");
    let clock = start;
    const restore = setRecordPersistClockForTesting(() => clock);
    try {
      await writeSessionRecord(cleanRecord(home, id));
      const record = plant(parseSessionRecord(readDisk(home, id))!);
      for (const offset of [0, 10, 40]) {
        clock = start + offset;
        await failedWrite(record);
      }
      assert.equal(recordPersistEpisodeForTesting(id)?.failures, 1, "one failed turn = one window");
      await awaitPersistFailureMarkersForTesting();
      assert.equal(markSchema(readDisk(home, id).persist_failure).failures, 1);

      clock += RECORD_PERSIST_FAILURE_WINDOW_MS;
      await failedWrite(record);
      assert.equal(recordPersistEpisodeForTesting(id)?.failures, 2, "still failing seconds later");
      await awaitPersistFailureMarkersForTesting();
      const mark = markSchema(readDisk(home, id).persist_failure);
      assert.equal(mark.failures, 2, "the confirmation reaches disk (atrium pages at >= 2)");
      assert.equal(mark.since, "2026-12-12T12:00:00.000Z", "the episode keeps its start");
      assert.equal(mark.last_failure_at, new Date(clock).toISOString());

      clock += 100;
      await failedWrite(record);
      assert.equal(recordPersistEpisodeForTesting(id)?.failures, 2, "same window ⇒ no new count");
    } finally {
      restore();
      await awaitPersistFailureMarkersForTesting();
    }
  });
});

test("call A lever: unset, unreadable, or naming another id ⇒ the loaded record is untouched; naming it ⇒ the key IN MEMORY", async () => {
  await withTempHome("acpx-dce67687-lever-", async (home) => {
    const id = "dce67687-lever";
    const list = path.join(home, "poison.txt");
    const record = () => cleanRecord(home, id);
    for (const env of [
      {},
      { ACPX_TEST_PERSIST_POISON_FILE: "" },
      { ACPX_TEST_PERSIST_POISON_FILE: path.join(home, "missing.txt") },
    ]) {
      const loaded = record();
      await applyTestPersistPoison(loaded, env);
      assert.deepEqual(loaded, record(), `no poison with ${JSON.stringify(env)}`);
    }
    fs.writeFileSync(list, "dce67687-other\nnot-this-one\n");
    const other = record();
    await applyTestPersistPoison(other, { ACPX_TEST_PERSIST_POISON_FILE: list });
    assert.deepEqual(other, record(), "another id listed ⇒ no poison");

    fs.writeFileSync(list, `dce67687-other\n${id}\n`);
    const poisoned = record();
    await applyTestPersistPoison(poisoned, { ACPX_TEST_PERSIST_POISON_FILE: list });
    assert.deepEqual(poisoned.acpx?.cost_units, [{ cacheRead: 1 }]);
    assert.equal(
      await failedWrite(poisoned).then((e) => (e as Error).message),
      policyErrorMessage(),
    );
    await awaitPersistFailureMarkersForTesting();
  });
});

// F1 (TE VERIFICATION.md M9/M12) — the window count must survive a NEW OWNER. Each owner's episode starts at
// `failures 1`; a child whose messages arrive minutes apart lands each failure in a fresh owner. The disk mark
// carries the count across them: a failure at least one window after the disk mark's `last_failure_at` is a
// new window. These rows drive the real marker writer twice, as two owners' episodes would.
const firstOwner: RecordPersistFailure = {
  since: "2026-12-12T12:00:00.000Z",
  last_failure_at: "2026-12-12T12:00:00.000Z",
  failures: 1,
  cause: "key_policy",
  detail: "acpx.cost_units.0.cacheRead",
};
const secondOwnerAt = (at: string): RecordPersistFailure => ({
  ...firstOwner,
  since: at,
  last_failure_at: at,
});

test("F1: a second owner's failure > 5 s after the disk mark is a NEW window ⇒ failures 2, the first since kept", async () => {
  await withTempHome("acpx-dce67687-f1-", async (home) => {
    const id = "dce67687-f1";
    await writeSessionRecord(cleanRecord(home, id));
    await writePersistFailureOnFreshRecord(id, firstOwner, () => false);
    await writePersistFailureOnFreshRecord(
      id,
      secondOwnerAt("2026-12-12T12:06:00.000Z"),
      () => false,
    );
    const mark = markSchema(readDisk(home, id).persist_failure);
    // On 93905a7f: max(1, 1) = 1 forever — neither parent nor human is ever told.
    assert.equal(mark.failures, 2, JSON.stringify(mark));
    assert.equal(mark.since, firstOwner.since);
    assert.equal(mark.last_failure_at, "2026-12-12T12:06:00.000Z");
  });
});

test("F1 negative: a second owner failing WITHIN 5 s of the disk mark is the same window ⇒ failures 1", async () => {
  await withTempHome("acpx-dce67687-f1n-", async (home) => {
    const id = "dce67687-f1n";
    await writeSessionRecord(cleanRecord(home, id));
    await writePersistFailureOnFreshRecord(id, firstOwner, () => false);
    await writePersistFailureOnFreshRecord(
      id,
      secondOwnerAt("2026-12-12T12:00:04.000Z"),
      () => false,
    );
    assert.equal(markSchema(readDisk(home, id).persist_failure).failures, 1);
  });
});

// F3 (TE VERIFICATION.md "F1 re-check"): after an owner recycle the notice is armed from the DISK mark at turn load;
// a later in-process episode closing must MERGE into it, not replace it, or the agent is told a window that starts
// after the first lost delivery.
test("F3: a disk-armed notice plus a later in-process episode, then a success, keeps the DISK since in the line", async () => {
  await withTempHome("acpx-dce67687-f3-", async (home) => {
    const id = "dce67687-f3";
    const resolve = recordPersistProvider();
    await writeSessionRecord(cleanRecord(home, id));
    armRecordPersistNotice(id, {
      since: "2026-12-13T02:11:56.000Z",
      last_failure_at: "2026-12-13T02:12:01.000Z",
      failures: 2,
      cause: "key_policy",
      detail: "acpx.cost_units.0.cacheRead",
    });
    const record = asTurn(plant(parseSessionRecord(readDisk(home, id))!));
    await failedWrite(record);
    await awaitPersistFailureMarkersForTesting();
    await writeSessionRecord(unplant(record));
    const line = (resolve(id) as string | undefined) ?? "";
    // On 61d194a5 the in-process episode REPLACED the armed notice: "Between <now> and <now>".
    assert.match(line, /^⟦RECORD-NOT-SAVED⟧ Between 2026-12-13T02:11:56\.000Z and /, line);
    assert.doesNotMatch(line, /and 2026-12-13T02:12:01\.000Z,/, "the newest last_failure_at wins");
    assert.equal(resolve(id), undefined, "still delivered once");
  });
});
