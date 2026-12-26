import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  createdRecordIds,
  type Fixture,
  makeBox,
  makeTarget,
  operations,
  readRecord,
  recordPath,
  type Run,
  runCli,
  sessionsDir,
} from "./umq-rig.js";

// Brick 5d9051df — the independent tester's rows for `sessions copy --compact`: what `fork-compact-turn.test.ts`
// leaves open. Real CLI, real queue owner, mock agent; the record carries the planned compaction already.

type Rig = { f: Fixture; id: string; release: string };
type AcpxFields = { fork_compaction?: { keep: string; due?: true } };

const SOURCE = "50c0de00-0000-4000-8000-000000000001";

async function forkRig(keep: string, due = false): Promise<Rig> {
  const f = makeBox({ requestMib: 4000, withMockExtraArgs: ["--claude-agent-acp"] });
  const release = path.join(f.root, "release");
  const id = await makeTarget(f);
  const raw = readRecord(f, id) as { acpx?: AcpxFields };
  const compaction = { keep: keep.replace("@HOLD@", `[hold:${release}]`) };
  const acpx = { ...raw.acpx, fork_compaction: due ? { ...compaction, due: true } : compaction };
  const record = { ...raw, forked_from_session_id: SOURCE, kind: "session", acpx };
  fs.writeFileSync(recordPath(f, id), JSON.stringify(record));
  return { f, id, release };
}

const cli = (rig: Rig, args: string[]): Promise<Run> =>
  runCli(
    ["--agent", rig.f.agent, "--cwd", path.join(rig.f.root, "work"), "--approve-all", ...args],
    rig.f.env,
    rig.f.root,
  );
const ask = (rig: Rig, text: string, extra: string[] = []): Promise<Run> =>
  cli(rig, ["prompt", "--session-id", rig.id, ...extra, text]);
const order = (rig: Rig): string[] =>
  operations(rig.f)
    .filter((op) => op.method === "session/prompt")
    .map((op) => (String(op.text).startsWith("/compact ") ? "/compact" : String(op.text)));
const pending = (rig: Rig): AcpxFields["fork_compaction"] =>
  (readRecord(rig.f, rig.id).acpx as AcpxFields).fork_compaction;
