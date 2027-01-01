import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureTranscriptAtConfigDir,
  portTranscript,
  selectFreshestTranscript,
  transcriptCwdHash,
  transcriptJsonlPath,
} from "../src/config/subscription-transcript.js";
import { readExitTailFile } from "../src/config/transcript-dedup.js";
import {
  conversation,
  exitLine,
  jsonl,
  queueOperationLine,
  sha256File,
  writeFileAt,
} from "./transcript-fixture-test-helpers.js";

const CWD = "/work/proj";
const ACP_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** Minimal transcript-bearing record for ensureTranscriptAtConfigDir. */
function transcriptRecord() {
  return { cwd: CWD, acpSessionId: ACP_ID, acpx: {} };
}

/** Isolate ensure() from any real subscription registry / ~/.claude. */
function ensureOpts(dir: string, sourceConfigDirs: string[]) {
  return {
    homeDir: dir,
    registry: { subscriptions: [] },
    sourceConfigDirs,
  };
}

/** Write a transcript JSONL whose last entry carries the given ISO timestamp. */
async function writeTranscriptAt(
  configDir: string,
  isoTimestamp: string,
  marker: string,
): Promise<string> {
  const jsonlPath = transcriptJsonlPath(configDir, CWD, ACP_ID);
  await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
  const body =
    `{"type":"user","timestamp":"2026-07-10T00:00:00.000Z","text":"first"}\n` +
    `{"type":"assistant","timestamp":"${isoTimestamp}","text":"${marker}"}\n`;
  await fs.writeFile(jsonlPath, body);
  return jsonlPath;
}

async function readIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function supersededSidecar(configDir: string): Promise<string | undefined> {
  const dir = path.dirname(transcriptJsonlPath(configDir, CWD, ACP_ID));
  const entries = await fs.readdir(dir);
  const sidecar = entries.find(
    (name) => name.startsWith(`${ACP_ID}.superseded-`) && name.endsWith(".jsonl"),
  );
  return sidecar ? path.join(dir, sidecar) : undefined;
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-transcript-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("transcriptCwdHash replaces every character outside [A-Za-z0-9-] with a dash", () => {
  // Slash-only cwds — unchanged by the brick://ae715773 fix, and the reason the
  // bug survived so long: for these the old and new derivations agree.
  assert.equal(transcriptCwdHash("/workspace/temp"), "-workspace-temp");
  assert.equal(transcriptCwdHash("/a/b/c"), "-a-b-c");

  // The characters the old derivation dropped. Pinned against Claude Code's real
  // behaviour by the live probes in test/transcript-cwd-slug.test.ts — that file
  // is the authority; these are the fast regression guard.
  assert.equal(transcriptCwdHash("/w/p/.bare"), "-w-p--bare");
  assert.equal(transcriptCwdHash("/w/p/v1.2.3"), "-w-p-v1-2-3");
  assert.equal(transcriptCwdHash("/w/p/under_score"), "-w-p-under-score");
  assert.equal(transcriptCwdHash("/w/p/multi..dots"), "-w-p-multi--dots");

  // Preserved: case, digits, and an existing hyphen.
  assert.equal(transcriptCwdHash("/w/Proj-2/Main"), "-w-Proj-2-Main");
});

test("transcriptJsonlPath builds <configDir>/projects/<cwdHash>/<id>.jsonl", () => {
  assert.equal(
    transcriptJsonlPath("/cfg/subA", "/workspace/temp", "abc-123"),
    path.join("/cfg/subA", "projects", "-workspace-temp", "abc-123.jsonl"),
  );
});

test("portTranscript copies the JSONL into the destination projects tree", async () => {
  await withTempDir(async (dir) => {
    const srcConfigDir = path.join(dir, "subA");
    const dstConfigDir = path.join(dir, "subB");
    const cwd = "/work/proj";
    const acpSessionId = "11111111-2222-3333-4444-555555555555";

    const src = transcriptJsonlPath(srcConfigDir, cwd, acpSessionId);
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, '{"type":"user","sessionId":"x"}\n');

    const result = await portTranscript({ srcConfigDir, dstConfigDir, cwd, acpSessionId });
    assert.deepEqual(result, { copied: true });

    const dst = transcriptJsonlPath(dstConfigDir, cwd, acpSessionId);
    assert.equal(await fs.readFile(dst, "utf8"), '{"type":"user","sessionId":"x"}\n');
  });
});

