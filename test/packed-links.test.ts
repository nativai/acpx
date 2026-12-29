import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  ensureTranscriptAtConfigDir,
  transcriptJsonlPath,
} from "../src/config/subscription-transcript.js";
import { encodeArchiveZst } from "../src/session/archive/compressed.js";
import {
  conversationLockPath,
  openedStampDir,
  stampConversationOpened,
  withConversationLock,
} from "../src/session/packed/conversation-lock.js";
import {
  codexSessionRoots,
  findCodexConversation,
  openConversation,
} from "../src/session/packed/open-conversation.js";
import { readConversationFile } from "../src/session/packed/packed-file.js";
import { assertLockHeld } from "../src/session/persistence/identity-file-lock.js";
import { removeTempHomeSync } from "./temp-home.js";

// brick 234fb6c8: every agent of the box can write where conversations and notes lie; `unpack` and the
// packer run on the control pod, which sees files no agent sees. In every row such a file lies OUTSIDE,
// and an agent has put a link, a hard link or a linked folder in the way, before the run or during it.

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const ID = "0a1b2c3d-1111-4222-8333-444455556666";
const TALK = `${JSON.stringify({ type: "user", uuid: "a", timestamp: "2026-11-01T10:00:00.000Z" })}\n`;
const SECRET = `{"only":"the control pod has this"}\n`.repeat(300);

type Box = { home: string; outside: string; secret: string; plain: string; untouched: () => void };

