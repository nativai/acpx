import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { packOldConversations, type PackReport } from "../src/session/packed/nightly-pack.js";
import { removeTempHomeSync } from "./temp-home.js";

// Independent tester's rows for the nightly packer (brick 234fb6c8, VERIFICATION-2.md). Made-up
// conversations, own HOME; between two nights every original set aside grows a day older.

const DAY = 86_400_000;
const CWD = "/workspace";
const uuid = (n: number): string => `0a1b2c3d-1111-4222-8333-${String(n).padStart(12, "0")}`;
const line = (word: string, at: string): string =>
  `${JSON.stringify({ type: "user", timestamp: at, message: { content: `${word} `.repeat(12) } })}\n`;
const text = (n: number): string => line(`word ${n}`, "2026-11-01T10:00:00.000Z").repeat(60);

type Rig = {
  home: string;
  claude: (n: number, sub?: string) => string;
  codex: (n: number, base?: string) => string;
  limit: (raw: string) => void;
  night: () => Promise<PackReport>;
};

async function withRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-nightly-te-"));
  const saved = { HOME: process.env.HOME, ACPX_STATE_HOME: process.env.ACPX_STATE_HOME };
  process.env.HOME = home;
  delete process.env.ACPX_STATE_HOME;
  const subs = path.join(home, ".acpx", "subscriptions");
  const hot = path.join(home, ".acpx", "sessions");
  const archive = path.join(home, ".acpx", "sessions-archive");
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
  const old = (file: string, body: string, n: number): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const at = new Date(Date.now() - 30 * DAY);
    fs.utimesSync(file, at, at);
    fs.writeFileSync(
      path.join(hot, `rec-${n}.json`),
      JSON.stringify({
        acpx_record_id: `rec-${n}`,
        acp_session_id: uuid(n),
        cwd: CWD,
        closed: true,
      }),
    );
    return file;
  };
  const state = path.join(home, ".acpx", "conversations-packed");
  try {
    await run({
      home,
      claude: (n, sub = "subA") =>
        old(transcriptJsonlPath(path.join(subs, sub), CWD, uuid(n)), text(n), n),
      codex: (n, base) => {
        const payload = { id: uuid(n), ...(base ? { history_base: { thread_id: base } } : {}) };
        const name = `rollout-2026-12-01T00-00-00-${uuid(n)}.jsonl`;
        const file = path.join(home, ".acpx/codex/sessions/2026/12/01", name);
        return old(file, `${JSON.stringify({ type: "session_meta", payload })}\n${text(n)}`, n);
      },
      limit: (raw) => {
        fs.mkdirSync(state, { recursive: true });
        fs.writeFileSync(path.join(state, "limit.json"), raw);
      },
      night: async () => {
        dayLater(home);
        return await packOldConversations({
          folders: { hotDir: hot, archiveDir: archive },
          apply: true,
        });
      },
    });
  } finally {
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

function asides(home: string): string[] {
  return (fs.readdirSync(home, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".aside"))
    .map((name) => path.join(home, name));
}

function dayLater(home: string): void {
  for (const file of asides(home)) {
    fs.renameSync(
      file,
      file.replace(/\.jsonl\.(\d+)\./, (_, at) => `.jsonl.${Number(at) - DAY}.`),
    );
  }
}

const isPacked = (plain: string): boolean => !fs.existsSync(plain) && fs.existsSync(`${plain}.zst`);

test("TE D1: what a Codex fork builds on stays plain in every later night, not only in the second", async () => {
  await withRig(async (rig) => {
    const base = rig.codex(1);
    const fork = rig.codex(2, uuid(1));
    for (let night = 1; night <= 4; night += 1) {
      const report = await rig.night();
      assert.equal(report.leftOut["a fork builds on it"], 1, `night ${night}`);
      assert.ok(isPacked(fork) && fs.existsSync(base), `night ${night}`);
    }
  });
});

test("TE D2: moved to another account after the packing: its original goes, and no night fails", async () => {
  await withRig(async (rig) => {
    const plain = rig.claude(1);
    await rig.night();
    assert.ok(isPacked(plain) && asides(rig.home).length === 1, "control: packed");
    // Reopened, moved to subB, one more turn; acpx then removes the copy the session left behind.
    const moved = plain.replace("subA", "subB");
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.writeFileSync(moved, text(1) + line("later", new Date().toISOString()));
    fs.rmSync(`${plain}.zst`);
    const report = await rig.night();
    assert.deepEqual(report.failures, []);
    assert.deepEqual(asides(rig.home), []);
  });
});

// The tester's row wanted the original gone. Tier-1, 2026-12-29: the packer never removes a last copy; atrium
// removes the original together with the thread (acpx-ui `pack-nightly`), and this is the net below it.
test("TE D3: a conversation deleted on purpose: its original stays, and no night fails", async () => {
  await withRig(async (rig) => {
    const plain = rig.claude(1);
    await rig.night();
    // What atrium's DELETE of a by-the-way thread removes: the record and both forms.
    fs.rmSync(`${plain}.zst`);
    fs.rmSync(path.join(rig.home, ".acpx/sessions/rec-1.json"));
    const report = await rig.night();
    assert.deepEqual(report.failures, []);
    assert.equal(asides(rig.home).length, 1);
    assert.equal(report.leftOut["set aside, and its conversation is gone"], 1);
  });
});

test("TE D4: switched off with maxGiB 0: the originals already set aside still go", async () => {
  await withRig(async (rig) => {
    rig.claude(1);
    await rig.night();
    assert.equal(asides(rig.home).length, 1, "control");
    rig.limit('{"maxGiB": 0}');
    assert.equal((await rig.night()).packed.files, 0);
    assert.deepEqual(asides(rig.home), []);
  });
});

test("TE: kept originals never end the packing", async () => {
  await withRig(async (rig) => {
    const lost = Array.from({ length: 12 }, (_, n) => rig.claude(100 + n));
    await rig.night();
    for (const plain of lost) {
      fs.writeFileSync(plain, line("another state", "2026-10-01T10:00:00.000Z").repeat(60));
      fs.rmSync(`${plain}.zst`);
    }
    const next = [1, 2, 3].map((n) => rig.claude(n));
    fs.mkdirSync(`${next[0]}.zst`); // one ordinary failure
    const report = await rig.night();
    assert.equal(report.failures.length >= 12, true, "control: they are reported");
    assert.notEqual(report.ended, "too many failures");
    assert.ok(next.slice(1).every(isPacked));
  });
});

test("TE: a limit that is no limit packs nothing and says so; a good one packs", async () => {
  await withRig(async (rig) => {
    const plain = rig.claude(1);
    const bad = ["", "{", "5", "null", "[]", '{"maxGiB":"5"}', '{"maxGiB":-1}', '{"maxGib":5}'];
    bad.push('{"maxGiB":1e999}', '{"maxGiB":5,"maxMinutes":null}');
    for (const raw of bad) {
      rig.limit(raw);
      const report = await rig.night();
      assert.deepEqual([report.outcome, report.packed.files], ["failed", 0], raw);
      assert.ok(report.error, raw);
      assert.ok(fs.existsSync(plain), raw);
    }
    rig.limit('{"maxGiB":1e300}');
    assert.equal((await rig.night()).packed.files, 1);
  });
});
