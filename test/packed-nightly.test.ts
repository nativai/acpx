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
import { queueLockFilePath } from "../src/cli/queue/paths.js";
import { unpackConversations } from "../src/cli/transcripts-packed.js";
import {
  ensureTranscriptAtConfigDir,
  legacyTranscriptJsonlPath,
  transcriptJsonlPath,
} from "../src/config/subscription-transcript.js";
import { classifyArgv } from "../src/pod/command-classes.js";
import { encodeArchiveZst, sha256Hex, zstdFrameLength } from "../src/session/archive/compressed.js";
import {
  conversationOpenedAtMs,
  stampConversationOpened,
  withConversationLock,
} from "../src/session/packed/conversation-lock.js";
import { packOldConversations, type PackReport } from "../src/session/packed/nightly-pack.js";
import { openConversation } from "../src/session/packed/open-conversation.js";
import { joinForms, readConversationFile } from "../src/session/packed/packed-file.js";
import { makePod, makeServiceAccountDir, makeTestHome, podEnv } from "./pod-kit/two-pods.js";
import { removeTempHomeSync } from "./temp-home.js";

// brick 234fb6c8, CONTRACT.md: the nightly packer never loses a word, never touches a conversation in
// use, and a night killed at any moment is put right by the next. Made-up conversations, own HOME.

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const DAY = 86_400_000;
const CWD = "/workspace";
const uuid = (n: number): string => `0a1b2c3d-1111-4222-8333-${String(n).padStart(12, "0")}`;

type Box = {
  home: string;
  hot: string;
  archive: string;
  claude: (n: number, options?: { days?: number; sub?: string; body?: string }) => string;
  codex: (n: number, options?: { days?: number; base?: string; parent?: string }) => string;
  session: (n: number, options?: { closed?: boolean; archived?: boolean; cwd?: string }) => string;
  limit: (value: unknown) => void;
  night: (options?: { apply?: boolean; free?: number }) => Promise<PackReport>;
};

const body = (n: number): string =>
  Array.from(
    { length: 60 },
    (_, line) =>
      `${JSON.stringify({ type: "user", uuid: `u-${n}-${line}`, timestamp: "2026-11-01T10:00:00.000Z", message: { content: `word ${n} ${line} `.repeat(8) } })}\n`,
  ).join("");

function put(file: string, text: string, days: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
  const at = new Date(Date.now() - days * DAY);
  fs.utimesSync(file, at, at);
  return file;
}

