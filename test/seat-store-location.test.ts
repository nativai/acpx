import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ownTargetRecordId } from "../src/pod/own-target.js";
import { agentPodName } from "../src/pod/placement.js";
import {
  controlStateDir,
  legacySeatStorePath,
  locateSeatStore,
  locateSeatStoreSync,
  resetSeatStoreRefusalWarnings,
  SEAT_STORE_FAILED_CLOSED_TOKEN,
  SEAT_STORE_UNSTAMPED_TOKEN,
  isSeatStoreTombstone,
  seatStoreStampPath,
  seatStoreStampPayload,
  seatStoreTombstonePayload,
  sessionDirOfSeatStorePath,
} from "../src/session/persistence/seat-store-location.js";
import {
  controlInitSeatStore,
  readSeatStore,
  seatStoreLockPath,
  SeatStoreUnwritableError,
  seatStorePath,
  withSeatStoreWrite,
  type SeatRecord,
} from "../src/session/persistence/seat-store.js";
import { runSeatBackfill } from "../src/session/seat-backfill.js";

// brick 201a9307 — the seat store lives in its own directory (`<acpx home>/control/`), so infra can mount it
// read-only in agent pods. Rows: the migration, the ENOENT-only fallback, the unstamped-file refusal, the lock.

const REAL = "11111111-1111-4111-8111-111111111111";
const PLANTED = "99999999-9999-4999-8999-999999999999";
const NEW_SEAT = "22222222-2222-4222-8222-222222222222";

function seat(seatId: string, holder: string, nextOrdinal = 1): SeatRecord {
  return {
    seatId,
    createdAt: "2026-12-05T00:00:00.000Z",
    activeHolderId: holder,
    nextOrdinal,
    closedAt: null,
    name: undefined,
    brickId: undefined,
    favorite: false,
  };
}

function persisted(seatId: string, holder: string): string {
  return `${JSON.stringify({
    [seatId]: {
      seat_id: seatId,
      created_at: "2026-12-05T00:00:00.000Z",
      active_holder_id: holder,
      next_ordinal: 1,
      closed_at: null,
    },
  })}\n`;
}

async function tempSessions(): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-seat-store-location-"));
  const dir = path.join(base, "sessions");
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function addSeat(dir: string, seatId: string, holder: string): Promise<void> {
  await withSeatStoreWrite(dir, (store) => ({
    mutation: {
      kind: "write",
      seats: new Map([...store.seats, [seatId, seat(seatId, holder)]]),
    },
    result: undefined,
  }));
}

async function exists(file: string): Promise<boolean> {
  return await fs.access(file).then(
    () => true,
    () => false,
  );
}

/** Capture what the code writes to stderr while `body` runs. */
async function withStderr(body: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await body();
  } finally {
    process.stderr.write = original;
  }
  return chunks.join("");
}

async function plantStamp(
  dir: string,
  phase: "migrating" | "migrated" = "migrated",
): Promise<void> {
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.writeFile(seatStoreStampPath(dir), seatStoreStampPayload(phase), "utf8");
}

test("PATH · the store file is <control dir>/seats.json, OUTSIDE the sessions dir, and its lock is in the same directory", async () => {
  const dir = await tempSessions();
  assert.equal(controlStateDir(dir), path.join(path.dirname(dir), "control"));
  assert.equal(seatStorePath(dir), path.join(path.dirname(dir), "control", "seats.json"));
  assert.equal(seatStoreLockPath(dir), path.join(path.dirname(dir), "control", "seats.json.lock"));
  assert.equal(
    seatStorePath(dir).startsWith(`${dir}${path.sep}`),
    false,
    "never under the sessions dir",
  );
  assert.equal(legacySeatStorePath(dir), path.join(dir, "seats.json"));
});

test("FRESH · the first write on a box with no store creates the store file, its stamp and a tombstone at the old path", async () => {
  const dir = await tempSessions();
  await addSeat(dir, REAL, "holder-a");
  assert.equal(await exists(seatStorePath(dir)), true);
  assert.equal(await exists(seatStoreStampPath(dir)), true);
  // The old path holds a TOMBSTONE, never a store: nothing can be planted there and read.
  assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
  assert.equal(
    JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase,
    "migrated",
    "the stamp is upgraded once the file and the tombstone exist",
  );
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
});

test("LOCK · the seat lock is taken inside control/, never beside the legacy file", async () => {
  const dir = await tempSessions();
  let lockInNewDir = false;
  let lockInOldDir = true;
  await withSeatStoreWrite(dir, () => {
    lockInNewDir = fsSync.existsSync(path.join(controlStateDir(dir), "seats.json.lock"));
    lockInOldDir = fsSync.existsSync(path.join(dir, "seats.json.lock"));
    return { mutation: { kind: "no-change" }, result: undefined } as never;
  });
  assert.equal(
    lockInNewDir,
    true,
    "the lock lives in the store directory (it moves with the file)",
  );
  assert.equal(lockInOldDir, false, "no lock at the old path");
});

