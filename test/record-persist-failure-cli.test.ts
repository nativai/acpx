// Brick dce67687 — the persistence-failure mark in ATRIUM'S REAL DELIVERY SHAPE: `acpx prompt --no-wait
// --message-id` (the built CLI, which writes the recipient record BEFORE it submits — `sendSession` →
// `persistSendOwnerOptions`), a real detached queue owner it spawns, and the suite's mock ACP agent.
//
// HoD call B: only the session's QUEUE OWNER clears `persist_failure`; every other process's write carries it.
//   H2 — the owner-recycle notice (D5 b): a record carrying the mark from an earlier owner's episode. The CLI's
//        pre-submit write is a healthy write; when it cleared the mark, the owner loaded a clean record and the
//        agent never got ⟦RECORD-NOT-SAVED⟧.
//   H3 — the chip flicker: while the owner keeps failing, the CLI's pre-submit write SUCCEEDS; when it cleared
//        the mark, the row read healthy until the owner's next scheduled mark write (≤ 60 s).
// The owner's failure is driven by the call-A lever (`ACPX_TEST_PERSIST_POISON_FILE`): the key IN MEMORY at
// turn load — the only form the real failure takes; a disk plant fails in the CLI instead (TESTPLAN §5.1).

import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { queuePaths } from "./queue-test-helpers.js";
import { sessionFilePath } from "./runtime-test-helpers.js";
import { withTempHome } from "./temp-home.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

type Rig = { home: string; cwd: string; ops: string; poison: string; agent: string };
type CliResult = { code: number | null; stdout: string; stderr: string };

function runCli(rig: Rig, args: string[]): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: rig.home,
    ACPX_STATE_HOME: rig.home,
    ACPX_TEST_PERSIST_POISON_FILE: rig.poison,
  };
  for (const key of Object.keys(env)) {
    if (
      /^(ACPX_(SESSION_|SEAT_|PARENT_|BRICK|OWNER_LOG|PRINCIPAL_|SUBSCRIPTION|PROFILE|DEFAULT_OWNER|OWNER_PLACEMENT)|ATRIUM_OS|CLAUDE_CONFIG_DIR|NV_POD_)/.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      cwd: rig.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const raw = (rig: Rig, id: string) =>
  JSON.parse(fs.readFileSync(sessionFilePath(rig.home, id), "utf8")) as Record<string, unknown>;
const indexMark = (rig: Rig, id: string): unknown =>
  (
    JSON.parse(fs.readFileSync(path.join(rig.home, ".acpx", "sessions", "index.json"), "utf8")) as {
      entries: Array<{ acpxRecordId: string; persistFailure?: unknown }>;
    }
  ).entries.find((entry) => entry.acpxRecordId === id)?.persistFailure;

type Delivery = { messageId: string; phase: string; error?: { detailCode?: string } };
function deliveries(rig: Rig, id: string, messageId: string): Delivery[] {
  const file = path.join(rig.home, ".acpx", "sessions", `${id}.stream.ndjson`);
  if (!fs.existsSync(file)) {
    return [];
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; params?: Delivery })
    .filter((event) => event.method === "acpx/delivery" && event.params?.messageId === messageId)
    .map((event) => event.params!);
}

async function until<T>(what: string, probe: () => T | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) {
      return value;
    }
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** atrium's delivery: one `acpx prompt --no-wait --message-id`, then the message's terminal. */
async function deliver(rig: Rig, id: string, messageId: string, text: string): Promise<Delivery> {
  const sent = await runCli(rig, [
    "--agent",
    rig.agent,
    "--cwd",
    rig.cwd,
    "--approve-all",
    "--ttl",
    "300",
    "prompt",
    "--session-id",
    id,
    "--no-wait",
    "--message-id",
    messageId,
    text,
  ]);
  assert.equal(sent.code, 0, `the CLI enqueued it: ${sent.stderr}`);
  return await until(`terminal of ${messageId}`, () =>
    deliveries(rig, id, messageId).find((d) => d.phase === "done" || d.phase === "failed"),
  );
}

function lastTurnContext(rig: Rig): string {
  const prompts = fs
    .readFileSync(rig.ops, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; turnContext?: string })
    .filter((op) => op.method === "session/prompt");
  assert.ok(prompts.length > 0, "positive control: the mock logged a prompt");
  return prompts.at(-1)?.turnContext ?? "";
}

