import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { encodeArchiveZst } from "../src/session/archive/compressed.js";
import { ArchiveManifestWriter } from "../src/session/archive/manifest.js";
import { buildRestoreRows, statFileSet } from "../src/session/archive/move.js";
import {
  applyArchiveRun,
  createContext,
  planArchiveRun,
  repairArchive,
  runRestore,
  type ArchiveRunResult,
} from "../src/session/archive/operations.js";
import { resolveBoundaries } from "../src/session/archive/retention.js";
import { withTempDir } from "./runtime-test-helpers.js";

// A session with a FINISHED delivery file is archived and the file moves along; one with undelivered work stays
// (brick 9c88aac0). Real folders, the real plan / apply / restore / repair.

const DAY = 24 * 60 * 60 * 1000;
const ID = "11111111-aaaa-4aaa-8aaa-111111111111";
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";

type Store = { hot: string; archive: string };

const message = (state: string, attempt?: Record<string, unknown>): Record<string, unknown> => ({
  id: `m-${state}`,
  wireMessageId: `m-${state}`,
  text: "hello",
  createdAt: "2026-12-01T00:00:00.000Z",
  policy: "deliver-now",
  source: "message",
  state,
  ...(attempt ? { attempt } : {}),
});
// The exact bytes atrium writes (`writeSync`): two spaces, a newline at the end.
const delivery = (...items: unknown[]): string =>
  `${JSON.stringify({ items, paused: false }, null, 2)}\n`;
const FINISHED = delivery(
  message("failed", { generation: 2, failureCode: "retry-exhausted" }),
  message("cancelled"),
);
const WITH_QUEUED = delivery(message("failed"), message("queued"));

async function withStore(body: (store: Store) => Promise<void>): Promise<void> {
  await withTempDir("acpx-finished-delivery-", async (root) => {
    const store = {
      hot: path.join(root, "sessions"),
      archive: path.join(root, "sessions-archive"),
    };
    await fs.mkdir(store.hot);
    await fs.mkdir(store.archive);
    await body(store);
  });
}

async function put(dir: string, name: string, content: string | Buffer): Promise<void> {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  const old = new Date(Date.now() - 60 * DAY);
  await fs.utimes(file, old, old);
}

/** A session closed 60 days ago with a transcript, its lock file, and the delivery files given. */
async function session(store: Store, id: string, files: Record<string, string>): Promise<void> {
  const closedAt = new Date(Date.now() - 60 * DAY).toISOString();
  await put(
    store.hot,
    `${id}.json`,
    JSON.stringify({ acpx_record_id: id, closed: true, closed_at: closedAt }),
  );
  await put(store.hot, `${id}.messages.ndjson`, '{"seq":1}\n');
  await put(store.hot, `${id}.stream.ndjson`, "line\n".repeat(200));
  for (const [suffix, content] of Object.entries(files)) {
    await put(store.hot, `${id}${suffix}`, content);
  }
}

async function archiveRun(store: Store): Promise<ArchiveRunResult> {
  const context = createContext(store.hot, "test");
  const boundaries = resolveBoundaries(context.nowMs);
  const plan = await planArchiveRun(context, boundaries, {
    includeOrphans: true,
    liveness: { primary: undefined, wakeups: { status: "absent" } },
  });
  return await applyArchiveRun({ context, boundaries, plan, dryRun: false, allowFirstRun: true });
}

/** Every session file of a folder with its bytes. */
async function bytesIn(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await fs.readdir(dir)).toSorted()) {
    if (name.startsWith(ID) || name.startsWith(OTHER)) {
      out[name] = (await fs.readFile(path.join(dir, name))).toString("base64");
    }
  }
  return out;
}

/** `act` runs around the rename of `file` (into the archive, or wherever it goes first). */
async function duringRename(
  file: string,
  when: "before" | "after",
  act: () => Promise<void>,
  body: () => Promise<void>,
): Promise<void> {
  const original = fs.rename;
  let fired = false;
  const hooked = async (from: string, to: string): Promise<void> => {
    const mine = !fired && path.basename(from) === file;
    fired ||= mine;
    if (mine && when === "before") {
      await act();
    }
    await original(from, to);
    if (mine && when === "after") {
      await act();
    }
  };
  fs.rename = hooked as typeof fs.rename;
  try {
    await body();
  } finally {
    fs.rename = original;
  }
  assert.ok(fired, `${file} was never renamed: the test exercised nothing`);
}

