import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { locateClaudeForkSourceTranscript } from "../src/acp/claude-fork-index.js";
import { AcpClient } from "../src/acp/client.js";
import { runTranscriptsDedup } from "../src/cli/transcripts-dedup.js";
import { unpackConversations } from "../src/cli/transcripts-packed.js";
import {
  ensureTranscriptAtConfigDir,
  transcriptJsonlPath,
} from "../src/config/subscription-transcript.js";
import { reapLeftBehindTranscripts } from "../src/config/transcript-reap.js";
import { classifyArgv, classifyCall } from "../src/pod/command-classes.js";
import {
  decodeArchiveZst,
  encodeArchiveZst,
  sha256Hex,
  zstdFrameLength,
} from "../src/session/archive/compressed.js";
import { readLastServedModel } from "../src/session/model-floor.js";
import {
  conversationLockPath,
  conversationOpenedAtMs,
  withConversationLock,
} from "../src/session/packed/conversation-lock.js";
import { openConversation } from "../src/session/packed/open-conversation.js";
import { decodeCodexZst, readConversationFile } from "../src/session/packed/packed-file.js";
import { sweepOwnPodLocks } from "../src/session/persistence/identity-file-lock.js";
import { refuseUnresumableConversation } from "../src/session/resume-precheck.js";
import type { SessionRecord } from "../src/types.js";
import { makePod, makeServiceAccountDir, makeTestHome, podEnv } from "./pod-kit/two-pods.js";
import { removeTempHomeSync } from "./temp-home.js";

// brick 234fb6c8, CONTRACT.md: a packed conversation of Claude or Codex is never lost, never empty and
// never silent. Every row works on a made-up conversation in its own HOME.

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const CODEX_ID = "019f4c00-5a00-7abc-8def-0123456789ab"; // a UUIDv7
const CWD = "/workspace";
const CLAUDE = "node /opt/claude-agent-acp/dist/index.js";
const CODEX = "node /opt/codex-acp/dist/index.js";
const OLD = new Date("2026-11-01T10:00:00.123Z");

type Box = {
  home: string;
  dir: (sub: string) => string;
  plain: (sub: string, id?: string) => string;
};

async function withBox(run: (box: Box) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-packed-"));
  const saved = { HOME: process.env.HOME, ACPX_STATE_HOME: process.env.ACPX_STATE_HOME };
  process.env.HOME = home;
  delete process.env.ACPX_STATE_HOME;
  const dir = (sub: string) => path.join(home, ".acpx", "subscriptions", sub);
  for (const sub of ["subA", "subB", "subC"]) {
    fs.mkdirSync(dir(sub), { recursive: true });
  }
  fs.writeFileSync(
    path.join(home, ".acpx", "subscriptions", "registry.json"),
    JSON.stringify({
      version: 3,
      default: "subA",
      profiles: ["subA", "subB", "subC"].map((id) => ({
        id,
        label: id,
        authMode: "subscription",
        adapter: "claude",
        account: `acct-${id}`,
        credentialSource: dir(id),
      })),
    }),
  );
  try {
    await run({ home, dir, plain: (sub, id = ID) => transcriptJsonlPath(dir(sub), CWD, id) });
  } finally {
    mock.restoreAll();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    removeTempHomeSync(home);
  }
}

const talk = (text: string, at: string): string =>
  `${JSON.stringify({ type: "user", uuid: "u-1", timestamp: at, message: { content: text } })}\n` +
  `${JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: at, message: { model: "m", content: "ok" } })}\n`;
const TALK = talk("remember PELICAN-42", "2026-11-01T10:00:00.000Z");

function put(file: string, bytes: string | Uint8Array, at = OLD): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  fs.utimesSync(file, at, at);
  return file;
}
const putPacked = (plain: string, text = TALK): string =>
  put(`${plain}.zst`, encodeArchiveZst(Buffer.from(text)));
const codexFrame = (text: string): Buffer => zlib.zstdCompressSync(Buffer.from(text));
const codexPath = (box: Box, id = CODEX_ID): string => {
  const day = new Date(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16)).toISOString();
  const folder = path.join(box.home, ".acpx/codex/sessions", ...day.slice(0, 10).split("-"));
  return path.join(folder, `rollout-${day.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`);
};
const record = (agentCommand = CLAUDE): SessionRecord =>
  ({
    acpxRecordId: ID,
    acpSessionId: ID,
    agentCommand,
    cwd: CWD,
    messages: [],
    acpx: { session_options: { profile: "subA" } },
  }) as unknown as SessionRecord;
