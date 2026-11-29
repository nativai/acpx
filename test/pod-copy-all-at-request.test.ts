import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import {
  asAgent,
  type Fixture,
  makeBox,
  makeTarget,
  operations,
  readRecord,
  recordPath,
  runCli,
} from "./umq-rig.js";

// Brick 2def626e (P1 row (c), C2 RED on staging af0009c6). In pod mode a COPY-ALL is written as a sleeping
// record with no cut (`session-management.ts` `createRecordOnlySession` → `createSleepingSession`), and its
// FIRST WAKE reads the whole source at that moment (`sleeping-materialisation.ts`
// `forkTemplateForSleepingSession`, "the template is read NOW"). acpx's own fork notice wakes the copy
// ~13 s later, by which time a working source is inside its next turn: acpx's layer then ends in that
// turn's entries and the harness forks the whole source, so the two layers disagree with no refusal.
//
// The authority's shape (ruling 2026-11-29, authority #14): a copy of a session that is NOT a template at
// rest holds the source's history AS AT THE REQUEST, ended at the last COMPLETE turn, in both layers alike;
// the cut is fixed at the request and the first wake builds it like an at-index copy; the record holds its
// messages from creation; a template copy stays read-at-wake.
//
// ⚠️ Every row but the two CONTROLS failed on acpx dev a9b2ed84 (measured on this branch's first commit,
// 6feb46a2: 6 !== 4, 5 !== 4, 6 !== 4, undefined !== 4). The fix is `createRecordOnlySession` →
// `createCutRecordOnly(options, true)` → `endedAtLastCompleteTurn` (session-management.ts). The two
// CONTROLS passed on dev and must keep passing.
//
// Harness half: the mock logs the fork request's `_meta` (`forkMeta`, test/mock-agent.ts). A cut fork of a
// non-Claude harness carries `{acpx: {forkAtMessageIndex: n}}` (`client.ts` `resolveIndexForkMeta`); a
// whole-source fork carries none. The mock keeps no transcript, so "both layers" here is acpx's layer plus
// WHERE the harness was told to cut; what pi or Claude actually hold is the staging gate (C2 ten of ten).

const RECORD_ID = "2def626e-0000-4000-8000-00000000c0a1";
const CALL_ID = "2def626e-0000-4000-8000-00000000ca11";
const NEXT_TURN_USER = "2def626e-0000-4000-8000-0000000000u1";

/** Same switch the A-18 rows use (test/pod-create-plan.test.ts): rows write the source's record by hand. */
const NO_OWNER_RELEASE = { ACPX_OWNER_IDLE_RELEASE_MS: "0" } as const;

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

const base = (f: Fixture): string[] => [
  "--agent",
  f.agent,
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
];

type CopyRecord = {
  acp_session_id: string;
  forked_at_message_index?: number;
  messages?: unknown[];
  acpx: { sleeping?: { fork?: { from?: string; cut?: { log_index?: number } } } };
};

/** A source with `turns` COMPLETED turns (2·turns entries in its log), its owner kept from releasing. */
async function workingSource(f: Fixture, turns: number): Promise<string> {
  Object.assign(f.env, NO_OWNER_RELEASE);
  const source = await makeTarget(f);
  for (let i = 1; i <= turns; i += 1) {
    const run = await runCli(
      [
        "--agent",
        f.agent,
        "--cwd",
        path.join(f.root, "work"),
        "--approve-all",
        "prompt",
        "--session-id",
        source,
        `FACT-${i}`,
      ],
      f.env,
      f.root,
    );
    assert.equal(run.code, 0, run.stderr);
  }
  return source;
}

/**
 * The source STARTS its next turn, in the two shapes a running turn's record really has: right after
 * `recordPromptStart` (`runtime.ts`) only the turn's User entry is written; a moment later the live
 * checkpoint adds the in-progress Agent entry. Written as the record's inline tail, as that owner writes it.
 */