test("portTranscript is overwrite-safe (idempotent re-copy)", async () => {
  await withTempDir(async (dir) => {
    const srcConfigDir = path.join(dir, "subA");
    const dstConfigDir = path.join(dir, "subB");
    const cwd = "/work/proj";
    const acpSessionId = "id-1";

    const src = transcriptJsonlPath(srcConfigDir, cwd, acpSessionId);
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, "v1\n");

    await portTranscript({ srcConfigDir, dstConfigDir, cwd, acpSessionId });
    await fs.writeFile(src, "v2-newer\n");
    const result = await portTranscript({ srcConfigDir, dstConfigDir, cwd, acpSessionId });

    assert.deepEqual(result, { copied: true });
    const dst = transcriptJsonlPath(dstConfigDir, cwd, acpSessionId);
    assert.equal(await fs.readFile(dst, "utf8"), "v2-newer\n");
  });
});

test("portTranscript no-ops when the source JSONL is absent (fresh session)", async () => {
  await withTempDir(async (dir) => {
    const srcConfigDir = path.join(dir, "subA");
    const dstConfigDir = path.join(dir, "subB");
    const cwd = "/work/proj";
    const acpSessionId = "never-prompted";

    const result = await portTranscript({ srcConfigDir, dstConfigDir, cwd, acpSessionId });
    assert.deepEqual(result, { copied: false, reason: "no-source" });

    const dst = transcriptJsonlPath(dstConfigDir, cwd, acpSessionId);
    await assert.rejects(() => fs.access(dst));
  });
});

test("portTranscript no-ops when src and dst dirs are identical", async () => {
  await withTempDir(async (dir) => {
    const cwd = "/work/proj";
    const acpSessionId = "same";
    const result = await portTranscript({
      srcConfigDir: dir,
      dstConfigDir: dir,
      cwd,
      acpSessionId,
    });
    assert.deepEqual(result, { copied: false, reason: "same-dir" });
  });
});

// --- ensureTranscriptAtConfigDir: freshness selection (context-rollback fix, brick://08ac840f) ---

test("ensure: stale destination + fresher source → ported, stale dest renamed aside", async () => {
  await withTempDir(async (dir) => {
    const src = path.join(dir, "subA");
    const dst = path.join(dir, "subB");
    await writeTranscriptAt(src, "2026-07-20T10:00:00.000Z", "FRESH-SOURCE");
    const dstPath = await writeTranscriptAt(dst, "2026-07-17T18:00:00.000Z", "STALE-DEST");

    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );

    assert.equal(result.status, "ported");
    assert.equal(result.status === "ported" && result.sourceConfigDir, path.resolve(src));
    // Destination now holds the fresher source content.
    assert.match((await readIfExists(dstPath)) ?? "", /FRESH-SOURCE/);
    // The old (divergent) destination branch is preserved in a sidecar, not lost.
    const sidecar = await supersededSidecar(dst);
    assert.ok(sidecar, "expected a .superseded-*.jsonl sidecar");
    assert.equal(result.status === "ported" && result.supersededPath, sidecar);
    assert.match((await readIfExists(sidecar)) ?? "", /STALE-DEST/);
  });
});

test("ensure: destination is freshest → already-present, untouched (no rename, no port)", async () => {
  await withTempDir(async (dir) => {
    const src = path.join(dir, "subA");
    const dst = path.join(dir, "subB");
    await writeTranscriptAt(src, "2026-07-17T18:00:00.000Z", "STALE-SOURCE");
    const dstPath = await writeTranscriptAt(dst, "2026-07-20T10:00:00.000Z", "FRESH-DEST");
    const before = await readIfExists(dstPath);

    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );

    assert.equal(result.status, "already-present");
    assert.equal(await readIfExists(dstPath), before, "destination must be untouched");
    assert.equal(await supersededSidecar(dst), undefined, "no sidecar when nothing superseded");
  });
});