const text = (file: string): string => fs.readFileSync(file, "utf8");
const cli = (args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env } });

test("opening puts the plain file back: same bytes, same time, packed one gone, nothing left beside it", async () => {
  await withBox(async (box) => {
    const plain = box.plain("subA");
    const before = fs.statSync(putPacked(plain)).mtimeMs;
    await openConversation(ID, () => [plain]);
    assert.equal(text(plain), TALK);
    assert.equal(fs.statSync(plain).mtimeMs, before);
    assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(plain)]);
  });
});

test("the time of the unpacked file is the packed one's or a hair earlier, never later", async () => {
  await withBox(async (box) => {
    const plain = box.plain("subA");
    const timeOf = (file: string) => fs.statSync(file, { bigint: true }).mtimeNs;
    const nanos = ["000000000", "000000001", "123456789", "499999999", "999999999", "123000000"];
    for (let n = 0; n < 40; n += 1) {
      const nano = nanos[n] ?? String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
      const packed = putPacked(plain);
      spawnSync("touch", ["-d", `2026-11-01T10:00:00.${nano}Z`, packed]);
      const before = timeOf(packed);
      assert.equal(
        before % 1_000_000_000n,
        BigInt(nano),
        "the control: the disk keeps nanoseconds",
      );
      await openConversation(ID, () => [plain]);
      const late = timeOf(plain) - before;
      assert.ok(late <= 0n && late > -2_000n, `${late} ns at .${nano}`);
      fs.rmSync(plain);
    }
  });
});

test("both forms there: the plain one counts and neither is touched", async () => {
  await withBox(async (box) => {
    const plain = put(box.plain("subA"), `${TALK}later\n`);
    const packed = putPacked(plain);
    await openConversation(ID, () => [plain]);
    assert.equal(text(plain), `${TALK}later\n`);
    assert.ok(fs.existsSync(packed));
    assert.equal((await readConversationFile(plain))?.form, "plain");
  });
});

const flip = (bytes: Buffer, at: number): Buffer => {
  const copy = Buffer.from(bytes);
  copy[at] ^= 0xff;
  return copy;
};

test("a damaged packed file is a clear refusal with the way out, and nothing on disk changes", async () => {
  await withBox(async (box) => {
    const claude = encodeArchiveZst(Buffer.from(TALK));
    const codex = codexFrame(TALK);
    const codexChecked = zlib.zstdCompressSync(Buffer.from(TALK), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    });
    const cases: Array<[string, string, Buffer]> = [
      ["claude, cut short", box.plain("subA"), claude.subarray(0, -20)],
      ["claude, a changed byte", box.plain("subA"), flip(claude, 30)],
      ["claude, no footer", box.plain("subA"), codex],
      ["claude, empty", box.plain("subA"), Buffer.alloc(0)],
      ["codex, cut short", codexPath(box), codex.subarray(0, -5)],
      [
        "codex, something after the frame",
        codexPath(box),
        Buffer.concat([codex, Buffer.from("x")]),
      ],
      [
        "codex, a second frame cut short",
        codexPath(box),
        Buffer.concat([codex, codex.subarray(0, -5)]),
      ],
      [
        "codex with a checksum, a changed byte",
        codexPath(box),
        flip(codexChecked, codexChecked.length - 2),
      ],
      ["codex, empty", codexPath(box), Buffer.alloc(0)],
    ];
    for (const [name, plain, bytes] of cases) {
      const packed = put(`${plain}.zst`, bytes);
      await assert.rejects(
        openConversation(ID, () => [plain]),
        (error: Error & { detailCode?: string }) =>
          error.detailCode === "PACKED_CONVERSATION_DAMAGED" &&
          error.message.includes(packed) &&
          error.message.includes("put a good copy of this file back"),
        name,
      );
      assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(packed)], name);
      assert.ok(fs.readFileSync(packed).equals(bytes), name);
      fs.rmSync(packed);
    }
  });
});