async function withBox(run: (box: Box) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-nightly-"));
  const saved = { HOME: process.env.HOME, ACPX_STATE_HOME: process.env.ACPX_STATE_HOME };
  process.env.HOME = home;
  delete process.env.ACPX_STATE_HOME;
  const hot = path.join(home, ".acpx", "sessions");
  const archive = path.join(home, ".acpx", "sessions-archive");
  const subs = path.join(home, ".acpx", "subscriptions");
  for (const dir of [hot, archive, path.join(subs, "subA"), path.join(subs, "subB")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const profiles = ["subA", "subB"].map((id) => ({
    id,
    label: id,
    authMode: "subscription",
    adapter: "claude",
    account: `acct-${id}`,
    credentialSource: path.join(subs, id),
  }));
  fs.writeFileSync(
    path.join(subs, "registry.json"),
    JSON.stringify({ version: 3, default: "subA", profiles }),
  );
  const box: Box = {
    home,
    hot,
    archive,
    claude: (n, { days = 30, sub = "subA", body: text = body(n) } = {}) =>
      put(transcriptJsonlPath(path.join(subs, sub), CWD, uuid(n)), text, days),
    codex: (n, { days = 3, base, parent } = {}) => {
      const meta = {
        id: uuid(n),
        ...(base ? { history_base: { rollout_id: base } } : {}),
        ...(parent ? { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } } : {}),
      };
      const name = `rollout-2026-12-01T00-00-00-${uuid(n)}.jsonl`;
      const text = `${JSON.stringify({ type: "session_meta", payload: meta })}\n${body(n)}`;
      return put(path.join(home, ".acpx/codex/sessions/2026/12/01", name), text, days);
    },
    session: (n, { closed = true, archived = false, cwd = CWD } = {}) => {
      const record = { acpx_record_id: `rec-${n}`, acp_session_id: uuid(n), cwd, closed };
      const file = path.join(archived ? archive : hot, `rec-${n}.json`);
      fs.writeFileSync(file, JSON.stringify(record));
      return `rec-${n}`;
    },
    limit: (value) => {
      const dir = path.join(home, ".acpx", "conversations-packed");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "limit.json"), JSON.stringify(value));
    },
    night: async ({ apply = true, free } = {}) =>
      await packOldConversations({
        folders: { hotDir: hot, archiveDir: archive },
        apply,
        ...(free === undefined ? {} : { freeBytes: async () => free }),
      }),
  };
  try {
    await run(box);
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

/** A Claude conversation with its session, closed unless told otherwise. */
function closed(
  box: Box,
  n: number,
  file: Parameters<Box["claude"]>[1] = {},
  session: Parameters<Box["session"]>[1] = {},
): string {
  box.session(n, session);
  return box.claude(n, file);
}

const isPacked = (plain: string): boolean => !fs.existsSync(plain) && fs.existsSync(`${plain}.zst`);
/** Everything set aside becomes a day old: what the packer does with it is the next night's work. */
function aDayLater(box: Box): string[] {
  const asides: string[] = [];
  for (const name of fs.readdirSync(box.home, { recursive: true }) as string[]) {
    const match = /^(.*\.jsonl)\.(\d+)\.([0-9a-f-]{36}\.aside)$/.exec(name);
    if (match) {
      const older = `${match[1]}.${Number(match[2]) - DAY}.${match[3]}`;
      fs.renameSync(path.join(box.home, name), path.join(box.home, older));
      asides.push(path.join(box.home, older));
    }
  }
  return asides;
}
const isPlain = (plain: string): boolean => fs.existsSync(plain) && !fs.existsSync(`${plain}.zst`);
const rows = (report: PackReport): Array<Record<string, unknown>> =>
  report.list === undefined
    ? []
    : fs
        .readFileSync(report.list, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

test("a closed, idle conversation of Claude and of Codex is packed, listed, and comes back whole", async () => {
  await withBox(async (box) => {
    const files = [box.claude(1), box.claude(2), box.codex(3)];
    box.session(1);
    box.session(2, { archived: true });
    box.session(3);
    await stampConversationOpened(uuid(1));
    const old = new Date(Date.now() - 20 * DAY);
    const [stamp] = fs.readdirSync(path.join(box.home, ".acpx/conversations-opened"));
    fs.utimesSync(path.join(box.home, ".acpx/conversations-opened", stamp), old, old);
    const before = files.map((file) => ({
      text: fs.readFileSync(file),
      at: fs.statSync(file).mtimeMs,
    }));

    const report = await box.night();
    assert.deepEqual([report.outcome, report.ended, report.failures], ["applied", "done", []]);
    assert.equal(report.packed.files, 3);
    for (const [index, file] of files.entries()) {
      const { text, at } = before[index];
      assert.ok(isPacked(file), file);
      assert.ok(Math.abs(fs.statSync(`${file}.zst`).mtimeMs - at) < 0.01);
      const row = rows(report).find((entry) => entry.path === file);
      assert.deepEqual(
        [row?.action, row?.size, row?.sha256],
        ["packed", text.length, sha256Hex(text)],
      );
      await openConversation(uuid(index + 1), () => [file]);
      assert.ok(isPlain(file) && fs.readFileSync(file).equals(text));
    }
  });
});

test("Codex's form: one frame, its size stated, zstd's own checksum — also on the 16 KiB boundary", async () => {
  await withBox(async (box) => {
    box.session(1);
    const plain = box.codex(1);
    const at = fs.statSync(plain).mtime;
    const write = (text: Buffer): void => {
      fs.writeFileSync(plain, text);
      fs.utimesSync(plain, at, at);
    };
    const first = Buffer.from(`${JSON.stringify({ payload: { id: uuid(1) } })}\n`);
    write(Buffer.concat([first, randomBytes(40_000)]));
    assert.equal(
      (await box.night()).leftOut["hardly smaller"],
      1,
      "the control: noise is not packed",
    );
    // A text for which Node's default output ends on the boundary and gets an empty second frame.
    const level = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
    const text = Array.from({ length: 300 }, (_, more) =>
      Buffer.concat([first, randomBytes(16_100), Buffer.alloc(100_000, "x"), randomBytes(more)]),
    ).find((bytes) => {
      const usual = zlib.zstdCompressSync(bytes, level);
      return (zstdFrameLength(usual) ?? 0) < usual.length;
    });
    assert.ok(text, "no text hits the boundary: this row tests nothing");
    write(text);
    assert.equal((await box.night()).packed.files, 1);
    const packed = fs.readFileSync(`${plain}.zst`);
    assert.equal(zstdFrameLength(packed), packed.length);
    assert.equal((packed[4] >> 2) & 1, 1, "checksum");
    const broken = Buffer.from(packed);
    broken[packed.length - 1] ^= 1;
    assert.throws(() => zlib.zstdDecompressSync(broken), /checksum/i);
  });
});

test("left alone: open, leased, waited for, young, opened lately, several copies, unknown, out of reach, small", async () => {
  await withBox(async (box) => {
    const cases: Array<[string, () => string | Promise<string>]> = [
      ["session open", () => closed(box, 1, {}, { closed: false })],
      [
        "lease",
        () => {
          const lease = queueLockFilePath(box.session(2));
          fs.mkdirSync(path.dirname(lease), { recursive: true });
          fs.writeFileSync(lease, "{}");
          return box.claude(2);
        },
      ],
      [
        "waiting message",
        () => {
          const file = path.join(box.hot, `${box.session(3)}.delivery.json`);
          const message = {
            id: "m",
            wireMessageId: "w",
            text: "t",
            createdAt: "c",
            policy: "p",
            source: "s",
          };
          fs.writeFileSync(file, JSON.stringify({ items: [{ ...message, state: "queued" }] }));
          return box.claude(3);
        },
      ],
      ["young", () => closed(box, 4, { days: 6 })],
      [
        "opened lately",
        async () => {
          await stampConversationOpened(uuid(5));
          return closed(box, 5);
        },
      ],
      [
        "several copies",
        () => {
          box.claude(6, { sub: "subB", days: 40 });
          return closed(box, 6);
        },
      ],
      ["no session known", () => box.claude(7)],
      ["in a folder no start looks in", () => closed(box, 8, {}, { cwd: "/elsewhere" })],
      ["small", () => closed(box, 9, { body: "{}\n" })],
      [
        "young",
        () => {
          box.session(10);
          return box.codex(10, { days: 0.5 });
        },
      ],
    ];
    const files = await Promise.all(cases.map(async ([, make]) => await make()));
    const report = await box.night();
    assert.equal(report.packed.files, 0);
    for (const [index, file] of files.entries()) {
      assert.ok(isPlain(file), cases[index][0]);
    }
    const expected: Record<string, number> = {};
    for (const [why] of cases) {
      expected[why] = (expected[why] ?? 0) + 1;
    }
    assert.deepEqual(report.leftOut, expected);
  });
});

test("an older branch beside it counts as a copy, an exit-tail file does not", async () => {
  await withBox(async (box) => {
    const [branch, tail] = [box.claude(1), box.claude(2)];
    box.session(1);
    box.session(2);
    put(branch.replace(".jsonl", ".superseded-2026-11-01T00-00-00.000Z.jsonl"), "x", 30);
    put(tail.replace(".jsonl", ".exit-tail-2026-11-01T00-00-00.000Z.acpx"), "x", 30);
    const report = await box.night();
    assert.ok(isPlain(branch) && isPacked(tail));
    assert.deepEqual(report.leftOut, { "several copies": 1 });
  });
});

test("Codex: what a fork builds on stays plain, also when the fork is packed; sub-agents follow their session", async () => {
  await withBox(async (box) => {
    const base = box.codex(1);
    const fork = box.codex(2, { base: uuid(1) });
    const openAgent = box.codex(3, { parent: uuid(4) });
    box.codex(4);
    const grandchild = box.codex(5, { parent: uuid(6) });
    box.codex(6, { parent: uuid(7) });
    box.codex(7);
    const lost = box.codex(8, { parent: uuid(99) });
    box.session(1);
    box.session(2);
    box.session(4, { closed: false });
    box.session(7);
    const first = await box.night();
    assert.ok(isPlain(base) && isPacked(fork) && isPlain(openAgent) && isPacked(grandchild));
    assert.ok(isPlain(lost));
    assert.equal(first.leftOut["a fork builds on it"], 1);
    // The next night knows it from the list; without any list it reads the packed file's first line.
    assert.equal((await box.night()).leftOut["a fork builds on it"], 1);
    fs.rmSync(path.join(box.home, ".acpx/conversations-packed/lists"), { recursive: true });
    const third = await box.night();
    assert.ok(isPlain(base));
    assert.ok(rows(third).some((row) => row.action === "seen" && row.base === uuid(1)));
    assert.equal(rows(await box.night()).filter((row) => row.action === "seen").length, 0);
  });
});

test("a sub-agent's file waits for its session: that session's lock held means in use", async () => {
  await withBox(async (box) => {
    const child = box.codex(1, { parent: uuid(2) });
    box.codex(2);
    box.session(2);
    await withConversationLock(uuid(2), async () => {
      const report = await box.night();
      assert.equal(report.leftOut["in use right now"], 2);
    });
    assert.ok(isPlain(child));
    await box.night();
    assert.ok(isPacked(child));
  });
});

test("reopened, or written to, while it is being packed: the conversation stays as it is", async () => {
  await withBox(async (box) => {
    box.session(1);
    const plain = box.claude(1);
    const real = fsp.writeFile; // the conversation's lock, taken after the packing
    let meanwhile = async (): Promise<void> => await stampConversationOpened(uuid(1));
    mock.method(fsp, "writeFile", (async (file: string, ...rest: never[]) => {
      if (file.includes("pack-") && file.includes(".lock.guard")) {
        const now = meanwhile;
        meanwhile = async () => {};
        await now();
      }
      await (real as (...args: unknown[]) => Promise<void>)(file, ...rest);
    }) as never);
    assert.equal((await box.night()).leftOut["opened lately"], 1);
    fs.rmSync(path.join(box.home, ".acpx/conversations-opened"), { recursive: true });
    meanwhile = async () => fs.appendFileSync(plain, "a late line\n");
    assert.equal((await box.night()).leftOut["changed meanwhile"], 1);
    assert.equal(fs.readFileSync(plain, "utf8"), `${body(1)}a late line\n`);
    assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(plain)], "no leftover");
  });
});

