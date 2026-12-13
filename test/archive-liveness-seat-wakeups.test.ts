import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateLiveness, loadWakeupLiveness } from "../src/session/archive/liveness.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence.js";
import { withSeatStoreWrite } from "../src/session/persistence/seat-store.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { stampedSeatStoreFileIn } from "./seat-store-fixture.js";
import { removeTempHome } from "./temp-home.js";

// brick 068b5ce5 — archive liveness counts SEAT-addressed wakeups.
//
// The canonical self-arm is `http://localhost:3456/api/seats/<seat>/message` (a real row sampled on devbox
// 2026-12-13: wakeup 01M9PKYA…, seat 12df6bcd…, holder 20e6d1d6…). A fire reaches the seat's ACTIVE HOLDER, so
// that session must read as live. Before the fix `loadWakeupLiveness` matched only `/api/sessions/<id>/` and a
// closed active holder with a pending seat wakeup was archivable. Never a mutation of the product to prove it:
// each guarantee has a negative here that names the assertion that carries it.

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const SEAT = "71c078aa-50dc-470c-9b9a-ac157ce8601e";
const ACTIVE = "0004d6b8-2c9b-4f26-ba67-5cef0c688af3";
const RETIRED = "9d3a77c1-0b55-4c0e-9f51-1d0a6d2d6a10";
const OLD_MS = 10 * 24 * 60 * 60 * 1000;

type Db = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { run: (...p: unknown[]) => unknown };
  close: () => void;
};
type WakeupRow = { url: string; status: string };

const seatUrl = (seat: string): string => `http://localhost:3456/api/seats/${seat}/message`;
const sessionUrl = (id: string): string => `http://localhost:3456/api/sessions/${id}/message`;

/** `<acpx home>/wakeups.db` (the db dir resolves to the root of the hot dir when nothing relocates it). */
function writeWakeupsDb(root: string, rows: readonly WakeupRow[]): void {
  fs.mkdirSync(root, { recursive: true });
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
    DatabaseSync: new (p: string) => Db;
  };
  const db = new DatabaseSync(path.join(root, "wakeups.db"));
  db.exec("CREATE TABLE wakeups (callback_url TEXT, status TEXT)");
  for (const row of rows) {
    db.prepare("INSERT INTO wakeups (callback_url, status) VALUES (?, ?)").run(row.url, row.status);
  }
  db.close();
}

async function plantSeat(hotDir: string, seatId: string, activeHolderId: string | null) {
  await withSeatStoreWrite(hotDir, (store) => {
    const seats = new Map(store.seats);
    seats.set(seatId, {
      seatId,
      createdAt: "2026-11-29T20:21:31.938Z",
      activeHolderId,
      nextOrdinal: 2,
      closedAt: null,
      name: undefined,
      brickId: undefined,
      favorite: false,
    });
    return { mutation: { kind: "write", seats } as const, result: undefined };
  });
}

async function withRoot<T>(run: (root: string, hotDir: string) => Promise<T>): Promise<T> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acpx-seat-wake-")));
  const hotDir = path.join(root, "sessions");
  fs.mkdirSync(hotDir, { recursive: true });
  const saved = process.env.ACPX_UI_DB_DIR;
  delete process.env.ACPX_UI_DB_DIR;
  try {
    return await run(root, hotDir);
  } finally {
    if (saved === undefined) {
      delete process.env.ACPX_UI_DB_DIR;
    } else {
      process.env.ACPX_UI_DB_DIR = saved;
    }
    await removeTempHome(root);
  }
}

function idsOf(result: Awaited<ReturnType<typeof loadWakeupLiveness>>): string[] {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.status === "ok" ? [...result.ids].toSorted() : [];
}

// ── loader: the seat row resolves to the ACTIVE holder only ───────────────────

