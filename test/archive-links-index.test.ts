import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  listArchiveIndexShardKeys,
  mutateArchiveIndexShard,
  withArchiveIndexLock,
} from "../src/session/archive/archive-index.js";
import { removeTempHome } from "./temp-home.js";
import "./install-owner-reaper.js";

// Brick 117db937, independent test: a linked ARCHIVE-INDEX must not let the archive write outside it.
test("a linked ARCHIVE-INDEX folder: nothing in its target is renamed, written or added", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-index-link-")));
  try {
    const hot = path.join(home, ".acpx", "sessions");
    const archive = `${hot}-archive`;
    const foreign = path.join(home, "control-only");
    for (const dir of [hot, archive, foreign]) {
      await fs.mkdir(dir, { recursive: true });
    }
    const id = "0b7c1f0a-1111-4222-8333-444455556666";
    const at = "2025-01-01T00:00:00.000Z";
    await fs.writeFile(
      path.join(hot, `${id}.json`),
      JSON.stringify({
        schema: "acpx.session.v1",
        acpx_record_id: id,
        acp_session_id: id,
        agent_command: "agent",
        cwd: "/workspace",
        created_at: at,
        last_used_at: at,
        updated_at: at,
        last_seq: 0,
        closed: true,
        closed_at: at,
        event_log: { active_path: "x", segment_count: 1, max_segment_bytes: 1000, max_segments: 2 },
        messages: [],
        cumulative_token_usage: {},
        request_token_usage: {},
      }),
    );
    const shard = `${new Date().toISOString().slice(0, 7)}.json`;
    await fs.writeFile(path.join(foreign, shard), "not the archive's file\n");
    await fs.symlink(foreign, path.join(archive, "ARCHIVE-INDEX"));
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const run = spawnSync(
      process.execPath,
      [
        cli,
        "sessions",
        "archive",
        "--allow-first-run",
        "--quiet-minutes",
        "0",
        "--apply",
        "--ids",
        id,
      ],
      { env: { HOME: home, PATH: process.env.PATH }, cwd: home, encoding: "utf8", timeout: 60_000 },
    );
    assert.deepEqual(await fs.readdir(foreign), [shard], run.stdout + run.stderr);
    assert.equal(await fs.readFile(path.join(foreign, shard), "utf8"), "not the archive's file\n");
  } finally {
    await removeTempHome(home);
  }
});

const ID = "0b7c1f0a-1111-4222-8333-444455556666";
const SHARD = "2025-01";
const FOREIGN = "not the archive's file\n";

type Rig = { home: string; hot: string; archive: string; index: string; foreign: string };

async function withRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-index-rows-")));
  const hot = path.join(home, ".acpx", "sessions");
  const archive = `${hot}-archive`;
  const rig = {
    home,
    hot,
    archive,
    index: path.join(archive, "ARCHIVE-INDEX"),
    foreign: path.join(home, "out"),
  };
  try {
    for (const dir of [hot, archive, rig.foreign]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(path.join(rig.foreign, `${SHARD}.json`), FOREIGN);
    await run(rig);
  } finally {
    await removeTempHome(home);
  }
}

function acpx(rig: Rig, args: string[]) {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  return spawnSync(process.execPath, [cli, "sessions", ...args], {
    env: { HOME: rig.home, PATH: process.env.PATH },
    cwd: rig.home,
    encoding: "utf8",
    timeout: 60_000,
  });
}

async function assertForeignUntouched(rig: Rig): Promise<void> {
  assert.deepEqual(await fs.readdir(rig.foreign), [`${SHARD}.json`]);
  assert.equal(await fs.readFile(path.join(rig.foreign, `${SHARD}.json`), "utf8"), FOREIGN);
}

for (const [what, target] of [
  ["linked", "out"],
  ["dangling", "nowhere"],
]) {
  for (const args of [
    ["restore", ID],
    ["archive", "--reindex"],
  ]) {
    test(`${args.join(" ")} refuses a ${what} ARCHIVE-INDEX, names it and moves nothing`, async () => {
      await withRig(async (rig) => {
        const record = path.join(rig.archive, `${ID}.json`);
        await fs.writeFile(record, "{}");
        await fs.symlink(path.join(rig.home, target), rig.index);

        const run = acpx(rig, args);

        assert.notEqual(run.status, 0);
        assert.match(run.stdout + run.stderr, /ARCHIVE-INDEX is a link or no folder/);
        assert.equal(await fs.readFile(record, "utf8"), "{}");
        assert.deepEqual(await fs.readdir(rig.hot), []);
        await assertForeignUntouched(rig);
      });
    });
  }
}

test("the index exchanged for a link while its lock is held: nothing outside changes", async () => {
  await withRig(async (rig) => {
    await withArchiveIndexLock(rig.archive, async () => {
      await fs.rename(rig.index, `${rig.index}.moved`);
      await fs.symlink(rig.foreign, rig.index);
      await mutateArchiveIndexShard(rig.archive, SHARD, {}, "at");
    });
    await assertForeignUntouched(rig);
    assert.deepEqual(await fs.readdir(`${rig.index}.moved`), [`${SHARD}.json`]);
  });
});

test("a link put there before the lock is replaced, so a moved session keeps its entry", async () => {
  await withRig(async (rig) => {
    await fs.symlink(rig.foreign, rig.index);
    await withArchiveIndexLock(rig.archive, async () => {
      await mutateArchiveIndexShard(rig.archive, SHARD, {}, "at");
    });
    await assertForeignUntouched(rig);
    assert.deepEqual(await listArchiveIndexShardKeys(rig.archive), [SHARD]);
  });
});

test("a shard that is itself a link is moved aside, its target untouched", async () => {
  await withRig(async (rig) => {
    await fs.mkdir(rig.index);
    await fs.symlink(
      path.join(rig.foreign, `${SHARD}.json`),
      path.join(rig.index, `${SHARD}.json`),
    );
    await withArchiveIndexLock(rig.archive, async () => {
      await mutateArchiveIndexShard(rig.archive, SHARD, {}, "at");
    });
    await assertForeignUntouched(rig);
    assert.ok((await fs.lstat(path.join(rig.index, `${SHARD}.json`))).isFile());
    assert.ok((await fs.readdir(rig.index)).some((name) => name.includes(".corrupt-")));
  });
});

for (const what of ["link", "pipe"]) {
  test(`a ${what} at COMPRESSION/INITIALIZED is named, not "not initialized"`, async () => {
    await withRig(async (rig) => {
      const marker = path.join(rig.archive, "COMPRESSION", "INITIALIZED");
      await fs.mkdir(path.dirname(marker));
      if (what === "link") {
        await fs.symlink(path.join(rig.home, "nowhere"), marker);
      } else {
        spawnSync("mkfifo", [marker]);
      }

      const run = acpx(rig, ["archive", "--compress", "--apply", "--skip-reader-check", "--json"]);

      assert.match(run.stdout + run.stderr, /INITIALIZED is a link or no regular file/);
      assert.doesNotMatch(run.stdout, /compression-not-initialized/);
    });
  });
}