const lock = ".delivery.json.bQ.delivery.lock";

test("a session whose messages are finished is archived with its file, and comes back byte for byte", async () => {
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED, [lock]: "" });
    const before = await bytesIn(store.hot);
    const mtime = (await fs.stat(path.join(store.hot, `${ID}.delivery.json`))).mtimeMs;

    const run = await archiveRun(store);
    assert.deepEqual(
      run.moved.map((entry) => entry.id),
      [ID],
    );
    assert.deepEqual(run.failures, []);
    assert.deepEqual(await bytesIn(store.hot), {});
    assert.deepEqual(await bytesIn(store.archive), before);

    const back = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual([back.skipped, back.failures, back.warnings], [[], [], []]);
    assert.deepEqual(await bytesIn(store.hot), before);
    assert.deepEqual(await bytesIn(store.archive), {});
    assert.equal((await fs.stat(path.join(store.hot, `${ID}.delivery.json`))).mtimeMs, mtime);
  });
});

test("the same with a compressed transcript in the archive", async () => {
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    const before = await bytesIn(store.hot);
    await archiveRun(store);
    const plain = path.join(store.archive, `${ID}.stream.ndjson`);
    await put(store.archive, `${ID}.stream.ndjson.zst`, encodeArchiveZst(await fs.readFile(plain)));
    await fs.unlink(plain);

    const back = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual([back.skipped, back.failures], [[], []]);
    assert.deepEqual(await bytesIn(store.hot), before);
  });
});

test("undelivered work and unreadable files keep the session, with the reason in the report", async () => {
  const cases: [string, Record<string, string>, RegExp][] = [
    ["queued", { ".delivery.json": WITH_QUEUED }, /queued/],
    ["on its way", { ".delivery.json": delivery(message("delivering")) }, /on its way/],
    ["parked", { ".delivery.json": delivery(message("failed", { refusal: "parked" })) }, /parked/],
    [
      "telling",
      { ".delivery.json": delivery(message("failed", { refusal: "telling" })) },
      /telling/,
    ],
    ["empty", { ".delivery.json": "" }, /invalid JSON/],
    ["old queue", { ".queue.json": '{"items":[]}' }, /\.queue\.json/],
    ["old inflight", { ".inflight.json": '{"sends":[]}' }, /\.inflight\.json/],
    ["old beside finished", { ".delivery.json": FINISHED, ".queue.json": "{}" }, /\.queue\.json/],
  ];
  for (const [label, files, words] of cases) {
    await withStore(async (store) => {
      await session(store, ID, files);
      const before = await bytesIn(store.hot);
      const run = await archiveRun(store);
      assert.deepEqual(run.moved, [], label);
      assert.deepEqual(
        run.plan.blocked.map((b) => b.blocker),
        ["active-delivery-sidecar"],
        label,
      );
      assert.match(run.plan.blocked[0]?.detail ?? "", words, label);
      assert.deepEqual(await bytesIn(store.hot), before, label);
    });
  }
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    await fs.chmod(path.join(store.hot, `${ID}.delivery.json`), 0);
    const run = await archiveRun(store);
    assert.deepEqual(run.moved, []);
    assert.match(run.plan.blocked[0]?.detail ?? "", /unreadable \(EACCES\)/);
  });
});

test("an orphan's delivery files never block, as before", async () => {
  await withStore(async (store) => {
    await put(store.hot, `${ID}.delivery.json`, WITH_QUEUED);
    await put(store.hot, `${ID}.messages.ndjson`, "x\n");
    await put(store.hot, `${OTHER}.queue.json`, "{}");
    await put(store.hot, `${OTHER}.messages.ndjson`, "x\n");
    const run = await archiveRun(store);
    assert.deepEqual(run.moved.map((entry) => entry.id).toSorted(), [ID, OTHER]);
    assert.deepEqual(await bytesIn(store.hot), {});
  });
});

