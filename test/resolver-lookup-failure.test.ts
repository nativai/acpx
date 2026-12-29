// Brick d6cc6af3 (F-2, rule A-52 "a lookup failure is never not-found"): the session resolver must never answer
// "Session not found" for a record that EXISTS but cannot be read. Each leg of `resolveSessionRecordFromDisk` gets a
// committed negative: an existing record made unreadable by a non-ENOENT error raises `SessionLookupError`, never
// `SessionNotFoundError`. Two faults, both of which hold whether or not the suite runs as root (chmod would not bite
// for root):
//   EISDIR  a DIRECTORY at the file's path — for paths the resolver reads by NAME (the direct path and the logs; the
//           archive opens only regular files, so there the same fault is refused as "is a link or no regular file");
//   EIO     an injected `fs.readFile` failure on that one path — for the index leg. ⚠️ DO NOT "simplify" the index rows to
//           the directory fault: the index enumerates regular files only (`listSessionRecordFiles`), so a directory at a
//           record's path reads as a DELETED record, its entry is dropped, and the row goes red with or without the fix.
//
// Controls: an absent id and an over-long operand stay a plain not-found; a whole-store scan over a store holding one
// unreadable record still returns the others (one bad record must not hide the rest).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { SessionLookupError, SessionNotFoundError, SessionResolutionError } from "../src/errors.js";
import { resolveTargetOutcome } from "../src/pod/target-resolver.js";
import {
  armTargetVerdict,
  disarmTargetVerdictForTests,
  toldEvents,
} from "../src/pod/target-verdict.js";
import { zstNameFor } from "../src/session/archive/compressed.js";
import { sessionArchiveDirFor } from "../src/session/archive/paths.js";
import { messagesLogFileName, messagesLogPath } from "../src/session/messages-log.js";
import {
  listSessionIndexEntries,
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

/**
 * Every `fs.readFile` of `file` fails EIO, as a failing disk would; every other path reads normally. The product imports
 * the same `node:fs/promises` object, so this reaches its reads. Returns the restore.
 */
function failReadsWithEio(...files: string[]): () => void {
  const original = fs.readFile.bind(fs);
  const failing = (async (target: Parameters<typeof fs.readFile>[0], options?: unknown) => {
    if (typeof target === "string" && files.includes(target)) {
      throw Object.assign(new Error(`EIO: i/o error, read '${target}'`), { code: "EIO" });
    }
    return await original(target, options as Parameters<typeof fs.readFile>[1]);
  }) as typeof fs.readFile;
  const spy = mock.method(fs, "readFile", failing);
  return () => spy.mock.restore();
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  return await run().then(
    () => assert.fail("expected the lookup to fail"),
    (error: unknown) => error,
  );
}

function assertLookupFailure(error: unknown, file: string, code: RegExp = /EISDIR/): void {
  assert.ok(
    !(error instanceof SessionNotFoundError),
    `an existing but unreadable record answered not-found: ${String(error)}`,
  );
  assert.ok(
    error instanceof SessionLookupError,
    `expected SessionLookupError, got ${String(error)}`,
  );
  assert.equal(error.filePath, file);
  assert.match(error.message, code);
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
    const restore = failReadsWithEio(file);
    try {
      // by ACP id (the exact leg) and by a unique suffix (the suffix leg): the direct path `<operand>.json` is absent
      // (ENOENT, a miss), so only the index can find the record
      for (const operand of [`${BAD}-acp`, BAD.slice(-14)]) {
        assertLookupFailure(await failureOf(() => resolveSessionRecord(operand)), file, /EIO/);
      }
    } finally {
      restore();
    }
  });
});