test("codex: an empty second frame, further frames, and lines that never were JSON are read in full", async () => {
  // Node's own output on a 16 KiB boundary: random bytes stay as long as they are, so one length hits it.
  const boundary = Array.from({ length: 64 }, (_, less) => randomBytes(16_384 * 5 - less))
    .map((bytes) => ({ bytes, packed: zlib.zstdCompressSync(bytes) }))
    .find(({ packed }) => (zstdFrameLength(packed) ?? 0) < packed.length);
  assert.ok(boundary, "no text whose frame ends on the boundary: this row tests nothing");
  assert.equal(zstdFrameLength(boundary.packed), 16_384 * 5);
  assert.ok(decodeCodexZst(boundary.packed, "x").equals(boundary.bytes));

  const odd = `${TALK}{"cut":\nno json at all\n`;
  assert.equal(decodeCodexZst(codexFrame(odd), "x").toString(), odd);
  const two = Buffer.concat([codexFrame(odd), codexFrame(TALK)]);
  assert.equal(decodeCodexZst(two, "x").toString(), odd + TALK);
  // Claude's form cannot come out with a second frame: test/archive-compressed.test.ts "one frame at k × 16 KiB".
  assert.ok(decodeArchiveZst(encodeArchiveZst(boundary.bytes), "x").equals(boundary.bytes));
});

// ─── account change and fork ───────────────────────────────────────────────────────────────────────

test("account change: the newest copy wins when it is the packed one, and when it is not", async () => {
  await withBox(async (box) => {
    const older = talk("old", "2026-10-01T00:00:00.000Z");
    putPacked(box.plain("subA"), TALK);
    put(box.plain("subB"), older);
    const moved = await ensureTranscriptAtConfigDir(record(), box.dir("subC"));
    assert.equal(moved.status, "ported");
    assert.equal(text(box.plain("subC")), TALK);
    assert.equal(text(box.plain("subA")), TALK);

    fs.rmSync(box.plain("subC"));
    fs.rmSync(box.plain("subA"));
    putPacked(box.plain("subA"), older);
    put(box.plain("subB"), TALK);
    await ensureTranscriptAtConfigDir(record(), box.dir("subC"));
    assert.equal(text(box.plain("subC")), TALK);
  });
});

test("account change: the target's own copy is packed and the newest — it is there, plain", async () => {
  await withBox(async (box) => {
    putPacked(box.plain("subC"));
    const found = await ensureTranscriptAtConfigDir(record(), box.dir("subC"));
    assert.equal(found.status, "already-present");
    assert.equal(text(box.plain("subC")), TALK);
  });
});

test("account change: a damaged packed copy is refused, never 'missing'", async () => {
  await withBox(async (box) => {
    put(`${box.plain("subA")}.zst`, "broken");
    await assert.rejects(ensureTranscriptAtConfigDir(record(), box.dir("subC")), {
      detailCode: "PACKED_CONVERSATION_DAMAGED",
    });
  });
});

test("fork: a packed source under another account is found, readable", async () => {
  await withBox(async (box) => {
    putPacked(box.plain("subB"));
    const found = await locateClaudeForkSourceTranscript(box.dir("subA"), CWD, ID);
    assert.equal(found, box.plain("subB"));
    assert.equal(text(box.plain("subB")), TALK);
  });
});

// ─── every start ───────────────────────────────────────────────────────────────────────────────────

type Seen = { method: string; plainThere: boolean; opened: boolean };

/** A real AcpClient whose adapter only notes what is on disk at the moment it is asked. */
function clientFor(agentCommand: string, plain: string, id: string, seen: Seen[]): AcpClient {
  const client = new AcpClient({ agentCommand, cwd: CWD, permissionMode: "approve-all" });
  const note = (method: string) => async () => {
    const opened = (await conversationOpenedAtMs(id)) !== undefined;
    seen.push({ method, plainThere: fs.existsSync(plain), opened });
    throw new Error("asked");
  };
  const connection = {
    loadSession: note("load"),
    resumeSession: note("resume"),
    unstable_forkSession: note("fork"),
  };
  Object.assign(client, {
    getConnection: () => connection,
    runConnectionRequest: async (ask: () => Promise<unknown>) => await ask(),
    buildReconnectSessionMeta: async () => undefined,
    buildForkRequestMeta: async () => undefined,
  });
  return client;
}

