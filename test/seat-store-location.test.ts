import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ownTargetRecordId } from "../src/pod/own-target.js";
import { agentPodName } from "../src/pod/placement.js";
import {
  legacySeatStorePath,
  locateSeatStore,
  locateSeatStoreSync,
  resetSeatStoreRefusalWarnings,
  SEAT_STORE_UNSTAMPED_TOKEN,
  seatStoreStampPath,
  seatStoreStampPayload,
} from "../src/session/persistence/seat-store-location.js";
import {
  readSeatStore,
  seatStoreLockPath,
  SeatStoreUnwritableError,
  seatStorePath,
  withSeatStoreWrite,
  type SeatRecord,
} from "../src/session/persistence/seat-store.js";

// brick 201a9307 — the seat store lives in its own directory (`sessions/control/`), so infra can mount it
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

async function plantStamp(dir: string): Promise<void> {
  await fs.mkdir(path.dirname(seatStorePath(dir)), { recursive: true });
  await fs.writeFile(seatStoreStampPath(dir), seatStoreStampPayload(), "utf8");
}

test("PATH · the store file is sessions/control/seats.json and its lock is in the same directory", async () => {
  const dir = await tempSessions();
  assert.equal(seatStorePath(dir), path.join(dir, "control", "seats.json"));
  assert.equal(seatStoreLockPath(dir), path.join(dir, "control", "seats.json.lock"));
  assert.equal(legacySeatStorePath(dir), path.join(dir, "seats.json"));
});

test("FRESH · the first write on a box with no store creates the store file and its stamp, and no legacy file", async () => {
  const dir = await tempSessions();
  await addSeat(dir, REAL, "holder-a");
  assert.equal(await exists(seatStorePath(dir)), true);
  assert.equal(await exists(seatStoreStampPath(dir)), true);
  assert.equal(await exists(legacySeatStorePath(dir)), false, "nothing is written at the old path");
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
});

test("LOCK · the seat lock is taken inside control/, never beside the legacy file", async () => {
  const dir = await tempSessions();
  let lockInNewDir = false;
  let lockInOldDir = true;
  await withSeatStoreWrite(dir, () => {
    lockInNewDir = fsSync.existsSync(path.join(dir, "control", "seats.json.lock"));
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

test("MIGRATION · the first write copies the legacy store into control/, keeps the old file byte-identical, and is idempotent", async () => {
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
  assert.equal(
    await fs.readFile(legacySeatStorePath(dir), "utf8"),
    legacyBytes,
    "old file kept for rollback",
  );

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

test("MIGRATION · a crash between the stamp and the file (stamp, no file) reads as absent and migrates again", async () => {
  const dir = await tempSessions();
  await fs.writeFile(legacySeatStorePath(dir), persisted(REAL, "holder-a"), "utf8");
  await plantStamp(dir);
  assert.equal((await readSeatStore(dir)).seats.get(REAL)?.activeHolderId, "holder-a");
  await addSeat(dir, NEW_SEAT, "holder-b");
  assert.equal((await readSeatStore(dir)).seats.size, 2);
  assert.equal((await readSeatStore(dir)).storePath, seatStorePath(dir));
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
