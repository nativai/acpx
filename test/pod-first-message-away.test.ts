import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { startFakeBroker } from "./pod-kit/fake-broker.js";
import { KIT_TOKEN } from "./pod-kit/two-pods.js";
import {
  agentStarts,
  admissionDir,
  asAgent,
  CLI_PATH,
  createdRecordIds,
  type Fixture,
  makeBox,
  makeTarget,
  readRecord,
  type RecordedRequest,
  refusedUrl,
  type Run,
  startStubAtrium,
  type StubAtrium,
  type StubReply,
} from "./umq-rig.js";

// Brick f8214c18 — a create with a brief on a control pod in pod mode while atrium is away: it waits
// BEFORE anything exists (a cheap GET in the call-home loop), then posts the first message in the same
// loop with one `delivery_id`. The budget and the retry pause are compressed by the NODE_TEST_CONTEXT
// seams of `src/pod/call-home.ts`.

const AGENT_URL = "https://atrium.example.test/?session=5e55c0de-0000-4000-8000-0000000000aa";
const AWAY_LINE = /^\[acpx\] atrium is not answering, waiting up to \d+ min/mu;
const NOTHING_YET = /nothing has been created yet/u;
const BACK_LINE = /^\[acpx\] atrium answered/mu;

const podEnv = (f: Fixture, url: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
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
    ACPX_UI_INTERNAL_URL: url,
    ACPX_CALL_HOME_BUDGET_MS: "30000",
    ACPX_CALL_HOME_RETRY_MS: "200",
    ...extra,
  };
};

const SHORT = { ACPX_CALL_HOME_BUDGET_MS: "1500" };

const base = (f: Fixture): string[] => [
  "--agent",
  f.agent,
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
];
const create = (f: Fixture, ...rest: string[]): string[] => [
  ...base(f),
  "sessions",
  "new",
  ...rest,
];
const brief = (f: Fixture): string[] => create(f, "--prompt", "THE BRIEF");

type Live = {
  done: Promise<Run>;
  kill: () => void;
  stderr: () => string;
  /** Resolves when stderr matches, rejects when the CLI ends first. */
  saw: (pattern: RegExp) => Promise<void>;
};

function start(args: string[], env: NodeJS.ProcessEnv, cwd: string): Live {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [CLI_PATH, ...args], { env, cwd, stdio: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  let stdout = "";
  let stderr = "";
  let closed = false;
  const watchers = new Set<() => void>();
  const notify = () => watchers.forEach((watch) => watch());
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    notify();
  });
  child.stdin.end();
  const done = new Promise<Run>((resolve) => {
    child.once("close", (code) => {
      clearTimeout(timer);
      closed = true;
      notify();
      resolve({ code, stdout, stderr, ms: Date.now() - startedAt });
    });
  });
  return {
    done,
    kill: () => void child.kill("SIGKILL"),
    stderr: () => stderr,
    saw: (pattern) =>
      new Promise((resolve, reject) => {
        const watch = () => {
          if (pattern.test(stderr)) {
            watchers.delete(watch);
            resolve();
          } else if (closed) {
            watchers.delete(watch);
            reject(new Error(`the CLI ended without ${String(pattern)}: ${stderr}\n${stdout}`));
          }
        };
        watchers.add(watch);
        watch();
      }),
  };
}

const run = (args: string[], env: NodeJS.ProcessEnv, f: Fixture): Promise<Run> =>
  start(args, env, f.root).done;

const ACCEPTED: StubReply = {
  status: 202,
  body: { delivery_id: "d-1", to: "x", status: "queued" },
};
/** What a real atrium says to the probe: it has no such delivery. */
const NOT_FOUND: StubReply = { status: 404, body: { error: "not found" } };
const AWAY: StubReply = { status: 503, body: { error: "atrium-away" } };
const atriumUp = (request: RecordedRequest): StubReply =>
  request.method === "POST" ? ACCEPTED : NOT_FOUND;

const posts = (stub: StubAtrium): RecordedRequest[] =>
  stub.requests.filter((r) => r.method === "POST" && r.url.endsWith("/message"));