function startNextTurn(
  f: Fixture,
  sourceId: string,
  shape: "user-only" | "user-and-partial",
): void {
  const file = recordPath(f, sourceId);
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  const user = {
    User: { id: NEXT_TURN_USER, content: [{ Text: "FACT-next, still being answered" }] },
  };
  const partial = { Agent: { content: [{ Text: "1\n2\n3" }], tool_results: {} } };
  record.messages = shape === "user-only" ? [user] : [user, partial];
  fs.writeFileSync(file, JSON.stringify(record));
}

async function copy(
  f: Fixture,
  source: string,
  extra: string[] = [],
  env: NodeJS.ProcessEnv = pod(f),
): Promise<void> {
  const run = await runCli(
    [
      ...base(f),
      "sessions",
      "copy",
      "--from",
      source,
      ...extra,
      "--record-id",
      RECORD_ID,
      "--created-by-call",
      CALL_ID,
    ],
    env,
    f.root,
  );
  assert.equal(run.code, 0, run.stderr);
}

async function wake(f: Fixture): Promise<void> {
  const run = await runCli(
    [...base(f), "prompt", "--session-id", RECORD_ID, "what do you remember?"],
    f.env,
    f.root,
  );
  assert.equal(run.code, 0, `${run.stderr}\nSTDOUT ${run.stdout}`);
}

function sidecarText(f: Fixture, id: string): string {
  try {
    return fs.readFileSync(
      path.join(path.dirname(recordPath(f, id)), `${id}.messages.ndjson`),
      "utf8",
    );
  } catch {
    return "";
  }
}

/** The `_meta` of the LAST `session/fork` the mock saw (the copy's first wake). */
function lastForkMeta(f: Fixture): Record<string, unknown> | null | undefined {
  const forks = operations(f).filter((op) => op.method === "session/fork");
  return forks.at(-1)?.forkMeta as Record<string, unknown> | null | undefined;
}

function forkAtIndexOf(meta: Record<string, unknown> | null | undefined): unknown {
  return (meta?.acpx as { forkAtMessageIndex?: unknown } | undefined)?.forkAtMessageIndex;
}

// ─── the negative: RED until the fix ────────────────────────────────────────────────────────────────

for (const shape of ["user-and-partial", "user-only"] as const) {
  test(`2def626e: copy-all at a completed turn while the source starts the next holds exactly the completed turns in both layers — next turn ${shape}`, async () => {
    const f = makeBox({ requestMib: 4000 });
    const source = await workingSource(f, 2); // 4 entries: U A U A, all completed
    await copy(f, source); // copy-all, requested at the completed turn
    startNextTurn(f, source, shape); // …and the source starts its next turn before the copy wakes
    await wake(f);
    const woken = readRecord(f, RECORD_ID) as CopyRecord;
    assert.notEqual(woken.acp_session_id, "", "control: the copy woke");
    // acpx's layer: exactly the 4 entries of the 2 completed turns, none of the next turn.
    assert.equal(
      woken.forked_at_message_index,
      4,
      "the copy's history must end at the request's last completed turn",
    );
    assert.equal(
      sidecarText(f, RECORD_ID).includes(NEXT_TURN_USER) ||
        JSON.stringify(woken.messages ?? []).includes(NEXT_TURN_USER),
      false,
      "the source's NEXT turn leaked into the copy's acpx layer",
    );
    // The harness layer: the fork was cut at that same index, not forked whole.
    assert.equal(
      forkAtIndexOf(lastForkMeta(f)),
      4,
      `the harness must be cut at the same 4 entries; fork _meta was ${JSON.stringify(lastForkMeta(f))}`,
    );
  });
}

test("2def626e: a copy-all requested WHILE the source is mid-turn ends at its last COMPLETE turn — the in-flight user prompt is not part of it", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2);
  startNextTurn(f, source, "user-and-partial"); // the source is working AT the request
  await copy(f, source);
  await wake(f);
  const woken = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(
    woken.forked_at_message_index,
    4,
    "ended at the last COMPLETE turn (not A-18's 'before the agent entry')",
  );
  assert.equal(forkAtIndexOf(lastForkMeta(f)), 4);
});