test("MIGRATION · the first write copies the legacy store into control/, tombstones the old file, keeps its bytes as a rollback copy no reader reads, and is idempotent", async () => {
  const dir = await tempSessions();
  const legacyBytes = persisted(REAL, "holder-a");
  await fs.writeFile(legacySeatStorePath(dir), legacyBytes, "utf8");
  // Before any write: the legacy file answers (ENOENT fallback).
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
  assert.equal(await exists(seatStorePath(dir)), false, "a read never migrates");

  await addSeat(dir, NEW_SEAT, "holder-b");
  const migrated = await readSeatStore(dir);
  assert.deepEqual([...migrated.seats.keys()].toSorted(), [REAL, NEW_SEAT].toSorted());
  assert.equal(migrated.storePath, seatStorePath(dir));
  // (b) the legacy file is a TOMBSTONE; its bytes live on under a name no reader reads (the rollback copy).
  const tomb = await fs.readFile(legacySeatStorePath(dir), "utf8");
  assert.equal(isSeatStoreTombstone(tomb), true);
  const rollbackName = (JSON.parse(tomb) as Array<{ rollbackCopy: string }>)[0].rollbackCopy;
  assert.match(rollbackName, /^seats\.json\.pre-control-/);
  assert.equal(await fs.readFile(path.join(dir, rollbackName), "utf8"), legacyBytes);

  // Idempotent: the store file now exists, so a later change of the legacy file is NOT copied again.
  await fs.writeFile(legacySeatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  await addSeat(dir, "33333333-3333-4333-8333-333333333333", "holder-c");
  const after = await readSeatStore(dir);
  assert.equal(
    after.seats.has(PLANTED),
    false,
    "the legacy file is never read once the store file exists",
  );
  assert.equal(after.seats.size, 3);
});

test("MIGRATION · a no-change hold on a not-yet-migrated box still migrates (the first seat write of any kind)", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  assert.equal(await exists(seatStorePath(dir)), true);
  assert.equal(await exists(seatStoreStampPath(dir)), true);
});

test("MIGRATION · a legacy file that does not parse is NOT migrated: the write fails closed on it, the store file is not created", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), "{ not json", "utf8");
  await assert.rejects(addSeat(dir, REAL, "holder-a"), (error: unknown) => {
    assert.ok(error instanceof SeatStoreUnwritableError);
    assert.match((error as Error).message, new RegExp(path.join(dir, "seats.json")));
    return true;
  });
  assert.equal(await exists(seatStorePath(dir)), false);
  assert.equal(await fs.readFile(legacySeatStorePath(dir), "utf8"), "{ not json");
});

test("MIGRATION · a crash between the stamp (migrating) and the file reads as the pre-migration world and migrates again", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir, "migrating");
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
  await addSeat(dir, NEW_SEAT, "holder-b");
  assert.equal((await readSeatStore(dir)).seats.size, 2);
  assert.equal((await readSeatStore(dir)).storePath, seatStorePath(dir));
  assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
});

test("MIGRATION · a crash after the file but before the tombstone (migrating stamp, file, real legacy) is finished by the next write", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir, "migrating");
  await fs.writeFile(seatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
  assert.equal(JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase, "migrated");
  assert.equal((await fs.readdir(dir)).filter((n) => n.includes("pre-control")).length, 1);
});

// ─── FAIL CLOSED after migration (#16's required change) ────────────────────────────────────────────────────────

async function migrated(dir: string): Promise<void> {
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await addSeat(dir, NEW_SEAT, "holder-b");
}

test("CLOSED · (a) after migration, a REMOVED store file with a PLANTED legacy file errors loudly and the legacy file is never read", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await migrated(dir);
  await fs.rm(seatStorePath(dir));
  await fs.writeFile(legacySeatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  let store: Awaited<ReturnType<typeof readSeatStore>> | undefined;
  const stderr = await withStderr(async () => {
    store = await readSeatStore(dir);
    await assert.rejects(
      addSeat(dir, "44444444-4444-4444-8444-444444444444", "x"),
      SeatStoreUnwritableError,
    );
  });
  assert.equal(store?.fileState, "unreadable");
  assert.equal(store?.seats.has(PLANTED), false, "the planted row is never resolved");
  assert.match(stderr, new RegExp(SEAT_STORE_FAILED_CLOSED_TOKEN));
  assert.equal((await locateSeatStore(dir)).kind, "closed");
  assert.equal(locateSeatStoreSync(dir).kind, "closed");
  assert.equal(
    await exists(seatStorePath(dir)),
    false,
    "a refused write does not recreate the store",
  );
});

test("CLOSED · (a) a stamp that says migrated with the store file gone fails closed even when the legacy file is absent", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await plantStamp(dir, "migrated");
  const stderr = await withStderr(async () => {
    assert.equal((await readSeatStore(dir)).fileState, "unreadable");
  });
  assert.match(stderr, new RegExp(SEAT_STORE_FAILED_CLOSED_TOKEN));
});

test("CLOSED · (b) a pod without the mount renames control/ away (stamp gone too) and plants the legacy file: the TOMBSTONE still refuses", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await migrated(dir);
  const tomb = await fs.readFile(legacySeatStorePath(dir), "utf8");
  await fs.rename(controlStateDir(dir), `${controlStateDir(dir)}-moved`);
  // the tombstone is still where the migration left it
  const stderr = await withStderr(async () => {
    const store = await readSeatStore(dir);
    assert.equal(store.fileState, "unreadable");
    assert.equal(store.seats.size, 0);
  });
  assert.match(stderr, new RegExp(SEAT_STORE_FAILED_CLOSED_TOKEN));
  assert.equal(await fs.readFile(legacySeatStorePath(dir), "utf8"), tomb);
});

test("CLOSED · (b) a tombstoned legacy file is never read as a store, by any reader, in any location kind", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), seatStoreTombstonePayload(null), "utf8");
  await withStderr(async () => {
    assert.equal((await locateSeatStore(dir)).kind, "closed");
    assert.equal(locateSeatStoreSync(dir).kind, "closed");
    assert.equal((await readSeatStore(dir)).fileState, "unreadable");
    // an UNSTAMPED store file beside a tombstone: still closed (the legacy leg is the tombstone)
    await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    assert.equal((await locateSeatStore(dir)).kind, "closed");
    assert.equal((await readSeatStore(dir)).seats.size, 0);
  });
});

