// Brick 24023bc1 — `acpx sessions set-metadata <key> <value>` changes EXACTLY ONE KEY of the record AS IT STANDS
// ON DISK AT WRITE TIME. It read the record before it took the record's lock (`requireExplicitSessionRecord`) and
// handed that early copy, plus the one key, to `writeSessionRecord`; with no metadata baseline for the new object
// the merge was "disk ∪ early copy, early copy winning", and every field the write path does not merge (a title,
// a usage counter, acpx state) went back as the early copy had it.
//
// The window is held open DETERMINISTICALLY, with real acpx processes: the test holds `<id>.json.lock`, starts
// the CLI with `test/setmeta-lock-wait-hook.ts` imported, and waits for the hook's marker — written the first
// time the CLI's create of that lock is refused with EEXIST, i.e. the CLI is waiting on the test's lock, and
// carrying how many times it had read the record file by then (asserted > 0: the early read happened). Writer
// B's change is then made to the record file under that same lock, the lock released, and the CLI finishes.
// Red on unfixed dev f6f54dbf for rows 1-3 (values in the brick's verification/REPRO.md).
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { withRecordFileLock } from "../src/session/persistence/record-file-lock.js";
import { withTempHome } from "./runtime-test-helpers.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const WAIT_HOOK_URL = new URL("./setmeta-lock-wait-hook.js", import.meta.url).href;
const AGENT = `node ${JSON.stringify(MOCK_AGENT_PATH)}`;
const ROW_TIMEOUT_MS = 120_000;

type Raw = Record<string, unknown> & { metadata?: Record<string, string>; title?: unknown };
type Finished = { code: number | null; stdout: string; stderr: string };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function start(homeDir: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<Finished> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    ACPX_STATE_HOME: homeDir,
    ACPX_BRICK_POOL_DIR: path.join(homeDir, "empty-brick-pool"),
    ...env,
  };
  for (const key of ["ACPX_SESSION_URL", "ACPX_SESSION_NAME", "ACPX_PARENT_SESSION_URL"]) {
    delete childEnv[key];
  }
  const cwd = path.join(homeDir, "cwd");
  fs.mkdirSync(cwd, { recursive: true });
  const child = spawn(
    process.execPath,
    [CLI_PATH, "--agent", AGENT, "--approve-all", "--cwd", cwd, ...args],
    { env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  return new Promise<Finished>((resolve) => {
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const recordFile = (homeDir: string, id: string): string =>
  path.join(homeDir, ".acpx", "sessions", `${id}.json`);

function readRaw(homeDir: string, id: string): Raw {
  return JSON.parse(fs.readFileSync(recordFile(homeDir, id), "utf8")) as Raw;
}

/** Writer B: a raw patch of the record file — the caller holds the record's lock. */
function patchRecordFile(homeDir: string, id: string, patch: (raw: Raw) => void): void {
  const file = recordFile(homeDir, id);
  const raw = readRaw(homeDir, id);
  patch(raw);
  const temporary = `${file}.writer-b.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(raw)}\n`);
  fs.renameSync(temporary, file);
}

async function newSessionWith(homeDir: string, metadata: Record<string, string>): Promise<string> {
  const created = await start(homeDir, ["--format", "json", "sessions", "new"]);
  assert.equal(created.code, 0, created.stderr);
  const id = (JSON.parse(created.stdout.trim()) as { acpxRecordId?: string }).acpxRecordId;
  assert.equal(typeof id, "string");
  for (const [key, value] of Object.entries(metadata)) {
    const set = await setMetadata(homeDir, id as string, key, value);
    assert.equal(set.code, 0, set.stderr);
  }
  return id as string;
}

function setMetadata(
  homeDir: string,
  id: string,
  key: string,
  value: string,
  env: NodeJS.ProcessEnv = {},
  format: string[] = [],
): Promise<Finished> {
  return start(
    homeDir,
    [...format, "sessions", "set-metadata", key, value, "--session-id", id],
    env,
  );
}

/**
 * Starts `set-metadata <key> <value>` while the test holds the record's lock, waits until that CLI has read the
 * record and is refused the lock, runs `writerB` on the record file under the test's lock, releases, and returns
 * the CLI's result. `writers` > 1 starts that many set-metadata CLIs (one key each) the same way.
 */
async function setMetadataAcrossWindow(
  homeDir: string,
  id: string,
  sets: Array<[key: string, value: string]>,
  writerB: () => void,
): Promise<Finished[]> {
  const file = recordFile(homeDir, id);
  let running: Array<Promise<Finished>> = [];
  await withRecordFileLock(file, async () => {
    const markers = sets.map((_, index) => path.join(homeDir, `waiting-${index}`));
    running = sets.map(([key, value], index) =>
      setMetadata(homeDir, id, key, value, {
        NODE_OPTIONS: `--import=${WAIT_HOOK_URL}`,
        SETMETA_WAIT_MARKER: markers[index],
        SETMETA_LOCK_PATH: `${file}.lock`,
        SETMETA_RECORD_PATH: file,
      }),
    );
    for (const marker of markers) {
      await waitUntil(`${marker}: the set-metadata CLI to wait on the record lock`, () =>
        fs.existsSync(marker),
      );
      const seen = JSON.parse(fs.readFileSync(marker, "utf8")) as {
        recordReadsBeforeWait: number;
      };
      assert.ok(
        seen.recordReadsBeforeWait > 0,
        "control: the CLI read the record BEFORE it waited on the lock (the early read under test)",
      );
    }
    writerB();
  });
  const finished = await Promise.all(running);
  for (const result of finished) {
    assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
  }
  return finished;
}

test(
  "24023bc1 row 1: a metadata key another writer CHANGED after set-metadata's read is not set back",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-changed-", async (homeDir) => {
      const id = await newSessionWith(homeDir, { te_k: "k-before" });
      await setMetadataAcrossWindow(homeDir, id, [["te_j", "j-set"]], () =>
        patchRecordFile(homeDir, id, (raw) => {
          raw.metadata = { ...raw.metadata, te_k: "k-by-writer-b" };
        }),
      );
      const raw = readRaw(homeDir, id);
      assert.equal(raw.metadata?.te_j, "j-set", "control: set-metadata's own key landed");
      assert.equal(raw.metadata?.te_k, "k-by-writer-b", "writer B's value of te_k");
    });
  },
);