test("2def626e: the copy-all's record holds its messages FROM CREATION, with its cut pinned in the plan", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2);
  await copy(f, source);
  const created = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(created.acp_session_id, "", "control: still sleeping (record-only create)");
  assert.equal(
    created.forked_at_message_index,
    4,
    "the inherited count is on the record at creation",
  );
  assert.equal(
    sidecarText(f, RECORD_ID).trim().split("\n").filter(Boolean).length,
    4,
    "the four inherited messages are stored at creation",
  );
  assert.equal(created.acpx.sleeping?.fork?.from, source);
  assert.equal(created.acpx.sleeping?.fork?.cut?.log_index, 4, "the cut is fixed at the request");
});

test("2def626e: an agent's SELF-fork (`acpx sessions copy --from <self>`, no cut) run inside its own running turn ends at its last COMPLETE turn", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2);
  // The agent is mid-turn: the turn that asks for the fork is the running one.
  startNextTurn(f, source, "user-and-partial");
  // The agent's own shell: its identity, as acpx hands every harness it starts (umq-rig `asAgent`).
  await copy(f, source, [], pod(f, asAgent(f, { ACPX_SESSION_RECORD_ID: source })));
  const created = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(
    created.forked_at_message_index,
    4,
    "the self-fork does not take its own running turn",
  );
  assert.equal(created.acpx.sleeping?.fork?.cut?.log_index, 4);
  startNextTurn(f, source, "user-and-partial"); // the running turn keeps growing until the copy wakes
  await wake(f);
  const woken = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(woken.forked_at_message_index, 4);
  assert.equal(forkAtIndexOf(lastForkMeta(f)), 4, "the harness is cut where the record is");
});

// The ruling's "a never-run source is refused FORK_SOURCE_SLEEPING at the request": what holds is the refusal AT
// THE REQUEST with nothing created. It comes from the PRE-EXISTING check every copy form passes first
// (`command-handlers.ts` `assertCopyableSource`, UMQ K7 §6.3, already at f77a897a), whose message names it
// `nothing to copy yet — it has never run`; the dispatch this fix changes is never reached for such a source.
test("2def626e: a full copy of a NEVER-RUN session is refused AT THE REQUEST; nothing is created", async () => {
  const f = makeBox({ requestMib: 4000 });
  // Never run = a pod-mode create that has not woken yet: a sleeping record with no adapter session id.
  const created = await runCli([...base(f), "sessions", "new"], pod(f), f.root);
  assert.equal(created.code, 0, created.stderr);
  const neverRun = (
    JSON.parse(created.stdout.trim().split("\n").at(-1) ?? "{}") as { acpxRecordId: string }
  ).acpxRecordId;
  assert.equal(
    (readRecord(f, neverRun) as CopyRecord).acp_session_id,
    "",
    "control: the source never ran",
  );
  const run = await runCli(
    [
      ...base(f),
      "sessions",
      "copy",
      "--from",
      neverRun,
      "--record-id",
      RECORD_ID,
      "--created-by-call",
      CALL_ID,
    ],
    pod(f),
    f.root,
  );
  assert.notEqual(run.code, 0, run.stdout);
  assert.match(run.stdout + run.stderr, /nothing to copy yet — it has never run/u);
  assert.equal(fs.existsSync(recordPath(f, RECORD_ID)), false, "no record was created");
});

// ─── W6 §5b: a STEER in the running turn — the turn end must come from the stamp, not the entries ───────────

type RawRecord = Record<string, unknown> & {
  acpx?: Record<string, unknown>;
  messages?: unknown[];
  messages_log?: { v: 1; count: number; base_index: number; bytes: number };
};

/**
 * The owner's write order under a steer (W6 §5b): `writeMemberRows` logs THROUGH the injected User row, so the
 * running turn's prompt, its first (partial) Agent entry and the steer are LOGGED, and the turn streams on into
 * a new INLINE Agent entry.
 */