test("ensure: missing destination + multiple sources of mixed age → ports the FRESHEST, not first-in-order", async () => {
  await withTempDir(async (dir) => {
    const older = path.join(dir, "subA");
    const newer = path.join(dir, "subB");
    const dst = path.join(dir, "subC"); // no file — destination missing
    await writeTranscriptAt(older, "2026-07-18T09:00:00.000Z", "OLDER-SOURCE");
    await writeTranscriptAt(newer, "2026-07-20T09:00:00.000Z", "NEWER-SOURCE");

    // `older` is passed first (registry/first-in order); freshness must still win.
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [older, newer]),
    );

    assert.equal(result.status, "ported");
    assert.equal(result.status === "ported" && result.sourceConfigDir, path.resolve(newer));
    const dstPath = transcriptJsonlPath(dst, CWD, ACP_ID);
    assert.match((await readIfExists(dstPath)) ?? "", /NEWER-SOURCE/);
  });
});

test("ensure: content freshness beats mtime — stale-content dest with fresh mtime is superseded", async () => {
  await withTempDir(async (dir) => {
    const src = path.join(dir, "subA");
    const dst = path.join(dir, "subB");
    // Fresh CONTENT but OLD mtime (source last touched days ago).
    const srcPath = await writeTranscriptAt(src, "2026-07-20T10:00:00.000Z", "FRESH-CONTENT");
    // Stale CONTENT but FRESH mtime — exactly the copyFile-stamped stale copy trap.
    const dstPath = await writeTranscriptAt(dst, "2026-07-17T18:00:00.000Z", "STALE-CONTENT");
    const oldTime = new Date("2026-07-17T18:00:00.000Z");
    await fs.utimes(srcPath, oldTime, oldTime);
    const nowIsh = new Date("2026-07-20T11:00:00.000Z");
    await fs.utimes(dstPath, nowIsh, nowIsh);

    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );

    // Despite the destination's newer mtime, its stale content must be superseded.
    assert.equal(result.status, "ported");
    assert.match((await readIfExists(dstPath)) ?? "", /FRESH-CONTENT/);
    assert.ok(await supersededSidecar(dst), "stale-content dest must be superseded");
  });
});

test("ensure: unparsable-timestamp candidates fall back to mtime ordering", async () => {
  await withTempDir(async (dir) => {
    const src = path.join(dir, "subA");
    const dst = path.join(dir, "subB");
    const srcPath = transcriptJsonlPath(src, CWD, ACP_ID);
    const dstPath = transcriptJsonlPath(dst, CWD, ACP_ID);
    await fs.mkdir(path.dirname(srcPath), { recursive: true });
    await fs.mkdir(path.dirname(dstPath), { recursive: true });
    // No parseable .timestamp anywhere → mtime is the only signal.
    await fs.writeFile(srcPath, "not-json fresher\n");
    await fs.writeFile(dstPath, "not-json staler\n");
    const staleTime = new Date("2026-07-17T18:00:00.000Z");
    const freshTime = new Date("2026-07-20T10:00:00.000Z");
    await fs.utimes(dstPath, staleTime, staleTime);
    await fs.utimes(srcPath, freshTime, freshTime);

    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );

    assert.equal(result.status, "ported");
    assert.match((await readIfExists(dstPath)) ?? "", /fresher/);
    assert.ok(await supersededSidecar(dst), "mtime-staler dest superseded");
  });
});

// --- brick 81433524: D1 (the replaced destination is proven redundant at the port) ---
// and D4 (a copy with no timestamped entry never wins the freshness selection).

async function captureStderr<T>(run: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let text = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await run(), stderr: text };
  } finally {
    process.stderr.write = original;
  }
}

/** P + a later continuation, as JSONL text, for ACP_ID. */
function shapes() {
  const p = conversation(ACP_ID, { pairs: 16 });
  const newer = conversation(ACP_ID, {
    pairs: 3,
    seed: "newer",
    startMinute: 200,
    parent: p.lastUuid,
  });
  return { p, pText: jsonl(p.lines), newerText: jsonl(newer.lines) };
}

