import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  readQuarantinedSeatNames,
  salvageSeatNames,
} from "../src/session/persistence/seat-store-salvage.js";
import { withTempHome as withTempHomeFixture } from "./runtime-test-helpers.js";
import { stampedSeatStoreFileIn } from "./seat-store-fixture.js";

/**
 * Brick e938ca7a — the malformed-store advice, RUN AS PRINTED, must keep seat names.
 *
 * Since D-NAME-HARD-MIGRATION a seat's name lives only on its row: records carry none and
 * the index entry's `name` is a projection of the row. The advice (quarantine the store to
 * `<store>.corrupt-<timestamp>`, `echo '{}'` in its place, `acpx seats backfill --apply`)
 * used to rebuild every seat NAMELESS — the names survived only in the quarantined copy.
 * The backfill now reads them back from it (`readQuarantinedSeatNames`).
 *
 * The CLI row reaches the refused state through the product (real `sessions new`, real
 * refusal), parses the rename target out of the printed refusal, and runs each printed step.
 * The corrupt bytes are FIXTURE-ENTERED: corruption is an external event nothing in the
 * product writes.
 */

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const MOCK_AGENT_COMMAND = `node ${JSON.stringify(MOCK_AGENT_PATH)}`;

const SEAT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SEAT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SEAT_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function row(seatId: string, name?: unknown): Record<string, unknown> {
  return {
    seat_id: seatId,
    created_at: "2026-12-13T00:00:00.000Z",
    active_holder_id: null,
    next_ordinal: 2,
    closed_at: null,
    favorite: false,
    ...(name === undefined ? {} : { name }),
  };
}

// ═══ The salvage parser — pure ════════════════════════════════════════════════

test("salvage · a store whose top level parses is read whole", () => {
  const names = salvageSeatNames(
    JSON.stringify({ [SEAT_A]: row(SEAT_A, "alpha"), [SEAT_B]: row(SEAT_B, "beta") }),
  );
  assert.deepEqual(Object.fromEntries(names), { [SEAT_A]: "alpha", [SEAT_B]: "beta" });
});

test("salvage · TRUNCATED mid-row: every intact row's name is read, the cut-off row gives none", () => {
  const text = JSON.stringify(
    { [SEAT_A]: row(SEAT_A, "alpha"), [SEAT_B]: row(SEAT_B, "beta"), [SEAT_C]: row(SEAT_C, "c") },
    null,
    2,
  );
  const cut = text.slice(0, text.indexOf(`"${SEAT_C}"`) + 60);
  assert.throws(() => JSON.parse(cut), "fixture precondition: the top level must not parse");
  assert.deepEqual(Object.fromEntries(salvageSeatNames(cut)), {
    [SEAT_A]: "alpha",
    [SEAT_B]: "beta",
  });
});

test("salvage · GARBAGE between rows does not stop the rows either side being read", () => {
  const text =
    `{"${SEAT_A}": ${JSON.stringify(row(SEAT_A, "alpha"))},\u0000\u0000 ##garbage}}{ "x" ` +
    `"${SEAT_B}": ${JSON.stringify(row(SEAT_B, "beta"))}, "${SEAT_C}": {"seat_id": "${SEAT_C}", "name": `;
  assert.deepEqual(Object.fromEntries(salvageSeatNames(text)), {
    [SEAT_A]: "alpha",
    [SEAT_B]: "beta",
  });
});

test("salvage · escaped quotes, braces and backslashes INSIDE a name are part of the name, and a row spelled inside a name is not a row", () => {
  const tricky = `say "hi" {not a brace} \\ }}`;
  // A name that spells a whole fake row for SEAT_C: the scan must not take it as one.
  const smuggled = `"${SEAT_C}": {"seat_id": "${SEAT_C}", "name": "smuggled"}`;
  const text =
    `{"${SEAT_A}": ${JSON.stringify(row(SEAT_A, tricky))}, ` +
    `"${SEAT_B}": ${JSON.stringify(row(SEAT_B, smuggled))}, "trunc`;
  assert.throws(() => JSON.parse(text), "fixture precondition: the top level must not parse");
  assert.deepEqual(Object.fromEntries(salvageSeatNames(text)), {
    [SEAT_A]: tricky,
    [SEAT_B]: smuggled,
  });
});