// Crash matrix: stamp(migrating) → file (link) → rollback copy → tombstone → stamp(migrated). Each state below is what a crash
// after that step leaves; the next seat write must finish the migration, and until then readers must answer correctly.

async function expectMigrated(dir: string): Promise<void> {
  assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
  assert.equal(JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase, "migrated");
  const store = await readSeatStore(dir);
  assert.equal(store.fileState, "ok");
  assert.equal(store.storePath, seatStorePath(dir));
  assert.equal(store.seats.get(REAL)?.activeHolderId, "holder-a");
}

test("CRASH · after the stamp (migrating), before the file: readers use the legacy file, the next write completes it", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir, "migrating");
  assert.equal((await locateSeatStore(dir)).kind, "legacy-fallback");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  await expectMigrated(dir);
});

test("CRASH · after the file, before the rollback copy and tombstone: the store file is the store, the next write completes it", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir, "migrating");
  await fs.writeFile(seatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  assert.equal((await locateSeatStore(dir)).kind, "store");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  await expectMigrated(dir);
});

test("CRASH · after the rollback copy, before the tombstone: the next write completes it (a second copy is harmless)", async () => {
  const dir = await tempSessions();
  const bytes = persisted(REAL, "holder-a");
  await fs.writeFile(legacySeatStorePath(dir), bytes, "utf8");
  await fs.writeFile(
    path.join(dir, "seats.json.pre-control-20261205T000000000Z-deadbeef"),
    bytes,
    "utf8",
  );
  await plantStamp(dir, "migrating");
  await fs.writeFile(seatStorePath(dir), bytes, "utf8");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  await expectMigrated(dir);
});

test("CRASH · after the tombstone, before the stamp upgrade: the next write upgrades the stamp, nothing else changes", async () => {
  const dir = await tempSessions();
  const bytes = persisted(REAL, "holder-a");
  await plantStamp(dir, "migrating");
  await fs.writeFile(seatStorePath(dir), bytes, "utf8");
  await fs.writeFile(
    legacySeatStorePath(dir),
    seatStoreTombstonePayload("seats.json.pre-control-x"),
    "utf8",
  );
  assert.equal((await locateSeatStore(dir)).kind, "store");
  const tomb = await fs.readFile(legacySeatStorePath(dir), "utf8");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  await expectMigrated(dir);
  assert.equal(
    await fs.readFile(legacySeatStorePath(dir), "utf8"),
    tomb,
    "the tombstone is not rewritten",
  );
});

test("CRASH · re-running a finished migration is a no-op (idempotent): no new rollback copy, same bytes", async () => {
  const dir = await tempSessions();
  await migrated(dir);
  const before = (await fs.readdir(dir)).toSorted();
  const store = await fs.readFile(seatStorePath(dir), "utf8");
  await withSeatStoreWrite(
    dir,
    () => ({ mutation: { kind: "no-change" }, result: undefined }) as never,
  );
  assert.deepEqual((await fs.readdir(dir)).toSorted(), before);
  assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), store);
});

test("CLOSED · a DANGLING SYMLINK at control/seats.json after migration is a loud error, never a fallback", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await migrated(dir);
  await fs.rm(seatStorePath(dir));
  await fs.symlink(path.join(dir, "nowhere.json"), seatStorePath(dir));
  await fs.writeFile(legacySeatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  const stderr = await withStderr(async () => {
    const store = await readSeatStore(dir);
    assert.equal(store.fileState, "unreadable");
    assert.equal(store.seats.has(PLANTED), false);
  });
  assert.match(stderr, new RegExp(SEAT_STORE_FAILED_CLOSED_TOKEN));
});

test("CLOSED · a dangling symlink with only the tombstone left (stamp gone too) is closed as well", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), seatStoreTombstonePayload(null), "utf8");
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.symlink(path.join(dir, "nowhere.json"), seatStorePath(dir));
  await withStderr(async () => {
    assert.equal((await readSeatStore(dir)).fileState, "unreadable");
  });
});

test("CLOSED · a dangling symlink at control/seats.json BEFORE the migration is REPLACED by the copy (rename, never followed), not read", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.symlink(path.join(dir, "nowhere.json"), seatStorePath(dir));
  await addSeat(dir, NEW_SEAT, "x");
  assert.equal((await fs.lstat(seatStorePath(dir))).isSymbolicLink(), false);
  assert.equal((await readSeatStore(dir)).seats.size, 2);
  assert.equal(
    await exists(path.join(dir, "nowhere.json")),
    false,
    "nothing was written through the link",
  );
});

test("CLOSED · the tombstone is not a store to a parser: a pre-update reader sees it malformed and refuses to write", async () => {
  const { parseSeatStore } = await import("../src/session/persistence/seat-store.js");
  assert.equal(parseSeatStore(seatStoreTombstonePayload("x"), "/x").fileState, "malformed");
});

test("CLOSED · pre-migration (no control/, no stamp, real legacy file) still works as before", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  assert.equal((await locateSeatStore(dir)).kind, "legacy-fallback");
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
  // an empty control/ (infra step 1) changes nothing
  await fs.mkdir(path.dirname(seatStorePath(dir)));
  assert.equal((await locateSeatStore(dir)).kind, "legacy-fallback");
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
});