function steerRunningTurn(f: Fixture, sourceId: string): void {
  const dir = path.dirname(recordPath(f, sourceId));
  const logFile = path.join(dir, `${sourceId}.messages.ndjson`);
  const logged = [
    { User: { id: NEXT_TURN_USER, content: [{ Text: "FACT-next" }] } },
    { Agent: { content: [{ Text: "part one, before the steer" }], tool_results: {} } },
    { User: { id: "2def626e-0000-4000-8000-0000000057ee", content: [{ Text: "a steer" }] } },
  ];
  const appended = logged.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  fs.appendFileSync(logFile, appended);
  const file = recordPath(f, sourceId);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as RawRecord;
  const log = raw.messages_log;
  assert.ok(log, "control: the source has a messages log");
  raw.messages_log = {
    ...log,
    count: log.count + logged.length,
    bytes: log.bytes + Buffer.byteLength(appended),
  };
  raw.messages = [
    { Agent: { content: [{ Text: "part two, after the steer" }], tool_results: {} } },
  ];
  fs.writeFileSync(file, JSON.stringify(raw));
}

test("2def626e: a COMPLETED turn stamps acpx.last_complete_turn_end on the persisted record (through the per-turn clone)", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2); // two REAL turns through the real owner
  const raw = JSON.parse(fs.readFileSync(recordPath(f, source), "utf8")) as RawRecord;
  assert.equal(
    raw.acpx?.last_complete_turn_end,
    4,
    "the stamp a full copy is cut at is missing or wrong",
  );
});

test("2def626e (W6 §5b): a copy-all of a source whose running turn was STEERED ends at the last COMPLETE turn — not at the logged pre-steer partial", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2);
  steerRunningTurn(f, source);
  await copy(f, source);
  const created = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(
    created.forked_at_message_index,
    4,
    "the steered running turn leaked into the copy (6 = the structural snap)",
  );
  assert.equal(created.acpx.sleeping?.fork?.cut?.log_index, 4);
  assert.equal(sidecarText(f, RECORD_ID).includes(NEXT_TURN_USER), false);
  await wake(f);
  assert.equal(forkAtIndexOf(lastForkMeta(f)), 4, "the harness is cut where the record is");
});

// ─── Claude: both layers end at turn k, never after the running turn's synthetic close ─────────────
//
// Measured on staging (W4, 10 of 10): a Claude copy-all of a working source carried the UNFINISHED turn in
// both layers — acpx a partial Agent entry (ToolUse, no final text), Claude's transcript user, tool_use,
// tool_result and a SYNTHETIC assistant "No response requested." that Claude Code adds to close it. The fix
// pins the Claude anchor at the request: the uuid of the last COMPLETE turn's reply, before the running
// turn's user entry. The first wake forks Claude's transcript AT that uuid (`forkCutForSleepingSession` →
// `materializeAnchoredFork`), so the anchor pinned here decides Claude's layer. ⚠️ The rig has no Claude
// file fork to run that wake; the row asserts the pinned plan, which is what the wake executes.

const CLAUDE_SOURCE = "2def626e-0000-4000-8000-0000000c1a0d";
const CLAUDE_ACP = "c1a0de00-0000-4000-8000-000000000001";

type ClaudeShape = { calls: number; runningEntries: 1 | 2; steered?: true };

const toolUse = (id: string) => ({
  ToolUse: { id, name: "Bash", raw_input: "{}", input: {}, is_input_complete: true },
});

/** One acpx Agent entry holding `ids`' tool calls (and, for a COMPLETE turn, its final reply). */
function claudeAgent(uuid: string, ids: string[], reply?: string): Record<string, unknown> {
  return {
    Agent: {
      content: [...ids.map(toolUse), ...(reply === undefined ? [] : [{ Text: reply }])],
      tool_results: Object.fromEntries(
        ids.map((id) => [
          id,
          { tool_use_id: id, tool_name: "Bash", is_error: false, content: { Text: "ok" } },
        ]),
      ),
      claude_uuid: uuid,
    },
  };
}

const claudeUser = (n: number) => ({
  User: { id: `u-${n}`, content: [{ Text: `FACT-${n}` }], claude_uuid: `c-${n}` },
});