test("a packed form that does not give the bytes back ends the night; the original stays", async () => {
  await withBox(async (box) => {
    box.session(1);
    box.session(2);
    const files = [box.codex(1), box.codex(2)];
    mock.method(zlib, "zstdDecompressSync", () => Buffer.from("something else"));
    const report = await box.night();
    assert.equal(report.outcome, "failed");
    assert.match(report.error ?? "", /do not unpack to the original/);
    assert.equal(report.failures.length, 1);
    assert.ok(files.every(isPlain));
  });
});

test("both forms: an interrupted night is finished; an old packed form never replaces a newer plain one", async () => {
  await withBox(async (box) => {
    const files = [1, 2, 3, 4].map((n) => closed(box, n));
    const texts = files.map((file) => fs.readFileSync(file, "utf8"));
    await box.night();
    assert.ok(files.every(isPacked));
    const [same, grown, other, damaged] = files;
    put(same, texts[0], 30);
    put(grown, `${texts[1]}and went on\n`, 20);
    put(other, `another beginning\n${texts[2]}`, 20);
    put(damaged, texts[3], 30);
    fs.writeFileSync(`${damaged}.zst`, "broken");
    const report = await box.night();
    assert.ok(isPacked(same), "finished");
    assert.ok(isPlain(grown), "the old packed form went");
    assert.equal(fs.readFileSync(grown, "utf8"), `${texts[1]}and went on\n`);
    for (const [file, text] of [
      [other, `another beginning\n${texts[2]}`],
      [damaged, texts[3]],
    ]) {
      assert.ok(fs.existsSync(`${file}.zst`));
      assert.equal(fs.readFileSync(file, "utf8"), text);
    }
    assert.deepEqual(
      rows(report)
        .map((row) => String(row.action))
        .toSorted((a, b) => a.localeCompare(b)),
      ["both-kept", "both-kept", "finished", "old-packed-removed"],
    );
    assert.equal(report.failures.length, 2, "both that stay are told, every night");
    assert.equal((await box.night()).failures.length, 2);
    const said: string[] = [];
    mock.method(process.stderr, "write", (line: string) => said.push(line) > 0);
    await openConversation(uuid(3), () => [other]);
    mock.restoreAll();
    assert.match(said.join(""), /two different states of one conversation; the plain one counts/);
    await box.night();
    assert.ok(isPacked(grown));
    assert.equal((await readConversationFile(grown))?.bytes.toString(), `${texts[1]}and went on\n`);
  });
});