test(
  "24023bc1 row 2: a metadata key another writer DELETED after set-metadata's read does not come back",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-deleted-", async (homeDir) => {
      const id = await newSessionWith(homeDir, { te_k: "k-before" });
      await setMetadataAcrossWindow(homeDir, id, [["te_j", "j-set"]], () =>
        patchRecordFile(homeDir, id, (raw) => {
          const metadata = { ...raw.metadata };
          delete metadata.te_k;
          raw.metadata = metadata;
        }),
      );
      const raw = readRaw(homeDir, id);
      assert.equal(raw.metadata?.te_j, "j-set", "control: set-metadata's own key landed");
      assert.equal(
        Object.prototype.hasOwnProperty.call(raw.metadata ?? {}, "te_k"),
        false,
        `te_k must stay deleted; on disk: ${JSON.stringify(raw.metadata)}`,
      );
    });
  },
);

test(
  "24023bc1 row 3: a non-metadata field (title) another writer changed after set-metadata's read is not set back",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-title-", async (homeDir) => {
      const id = await newSessionWith(homeDir, {});
      const titleBefore = readRaw(homeDir, id).title;
      assert.notEqual(titleBefore, "title by writer B", "control: the title differs before");
      await setMetadataAcrossWindow(homeDir, id, [["te_j", "j-set"]], () =>
        patchRecordFile(homeDir, id, (raw) => {
          raw.title = "title by writer B";
        }),
      );
      const raw = readRaw(homeDir, id);
      assert.equal(raw.metadata?.te_j, "j-set", "control: set-metadata's own key landed");
      assert.equal(raw.title, "title by writer B", "writer B's title");
    });
  },
);

test(
  "24023bc1 row 4 (positive): two set-metadata CLIs for DIFFERENT keys, both parked on the lock, both land",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-two-keys-", async (homeDir) => {
      const id = await newSessionWith(homeDir, { te_keep: "kept" });
      await setMetadataAcrossWindow(
        homeDir,
        id,
        [
          ["te_a", "a-value"],
          ["te_b", "b-value"],
        ],
        () => {},
      );
      const metadata = readRaw(homeDir, id).metadata;
      assert.equal(metadata?.te_a, "a-value");
      assert.equal(metadata?.te_b, "b-value");
      assert.equal(metadata?.te_keep, "kept");
    });
  },
);

test(
  "24023bc1 row 5 (positive): a plain set-metadata persists its value, leaves every other key, and prints as before",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-plain-", async (homeDir) => {
      const id = await newSessionWith(homeDir, { te_other: "other", te_k: "old" });
      const before = readRaw(homeDir, id);

      const text = await setMetadata(homeDir, id, "te_k", "  new value  ");
      assert.equal(text.code, 0, text.stderr);
      assert.equal(text.stdout, "metadata set: te_k=new value\n");
      const quiet = await setMetadata(homeDir, id, "te_q", "q", {}, ["--format", "quiet"]);
      assert.equal(quiet.stdout, "q\n");
      const json = await setMetadata(homeDir, id, "te_j", "j", {}, ["--format", "json"]);
      assert.equal(json.code, 0, json.stderr);
      const emitted = JSON.parse(json.stdout.trim()) as Record<string, unknown>;
      assert.equal(emitted.action, "metadata_set");
      assert.equal(emitted.key, "te_j");
      assert.equal(emitted.value, "j");
      assert.equal(emitted.acpxRecordId, id);

      const after = readRaw(homeDir, id);
      assert.deepEqual(after.metadata, {
        ...before.metadata,
        te_k: "new value",
        te_q: "q",
        te_j: "j",
      });
      assert.equal(after.title, before.title);
      assert.deepEqual(after.acpx, before.acpx);
    });
  },
);