async function withBox(run: (box: Box) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-links-"));
  const saved = { HOME: process.env.HOME, ACPX_STATE_HOME: process.env.ACPX_STATE_HOME };
  process.env.HOME = home;
  delete process.env.ACPX_STATE_HOME;
  const outside = path.join(home, "control-only");
  const secret = path.join(outside, "seats.json");
  const plain = transcriptJsonlPath(path.join(home, ".claude"), "/workspace", ID);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(home, ".acpx"));
  fs.mkdirSync(path.dirname(plain), { recursive: true });
  fs.writeFileSync(secret, SECRET, { mode: 0o600 });
  const old = new Date("2026-10-01T00:00:00.000Z");
  fs.utimesSync(secret, old, old);
  const state = () =>
    (fs.readdirSync(outside, { recursive: true }) as string[]).toSorted().map((name) => {
      const { mode, mtimeMs, size } = fs.statSync(path.join(outside, name));
      return { name, mode, mtimeMs, size };
    });
  let before: unknown;
  const box: Box = {
    home,
    outside,
    secret,
    plain,
    untouched: () => {
      mock.restoreAll();
      assert.equal(fs.readFileSync(secret, "utf8"), SECRET, "the foreign file was written over");
      assert.deepEqual(state(), before, "something changed outside");
    },
  };
  before = state();
  try {
    await run(Object.assign(box, { remember: () => (before = state()) }));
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

const packed = Buffer.from(encodeArchiveZst(Buffer.from(TALK.repeat(100))));
const cli = (args: string[]) =>
  spawnSync(process.execPath, [CLI, "transcripts", ...args], {
    encoding: "utf8",
    env: { ...process.env },
    timeout: 30_000,
  });
const other = (n: number): string => `0a1b2c3d-1111-4222-8333-00000000000${n}`;
const refused = { detailCode: "PACKED_CONVERSATION_NOT_UNPACKED", retryable: false };

test("the note of an opening: a link, a hard link or a linked folder in its place is replaced, never written through", async () => {
  for (const kind of ["link", "hard link", "linked folder"]) {
    await withBox(async (box) => {
      await stampConversationOpened(ID);
      const [name] = fs.readdirSync(openedStampDir());
      const note = path.join(openedStampDir(), name);
      fs.rmSync(openedStampDir(), { recursive: true });
      if (kind === "linked folder") {
        fs.symlinkSync(box.outside, openedStampDir());
      } else {
        fs.mkdirSync(openedStampDir());
        (kind === "link" ? fs.symlinkSync : fs.linkSync)(box.secret, note);
      }
      fs.writeFileSync(`${box.plain}.zst`, packed);
      const got = cli(["unpack", ID]);
      assert.equal(got.status, 0, `${kind}: ${got.stderr}`);
      box.untouched();
      assert.ok(fs.lstatSync(note).isFile() && fs.lstatSync(openedStampDir()).isDirectory(), kind);
      assert.equal(fs.readFileSync(note, "utf8"), `${ID}\n`, kind);
      assert.equal(fs.readFileSync(box.plain, "utf8"), TALK.repeat(100));
    });
  }
});

test("a packed file that is a link, a hard link, a pipe or a folder: a clear refusal, by a start, unpack and cat", async () => {
  const kinds: Record<string, (box: Box, file: string) => void> = {
    link: (box, file) => fs.symlinkSync(box.secret, file),
    "link to nothing": (box, file) => fs.symlinkSync(path.join(box.outside, "none"), file),
    "hard link": (box, file) => fs.linkSync(box.secret, file),
    pipe: (_, file) => void spawnSync("mkfifo", [file]),
    folder: (_, file) => fs.mkdirSync(file),
  };
  for (const [kind, place] of Object.entries(kinds)) {
    await withBox(async (box) => {
      place(box, `${box.plain}.zst`);
      await assert.rejects(
        openConversation(ID, () => [box.plain]),
        refused,
        kind,
      );
      const unpack = cli(["unpack", "--all"]);
      assert.equal(unpack.status, 1, kind);
      assert.match(unpack.stdout, /^failed .*(is a link|hard link)/m, kind);
      for (const file of [box.plain, `${box.plain}.zst`]) {
        const cat = cli(["cat", file]);
        assert.deepEqual([cat.status, cat.stdout], [1, ""], kind);
        assert.doesNotMatch(cat.stderr, /only/, kind);
      }
      assert.ok(!fs.existsSync(box.plain), kind);
      box.untouched();
    });
  }
});

test("a plain file that is a link or a hard link: never read by acpx, never touched, also on a full disk", async () => {
  for (const place of [fs.symlinkSync, fs.linkSync]) {
    await withBox(async (box) => {
      place(box.secret, box.plain);
      fs.writeFileSync(`${box.plain}.zst`, packed);
      await openConversation(ID, () => [box.plain]); // the plain one counts; the harness opens it, or not
      const cat = cli(["cat", box.plain]);
      assert.deepEqual([cat.status, cat.stdout], [1, ""]);
      assert.match(cli(["unpack", ID]).stdout, /^already-plain/);
      const full = () => Promise.reject(Object.assign(new Error("full"), { code: "ENOSPC" }));
      mock.method(fsp, "writeFile", full);
      await openConversation(ID, () => [box.plain]);
      box.untouched();
      assert.ok(fs.existsSync(`${box.plain}.zst`));
    });
  }
});

test("a linked folder is not entered, whatever the folders behind it are called", async () => {
  for (const linked of ["projects/-workspace", "projects", ""]) {
    for (const behind of ["elsewhere", "projects/-workspace", "projects"]) {
      await withBox(async (box) => {
        const account = path.join(box.home, ".acpx/subscriptions/subA");
        const plain = transcriptJsonlPath(account, "/workspace", ID);
        fs.mkdirSync(path.dirname(plain), { recursive: true });
        fs.writeFileSync(`${plain}.zst`, packed);
        fs.writeFileSync(plain.replace(ID, other(1)), SECRET);
        const link = path.join(account, linked);
        const target = path.join(box.outside, behind);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(link, target);
        fs.symlinkSync(target, link);
        const which = `${linked || "the account"} -> ${behind}`;
        const { remember } = box as Box & { remember: () => void };
        remember();
        await assert.rejects(
          openConversation(ID, () => [plain]),
          refused,
          which,
        );
        for (const file of [plain, plain.replace(ID, other(1))]) {
          await assert.rejects(readConversationFile(file), refused, which);
          const cat = cli(["cat", file]);
          assert.deepEqual([cat.status, cat.stdout], [1, ""], which);
        }
        const session = { cwd: "/workspace", acpSessionId: other(1), acpx: undefined };
        const newAccount = path.join(box.home, ".acpx/subscriptions/subB");
        const lookup = { sourceConfigDirs: [account] };
        await assert.rejects(
          ensureTranscriptAtConfigDir(session, newAccount, lookup),
          refused,
          which,
        );
        box.untouched();
      });
    }
  }
});

test("the links the boxes are built with go on working: an account beside the others, a pool pod's Codex store", async () => {
  await withBox(async (box) => {
    const accounts = path.join(box.home, ".acpx/subscriptions");
    const real = transcriptJsonlPath(path.join(accounts, "real"), "/workspace", ID);
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(`${real}.zst`, packed);
    fs.symlinkSync(path.join(accounts, "real"), path.join(accounts, "alias"));
    const alias = transcriptJsonlPath(path.join(accounts, "alias"), "/workspace", ID);
    await openConversation(ID, () => [alias]);
    assert.equal(fs.readFileSync(real, "utf8"), TALK.repeat(100));

    const store = path.join(box.home, ".acpx/codex/sessions");
    const day = path.join(store, "2026/11/01");
    fs.mkdirSync(day, { recursive: true });
    fs.mkdirSync(path.join(box.home, ".codex"));
    fs.symlinkSync(store, path.join(box.home, ".codex/sessions"));
    const name = `rollout-2026-11-01T00-00-00-${other(1)}.jsonl`;
    fs.writeFileSync(path.join(day, `${name}.zst`), zlib.zstdCompressSync(TALK.repeat(100)));
    const roots = codexSessionRoots();
    assert.equal(
      roots[0],
      path.join(box.home, ".codex/sessions"),
      "the control: the link comes first",
    );
    await openConversation(other(1), async () => await findCodexConversation(other(1), roots));
    assert.equal(fs.readFileSync(path.join(day, name), "utf8"), TALK.repeat(100));
    box.untouched();

    // The same link leading anywhere else is none of the boxes'.
    fs.rmSync(path.join(box.home, ".codex/sessions"));
    fs.symlinkSync(path.join(box.outside, "sessions"), path.join(box.home, ".codex/sessions"));
    const foreign = path.join(box.outside, "sessions/2026/11/01");
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(foreign, name), SECRET);
    const file = path.join(box.home, ".codex/sessions/2026/11/01", name);
    await assert.rejects(readConversationFile(file), refused);
  });
});