test("killed at any moment, again and again: every conversation is whole all the time, and the end is clean", async () => {
  await withBox(async (box) => {
    const count = 60;
    const texts = new Map<string, string>();
    for (let n = 1; n <= count; n += 1) {
      box.session(n);
      const text = body(n).repeat(8);
      texts.set(n % 2 ? box.claude(n, { body: text }) : box.codex(n), text);
    }
    const module = new URL("../src/session/packed/nightly-pack.js", import.meta.url).href;
    const script = `const { packOldConversations } = await import(${JSON.stringify(module)}); process.stdout.write("go");
      await packOldConversations({ folders: ${JSON.stringify({ hotDir: box.hot, archiveDir: box.archive })}, apply: true });`;
    let killed = 0;
    for (let round = 0; round < 12; round += 1) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...process.env },
      });
      const ended = new Promise((resolve) => child.once("exit", resolve));
      await Promise.race([new Promise((resolve) => child.stdout.once("data", resolve)), ended]);
      await new Promise((resolve) => setTimeout(resolve, 30 + round * 17));
      killed += child.kill("SIGKILL") ? 1 : 0;
      await ended;
      for (const [file, text] of texts) {
        const found = await readConversationFile(file);
        assert.ok(found?.bytes.toString().endsWith(text) || file.includes("rollout-"), file);
        assert.ok(found && found.bytes.length > 0, file);
      }
    }
    assert.ok(killed >= 6, `only ${killed} nights were really cut off`);
    const last = await box.night();
    assert.deepEqual([last.outcome, last.failures], ["applied", []]);
    assert.ok([...texts.keys()].every(isPacked));
    const listed = new Set<unknown>();
    const lists = path.join(box.home, ".acpx/conversations-packed/lists");
    for (const name of fs.readdirSync(lists)) {
      for (const line of fs
        .readFileSync(path.join(lists, name), "utf8")
        .split("\n")
        .filter(Boolean)) {
        const row = JSON.parse(line) as { path: string; sha256: string };
        const now = await readConversationFile(row.path);
        assert.equal(now && sha256Hex(now.bytes), row.sha256);
        listed.add(row.path);
      }
    }
    assert.equal(listed.size, count, "every packed file stands in a list");
  });
});

// ─── a session wrongly taken for closed ────────────────────────────────────────────────────────────
// Every agent can write a record's `closed` and remove a lease. The worst that may follow is a conversation
// that is packed and unpacked again. In these rows the record says closed, there is no lease, and somebody
// writes all the same, without lock or stamp.

const LATE = Date.now();
const late = (n: number): string =>
  `${JSON.stringify({ type: "user", uuid: `late-${n}`, timestamp: new Date(LATE + n).toISOString(), message: { content: `late ${n}` } })}\n`;

test("written to, by path or through an open file, between the last comparison and the move: it stays plain", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const open = fs.openSync(plain, "a");
    const real = fsp.rename;
    mock.method(fsp, "rename", (async (from: string, to: string) => {
      if (to.endsWith(".aside")) {
        fs.writeSync(open, late(1));
        fs.appendFileSync(plain, late(2));
      }
      await real(from, to);
    }) as typeof fsp.rename);
    const report = await box.night();
    fs.closeSync(open);
    assert.equal(report.leftOut["changed meanwhile"], 1);
    assert.equal(fs.readFileSync(plain, "utf8"), `${body(1)}${late(1)}${late(2)}`);
    assert.deepEqual(fs.readdirSync(path.dirname(plain)), [path.basename(plain)]);
  });
});

test("written to through an open file after the move: the next night puts the original back, line included", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const untouched = closed(box, 2);
    const open = fs.openSync(plain, "a");
    assert.equal((await box.night()).packed.files, 2);
    fs.writeSync(open, late(1));
    fs.closeSync(open);
    assert.equal((await box.night()).removed.files, 0, "not before a day has passed");
    aDayLater(box);
    const report = await box.night();
    assert.deepEqual([report.removed.files, report.failures], [1, []]);
    assert.ok(isPlain(plain) && isPacked(untouched));
    assert.equal(fs.readFileSync(plain, "utf8"), body(1) + late(1));
    assert.deepEqual(aDayLater(box), []);
  });
});

test("written to by path after the move: the next start, any reader and the next night join both parts", async () => {
  await withBox(async (box) => {
    const [started, nightly] = [closed(box, 1), closed(box, 2)];
    await box.night();
    for (const [index, plain] of [started, nightly].entries()) {
      fs.appendFileSync(plain, late(1));
      const read = await readConversationFile(plain);
      assert.equal(read?.bytes.toString(), body(index + 1) + late(1));
    }
    await openConversation(uuid(1), () => [started]);
    assert.equal(fs.readFileSync(started, "utf8"), body(1) + late(1));
    fs.appendFileSync(started, late(2));

    const old = new Date(Date.now() - 9 * DAY);
    fs.utimesSync(nightly, old, old);
    assert.ok(rows(await box.night()).some((row) => row.action === "joined"));
    assert.equal(fs.readFileSync(nightly, "utf8"), body(2) + late(1));
    aDayLater(box);
    const report = await box.night();
    assert.deepEqual(report.failures, []);
    assert.deepEqual(aDayLater(box), [], "every original went, its bytes are in the conversation");
    assert.equal(fs.readFileSync(started, "utf8"), body(1) + late(1) + late(2));
  });
});

test("an original set aside whose lines nothing else has stays, and the night says so", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const open = fs.openSync(plain, "a");
    await box.night();
    await openConversation(uuid(1), () => [plain]);
    fs.writeSync(open, late(1)); // into the old file, while the unpacked one is in use
    fs.closeSync(open);
    const [aside] = aDayLater(box);
    const report = await box.night();
    assert.equal(report.failures.length, 1);
    assert.match(report.failures[0].error, /holds lines the conversation does not have/);
    assert.equal(fs.readFileSync(aside, "utf8"), body(1) + late(1));
  });
});

