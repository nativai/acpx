import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyArchiveRun,
  createContext,
  planArchiveRun,
} from "../src/session/archive/operations.js";
import { resolveBoundaries } from "../src/session/archive/retention.js";
import { removeTempHome } from "./temp-home.js";

// Tester's rows, brick fb0c577c: what the run still writes BY PATH after a folder was exchanged for a link.
type Call = (...args: unknown[]) => Promise<unknown>;
const ID = "11111111-aaaa-4aaa-8aaa-111111111111";

async function exchanged(
  which: "hot" | "archive",
  match: RegExp,
  planted: Record<string, string>,
): Promise<Record<string, string>> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-te-rows-")));
  const hot = path.join(home, ".acpx", "sessions");
  const dirs = { hot, archive: `${hot}-archive` };
  const foreign = path.join(home, "control-only");
  const table = fs as unknown as Record<"open" | "writeFile", Call>;
  const originals = { open: table.open, writeFile: table.writeFile };
  try {
    for (const dir of [dirs.hot, dirs.archive, foreign]) {
      await fs.mkdir(dir, { recursive: true });
    }
    for (const [name, content] of Object.entries(planted)) {
      await fs.writeFile(path.join(foreign, name), content);
    }
    const closedAt = new Date(Date.now() - 60 * 86_400_000);
    const file = path.join(hot, `${ID}.json`);
    await fs.writeFile(
      file,
      JSON.stringify({ acpx_record_id: ID, closed: true, closed_at: closedAt.toISOString() }),
    );
    await fs.utimes(file, closedAt, closedAt);
    const context = createContext(hot, "test");
    const boundaries = resolveBoundaries(context.nowMs);
    const plan = await planArchiveRun(context, boundaries, {
      includeOrphans: true,
      liveness: { primary: undefined, wakeups: { status: "absent" } },
    });
    let fired = false;
    for (const op of ["open", "writeFile"] as const) {
      table[op] = async (...args) => {
        if (!fired && match.test(String(args[0]))) {
          fired = true;
          await fs.rename(dirs[which], `${dirs[which]}.away`);
          await fs.symlink(foreign, dirs[which]);
        }
        return await originals[op](...args);
      };
    }
    await applyArchiveRun({
      context,
      boundaries,
      plan,
      dryRun: false,
      allowFirstRun: true,
    }).catch(() => undefined);
    Object.assign(table, originals);
    assert.ok(fired, "the exchange never happened");
    const out: Record<string, string> = {};
    for (const name of await fs.readdir(foreign)) {
      out[name] = (await fs.stat(path.join(foreign, name))).isFile()
        ? await fs.readFile(path.join(foreign, name), "utf8")
        : "(folder)";
    }
    return out;
  } finally {
    Object.assign(table, originals);
    await removeTempHome(home);
  }
}

test("hot folder exchanged before the index is written: the index.json behind the link stays", async () => {
  const planted = { "index.json": "THE REAL FILE\n" };
  assert.deepEqual(await exchanged("hot", /index\.json\.[^/]*tmp$/, planted), planted);
});

test("archive folder exchanged before the manifest is opened: nothing appears behind the link", async () => {
  assert.deepEqual(await exchanged("archive", /MANIFEST\.tsv$/, {}), {});
});