test("a pending seat-addressed wakeup counts the seat's ACTIVE holder live, and a retired holder is not", async () => {
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: seatUrl(SEAT), status: "pending" }]);
    await plantSeat(hotDir, SEAT, ACTIVE);
    const result = await loadWakeupLiveness(hotDir);
    // ← drop the seat-resolution branch in `loadWakeupLiveness` and this deepEqual goes red ([] ≠ [ACTIVE]).
    assert.deepEqual(idsOf(result), [ACTIVE]);
    // ← a retired holder of the same seat stays archivable (acpx-ui `wakeupLiveSessionIds` rule).
    assert.equal(result.status === "ok" && result.ids.has(RETIRED), false);
  });
});

test("a pending row holds the active holder; every terminal status (cancelled, completed, dead_letter) does not", async () => {
  for (const status of ["pending"]) {
    await withRoot(async (root, hotDir) => {
      writeWakeupsDb(root, [{ url: seatUrl(SEAT), status }]);
      await plantSeat(hotDir, SEAT, ACTIVE);
      assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), [ACTIVE], status);
    });
  }
  for (const status of ["cancelled", "completed", "dead_letter"]) {
    await withRoot(async (root, hotDir) => {
      writeWakeupsDb(root, [{ url: seatUrl(SEAT), status }]);
      await plantSeat(hotDir, SEAT, ACTIVE);
      assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), [], status);
    });
  }
});

test("a seat-addressed row whose seat is missing from the store, or vacant, adds nothing and does not error", async () => {
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: seatUrl(SEAT), status: "pending" }]);
    // store exists, holds a DIFFERENT seat
    await plantSeat(hotDir, "eeeeeeee-2222-4222-8222-222222222222", ACTIVE);
    assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), []);
  });
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: seatUrl(SEAT), status: "pending" }]);
    await plantSeat(hotDir, SEAT, null); // vacant
    assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), []);
  });
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: seatUrl(SEAT), status: "pending" }]);
    // no seat store at all (fileState `absent`): an evaluated "no such seat", not an error
    assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), []);
  });
});

test("seat-addressed and session-addressed rows combine", async () => {
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [
      { url: seatUrl(SEAT), status: "pending" },
      { url: sessionUrl(RETIRED), status: "pending" },
    ]);
    await plantSeat(hotDir, SEAT, ACTIVE);
    assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), [ACTIVE, RETIRED].toSorted());
  });
});

// ── loader: an unreadable seat store fails CLOSED ─────────────────────────────

test("a malformed seat store with a seat-addressed row is `unevaluable`: every id is live", async () => {
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: seatUrl(SEAT), status: "pending" }]);
    fs.writeFileSync(stampedSeatStoreFileIn(hotDir), "{not json", "utf8");
    const result = await loadWakeupLiveness(hotDir);
    assert.equal(result.status, "unevaluable", JSON.stringify(result));
    // …and the gate reads that as live for an id nobody named.
    const verdict = await evaluateLiveness(
      "some-unrelated-id",
      "some-unrelated-id",
      [],
      undefined,
      { wakeups: result },
      false,
    );
    assert.deepEqual(verdict, { live: true, signal: "wakeups-unevaluable" });
  });
});

test("NO seat-addressed row ⇒ the seat store is not read: session-only rows survive a malformed store (as before)", async () => {
  await withRoot(async (root, hotDir) => {
    writeWakeupsDb(root, [{ url: sessionUrl(RETIRED), status: "pending" }]);
    fs.writeFileSync(stampedSeatStoreFileIn(hotDir), "{not json", "utf8");
    assert.deepEqual(idsOf(await loadWakeupLiveness(hotDir)), [RETIRED]);
  });
});

// ── the real built CLI, production sweep argv ─────────────────────────────────

type Run = { code: number | null; stdout: string; stderr: string };