test("a writer at work all through several nights loses no line", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const old = `new Date(Date.now() - ${30 * DAY})`; // the writer hides its own traces: the file looks idle
    const script = `const fs = require("fs"); let n = 0; const f = ${JSON.stringify(plain)};
      const say = () => { const line = JSON.stringify({ type: "user", uuid: "w" + n, timestamp: new Date().toISOString(), message: { content: "line " + n++ } }) + "\\n";
        fs.appendFileSync(f, line); try { fs.utimesSync(f, ${old}, ${old}); } catch {} };
      const go = () => { say(); setTimeout(go, Math.random() * 120); }; go(); process.on("SIGTERM", () => { process.stdout.write(String(n)); process.exit(0); });`;
    const writer = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let said = "";
    writer.stdout.on("data", (chunk: Buffer) => {
      said += chunk.toString();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    let touched = 0;
    for (let round = 0; round < 300 && touched < 12; round += 1) {
      const report = await box.night();
      touched += report.packed.files + rows(report).filter((row) => row.action === "joined").length;
      for (const { error } of report.failures) {
        assert.match(error, /holds lines the conversation does not have/);
      }
      aDayLater(box);
    }
    const gone = new Promise((resolve) => writer.once("close", resolve));
    writer.kill("SIGTERM");
    await gone;
    await openConversation(uuid(1), () => [plain]);
    await box.night();
    const all = (await readConversationFile(plain))?.bytes.toString() ?? "";
    assert.ok(all.startsWith(body(1)));
    assert.ok(touched >= 12, `packed or joined only ${touched} times under the writer`);
    // A line that hit the old file in the very moment of a swap is in the original kept for a person.
    const kept = aDayLater(box).map((file) => fs.readFileSync(file, "utf8"));
    for (let n = 0; n < Number(said); n += 1) {
      const times = all.split(`"line ${n}"`).length - 1;
      const inKept = kept.some((text) => text.includes(`"line ${n}"`));
      assert.ok(times === 1 || (times === 0 && inKept), `line ${n} of ${said}: ${times} times`);
    }
  });
});

test("who can start it: not an agent's call, not from an agent pod", async () => {
  const classify = (args: string[]) => {
    const found = classifyArgv(["sessions", "archive", ...args], { builtInAgents: [] });
    assert.ok(found.kind === "classified");
    return found.controlPodOnly;
  };
  assert.equal(
    classify(["--compress", "--apply"]),
    true,
    "refused in an agent pod and by atrium's route",
  );
  await withBox(async (box) => {
    const plain = closed(box, 1);
    // `--ids` is the one form an agent's call may pass on: together with `--compress` it is refused.
    const args = ["sessions", "archive", "--ids", "x", "--compress", "--apply", "--json"];
    const got = spawnSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env },
    });
    assert.notEqual(got.status, 0);
    assert.match(got.stdout, /takes no --ids/);
    const pod = makePod("packer");
    const home = makeTestHome(box.home, "agent-pod", pod);
    const kit = { testHome: home, stateHome: home, saDir: makeServiceAccountDir(box.home) };
    const inPod = spawnSync(
      process.execPath,
      [CLI, "sessions", "archive", "--compress", "--apply", "--json"],
      { encoding: "utf8", env: { ...podEnv(pod, { ...kit, hostname: pod.name }), HOME: home } },
    );
    assert.notEqual(inPod.status, 0);
    assert.match(inPod.stdout + inPod.stderr, /control_pod_only/);
    assert.ok(isPlain(plain));
  });
});

// ─── the nights after ──────────────────────────────────────────────────────────────────────────────

test("reopened and moved to another account within a day: the original goes, whatever form and folder it is in now", async () => {
  await withBox(async (box) => {
    const move = async (n: number, cwd = CWD): Promise<string> => {
      const target = path.join(box.home, ".acpx/subscriptions/subB");
      const session = { cwd, acpSessionId: uuid(n), acpx: undefined };
      const moved = await ensureTranscriptAtConfigDir(session, target);
      assert.equal(moved.status, "ported");
      return moved.activePath;
    };
    const [plainNow, packedNow] = [closed(box, 1), closed(box, 2)];
    // An old spelling of a folder with a dot: the copy under the new account has the right one.
    const dotted = "/workspace/a.b";
    box.session(3, { cwd: dotted });
    const oldSpelling = legacyTranscriptJsonlPath(
      path.join(box.home, ".acpx/subscriptions/subA"),
      dotted,
      uuid(3),
    );
    put(oldSpelling, body(3), 30);
    assert.equal((await box.night()).packed.files, 3);

    const places = [await move(1), await move(2), await move(3, dotted)];
    fs.appendFileSync(places[0], late(1));
    fs.writeFileSync(`${places[1]}.zst`, encodeArchiveZst(fs.readFileSync(places[1])));
    fs.rmSync(places[1]);
    for (const old of [plainNow, packedNow, oldSpelling]) {
      fs.rmSync(old); // what acpx does when the owner exits
    }
    aDayLater(box);
    const report = await box.night();
    assert.deepEqual([report.removed.files, report.failures], [3, []]);
    assert.deepEqual(aDayLater(box), []);
    assert.equal(fs.readFileSync(places[0], "utf8"), body(1) + late(1));
  });
});

test("a line written into the original is not put back over a conversation that went on elsewhere", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const open = fs.openSync(plain, "a");
    await box.night();
    fs.writeSync(open, late(1));
    fs.closeSync(open);
    const elsewhere = box.claude(1, { sub: "subB", days: 0, body: body(1) + late(2) });
    aDayLater(box);
    const report = await box.night();
    assert.match(report.failures[0]?.error ?? "", /holds lines the conversation does not have/);
    assert.ok(!fs.existsSync(plain));
    assert.equal(fs.readFileSync(elsewhere, "utf8"), body(1) + late(2));
    assert.equal(aDayLater(box).length, 1);
  });
});