test("every start — load, resume, fork; Claude and Codex — meets a plain, stamped conversation", async () => {
  await withBox(async (box) => {
    const kinds = [
      {
        agent: CLAUDE,
        id: ID,
        plain: box.plain("subA"),
        bytes: encodeArchiveZst(Buffer.from(TALK)),
      },
      { agent: CODEX, id: CODEX_ID, plain: codexPath(box), bytes: codexFrame(TALK) },
    ];
    for (const { agent, id, plain, bytes } of kinds) {
      for (const method of ["load", "resume", "fork"] as const) {
        fs.rmSync(plain, { force: true });
        fs.rmSync(path.join(box.home, ".acpx/conversations-opened"), {
          recursive: true,
          force: true,
        });
        put(`${plain}.zst`, bytes);
        const seen: Seen[] = [];
        const client = clientFor(agent, plain, id, seen);
        const start = {
          load: () => client.loadSession(id, CWD),
          resume: () => client.resumeSession(id, CWD),
          fork: () => client.forkSession(id, CWD, {}),
        }[method];
        await assert.rejects(start(), /asked/, `${agent} ${method}`);
        assert.deepEqual(seen, [{ method, plainThere: true, opened: true }], `${agent} ${method}`);
        assert.equal(text(plain), TALK);
      }
    }
  });
});

test("every start: a damaged conversation never reaches the adapter", async () => {
  await withBox(async (box) => {
    for (const [agent, id, plain] of [
      [CLAUDE, ID, box.plain("subA")],
      [CODEX, CODEX_ID, codexPath(box)],
    ]) {
      put(`${plain}.zst`, "broken");
      const seen: Seen[] = [];
      const client = clientFor(agent, plain, id, seen);
      for (const start of [
        () => client.loadSession(id, CWD),
        () => client.resumeSession(id, CWD),
        () => client.forkSession(id, CWD, {}),
      ]) {
        await assert.rejects(start(), { detailCode: "PACKED_CONVERSATION_DAMAGED" });
      }
      assert.deepEqual(seen, []);
    }
  });
});

test("the adapter is asked for an existing conversation only in client.ts, where it is opened first", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const asks = /connection\s*\.\s*(loadSession|resumeSession|unstable_forkSession)\s*\(/g;
  const where: string[] = [];
  for (const name of fs.readdirSync(src, { recursive: true }) as string[]) {
    if (name.endsWith(".ts")) {
      const found = [...fs.readFileSync(path.join(src, name), "utf8").matchAll(asks)];
      where.push(...found.map((match) => `${name}:${match[1]}`));
    }
  }
  // A fourth one needs `openStoredConversation` before it, and a row in "every start" above.
  assert.deepEqual(where.toSorted(), [
    "acp/client.ts:loadSession",
    "acp/client.ts:resumeSession",
    "acp/client.ts:unstable_forkSession",
  ]);
});

test("a Codex conversation filed under an unexpected day is found all the same", async () => {
  await withBox(async (box) => {
    const plain = path.join(
      box.home,
      ".acpx/codex/sessions/2025/01/02",
      `rollout-2025-01-02T00-00-00-${CODEX_ID}.jsonl`,
    );
    put(`${plain}.zst`, codexFrame(TALK));
    const seen: Seen[] = [];
    await assert.rejects(
      clientFor(CODEX, plain, CODEX_ID, seen).resumeSession(CODEX_ID, CWD),
      /asked/,
    );
    assert.equal(seen[0]?.plainThere, true);
  });
});

// ─── the lock ──────────────────────────────────────────────────────────────────────────────────────

test("a start waits for the packer and meets the finished file; past its budget it refuses clearly", async () => {
  await withBox(async (box) => {
    const plain = put(box.plain("subA"), TALK);
    let opening: Promise<void> | undefined;
    await withConversationLock(ID, async () => {
      opening = openConversation(ID, () => [plain]);
      putPacked(plain);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(
        await conversationOpenedAtMs(ID),
        undefined,
        "the start got in while it was packed",
      );
      fs.rmSync(plain);
      await assert.rejects(
        withConversationLock(ID, async () => {}, 50),
        { detailCode: "CONVERSATION_LOCKED", retryable: true },
      );
    });
    await opening;
    assert.equal(text(plain), TALK);
  });
});