test("a message written into the file during the move: the session stays whole, with the message", async () => {
  // Before the first sidecar moves; and in the last moment, right before the delivery file itself is renamed.
  for (const file of [`${ID}.messages.ndjson`, `${ID}.delivery.json`]) {
    await withStore(async (store) => {
      await session(store, ID, { ".delivery.json": FINISHED });
      await session(store, OTHER, { ".delivery.json": FINISHED });
      const deliveryFile = path.join(store.hot, `${ID}.delivery.json`);
      const before = await bytesIn(store.hot);
      await duringRename(
        file,
        "before",
        () => fs.writeFile(deliveryFile, WITH_QUEUED),
        async () => {
          const run = await archiveRun(store);
          assert.deepEqual(
            run.moved.map((entry) => entry.id),
            [OTHER],
            "the other session is not affected",
          );
          assert.deepEqual(
            run.skippedAtApply.map((s) => [s.id, s.reason]),
            [[ID, "active-delivery-sidecar"]],
          );
          assert.match(run.skippedAtApply[0]?.detail ?? "", /queued/);
          assert.deepEqual(run.failures, []);
        },
      );
      const expected = Object.fromEntries(
        Object.entries(before).filter(([name]) => name.startsWith(ID)),
      );
      expected[`${ID}.delivery.json`] = Buffer.from(WITH_QUEUED).toString("base64");
      assert.deepEqual(await bytesIn(store.hot), expected);
      assert.ok(Object.keys(await bytesIn(store.archive)).every((name) => name.startsWith(OTHER)));
      // The journal knows that the files went back: a repair moves nothing.
      const repair = await repairArchive(createContext(store.hot, "repair"));
      assert.deepEqual([repair.completed, repair.lost, repair.warnings], [[], [], []]);
    });
  }
});

test("a NEW file written after the old one left: the session goes back to it, neither file is overwritten", async () => {
  for (const file of [`${ID}.delivery.json`, `${ID}.json`]) {
    await withStore(async (store) => {
      await session(store, ID, { ".delivery.json": FINISHED });
      const before = await bytesIn(store.hot);
      const deliveryFile = path.join(store.hot, `${ID}.delivery.json`);
      await duringRename(
        file,
        "after",
        () => fs.writeFile(deliveryFile, WITH_QUEUED),
        async () => {
          const run = await archiveRun(store);
          assert.deepEqual(run.moved, []);
          assert.match(run.skippedAtApply[0]?.detail ?? "", /written during the move/);
          assert.deepEqual(run.failures, [
            { id: ID, file: `${ID}.delivery.json`, error: "EEXIST" },
          ]);
        },
      );
      assert.deepEqual(await bytesIn(store.hot), {
        ...before,
        [`${ID}.delivery.json`]: b64(WITH_QUEUED),
      });
      assert.deepEqual(await bytesIn(store.archive), { [`${ID}.delivery.json`]: b64(FINISHED) });
      const repair = await repairArchive(createContext(store.hot, "repair"));
      assert.deepEqual([repair.completed, repair.lost], [[], []]);
      assert.equal(await fs.readFile(deliveryFile, "utf8"), WITH_QUEUED);
    });
  }
});

test("restore with a new delivery file in the hot folder: the session comes back, both files stay", async () => {
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    await archiveRun(store);
    await fs.writeFile(path.join(store.hot, `${ID}.delivery.json`), WITH_QUEUED);

    const back = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual([back.skipped, back.failures], [[], []]);
    assert.deepEqual(
      back.restored.map((entry) => entry.id),
      [ID],
    );
    assert.match(back.warnings.join("\n"), /is kept; the archived one stays/);
    assert.equal(
      await fs.readFile(path.join(store.hot, `${ID}.delivery.json`), "utf8"),
      WITH_QUEUED,
    );
    assert.equal(
      await fs.readFile(path.join(store.archive, `${ID}.delivery.json`), "utf8"),
      FINISHED,
    );
    assert.ok((await fs.readdir(store.hot)).includes(`${ID}.json`));
  });
  // Control: any OTHER file in the way still stops the restore.
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    await archiveRun(store);
    await fs.writeFile(path.join(store.hot, `${ID}.messages.ndjson`), "new\n");
    const back = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual(
      back.skipped.map((s) => s.reason),
      ["already-in-hot-dir"],
    );
  });
});

