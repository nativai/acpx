import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloneSessionAcpxState } from "../src/session/conversation-model.js";
import {
  type ForkCompactionState,
  markForkCompactionDue,
  parseForkCompaction,
} from "../src/session/fork-compaction.js";
import type { SessionRecord } from "../src/types.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";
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

// Brick 5d9051df — `sessions copy --compact`: the turn a fork gives itself. The rows run the real CLI and a real
// queue owner against the mock agent, which logs every prompt it is sent. How the text gets onto the record is
// `test/fork-compact-create.test.ts`; here a record carries it already.

const SOURCE = "50c0de00-0000-4000-8000-000000000001";
const KEEP = "/facts first: \"a\", 'b' and `c`\n\n- line two $HOME\n- line three";

type Rig = { f: Fixture; id: string; agent: string };

const patchAcpx = (rig: Rig, change: (acpx: Record<string, unknown>) => void): void => {
  const raw = readRecord(rig.f, rig.id) as { acpx?: Record<string, unknown> };
  raw.acpx ??= {};
  change(raw.acpx);
  fs.writeFileSync(recordPath(rig.f, rig.id), JSON.stringify(raw));
};

const pending = (rig: Rig): ForkCompactionState | undefined =>
  (readRecord(rig.f, rig.id) as { acpx?: { fork_compaction?: ForkCompactionState } }).acpx
    ?.fork_compaction;

/** A session that looks like a fresh fork with `compaction` on its record; no turn has run, no owner lives. */
async function forkRig(compaction: ForkCompactionState): Promise<Rig> {
  const f = makeBox({ requestMib: 4000, withMockExtraArgs: ["--claude-agent-acp"] });
  const rig = { f, id: await makeTarget(f), agent: f.agent };
  const raw = readRecord(f, rig.id);
  raw.forked_from_session_id = SOURCE;
  raw.kind = "session";
  fs.writeFileSync(recordPath(f, rig.id), JSON.stringify(raw));
  patchAcpx(rig, (acpx) => (acpx.fork_compaction = compaction));
  return rig;
}

const cli = (rig: Rig, args: string[]): Promise<Run> =>
  runCli(
    ["--agent", rig.agent, "--cwd", path.join(rig.f.root, "work"), "--approve-all", ...args],
    rig.f.env,
    rig.f.root,
  );
const prompt = (rig: Rig, text: string, extra: string[] = []): Promise<Run> =>
  cli(rig, ["prompt", "--session-id", rig.id, ...extra, text]);

type PromptOp = { text: string; turnContext?: string };
const prompts = (rig: Rig): PromptOp[] =>
  operations(rig.f)
    .filter((op) => op.method === "session/prompt")
    .map((op) => op as unknown as PromptOp);
/** The prompts in order, each compaction shortened to its command. */
const order = (rig: Rig): string[] =>
  prompts(rig).map((op) => (op.text.startsWith("/compact ") ? "/compact" : op.text));

async function until(what: string, check: () => boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const ownerPid = (rig: Rig): number | undefined => {
  const dir = path.join(rig.f.root, ".acpx", "queues");
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith(".lock"))) {
    const lease = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as {
      sessionId?: string;
      pid?: number;
    };
    if (lease.sessionId === rig.id) {
      return lease.pid;
    }
  }
  return undefined;
};

async function finish(rig: Rig): Promise<void> {
  await cli(rig, ["sessions", "close", "--session-id", rig.id]).catch(() => undefined);
  fs.rmSync(rig.f.root, { recursive: true, force: true });
}

const stream = (rig: Rig): string =>
  fs.readFileSync(path.join(sessionsDir(rig.f), `${rig.id}.stream.ndjson`), "utf8");

// ─── the order, the bare text, once ─────────────────────────────────────────────────────────────

test("the compaction follows the first turn, as a bare command with the whole text, exactly once", async () => {
  const rig = await forkRig({ keep: KEEP });
  try {
    // Nothing has sent the first message: nothing compacts, however long it is held back.
    assert.deepEqual(order(rig), []);
    assert.deepEqual(pending(rig), { keep: KEEP });

    assert.equal((await prompt(rig, "echo first")).code, 0);
    await until("the compaction", () => order(rig).length === 2);
    assert.equal((await prompt(rig, "echo second")).code, 0);
    assert.equal((await prompt(rig, "echo third")).code, 0);
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo second", "echo third"]);

    const [first, compact, second] = prompts(rig);
    assert.ok(compact.text.endsWith(`Besides that, keep: ${KEEP}`), compact.text);
    const seat = String(readRecord(rig.f, rig.id).seat_id);
    for (const fact of ["is a FORK", seat, rig.id, SOURCE, "first message after the fork notice"]) {
      assert.ok(compact.text.includes(fact), `the fixed sentences do not name ${fact}`);
    }
    // The seat has no name of its own, so acpx puts a line before every ordinary turn's prompt. Before the
    // command it would turn it into plain text. The two neighbours are the control: they do carry it.
    assert.match(first.turnContext ?? "", /SEAT-UNNAMED/u);
    assert.match(second.turnContext ?? "", /SEAT-UNNAMED/u);
    assert.equal(compact.turnContext, undefined);
    assert.equal(pending(rig), undefined);
  } finally {
    await finish(rig);
  }
});