test("CLOSED · the OWN-TARGET reader (sync) refuses the planted legacy file after migration", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  const own = "aaaaaaaa-1111-4222-8333-444444444444";
  const pod = agentPodName(own);
  fsSync.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ entries: [] }));
  await migrated(dir);
  await fs.rm(seatStorePath(dir));
  fsSync.writeFileSync(
    legacySeatStorePath(dir),
    JSON.stringify({ [REAL]: { active_holder_id: own } }),
  );
  await withStderr(async () => {
    assert.equal(ownTargetRecordId({ via: "flag", flag: "--seat", value: REAL }, pod, dir), null);
  });
});

test("FALLBACK · ONLY on ENOENT: a MALFORMED store file does not fall back to a (valid) legacy file", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir);
  await fs.writeFile(seatStorePath(dir), "{ not json", "utf8");
  const store = await readSeatStore(dir);
  assert.equal(store.fileState, "malformed");
  assert.equal(store.seats.size, 0, "the legacy rows were NOT read");
  assert.equal(store.storePath, seatStorePath(dir));
  await assert.rejects(addSeat(dir, NEW_SEAT, "x"), SeatStoreUnwritableError);
});

test("FALLBACK · ONLY on ENOENT: an UNREADABLE store file (a directory in its place) does not fall back either", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir);
  await fs.mkdir(seatStorePath(dir));
  const store = await readSeatStore(dir);
  assert.equal(store.fileState, "unreadable");
  assert.equal(store.seats.size, 0);
});

test("FALLBACK · ENOENT does fall back: the legacy file answers, and the sync twin agrees", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  assert.deepEqual(await locateSeatStore(dir), {
    kind: "legacy-fallback",
    file: legacySeatStorePath(dir),
  });
  assert.deepEqual(locateSeatStoreSync(dir), {
    kind: "legacy-fallback",
    file: legacySeatStorePath(dir),
  });
});

test("UNSTAMPED · a store file acpx did not write is REFUSED loudly: the legacy file is read and written, the planted file is never used or touched", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  const legacyBytes = persisted(REAL, "holder-a");
  const plantedBytes = persisted(PLANTED, "intruder");
  await fs.writeFile(legacySeatStorePath(dir), legacyBytes, "utf8");
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.writeFile(seatStorePath(dir), plantedBytes, "utf8"); // no stamp

  let seen: ReadonlyMap<string, SeatRecord> = new Map();
  const stderr = await withStderr(async () => {
    seen = (await readSeatStore(dir)).seats;
    await addSeat(dir, NEW_SEAT, "holder-b");
  });
  assert.deepEqual([...seen.keys()], [REAL], "the planted row is not resolved");
  assert.match(stderr, new RegExp(SEAT_STORE_UNSTAMPED_TOKEN));
  assert.equal(
    stderr.split(SEAT_STORE_UNSTAMPED_TOKEN).length - 1,
    1,
    "announced once per process, not per read",
  );
  assert.equal(
    await fs.readFile(seatStorePath(dir), "utf8"),
    plantedBytes,
    "the planted file is left as found",
  );
  assert.equal(
    await exists(seatStoreStampPath(dir)),
    false,
    "no stamp is written over an unrecognised file",
  );
  const legacy = JSON.parse(await fs.readFile(legacySeatStorePath(dir), "utf8")) as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    Object.keys(legacy).toSorted(),
    [REAL, NEW_SEAT].toSorted(),
    "writes continue in the legacy file",
  );
  assert.equal(locateSeatStoreSync(dir).kind, "legacy-refused");
});

test("UNSTAMPED · with no legacy file the refusal reads as an absent store and the write goes to the legacy path", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  await withStderr(async () => {
    const store = await readSeatStore(dir);
    assert.equal(store.fileState, "absent");
    assert.equal(store.seats.size, 0);
    await addSeat(dir, REAL, "holder-a");
  });
  assert.equal(await exists(legacySeatStorePath(dir)), true);
  assert.equal((await readSeatStore(dir)).seats.has(PLANTED), false);
});

test("UNSTAMPED · an invalid stamp (not acpx's JSON) is no stamp", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  await fs.writeFile(seatStoreStampPath(dir), "ok", "utf8");
  await withStderr(async () => {
    assert.equal((await locateSeatStore(dir)).kind, "legacy-refused");
  });
});

test("OWN-TARGET · the pod's synchronous seat lookup follows the same rules: store file, legacy fallback, planted refusal", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  const own = "aaaaaaaa-1111-4222-8333-444444444444";
  const other = "cccccccc-0000-4000-8000-000000000a99";
  const pod = agentPodName(own);
  const isOwn = (): boolean =>
    ownTargetRecordId({ via: "flag", flag: "--seat", value: REAL }, pod, dir) === own;
  fsSync.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ entries: [] }));
  // legacy fallback (no store file)
  fsSync.writeFileSync(
    legacySeatStorePath(dir),
    JSON.stringify({ [REAL]: { active_holder_id: own } }),
  );
  assert.equal(isOwn(), true, "ENOENT: the legacy file answers");
  // a stamped store file wins over the legacy one
  fsSync.mkdirSync(path.dirname(seatStorePath(dir)), { recursive: true });
  fsSync.writeFileSync(seatStoreStampPath(dir), seatStoreStampPayload());
  fsSync.writeFileSync(seatStorePath(dir), JSON.stringify({ [REAL]: { active_holder_id: other } }));
  assert.equal(
    isOwn(),
    false,
    "the store file names another holder, and the legacy row is not consulted",
  );
  // without the stamp the store file is not believed: back to the legacy file
  fsSync.rmSync(seatStoreStampPath(dir));
  await withStderr(async () => {
    assert.equal(isOwn(), true);
  });
});

// ─── WHERE the control state lives ───────────────────────────────────────────────────────────────────────────────