/** `calls` tool-call pairs in Claude's transcript for the turn whose prompt is c-<turn>. */
function toolRows(turn: number, calls: number): Array<Record<string, unknown>> {
  return Array.from({ length: calls }, (_, i) => [
    {
      type: "assistant",
      uuid: `c-${turn}-tu-${i}`,
      message: {
        content: [{ type: "tool_use", id: `tool-${turn}-${i}`, name: "Bash", input: {} }],
      },
    },
    {
      type: "user",
      uuid: `c-${turn}-tr-${i}`,
      message: {
        content: [{ type: "tool_result", tool_use_id: `tool-${turn}-${i}`, content: "ok" }],
      },
    },
  ]).flat();
}

/**
 * A working Claude source: two COMPLETE turns logged (c-0..c-3; turn 2 runs `calls` tool calls before its
 * reply c-3), and its RUNNING turn inline: prompt c-4 and `calls` tool calls with no reply yet, recorded in
 * one Agent entry or split over two. Claude's transcript adds what W4 read on staging: the tool_results and a
 * SYNTHETIC assistant "No response requested." closing the running turn.
 */
function writeWorkingClaudeSource(f: Fixture, agentCommand: string, shape: ClaudeShape): void {
  const dir = path.join(f.root, ".acpx", "sessions");
  const cwd = path.join(f.root, "work");
  const turn2Tools = Array.from({ length: shape.calls }, (_, i) => `tool-2-${i}`);
  const logged = [
    claudeUser(0),
    claudeAgent("c-1", [], "OK 1"),
    claudeUser(2),
    claudeAgent("c-3", turn2Tools, "OK 3"),
  ];
  const running = Array.from({ length: shape.calls }, (_, i) => `tool-4-${i}`);
  // A steered running turn (W6 §5b, Claude declares midTurnSteering): its prompt, the pre-steer partial and the
  // steer are LOGGED; the stamp says where the last COMPLETE turn ended (4), as a completed turn writes it.
  const steerRows = shape.steered
    ? [
        claudeUser(4),
        claudeAgent("c-4-tu-0", running.slice(0, 1)),
        {
          User: { id: "u-steer", content: [{ Text: "a steer" }], claude_uuid: "c-steer" },
        },
      ]
    : [];
  logged.push(...(steerRows as never[]));
  const payload = logged.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  fs.writeFileSync(path.join(dir, `${CLAUDE_SOURCE}.messages.ndjson`), payload);
  const half = Math.ceil(running.length / 2);
  const runningAgents =
    shape.runningEntries === 1
      ? [claudeAgent("c-5", running)]
      : [
          claudeAgent(`c-4-tu-${half - 1}`, running.slice(0, half)),
          claudeAgent("c-5", running.slice(half)),
        ];
  const serialized = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: CLAUDE_SOURCE,
      acpSessionId: CLAUDE_ACP,
      agentCommand,
      cwd,
      messages: (shape.steered
        ? [claudeAgent("c-5", running.slice(1))]
        : [claudeUser(4), ...runningAgents]) as never,
    }),
  );
  serialized.messages_log = {
    v: 1,
    count: logged.length,
    base_index: 0,
    bytes: Buffer.byteLength(payload),
  };
  if (shape.steered) {
    serialized.acpx = {
      ...(serialized.acpx as Record<string, unknown> | undefined),
      last_complete_turn_end: 4,
    };
  }
  fs.writeFileSync(path.join(dir, `${CLAUDE_SOURCE}.json`), JSON.stringify(serialized));
  const transcript = transcriptJsonlPath(path.join(f.root, ".claude"), cwd, CLAUDE_ACP);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const rows = [
    { type: "user", uuid: "c-0", message: { content: "FACT-0" } },
    { type: "assistant", uuid: "c-1", message: { content: [{ type: "text", text: "OK 1" }] } },
    { type: "user", uuid: "c-2", message: { content: "FACT-2" } },
    ...toolRows(2, shape.calls),
    { type: "assistant", uuid: "c-3", message: { content: [{ type: "text", text: "OK 3" }] } },
    { type: "user", uuid: "c-4", message: { content: "FACT-4" } },
    ...toolRows(4, shape.calls),
    {
      type: "assistant",
      uuid: "c-synthetic",
      message: { content: [{ type: "text", text: "No response requested." }] },
    },
  ];
  fs.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