test("the temporary file exchanged before it gets its name: refused, the packed form stays, the name is free", async () => {
  await withBox(async (box) => {
    fs.writeFileSync(`${box.plain}.zst`, packed);
    const { link } = fsp;
    let exchanged = false;
    mock.method(fsp, "link", (async (from: string, to: string) => {
      if (/\.jsonl\.\d.*\.tmp$/.test(from)) {
        exchanged = true;
        fs.rmSync(from);
        fs.symlinkSync(box.secret, from);
      }
      await link(from, to);
    }) as typeof fsp.link);
    await assert.rejects(
      openConversation(ID, () => [box.plain]),
      refused,
    );
    assert.ok(exchanged);
    box.untouched();
    assert.deepEqual(fs.readdirSync(path.dirname(box.plain)), [`${ID}.jsonl.zst`]);
    await openConversation(ID, () => [box.plain]);
    assert.equal(fs.readFileSync(box.plain, "utf8"), TALK.repeat(100));
  });
});

test("the notes' folder as a link to nothing is replaced like any other", async () => {
  await withBox(async (box) => {
    fs.symlinkSync(path.join(box.outside, "none"), openedStampDir());
    await stampConversationOpened(ID);
    assert.ok(fs.lstatSync(openedStampDir()).isDirectory());
    assert.equal(fs.readdirSync(openedStampDir()).length, 1);
    box.untouched();
  });
});

