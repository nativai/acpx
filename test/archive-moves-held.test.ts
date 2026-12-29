import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeArchiveZst } from "../src/session/archive/compressed.js";
import {
  applyArchiveRun,
  createContext,
  planArchiveRun,
  repairArchive,
  runRestore,
  type ArchiveRunResult,
} from "../src/session/archive/operations.js";
import { resolveBoundaries } from "../src/session/archive/retention.js";
import { removeTempHome } from "./temp-home.js";

// Brick fb0c577c: every agent can exchange `sessions` or `sessions-archive` for a link during a run. The look
// for names and the move go through the same open folder, so nothing is written, renamed or removed where the
// link leads.

const DAY = 24 * 60 * 60 * 1000;
const ID = "11111111-aaaa-4aaa-8aaa-111111111111";
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";
const REAL = "THE REAL FILE\n";
const SUFFIXES = [".json", ".messages.ndjson", ".stream.ndjson"];

type Rig = { hot: string; archive: string; foreign: string };

async function withRig(body: (rig: Rig) => Promise<void>): Promise<void> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-moves-held-")));
  const hot = path.join(home, ".acpx", "sessions");
  const rig = { hot, archive: `${hot}-archive`, foreign: path.join(home, "control-only") };
  try {
    for (const dir of [rig.hot, rig.archive, rig.foreign]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await body(rig);
  } finally {
    await removeTempHome(home);
  }
}

async function put(dir: string, name: string, content: string): Promise<void> {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  const old = new Date(Date.now() - 60 * DAY);
  await fs.utimes(file, old, old);
}

/** A session closed 60 days ago with two sidecars. */
async function session(rig: Rig, id: string): Promise<void> {
  const closedAt = new Date(Date.now() - 60 * DAY).toISOString();
  await put(
    rig.hot,
    `${id}.json`,
    JSON.stringify({ acpx_record_id: id, closed: true, closed_at: closedAt }),
  );
  await put(rig.hot, `${id}.messages.ndjson`, '{"seq":1}\n');
  await put(rig.hot, `${id}.stream.ndjson`, "line\n".repeat(2_000));
}

/** Files of the same names as the session's where the link will lead. */
async function plantSameNames(rig: Rig, id = ID): Promise<void> {
  for (const suffix of SUFFIXES) {
    await put(rig.foreign, `${id}${suffix}`, REAL);
  }
}

