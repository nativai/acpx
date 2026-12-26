import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { transcriptJsonlPath } from "../src/config/subscription-transcript.js";
import { FORK_COMPACT_MAX_BYTES } from "../src/pod/fork-compact-rules.js";
import {
  buildPassThroughCall,
  type PassThroughInput,
  PassThroughUsageError,
} from "../src/pod/pass-through-branch.js";
import { serializeSessionRecordForDisk } from "../src/session/persistence/serialize.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";
import {
  agentStarts,
  createdRecordIds,
  type Fixture,
  makeBox,
  operations,
  readRecord,
  type Run,
  runCli,
  sessionsDir,
  sha256,
  startStubAtrium,
} from "./umq-rig.js";

// Brick 5d9051df — `sessions copy --compact` / `--compact-file`: what the command writes, answers and refuses. The
// creates run in pod mode (the control pod's half), where a copy of a Claude session is a record and nothing else.
// What the fork's owner does with that record is `test/fork-compact-turn.test.ts`.

const SOURCE_ID = "50c0de00-0000-4000-8000-0000000005c0";
const SOURCE_ACP = "50c0de00-0000-4000-8000-00000000acb0";
const RECORD_ID = "50c0de00-0000-4000-8000-00000000f0c0";
const CALL_ID = "50c0de00-0000-4000-8000-00000000ca11";
const KEEP = "/facts first: \"a\", 'b' and `c`\n\n- line two $HOME\n- line three";

function podEnv(f: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  return {
    ...f.env,
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
    ...extra,
  };
}

type Box = { f: Fixture; agent: string; sourceFiles: string[] };

