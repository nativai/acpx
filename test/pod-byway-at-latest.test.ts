import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import { type Fixture, makeBox, readRecord, recordPath, runCli } from "./umq-rig.js";

// Brick c8b2237a (Daniel, 2026-12-09). A by-the-way at the LATEST message reaches acpx with no index:
// atrium sends `sessions copy --from <id> --ephemeral --parent-id <id>` (`copy-all/at-latest`), and so does
// a file-preview by-the-way. In pod mode `createRecordOnlySession` sends every by-the-way down the CUT
// branch, where the no-index context carried the FULL history length as its index and no log window. The
// pinning then read that count as a WINDOW-relative `--at-index`: on a source longer than the ≤200-entry
// hydrated window the Claude anchor lookup found nothing and the copy failed with
//   Cannot copy Claude session at --at-index 495: no Claude transcript UUID could be resolved …
// and `log_index` came out as `base + full − window + full` (out of range at the wake) on every harness.
//
// ⚠️ Every row tagged RED failed on acpx dev 5d54df97 (measured on this branch's first commit). The
// CONTROL rows passed there and must keep passing.

const RECORD_ID = "c8b2237a-0000-4000-8000-00000000b7a1";
const CALL_ID = "c8b2237a-0000-4000-8000-00000000ca11";
const SOURCE_ID = "c8b2237a-0000-4000-8000-0000000005c0";
const SOURCE_ACP = "c8b2237a-0000-4000-8000-00000000acp0";

const pod = (f: Fixture, env: NodeJS.ProcessEnv = f.env): NodeJS.ProcessEnv => {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  return {
    ...env,
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
  };
};

type CutRecord = {
  forked_at_message_index?: number;
  forked_at_message_index_requested?: number;
  metadata?: Record<string, string>;
  acpx: {
    sleeping?: {
      fork?: {
        from?: string;
        byway?: boolean;
        cut?: {
          message_index?: number;
          log_index?: number;
          expect_entry?: string;
          harness_anchor?: string;
        };
      };
    };
  };
};

const user = (n: number) => ({
  User: { id: `u-${n}`, content: [{ Text: `FACT-${n}` }], claude_uuid: `c-${n}` },
});

const agent = (n: number, toolIds: string[] = []) => ({
  Agent: {
    content: [
      ...toolIds.map((id) => ({
        ToolUse: { id, name: "Bash", raw_input: "{}", input: {}, is_input_complete: true },
      })),
      ...(toolIds.length > 0 ? [] : [{ Text: `OK ${n}` }]),
    ],
    tool_results: {},
    claude_uuid: `c-${n}`,
  },
});

/** `turns` COMPLETE turns: entries 0..2·turns-1, `User c-2i` then `Agent c-2i+1`. */
function completedTurns(turns: number): Array<Record<string, unknown>> {
  return Array.from({ length: turns }, (_, i) => [user(2 * i), agent(2 * i + 1)]).flat();
}

type SourceShape = {
  agentCommand: string;
  /** Entries in the source's messages LOG (the hydrated window holds at most the last 200). */
  logged: Array<Record<string, unknown>>;
  /** The record's INLINE tail — a running turn's entries, not yet at a turn boundary. */
  inline?: Array<Record<string, unknown>>;
  /** Claude only: the transcript rows, by uuid, in order. */
  transcriptUuids?: string[];
};

/**
 * The production shape of Daniel's source (session eb3cdde3: `messages_log.count = 495`, `base_index = 0`, no
 * inline messages): the whole history is in the messages log, and the record's hydrated `messages` window is
 * its last ≤200 entries. Written by hand, as the Claude rows of `pod-copy-all-at-request.test.ts` do.
 */
function writeSource(f: Fixture, shape: SourceShape): void {
  const dir = path.join(f.root, ".acpx", "sessions");
  const cwd = path.join(f.root, "work");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const payload = shape.logged.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  fs.writeFileSync(path.join(dir, `${SOURCE_ID}.messages.ndjson`), payload);
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: SOURCE_ID,
      acpSessionId: SOURCE_ACP,
      agentCommand: shape.agentCommand,
      cwd,
      messages: (shape.inline ?? []) as never,
    }),
  );
  serialized.messages_log = {
    v: 1,
    count: shape.logged.length,
    base_index: 0,
    bytes: Buffer.byteLength(payload),
  };
  fs.writeFileSync(path.join(dir, `${SOURCE_ID}.json`), JSON.stringify(serialized));
  if (shape.transcriptUuids) {
    const transcript = transcriptJsonlPath(path.join(f.root, ".claude"), cwd, SOURCE_ACP);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    const rows = shape.transcriptUuids.map((uuid, i) =>
      i % 2 === 0
        ? { type: "user", uuid, message: { content: `FACT-${i}` } }
        : { type: "assistant", uuid, message: { content: [{ type: "text", text: `OK ${i}` }] } },
    );
    fs.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }
}