async function withRig(prefix: string, run: (rig: Rig, id: string) => Promise<void>) {
  await withTempHome(prefix, async (home) => {
    const cwd = path.join(home, "work");
    fs.mkdirSync(cwd, { recursive: true });
    const ops = path.join(home, "agent-ops.jsonl");
    const poison = path.join(home, "poison.txt");
    fs.writeFileSync(poison, "");
    const agent = `node ${JSON.stringify(MOCK_AGENT_PATH)} --operation-log ${JSON.stringify(ops)}`;
    const rig: Rig = { home, cwd, ops, poison, agent };
    const made = await runCli(rig, [
      "--agent",
      agent,
      "--cwd",
      cwd,
      "--format",
      "json",
      "sessions",
      "new",
    ]);
    assert.equal(made.code, 0, made.stderr);
    const id = (JSON.parse(made.stdout.trim()) as { acpxRecordId: string }).acpxRecordId;
    try {
      await run(rig, id);
    } finally {
      await runCli(rig, ["--agent", agent, "--cwd", cwd, "sessions", "close", id]);
      await until(
        "the owner exits",
        () => !fs.existsSync(queuePaths(home, id).lockPath),
        30_000,
      ).catch(() => {});
    }
  });
}

const MARK = {
  since: "2026-12-12T10:00:00.000Z",
  last_failure_at: "2026-12-12T10:00:06.000Z",
  failures: 2,
  cause: "key_policy",
  detail: "acpx.cost_units.0.cacheRead",
};

test("dce67687 H2: after an owner recycle, atrium's CLI delivery keeps the mark for the owner, which arms ⟦RECORD-NOT-SAVED⟧ and then clears it", async () => {
  await withRig("acpx-dce67687-h2-", async (rig, id) => {
    // An earlier owner's episode: the mark on disk, no owner running, no poison any more.
    const record = raw(rig, id);
    record.persist_failure = MARK;
    fs.writeFileSync(`${sessionFilePath(rig.home, id)}.tmp`, JSON.stringify(record));
    fs.renameSync(`${sessionFilePath(rig.home, id)}.tmp`, sessionFilePath(rig.home, id));

    const done = await deliver(rig, id, "dce67687-0000-4000-8000-0000000000b1", "echo one");
    assert.equal(done.phase, "done", JSON.stringify(done));
    // On 617be1d the CLI's pre-submit write dropped the mark first, so this line was never armed.
    assert.match(lastTurnContext(rig), /⟦RECORD-NOT-SAVED⟧ Between 2026-12-12T10:00:00\.000Z/);
    assert.equal(raw(rig, id).persist_failure, undefined, "the turn's write cleared it");
    // The index entry follows within the coalesced flush interval (a turn's writes are not immediate).
    await until("the index entry clears", () => indexMark(rig, id) === undefined, 15_000);

    await deliver(rig, id, "dce67687-0000-4000-8000-0000000000b2", "echo two");
    assert.doesNotMatch(lastTurnContext(rig), /RECORD-NOT-SAVED/, "delivered once");
  });
});

test("dce67687 H3: while the owner keeps failing, atrium's CLI delivery does NOT clear the mark (no chip flicker); delisting heals (E4)", async () => {
  await withRig("acpx-dce67687-h3-", async (rig, id) => {
    await deliver(rig, id, "dce67687-0000-4000-8000-0000000000c0", "echo warm");
    fs.writeFileSync(rig.poison, `${id}\n`); // arm the lever: the owner loads the key IN MEMORY

    const first = await deliver(rig, id, "dce67687-0000-4000-8000-0000000000c1", "echo one");
    assert.equal(first.error?.detailCode, "QUEUE_TURN_START_FAILED", JSON.stringify(first));
    type Mark = { since?: string; failures?: number };
    const mark = await until("the mark", () => raw(rig, id).persist_failure as Mark | undefined);
    assert.equal(mark.failures, 1);

    // Between the two failing turns run the CLI's healthy pre-submit write and the owner's idle-drain
    // write-back. Before call B either one dropped the mark and closed the episode, so the row read healthy
    // and the next failure opened a NEW episode (measured on 61f5aa35: `since` moved 38.210 -> 41.078).
    const second = await deliver(rig, id, "dce67687-0000-4000-8000-0000000000c2", "echo two");
    assert.equal(second.error?.detailCode, "QUEUE_TURN_START_FAILED");
    const after = raw(rig, id).persist_failure as Mark | undefined;
    assert.equal(after?.since, mark.since, "the mark was carried: same episode, never cleared");
    await until(
      "the index entry shows the same episode",
      () => ((indexMark(rig, id) as Mark | undefined)?.since === mark.since ? true : undefined),
      15_000,
    );

    fs.writeFileSync(rig.poison, ""); // disarm: the next turn loads clean
    const healed = await deliver(rig, id, "dce67687-0000-4000-8000-0000000000c3", "echo three");
    assert.equal(healed.phase, "done");
    assert.equal(raw(rig, id).persist_failure, undefined, "the turn's first good write cleared it");
    await until("the index entry clears", () => indexMark(rig, id) === undefined, 15_000);
    assert.match(lastTurnContext(rig), /⟦RECORD-NOT-SAVED⟧/, "the agent is told once");
  });
});