const bodyOf = (request: RecordedRequest | undefined) =>
  (request?.body ?? {}) as {
    text?: string;
    from?: string;
    delivery_id?: string;
    task_options?: unknown;
  };
type Answer = { acpxRecordId: string; promptQueued?: boolean };
const answerOf = (result: Run): Answer =>
  JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as Answer;

/** Every session-shaped thing on disk: record files, the index's text, seat files. */
function sessionState(f: Fixture): { files: string[]; index: string } {
  const root = path.join(f.root, ".acpx");
  const files = (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((name) => /^(sessions|seats)\//u.test(name))
    .toSorted();
  const index = path.join(root, "sessions", "index.json");
  return { files, index: fs.existsSync(index) ? fs.readFileSync(index, "utf8") : "" };
}

/** Runs the create against a refused port and brings atrium up there once the CLI says it waits. */
async function awayThenBack(
  f: Fixture,
  args: string[],
  extra: NodeJS.ProcessEnv = {},
): Promise<{ result: Run; stub: StubAtrium }> {
  const url = await refusedUrl();
  const live = start(args, podEnv(f, url, extra), f.root);
  await live.saw(AWAY_LINE);
  assert.deepEqual(createdRecordIds(f), [], "nothing exists while it waits");
  const stub = await startStubAtrium(atriumUp, Number(new URL(url).port));
  return { result: await live.done, stub };
}

test("f8214c18 row 1: a person's create with a brief, atrium refused then back — exit 0, ONE record, ONE message with the brief", async () => {
  const f = makeBox({ requestMib: 4000 });
  const { result, stub } = await awayThenBack(f, brief(f));
  try {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(answerOf(result).promptQueued, true, result.stdout);
    assert.equal(createdRecordIds(f).length, 1);
    assert.equal(posts(stub).length, 1);
    assert.equal(bodyOf(posts(stub)[0]).text, "THE BRIEF");
    assert.equal(bodyOf(posts(stub)[0]).from, "acpx:first-message");
    assert.ok(bodyOf(posts(stub)[0]).delivery_id);
    assert.match(result.stderr, NOTHING_YET);
    assert.match(result.stderr, BACK_LINE);
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 2: an agent's create while atrium.json is gone — the sender stays the agent, and the owner options are persisted", async () => {
  const f = makeBox({ requestMib: 4000 });
  const identity = asAgent(f, { ACPX_SESSION_URL: AGENT_URL });
  const args = ["--model", "sonnet", ...brief(f)];
  const { result, stub } = await awayThenBack(f, args, {
    ACPX_SESSION_URL: identity.ACPX_SESSION_URL,
    ACPX_SESSION_RECORD_ID: identity.ACPX_SESSION_RECORD_ID,
  });
  try {
    assert.equal(result.code, 0, result.stderr);
    assert.equal(createdRecordIds(f).filter((id) => id !== "sess-caller").length, 1);
    assert.equal(posts(stub).length, 1);
    const [post] = posts(stub);
    assert.equal(post?.headers["x-source-session"], AGENT_URL);
    assert.equal(bodyOf(post).from, undefined, "not the anonymous first-message leg");
    assert.equal(bodyOf(post).text, "THE BRIEF");
    assert.ok(bodyOf(post).task_options);
    const record = readRecord(f, answerOf(result).acpxRecordId) as {
      acpx?: { owner_options?: { permissionMode?: string } };
    };
    assert.ok(record.acpx?.owner_options, "persistRoutedSendOwnerOptions still runs");
  } finally {
    await stub.close();
  }
});

type Verb = { name: string; args: (f: Fixture, sourceId: string) => string[] };
const VERBS: Verb[] = [
  { name: "sessions new --prompt", args: (f) => brief(f) },
  {
    name: "sessions new --from-template (stored auto-prompt)",
    args: (f, id) => create(f, "--from-template", id),
  },
  { name: "sessions copy", args: (f, id) => [...base(f), "sessions", "copy", "--from", id] },
];

/** A source that is also a template with a stored auto-prompt. */
async function templateSource(f: Fixture): Promise<string> {
  const id = await makeTarget(f);
  const file = path.join(f.root, ".acpx", "sessions", `${id}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  record.template = { enabled: true, auto_prompt: "the stored auto-prompt" };
  fs.writeFileSync(file, JSON.stringify(record));
  return id;
}

async function refusesWhenNeverBack(verb: Verb, url: string, stub?: StubAtrium): Promise<void> {
  const f = makeBox({ requestMib: 4000 });
  const source = await templateSource(f);
  const before = sessionState(f);
  const startsBefore = agentStarts(f);
  const result = await run(verb.args(f, source), podEnv(f, url, SHORT), f);
  const label = `${verb.name}: ${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 75, label);
  assert.match(result.stderr, /^acpx: REFUSED reason=atrium_away nothing_started=true /mu, label);
  assert.match(result.stdout, /"reason":"atrium_away"/u, label);
  assert.deepEqual(sessionState(f), before, `${verb.name}: no record, no seat, no index row`);
  assert.equal(agentStarts(f), startsBefore, label);
  if (stub) {
    assert.equal(posts(stub).length, 0, label);
  }
}

test("f8214c18 row 3: atrium never back — new, --from-template and copy exit 75 atrium_away and create NOTHING", async () => {
  const url = await refusedUrl();
  for (const verb of VERBS) {
    await refusesWhenNeverBack(verb, url);
  }
});

test("f8214c18 row 3b: --from-template and copy, atrium refused then back — one new session each, holding its first message once", async () => {
  for (const [verb, text] of [
    [VERBS[1], /the stored auto-prompt/u],
    [VERBS[2], /THE BRIEF/u],
  ] as const) {
    const f = makeBox({ requestMib: 4000 });
    const source = await templateSource(f);
    const url = await refusedUrl();
    const args = [...verb.args(f, source), ...(verb === VERBS[2] ? ["--prompt", "THE BRIEF"] : [])];
    const live = start(args, podEnv(f, url), f.root);
    await live.saw(AWAY_LINE);
    assert.deepEqual(createdRecordIds(f), [source], `${verb.name}: nothing exists while it waits`);
    const stub = await startStubAtrium(atriumUp, Number(new URL(url).port));
    try {
      const result = await live.done;
      assert.equal(result.code, 0, `${verb.name}: ${result.stderr}`);
      const [made, ...more] = createdRecordIds(f).filter((id) => id !== source);
      assert.deepEqual(more, [], verb.name);
      assert.deepEqual(
        posts(stub).map((r) => r.url),
        [`/api/sessions/${made}/message`],
        verb.name,
      );
      assert.match(String(bodyOf(posts(stub)[0]).text), text, verb.name);
    } finally {
      await stub.close();
    }
  }
});

test("f8214c18 row 8: 503 throughout — the same as never back", async () => {
  const stub = await startStubAtrium(() => AWAY);
  try {
    for (const verb of VERBS) {
      await refusesWhenNeverBack(verb, stub.url, stub);
    }
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 4: the probe answers, the post meets a refused port and then 503 — ONE record, ONE accepted message, one delivery_id", async () => {
  const f = makeBox({ requestMib: 4000 });
  const url = await refusedUrl();
  const port = Number(new URL(url).port);
  // Answers the probe, then goes away before the post can connect.
  await startStubAtrium(() => ({ ...NOT_FOUND, last: true }), port);
  const live = start(brief(f), podEnv(f, url), f.root);
  await live.saw(AWAY_LINE);
  assert.doesNotMatch(live.stderr(), NOTHING_YET, "the session exists: no such claim");
  assert.equal(createdRecordIds(f).length, 1);
  let refusals = 2;
  const stub = await startStubAtrium((request) => {
    if (request.method === "POST" && refusals > 0) {
      refusals -= 1;
      return AWAY;
    }
    return atriumUp(request);
  }, port);
  try {
    const result = await live.done;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(answerOf(result).promptQueued, true, result.stdout);
    assert.equal(createdRecordIds(f).length, 1);
    assert.equal(posts(stub).length, 3, "two 503s and the accepted one");
    assert.equal(new Set(posts(stub).map((r) => bodyOf(r).delivery_id)).size, 1);
    assert.match(result.stderr, BACK_LINE);
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 5: the post is accepted and its answer lost — settled by id, not queued twice", async () => {
  const f = makeBox({ requestMib: 4000 });
  const stub = await startStubAtrium((request) => {
    if (request.method === "POST") {
      return { status: 202, never: true };
    }
    return request.url.includes("/delivery/00000000-") ? NOT_FOUND : ACCEPTED;
  });
  try {
    const result = await run(
      brief(f),
      podEnv(f, stub.url, { ACPX_ROUTED_PROMPT_ANSWER_TIMEOUT_MS: "500" }),
      f,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(answerOf(result).promptQueued, true, result.stdout);
    assert.equal(posts(stub).length, 1);
    const id = bodyOf(posts(stub)[0]).delivery_id;
    assert.ok(stub.requests.some((r) => r.method === "GET" && r.url.endsWith(`/delivery/${id}`)));
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 6: atrium answers the post 4xx — not 75, promptQueued false, the session named, not retried", async () => {
  const f = makeBox({ requestMib: 4000 });
  const stub = await startStubAtrium((request) =>
    request.method === "POST" ? { status: 400, body: { error: "no" } } : NOT_FOUND,
  );
  try {
    const result = await run(brief(f), podEnv(f, stub.url), f);
    assert.notEqual(result.code, 0);
    assert.notEqual(result.code, 75);
    assert.equal(answerOf(result).promptQueued, false, result.stdout);
    assert.match(result.stderr, /acpx prompt --seat /u);
    assert.equal(createdRecordIds(f).length, 1);
    assert.equal(posts(stub).length, 1);
    assert.equal(agentStarts(f), 0, "no direct fallback");
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 7: no brief, --sleeping, --created-by-call — atrium away, exit 0 at once and not one request", async () => {
  const stub = await startStubAtrium(() => AWAY);
  const recordId = "6f9a1c2e-0b7d-4c3e-9a8f-1e2d3c4b5a69";
  const callId = "0e1d2c3b-4a59-4687-9a8b-7c6d5e4f3a21";
  try {
    const f = makeBox({ requestMib: 4000 });
    const source = await makeTarget(f);
    const copy = [...base(f), "sessions", "copy", "--from", source];
    const cases = [
      create(f),
      create(f, "--sleeping"),
      create(f, "--record-id", recordId, "--created-by-call", callId),
      [...copy, "--sleeping"],
      [...copy, "--ephemeral"],
    ];
    for (const args of cases) {
      const env = podEnv(f, stub.url, { ACPX_ADMISSION_CLASS: "automation" });
      const result = await run(args, env, f);
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, AWAY_LINE);
    }
    assert.equal(stub.requests.length, 0);
  } finally {
    await stub.close();
  }
});

test("f8214c18: no atrium origin resolves at all — refused at once, nothing created", async () => {
  const f = makeBox({ requestMib: 4000 });
  const result = await run(brief(f), podEnv(f, ""), f);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /no acpx-ui base URL resolved/u);
  assert.deepEqual(createdRecordIds(f), []);
});

test("f8214c18 row 9: the caller is killed during the wait — nothing was created; the same command again makes ONE session and ONE message", async () => {
  const f = makeBox({ requestMib: 4000 });
  const url = await refusedUrl();
  const before = sessionState(f);
  const live = start(brief(f), podEnv(f, url), f.root);
  await live.saw(AWAY_LINE);
  live.kill();
  await live.done;
  assert.deepEqual(sessionState(f), before, "no record, no seat, no index row");
  const stub = await startStubAtrium(atriumUp, Number(new URL(url).port));
  try {
    assert.equal(stub.requests.length, 0, "no message from the killed run");
    const again = await run(brief(f), podEnv(f, url), f);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(createdRecordIds(f).length, 1);
    assert.equal(posts(stub).length, 1);
  } finally {
    await stub.close();
  }
});

test("f8214c18 row 10: the first line comes before the first retry, the second when it goes on; neither without a wait, none under --json-strict", async () => {
  const f = makeBox({ requestMib: 4000 });
  let away = true;
  const stub = await startStubAtrium((request) => (away ? AWAY : atriumUp(request)));
  try {
    // A pause far longer than the check below: the line must not wait for the retry or for progress.
    const live = start(brief(f), podEnv(f, stub.url, { ACPX_CALL_HOME_RETRY_MS: "4000" }), f.root);
    await live.saw(AWAY_LINE);
    assert.equal(stub.requests.length, 1, "said after the first try, before the first retry");
    assert.doesNotMatch(live.stderr(), BACK_LINE);
    away = false;
    const result = await live.done;
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, BACK_LINE);

    const quiet = await run(brief(f), podEnv(f, stub.url), f);
    assert.equal(quiet.code, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, AWAY_LINE);
    assert.doesNotMatch(quiet.stderr, BACK_LINE);

    away = true;
    const strict = await run(["--json-strict", ...brief(f)], podEnv(f, stub.url, SHORT), f);
    assert.equal(strict.code, 75, strict.stdout);
    assert.equal(strict.stderr, "");
    assert.match(strict.stdout, /"reason":"atrium_away"/u);
  } finally {
    await stub.close();
  }
});

test("f8214c18: a full waiting line with atrium away — the LINE's refusal at once, exit 75, not one request to atrium", async () => {
  const f = makeBox({ requestMib: 2048 });
  const broker = await startFakeBroker({
    status: { live: 3, cap: 10 },
  });
  const stub = await startStubAtrium(() => AWAY);
  try {
    const dir = path.join(admissionDir(f), "waiting");
    fs.mkdirSync(dir, { recursive: true });
    const since = new Date().toISOString();
    const items = Array.from({ length: 21 }, (_, i) => ({
      key: `delivery:${i}`,
      kind: "delivery",
      ref: String(i),
      label: "",
      harness: "claude",
      since,
    }));
    fs.writeFileSync(
      path.join(dir, "atrium.json"),
      JSON.stringify({ schema: 1, writer: "atrium-test", writtenAt: since, items }),
    );
    const env = podEnv(f, stub.url, { NV_AGENT_BROKER_URL: broker.url });
    fs.writeFileSync(path.join(env.ACPX_POD_SA_DIR as string, "token"), `${KIT_TOKEN}\n`);
    const result = await run(brief(f), env, f);
    assert.equal(result.code, 75, result.stderr);
    assert.match(result.stderr, /reason=agent_cap .*why=waiting-line/u);
    assert.doesNotMatch(result.stderr, AWAY_LINE);
    assert.equal(stub.requests.length, 0);
    assert.deepEqual(createdRecordIds(f), []);
  } finally {
    await stub.close();
    await broker.close();
  }
});

test("f8214c18 F1: the post's answer is lost and the status says `unknown` (cannot tell) — sent again with the same delivery_id", async () => {
  const f = makeBox({ requestMib: 4000 });
  let lose = true;
  const stub = await startStubAtrium((request) => {
    if (request.method === "POST") {
      const lost = lose;
      lose = false;
      return lost ? { status: 202, never: true } : ACCEPTED;
    }
    return request.url.includes("/delivery/00000000-")
      ? NOT_FOUND
      : { status: 200, body: { state: "unknown" } };
  });
  try {
    const result = await run(
      brief(f),
      podEnv(f, stub.url, { ACPX_ROUTED_PROMPT_ANSWER_TIMEOUT_MS: "500" }),
      f,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(answerOf(result).promptQueued, true, result.stdout);
    assert.equal(posts(stub).length, 2);
    assert.equal(new Set(posts(stub).map((r) => bodyOf(r).delivery_id)).size, 1);
  } finally {
    await stub.close();
  }
});