test("WHERE · the control directory is a DIRECT CHILD of the acpx home: ~/.acpx/sessions maps to ~/.acpx/control", () => {
  assert.equal(controlStateDir("/home/node/.acpx/sessions"), "/home/node/.acpx/control");
  assert.equal(seatStorePath("/home/node/.acpx/sessions"), "/home/node/.acpx/control/seats.json");
  assert.equal(
    seatStoreLockPath("/home/node/.acpx/sessions"),
    "/home/node/.acpx/control/seats.json.lock",
  );
  assert.equal(
    sessionDirOfSeatStorePath("/home/node/.acpx/control/seats.json"),
    "/home/node/.acpx/sessions",
  );
});

// ─── POD PLACEMENT and `acpx seats control-init` ─────────────────────────────────────────────────────────────────

async function asPodPlacement<T>(body: () => Promise<T>): Promise<T> {
  const saved = process.env.ACPX_OWNER_PLACEMENT;
  process.env.ACPX_OWNER_PLACEMENT = "pod";
  try {
    return await body();
  } finally {
    if (saved === undefined) {
      delete process.env.ACPX_OWNER_PLACEMENT;
    } else {
      process.env.ACPX_OWNER_PLACEMENT = saved;
    }
  }
}

/** A box in pod placement: infra created `control/` EMPTY (the read-only bind in the pods); a legacy store holds the seats. */
async function podBox(): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-podbox-"));
  const sessions = path.join(base, ".acpx", "sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(path.join(base, ".acpx", "control"));
  await fs.writeFile(legacySeatStorePath(sessions), persisted(REAL, "holder-a"), "utf8");
  return sessions;
}

test("INIT · pod placement BEFORE init: seat writes keep using the legacy file and never touch control/ (no auto-migration)", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    // a pod planted control/ before the bind
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    const control = controlStateDir(dir);
    const before = await fs.readdir(control);
    await withStderr(async () => {
      await addSeat(dir, NEW_SEAT, "holder-b");
    });
    assert.deepEqual(await fs.readdir(control), before, "control/ was not touched by the write");
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), persisted(PLANTED, "intruder"));
    const legacy = JSON.parse(await fs.readFile(legacySeatStorePath(dir), "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(legacy).toSorted(), [REAL, NEW_SEAT].toSorted());
    await withStderr(async () => {
      assert.equal(
        (await readSeatStore(dir)).seats.has(PLANTED),
        false,
        "the planted row is never resolved",
      );
    });
  });
});

test("INIT · refused without --pods-recycled, and nothing changes", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: false }), /--pods-recycled/);
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), persisted(PLANTED, "intruder"));
  });
});

test("INIT · a SYMLINKED control/ STOPS the init, loudly, changing nothing", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-elsewhere-"));
    await fs.writeFile(path.join(elsewhere, "keep.txt"), "x", "utf8");
    await fs.rmdir(controlStateDir(dir));
    await fs.symlink(elsewhere, controlStateDir(dir));
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /symbolic link/);
    assert.equal(
      await fs.readFile(path.join(elsewhere, "keep.txt"), "utf8"),
      "x",
      "nothing was wiped through the link",
    );
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), false);
  });
});

test("INIT · control/ missing in pod placement STOPS (infra creates it; acpx never does); a plain file STOPS too", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.rmdir(controlStateDir(dir));
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /does not exist/);
    assert.equal(await exists(controlStateDir(dir)), false, "acpx did not create it");
    await fs.writeFile(controlStateDir(dir), "x", "utf8");
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /not a directory/);
  });
});

test("INIT · with NO stamp, wipes planted contents (file, symlink, hard link, subdirectory), COPIES the legacy store (new inode, nlink 1), tombstones, never replaces the directory", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    const control = controlStateDir(dir);
    const dirInode = (await fs.stat(control)).ino;
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    await fs.symlink(path.join(dir, "nowhere"), path.join(control, "link"));
    await fs.link(legacySeatStorePath(dir), path.join(control, "hard"));
    await fs.mkdir(path.join(control, "sidecars"));
    const legacyInode = (await fs.stat(legacySeatStorePath(dir))).ino;
    const legacyBytes = await fs.readFile(legacySeatStorePath(dir), "utf8");

    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.action, "initialized");
    assert.deepEqual(result.wiped, ["hard", "link", "seats.json", "sidecars"]);
    const st = await fs.stat(seatStorePath(dir));
    assert.equal(st.nlink, 1);
    assert.notEqual(st.ino, legacyInode, "the store is a COPY, not a link to the legacy inode");
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), legacyBytes);
    assert.equal((await fs.stat(control)).ino, dirInode, "the directory itself was never replaced");
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
    assert.equal(JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase, "migrated");
    assert.deepEqual(
      (await fs.readdir(control)).filter((n) => !n.startsWith("seats.json.lock")).toSorted(),
      [".migrated-by-acpx", "seats.json"],
    );
    // and the planted rows are not in the store
    assert.equal((await readSeatStore(dir)).seats.has(PLANTED), false);
    assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
  });
});

test("INIT · after init, seat writes and a second init never remove, rename or recreate control/; the second init is a no-op that keeps the live store", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    const control = controlStateDir(dir);
    const dirInode = (await fs.stat(control)).ino;
    await addSeat(dir, NEW_SEAT, "holder-b");
    const store = await fs.readFile(seatStorePath(dir), "utf8");
    const again = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(again.action, "already-initialized");
    assert.deepEqual(again.wiped, []);
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), store);
    assert.equal((await fs.stat(control)).ino, dirInode);
  });
});

