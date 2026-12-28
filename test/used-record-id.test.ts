import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { seatStoreFileIn } from "./seat-store-fixture.js";
import {
  agentStarts,
  createdRecordIds,
  type Fixture,
  makeBox,
  readRecord,
  type Run,
  runCli,
  sessionsDir,
} from "./umq-rig.js";

// Brick 7ea04d87 — an id that stands in the archive counts as taken. Atrium records a session's owner
// once, under the session's id, so a new session that gets an archived session's id gets its owner too.

const ID = "7ea04d87-0000-4000-8000-000000000001";
const SOURCE_ID = "7ea04d87-0000-4000-8000-0000000000aa";
const OTHER_ID = "7ea04d87-0000-4000-8000-000000000002";
const CALL_ID = "7ea04d87-0000-4000-8000-00000000ca11";

const AUTOMATION = { ACPX_ADMISSION_CLASS: "automation" };

const base = (f: Fixture): string[] => [
  "--agent",
  f.agent,
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
];

const cli = (f: Fixture, args: string[], env: NodeJS.ProcessEnv = f.env): Promise<Run> =>
  runCli([...base(f), ...args], env, f.root);

async function ok(f: Fixture, args: string[], env?: NodeJS.ProcessEnv): Promise<Run> {
  const run = await cli(f, args, env);
  assert.equal(run.code, 0, `${args.join(" ")}: ${run.stderr}${run.stdout}`);
  return run;
}

const archiveDir = (f: Fixture): string => `${sessionsDir(f)}-archive`;

/** Make a session under `id`, close it, move its record to the archive. */
async function archivedSession(f: Fixture, id: string): Promise<void> {
  await ok(f, ["sessions", "new", "--record-id", id, "--no-prompt"]);
  await ok(f, ["sessions", "close", "--session-id", id]);
  await ok(f, [
    "sessions",
    "archive",
    "--ids",
    id,
    "--apply",
    "--allow-first-run",
    "--quiet-minutes",
    "0",
  ]);
  assert.equal(fs.existsSync(path.join(sessionsDir(f), `${id}.json`)), false, "not active");
  assert.ok(fs.existsSync(path.join(archiveDir(f), `${id}.json`)), "archived");
}

/** Everything a create could leave behind: records, seats, queued work, adapter starts. */
function census(f: Fixture): Record<string, unknown> {
  const list = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).toSorted();
    } catch {
      return [];
    }
  };
  const seats = seatStoreFileIn(sessionsDir(f));
  return {
    records: createdRecordIds(f).toSorted(),
    files: list(sessionsDir(f)).filter((name) => name.startsWith(ID)),
    seats: fs.existsSync(seats) ? fs.readFileSync(seats, "utf8") : "",
    queued: list(path.join(f.root, ".acpx", "queues")),
    starts: agentStarts(f),
  };
}

type Kind = {
  name: string;
  args: (archivePath: string) => string[];
  env?: NodeJS.ProcessEnv;
};

const KINDS: Kind[] = [
  { name: "a live create", args: () => ["sessions", "new", "--record-id", ID, "--no-prompt"] },
  {
    name: "a sleeping create",
    args: () => ["sessions", "new", "--sleeping", "--record-id", ID, "--no-prompt"],
    env: AUTOMATION,
  },
  {
    name: "a copy",
    args: () => ["sessions", "copy", "--from", SOURCE_ID, "--record-id", ID],
  },
  {
    name: "a sleeping copy",
    args: () => ["sessions", "copy", "--sleeping", "--from", SOURCE_ID, "--record-id", ID],
    env: AUTOMATION,
  },
  {
    name: "an import",
    args: (archivePath) => ["sessions", "import", archivePath, "--record-id", ID],
  },
  {
    name: "a resume that names no record id",
    args: () => ["sessions", "new", "--resume-session", ID, "--no-prompt"],
  },
];