test("old cases of the clean-up are told every night, and never stop the packing", async () => {
  await withBox(async (box) => {
    const kept = Array.from({ length: 12 }, (_, n) => closed(box, 100 + n));
    const open = kept.map((plain) => fs.openSync(plain, "a"));
    await box.night();
    for (const [n, plain] of kept.entries()) {
      await openConversation(uuid(100 + n), () => [plain]);
      fs.writeSync(open[n], late(n));
      fs.closeSync(open[n]);
    }
    aDayLater(box);
    const [broken, good] = [closed(box, 1, { days: 40 }), closed(box, 2, { days: 30 })];
    const real = fsp.open;
    mock.method(fsp, "open", (async (file: string, flags: number, mode?: number) => {
      if (file.includes(`${uuid(1)}.jsonl.zst.`) && (flags & fs.constants.O_CREAT) !== 0) {
        throw new Error("this one file cannot be packed");
      }
      return await real(file, flags, mode);
    }) as never);
    const report = await box.night();
    assert.equal(report.failures.length, 13);
    assert.equal(report.ended, "done");
    assert.ok(isPlain(broken) && isPacked(good));
  });
});

test("Codex: what a fork builds on stays plain in every later night, also when a row does not name it", async () => {
  await withBox(async (box) => {
    const base = box.codex(1);
    const fork = box.codex(2, { base: uuid(1) });
    const child = box.codex(3, { parent: uuid(4) });
    box.codex(4);
    for (const n of [1, 2, 4]) {
      box.session(n);
    }
    await box.night();
    assert.ok(isPacked(fork) && isPacked(child));
    aDayLater(box);
    const second = await box.night();
    const removed = rows(second).filter((row) => row.action === "original-removed");
    assert.equal(removed.find((row) => row.path === fork)?.base, uuid(1));
    assert.equal(removed.find((row) => row.path === child)?.parent, uuid(4));
    const lists = path.join(box.home, ".acpx/conversations-packed/lists");
    for (const action of ["original-removed", "put-back", "aside-kept", "packed"]) {
      const row = JSON.stringify({ action, id: uuid(2), path: fork });
      fs.writeFileSync(path.join(lists, `9999-${action}.jsonl`), `${row}\n`);
    }
    for (let later = 3; later < 6; later += 1) {
      aDayLater(box);
      const report = await box.night();
      assert.ok(isPlain(base), `night ${later}`);
      assert.equal(report.leftOut["a fork builds on it"], 1);
    }
  });
});

test("a conversation deleted while its original is set aside: the file stays, told in its own words, no failure", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    await box.night();
    fs.rmSync(`${plain}.zst`); // atrium's deletion removes both forms and knows nothing of the original
    fs.rmSync(path.join(box.hot, "rec-1.json"));
    for (let later = 0; later < 2; later += 1) {
      const [aside] = aDayLater(box);
      const report = await box.night();
      assert.deepEqual([report.outcome, report.failures], ["applied", []]);
      assert.deepEqual(report.leftOut, { "set aside, and its conversation is gone": 1 });
      assert.equal(fs.readFileSync(aside, "utf8"), body(1));
    }
  });
});

test("only the new lines beside a packed form: always joined, whatever the clocks say; a whole state never", () => {
  const line = (uuid: string, at: number, more = {}): string =>
    `${JSON.stringify({ type: "user", uuid, timestamp: new Date(1_796_000_000_000 + at).toISOString(), ...more })}\n`;
  const mode = `${JSON.stringify({ type: "mode", mode: "normal" })}\n`; // Claude repeats it word for word
  const packed = mode + line("a", 0) + line("b", 1000) + mode + line("c", 2000);
  const join = (plain: string, old = packed): string =>
    joinForms(Buffer.from(plain), Buffer.from(old)).toString();
  const news: Array<[string, string]> = [
    ["later", line("d", 9000)],
    ["a clock behind", line("d", 500)],
    ["the same millisecond", line("d", 2000)],
    ["a repeated line without a time first", mode + line("d", 9000)],
    ["only lines without a time", mode + mode],
    ["a torn first line", `tamp":"x"}\n${line("d", 9000)}`],
    ["bytes that are no text", `${line("d", 9000)}\u00e4\u{1F600}\n`],
  ];
  for (const [name, plain] of news) {
    assert.equal(join(plain), packed + plain, name);
  }
  assert.equal(join(line("c", 2000) + line("d", 1)), packed + line("d", 1), "an old line first");
  assert.equal(join(line("d", 9) + line("b", 1000)), packed + line("d", 9), "an old line later");
  assert.equal(join(line("d", 9), packed.trimEnd()), packed + line("d", 9), "no glued line");
  assert.equal(join(""), packed);
  for (const [name, plain] of [
    ["shorter", mode + line("a", 0)],
    ["written anew", line("a", 0) + line("x", 9000)],
    ["its first line changed", line("a", 0, { more: 1 }) + line("b", 1000)],
  ]) {
    assert.equal(join(plain), "different", name);
  }
  assert.equal(join(packed + line("d", 9)), "plain");
  // Codex: no uuid, every line has a time.
  const codex = (n: number): string => `{"timestamp":"2026-12-01T00:00:0${n}.000Z","type":"x"}\n`;
  assert.equal(join(codex(3), codex(1) + codex(5)), codex(1) + codex(5) + codex(3));
  assert.equal(join(codex(1) + codex(9), codex(1) + codex(5)), "different");
});