const claudeCommand = (f: Fixture) => `${f.agent} --claude-agent-acp`;

/** The exact argv atrium sends for a by-the-way at the latest point — no index of any kind. */
async function copy(
  f: Fixture,
  agentCommand: string,
  extra: string[] = ["--ephemeral"],
): Promise<{ code: number | null; out: string }> {
  const run = await runCli(
    [
      "--agent",
      agentCommand,
      "--cwd",
      path.join(f.root, "work"),
      "--approve-all",
      "--format",
      "json",
      "sessions",
      "copy",
      "--from",
      SOURCE_ID,
      ...extra,
      "--record-id",
      RECORD_ID,
      // A pass-through create (C6.2): a full copy's fork notice is returned for atrium to queue, not posted.
      "--created-by-call",
      CALL_ID,
    ],
    pod(f),
    f.root,
  );
  return { code: run.code, out: `${run.stderr}${run.stdout}` };
}

function sidecarLines(f: Fixture, id: string): string[] {
  const file = path.join(path.dirname(recordPath(f, id)), `${id}.messages.ndjson`);
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

/** Every acceptance property of a by-the-way that inherited the WHOLE source, ending at entry `total`. */
function assertWholeHistoryByway(f: Fixture, total: number, anchor: string | undefined): void {
  const record = readRecord(f, RECORD_ID) as CutRecord;
  assert.equal(record.forked_at_message_index, total, "the by-the-way inherits the whole history");
  assert.equal(record.forked_at_message_index_requested, undefined, "nothing was moved");
  assert.equal(
    record.metadata?.byway_at,
    String(total),
    "byway_at equals forked_at_message_index (acpx-ui slices the tangent by it)",
  );
  assert.equal(record.metadata?.byway, "1");
  const lines = sidecarLines(f, RECORD_ID);
  assert.equal(lines.length, total, "every inherited message is stored, not the ≤200 window");
  const last = JSON.parse(lines.at(-1) ?? "null") as unknown;
  const sourceLast = readFullSourceEntries(f).at(-1);
  assert.deepEqual(last, sourceLast, "the inherited history ends at the source's LAST entry");
  const fork = record.acpx.sleeping?.fork;
  assert.equal(fork?.from, SOURCE_ID);
  assert.equal(fork?.byway, true);
  assert.equal(fork?.cut?.message_index, total);
  assert.equal(fork?.cut?.log_index, total, "the pinned cut is the ABSOLUTE end of the source");
  assert.match(
    fork?.cut?.expect_entry ?? "",
    /^(user|agent):/u,
    "the last entry's print is pinned",
  );
  assert.equal(fork?.cut?.harness_anchor, anchor);
}

/** The source's full history as written: log lines, then the inline tail. */
function readFullSourceEntries(f: Fixture): unknown[] {
  const dir = path.join(f.root, ".acpx", "sessions");
  const logged = fs
    .readFileSync(path.join(dir, `${SOURCE_ID}.messages.ndjson`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, `${SOURCE_ID}.json`), "utf8")) as {
    messages?: unknown[];
  };
  return [...logged, ...(raw.messages ?? [])];
}

// ─── the negative: RED until the fix ────────────────────────────────────────────────────────────────

test("c8b2237a RED (Claude, 250 entries > the 200 window): a by-the-way at the latest message — no index, --ephemeral, pod mode — creates the side-thread with the WHOLE history and the anchor at the source's last entry", async () => {
  const f = makeBox({ requestMib: 4000 });
  const logged = completedTurns(125); // 250 entries, all in the log, no inline tail (Daniel's shape)
  writeSource(f, {
    agentCommand: claudeCommand(f),
    logged,
    transcriptUuids: logged.map((_, i) => `c-${i}`),
  });
  const run = await copy(f, claudeCommand(f));
  assert.doesNotMatch(run.out, /no Claude transcript UUID could be resolved/u, "Daniel's error");
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 250, "claude-uuid:c-249");
});

test("c8b2237a RED (Claude A-18): a by-the-way at the latest message whose last entry is the RUNNING turn's in-progress Agent entry keeps it — a Claude cut is never moved", async () => {
  const f = makeBox({ requestMib: 4000 });
  const logged = completedTurns(120); // 240 logged entries
  writeSource(f, {
    agentCommand: claudeCommand(f),
    logged,
    // The running turn: its prompt and a growing Agent entry (a finished tool call), inline.
    inline: [user(240), agent(241, ["tool-241"])],
    transcriptUuids: Array.from({ length: 242 }, (_, i) => `c-${i}`),
  });
  const run = await copy(f, claudeCommand(f));
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 242, "claude-uuid:c-241");
  assert.match(
    sidecarLines(f, RECORD_ID).at(-1) ?? "",
    /tool-241/u,
    "the running turn's finished tool call is inherited (A-18: Claude keeps it)",
  );
});