test("a link or a hard link in the place of a lock: messages name pid and pod, never what stands there", async () => {
  for (const place of [fs.symlinkSync, fs.linkSync]) {
    await withBox(async (box) => {
      fs.writeFileSync(`${box.plain}.zst`, packed);
      const lock = conversationLockPath(ID);
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      place(box.secret, lock);
      const old = new Date("2026-10-01T00:00:00.000Z");
      fs.lutimesSync(lock, old, old); // a lock of nobody's, old enough to be broken at once
      const got = cli(["unpack", ID]);
      assert.equal(got.status, 0, got.stderr);
      assert.match(got.stderr, /holder unidentified/, "the control: the lock was broken, and told");
      assert.doesNotMatch(got.stdout + got.stderr, /the control pod/);
      place(box.secret, lock);
      const now = new Date();
      fs.lutimesSync(lock, now, now);
      const messages: string[] = [];
      for (const held of [
        async () => await assertLockHeld(lock, SECRET.slice(1)),
        async () => await withConversationLock(ID, async () => {}, 50),
      ]) {
        await assert.rejects(held(), (error: Error) => messages.push(error.message) > 0);
      }
      assert.equal(messages.length, 2);
      assert.doesNotMatch(messages.join(""), /the control pod/);
      fs.lutimesSync(lock, old, old);
      box.untouched();
    });
  }
  await withBox(async () => {
    await withConversationLock(ID, async () => {
      const waiting = withConversationLock(ID, async () => {}, 50);
      await assert.rejects(waiting, new RegExp(`holder pid ${process.pid}\\b`));
    });
  });
});

test("account change: a conversation that is a link or a hard link is not copied to the other account", async () => {
  for (const place of [fs.symlinkSync, fs.linkSync]) {
    await withBox(async (box) => {
      place(box.secret, box.plain);
      const target = path.join(box.home, ".acpx/subscriptions/subB");
      const session = { cwd: "/workspace", acpSessionId: ID, acpx: undefined };
      await assert.rejects(ensureTranscriptAtConfigDir(session, target), refused);
      const left = fs.existsSync(target) ? fs.readdirSync(target, { recursive: true }) : [];
      assert.deepEqual(
        (left as string[]).filter((name) => name.includes(ID)),
        [],
      );
      box.untouched();
    });
  }
});

test("account change: a large ordinary conversation is copied whole, its mode too", async () => {
  await withBox(async (box) => {
    const big = TALK.repeat(40_000); // more than one chunk
    fs.writeFileSync(box.plain, big);
    fs.chmodSync(box.plain, 0o640);
    const target = path.join(box.home, ".acpx/subscriptions/subB");
    const session = { cwd: "/workspace", acpSessionId: ID, acpx: undefined };
    const moved = await ensureTranscriptAtConfigDir(session, target);
    assert.equal(moved.status, "ported");
    assert.equal(fs.readFileSync(moved.activePath, "utf8"), big);
    assert.equal(fs.statSync(moved.activePath).mode & 0o777, 0o640);
  });
});

test("exchanged DURING the unpacking: the folder for a link, the finished file for a link", async () => {
  for (const moment of ["open", "link", "rm"] as const) {
    await withBox(async (box) => {
      const folder = path.dirname(box.plain);
      fs.writeFileSync(`${box.plain}.zst`, packed);
      fs.writeFileSync(path.join(box.outside, `${ID}.jsonl.zst`), "foreign");
      const { remember } = box as Box & { remember: () => void };
      remember();
      const real = fsp[moment] as (...args: unknown[]) => Promise<unknown>;
      let done = false;
      mock.method(fsp, moment, (async (...args: unknown[]) => {
        // At the first step that changes something in the conversation's folder (not the lock's own).
        if (!done && /\.jsonl\.\d.*\.tmp$/.test(String(args[0]))) {
          done = true;
          fs.renameSync(folder, `${folder}-moved`);
          fs.symlinkSync(box.outside, folder);
        }
        return await real(...args);
      }) as never);
      await openConversation(ID, () => [box.plain]).catch(() => {});
      assert.ok(done, `${moment}: nothing was exchanged, this row tests nothing`);
      box.untouched();
    });
  }
});