test("salvage · a row whose seat_id disagrees with its key gives NO name (whole parse and scan alike)", () => {
  const rows = { [SEAT_A]: row(SEAT_B, "wrong-key"), [SEAT_B]: row(SEAT_B, "beta") };
  assert.deepEqual(Object.fromEntries(salvageSeatNames(JSON.stringify(rows))), {
    [SEAT_B]: "beta",
  });
  assert.deepEqual(Object.fromEntries(salvageSeatNames(`${JSON.stringify(rows)} trailing`)), {
    [SEAT_B]: "beta",
  });
});

test("salvage · a blank, whitespace-only, wrong-typed or absent name gives none; a padded one is trimmed", () => {
  const names = salvageSeatNames(
    JSON.stringify({
      [SEAT_A]: row(SEAT_A, "   "),
      [SEAT_B]: row(SEAT_B, 42),
      [SEAT_C]: row(SEAT_C),
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd": row("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "  d  "),
      "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": row("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", ""),
    }),
  );
  assert.deepEqual(Object.fromEntries(names), { "dddddddd-dddd-4ddd-8ddd-dddddddddddd": "d" });
});

test("salvage · a file that is not JSON at all, or a top level that is not an object, yields nothing and never throws", () => {
  assert.equal(salvageSeatNames("{ not json at all").size, 0);
  assert.equal(salvageSeatNames("").size, 0);
  assert.equal(salvageSeatNames(`[${JSON.stringify(row(SEAT_A, "alpha"))}]`).size, 0);
});

test("salvage · copies beside the store: only `<store>.corrupt-*` is read, the NEWEST copy that names a seat wins, an unreadable copy is reported and skipped", async () => {
  await withTempHomeFixture("acpx-salvage-files-", async (homeDir) => {
    const dir = path.join(homeDir, "control");
    await fs.mkdir(dir, { recursive: true });
    const store = path.join(dir, "seats.json");
    const older = `${store}.corrupt-20260101T000000Z`;
    const newer = `${store}.corrupt-20260202T000000Z`;
    await fs.writeFile(
      older,
      JSON.stringify({ [SEAT_A]: row(SEAT_A, "old-a"), [SEAT_B]: row(SEAT_B, "old-b") }),
    );
    await fs.writeFile(newer, `{"${SEAT_A}": ${JSON.stringify(row(SEAT_A, "new-a"))}, "x`);
    await fs.utimes(older, new Date("2026-01-01"), new Date("2026-01-01"));
    await fs.utimes(newer, new Date("2026-02-02"), new Date("2026-02-02"));
    // Not quarantine copies: a rollback copy and an unrelated file.
    await fs.writeFile(`${store}.bak-mig-x`, JSON.stringify({ [SEAT_C]: row(SEAT_C, "bak") }));
    await fs.writeFile(
      path.join(dir, "other.corrupt-1"),
      JSON.stringify({ [SEAT_C]: row(SEAT_C, "o") }),
    );
    // A copy that cannot be read: a dangling symlink.
    const dangling = `${store}.corrupt-dangling`;
    await fs.symlink(path.join(dir, "does-not-exist"), dangling);

    const read = await readQuarantinedSeatNames(store);
    assert.deepEqual(Object.fromEntries([...read.names].map(([seatId, hit]) => [seatId, hit])), {
      [SEAT_A]: { name: "new-a", file: newer },
      [SEAT_B]: { name: "old-b", file: older },
    });
    assert.deepEqual(read.files, [newer, older]);
    assert.deepEqual(
      read.unreadable.map((entry) => entry.file),
      [dangling],
    );
  });
});

test("salvage · no copies, or no directory at all, is an empty result — not a throw", async () => {
  const read = await readQuarantinedSeatNames("/nonexistent-e938ca7a/control/seats.json");
  assert.equal(read.names.size, 0);
  assert.deepEqual(read.files, []);
  assert.deepEqual(read.unreadable, []);
});

// ═══ The advice, RUN AS PRINTED, through the real CLI ═════════════════════════

type CliResult = { code: number | null; stdout: string; stderr: string; output: string };