test("a holder killed with the lock: the janitor's sweep of queues/ clears it; a living one keeps it", async () => {
  await withBox(async (box) => {
    const module = new URL("../src/session/packed/conversation-lock.js", import.meta.url).href;
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const l = await import(${JSON.stringify(module)});
         await l.withConversationLock(${JSON.stringify(ID)}, async () => { console.log("held"); await new Promise((r) => setTimeout(r, 60000)); });`,
      ],
      { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env } },
    );
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    const queues = path.join(box.home, ".acpx", "queues");
    assert.equal(path.dirname(conversationLockPath(ID)), queues);
    assert.deepEqual((await sweepOwnPodLocks({ dirs: [queues] })).removed, []);
    const gone = new Promise((resolve) => holder.once("exit", resolve));
    holder.kill("SIGKILL");
    await gone;
    assert.deepEqual((await sweepOwnPodLocks({ dirs: [queues] })).removed, [
      conversationLockPath(ID),
    ]);
  });
});

test("full disk: a plain conversation starts all the same, touched; a packed one is refused", async () => {
  await withBox(async (box) => {
    const full = () =>
      Promise.reject(Object.assign(new Error("no space left"), { code: "ENOSPC" }));
    const plain = put(box.plain("subA"), TALK);
    mock.method(fsp, "writeFile", full);
    await openConversation(ID, () => [plain]);
    assert.equal(text(plain), TALK);
    assert.ok(
      Date.now() - fs.statSync(plain).mtimeMs < 60_000,
      "the packer would take it for idle",
    );
    fs.rmSync(plain);
    const packed = putPacked(plain);
    await assert.rejects(
      openConversation(ID, () => [plain]),
      { detailCode: "PACKED_CONVERSATION_NOT_UNPACKED" },
    );
    assert.ok(fs.existsSync(packed));
  });
});

test("no room to write the unpacked file: refused, the packed one stays, no leftover", async () => {
  await withBox(async (box) => {
    const plain = box.plain("subA");
    const packed = putPacked(plain);
    const real = fsp.open;
    mock.method(fsp, "open", (async (file: string, flags: number, mode?: number) => {
      if (file.endsWith(".tmp") && (flags & fs.constants.O_CREAT) !== 0) {
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      }
      return await real(file, flags, mode);
    }) as typeof fsp.open);
    await assert.rejects(
      openConversation(ID, () => [plain]),
      { detailCode: "PACKED_CONVERSATION_NOT_UNPACKED" },
    );
    assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(packed)]);
  });
});

/**
 * A machine's memory of "not there" (NFS, `acdirmax=1`), as measured between two machines: a remembered name
 * is absent for every `open`, until somebody opens its folder. One process on a local disk cannot have it.
 */
function rememberAbsent(files: string[]): void {
  const absent = new Set(files);
  const { open, opendir, access, stat } = fsp;
  const asked = <T>(real: (file: string, ...rest: never[]) => Promise<T>) =>
    (async (file: string, ...rest: never[]) => {
      if (absent.has(file)) {
        throw Object.assign(new Error(`ENOENT, remembered: ${file}`), { code: "ENOENT" });
      }
      return await real(file, ...rest);
    }) as never;
  mock.method(fsp, "open", asked(open as never));
  mock.method(fsp, "access", asked(access as never));
  mock.method(fsp, "stat", asked(stat as never));
  mock.method(fsp, "opendir", (async (dir: string) => {
    for (const file of absent) {
      if (path.dirname(file) === dir) {
        absent.delete(file);
      }
    }
    return await opendir(dir);
  }) as typeof fsp.opendir);
}

test("packed by another pod a moment ago: a remembered 'not there' is no answer, for no reader and no start", async () => {
  await withBox(async (box) => {
    const claude = box.plain("subB");
    const codex = codexPath(box);
    const pack = (): void => {
      mock.restoreAll();
      for (const file of [claude, codex]) {
        fs.rmSync(file, { force: true });
      }
      putPacked(claude);
      put(`${codex}.zst`, codexFrame(TALK));
      rememberAbsent([claude, codex, `${claude}.zst`, `${codex}.zst`]);
    };
    for (const file of [claude, codex]) {
      pack();
      assert.equal((await readConversationFile(file))?.form, "packed");
      pack();
      await openConversation(ID, () => [file]);
      assert.equal(text(file), TALK);
    }
    pack();
    assert.equal(await locateClaudeForkSourceTranscript(box.dir("subA"), CWD, ID), claude);
    pack();
    const moved = await ensureTranscriptAtConfigDir(record(), box.dir("subC"));
    assert.equal(moved.status, "ported");
    pack();
    await refuseUnresumableConversation({
      resumeSessionId: ID,
      recordId: "none",
      cwd: CWD,
      agentCommand: CLAUDE,
    });
  });
});

test("a conversation that does not exist is 'missing' without any wait", async () => {
  await withBox(async (box) => {
    const started = performance.now();
    const found = await ensureTranscriptAtConfigDir(record(), box.dir("subC"));
    assert.equal(found.status, "missing");
    assert.equal(await readConversationFile(box.plain("subA")), undefined);
    assert.ok(performance.now() - started < 500);
  });
});

// ─── the readers ───────────────────────────────────────────────────────────────────────────────────

test("readers that do not read a packed file say that they met one", async () => {
  await withBox(async (box) => {
    putPacked(box.plain("subA"));
    const said: string[] = [];
    mock.method(process.stderr, "write", (line: string) => said.push(line) > 0);
    assert.equal(await readLastServedModel(record()), undefined);
    mock.restoreAll();
    assert.match(said.join(""), /the conversation is packed/);

    assert.deepEqual((await reapLeftBehindTranscripts({ record: record() })).skipped, ["packed"]);

    put(box.plain("subB"), talk("old", "2026-10-01T00:00:00.000Z"));
    const report = await runTranscriptsDedup({ apply: false, sessions: [] });
    assert.deepEqual(report.skippedIds, [{ sessionId: ID, reason: "packed" }]);

    const resume = { resumeSessionId: ID, recordId: "none", cwd: CWD, agentCommand: CLAUDE };
    await refuseUnresumableConversation(resume);
    fs.rmSync(box.plain("subB"));
    await refuseUnresumableConversation(resume);
    fs.rmSync(`${box.plain("subA")}.zst`);
    await assert.rejects(refuseUnresumableConversation(resume), /no such conversation/);
  });
});

test("transcripts restore names a packed witness instead of calling it missing", async () => {
  await withBox(async (box) => {
    const plain = box.plain("subA");
    putPacked(plain);
    const tail = plain.replace(".jsonl", ".exit-tail-2026-11-01T00-00-00.000Z.acpx");
    const sum = "0".repeat(64);
    const header = {
      acpx_exit_tail: 1,
      session_id: ID,
      original_path: box.plain("subB"),
      original_sha256: sum,
      original_size: TALK.length + 1,
      original_mtime_ms: OLD.getTime(),
      prefix_bytes: TALK.length,
      prefix_sha256: sum,
      tail_bytes: 1,
      tail_sha256: sha256Hex(Buffer.from("x")),
      witness_path: plain,
      witness_size: TALK.length,
      reduced_at: OLD.toISOString(),
      reduced_by: "owner-exit",
      acpx_version: "0",
    };
    put(tail, `${JSON.stringify(header)}\nx`);
    const got = cli(["transcripts", "restore", tail]);
    assert.equal(got.status, 1);
    assert.match(got.stderr, /is packed: run `acpx transcripts unpack/);
  });
});