test("INIT · crash after the stamp (migrating, no store file): pod writes REFUSE; init STOPS (a stamped control/ is never wiped); removing the stamp by hand and re-running initialises", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await plantStamp(dir, "migrating");
    await assert.rejects(addSeat(dir, NEW_SEAT, "x"), /SEAT_STORE_INIT_IN_PROGRESS/);
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /remove .*by hand/);
    assert.equal(await exists(seatStoreStampPath(dir)), true, "nothing was changed");
    await fs.rm(seatStoreStampPath(dir));
    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.action, "initialized");
    await addSeat(dir, NEW_SEAT, "holder-b");
    assert.equal((await readSeatStore(dir)).seats.size, 2);
  });
});

test("INIT · crash after the store file (migrating stamp, store, legacy still real): init is `tombstone-restored`, the store is untouched, the legacy bytes are kept as evidence", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    const original = await fs.readFile(legacySeatStorePath(dir), "utf8");
    await plantStamp(dir, "migrating");
    await fs.writeFile(seatStorePath(dir), original, "utf8");
    const before = await sha(seatStorePath(dir));
    await withStderr(async () => {
      const result = await controlInitSeatStore(dir, { podsRecycled: true });
      assert.equal(result.action, "tombstone-restored");
      assert.match(result.evidence ?? "", /^seats\.json\.overwritten-/);
      assert.equal(await fs.readFile(path.join(dir, result.evidence ?? ""), "utf8"), original);
    });
    assert.equal(await sha(seatStorePath(dir)), before);
    assert.equal(JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase, "migrated");
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
  });
});

test("INIT · crash after the tombstone (migrating, store file, tombstone): init only finishes, wiping nothing", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await fs.writeFile(seatStoreStampPath(dir), seatStoreStampPayload("migrating"), "utf8");
    const store = await fs.readFile(seatStorePath(dir), "utf8");
    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.action, "completed");
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), store);
    assert.equal(JSON.parse(await fs.readFile(seatStoreStampPath(dir), "utf8")).phase, "migrated");
  });
});

test("INIT · an initialised box whose store file is gone is NOT rebuilt by init (loud refusal)", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await fs.rm(seatStorePath(dir));
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /never rebuilds/);
  });
});

test("INIT · a legacy store that does not parse is not migrated by init", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.writeFile(legacySeatStorePath(dir), "{ not json", "utf8");
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /does not parse/);
  });
});

test("INIT · a box with NO legacy file gets an empty store", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.rm(legacySeatStorePath(dir));
    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.seats, 0);
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
    await addSeat(dir, NEW_SEAT, "holder-b");
  });
});

test("INIT · a writer that waited on the legacy lock re-checks the init state and writes the control store", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    const [, written] = await Promise.all([
      controlInitSeatStore(dir, { podsRecycled: true }),
      addSeat(dir, NEW_SEAT, "holder-b").then(() => true),
    ]);
    assert.equal(written, true);
    const store = await readSeatStore(dir);
    assert.equal(store.storePath, seatStorePath(dir));
    assert.equal(store.seats.size, 2, "no write was lost on either side of the init");
  });
});

// ─── HARD LINKS (condition 4) ────────────────────────────────────────────────────────────────────────────────────

test("HARDLINK · the migration is a COPY: the store's inode differs from the legacy file's and nlink is 1", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  const legacyInode = (await fs.stat(legacySeatStorePath(dir))).ino;
  await addSeat(dir, NEW_SEAT, "holder-b");
  const st = await fs.stat(seatStorePath(dir));
  assert.notEqual(st.ino, legacyInode);
  assert.equal(st.nlink, 1);
});

test("HARDLINK · V9: an extra name made for the legacy file BEFORE migration cannot change the store after it", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await fs.link(legacySeatStorePath(dir), path.join(dir, ".x"));
  await addSeat(dir, NEW_SEAT, "holder-b");
  const before = await fs.readFile(seatStorePath(dir), "utf8");
  await fs.writeFile(path.join(dir, ".x"), persisted(PLANTED, "intruder"), "utf8"); // writes the old inode only
  assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), before);
  assert.equal((await fs.stat(seatStorePath(dir))).nlink, 1);
  assert.equal((await readSeatStore(dir)).seats.has(PLANTED), false);
});

test("HARDLINK · a reader REFUSES a store file with st_nlink != 1, loudly, and never falls back", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await migrated(dir);
  await fs.link(seatStorePath(dir), path.join(dir, "elsewhere-name"));
  await fs.writeFile(legacySeatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
  const stderr = await withStderr(async () => {
    const store = await readSeatStore(dir);
    assert.equal(store.fileState, "unreadable");
    assert.equal(store.seats.size, 0);
    assert.equal((await locateSeatStore(dir)).kind, "closed");
    assert.equal(locateSeatStoreSync(dir).kind, "closed");
    await assert.rejects(
      addSeat(dir, "55555555-5555-4555-8555-555555555555", "x"),
      SeatStoreUnwritableError,
    );
  });
  assert.match(stderr, /SEAT_STORE_HARDLINK_REFUSED/);
});

test("HARDLINK · a SYMLINKED control directory, or a symlinked store file, after init is refused", async () => {
  resetSeatStoreRefusalWarnings();
  const dir = await tempSessions();
  await migrated(dir);
  const store = seatStorePath(dir);
  await fs.rename(store, `${store}.real`);
  await fs.symlink(`${store}.real`, store);
  await withStderr(async () => {
    assert.equal((await readSeatStore(dir)).fileState, "unreadable");
  });
  await fs.rm(store);
  await fs.rename(`${store}.real`, store);
  const control = controlStateDir(dir);
  await fs.rename(control, `${control}-real`);
  await fs.symlink(`${control}-real`, control);
  resetSeatStoreRefusalWarnings();
  const stderr = await withStderr(async () => {
    assert.equal((await readSeatStore(dir)).fileState, "unreadable");
  });
  assert.match(stderr, /SEAT_STORE_NOT_REGULAR_REFUSED/);
});