/** A closed two-entry source on the agent `kind` names, with a Claude transcript. */
function boxWithSource(kind: string): Box {
  const f = makeBox({ requestMib: 4000 });
  const cwd = path.join(f.root, "work");
  const agent = `${f.agent}${kind}`;
  const logged = [
    { User: { id: "u-0", content: [{ Text: "FACT-0" }], claude_uuid: "c-0" } },
    { Agent: { content: [{ Text: "OK 1" }], tool_results: {}, claude_uuid: "c-1" } },
  ];
  const payload = logged.map((entry) => `${JSON.stringify(entry)}\n`).join("");
  const log = path.join(sessionsDir(f), `${SOURCE_ID}.messages.ndjson`);
  fs.writeFileSync(log, payload);
  const record = serializeSessionRecordForDisk(
    makeSessionRecord({
      acpxRecordId: SOURCE_ID,
      acpSessionId: SOURCE_ACP,
      agentCommand: agent,
      cwd,
      messages: [],
    }),
  );
  record.messages_log = { v: 1, count: 2, base_index: 0, bytes: Buffer.byteLength(payload) };
  const recordFile = path.join(sessionsDir(f), `${SOURCE_ID}.json`);
  fs.writeFileSync(recordFile, JSON.stringify(record));
  const transcript = transcriptJsonlPath(path.join(f.root, ".claude"), cwd, SOURCE_ACP);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const rows = [
    { type: "user", uuid: "c-0", message: { content: "FACT-0" } },
    { type: "assistant", uuid: "c-1", message: { content: [{ type: "text", text: "OK 1" }] } },
  ];
  fs.writeFileSync(transcript, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return { f, agent, sourceFiles: [recordFile, log, transcript] };
}

const claudeBox = (): Box => boxWithSource(" --claude-agent-acp");

const copy = (
  box: Box,
  extra: string[],
  opts: { env?: NodeJS.ProcessEnv; stdin?: string; format?: string } = {},
): Promise<Run> =>
  runCli(
    [
      "--agent",
      box.agent,
      "--cwd",
      path.join(box.f.root, "work"),
      "--approve-all",
      "--format",
      opts.format ?? "json",
      "sessions",
      "copy",
      "--from",
      SOURCE_ID,
      ...extra,
    ],
    opts.env ?? podEnv(box.f),
    box.f.root,
    opts.stdin,
  );

/** A copy as atrium's pass-through runs it: the ids in the arguments, the prompt already taken out. */
const passedThrough = ["--record-id", RECORD_ID, "--created-by-call", CALL_ID];
const answer = (run: Run): Record<string, unknown> =>
  JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
const compactionOf = (f: Fixture, id: string): unknown =>
  (readRecord(f, id).acpx as { fork_compaction?: unknown }).fork_compaction;
const forksOf = (f: Fixture): string[] => createdRecordIds(f).filter((id) => id !== SOURCE_ID);

test("--compact on the control pod: the text on the fork's record, only the first message in atrium's queue, the source untouched", async () => {
  const box = claudeBox();
  const before = box.sourceFiles.map(sha256);
  const stub = await startStubAtrium(() => ({
    status: 202,
    body: { delivery_id: "d-1", to: "x", status: "queued" },
  }));
  try {
    const run = await copy(box, ["--prompt", "the task", "--compact", KEEP], {
      env: podEnv(box.f, { ACPX_UI_INTERNAL_URL: stub.url }),
    });
    assert.equal(run.code, 0, run.stderr);
    assert.equal(answer(run).compactPlanned, "after-first-turn");
    const id = String(answer(run).acpxRecordId);
    assert.deepEqual(compactionOf(box.f, id), { keep: KEEP });
    const posts = stub.requests.filter((request) => request.method === "POST");
    assert.equal(posts.length, 1, "the compaction is not a message");
    const text = String((posts[0].body as { text?: string }).text);
    assert.match(text, /^⟦FORK-NOTICE⟧[^]*the task$/u);
    assert.doesNotMatch(text, /compact/u);
    assert.equal(agentStarts(box.f), 0);
    assert.deepEqual(box.sourceFiles.map(sha256), before);
  } finally {
    await stub.close();
  }
});

test("passed through from an agent pod (--created-by-call): the same record, and a replay answers byte for byte", async () => {
  const box = claudeBox();
  const args = [...passedThrough, `--compact=${KEEP}`];
  const first = await copy(box, args);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(compactionOf(box.f, RECORD_ID), { keep: KEEP });
  const replay = await copy(box, args);
  assert.equal(replay.stdout, first.stdout);
  assert.equal(answer(replay).compactPlanned, "after-first-turn");
  // atrium reads the fork notice of a text caller through a second, JSON run of the same call.
  const other = await copy(box, args, { format: "text" });
  assert.equal(other.code, 0, other.stderr);
  assert.match(other.stderr, /compaction planned: .* after its first turn/u);
  // A by-the-way: its prompt is atrium's by now, so the control pod does not ask for one.
  const byway = claudeBox();
  const run = await copy(byway, ["--ephemeral", ...args]);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(compactionOf(byway.f, RECORD_ID), { keep: KEEP });
});

test("SECURITY: on the control pod --compact-file opens no path, whatever it names, and the answer never says whether it exists", async () => {
  const box = claudeBox();
  const root = box.f.root;
  fs.writeFileSync(path.join(root, "secret"), "THE-SECRET");
  fs.writeFileSync(path.join(root, "x-"), "THE-SECRET");
  fs.symlinkSync(path.join(root, "secret"), path.join(root, "link"));
  // Opening a FIFO nobody writes to blocks until `runCli` kills the process: a refusal shows it was not opened.
  const fifo = path.join(root, "fifo");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const named = [
    "secret",
    path.join(root, "secret"),
    "gone",
    "link",
    "x-",
    "./-",
    " -",
    fifo,
    root,
  ];
  const forms = [
    ...named.map((file) => ["--compact-file", file]),
    [`--compact-file=${fifo}`],
    ["--compact-file", "-", "--compact-file", fifo],
    ["--compact-file", "/dev/stdin"],
    ["--compact-file", "/proc/self/fd/0"],
    ["--compact-file", "/dev/fd/0"],
  ];
  // As atrium runs a passed-through call, and as somebody in a shell of the control pod: the place decides.
  const calls = [passedThrough, ["--prompt", "p"]].flatMap((caller) =>
    forms.map((form) => caller.concat(form)),
  );
  const runs = await Promise.all(calls.map((args) => copy(box, args, { stdin: "from stdin" })));
  for (const [i, run] of runs.entries()) {
    const label = calls[i].join(" ");
    assert.equal(run.code, 2, `${label}: ${run.stdout}${run.stderr}`);
    assert.equal(run.stdout, runs[0].stdout, `${label}: every path gets the same answer`);
    assert.doesNotMatch(
      `${run.stdout}${run.stderr}`,
      /THE-SECRET|ENOENT|EISDIR|from stdin/u,
      label,
    );
  }
  assert.match(
    runs[0].stdout,
    /no file by its path on the control pod.*--compact-file - < <file>/u,
  );
  assert.deepEqual(forksOf(box.f), []);
});

test("SECURITY: neither the command line nor the process's environment moves the place --compact-file is judged by", async () => {
  const box = claudeBox();
  const { root } = box.f;
  const dir = path.join(root, "private");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "secret"), "THE-SECRET");
  fs.writeFileSync(path.join(dir, ".acpxrc.json"), JSON.stringify({ defaultAgent: "claude" }));
  const pid1 = path.join(root, "pid1");
  fs.writeFileSync(pid1, "ACPX_OWNER_PLACEMENT=pod\0");
  const standIn = { ACPX_POD_TEST_PID1_ENVIRON: pid1 };
  const line = (cwd: string, verb: string, file: string): string[] => {
    const global = ["--agent", box.agent, "--cwd", cwd, "--approve-all", "--format", "json"];
    const own = ["sessions", verb, "--from", SOURCE_ID, ...passedThrough, "--compact-file", file];
    return [...global, ...own];
  };
  const work = path.join(root, "work");
  const absolute = path.join(dir, "secret");
  const calls: Array<[string, string[], NodeJS.ProcessEnv]> = [
    ["the alias `fork`", line(work, "fork", absolute), podEnv(box.f)],
    ["--cwd beside the file", line(dir, "copy", "secret"), podEnv(box.f)],
    // The switch is a fact of the POD: a process that lacks it, or says something else, is still in pod mode.
    [
      "the switch gone from the process",
      line(work, "copy", absolute),
      podEnv(box.f, { ...standIn, ACPX_OWNER_PLACEMENT: undefined }),
    ],
    [
      "the switch turned off in the process",
      line(work, "copy", absolute),
      podEnv(box.f, { ...standIn, ACPX_OWNER_PLACEMENT: "off" }),
    ],
  ];
  const runs = await Promise.all(calls.map(([, args, env]) => runCli(args, env, root)));
  for (const [i, [label]] of calls.entries()) {
    const said = `${runs[i].stdout}${runs[i].stderr}`;
    assert.equal(runs[i].code, 2, `${label}: ${said}`);
    assert.match(said, /no file by its path on the control pod/u, label);
    assert.doesNotMatch(said, /THE-SECRET/u, label);
  }
  assert.deepEqual(forksOf(box.f), []);
});