/** Every entry below `dir` with its content: nothing may appear, change or go. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = entry.isFile() ? await fs.readFile(file, "utf8") : "(folder)";
  }
  return out;
}

async function archiveRun(rig: Rig): Promise<ArchiveRunResult> {
  const context = createContext(rig.hot, "test");
  const boundaries = resolveBoundaries(context.nowMs);
  const plan = await planArchiveRun(context, boundaries, {
    includeOrphans: true,
    liveness: { primary: undefined, wakeups: { status: "absent" } },
  });
  return await applyArchiveRun({ context, boundaries, plan, dryRun: false, allowFirstRun: true });
}

const restore = async (rig: Rig, ...ids: string[]) =>
  await runRestore(createContext(rig.hot, "restore"), ids);
const repair = async (rig: Rig) => await repairArchive(createContext(rig.hot, "repair"));

/** The run's outcome is looked at AFTER the foreign folder: a run that throws must not hide what it wrote. */
async function later<T>(run: Promise<T>): Promise<() => T> {
  try {
    const value = await run;
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

type Op = "rename" | "link" | "rm" | "unlink";
type Call = (...args: unknown[]) => Promise<unknown>;

/** `act` runs once, before or after the first of these calls on a file that `match` names. */
async function around<T>(
  ops: readonly Op[],
  when: "before" | "after",
  match: (name: string) => boolean,
  act: () => Promise<void>,
  body: () => Promise<T>,
): Promise<T> {
  const table = fs as unknown as Record<Op, Call>;
  const originals = ops.map((op) => [op, table[op]] as const);
  let fired = false;
  for (const [op, original] of originals) {
    table[op] = async (...args) => {
      const mine = !fired && match(path.basename(String(args[0])));
      fired ||= mine;
      if (mine && when === "before") {
        await act();
      }
      const out = await original(...args);
      if (mine && when === "after") {
        await act();
      }
      return out;
    };
  }
  try {
    const out = await body();
    assert.ok(fired, "the exchange never happened: the test exercised nothing");
    return out;
  } finally {
    for (const [op, original] of originals) {
      table[op] = original;
    }
  }
}

/** The folder is moved aside and a link to the foreign folder takes its name. */
const exchange = (dir: string, to: string) => {
  const { rename, symlink } = fs;
  return async (): Promise<void> => {
    await rename(dir, `${dir}.away`);
    await symlink(to, dir);
  };
};

const sessionFile = (id: string) => (name: string) => name.startsWith(id);
const recordFile = (name: string) => name === `${ID}.json` || name === `${OTHER}.json`;
const names = async (dir: string, id: string): Promise<string[]> =>
  (await fs.readdir(dir)).filter((name) => name.startsWith(id)).toSorted();
const all = (id: string): string[] => SUFFIXES.map((suffix) => `${id}${suffix}`).toSorted();
const noOpenPath = (result: unknown): void =>
  assert.ok(!JSON.stringify(result).includes("/proc/self"), JSON.stringify(result));

for (const which of ["archive", "hot"] as const) {
  test(`apply, ${which} folder exchanged between two sessions: the second stays, the link gets nothing`, async () => {
    await withRig(async (rig) => {
      await session(rig, ID);
      await session(rig, OTHER);
      await plantSameNames(rig, ID);
      await plantSameNames(rig, OTHER);
      const before = await snapshot(rig.foreign);

      const outcome = await around(
        ["rename"],
        "after",
        recordFile,
        exchange(rig[which], rig.foreign),
        () => later(archiveRun(rig)),
      );

      assert.deepEqual(await snapshot(rig.foreign), before);
      const result = outcome();
      assert.equal(result.moved.length, 1);
      const [first] = result.moved.map((entry) => entry.id);
      const second = first === ID ? OTHER : ID;
      assert.deepEqual(
        result.skippedAtApply.map((entry) => [entry.id, entry.reason]),
        [[second, "not-own-file"]],
      );
      assert.ok(result.skippedAtApply[0]?.detail?.startsWith(`${rig[which]} `));
      noOpenPath(result);
      const hot = which === "hot" ? `${rig.hot}.away` : rig.hot;
      const archive = which === "archive" ? `${rig.archive}.away` : rig.archive;
      assert.deepEqual(await names(hot, second), all(second));
      assert.deepEqual(await names(archive, first), all(first));
      // What moved before is listed.
      const index = path.join(archive, "ARCHIVE-INDEX");
      const shard = (await fs.readdir(index)).find((name) => name.endsWith(".json"));
      assert.ok((await fs.readFile(path.join(index, shard!), "utf8")).includes(first));
    });
  });

  test(`apply, ${which} folder exchanged between the look for names and the move: a file of the same name is untouched`, async () => {
    await withRig(async (rig) => {
      await session(rig, ID);
      await plantSameNames(rig);
      const before = await snapshot(rig.foreign);

      const outcome = await around(
        ["rename"],
        "before",
        sessionFile(ID),
        exchange(rig[which], rig.foreign),
        () => later(archiveRun(rig)),
      );

      assert.deepEqual(await snapshot(rig.foreign), before);
      const result = outcome();
      noOpenPath(result);
      // It went through the folders that were looked at.
      const archive = which === "archive" ? `${rig.archive}.away` : rig.archive;
      assert.deepEqual(await names(archive, ID), all(ID));
    });
  });
}

/** An archived session, one of its files compressed on request. */
async function archived(rig: Rig, compressed: boolean, ...ids: string[]): Promise<void> {
  for (const id of ids) {
    await session(rig, id);
  }
  await archiveRun(rig);
  if (!compressed) {
    return;
  }
  for (const id of ids) {
    const plain = path.join(rig.archive, `${id}.stream.ndjson`);
    await fs.writeFile(`${plain}.zst`, encodeArchiveZst(await fs.readFile(plain)));
    await fs.rm(plain);
  }
}

for (const which of ["hot", "archive"] as const) {
  for (const compressed of [false, true]) {
    test(`restore${compressed ? " with a .zst" : ""}, ${which} folder exchanged between the look and the move: nothing outside changes`, async () => {
      await withRig(async (rig) => {
        await archived(rig, compressed, ID);
        await plantSameNames(rig);
        const before = await snapshot(rig.foreign);

        const outcome = await around(
          ["rename", "link"],
          "before",
          sessionFile(ID),
          exchange(rig[which], rig.foreign),
          () => later(restore(rig, ID)),
        );

        assert.deepEqual(await snapshot(rig.foreign), before);
        const result = outcome();
        assert.deepEqual(result.failures, []);
        noOpenPath(result);
        // Whole, in the folder that was looked at.
        const hot = which === "hot" ? `${rig.hot}.away` : rig.hot;
        assert.deepEqual(await names(hot, ID), all(ID));
      });
    });
  }

  test(`restore, ${which} folder exchanged between two sessions: the second stays`, async () => {
    await withRig(async (rig) => {
      await archived(rig, false, ID, OTHER);
      await plantSameNames(rig, ID);
      await plantSameNames(rig, OTHER);
      const before = await snapshot(rig.foreign);

      const outcome = await around(
        ["rename"],
        "after",
        recordFile,
        exchange(rig[which], rig.foreign),
        () => later(restore(rig, ID, OTHER)),
      );

      assert.deepEqual(await snapshot(rig.foreign), before);
      const result = outcome();
      assert.deepEqual(
        result.restored.map((entry) => entry.id),
        [ID],
      );
      assert.deepEqual(
        result.skipped.map((entry) => [entry.id, entry.reason]),
        [[OTHER, "not-own-file"]],
      );
      noOpenPath(result);
      const archive = which === "archive" ? `${rig.archive}.away` : rig.archive;
      assert.deepEqual(await names(archive, OTHER), all(OTHER));
    });
  });
}

/** An archive run killed early: the record is live again, its sidecars lie in the archive, a message waits. */
async function halfArchived(rig: Rig, compressed: boolean): Promise<void> {
  await archived(rig, compressed, ID);
  await fs.rename(path.join(rig.archive, `${ID}.json`), path.join(rig.hot, `${ID}.json`));
  await put(
    rig.hot,
    `${ID}.delivery.json`,
    JSON.stringify({ items: [{ state: "queued" }], paused: false }),
  );
}

for (const which of ["hot", "archive"] as const) {
  for (const compressed of [false, true]) {
    test(`put-back${compressed ? " with a .zst" : ""}, ${which} folder exchanged before the first file goes back: nothing outside changes`, async () => {
      await withRig(async (rig) => {
        await halfArchived(rig, compressed);
        // In the place of `hot`, nothing may appear; in the place of the archive, nothing may be taken.
        if (which === "archive") {
          await plantSameNames(rig);
        }
        const before = await snapshot(rig.foreign);

        const outcome = await around(
          ["link"],
          "before",
          sessionFile(ID),
          exchange(rig[which], rig.foreign),
          () => later(archiveRun(rig)),
        );

        assert.deepEqual(await snapshot(rig.foreign), before);
        const result = outcome();
        assert.deepEqual(result.failures, []);
        noOpenPath(result);
        const hot = which === "hot" ? `${rig.hot}.away` : rig.hot;
        assert.deepEqual(await names(hot, ID), [...all(ID), `${ID}.delivery.json`].toSorted());
      });
    });
  }
}

/** A move killed half way: the manifest says one place, `file` lies in the other. */
async function killed(rig: Rig, direction: "to-archive" | "to-hot", zst = false): Promise<string> {
  const file = `${ID}.stream.ndjson`;
  await archived(rig, false, ID);
  if (direction === "to-archive") {
    await fs.rename(path.join(rig.archive, file), path.join(rig.hot, file));
    return file;
  }
  await restore(rig, ID);
  const plain = path.join(rig.hot, file);
  const bytes = await fs.readFile(plain);
  await fs.rm(plain);
  await fs.writeFile(
    path.join(rig.archive, zst ? `${file}.zst` : file),
    zst ? encodeArchiveZst(bytes) : bytes,
  );
  return file;
}

for (const [direction, zst, which] of [
  ["to-archive", false, "archive"],
  ["to-archive", false, "hot"],
  ["to-hot", false, "hot"],
  ["to-hot", false, "archive"],
  ["to-hot", true, "hot"],
  ["to-hot", true, "archive"],
] as const) {
  test(`repair ${direction}${zst ? " from .zst" : ""}, ${which} folder exchanged between the look and the move: the same name outside is untouched`, async () => {
    await withRig(async (rig) => {
      const file = await killed(rig, direction, zst);
      await plantSameNames(rig);
      const before = await snapshot(rig.foreign);

      const outcome = await around(
        ["rename", "link"],
        "before",
        sessionFile(file),
        exchange(rig[which], rig.foreign),
        () => later(repair(rig)),
      );

      assert.deepEqual(await snapshot(rig.foreign), before);
      const result = outcome();
      noOpenPath(result);
      assert.deepEqual(result.completed, [{ file, direction }]);
    });
  });
}

test("lone spawn-state, hot folder exchanged before it is removed: the same name outside stays", async () => {
  await withRig(async (rig) => {
    const file = `${ID}.spawn-state`;
    await put(rig.hot, file, "{}");
    await put(rig.foreign, file, REAL);
    const before = await snapshot(rig.foreign);

    await around(["rm"], "before", sessionFile(file), exchange(rig.hot, rig.foreign), () =>
      archiveRun(rig),
    );

    assert.deepEqual(await snapshot(rig.foreign), before);
  });
});

test("ARCHIVE-INDEX exchanged for a link during a run: the report says that earlier months are missing", async () => {
  await withRig(async (rig) => {
    await archived(rig, false, OTHER);
    await session(rig, ID);
    const before = await snapshot(rig.foreign);

    const outcome = await around(
      ["rename"],
      "after",
      recordFile,
      exchange(path.join(rig.archive, "ARCHIVE-INDEX"), rig.foreign),
      () => later(archiveRun(rig)),
    );

    assert.deepEqual(await snapshot(rig.foreign), before);
    const result = outcome();
    assert.ok(result.warnings.some((line) => line.includes("sessions archive --reindex")));
  });
});

// The arguments of every call that renames, links or removes must be names in a held folder.
function offences(source: string): string[] {
  const held = String.raw`at(?:Hot|Archive|From|To)\([^()]*(?:\([^()]*\))?\)`;
  const one = new RegExp(String.raw`^(?:rm|unlink|rmdir)\(\s*${held}\s*[,)]`);
  const two = new RegExp(String.raw`^(?:rename|link)\(\s*${held}\s*,\s*${held}\s*,?\s*\)`);
  return [...source.matchAll(/\bfs\s*\.\s*((?:rename|link|unlink|rm|rmdir)\s*\()/g)]
    .map((match) => source.slice(match.index + match[0].length - match[1].length))
    .filter((call) => !one.test(call) && !two.test(call))
    .map((call) => call.split("\n")[0]);
}

test("move.ts and operations.ts rename, link and remove only names in held folders", async () => {
  const src = fileURLToPath(new URL("../../src/session/archive/", import.meta.url));
  for (const file of ["move.ts", "operations.ts"]) {
    const source = await fs.readFile(path.join(src, file), "utf8");
    assert.deepEqual(offences(source), [], file);
    assert.ok(!/from "node:fs"|import \{[^}]*\} from "node:fs\/promises"/.test(source), file);
  }
  for (const fresh of [
    "await fs.rename(path.join(from, file), path.join(to, file));",
    "await fs.link(archived.path, live);",
    "await fs.unlink(zstPath);",
    "await fs.rm(path.join(context.hotDir, file), { force: true });",
    "await fs.rename(atFrom(file), path.join(to, file));",
  ]) {
    assert.equal(offences(fresh).length, 1, fresh);
  }
  assert.deepEqual(
    offences("await fs.link(atArchive(file), atHot(file)); await fs.rm(atHot(f));"),
    [],
  );
});
