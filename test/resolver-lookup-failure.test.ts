// Brick d6cc6af3 (F-2, rule A-52 "a lookup failure is never not-found"): the session resolver must never answer
// "Session not found" for a record that EXISTS but cannot be read. Each leg of `resolveSessionRecordFromDisk` gets a
// committed negative: an existing record made unreadable by a non-ENOENT error raises `SessionLookupError`, never
// `SessionNotFoundError`. The fault is a DIRECTORY at the file's path (EISDIR), so every row holds whether or not the
// suite runs as root — chmod would not bite for root.
//
// Controls: an absent id and an over-long operand stay a plain not-found; a whole-store scan over a store holding one
// unreadable record still returns the others (one bad record must not hide the rest).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { SessionLookupError, SessionNotFoundError } from "../src/errors.js";
import { resolveTargetOutcome } from "../src/pod/target-resolver.js";
import {
  armTargetVerdict,
  disarmTargetVerdictForTests,
  toldEvents,
} from "../src/pod/target-verdict.js";
import { sessionArchiveDirFor } from "../src/session/archive/paths.js";
import { messagesLogPath } from "../src/session/messages-log.js";
import {
  listSessionRecordBodies,
  rebuildSessionIndex,
  resolveSessionRecord,
  serializeSessionRecordForDisk,
  sessionBaseDir,
} from "../src/session/persistence.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";

const GOOD = "d6cc6af3-0000-4000-8000-000000000001";
const BAD = "d6cc6af3-0000-4000-8000-000000000002";
const LOG_MESSAGES = 2;

/** `<id>.json` pointing at a small messages log, plus that log; the index rebuilt over the store. */
async function writeRecord(dir: string, id: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: `${id}-acp`,
    agentCommand: "agent",
    cwd: dir,
    lastUsedAt: "2026-12-12T00:00:00.000Z",
  });
  const lines = Array.from(
    { length: LOG_MESSAGES },
    (_, i) =>
      `${JSON.stringify({ Agent: { content: [{ Text: `${id} ${i}` }], tool_results: {} } })}\n`,
  ).join("");
  await fs.writeFile(
    path.join(dir, `${id}.json`),
    `${JSON.stringify({
      ...serializeSessionRecordForDisk(record),
      messages_log: { v: 1, count: LOG_MESSAGES, base_index: 0, bytes: Buffer.byteLength(lines) },
    })}\n`,
  );
  await fs.writeFile(messagesLogPath(dir, id), lines);
}

async function seedHot(): Promise<void> {
  await writeRecord(sessionBaseDir(), GOOD);
  await writeRecord(sessionBaseDir(), BAD);
  await rebuildSessionIndex(sessionBaseDir(), "test seed");
}

/** Replace a file with a directory of the same name: any read of it fails EISDIR, as root too. */
async function makeUnreadable(file: string): Promise<void> {
  await fs.rm(file);
  await fs.mkdir(file);
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return await run().then(
    () => assert.fail("expected the lookup to fail"),
    (error: unknown) => error,
  );
}

function assertLookupFailure(error: unknown, file: string): void {
  assert.ok(
    !(error instanceof SessionNotFoundError),
    `an existing but unreadable record answered not-found: ${String(error)}`,
  );
  assert.ok(
    error instanceof SessionLookupError,
    `expected SessionLookupError, got ${String(error)}`,
  );
  assert.equal(error.filePath, file);
  assert.match(error.message, /EISDIR/);
  assert.ok(error.message.includes(file), error.message);
}

test("direct leg: an unreadable <id>.json raises SessionLookupError naming the file, never not-found", async () => {
  await withTempHome("acpx-f2-direct-", async () => {
    await seedHot();
    const file = path.join(sessionBaseDir(), `${BAD}.json`);
    await makeUnreadable(file);
    assertLookupFailure(await failureOf(() => resolveSessionRecord(BAD)), file);
  });
});

test("direct leg: a readable record whose messages log cannot be read raises SessionLookupError, never not-found", async () => {
  await withTempHome("acpx-f2-direct-log-", async () => {
    await seedHot();
    const log = messagesLogPath(sessionBaseDir(), BAD);
    await makeUnreadable(log);
    assertLookupFailure(await failureOf(() => resolveSessionRecord(BAD)), log);
  });
});

test("index leg: an index entry whose record body cannot be read raises SessionLookupError, never not-found", async () => {
  await withTempHome("acpx-f2-index-body-", async () => {
    await seedHot();
    const file = path.join(sessionBaseDir(), `${BAD}.json`);
    await makeUnreadable(file);
    // by ACP id: the direct path `<acp id>.json` is absent (ENOENT, a miss), so only the index leg can find it
    assertLookupFailure(await failureOf(() => resolveSessionRecord(`${BAD}-acp`)), file);
  });
});