test("acpx transcripts cat: either name, either form, exact bytes; exit 0, 1, 2, 4; nothing changes", async () => {
  await withBox(async (box) => {
    const big = TALK.repeat(4000);
    const plain = box.plain("subA");
    const packed = putPacked(plain, big);
    const codex = codexPath(box);
    put(`${codex}.zst`, codexFrame(big));
    for (const name of [plain, packed, codex, `${codex}.zst`]) {
      const got = cli(["transcripts", "cat", name]);
      assert.equal(got.status, 0, got.stderr);
      assert.equal(got.stdout, big);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(packed)]);
    put(plain, TALK);
    assert.equal(cli(["transcripts", "cat", packed]).stdout, TALK);
    fs.rmSync(plain);

    put(packed, fs.readFileSync(packed).subarray(0, 200));
    const broken = cli(["transcripts", "cat", plain]);
    assert.equal(broken.status, 1);
    assert.equal(broken.stdout, "");
    assert.match(broken.stderr, /is damaged/);
    assert.equal(cli(["transcripts", "cat", "relative.jsonl"]).status, 2);
    assert.equal(cli(["transcripts", "cat"]).status, 2);
    const absent = cli(["transcripts", "cat", box.plain("subB")]);
    assert.equal(absent.status, 4);
    assert.match(absent.stderr, /neither .* is there/);
  });
});

