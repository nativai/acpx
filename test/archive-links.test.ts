import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  runCompressSweep,
  runDecompressSweep,
  selectCompressible,
  uniqueSweepWave,
} from "../src/session/archive/compress-sweep.js";
import {
  compressArchivedFile,
  encodeArchiveZst,
  readArchivedFileVerified,
  statArchivedFile,
} from "../src/session/archive/compressed.js";
import { catArchivedFile, thawArchivedSession } from "../src/session/archive/thaw.js";
import { removeTempHome } from "./temp-home.js";

// Brick 117db937: every agent can write in `sessions-archive`; the control pod compresses there. No link, hard
// link, pipe or linked folder may make it read, pack, overwrite or remove a file that is not in the archive.

const SECRET = "only the control pod sees this\n".repeat(400);
const PLAIN = "a line of a transcript of an archived session\n".repeat(400);
const ID = "0b7c1f0a-1111-4222-8333-444455556666";
const LINKED = `${ID}.stream.ndjson`;
const OWN = "1c7c1f0a-1111-4222-8333-444455556666.stream.ndjson";

type Rig = { home: string; hot: string; archive: string; staging: string; secret: string };

async function withRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-archive-links-")));
  const hot = path.join(home, ".acpx", "sessions");
  const archive = `${hot}-archive`;
  const staging = path.join(archive, "COMPRESSION", "staging");
  const secret = path.join(home, "control-only", "secret");
  try {
    for (const dir of [hot, staging, path.dirname(secret)]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(secret, SECRET);
    await run({ home, hot, archive, staging, secret });
  } finally {
    await removeTempHome(home);
  }
}

async function sweep(rig: Rig, apply = true) {
  return await runCompressSweep({
    context: {
      hotDir: rig.hot,
      archiveDir: rig.archive,
      at: new Date().toISOString(),
      wave: uniqueSweepWave("links", Date.now()),
    },
    apply,
    initialize: true,
    skipReaderCheck: true,
    readerProbe: async () => ({ ok: true }),
    runtimeInfoPath: path.join(rig.home, "no-info.json"),
  });
}

/** Every file below `dir`, by real entry: nothing is followed. */
async function regularFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
}

async function assertSecretUntouched(rig: Rig): Promise<void> {
  assert.equal(await fs.readFile(rig.secret, "utf8"), SECRET);
  assert.deepEqual(await fs.readdir(path.dirname(rig.secret)), ["secret"]);
}

async function assertNotPacked(rig: Rig): Promise<void> {
  const packed = encodeArchiveZst(Buffer.from(SECRET));
  for (const file of await regularFiles(rig.archive)) {
    assert.ok(!(await fs.readFile(file)).equals(packed), `${file} holds the foreign content`);
  }
  await assert.rejects(fs.lstat(path.join(rig.archive, `${LINKED}.zst`)), { code: "ENOENT" });
}

const PUT: Record<string, (at: string, rig: Rig) => Promise<void>> = {
  "a link": async (at, rig) => await fs.symlink(rig.secret, at),
  "a hard link": async (at, rig) => await fs.link(rig.secret, at),
  "a pipe": async (at) => void execFileSync("mkfifo", [at]),
};

for (const [what, put] of Object.entries(PUT)) {
  test(`the night leaves out ${what}, names it and compresses the others`, async () => {
    await withRig(async (rig) => {
      await put(path.join(rig.archive, LINKED), rig);
      await fs.writeFile(path.join(rig.archive, OWN), PLAIN);

      const result = await sweep(rig);

      assert.equal(result.outcome, "applied");
      assert.deepEqual(result.failures, []);
      assert.deepEqual(
        result.compressed.map((row) => row.file),
        [OWN],
      );
      const named = `left out: ${path.join(rig.archive, LINKED)} `;
      assert.ok(result.warnings.some((w) => w.startsWith(named)));
      await assertNotPacked(rig);
      await assertSecretUntouched(rig);
      await fs.lstat(path.join(rig.archive, LINKED)); // still there
    });
  });

  test(`peek, --cat and the size refuse ${what}: never an empty conversation`, async () => {
    await withRig(async (rig) => {
      await put(path.join(rig.archive, LINKED), rig);
      const to = path.join(rig.home, "thaw");
      await fs.mkdir(to);
      const thaw = thawArchivedSession({ id: ID, to, hotDir: rig.hot, archiveDir: rig.archive });

      await assert.rejects(thaw, { code: "not-own-file" });
      await assert.rejects(catArchivedFile(rig.archive, LINKED));
      await assert.rejects(statArchivedFile(rig.archive, LINKED), /follows no link/);
      await assert.rejects(readArchivedFileVerified(rig.archive, LINKED), /follows no link/);
      assert.deepEqual(await fs.readdir(to), []);
    });
  });
}