// G-CL-MULTI (GATE-PLAN.md, HoD #46): 12 tool calls per turn. The split shape is what a cut BETWEEN tool calls
// would look like if a running turn's calls were recorded in more than one Agent entry.
for (const shape of [
  { calls: 1, runningEntries: 1 },
  { calls: 12, runningEntries: 1 },
  { calls: 12, runningEntries: 2 },
  { calls: 12, runningEntries: 1, steered: true },
] as const satisfies readonly ClaudeShape[]) {
  test(`2def626e (Claude, ${shape.calls} tool call(s) per turn, running turn in ${shape.runningEntries} entr${shape.runningEntries === 1 ? "y" : "ies"}${"steered" in shape ? ", STEERED" : ""}): a copy-all of a WORKING Claude source pins its cut at turn k — the anchor is the last complete reply's uuid, never a tool call, the running turn or the synthetic close`, async () => {
    const f = makeBox({ requestMib: 4000 });
    const claude = `${f.agent} --claude-agent-acp`;
    writeWorkingClaudeSource(f, claude, shape);
    const run = await runCli(
      [
        "--agent",
        claude,
        "--cwd",
        path.join(f.root, "work"),
        "--approve-all",
        "--format",
        "json",
        "sessions",
        "copy",
        "--from",
        CLAUDE_SOURCE,
        "--record-id",
        RECORD_ID,
        "--created-by-call",
        CALL_ID,
      ],
      pod(f),
      f.root,
    );
    assert.equal(run.code, 0, `${run.stderr}${run.stdout}`);
    const created = readRecord(f, RECORD_ID) as CopyRecord & {
      acpx: { sleeping?: { fork?: { cut?: { harness_anchor?: string } } } };
    };
    assert.equal(created.forked_at_message_index, 4, "acpx's layer ends at turn 2");
    const cut = created.acpx.sleeping?.fork?.cut;
    assert.equal(cut?.log_index, 4);
    assert.equal(
      cut?.harness_anchor,
      "claude-uuid:c-3",
      "Claude's layer is cut at the last COMPLETE reply",
    );
    const text = sidecarText(f, RECORD_ID);
    for (const running of ["c-4", "c-5", "c-4-tu-", "c-steer", "c-synthetic"]) {
      assert.equal(
        text.includes(`"${running}`),
        false,
        `the running turn (${running}) leaked into the copy`,
      );
    }
    assert.equal(
      text.includes("tool-2-0"),
      shape.calls > 0,
      "control: turn 2's tool calls ARE inherited",
    );
  });
}

// ─── the controls: pass on dev, must keep passing after the fix ────────────────────────────────────

test("2def626e control: a TEMPLATE copy still reads its source at the FIRST WAKE (HoD Q9) — content added after the request IS inherited", async () => {
  const f = makeBox({ requestMib: 4000 });
  const template = await workingSource(f, 2);
  const file = recordPath(f, template);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  raw.template = { enabled: true };
  fs.writeFileSync(file, JSON.stringify(raw));
  await copy(f, template);
  const created = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(created.acpx.sleeping?.fork?.cut, undefined, "a template copy pins no cut");
  startNextTurn(f, template, "user-and-partial"); // the template is re-baked between request and wake
  await wake(f);
  const woken = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(
    woken.forked_at_message_index,
    6,
    "read at the wake: the re-baked content is inherited",
  );
  assert.equal(forkAtIndexOf(lastForkMeta(f)), undefined, "the harness forks the whole template");
});

test("2def626e control: a by-the-way requested at a completed turn pins 2k under the same race", async () => {
  const f = makeBox({ requestMib: 4000 });
  const source = await workingSource(f, 2);
  await copy(f, source, ["--ephemeral"]); // a by-the-way, requested at the completed turn
  startNextTurn(f, source, "user-and-partial");
  await wake(f);
  const woken = readRecord(f, RECORD_ID) as CopyRecord;
  assert.equal(woken.forked_at_message_index, 4);
  assert.equal(forkAtIndexOf(lastForkMeta(f)), 4, "the harness is cut where the record is");
});