test("STRICT · pod placement: a FORGED stamp + store planted in control/ before init is never trusted by a reader; the roll's step 2b (not init) removes it, and the first init then reports `initialized`", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await fs.writeFile(seatStoreStampPath(dir), seatStoreStampPayload("migrated"), "utf8");
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    const stderr = await withStderr(async () => {
      const store = await readSeatStore(dir);
      assert.equal(
        store.fileState,
        "unreadable",
        "a forged `migrated` stamp makes the read fail closed, never trusted",
      );
      assert.equal(store.seats.has(PLANTED), false);
      assert.equal((await locateSeatStore(dir)).kind, "closed");
    });
    assert.match(stderr, new RegExp(SEAT_STORE_FAILED_CLOSED_TOKEN));
    // ROLL-ORDER step 2b: remove the CONTENTS of control/ by hand, never the directory
    for (const name of await fs.readdir(controlStateDir(dir))) {
      await fs.rm(path.join(controlStateDir(dir), name), { recursive: true, force: true });
    }
    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.action, "initialized");
    assert.deepEqual(result.wiped, []);
    const store = await readSeatStore(dir);
    assert.equal(store.seats.has(PLANTED), false);
    assert.equal(store.seats.get(REAL)?.activeHolderId, "holder-a");
  });
});

test("STRICT · pod placement: a forged `migrating` stamp + store (no tombstone) is ignored: the legacy file still answers", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.writeFile(seatStoreStampPath(dir), seatStoreStampPayload("migrating"), "utf8");
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    const store = await readSeatStore(dir);
    assert.equal(store.seats.has(PLANTED), false);
    assert.equal(store.seats.get(REAL)?.activeHolderId, "holder-a");
  });
});

test("STRICT · pod placement: an OVERWRITTEN tombstone (a planted real legacy file) with a genuine stamp fails closed", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await fs.writeFile(legacySeatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    await withStderr(async () => {
      const store = await readSeatStore(dir);
      assert.equal(store.fileState, "unreadable");
      assert.equal(store.seats.has(PLANTED), false);
    });
  });
});

// ─── ROUND 2 (ruling of 2026-12-06) ──────────────────────────────────────────────────────────────────────────────

async function sha(file: string): Promise<string> {
  return createHash("sha256")
    .update(await fs.readFile(file))
    .digest("hex");
}

test("R2a · after init, a pod overwrites the tombstone with a forged real store: readers are closed, control-init says `tombstone-restored`, the live store's sha256 is unchanged, no reader honours the forged bytes at any point, the evidence file holds them", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await addSeat(dir, NEW_SEAT, "holder-b"); // a post-init write the forged legacy file knows nothing of
    const live = await sha(seatStorePath(dir));
    const dirInode = (await fs.stat(controlStateDir(dir))).ino;
    const forged = persisted(PLANTED, "intruder");
    await fs.writeFile(legacySeatStorePath(dir), forged, "utf8");
    await withStderr(async () => {
      assert.equal((await readSeatStore(dir)).fileState, "unreadable", "closed before the repair");
      assert.equal((await locateSeatStore(dir)).kind, "closed");
      const result = await controlInitSeatStore(dir, { podsRecycled: true });
      assert.equal(result.action, "tombstone-restored");
      assert.deepEqual(result.wiped, []);
      assert.match(result.evidence ?? "", /^seats\.json\.overwritten-\d+T\d+Z-[0-9a-f]{8}$/);
      assert.equal(await fs.readFile(path.join(dir, result.evidence ?? ""), "utf8"), forged);
    });
    assert.equal(await sha(seatStorePath(dir)), live, "the live store is byte-identical");
    assert.equal((await fs.stat(controlStateDir(dir))).ino, dirInode);
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
    const after = await readSeatStore(dir);
    assert.equal(after.fileState, "ok");
    assert.equal(after.seats.has(PLANTED), false);
    assert.equal(after.seats.size, 2, "the post-init write is still there");
    // and a re-run is now a plain no-op
    assert.equal(
      (await controlInitSeatStore(dir, { podsRecycled: true })).action,
      "already-initialized",
    );
  });
});

test("R2a · the tombstone DELETED (not overwritten) is restored the same way, with no evidence file", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    const live = await sha(seatStorePath(dir));
    await fs.rm(legacySeatStorePath(dir));
    await withStderr(async () => {
      const result = await controlInitSeatStore(dir, { podsRecycled: true });
      assert.equal(result.action, "tombstone-restored");
      assert.equal(result.evidence, undefined);
    });
    assert.equal(await sha(seatStorePath(dir)), live);
    assert.equal(isSeatStoreTombstone(await fs.readFile(legacySeatStorePath(dir), "utf8")), true);
  });
});