test("c8b2237a RED (unanchored harness, 250 entries): a by-the-way at the latest message pins the ABSOLUTE end — log_index 250, not base + full − window + full", async () => {
  const f = makeBox({ requestMib: 4000 });
  writeSource(f, { agentCommand: f.agent, logged: completedTurns(125) });
  const run = await copy(f, f.agent);
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 250, undefined);
});

/**
 * An IDLE source of `total` (odd) entries ending in its final Agent answer: odd because one earlier turn holds a
 * User-User run (a batch, or a re-delivery) — the shape of the TE's real Codex record 01a12266 (37 entries).
 */
function oddTotalIdle(total: number): Array<Record<string, unknown>> {
  // 0 U, 1 A, 2 U, 3 U (the run), 4 A, … total-1 A.
  const rest = Array.from({ length: total - 3 }, (_, i) =>
    i % 2 === 0 ? user(3 + i) : agent(3 + i),
  );
  return [user(0), agent(1), user(2), ...rest];
}

const codexCommand = (f: Fixture) => `${f.agent} --codex-acp`;

test("c8b2237a round 2 (Codex, 251 entries, odd total, idle): a by-the-way at the latest message pins log_index 251 — no turn snap at create, nothing dropped", async () => {
  const f = makeBox({ requestMib: 4000 });
  writeSource(f, { agentCommand: codexCommand(f), logged: oddTotalIdle(251) });
  const run = await copy(f, codexCommand(f));
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 251, undefined);
});

// ─── the controls: pass on dev, must keep passing after the fix ────────────────────────────────────

test("c8b2237a round 2 control (Codex, 37 entries ≤ the window, odd total, idle — TE C8): a by-the-way at the latest message is the record production fc3a8521 writes — 37 entries, ends on the final answer, byway_at 37", async () => {
  const f = makeBox({ requestMib: 4000 });
  writeSource(f, { agentCommand: codexCommand(f), logged: oddTotalIdle(37) });
  const run = await copy(f, codexCommand(f));
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 37, undefined);
  assert.match(sidecarLines(f, RECORD_ID).at(-1) ?? "", /"Agent"/u, "the final answer is kept");
});

test("c8b2237a control (Claude, 150 entries ≤ the 200 window): a by-the-way at the latest message is unchanged — whole history, anchor at the last entry", async () => {
  const f = makeBox({ requestMib: 4000 });
  const logged = completedTurns(75);
  writeSource(f, {
    agentCommand: claudeCommand(f),
    logged,
    transcriptUuids: logged.map((_, i) => `c-${i}`),
  });
  const run = await copy(f, claudeCommand(f));
  assert.equal(run.code, 0, run.out);
  assertWholeHistoryByway(f, 150, "claude-uuid:c-149");
});

test("c8b2237a control (Claude, 242 entries, running turn): a FULL copy (no --ephemeral) still ends at the last COMPLETE turn — the by-the-way rule did not leak into it", async () => {
  const f = makeBox({ requestMib: 4000 });
  writeSource(f, {
    agentCommand: claudeCommand(f),
    logged: completedTurns(120),
    inline: [user(240), agent(241, ["tool-241"])],
    transcriptUuids: Array.from({ length: 242 }, (_, i) => `c-${i}`),
  });
  const run = await copy(f, claudeCommand(f), []);
  assert.equal(run.code, 0, run.out);
  const record = readRecord(f, RECORD_ID) as CutRecord;
  assert.equal(record.forked_at_message_index, 240, "a full copy keeps none of the running turn");
  assert.equal(record.forked_at_message_index_requested, 242);
  assert.equal(record.metadata?.byway, undefined);
  const cut = record.acpx.sleeping?.fork?.cut;
  assert.equal(cut?.log_index, 240);
  assert.equal(cut?.harness_anchor, "claude-uuid:c-239", "the last COMPLETE reply");
  assert.equal(sidecarLines(f, RECORD_ID).length, 240);
});

test("c8b2237a control (Claude, 250 entries): a by-the-way at an EARLIER message (--at-log-index) is unchanged", async () => {
  const f = makeBox({ requestMib: 4000 });
  const logged = completedTurns(125);
  writeSource(f, {
    agentCommand: claudeCommand(f),
    logged,
    transcriptUuids: logged.map((_, i) => `c-${i}`),
  });
  const run = await copy(f, claudeCommand(f), ["--ephemeral", "--at-log-index", "100"]);
  assert.equal(run.code, 0, run.out);
  const record = readRecord(f, RECORD_ID) as CutRecord;
  assert.equal(record.forked_at_message_index, 100);
  assert.equal(record.metadata?.byway_at, "100");
  assert.equal(record.acpx.sleeping?.fork?.cut?.log_index, 100);
  assert.equal(record.acpx.sleeping?.fork?.cut?.harness_anchor, "claude-uuid:c-99");
  assert.equal(sidecarLines(f, RECORD_ID).length, 100);
});