test("exchanged DURING the note: its folder for a link between the look and the writing", async () => {
  await withBox(async (box) => {
    const { mkdir } = fsp;
    let exchanged = false;
    const { open } = fsp;
    mock.method(fsp, "open", (async (file: string, ...rest: never[]) => {
      if (!exchanged && file === openedStampDir()) {
        exchanged = true;
        fs.rmSync(openedStampDir(), { recursive: true });
        fs.symlinkSync(box.outside, openedStampDir());
      }
      return await open(file, ...rest);
    }) as never);
    await assert.rejects(stampConversationOpened(ID), refused);
    assert.ok(exchanged);
    box.untouched();
    await mkdir(box.home, { recursive: true });
    await stampConversationOpened(ID); // the next start replaces the link
    box.untouched();
  });
});

test("acpx's own second name, left by a kill between two steps, is no hard link of somebody else", async () => {
  await withBox(async (box) => {
    fs.writeFileSync(`${box.plain}.zst`, packed);
    fs.linkSync(`${box.plain}.zst`, `${box.plain}.zst.4711.${ID}.tmp`);
    await openConversation(ID, () => [box.plain]);
    fs.linkSync(box.plain, `${box.plain}.4711.${ID}.tmp`);
    assert.equal((await readConversationFile(box.plain))?.bytes.toString(), TALK.repeat(100));
  });
});

test("only own-files.ts opens files, and what changes a folder goes through its open handle", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const files = [
    ...fs.readdirSync(path.join(src, "session/packed")).map((name) => `session/packed/${name}`),
    "cli/transcripts-packed.ts",
    "cli/transcripts-cat.ts",
  ].filter((name) => !name.endsWith("/own-files.ts"));
  assert.ok(files.length >= 6);
  const found = files.flatMap((name) =>
    offences(fs.readFileSync(path.join(src, name), "utf8")).map((what) => `${name}: ${what}`),
  );
  assert.deepEqual(found, []);
  // Negative cases: the guard names a new one of each kind.
  for (const fresh of [
    `await fs.readFile(file);`,
    `await fs.stat(file)`,
    `await fs.appendFile(file, x)`,
    `import { createReadStream } from "node:fs";`,
    `import { open } from "node:fs/promises";`,
    `import { setMtime } from "../archive/compressed.js";`,
    `await fs.rename(temp, plainPath);`,
    `await fs.rm(packedPath, { force: true });`,
  ]) {
    assert.equal(offences(fresh).length, 1, fresh);
  }
  assert.deepEqual(offences(`await fs.link(at(temp), at(name)); await fs.lstat(file);`), []);
});

function offences(source: string): string[] {
  const follows =
    /\bfs\s*\.\s*(open|readFile|writeFile|appendFile|stat|chmod|utimes|truncate|copyFile|cp|createReadStream|createWriteStream)\s*\(/g;
  const outsideOfOpenFolder = /\bfs\s*\.\s*(link|rename|rm|unlink|rmdir)\s*\(\s*(?!at\()/g;
  const imports =
    /import (?!type)[^;]*from "node:fs";|import \{[^;]*from "node:fs\/promises";|\b(writeNewFileSynced|setMtime)\b/g;
  return [follows, outsideOfOpenFolder, imports].flatMap((rule) =>
    [...source.matchAll(rule)].map(([text]) => text),
  );
}