test(
  "24023bc1 row 6 (negative): set-metadata of an ARCHIVED session is refused and re-creates no hot record",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-archived-", async (homeDir) => {
      const id = await newSessionWith(homeDir, { te_k: "k-before" });
      const closed = await start(homeDir, ["sessions", "close", "--session-id", id]);
      assert.equal(closed.code, 0, `${closed.stdout}${closed.stderr}`);
      const hot = path.join(homeDir, ".acpx", "sessions");
      const archive = path.join(homeDir, ".acpx", "sessions-archive");
      fs.mkdirSync(archive, { recursive: true });
      for (const name of fs.readdirSync(hot).filter((entry) => entry.startsWith(id))) {
        fs.renameSync(path.join(hot, name), path.join(archive, name));
      }
      const archivedBytes = fs.readFileSync(path.join(archive, `${id}.json`), "utf8");

      const refused = await setMetadata(homeDir, id, "te_j", "j-set");
      assert.notEqual(refused.code, 0, "set-metadata of an archived session must fail");
      assert.match(`${refused.stdout}${refused.stderr}`, /archived/);
      assert.equal(fs.existsSync(recordFile(homeDir, id)), false, "no hot record re-created");
      assert.equal(
        fs.readFileSync(path.join(archive, `${id}.json`), "utf8"),
        archivedBytes,
        "the archived record is byte-unchanged",
      );
    });
  },
);

test(
  "24023bc1 row 7 (positive): a record with NO `metadata` field on disk gets exactly the one key, nothing else changes",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-no-metadata-", async (homeDir) => {
      const id = await newSessionWith(homeDir, {});
      await withRecordFileLock(recordFile(homeDir, id), async () => {
        patchRecordFile(homeDir, id, (raw) => {
          delete raw.metadata;
        });
      });
      const before = readRaw(homeDir, id);
      assert.equal(Object.hasOwn(before, "metadata"), false, "control: no metadata field on disk");

      const set = await setMetadata(homeDir, id, "task_folder", "/abs");
      assert.equal(set.code, 0, `${set.stdout}${set.stderr}`);
      const after = readRaw(homeDir, id);
      assert.deepEqual(after.metadata, { task_folder: "/abs" });
      const { metadata: _added, ...rest } = after;
      assert.deepEqual(rest, before, "every other field is byte-for-byte as before");
    });
  },
);

test(
  "24023bc1 row 8 (negative): an unreadable record (invalid JSON) is refused, naming the session, and left as it is",
  { timeout: ROW_TIMEOUT_MS },
  async () => {
    await withTempHome("acpx-setmeta-corrupt-", async (homeDir) => {
      const id = await newSessionWith(homeDir, {});
      const file = recordFile(homeDir, id);
      // The corrupt bytes appear in the window, after set-metadata's own (successful) resolve read.
      await setMetadataAcrossWindowExpectingFailure(homeDir, id, () => {
        fs.writeFileSync(`${file}.writer-b.tmp`, "{ not json\n");
        fs.renameSync(`${file}.writer-b.tmp`, file);
      }).then((result) => {
        assert.notEqual(result.code, 0, "set-metadata on an unreadable record must fail");
        assert.match(
          `${result.stdout}${result.stderr}`,
          new RegExp(`session record ${id} is not readable .*nothing was written`),
        );
      });
      assert.equal(fs.readFileSync(file, "utf8"), "{ not json\n", "the file bytes are unchanged");
    });
  },
);

/** `setMetadataAcrossWindow` for one `te_j` set whose CLI is EXPECTED to fail: returns its result unasserted. */
async function setMetadataAcrossWindowExpectingFailure(
  homeDir: string,
  id: string,
  writerB: () => void,
): Promise<Finished> {
  const file = recordFile(homeDir, id);
  const marker = path.join(homeDir, "waiting-fail");
  let running: Promise<Finished> | undefined;
  await withRecordFileLock(file, async () => {
    running = setMetadata(homeDir, id, "te_j", "j-set", {
      NODE_OPTIONS: `--import=${WAIT_HOOK_URL}`,
      SETMETA_WAIT_MARKER: marker,
      SETMETA_LOCK_PATH: `${file}.lock`,
      SETMETA_RECORD_PATH: file,
    });
    await waitUntil("the set-metadata CLI to wait on the record lock", () => fs.existsSync(marker));
    writerB();
  });
  return await (running as Promise<Finished>);
}