test("the packed file is damaged while the original is still set aside: a start or the next night puts it back", async () => {
  await withBox(async (box) => {
    const [started, nightly, forged, codex] = [
      closed(box, 1),
      closed(box, 2),
      closed(box, 3),
      box.codex(4),
    ];
    box.session(4);
    const codexText = fs.readFileSync(codex, "utf8");
    assert.equal((await box.night()).packed.files, 4);
    for (const file of [started, nightly, forged, codex]) {
      fs.truncateSync(`${file}.zst`, 100);
    }
    await openConversation(uuid(1), () => [started]);
    assert.ok(isPlain(started));
    assert.equal(fs.readFileSync(started, "utf8"), body(1));

    const asides = aDayLater(box);
    assert.equal(asides.length, 3);
    const changed = asides.find((file) => file.startsWith(forged)) ?? "";
    fs.writeFileSync(changed, body(3).replace("word 3 7", "word X 7"));
    await assert.rejects(
      openConversation(uuid(3), () => [forged]),
      { detailCode: "PACKED_CONVERSATION_DAMAGED" },
    );
    const report = await box.night();
    assert.ok(isPlain(nightly) && isPlain(codex));
    assert.equal(fs.readFileSync(nightly, "utf8"), body(2));
    assert.equal(fs.readFileSync(codex, "utf8"), codexText);
    assert.equal(rows(report).filter((row) => row.action === "put-back").length, 2);
    assert.equal(
      report.failures.length,
      1,
      "an original that is not the listed one proves nothing",
    );
    assert.ok(fs.existsSync(changed) && fs.existsSync(`${forged}.zst`));
  });
});

test("limits: bytes, time, off, no room, and one that cannot be read packs nothing", async () => {
  await withBox(async (box) => {
    const files = [1, 2, 3].map((n) => closed(box, n, { days: 30 + n }));
    const { size } = fs.statSync(files[0]);
    box.limit({ maxGiB: 0 });
    assert.equal((await box.night()).ended, "packing is off");
    assert.ok(files.every(isPlain));
    box.limit({ maxGiB: "much" });
    const unreadable = await box.night();
    assert.deepEqual([unreadable.outcome, unreadable.packed.files], ["failed", 0]);
    assert.match(unreadable.error ?? "", /limit\.json needs/);
    box.limit({ maxGiB: 1, maxMinutes: 0 });
    assert.equal((await box.night()).ended, "time");
    box.limit({ maxGiB: 1 });
    const full = await box.night({ free: 1000 });
    assert.deepEqual([full.packed.files, full.leftOut], [0, { "no room for the packed file": 3 }]);
    assert.ok(files.every(isPlain));
    box.limit({ maxGiB: (size * 1.5) / 2 ** 30 });
    const small = await box.night();
    assert.deepEqual([small.ended, small.packed.files], ["bytes", 1]);
    assert.ok(isPacked(files[2]), "the oldest first");
  });
});

test("two switches: maxGiB 0 still cleans up after earlier nights, off touches nothing at all", async () => {
  await withBox(async (box) => {
    closed(box, 1);
    await box.night();
    aDayLater(box);
    const fresh = closed(box, 2);
    const everything = () =>
      (fs.readdirSync(box.home, { recursive: true }) as string[]).toSorted().join("\n");
    box.limit({ off: true });
    const before = everything();
    const off = await box.night();
    assert.deepEqual([off.outcome, off.eligible.claude.files, off.list], ["off", 0, undefined]);
    assert.equal(everything(), before);
    for (const unclear of [{ off: "yes" }, { off: false }, { off: true, maxGiB: 5 }]) {
      box.limit(unclear);
      const { outcome } = await box.night();
      assert.equal(outcome, unclear.off === true ? "off" : "failed");
    }
    assert.equal(everything(), before);

    box.limit({ maxGiB: 0 });
    const zero = await box.night();
    assert.deepEqual([zero.removed.files, zero.packed.files, zero.failures], [1, 0, []]);
    assert.ok(isPlain(fresh));
  });
});

test("too late for the search: no search, a report at once; too late after it: nothing is begun", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const night = async (uptimes: number[]): Promise<PackReport> =>
      await packOldConversations({
        folders: { hotDir: box.hot, archiveDir: box.archive },
        apply: true,
        uptimeS: () => (uptimes.length > 1 ? (uptimes.shift() ?? 0) : uptimes[0]),
      });
    const late = await night([20 * 60]);
    assert.deepEqual(
      [late.outcome, late.ended, late.eligible.claude.files],
      ["applied", "time", 0],
    );
    const during = await night([60, 25 * 60]);
    assert.deepEqual([during.ended, during.eligible.claude.files], ["time", 1]);
    assert.ok(isPlain(plain));
    assert.equal((await night([60])).packed.files, 1);
  });
});

test("a conversation above 128 MiB is left alone, unread", async () => {
  await withBox(async (box) => {
    const [big, fits] = [closed(box, 1), closed(box, 2)];
    const at = fs.statSync(big).mtime;
    fs.truncateSync(big, 128 * 2 ** 20 + 1);
    fs.utimesSync(big, at, at);
    const report = await box.night();
    assert.deepEqual([report.leftOut, report.packed.files], [{ "too big": 1 }, 1]);
    assert.ok(isPlain(big) && isPacked(fits));
  });
});

test("the way back leaves nothing twice: unpack settles the originals set aside, and counts them for the room", async () => {
  await withBox(async (box) => {
    const [one, two, written, reopened] = [1, 2, 3, 4].map((n) => closed(box, n));
    const open = fs.openSync(written, "a");
    await box.night();
    await openConversation(uuid(4), () => [reopened]);
    const asides = () =>
      (fs.readdirSync(box.home, { recursive: true }) as string[]).filter((name) =>
        name.endsWith(".aside"),
      );
    assert.equal(asides().length, 4);
    const unpack = async (sessionId: string | undefined, free: number) => {
      const said: Array<{ path: string; status: string; error?: string }> = [];
      const code = await unpackConversations({
        sessionId,
        all: sessionId === undefined,
        json: true,
        freeBytes: async () => free,
        print: (line) => said.push(JSON.parse(line) as (typeof said)[number]),
      });
      return { code, statuses: said.map(({ status }) => status) };
    };
    // The original itself goes back: same file, no room needed, and who holds it open writes on into it.
    const ino = fs.statSync(
      path.join(box.home, asides().find((n) => n.includes(uuid(1))) ?? ""),
    ).ino;
    const single = await unpack(uuid(1), 2 ** 30);
    assert.deepEqual(single, { code: 0, statuses: ["unpacked"] });
    assert.equal(fs.statSync(one).ino, ino);
    fs.writeSync(open, late(1));
    const all = await unpack(undefined, 2 ** 30);
    assert.deepEqual(all, { code: 0, statuses: ["unpacked", "unpacked", "original-kept"] });
    fs.writeSync(open, late(2));
    fs.closeSync(open);
    assert.ok([two, written, reopened].every(isPlain));
    assert.equal(fs.readFileSync(written, "utf8"), body(3) + late(1) + late(2));
    assert.equal(asides().length, 1, "the reopened one keeps its original until it is a day old");
    aDayLater(box);
    assert.deepEqual(await unpack(uuid(4), 2 ** 30), { code: 0, statuses: ["original-removed"] });
    assert.deepEqual(asides(), []);
    for (const [n, file] of [one, two].entries()) {
      assert.equal(fs.readFileSync(file, "utf8"), body(n + 1));
    }
  });
});