async function dedupFixture(dir: string, dstBody: string, srcBody: string) {
  const src = path.join(dir, "subA");
  const dst = path.join(dir, "subB");
  const srcPath = await writeFileAt(transcriptJsonlPath(src, CWD, ACP_ID), srcBody);
  const dstPath = await writeFileAt(transcriptJsonlPath(dst, CWD, ACP_ID), dstBody);
  return { src, dst, srcPath, dstPath };
}

async function sidecarsIn(configDir: string): Promise<string[]> {
  const dir = path.dirname(transcriptJsonlPath(configDir, CWD, ACP_ID));
  return (await fs.readdir(dir)).filter((name) => name.includes(".superseded-")).toSorted();
}

test("B1: a destination that is a byte-prefix of the source is deleted, not renamed aside", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const { src, dst, dstPath } = await dedupFixture(dir, pText, pText + newerText);
    const { result, stderr } = await captureStderr(
      async () =>
        await ensureTranscriptAtConfigDir(transcriptRecord(), dst, ensureOpts(dir, [src])),
    );
    assert.equal(result.status, "ported");
    assert.equal(await fs.readFile(dstPath, "utf8"), pText + newerText);
    assert.deepEqual(await sidecarsIn(dst), [], "no sidecar may remain");
    assert.equal(result.status === "ported" && result.supersededDisposition, "deleted");
    assert.equal(result.status === "ported" && result.supersededPath, undefined);
    assert.match(stderr, /decision=ported-superseded .*supersededDisposition=deleted /);
    assert.match(stderr, new RegExp(`supersededBytes=${Buffer.byteLength(pText)}`));
  });
});

test("B2 / negative 1: a divergent destination survives as a sidecar, byte-identical", async () => {
  await withTempDir(async (dir) => {
    const { p, pText, newerText } = shapes();
    const branch = conversation(ACP_ID, {
      pairs: 2,
      seed: "branch",
      startMinute: 100,
      parent: p.lastUuid,
    });
    const dstBody = pText + jsonl(branch.lines);
    const { src, dst } = await dedupFixture(dir, dstBody, pText + newerText);
    const { result, stderr } = await captureStderr(
      async () =>
        await ensureTranscriptAtConfigDir(transcriptRecord(), dst, ensureOpts(dir, [src])),
    );
    assert.equal(result.status, "ported");
    const sidecars = await sidecarsIn(dst);
    assert.equal(sidecars.length, 1);
    const sidecar = path.join(path.dirname(transcriptJsonlPath(dst, CWD, ACP_ID)), sidecars[0]);
    assert.equal(await fs.readFile(sidecar, "utf8"), dstBody);
    assert.equal(result.status === "ported" && result.supersededPath, sidecar);
    assert.equal(result.status === "ported" && result.supersededDisposition, "kept");
    assert.match(
      stderr,
      /supersededDisposition=kept supersededReason=divergent-[^ ]*tail-not-exit-block:uuid/,
    );
  });
});

test("B3a / negative 2a: ONE unique trailing byte on the destination survives the port", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const dstBody = `${pText}x`;
    const { src, dst } = await dedupFixture(dir, dstBody, pText + newerText);
    const { result, stderr } = await captureStderr(
      async () =>
        await ensureTranscriptAtConfigDir(transcriptRecord(), dst, ensureOpts(dir, [src])),
    );
    assert.equal(result.status, "ported");
    assert.equal(result.status === "ported" && result.supersededDisposition, "kept");
    const sidecar = result.status === "ported" ? result.supersededPath : undefined;
    assert.ok(sidecar);
    assert.equal(await fs.readFile(sidecar, "utf8"), dstBody);
    assert.match(stderr, /supersededReason=divergent-[^ ]*\+tail-not-exit-block:partial/);
  });
});

test("B3b / negative 2b: a destination = source + 1 byte is the freshest and is never ported over", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const dstBody = `${pText + newerText}x`;
    const { src, dst, dstPath } = await dedupFixture(dir, dstBody, pText + newerText);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "already-present");
    assert.equal(await fs.readFile(dstPath, "utf8"), dstBody);
    assert.deepEqual(await sidecarsIn(dst), []);
  });
});