function runArchive(home: string): Promise<Run> {
  // The argv acpx-ui's `buildArgs` emits (closedDays/staleDays/subagentDays/quietMinutes = 1/1/1/60), `--apply` stated.
  const args = [
    "sessions",
    "archive",
    "--closed-before",
    "1",
    "--stale-before",
    "1",
    "--subagents-before",
    "1",
    "--quiet-minutes",
    "60",
    "--json",
    "--apply",
  ];
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ACPX_STATE_HOME: home,
      // an unreachable primary probe ("unavailable") so the box's real acpx-ui is never asked
      ACPX_UI_BASE_URL: "http://127.0.0.1:9",
    };
    for (const key of [
      "ACPX_UI_DB_DIR",
      "ACPX_SESSIONS_ARCHIVE_DIR",
      "ACPX_ARCHIVE_ALLOW_FIRST_RUN",
    ]) {
      delete env[key];
    }
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** One closed, old record, a holder of SEAT (active or retired), shaped by the real serializer. */
function writeClosedHolder(hot: string, id: string, holderActive: boolean): void {
  const closedAt = new Date(Date.now() - OLD_MS).toISOString();
  const record = makeSessionRecord({
    acpxRecordId: id,
    acpSessionId: id,
    agentCommand: "claude",
    cwd: path.dirname(hot),
    closed: true,
    closedAt,
    lastUsedAt: closedAt,
    seatId: SEAT,
    holderActive,
  });
  const onDisk = serializeSessionRecordForDisk(record, { messages: "split-tail" });
  const file = path.join(hot, `${id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(onDisk, undefined, 2)}\n`);
  const old = new Date(Date.now() - OLD_MS);
  fs.utimesSync(file, old, old);
}

type RunJson = {
  applied: boolean;
  moved: Array<{ id: string }>;
  blockedIds: Array<{ id: string; blocker: string; detail?: string }>;
  livenessDegraded: boolean;
};

async function cliRig(
  home: string,
  rows: readonly WakeupRow[],
): Promise<{ result: Run; json: RunJson; hot: string; archive: string }> {
  const acpxHome = path.join(home, ".acpx");
  const hot = path.join(acpxHome, "sessions");
  const archive = path.join(acpxHome, "sessions-archive");
  fs.mkdirSync(hot, { recursive: true });
  fs.mkdirSync(archive, { recursive: true }); // an existing archive dir: not a first run
  writeClosedHolder(hot, ACTIVE, true);
  writeClosedHolder(hot, RETIRED, false);
  await plantSeat(hot, SEAT, ACTIVE);
  if (rows.length > 0) {
    writeWakeupsDb(acpxHome, rows);
  }
  const result = await runArchive(home);
  assert.equal(result.code, 0, result.stderr);
  return { result, json: JSON.parse(result.stdout) as RunJson, hot, archive };
}

test("CLI NEGATIVE (the guarantee): a closed active holder with a pending SEAT-addressed wakeup is NOT archived; its retired sibling is", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acpx-seat-wake-cli-")));
  try {
    const { json, hot, archive } = await cliRig(home, [{ url: seatUrl(SEAT), status: "pending" }]);
    assert.equal(json.applied, true);
    // ← the assertion that goes red without the fix: the plan blocks ACTIVE as `live` with the wakeup signal…
    assert.deepEqual(
      json.blockedIds.filter((entry) => entry.id === ACTIVE),
      [{ id: ACTIVE, blocker: "live", detail: "wakeup-pending" }],
    );
    // …and its files never leave the hot dir.
    assert.equal(fs.existsSync(path.join(hot, `${ACTIVE}.json`)), true);
    assert.equal(fs.existsSync(path.join(archive, `${ACTIVE}.json`)), false);
    assert.deepEqual(
      json.moved.map((entry) => entry.id),
      [RETIRED],
    );
    assert.equal(fs.existsSync(path.join(archive, `${RETIRED}.json`)), true);
  } finally {
    await removeTempHome(home);
  }
});

test("CLI CONTROL: the same rig with the seat row CANCELLED archives the active holder (the fixture is archivable, so the negative is not vacuous)", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acpx-seat-wake-cli-")));
  try {
    const { json, hot } = await cliRig(home, [{ url: seatUrl(SEAT), status: "cancelled" }]);
    assert.deepEqual(json.moved.map((entry) => entry.id).toSorted(), [ACTIVE, RETIRED].toSorted());
    assert.equal(fs.existsSync(path.join(hot, `${ACTIVE}.json`)), false);
  } finally {
    await removeTempHome(home);
  }
});