test("a link put there during the run is not followed", async () => {
  await withRig(async (rig) => {
    const plain = path.join(rig.archive, LINKED);
    await fs.writeFile(plain, PLAIN);
    assert.equal(
      (
        await selectCompressible({
          ...rig,
          hotDir: rig.hot,
          archiveDir: rig.archive,
          at: "",
          wave: "",
        })
      ).candidates.length,
      1,
    );
    // exchanged between the selection and the read
    await fs.rm(plain);
    await fs.symlink(rig.secret, plain);

    await assert.rejects(
      compressArchivedFile({
        dir: rig.archive,
        logicalName: LINKED,
        stagingDir: rig.staging,
        journal: { begin: async () => {} },
      }),
      (error: Error) => error.message.startsWith(`${plain} `),
    );
    await assertNotPacked(rig);
    await assertSecretUntouched(rig);
  });
});

test("folders exchanged for links during the run change nothing outside", async () => {
  await withRig(async (rig) => {
    const plain = path.join(rig.archive, LINKED);
    await fs.writeFile(plain, PLAIN);
    const elsewhere = path.join(rig.home, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, LINKED), SECRET);

    const outcome = await compressArchivedFile({
      dir: rig.archive,
      logicalName: LINKED,
      stagingDir: rig.staging,
      journal: {
        begin: async () => {
          await fs.rename(rig.archive, `${rig.archive}.moved`);
          await fs.symlink(elsewhere, rig.archive);
        },
      },
    });

    assert.equal(outcome.status, "compressed");
    assert.equal(await fs.readFile(path.join(elsewhere, LINKED), "utf8"), SECRET);
    assert.deepEqual(await fs.readdir(elsewhere), [LINKED]);
  });
});

for (const folder of ["", "COMPRESSION", "COMPRESSION/staging", "COMPRESSION/quarantine"]) {
  test(`a linked folder in the place of ${folder || "the archive"}: the compression is refused`, async () => {
    await withRig(async (rig) => {
      const foreign = path.join(rig.home, "foreign");
      await fs.mkdir(foreign);
      const old = path.join(foreign, OWN);
      await fs.writeFile(old, PLAIN);
      await fs.utimes(old, 1_000_000, 1_000_000);
      const at = path.join(rig.archive, folder);
      await fs.rm(at, { recursive: true, force: true });
      await fs.symlink(foreign, at);

      const result = await sweep(rig);

      assert.equal(result.outcome, "refused");
      assert.equal(result.error?.code, "not-own-file");
      assert.deepEqual(await fs.readdir(foreign), [OWN]);
      assert.equal(await fs.readFile(old, "utf8"), PLAIN);
    });
  });
}

test("a linked journal is not appended to", async () => {
  await withRig(async (rig) => {
    await fs.writeFile(path.join(rig.archive, OWN), PLAIN);
    await fs.symlink(rig.secret, path.join(rig.archive, "COMPRESSION", "journal.tsv"));

    const result = await sweep(rig);

    assert.equal(result.error?.code, "not-own-file");
    await assertSecretUntouched(rig);
  });
});

test("a linked .zst is named, and neither decompressed nor read", async () => {
  await withRig(async (rig) => {
    const foreign = path.join(rig.home, "control-only", "secret");
    await fs.symlink(foreign, path.join(rig.archive, `${LINKED}.zst`));

    const night = await sweep(rig);
    assert.ok(night.warnings.some((w) => w.includes(`${LINKED}.zst`)));
    const back = await runDecompressSweep({
      context: { hotDir: rig.hot, archiveDir: rig.archive, at: "a", wave: "back" },
      ids: "all",
      apply: true,
    });
    assert.deepEqual(back.decompressed, []);
    assert.deepEqual(back.failures, []);
    assert.ok(back.warnings.some((w) => w.startsWith("left out:")));
    await assertSecretUntouched(rig);
  });
});

test("acpx's own second name stays allowed: a compression killed between link and unlink", async () => {
  await withRig(async (rig) => {
    const plain = path.join(rig.archive, LINKED);
    await fs.writeFile(plain, PLAIN);
    await fs.link(plain, path.join(rig.staging, `${LINKED}.999.abc.tmp`));
    assert.equal((await readArchivedFileVerified(rig.archive, LINKED))?.bytes.toString(), PLAIN);

    await fs.rm(path.join(rig.staging, `${LINKED}.999.abc.tmp`));
    await fs.link(plain, path.join(rig.hot, LINKED)); // a put-back killed there
    assert.equal((await readArchivedFileVerified(rig.archive, LINKED))?.bytes.toString(), PLAIN);
  });
});