test("B4 (T): a destination holding an exit block is reduced to a tail file at the port", async () => {
  await withTempDir(async (dir) => {
    const { p, pText, newerText } = shapes();
    const block = jsonl([
      exitLine("last-prompt", ACP_ID, p.lastUuid),
      exitLine("ai-title", ACP_ID, p.lastUuid),
      exitLine("mode", ACP_ID, p.lastUuid),
      exitLine("atis-latch", ACP_ID, p.lastUuid),
      exitLine("cost-state", ACP_ID, p.lastUuid),
    ]);
    const dstBody = pText + block;
    const { src, dst, dstPath } = await dedupFixture(dir, dstBody, pText + newerText);
    const oldSha = await sha256File(dstPath);
    const { result, stderr } = await captureStderr(
      async () =>
        await ensureTranscriptAtConfigDir(transcriptRecord(), dst, ensureOpts(dir, [src])),
    );
    assert.equal(result.status, "ported");
    assert.deepEqual(await sidecarsIn(dst), [], "no .superseded-*.jsonl remains");
    assert.equal(result.status === "ported" && result.supersededDisposition, "reduced");
    const tailFile = result.status === "ported" ? result.exitTailPath : undefined;
    assert.ok(tailFile);
    assert.match(stderr, new RegExp(`supersededDisposition=reduced .*exitTail=${tailFile}`));
    // Rebuild the old destination from the active copy's prefix + the kept tail.
    const { header, tail } = await readExitTailFile(tailFile);
    const active = await fs.readFile(dstPath);
    const rebuilt = Buffer.concat([active.subarray(0, header.prefix_bytes), tail]);
    assert.equal(createHash("sha256").update(rebuilt).digest("hex"), oldSha);
    assert.equal(header.reduced_by, "port");
  });
});

test("B5: a failed copy leaves the destination untouched and no temp file", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const { src, dst, srcPath, dstPath } = await dedupFixture(dir, pText, pText + newerText);
    await fs.chmod(srcPath, 0o000);
    try {
      await assert.rejects(
        async () =>
          await ensureTranscriptAtConfigDir(transcriptRecord(), dst, ensureOpts(dir, [src])),
      );
    } finally {
      await fs.chmod(srcPath, 0o600);
    }
    assert.equal(await fs.readFile(dstPath, "utf8"), pText, "destination not renamed away");
    const names = await fs.readdir(path.dirname(dstPath));
    assert.deepEqual(names, [`${ACP_ID}.jsonl`], "no sidecar, no .tmp");
  });
});

test("B7: a missing destination ports as before, with no supersede fields", async () => {
  await withTempDir(async (dir) => {
    const { pText } = shapes();
    const src = path.join(dir, "subA");
    const dst = path.join(dir, "subB");
    await writeFileAt(transcriptJsonlPath(src, CWD, ACP_ID), pText);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
    assert.equal(result.status === "ported" && result.supersededPath, undefined);
    assert.equal(result.status === "ported" && result.supersededDisposition, undefined);
    assert.equal(await fs.readFile(transcriptJsonlPath(dst, CWD, ACP_ID), "utf8"), pText);
  });
});

test("D1 / negative 6: a metadata-only fragment with mtime=now never wins over a timestamped active copy", async () => {
  await withTempDir(async (dir) => {
    const { p, pText } = shapes();
    const fragment = jsonl([
      exitLine("cost-state", ACP_ID, p.lastUuid),
      exitLine("last-prompt", ACP_ID, p.lastUuid),
    ]);
    const { src, dst, srcPath, dstPath } = await dedupFixture(dir, pText, fragment);
    // The active copy is old on disk; the fragment was "just written".
    const old = new Date("2026-07-01T00:00:00.000Z");
    await fs.utimes(dstPath, old, old);
    const now = new Date();
    await fs.utimes(srcPath, now, now);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "already-present");
    assert.equal(await fs.readFile(dstPath, "utf8"), pText, "the active copy is untouched");
  });
});