test("index fixture: a DIRECTORY at a record's path is no index entry at all — why the index rows inject EIO instead", async () => {
  await withTempHome("acpx-f2-index-fixture-", async () => {
    await seedHot();
    assert.ok((await listSessionIndexEntries()).some((entry) => entry.acpxRecordId === BAD));
    await makeUnreadable(path.join(sessionBaseDir(), `${BAD}.json`));
    assert.ok(!(await listSessionIndexEntries()).some((entry) => entry.acpxRecordId === BAD));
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

// G1: several index matches. The three records share the suffix `SHARED`; no other record in the store ends in it.
const SHARED = "00000000c0de";
const SIBLINGS = ["8001", "8002", "8003"].map((part) => `d6cc6af3-0000-4000-${part}-${SHARED}`);

async function seedSiblings(): Promise<string[]> {
  await writeRecord(sessionBaseDir(), GOOD);
  for (const id of SIBLINGS) {
    await writeRecord(sessionBaseDir(), id);
  }
  await rebuildSessionIndex(sessionBaseDir(), "test seed");
  return SIBLINGS.map((id) => path.join(sessionBaseDir(), `${id}.json`));
}

for (const unreadable of [1, 2]) {
  test(`index leg, several matches: a suffix matching 3 records with ${unreadable} unreadable raises SessionLookupError — never a resolve, never ambiguous`, async () => {
    await withTempHome(`acpx-f2-siblings-${unreadable}-`, async () => {
      const files = await seedSiblings();
      const failing = files.slice(0, unreadable);
      const restore = failReadsWithEio(...failing);
      try {
        // ⚠️ the unfixed leg dropped the unreadable bodies: with 1 of 3 it said "ambiguous" over the two it could read,
        // and with 2 of 3 it RESOLVED to the one readable record — possibly the wrong one, at rc 0
        const error = await failureOf(() => resolveSessionRecord(SHARED));
        assert.ok(
          !(error instanceof SessionResolutionError),
          `answered ambiguous: ${String(error)}`,
        );
        assert.ok(
          error instanceof SessionLookupError,
          `expected SessionLookupError, got ${String(error)}`,
        );
        assert.ok(failing.includes(error.filePath), error.filePath);
        assert.match(error.message, /EIO/);
      } finally {
        restore();
      }
    });
  });
}

test("control: a suffix matching 3 readable records is still ambiguous (the sibling fixture really matches 3)", async () => {
  await withTempHome("acpx-f2-siblings-ok-", async () => {
    await seedSiblings();
    const error = await failureOf(() => resolveSessionRecord(SHARED));
    assert.ok(error instanceof SessionResolutionError, String(error));
    assert.ok(!(error instanceof SessionLookupError));
  });
});

// G2: the archive leg's messages log, plain or compressed. Both forms are read through `readArchivedFileVerified`.
for (const form of ["plain", "zst"] as const) {
  test(`archive leg: an archived record whose ${form} messages log cannot be read raises SessionLookupError naming the log, never not-found`, async () => {
    await withTempHome(`acpx-f2-archive-log-${form}-`, async () => {
      await seedHot();
      const archiveDir = sessionArchiveDirFor(sessionBaseDir());
      const id = "d6cc6af3-0000-4000-8000-0000000000a3";
      await writeRecord(archiveDir, id);
      const plainLog = path.join(archiveDir, messagesLogFileName(id));
      const log =
        form === "plain" ? plainLog : path.join(archiveDir, zstNameFor(messagesLogFileName(id)));
      if (form === "zst") {
        await fs.rm(plainLog); // only the compressed form is on disk
        await fs.writeFile(log, "");
      }
      await makeUnreadable(log);
      assertLookupFailure(
        await failureOf(() => resolveSessionRecord(id)),
        log,
        /is a link or no regular file/,
      );
    });
  });
}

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
    const restore = failReadsWithEio(file);
    try {
      for (const target of [
        { via: "operand" as const, value: BAD },
        { via: "flag" as const, flag: "--session-id", value: `${BAD}-acp` },
      ]) {
        const outcome = await resolveTargetOutcome(target);
        assert.equal(outcome.recordId, null);
        assert.equal(outcome.error?.kind, "failed", JSON.stringify(outcome));
        assert.ok(outcome.error?.message?.includes(file), JSON.stringify(outcome));
        assert.match(outcome.error?.message ?? "", /EIO/);
      }
    } finally {
      restore();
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