test("index leg: the unique matched body whose messages log cannot be read raises SessionLookupError, never not-found", async () => {
  await withTempHome("acpx-f2-index-log-", async () => {
    await seedHot();
    const log = messagesLogPath(sessionBaseDir(), BAD);
    await makeUnreadable(log);
    assertLookupFailure(await failureOf(() => resolveSessionRecord(`${BAD}-acp`)), log);
  });
});

test("archive leg: an unreadable archived record raises SessionLookupError naming the file, never not-found", async () => {
  await withTempHome("acpx-f2-archive-", async () => {
    await seedHot();
    const archiveDir = sessionArchiveDirFor(sessionBaseDir());
    const id = "d6cc6af3-0000-4000-8000-0000000000a1";
    await writeRecord(archiveDir, id);
    const file = path.join(archiveDir, `${id}.json`);
    await makeUnreadable(file);
    assertLookupFailure(await failureOf(() => resolveSessionRecord(id)), file);
  });
});

test("control: the archive leg still RESOLVES a readable archived record (the archive fixture is real)", async () => {
  await withTempHome("acpx-f2-archive-ok-", async () => {
    await seedHot();
    const id = "d6cc6af3-0000-4000-8000-0000000000a2";
    await writeRecord(sessionArchiveDirFor(sessionBaseDir()), id);
    const record = await resolveSessionRecord(id);
    assert.equal(record.acpxRecordId, id);
    assert.equal(record.messages.length, LOG_MESSAGES);
  });
});

test("control: an absent id is still SessionNotFoundError, on a store that holds an unreadable record", async () => {
  await withTempHome("acpx-f2-absent-", async () => {
    await seedHot();
    await makeUnreadable(path.join(sessionBaseDir(), `${BAD}.json`));
    const error = await failureOf(() =>
      resolveSessionRecord("d6cc6af3-0000-4000-8000-0000000000ff"),
    );
    assert.ok(error instanceof SessionNotFoundError, String(error));
  });
});

test("control: an over-long operand (ENAMETOOLONG on the direct AND the archive path) is still SessionNotFoundError", async () => {
  await withTempHome("acpx-f2-long-", async () => {
    await seedHot();
    const error = await failureOf(() => resolveSessionRecord("z".repeat(400)));
    assert.ok(error instanceof SessionNotFoundError, String(error));
  });
});

test("control: a whole-store scan over a store with one unreadable record still returns the others", async () => {
  await withTempHome("acpx-f2-scan-", async () => {
    await seedHot();
    await makeUnreadable(path.join(sessionBaseDir(), `${BAD}.json`));
    const ids = (await listSessionRecordBodies()).map((record) => record.acpxRecordId);
    assert.deepEqual(ids, [GOOD]);
    // and the readable record still resolves through every leg
    assert.equal((await resolveSessionRecord(GOOD)).acpxRecordId, GOOD);
    assert.equal((await resolveSessionRecord(`${GOOD}-acp`)).acpxRecordId, GOOD);
  });
});

test("target resolver: an unreadable existing record is {kind:'failed'} with the lookup message, never not-found", async () => {
  await withTempHome("acpx-f2-target-", async () => {
    await seedHot();
    const file = path.join(sessionBaseDir(), `${BAD}.json`);
    await makeUnreadable(file);
    for (const target of [
      { via: "operand" as const, value: BAD },
      { via: "flag" as const, flag: "--session-id", value: `${BAD}-acp` },
    ]) {
      const outcome = await resolveTargetOutcome(target);
      assert.equal(outcome.recordId, null);
      assert.equal(outcome.error?.kind, "failed", JSON.stringify(outcome));
      assert.ok(outcome.error?.message?.includes(file), JSON.stringify(outcome));
    }
    // control: an absent id stays not-found on the same store
    const absent = await resolveTargetOutcome({
      via: "operand",
      value: "d6cc6af3-0000-4000-8000-0000000000ff",
    });
    assert.deepEqual(absent.error, { kind: "not-found" });
  });
});

test("armed verdict child: atrium said not-found, the pod's own read fails on an existing record ⇒ podViewDiffers, never the verdict", async () => {
  await withTempHome("acpx-f2-armed-", async () => {
    await seedHot();
    await makeUnreadable(path.join(sessionBaseDir(), `${BAD}.json`));
    disarmTargetVerdictForTests();
    armTargetVerdict({ values: [BAD], kind: "not-found" });
    try {
      const error = await failureOf(() => resolveSessionRecord(BAD));
      assert.ok(!(error instanceof SessionNotFoundError), String(error));
      assert.ok(toldEvents().has("differs"), `told: ${[...toldEvents()].join(",")}`);
      assert.ok(!toldEvents().has("verdict"));
    } finally {
      disarmTargetVerdictForTests();
    }
  });
});