test("D3: a huge last line is read back to its timestamp (content basis), not mtime", async () => {
  await withTempDir(async (dir) => {
    const { pText } = shapes();
    const huge = JSON.stringify({
      type: "user",
      message: { role: "user", content: "r".repeat(6 * 1024 * 1024) },
      uuid: "huge-line",
      timestamp: "2026-07-25T00:00:00.000Z",
    });
    const stale = jsonl([
      JSON.stringify({ type: "user", uuid: "s1", timestamp: "2026-07-17T00:00:00.000Z" }),
    ]);
    const { src, dst, srcPath, dstPath } = await dedupFixture(dir, stale, `${pText}${huge}\n`);
    // Only CONTENT can make the source win: its mtime is older than the destination's.
    const old = new Date("2026-07-01T00:00:00.000Z");
    await fs.utimes(srcPath, old, old);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
    assert.equal((await fs.stat(dstPath)).size, (await fs.stat(srcPath)).size);
  });
});

test("D4: a last line longer than the 16 MiB scan cap falls back to mtime, never to `none`", async () => {
  await withTempDir(async (dir) => {
    const huge = JSON.stringify({
      type: "user",
      message: { content: "q".repeat(17 * 1024 * 1024) },
      timestamp: "2026-07-25T00:00:00.000Z",
    });
    const stale = jsonl([
      JSON.stringify({ type: "user", uuid: "s1", timestamp: "2026-07-17T00:00:00.000Z" }),
    ]);
    const { src, dst, srcPath, dstPath } = await dedupFixture(dir, stale, `${huge}\n`);
    const old = new Date("2026-07-01T00:00:00.000Z");
    await fs.utimes(dstPath, old, old);
    const fresh = new Date();
    await fs.utimes(srcPath, fresh, fresh);
    // mtime basis (fresh) beats the destination's content timestamp; `none` would lose.
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
  });
});

// --- brick 2802d17c: the last line of the CONVERSATION decides, not the last line ---
// In `shapes()` P ends at minute 31 and the newer turn runs from minute 200 to 205.

/** What the process left on the old account writes when a job ends and that account is used up. */
function failedNoticeTurn(minute: number): string[] {
  const timestamp = new Date(Date.UTC(2026, 9, 1, 0, minute)).toISOString();
  return [
    queueOperationLine(ACP_ID, minute),
    JSON.stringify({
      type: "user",
      origin: { kind: "task-notification" },
      message: { role: "user", content: "a job ended" },
      uuid: "late-notice",
      timestamp,
    }),
    JSON.stringify({
      type: "assistant",
      isApiErrorMessage: true,
      message: { role: "assistant", model: "<synthetic>", content: [] },
      uuid: "late-error",
      timestamp,
    }),
  ];
}

const LATE_LINES: Array<[string, string[]]> = [
  ["a queue-operation", [queueOperationLine(ACP_ID, 206)]],
  ["a job's notice answered by an API error", failedNoticeTurn(206)],
];

for (const [name, late] of LATE_LINES) {
  test(`2802d17c: late lines in the old copy do not win, and that copy is kept whole: ${name}`, async () => {
    await withTempDir(async (dir) => {
      const { pText, newerText } = shapes();
      const oldBody = pText + jsonl(late);
      const { src, dst, dstPath } = await dedupFixture(dir, oldBody, pText + newerText);
      const result = await ensureTranscriptAtConfigDir(
        transcriptRecord(),
        dst,
        ensureOpts(dir, [src]),
      );
      assert.equal(result.status, "ported");
      assert.equal(await fs.readFile(dstPath, "utf8"), pText + newerText);
      assert.equal(result.status === "ported" && result.supersededDisposition, "kept");
      const sidecar = await supersededSidecar(dst);
      assert.ok(sidecar);
      assert.equal(await fs.readFile(sidecar, "utf8"), oldBody, "set aside byte for byte");
    });
  });

  test(`2802d17c: late lines in another account's copy do not replace the one in place: ${name}`, async () => {
    await withTempDir(async (dir) => {
      const { pText, newerText } = shapes();
      const oldBody = pText + jsonl(late);
      const { src, dst, srcPath, dstPath } = await dedupFixture(dir, pText + newerText, oldBody);
      const result = await ensureTranscriptAtConfigDir(
        transcriptRecord(),
        dst,
        ensureOpts(dir, [src]),
      );
      assert.equal(result.status, "already-present");
      assert.equal(await fs.readFile(dstPath, "utf8"), pText + newerText);
      assert.equal(await fs.readFile(srcPath, "utf8"), oldBody);
      assert.deepEqual(await sidecarsIn(dst), []);
    });
  });
}