test("SECURITY: --compact with the record id of another session is refused, and that record keeps its bytes", async () => {
  const box = claudeBox();
  const before = box.sourceFiles.map(sha256);
  const args = ["--record-id", SOURCE_ID, "--created-by-call", CALL_ID, "--compact", "PLANTED"];
  const run = await copy(box, args);
  assert.notEqual(run.code, 0, run.stdout);
  assert.deepEqual(box.sourceFiles.map(sha256), before);
  assert.deepEqual(forksOf(box.f), []);
});

test("without pod mode a path is read as before, relative to the caller's directory, and the fork compacts with its text", async () => {
  const box = claudeBox();
  const { f } = box;
  fs.writeFileSync(path.join(f.root, "keep.md"), `${KEEP}\n`);
  const gone = await copy(box, ["--compact-file", "gone.md"], { env: f.env });
  assert.equal(gone.code, 2, gone.stderr);
  assert.match(gone.stdout.replaceAll('\\"', '"'), /gone\.md" cannot be read \(ENOENT\)/u);
  assert.deepEqual(forksOf(f), []);
  const run = await copy(box, ["--compact-file", "keep.md", "--prompt", "echo task"], {
    env: f.env,
  });
  assert.equal(run.code, 0, `${run.stdout}${run.stderr}`);
  const id = String(answer(run).acpxRecordId);
  try {
    const sent = (): string | undefined =>
      operations(f)
        .filter((op) => op.method === "session/prompt")
        .map((op) => String(op.text))
        .find((text) => text.startsWith("/compact "));
    for (let i = 0; i < 1200 && sent() === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(sent()?.endsWith(`Besides that, keep: ${KEEP}`), sent());
  } finally {
    await runCli(["--agent", box.agent, "sessions", "close", "--session-id", id], f.env, f.root);
  }
});

test("--compact-file - on the control pod reads what the caller pipes in", async () => {
  const piped = claudeBox();
  const stdin = await copy(piped, [...passedThrough, "--compact-file", "-"], { stdin: KEEP });
  assert.equal(stdin.code, 0, stdin.stderr);
  assert.deepEqual(compactionOf(piped.f, RECORD_ID), { keep: KEEP });
});

test("every refusal is exit 2, names its reason, and leaves no record behind", async () => {
  const box = claudeBox();
  const automation = podEnv(box.f, { ACPX_ADMISSION_CLASS: "automation" });
  const rows: Array<[string[], RegExp, NodeJS.ProcessEnv?]> = [
    [["--compact", ""], /--compact must not be empty/u],
    [["--compact", " \n"], /--compact must not be empty/u],
    [["--compact-file", "-"], /--compact-file - \(stdin\) must not be empty/u],
    [["--compact", "a", "--compact-file", "b"], /only one of --compact or --compact-file/u],
    [["--compact-file", "-", "--prompt-file", "-"], /cannot both read stdin/u],
    [["--compact", "é".repeat(FORK_COMPACT_MAX_BYTES / 2 + 1)], /65538 bytes; at most 65536/u],
    [["--compact", "k", "--sleeping"], /--sleeping cannot be combined/u, automation],
    [["--compact", "k", "--ephemeral"], /needs --prompt or --prompt-file/u],
  ];
  const runs = await Promise.all(rows.map(([args, , env]) => copy(box, args, { env })));
  for (const [i, [args, reason]] of rows.entries()) {
    const label = args.join(" ").slice(0, 60);
    assert.equal(runs[i].code, 2, `${label}: ${runs[i].stderr}`);
    assert.match(`${runs[i].stdout}${runs[i].stderr}`.replaceAll('\\"', '"'), reason, label);
  }
  assert.deepEqual(forksOf(box.f), []);
});

test("Codex, Pi and an agent acpx does not know are refused before anything is created", async () => {
  for (const [kind, reason] of [
    [" --codex-acp", /only for a fork of a Claude session.*runs codex: not measured/iu],
    [" pi-acp", /only for a fork of a Claude session.*runs pi: not measured/iu],
    ["", /only for a fork of a Claude session.*does not know/u],
  ] as const) {
    const box = boxWithSource(kind);
    const run = await copy(box, [...passedThrough, "--compact", "k"]);
    assert.equal(run.code, 2, `${kind}: ${run.stdout}${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, reason);
    assert.deepEqual(forksOf(box.f), []);
  }
});

test("without the option nothing of it shows: not in the record, not in the answer", async () => {
  const box = claudeBox();
  const run = await copy(box, passedThrough);
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /compact/iu);
  assert.doesNotMatch(JSON.stringify(readRecord(box.f, RECORD_ID)), /fork_compaction/u);
});

// ─── the agent pod's half: what the pass-through client sends ───────────────────────────────────

function input(argv: string[], over: Partial<PassThroughInput> = {}): PassThroughInput {
  let n = 0;
  return {
    argv,
    commandPath: "sessions copy",
    commandClass: "create",
    env: {},
    cwd: "/workspace/x",
    readFile: (file) => Buffer.from(`file:${file}`),
    readStdin: () => Buffer.from("from-stdin"),
    mintId: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`,
    ...over,
  };
}
const sent = (argv: string[], over?: Partial<PassThroughInput>) =>
  buildPassThroughCall(input(["sessions", "copy", "--from", "s", ...argv], over));

test("pass-through: --compact-file is read in the caller's pod and travels as the text, beside a prompt file", () => {
  for (const form of [["--compact-file", "k.md"], ["--compact-file=k.md"]]) {
    const call = sent([...form, "--prompt-file", "p.md"]);
    assert.deepEqual((call.body.argv as string[]).slice(4), [
      "--compact=file:/workspace/x/k.md",
      "--prompt-file",
      "-",
      "--record-id",
      "00000000-0000-4000-8000-000000000001",
      "--created-by-call",
      "00000000-0000-4000-8000-000000000002",
    ]);
    assert.equal(
      Buffer.from(String(call.body.stdin_b64), "base64").toString(),
      "file:/workspace/x/p.md",
    );
  }
  const dashes = sent(["--compact-file", "-"], { readStdin: () => Buffer.from("- a\n- b") });
  assert.equal((dashes.body.argv as string[])[4], "--compact=- a\n- b");
  assert.equal(dashes.body.stdin_b64, undefined);
  assert.match(
    dashes.advice.kind === "retry" ? dashes.advice.command : "",
    /reads stdin/u,
    "a repeat needs the same input",
  );
  const given = sent(["--compact", KEEP]);
  assert.deepEqual((given.body.argv as string[]).slice(4, 6), ["--compact", KEEP]);
});

test("pass-through: what the control pod could no longer see is refused before anything is sent", () => {
  const refused = (argv: string[], reason: RegExp, over?: Partial<PassThroughInput>): void =>
    assert.throws(
      () => sent(argv, over),
      (error) => error instanceof PassThroughUsageError && reason.test(error.message),
      argv.join(" "),
    );
  refused(["--compact", "a", "--compact-file", "b"], /only one of/u);
  refused(["--compact", "a", "--ephemeral"], /needs --prompt/u);
  refused(["--compact-file=k", "--sleeping"], /--sleeping cannot/u);
  refused(["--compact-file", "-", "--prompt-file", "-"], /cannot both read stdin/u);
  refused(["--prompt-file", "-", "--compact-file", "-"], /cannot both read stdin/u);
  refused(["--compact-file", "k"], /must not be empty/u, { readFile: () => Buffer.from("\n") });
  refused(["--compact-file", "k"], /at most 65536/u, {
    readFile: () => Buffer.alloc(FORK_COMPACT_MAX_BYTES + 1, 97),
  });
  // Controls: a by-the-way WITH a prompt goes out, and text after `--` is no option.
  assert.ok(sent(["--compact", "a", "--ephemeral", "--prompt", "p"]));
  assert.ok(sent(["--ephemeral", "--", "--compact"]));
});