test("--repair does not finish an interrupted move of a session that holds undelivered work by now", async () => {
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    const before = await bytesIn(store.hot);
    await archiveRun(store);
    // As a crash leaves it: the transcript moved, the delivery file and the record did not; then a message came.
    for (const name of [`${ID}.json`, `${ID}.delivery.json`]) {
      await fs.rename(path.join(store.archive, name), path.join(store.hot, name));
    }
    await fs.writeFile(path.join(store.hot, `${ID}.delivery.json`), WITH_QUEUED);
    const context = createContext(store.hot, "repair");
    const held = await repairArchive(context);
    assert.deepEqual(held.completed, []);
    assert.equal(held.warnings.length, 1);
    assert.match(held.warnings[0] ?? "", /queued.*sessions restore/);
    // The way it names works.
    assert.deepEqual((await runRestore(createContext(store.hot, "restore"), [ID])).failures, []);
    assert.deepEqual(Object.keys(await bytesIn(store.hot)), Object.keys(before));
  });
  // Control: with finished messages the repair completes the move.
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    await archiveRun(store);
    await fs.rename(path.join(store.archive, `${ID}.json`), path.join(store.hot, `${ID}.json`));
    const repair = await repairArchive(createContext(store.hot, "repair"));
    assert.deepEqual(
      repair.completed.map((c) => c.file),
      [`${ID}.json`],
    );
  });
});

// ── the archiver is killed after the delivery file moved and before it was judged ────────────────────────────────────

/** The state it leaves: the record live, the rest archived, and a waiting message in the archived delivery file. */
async function killedWithMessage(store: Store): Promise<Record<string, string>> {
  await session(store, ID, { ".delivery.json": FINISHED, [lock]: "" });
  const whole = await bytesIn(store.hot);
  await archiveRun(store);
  await fs.rename(path.join(store.archive, `${ID}.json`), path.join(store.hot, `${ID}.json`));
  await put(store.archive, `${ID}.delivery.json`, WITH_QUEUED);
  return { ...whole, [`${ID}.delivery.json`]: b64(WITH_QUEUED) };
}

const b64 = (text: string): string => Buffer.from(text).toString("base64");
const repairOnce = async (store: Store) => await repairArchive(createContext(store.hot, "repair"));

test("killed, then --repair: the move is not completed, and the command it names works", async () => {
  await withStore(async (store) => {
    const whole = await killedWithMessage(store);
    const archived = await bytesIn(store.archive);
    const repair = await repairOnce(store);
    assert.deepEqual([repair.completed, repair.lost], [[], []]);
    assert.equal(repair.warnings.length, 1);
    assert.match(repair.warnings[0] ?? "", new RegExp(`queued.*acpx sessions restore ${ID}`));
    assert.deepEqual(await bytesIn(store.archive), archived);

    const back = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual([back.skipped, back.failures], [[], []]);
    assert.deepEqual(await bytesIn(store.hot), whole);
    assert.deepEqual((await repairOnce(store)).warnings, []);
    // The message is through: a repair must not take the record away from the files that came back.
    await put(store.hot, `${ID}.delivery.json`, FINISHED);
    assert.deepEqual((await repairOnce(store)).completed, []);
  });
});

test("killed, then a night: the session is whole again by itself, compressed files and a reopened session included", async () => {
  for (const reopened of [false, true]) {
    await withStore(async (store) => {
      const whole = await killedWithMessage(store);
      const plain = path.join(store.archive, `${ID}.stream.ndjson`);
      await put(
        store.archive,
        `${ID}.stream.ndjson.zst`,
        encodeArchiveZst(await fs.readFile(plain)),
      );
      await fs.unlink(plain);
      if (reopened) {
        // What atrium does before it hands a message to a closed session. The run does not select it any more.
        const record = JSON.stringify({
          acpx_record_id: ID,
          closed: false,
          last_used_at: new Date().toISOString(),
        });
        await fs.writeFile(path.join(store.hot, `${ID}.json`), record);
        whole[`${ID}.json`] = b64(record);
      }
      const run = await archiveRun(store);
      assert.deepEqual([run.moved, run.failures], [[], []]);
      assert.match(
        run.warnings.join("\n"),
        /interrupted, and a message is queued; 4 archived file\(s\) brought back/,
      );
      assert.deepEqual(await bytesIn(store.hot), whole);
      assert.deepEqual(await bytesIn(store.archive), {});
      const repair = await repairOnce(store);
      assert.deepEqual([repair.completed, repair.lost, repair.warnings], [[], [], []]);
    });
  }
});