test("2802d17c: a real newer turn in the old copy wins over later bookkeeping in the other", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const dstBody = pText + jsonl([queueOperationLine(ACP_ID, 300)]);
    const { src, dst, dstPath } = await dedupFixture(dir, dstBody, pText + newerText);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
    assert.equal(await fs.readFile(dstPath, "utf8"), pText + newerText);
  });
});

test("2802d17c: an answered notice is a real turn, by the lines of its answer", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const answer = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", model: "claude-opus-5-5", content: [] },
      uuid: "answer",
      timestamp: new Date(Date.UTC(2026, 9, 1, 0, 207)).toISOString(),
    });
    const srcBody = pText + jsonl([...failedNoticeTurn(206).slice(0, 2), answer]);
    const { src, dst, dstPath } = await dedupFixture(dir, pText + newerText, srcBody);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
    assert.equal(await fs.readFile(dstPath, "utf8"), srcBody);
  });
});

test("2802d17c: three ranks — conversation, then bookkeeping with a time, then no time at all", async () => {
  await withTempDir(async (dir) => {
    const { p, pText } = shapes();
    const bodies: Record<string, string> = {
      untimed: jsonl([exitLine("cost-state", ACP_ID, p.lastUuid)]),
      bookkeeping: jsonl([queueOperationLine(ACP_ID, 900)]),
      conversation: pText,
    };
    const pick = async (...names: string[]) => {
      const dirs = names.map((name) => path.join(dir, name));
      for (const name of names) {
        await writeFileAt(transcriptJsonlPath(path.join(dir, name), CWD, ACP_ID), bodies[name]);
      }
      const opts = ensureOpts(dir, dirs.slice(1));
      const { best } = await selectFreshestTranscript(transcriptRecord(), dirs[0], opts);
      return best && path.basename(best.configDir);
    };
    assert.equal(await pick("untimed", "bookkeeping", "conversation"), "conversation");
    assert.equal(await pick("conversation", "bookkeeping", "untimed"), "conversation");
    assert.equal(await pick("untimed", "bookkeeping"), "bookkeeping");
    assert.equal(await pick("bookkeeping", "untimed"), "bookkeeping");
  });
});

test("2802d17c: two copies of the same conversation — the one in place stays, whatever bookkeeping follows", async () => {
  await withTempDir(async (dir) => {
    const { pText } = shapes();
    const srcBody = pText + jsonl([queueOperationLine(ACP_ID, 900)]);
    const { src, dst, dstPath } = await dedupFixture(dir, pText, srcBody);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "already-present");
    assert.equal(await fs.readFile(dstPath, "utf8"), pText);
  });
});

test("2802d17c: a conversation line far behind 2 MiB of bookkeeping is still found", async () => {
  await withTempDir(async (dir) => {
    const { pText, newerText } = shapes();
    const filler = JSON.stringify({
      type: "queue-operation",
      timestamp: "2026-10-01T00:40:00.000Z",
      content: "f".repeat(1000),
    });
    const srcBody = pText + newerText + jsonl(Array.from({ length: 2048 }, () => filler));
    const dstBody = pText + jsonl([queueOperationLine(ACP_ID, 900)]);
    const { src, dst, dstPath } = await dedupFixture(dir, dstBody, srcBody);
    const result = await ensureTranscriptAtConfigDir(
      transcriptRecord(),
      dst,
      ensureOpts(dir, [src]),
    );
    assert.equal(result.status, "ported");
    assert.equal(await fs.readFile(dstPath, "utf8"), srcBody);
  });
});