test("R2b · an INVALID stamp file makes control-init STOP, nothing changed; so does an unreadable one", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    await fs.writeFile(seatStoreStampPath(dir), "not a stamp", "utf8");
    await fs.writeFile(seatStorePath(dir), persisted(PLANTED, "intruder"), "utf8");
    const legacyBefore = await fs.readFile(legacySeatStorePath(dir), "utf8");
    const control = controlStateDir(dir);
    const before = (await fs.readdir(control)).toSorted();
    await assert.rejects(
      controlInitSeatStore(dir, { podsRecycled: true }),
      /exists but is not a stamp/,
    );
    assert.deepEqual((await fs.readdir(control)).toSorted(), before, "nothing wiped");
    assert.equal(await fs.readFile(seatStoreStampPath(dir), "utf8"), "not a stamp");
    assert.equal(await fs.readFile(legacySeatStorePath(dir), "utf8"), legacyBefore);
    // unreadable: a directory where the stamp should be
    await fs.rm(seatStoreStampPath(dir));
    await fs.mkdir(seatStoreStampPath(dir));
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /could not be read/);
    assert.equal(await fs.readFile(legacySeatStorePath(dir), "utf8"), legacyBefore);
    assert.equal(await exists(seatStorePath(dir)), true, "the planted file was not wiped");
  });
});

test("R2c · a first init after step 2b still reports `initialized`, with nothing wiped", async () => {
  await asPodPlacement(async () => {
    const dir = await podBox();
    const result = await controlInitSeatStore(dir, { podsRecycled: true });
    assert.equal(result.action, "initialized");
    assert.deepEqual(result.wiped, []);
  });
});

test("R2 · a stamped control/ whose store is refused (nlink 2) or missing STOPS init and changes nothing", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await fs.link(seatStorePath(dir), path.join(dir, "extra-name"));
    const live = await fs.readFile(seatStorePath(dir), "utf8");
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /HARDLINK_REFUSED/);
    assert.equal(await fs.readFile(seatStorePath(dir), "utf8"), live);
    await fs.rm(path.join(dir, "extra-name"));
    await fs.rm(seatStorePath(dir));
    await assert.rejects(controlInitSeatStore(dir, { podsRecycled: true }), /is missing/);
  });
});

// ─── `isOwn` on the check's three layouts (the pod reader refuses a closed store) ───────────────────────────────

test("OWN · the pod reader reads NOTHING from a closed store: `isOwn` is false for the check's three layouts", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const own = "aaaaaaaa-1111-4222-8333-444444444444";
    const pod = agentPodName(own);
    const forgedOwn = JSON.stringify({ [REAL]: { active_holder_id: own } });
    const isOwn = (dir: string): boolean =>
      ownTargetRecordId({ via: "flag", flag: "--seat", value: REAL }, pod, dir) === own;
    // (a) pre-init: a forged `migrated` stamp + a forged store naming the caller; the legacy file is real and names someone else
    const a = await podBox();
    fsSync.writeFileSync(path.join(a, "index.json"), JSON.stringify({ entries: [] }));
    await fs.writeFile(seatStoreStampPath(a), seatStoreStampPayload("migrated"), "utf8");
    await fs.writeFile(seatStorePath(a), forgedOwn, "utf8");
    await withStderr(async () => {
      assert.equal(isOwn(a), false, "(a) forged migrated stamp + forged store");
    });
    // (b) post-init: the store has two names (nlink 2) and its content says OWN
    const b = await podBox();
    fsSync.writeFileSync(path.join(b, "index.json"), JSON.stringify({ entries: [] }));
    await controlInitSeatStore(b, { podsRecycled: true });
    await fs.writeFile(seatStorePath(b), forgedOwn, "utf8");
    await fs.link(seatStorePath(b), path.join(b, "second-name"));
    await withStderr(async () => {
      assert.equal(isOwn(b), false, "(b) nlink-2 store");
    });
    // (c) post-init: control/ is a symlink to a directory holding a forged, stamped store
    const c = await podBox();
    fsSync.writeFileSync(path.join(c, "index.json"), JSON.stringify({ entries: [] }));
    await controlInitSeatStore(c, { podsRecycled: true });
    const forgedDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-forged-control-"));
    await fs.writeFile(path.join(forgedDir, "seats.json"), forgedOwn, "utf8");
    await fs.writeFile(
      path.join(forgedDir, ".migrated-by-acpx"),
      seatStoreStampPayload("migrated"),
      "utf8",
    );
    await fs.rename(controlStateDir(c), `${controlStateDir(c)}-real`);
    await fs.symlink(forgedDir, controlStateDir(c));
    await withStderr(async () => {
      assert.equal(isOwn(c), false, "(c) control/ symlinked to a forged stamped directory");
    });
    // positive control: the same reader DOES answer own on a sound store naming the caller
    const d = await podBox();
    fsSync.writeFileSync(path.join(d, "index.json"), JSON.stringify({ entries: [] }));
    await controlInitSeatStore(d, { podsRecycled: true });
    await fs.writeFile(seatStorePath(d), forgedOwn, "utf8");
    assert.equal(isOwn(d), true, "control: a sound store naming the caller is own");
  });
});

// ─── backfill and the display name on a closed / refused store ──────────────────────────────────────────────────

test("BACKFILL · a closed or refused store is never copied aside as if it were the store, and the run refuses", async () => {
  await asPodPlacement(async () => {
    resetSeatStoreRefusalWarnings();
    const dir = await podBox();
    await controlInitSeatStore(dir, { podsRecycled: true });
    await fs.link(seatStorePath(dir), path.join(dir, "second-name"));
    await withStderr(async () => {
      await assert.rejects(
        runSeatBackfill({ sessionDir: dir, apply: true }),
        SeatStoreUnwritableError,
      );
    });
    const control = await fs.readdir(controlStateDir(dir));
    assert.equal(
      control.some((n) => n.includes(".bak-mig-")),
      false,
      "no copy of the refused store",
    );
    assert.equal(
      (await fs.readdir(dir)).some((n) => n.includes(".bak-mig-seats")),
      false,
    );
  });
});