test("acpx transcripts cat runs in the agent pod it is called in, in both spellings", async () => {
  await withBox(async (box) => {
    const plain = box.plain("subA");
    putPacked(plain);
    const pod = makePod("cat");
    const home = makeTestHome(box.home, "agent-pod", pod);
    const kit = { testHome: home, stateHome: home, saDir: makeServiceAccountDir(box.home) };
    const env = { ...podEnv(pod, { ...kit, hostname: pod.name }), HOME: home };
    // The first is answered before acpx loads; the global option sends the second the ordinary way,
    // through the command table. `unpack` is the control: it is refused or sent home, never run here.
    for (const spelling of [["transcripts"], ["--format", "text", "transcripts"]]) {
      const args = [CLI, ...spelling, "cat", plain];
      const got = spawnSync(process.execPath, args, { encoding: "utf8", env });
      assert.equal(got.status, 0, got.stderr);
      assert.equal(got.stdout, TALK);
    }
    const unpack = spawnSync(process.execPath, [CLI, "transcripts", "unpack", ID], {
      encoding: "utf8",
      env: { ...env, ACPX_CALL_HOME_BUDGET_MS: "200" },
    });
    assert.notEqual(unpack.status, 0);
    assert.ok(!fs.existsSync(plain));
  });
});

test("a call that is passed on: `cat` never runs away from its caller, `unpack --all` only on the control pod", async () => {
  // atrium's `/api/acpx/call` lets through `create`, `control-store` and calls about a session's owner, by
  // the class this module gives it (acpx-ui `server/acpxCall/passThrough.ts`), and refuses `controlPodOnly`.
  const cat = await classifyCall(["transcripts", "cat", "/etc/x.jsonl"]);
  assert.equal(cat.kind === "classified" && cat.class, "local");
  const one = classifyArgv(["transcripts", "unpack", ID], { builtInAgents: [] });
  const all = classifyArgv(["transcripts", "unpack", "--all"], { builtInAgents: [] });
  assert.ok(one.kind === "classified" && all.kind === "classified");
  assert.deepEqual([one.class, one.controlPodOnly], ["control-store", false]);
  assert.deepEqual([all.class, all.controlPodOnly], ["control-store", true]);
});

test("unpack refuses before the first file when not everything fits, and says how much is missing", async () => {
  await withBox(async (box) => {
    const big = TALK.repeat(5000);
    putPacked(box.plain("subA"), big);
    put(`${codexPath(box)}.zst`, codexFrame(big));
    const growth = ["subA"].reduce(
      (sum, sub) => sum + Buffer.byteLength(big) - fs.statSync(`${box.plain(sub)}.zst`).size,
      Buffer.byteLength(big) - fs.statSync(`${codexPath(box)}.zst`).size,
    );
    const said: string[] = [];
    const run = async (params: { sessionId?: string; free: number }) => {
      mock.method(process.stderr, "write", (line: string) => said.push(line) > 0);
      const { sessionId, free } = params;
      const all = sessionId === undefined;
      const code = await unpackConversations({
        sessionId,
        all,
        json: true,
        freeBytes: async () => free,
        print: () => {},
      });
      mock.restoreAll();
      return code;
    };
    const reserve = 2 ** 30;
    assert.equal(await run({ free: reserve + growth - 1 }), 1);
    assert.match(
      said.join(""),
      /not enough room: 2 file\(s\) need .* are missing\. Nothing was changed/,
    );
    assert.ok(!fs.existsSync(box.plain("subA")) && !fs.existsSync(codexPath(box)));
    assert.equal(await run({ sessionId: ID, free: reserve }), 1);
    assert.ok(!fs.existsSync(box.plain("subA")));
    assert.equal(await run({ free: reserve + growth }), 0);
    assert.equal(text(box.plain("subA")), big);
    assert.equal(text(codexPath(box)), big);
  });
});