/** A box with an archived session under `ID`, a source to copy and an export to import. */
async function box(): Promise<{ f: Fixture; exported: string }> {
  const f = makeBox();
  await archivedSession(f, ID);
  await ok(f, ["sessions", "new", "--record-id", SOURCE_ID, "--no-prompt"]);
  const exported = path.join(f.root, "export.json");
  await ok(f, ["sessions", "export", "--session-id", SOURCE_ID, "--output", exported]);
  return { f, exported };
}

async function assertRefused(f: Fixture, exported: string, form: string): Promise<void> {
  for (const kind of KINDS) {
    const before = census(f);
    const run = await cli(f, kind.args(exported), { ...f.env, ...kind.env });
    const said = `${run.stderr}${run.stdout}`;
    assert.notEqual(run.code, 0, `${kind.name} (${form}) was not refused: ${said}`);
    assert.match(said, /belongs to an archived session/u, `${kind.name} (${form})`);
    assert.match(said, /sessions restore/u, `${kind.name} (${form})`);
    assert.deepEqual(census(f), before, `${kind.name} (${form}) left something behind`);
  }
}

test("an archived id is refused for every kind of create, plain and compressed, and nothing is left", async () => {
  const { f, exported } = await box();
  await assertRefused(f, exported, "plain record");

  const record = path.join(archiveDir(f), `${ID}.json`);
  fs.renameSync(record, `${record}.zst`);
  await assertRefused(f, exported, "compressed record");

  // The control: a new id still works beside the archived one.
  await ok(f, ["sessions", "new", "--record-id", OTHER_ID, "--no-prompt"]);
});

test("a retry with the same call id gets the same record even while it is archived", async () => {
  const f = makeBox();
  const create = [
    "sessions",
    "new",
    "--record-id",
    ID,
    "--created-by-call",
    CALL_ID,
    "--no-prompt",
  ];
  await ok(f, create);
  await ok(f, ["sessions", "close", "--session-id", ID]);
  await ok(f, [
    "sessions",
    "archive",
    "--ids",
    ID,
    "--apply",
    "--allow-first-run",
    "--quiet-minutes",
    "0",
  ]);
  const before = census(f);
  await ok(f, create);
  assert.deepEqual(census(f), before, "nothing was created");
});

test("after restore the id is refused as active, and a retry with the same call id gets the same record", async () => {
  const f = makeBox();
  const create = [
    "sessions",
    "new",
    "--record-id",
    ID,
    "--created-by-call",
    CALL_ID,
    "--no-prompt",
  ];
  await ok(f, create);
  await ok(f, ["sessions", "close", "--session-id", ID]);
  await ok(f, [
    "sessions",
    "archive",
    "--ids",
    ID,
    "--apply",
    "--allow-first-run",
    "--quiet-minutes",
    "0",
  ]);
  await ok(f, ["sessions", "restore", ID]);

  const other = await cli(f, ["sessions", "new", "--record-id", ID, "--no-prompt"]);
  assert.notEqual(other.code, 0);
  assert.match(`${other.stderr}${other.stdout}`, /record-id destination already exists/u);

  const before = readRecord(f, ID);
  const starts = agentStarts(f);
  await ok(f, create);
  assert.deepEqual(readRecord(f, ID), before, "the same record");
  assert.equal(agentStarts(f), starts, "no agent started for a retry");
});

test("a resume of a conversation this box has no record of still works, with its id as the record id", async () => {
  const f = makeBox();
  await archivedSession(f, ID);
  await ok(f, ["sessions", "new", "--resume-session", OTHER_ID, "--no-prompt"]);
  assert.equal(readRecord(f, OTHER_ID).acp_session_id, OTHER_ID);
});

test("an archived conversation can still be resumed under a new record id", async () => {
  const f = makeBox();
  await archivedSession(f, ID);
  await ok(f, ["sessions", "new", "--resume-session", ID, "--record-id", OTHER_ID, "--no-prompt"]);
  assert.equal(readRecord(f, OTHER_ID).acp_session_id, ID);
});