function runCli(args: string[], homeDir: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
    delete env.ACPX_STATE_HOME;
    for (const key of [
      "ACPX_SESSION_URL",
      "ACPX_SESSION_NAME",
      "ACPX_PARENT_SESSION_URL",
      "ACPX_SEAT_URL",
      "ACPX_PARENT_SEAT_URL",
      "ACPX_TASK_FOLDER",
      "ACPX_BRICK",
      "ACPX_BRICK_PATH",
      "ACPX_OWNER_LOG",
    ]) {
      delete env[key];
    }
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      cwd: homeDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.stdin.end();
    child.on("close", (code) => resolve({ code, stdout, stderr, output: stdout + stderr }));
  });
}

function sessionsDir(homeDir: string): string {
  return path.join(homeDir, ".acpx", "sessions");
}

function storePath(homeDir: string): string {
  return stampedSeatStoreFileIn(sessionsDir(homeDir));
}

async function readStore(homeDir: string): Promise<Record<string, Record<string, unknown>>> {
  return JSON.parse(await fs.readFile(storePath(homeDir), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
}

async function readIndexEntries(homeDir: string): Promise<Record<string, unknown>[]> {
  const payload = JSON.parse(
    await fs.readFile(path.join(sessionsDir(homeDir), "index.json"), "utf8"),
  ) as { entries: Record<string, unknown>[] };
  return payload.entries;
}

/** A real founding session with a real seat name, returning its record and seat ids. */
async function mintNamedSeat(
  homeDir: string,
  name: string,
): Promise<{ recordId: string; seatId: string }> {
  const cwd = path.join(homeDir, "workspace");
  await fs.mkdir(cwd, { recursive: true });
  const founding = await runCli(
    [
      "--cwd",
      cwd,
      "--agent",
      MOCK_AGENT_COMMAND,
      "--approve-all",
      "--format",
      "json",
      "sessions",
      "new",
      "-s",
      name,
    ],
    homeDir,
  );
  assert.equal(founding.code, 0, founding.output);
  const recordId = String(
    (JSON.parse(founding.stdout.trim()) as { acpxRecordId?: unknown }).acpxRecordId,
  );
  const record = JSON.parse(
    await fs.readFile(path.join(sessionsDir(homeDir), `${recordId}.json`), "utf8"),
  ) as { seat_id?: string; name?: unknown };
  assert.ok(record.seat_id, "fixture precondition: the founding holder carries a seat id");
  assert.equal(Object.hasOwn(record, "name"), false, "post-strip: the record carries no name");
  return { recordId, seatId: record.seat_id };
}

type BackfillJson = {
  seatsTakingName: number;
  seatsTakingQuarantinedName: number;
  quarantinedStoreCopies: { file: string; seatsNamed: number }[];
  quarantinedStoreCopiesUnreadable: { file: string; message: string }[];
  errors: unknown[];
};

test("e938ca7a · the corrupt-store advice RUN AS PRINTED keeps every intact seat's name — on the row AND the index; a truncated or key-mismatched row comes back nameless; an existing row name is never overwritten", async () => {
  await withTempHomeFixture("acpx-quarantine-names-", async (homeDir) => {
    await fs.mkdir(sessionsDir(homeDir), { recursive: true });
    const alpha = await mintNamedSeat(homeDir, "alpha-seat");
    const beta = await mintNamedSeat(homeDir, "beta-seat");
    const mismatched = await mintNamedSeat(homeDir, "gamma-seat");
    const cutOff = await mintNamedSeat(homeDir, "delta-seat");
    const before = await readStore(homeDir);
    assert.equal(before[alpha.seatId]?.name, "alpha-seat", "fixture precondition: seat named");
    assert.equal(before[cutOff.seatId]?.name, "delta-seat", "fixture precondition: seat named");

    // CORRUPTION (external event, fixture-entered): the product's own rows, gamma's seat_id
    // altered so it disagrees with its key, delta's row last — and the file cut off inside it.
    const rows = { ...before };
    rows[mismatched.seatId] = { ...rows[mismatched.seatId], seat_id: SEAT_C };
    const ordered = Object.fromEntries([
      ...Object.entries(rows).filter(([seatId]) => seatId !== cutOff.seatId),
      [cutOff.seatId, rows[cutOff.seatId]],
    ]);
    const text = JSON.stringify(ordered, null, 2);
    const cut = text.slice(0, text.indexOf(`"${cutOff.seatId}"`) + 80);
    assert.ok(cut.includes(`"${cutOff.seatId}"`) && !cut.includes("delta-seat"), cut);
    await fs.writeFile(storePath(homeDir), cut, "utf8");

    // The refused state, through the product: it prints the advice.
    const refused = await runCli(["seats", "show", alpha.seatId], homeDir);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.output, /BESIDE the store under that name/);
    assert.match(refused.output, /reads every seat's NAME back from it/);
    const named = /(\/\S+seats\.json)\.corrupt-<timestamp>/.exec(refused.output);
    assert.ok(named, `no absolute quarantine target in: ${refused.output}`);
    const target = named[1];
    assert.equal(target, storePath(homeDir));

    // Step 1: rename to the printed target, KEPT beside the store. Step 2: `{}` in its place.
    const quarantined = `${target}.corrupt-20261213T000000Z`;
    await fs.rename(target, quarantined);
    await fs.writeFile(target, "{}\n", "utf8");

    // The dry run says what the apply will do — before it does it, with the same numbers.
    const dry = await runCli(["--format", "json", "seats", "backfill"], homeDir);
    assert.equal(dry.code, 0, dry.output);
    const dryReport = JSON.parse(dry.stdout.trim()) as BackfillJson;
    assert.equal(dryReport.seatsTakingQuarantinedName, 2, dry.stdout);
    assert.deepEqual(dryReport.quarantinedStoreCopies, [{ file: quarantined, seatsNamed: 2 }]);
    const dryText = await runCli(["seats", "backfill"], homeDir);
    assert.equal(dryText.code, 0, dryText.output);
    assert.match(dryText.stdout, /names from quarantined copy: 2/);
    assert.ok(
      dryText.stdout.includes(`quarantined store copy read: ${quarantined} (names for 2 seats)`),
      dryText.stdout,
    );

    // Step 3: the backfill, through the real CLI.
    const applied = await runCli(["--format", "json", "seats", "backfill", "--apply"], homeDir);
    assert.equal(applied.code, 0, applied.output);
    const report = JSON.parse(applied.stdout.trim()) as BackfillJson;
    assert.deepEqual(report.errors, []);
    assert.equal(report.seatsTakingQuarantinedName, 2, applied.stdout);
    assert.deepEqual(report.quarantinedStoreCopies, [{ file: quarantined, seatsNamed: 2 }]);

    const after = await readStore(homeDir);
    assert.equal(after[alpha.seatId]?.name, "alpha-seat");
    assert.equal(after[beta.seatId]?.name, "beta-seat");
    // A row whose seat_id disagreed with its key, and the row cut off by the truncation: the
    // seat is back (the run succeeded) and nameless.
    assert.ok(after[mismatched.seatId], "the mismatched seat's row was rebuilt");
    assert.equal(after[mismatched.seatId]?.name, undefined);
    assert.ok(after[cutOff.seatId], "the truncated seat's row was rebuilt");
    assert.equal(after[cutOff.seatId]?.name, undefined);

    const entries = await readIndexEntries(homeDir);
    const byFile = new Map(entries.map((entry) => [String(entry.file), entry]));
    assert.equal(byFile.get(`${alpha.recordId}.json`)?.name, "alpha-seat");
    assert.equal(byFile.get(`${beta.recordId}.json`)?.name, "beta-seat");
    assert.equal(Object.hasOwn(byFile.get(`${cutOff.recordId}.json`) ?? {}, "name"), false);
    await fs.stat(quarantined); // KEPT, as the advice says

    // An existing row name is never overwritten by a quarantine name: rename alpha, re-run.
    const renamed = await runCli(["seats", "rename", alpha.seatId, "alpha-renamed"], homeDir);
    assert.equal(renamed.code, 0, renamed.output);
    const rerun = await runCli(["--format", "json", "seats", "backfill", "--apply"], homeDir);
    assert.equal(rerun.code, 0, rerun.output);
    const rerunReport = JSON.parse(rerun.stdout.trim()) as BackfillJson;
    assert.equal(rerunReport.seatsTakingQuarantinedName, 0, rerun.stdout);
    assert.equal(rerunReport.seatsTakingName, 0, rerun.stdout);
    const final = await readStore(homeDir);
    assert.equal(final[alpha.seatId]?.name, "alpha-renamed");
    assert.equal(final[beta.seatId]?.name, "beta-seat");
  });
});