test("killed, then a night with a newer live delivery file: nothing is overwritten, both are kept, it is said every time", async () => {
  await withStore(async (store) => {
    const whole = await killedWithMessage(store);
    const newer = delivery(message("delivering"));
    await put(store.hot, `${ID}.delivery.json`, newer);
    const asked = await repairOnce(store);
    assert.deepEqual(asked.completed, []);
    assert.match(
      asked.warnings[0] ?? "",
      /would refuse, because .*\.delivery\.json exists live too/,
    );
    const refused = await runRestore(createContext(store.hot, "restore"), [ID]);
    assert.deepEqual(
      refused.skipped.map((s) => s.reason),
      ["already-in-hot-dir"],
      "the warning is right",
    );

    for (let night = 1; night <= 2; night++) {
      const run = await archiveRun(store);
      assert.deepEqual(run.moved, []);
      assert.deepEqual(
        run.failures,
        [{ id: ID, file: `${ID}.delivery.json`, error: "EEXIST" }],
        `night ${night}`,
      );
      assert.deepEqual(await bytesIn(store.hot), { ...whole, [`${ID}.delivery.json`]: b64(newer) });
      assert.deepEqual(await bytesIn(store.archive), { [`${ID}.delivery.json`]: b64(WITH_QUEUED) });
    }
    const repair = await repairOnce(store);
    assert.deepEqual([repair.completed, repair.lost], [[], []]);
    assert.match(repair.warnings[0] ?? "", /queued/);
  });
});

test("every row settled, the record live, a waiting message in the archive (what an undo of 8a01df26 left): named, then healed", async () => {
  await withStore(async (store) => {
    const whole = await killedWithMessage(store);
    const context = createContext(store.hot, "old-undo");
    const writer = await ArchiveManifestWriter.open(store.archive, context.at, context.wave);
    const stats = await statFileSet(store.hot, [`${ID}.json`]);
    await writer.appendIdBlock(buildRestoreRows(writer, ID, stats));
    await writer.close();
    assert.match((await repairOnce(store)).warnings.join("\n"), /queued.*sessions restore/);
    await archiveRun(store);
    assert.deepEqual(await bytesIn(store.hot), whole);
  });
});

test("killed while the session was going back: the next night finishes it", async () => {
  await withStore(async (store) => {
    const whole = await killedWithMessage(store);
    // One file is already back, one exists under both names (between link and unlink), no row was written.
    await fs.rename(
      path.join(store.archive, `${ID}.messages.ndjson`),
      path.join(store.hot, `${ID}.messages.ndjson`),
    );
    await fs.link(
      path.join(store.archive, `${ID}.delivery.json`),
      path.join(store.hot, `${ID}.delivery.json`),
    );
    const run = await archiveRun(store);
    assert.deepEqual([run.moved, run.failures], [[], []]);
    assert.deepEqual(await bytesIn(store.hot), whole);
    assert.deepEqual(await bytesIn(store.archive), {});
    assert.deepEqual((await repairOnce(store)).completed, []);
  });
});

const realOf = (dir: unknown): string => {
  try {
    return realpathSync(String(dir));
  } catch {
    return String(dir);
  }
};

test("a killed move with finished messages is completed the next night, and a normal night never lists the archive for it", async () => {
  const listings = async (store: Store): Promise<number> => {
    const original = fs.readdir;
    let count = 0;
    const counting = (dir: unknown, ...rest: unknown[]): unknown => {
      // Also through a held folder (`/proc/self/fd/N`): the run lists the archive by its open handle.
      count += realOf(dir) === realOf(store.archive) ? 1 : 0;
      return (original as (...args: unknown[]) => unknown)(dir, ...rest);
    };
    fs.readdir = counting as unknown as typeof original;
    try {
      await archiveRun(store);
    } finally {
      fs.readdir = original;
    }
    return count;
  };
  await withStore(async (store) => {
    await session(store, ID, { ".delivery.json": FINISHED });
    const whole = await bytesIn(store.hot);
    const one = await listings(store);
    await fs.rename(path.join(store.archive, `${ID}.json`), path.join(store.hot, `${ID}.json`));
    assert.equal(await listings(store), one, "no message waits: no listing");
    assert.deepEqual(await bytesIn(store.archive), whole);
    // Control: the instrument sees the listing of the rare case.
    await fs.rename(path.join(store.archive, `${ID}.json`), path.join(store.hot, `${ID}.json`));
    await put(store.archive, `${ID}.delivery.json`, WITH_QUEUED);
    assert.ok((await listings(store)) > one);
  });
});