test("a message sent during the compaction is neither injected into it nor lost: it is the next turn", async () => {
  const f = makeBox();
  const release = path.join(f.root, "release");
  const rig = await forkRig({ keep: `x [hold:${release}]` });
  try {
    assert.equal((await prompt(rig, "echo first")).code, 0);
    await until("the compaction to be running", () => fs.existsSync(`${release}.holding`));
    const messageId = randomUUID();
    const sent = await prompt(rig, "echo during", ["--no-wait", "--message-id", messageId]);
    assert.equal(sent.code, 0, sent.stderr);
    await until("the owner to hold the message", () =>
      stream(rig)
        .split("\n")
        .some((line) => line.includes("acpx/received") && line.includes(messageId)),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(order(rig), ["echo first", "/compact"], "nothing goes into the compaction");
    fs.writeFileSync(release, "");
    await until("the message's own turn", () => order(rig).length === 3);
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo during"]);
  } finally {
    await finish(rig);
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

// ─── a first turn that does not end normally ────────────────────────────────────────────────────

test("a first turn that fails does not count: the compaction follows the turn that then succeeds", async () => {
  const rig = await forkRig({ keep: "k" });
  try {
    assert.notEqual((await prompt(rig, "sleep-then-fail 10")).code, 0);
    assert.deepEqual(pending(rig), { keep: "k" });
    assert.equal((await prompt(rig, "echo again")).code, 0);
    await until("the compaction", () => order(rig).includes("/compact"));
    assert.deepEqual(order(rig), ["sleep-then-fail 10", "echo again", "/compact"]);
  } finally {
    await finish(rig);
  }
});

test("after a Stop on the first turn nothing runs unasked; the next normal turn is followed by the compaction", async () => {
  const rig = await forkRig({ keep: "k" });
  try {
    const stopped = prompt(rig, "sleep 60000");
    await until("the first turn", () => order(rig).length === 1);
    assert.equal((await cli(rig, ["cancel", "--session-id", rig.id])).code, 0);
    await stopped;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(order(rig), ["sleep 60000"]);
    assert.deepEqual(pending(rig), { keep: "k" });
    assert.equal((await prompt(rig, "echo go on")).code, 0);
    await until("the compaction", () => order(rig).includes("/compact"));
    assert.deepEqual(order(rig), ["sleep 60000", "echo go on", "/compact"]);
  } finally {
    await finish(rig);
  }
});

// ─── an owner that dies, a compaction that fails or is stopped ──────────────────────────────────

test("owner gone after the first turn: the next owner compacts before it takes the waiting message", async () => {
  const rig = await forkRig({ keep: "k", due: true });
  try {
    assert.equal((await prompt(rig, "echo next")).code, 0);
    assert.deepEqual(order(rig), ["/compact", "echo next"]);
    assert.equal(pending(rig), undefined);
  } finally {
    await finish(rig);
  }
});

test("owner killed during the compaction: the fork answers, and there is no second try", async () => {
  const f = makeBox();
  const rig = await forkRig({ keep: `x [hold:${path.join(f.root, "never")}]` });
  try {
    assert.equal((await prompt(rig, "echo first")).code, 0);
    await until("the compaction to be running", () => order(rig).length === 2);
    const pid = ownerPid(rig);
    assert.ok(pid !== undefined && pid > 1);
    process.kill(pid, "SIGKILL");
    const next = await prompt(rig, "echo after");
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo after"]);
  } finally {
    await finish(rig);
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a compaction that fails leaves a fork that answers, and is not tried again", async () => {
  const rig = await forkRig({ keep: "x [fail]" });
  try {
    assert.equal((await prompt(rig, "echo first")).code, 0);
    await until("the compaction", () => order(rig).length === 2);
    const next = await prompt(rig, "echo after");
    assert.equal(next.code, 0, next.stderr);
    assert.match(next.stdout, /after/u);
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo after"]);
  } finally {
    await finish(rig);
  }
});

test("a Stop ends the compaction and leaves a fork that answers", async () => {
  const f = makeBox();
  const rig = await forkRig({ keep: `x [hold:${path.join(f.root, "never")}]` });
  try {
    assert.equal((await prompt(rig, "echo first")).code, 0);
    await until("the compaction to be running", () =>
      fs.existsSync(path.join(f.root, "never.holding")),
    );
    assert.equal((await cli(rig, ["cancel", "--session-id", rig.id])).code, 0);
    assert.equal((await prompt(rig, "echo after")).code, 0);
    assert.deepEqual(order(rig), ["echo first", "/compact", "echo after"]);
  } finally {
    await finish(rig);
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

// ─── the field: one way, this fork only ─────────────────────────────────────────────────────────

const bareRecord = (id: string, cwd: string): SessionRecord =>
  makeSessionRecord({ acpxRecordId: id, acpSessionId: "acp-1", agentCommand: "agent", cwd });
const withField = (record: SessionRecord, value: ForkCompactionState): SessionRecord => {
  record.acpx = { ...record.acpx, fork_compaction: value };
  return record;
};

test("another writer's older copy neither brings the field back nor takes `due` away", async () => {
  await withTempHome("acpx-fork-compact-", async (home) => {
    const store = await import("../src/session/persistence.js");
    const id = "a11ce000-0000-4000-8000-000000000001";
    const read = async () => (await store.resolveSessionRecord(id)).acpx?.fork_compaction;
    await store.writeSessionRecord(withField(bareRecord(id, home), { keep: "k" }));
    assert.deepEqual(await read(), { keep: "k" }, "the create's own write keeps it");

    const beforeTurnEnd = await store.resolveSessionRecord(id);
    const turn = await store.resolveSessionRecord(id);
    markForkCompactionDue(turn, "end_turn");
    await store.writeSessionRecord(turn);
    await store.writeSessionRecord(beforeTurnEnd);
    assert.deepEqual(await read(), { keep: "k", due: true });

    const beforeStart = await store.resolveSessionRecord(id);
    const owner = await store.resolveSessionRecord(id);
    delete owner.acpx?.fork_compaction;
    await store.writeSessionRecord(owner);
    for (const write of [store.writeSessionRecord, store.writeSessionRecordAtBoundary]) {
      await write(withField(beforeStart, { keep: "k", due: true }));
      assert.equal(await read(), undefined, `${write.name} brought it back`);
    }
  });
});

test("only `end_turn` makes it due; a damaged value reads as absent; the turn path's clone keeps it", () => {
  for (const reason of ["cancelled", "refusal", "max_tokens", "max_turn_requests"]) {
    const record = withField(bareRecord("a11ce000-0000-4000-8000-000000000002", "/tmp"), {
      keep: "k",
    });
    markForkCompactionDue(record, reason);
    assert.deepEqual(record.acpx?.fork_compaction, { keep: "k" }, reason);
  }
  const plain = bareRecord("a11ce000-0000-4000-8000-000000000002", "/tmp");
  markForkCompactionDue(plain, "end_turn");
  assert.equal(plain.acpx?.fork_compaction, undefined);
  for (const damaged of [undefined, null, true, "k", {}, { keep: "" }, { keep: 1, due: true }]) {
    assert.equal(parseForkCompaction(damaged), undefined, JSON.stringify(damaged));
  }
  assert.deepEqual(parseForkCompaction({ keep: "k", due: "yes" }), { keep: "k" });
  const state = { fork_compaction: { keep: "k", due: true as const } };
  const clone = cloneSessionAcpxState(state);
  assert.deepEqual(clone?.fork_compaction, state.fork_compaction);
  assert.notEqual(clone?.fork_compaction, state.fork_compaction);
});

test("a copy of the fork, a successor, and an import do not carry it on", async () => {
  // Not a Claude-named agent: a Claude copy needs a real transcript, and the rule under test is harness-blind.
  const f = makeBox({ requestMib: 4000 });
  const rig: Rig = { f, id: await makeTarget(f), agent: f.agent };
  try {
    assert.equal((await prompt(rig, "echo warm")).code, 0);
    await cli(rig, ["sessions", "close", "--session-id", rig.id]);
    patchAcpx(rig, (acpx) => (acpx.fork_compaction = { keep: "k", due: true }));
    const archive = path.join(f.root, "fork.json");
    const exported = await cli(rig, [
      "sessions",
      "export",
      "--session-id",
      rig.id,
      "--output",
      archive,
    ]);
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(fs.readFileSync(archive, "utf8"), /fork_compaction/u, "the archive holds it");

    const made = async (args: string[], env = f.env): Promise<string> => {
      const before = new Set(createdRecordIds(f));
      const run = await runCli(
        ["--agent", rig.agent, "--cwd", path.join(f.root, "work"), "--approve-all", ...args],
        env,
        f.root,
      );
      assert.equal(run.code, 0, `${args.join(" ")}: ${run.stderr}`);
      const fresh = createdRecordIds(f).filter((id) => !before.has(id));
      assert.equal(fresh.length, 1, args.join(" "));
      return fresh[0];
    };
    const copy = await made(["sessions", "copy", "--from", rig.id]);
    const successor = await made(["sessions", "new", "--from", rig.id]);
    fs.rmSync(recordPath(f, rig.id));
    fs.rmSync(path.join(sessionsDir(f), "index.json"), { force: true });
    const imported = await made(["sessions", "import", archive]);
    for (const [what, id] of Object.entries({ copy, successor, imported })) {
      assert.doesNotMatch(
        fs.readFileSync(recordPath(f, id), "utf8"),
        /fork_compaction/u,
        `${what} carries the pending compaction`,
      );
      await cli({ ...rig, id }, ["sessions", "close", "--session-id", id]);
    }
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