const compactions = (rig: Rig): number => order(rig).filter((text) => text === "/compact").length;

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function withFork(
  body: (rig: Rig) => Promise<void>,
  keep = "k @HOLD@",
  due = false,
): Promise<void> {
  const rig = await forkRig(keep, due);
  try {
    await body(rig);
  } finally {
    fs.writeFileSync(rig.release, "");
    await cli(rig, ["sessions", "close", "--session-id", rig.id]).catch(() => undefined);
    fs.rmSync(rig.f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** The `done` marks of one message: exactly one = answered, and not twice. */
const doneMarks = (rig: Rig, messageId: string): number =>
  fs
    .readFileSync(path.join(sessionsDir(rig.f), `${rig.id}.stream.ndjson`), "utf8")
    .split("\n")
    .filter(
      (line) =>
        line.includes('"acpx/delivery"') &&
        line.includes(messageId) &&
        line.includes('"phase":"done"'),
    ).length;

test("close --after-turn during the first turn: the fork closes and does not compact", async () => {
  await withFork(async (rig) => {
    const first = ask(rig, "sleep 2500");
    await until("the first turn", () => order(rig).length === 1);
    const closing = await cli(rig, ["sessions", "close", "--after-turn", "--session-id", rig.id]);
    assert.equal(closing.code, 0, closing.stderr);
    await first;
    await until("the close", () => readRecord(rig.f, rig.id).closed === true);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.deepEqual(order(rig), ["sleep 2500"]);
  });
});

test("messages sent during the first turn and during the compaction, and a Stop of it: each answered once, one compaction", async () => {
  await withFork(async (rig) => {
    const ids = { early: randomUUID(), late: randomUUID() };
    // Ends with `end_turn` when the next prompt arrives, as the real adapter's does (measured 2026-12-26).
    const first = ask(rig, "hold-for-injection");
    await until("the first turn", () => order(rig).length === 1);
    const early = await ask(rig, "echo early", ["--no-wait", "--message-id", ids.early]);
    assert.equal(early.code, 0, early.stderr);
    await first;
    await until("the compaction to be running", () => fs.existsSync(`${rig.release}.holding`));
    const late = await ask(rig, "echo late", ["--no-wait", "--message-id", ids.late]);
    assert.equal(late.code, 0, late.stderr);
    assert.equal((await cli(rig, ["cancel", "--session-id", rig.id])).code, 0);
    await until("both answers", () =>
      [ids.early, ids.late].every((id) => doneMarks(rig, id) === 1),
    );
    assert.equal((await ask(rig, "echo end")).code, 0);
    for (const text of ["echo early", "echo late", "echo end"]) {
      // Waiting messages may travel in one prompt, so count the words, not the prompts.
      assert.equal(order(rig).join("\n").split(text).length - 1, 1, text);
    }
    assert.equal(compactions(rig), 1);
    const at = (text: string) => order(rig).findIndex((sent) => sent.includes(text));
    assert.ok(at("echo early") < at("/compact") && at("/compact") < at("echo late"));
    assert.equal(pending(rig), undefined);
  });
});

test("a compaction whose turn fails: the fork answers, and there is no second try", async () => {
  await withFork(async (rig) => {
    assert.equal((await ask(rig, "echo first")).code, 0);
    await until("the compaction", () => compactions(rig) === 1);
    for (const text of ["echo a", "echo b"]) {
      const run = await ask(rig, text);
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, new RegExp(text.slice(5), "u"));
    }
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo a", "echo b"]);
    assert.equal(pending(rig), undefined);
  }, "k [reject]");
});

test("settings changed all the while: the plan is neither lost nor brought back", async () => {
  await withFork(async (rig) => {
    const state = { stop: false };
    let changes = 0;
    const writer = (async () => {
      while (!state.stop) {
        const model = changes % 2 === 0 ? "fast-model" : "default-model";
        const run = await cli(rig, ["set", "model", model, "--session-id", rig.id]);
        assert.equal(run.code, 0, run.stderr);
        changes += 1;
      }
    })();
    assert.equal((await ask(rig, "sleep 1500")).code, 0);
    await until("the compaction to be running", () => fs.existsSync(`${rig.release}.holding`));
    const during = changes;
    await until("a change during the compaction", () => changes >= during + 2);
    fs.writeFileSync(rig.release, "");
    assert.equal((await ask(rig, "echo a")).code, 0);
    state.stop = true;
    await writer;
    assert.equal((await ask(rig, "echo b")).code, 0);
    assert.deepEqual(order(rig), ["sleep 1500", "/compact", "echo a", "echo b"]);
    assert.equal(pending(rig), undefined);
  });
});

test("the seat handed over while the plan is pending: the successor neither has it nor compacts", async () => {
  await withFork(
    async (rig) => {
      const before = new Set(createdRecordIds(rig.f));
      const made = await cli(rig, ["sessions", "new", "--from", rig.id]);
      assert.equal(made.code, 0, made.stderr);
      const successor = createdRecordIds(rig.f).find((id) => !before.has(id));
      assert.ok(successor);
      const next: Rig = { ...rig, id: successor };
      assert.equal(readRecord(rig.f, successor).seat_id, readRecord(rig.f, rig.id).seat_id);
      assert.equal(pending(next), undefined);
      assert.equal((await ask(next, "echo one")).code, 0);
      assert.equal((await ask(next, "echo two")).code, 0);
      assert.deepEqual(order(rig), ["echo one", "echo two"]);
      await cli(next, ["sessions", "close", "--session-id", successor]);
    },
    "k",
    true,
  );
});

test("a by-the-way and a template spawn of a fork with a pending plan do not carry it", async () => {
  const box = makeBox({ requestMib: 4000 }); // harness-blind: a Claude copy would need a transcript
  const plain: Rig = { f: box, id: await makeTarget(box), release: path.join(box.root, "r") };
  try {
    assert.equal((await ask(plain, "echo warm")).code, 0);
    await cli(plain, ["sessions", "close", "--session-id", plain.id]);
    const raw = readRecord(box, plain.id) as { acpx?: AcpxFields };
    raw.acpx = { ...raw.acpx, fork_compaction: { keep: "k", due: true } };
    fs.writeFileSync(recordPath(box, plain.id), JSON.stringify(raw));
    const spawn = async (args: string[]): Promise<void> => {
      const before = new Set(createdRecordIds(box));
      const run = await cli(plain, args);
      assert.equal(run.code, 0, run.stderr);
      const made = createdRecordIds(box).find((id) => !before.has(id));
      assert.ok(made, args.join(" "));
      assert.doesNotMatch(fs.readFileSync(recordPath(box, made), "utf8"), /fork_compaction/u);
      await cli(plain, ["sessions", "close", "--session-id", made]);
    };
    const from = ["--parent-id", plain.id, "--from", plain.id];
    await spawn(["sessions", "copy", "--ephemeral", ...from]);
    const template = { ...readRecord(box, plain.id), template: { enabled: true } };
    fs.writeFileSync(recordPath(box, plain.id), JSON.stringify(template));
    fs.rmSync(path.join(sessionsDir(box), "index.json"), { force: true });
    await spawn(["sessions", "new", "--from-template", plain.id]);
    assert.match(fs.readFileSync(recordPath(box, plain.id), "utf8"), /fork_compaction/u);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
