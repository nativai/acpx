import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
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
      const b64 = (text: string): string => Buffer.from(text).toString("base64");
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