test("unpack --all goes on over a file that vanishes, a link to nothing and a folder; each has its row", async () => {
  await withBox(async (box) => {
    const ids = [1, 2, 3, 4].map((n) => `0a1b2c3d-1111-4222-8333-00000000000${n}`);
    const [vanished, link, folder, good] = ids.map((id) => box.plain("subA", id));
    putPacked(vanished);
    putPacked(good);
    fs.symlinkSync("/nowhere", `${link}.zst`);
    fs.mkdirSync(`${folder}.zst`);
    const run = async (params: { sessionId?: string; before?: () => void }) => {
      const rows: Array<{ path: string; status: string; error?: string }> = [];
      const code = await unpackConversations({
        sessionId: params.sessionId,
        all: params.sessionId === undefined,
        json: true,
        freeBytes: async () => {
          params.before?.(); // between the list and the first file
          return 2 ** 40;
        },
        print: (line) => rows.push(JSON.parse(line) as (typeof rows)[number]),
      });
      return { code, of: (file: string) => rows.find((row) => row.path === file) };
    };
    const opened = (): void => {
      fs.rmSync(`${vanished}.zst`);
      put(vanished, TALK);
    };
    const all = await run({ before: opened });
    assert.equal(all.code, 1);
    assert.equal(all.of(vanished)?.status, "gone");
    assert.equal(all.of(good)?.status, "unpacked");
    assert.match(all.of(link)?.error ?? "", /is a link or no regular file/);
    assert.match(all.of(folder)?.error ?? "", /is a link or no regular file/);
    assert.equal(text(good), TALK);

    fs.rmSync(vanished);
    putPacked(vanished);
    const one = await run({ sessionId: ids[0], before: opened });
    assert.deepEqual([one.code, one.of(vanished)?.status], [0, "gone"]);
    assert.equal((await run({ sessionId: ids[1] })).code, 1);
    assert.equal((await run({ sessionId: ids[2] })).code, 1);
  });
});

test("acpx transcripts unpack: one conversation, or all; a damaged one is named and stops nothing", async () => {
  await withBox(async (box) => {
    const other = "0a1b2c3d-1111-4222-8333-777777777777";
    putPacked(box.plain("subA"));
    putPacked(box.plain("subB", other));
    put(`${codexPath(box)}.zst`, codexFrame(TALK));
    const one = cli(["transcripts", "unpack", ID]);
    assert.equal(one.status, 0, one.stderr);
    assert.equal(text(box.plain("subA")), TALK);
    assert.ok(fs.existsSync(`${box.plain("subB", other)}.zst`));
    assert.equal(cli(["transcripts", "unpack", ID]).status, 4);
    assert.equal(cli(["transcripts", "unpack"]).status, 2);

    const broken = put(`${box.plain("subC")}.zst`, "broken");
    const all = cli(["transcripts", "unpack", "--all"]);
    assert.equal(all.status, 1);
    assert.match(all.stdout, /^failed .*is damaged/m);
    assert.ok(fs.existsSync(broken));
    assert.equal(text(box.plain("subB", other)), TALK);
    assert.equal(text(codexPath(box)), TALK);
    assert.equal(Math.round(fs.statSync(codexPath(box)).mtimeMs), OLD.getTime());
  });
});

// Independent test, brick 234fb6c8 (VERIFICATION-1.md, section 5): `--all` is the way back for a whole box,
// so one entry that cannot be looked at must not stop it. Red on f3401d55: a raw ENOENT, nothing unpacked.
test("unpack --all: a packed file that is gone before the check for room stops nobody else", async () => {
  await withBox(async (box) => {
    const { unpackConversations } = await import("../src/cli/transcripts-packed.js");
    const good = [ID, "0a1b2c3d-1111-4222-8333-444455557777"].map((id) => box.plain("subA", id));
    good.forEach((plain) => putPacked(plain));
    // Listed by name, not there when opened: what a file looks like that a start has just put back.
    fs.symlinkSync(
      path.join(box.home, "gone"),
      `${box.plain("subA", "0a1b2c3d-1111-4222-8333-000000000000")}.zst`,
    );
    const code = await unpackConversations({
      sessionId: undefined,
      all: true,
      json: true,
      freeBytes: async () => 2 ** 40,
      print: () => {},
    });
    assert.ok(code === 0 || code === 1, `exit ${code}`);
    for (const plain of good) {
      assert.equal(text(plain), TALK);
    }
  });
});