test("unpack: an original that no longer begins with what was packed is not put back", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    await box.night();
    const [aside] = aDayLater(box);
    fs.writeFileSync(aside, `other${body(1)}`);
    const said: string[] = [];
    const code = await unpackConversations({
      sessionId: uuid(1),
      all: false,
      json: false,
      freeBytes: async () => 2 ** 40,
      print: (line) => said.push(line),
    });
    assert.equal(code, 1);
    assert.match(
      said.join(""),
      /^unpacked [\s\S]*^failed .*holds lines the conversation does not have/m,
    );
    assert.equal(fs.readFileSync(plain, "utf8"), body(1));
    assert.ok(fs.existsSync(aside));
  });
});

test("a dry run looks and changes nothing; leftovers and old stamps go with a real night", async () => {
  await withBox(async (box) => {
    box.session(1);
    const plain = box.claude(1);
    await stampConversationOpened(uuid(77));
    await stampConversationOpened(uuid(78));
    const stamps = path.join(box.home, ".acpx/conversations-opened");
    for (const name of fs.readdirSync(stamps)) {
      if (fs.readFileSync(path.join(stamps, name), "utf8").trim() === uuid(77)) {
        const old = new Date(Date.now() - 8 * DAY);
        fs.utimesSync(path.join(stamps, name), old, old);
      }
    }
    const everything = () =>
      (fs.readdirSync(box.home, { recursive: true }) as string[]).toSorted().join("\n");
    const before = everything();
    const look = await box.night({ apply: false });
    assert.deepEqual([look.outcome, look.eligible.claude.files], ["dry-run", 1]);
    assert.equal(everything(), before);
    assert.ok(isPlain(plain));
    await box.night();
    assert.equal(await conversationOpenedAtMs(uuid(77)), undefined);
    assert.ok(await conversationOpenedAtMs(uuid(78)));
  });
});

test("a killed unpacking's large leftover goes after an hour, never the last form of a conversation", async () => {
  await withBox(async (box) => {
    const plain = closed(box, 1);
    const name = (n: number) => `${box.claude(n)}.4711.${uuid(900 + n)}.tmp`;
    const own = name(1);
    const lonely = name(2);
    const foreign = `${plain}.backup.tmp`;
    for (const file of [own, lonely, foreign]) {
      put(file, "x".repeat(9_000), 30); // it carries the conversation's old time: its age is not its mtime
    }
    fs.rmSync(box.claude(2));
    const later = (ms: number) => ({ now: () => Date.now() + ms });
    const night = async (ms: number) =>
      await packOldConversations({
        folders: { hotDir: box.hot, archiveDir: box.archive },
        apply: true,
        ...later(ms),
      });
    await night(50 * 60_000);
    assert.ok(fs.existsSync(own), "somebody may still be writing it");
    const report = await night(61 * 60_000);
    assert.ok(!fs.existsSync(own));
    assert.ok(fs.existsSync(foreign), "not a name of ours");
    assert.ok(fs.existsSync(lonely));
    assert.equal(report.leftOut["a leftover, and its conversation is gone"], 1);
    assert.deepEqual(report.failures, []);
  });
});

test("the packed file's time is the original's or a hair earlier, never later", async () => {
  await withBox(async (box) => {
    const nanos = ["000000000", "000000001", "123456789", "499999999", "999999999"];
    const files = Array.from({ length: 30 }, (_, n) => {
      const plain = closed(box, n);
      const nano = nanos[n] ?? String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
      spawnSync("touch", ["-d", `2026-11-01T10:00:00.${nano}Z`, plain]);
      return { plain, at: fs.statSync(plain, { bigint: true }).mtimeNs };
    });
    await box.night();
    for (const { plain, at } of files) {
      const late = fs.statSync(`${plain}.zst`, { bigint: true }).mtimeNs - at;
      assert.ok(late <= 0n && late > -2_000n, `${late} ns`);
    }
  });
});

test("`sessions archive --compress --apply` packs as its last step, whatever the archive says", async () => {
  await withBox(async (box) => {
    box.session(1);
    const plain = box.claude(1);
    const run = (args: string[]) =>
      spawnSync(process.execPath, [CLI, "sessions", "archive", "--compress", ...args, "--json"], {
        encoding: "utf8",
        env: { ...process.env },
      });
    const dry = JSON.parse(run(["--dry-run"]).stdout) as { packing: PackReport };
    assert.deepEqual([dry.packing.outcome, dry.packing.eligible.claude.files], ["dry-run", 1]);
    const real = JSON.parse(run(["--apply"]).stdout) as { outcome: string; packing: PackReport };
    assert.equal(real.outcome, "compression-not-initialized");
    assert.deepEqual([real.packing.outcome, real.packing.packed.files], ["applied", 1]);
    assert.ok(isPacked(plain));
  });
});
