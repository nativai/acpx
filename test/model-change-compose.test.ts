import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeApiServer } from "./pod-kit/fake-apiserver.js";
import {
  asAgent,
  type Fixture,
  makeBox,
  type RecordedRequest,
  runCli,
  startStubAtrium,
  type StubAtrium,
  writeAtriumJson,
} from "./umq-rig.js";

// brick c005f028 — a BARE model id on a path that changes the model of an EXISTING session (or sets it
// outside `sessions new`) bypassed the create gate of brick 9ced8148, so it reached pi as typed. pi
// advertises only `openrouter/<slug>` and `session/set_model` needs an exact match: the turn was served
// pi's default and acpx reported "Model floor not met". The paths, enumerated from the code (every
// caller that hands a session a `--model` outside `createSessionFromNewFlags`):
//   SET   `acpx pi set model <id>`                       handleSetModel → setSessionModel
//   P     `acpx pi prompt --model <id>`                  handlePrompt (direct and routed)
//   B     `acpx pi prompt --batch-file` member options   handleBatchPrompt (atrium's one call)
//   C     `acpx pi sessions copy|fork --model <id>`      runSessionCopy + its fork-notice first turn
//   T     `acpx pi sessions new --from-template … --model <id> --prompt …`  runSessionCopy + first turn
//   E     `acpx pi exec --model <id>`                    handleExec → runOnce
//   F     `acpx flow run` with `--model`                 FlowRunner (per node agent)
// Each now goes through `composeModelForSessionChange`, i.e. the create's own gate: a bare id composed,
// a `[bracket]` refused MODEL_BRACKET_NOT_SUPPORTED with the create's message, an already-prefixed id
// byte-identical, and every non-pi harness untouched (no catalogue read, no refusal).
//
// ⚠️ THE AGENT COMMANDS ARE REAL-SHAPED (acpx PROJECT.md): pi `node /opt/pi-acp/dist/index.js` etc., as
// test/first-turn-model.test.ts samples them from the live store — a synthetic `"agent"` would stand
// aside in BOTH directions. The WIRE rows use the mock agent under a `pi-acp/` path segment, which is
// how `harnessIdForAgentCommand` classifies a real pi adapter.

const PI_COMMAND = "node /opt/pi-acp/dist/index.js";
const CODEX_COMMAND = "node /opt/codex-acp/dist/index.js";
const CLAUDE_COMMAND = "node /opt/claude-agent-acp/dist/index.js";
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

const BARE = "deepseek/deepseek-v4.1-flash";
const PREFIXED = `openrouter/${BARE}`;
const OTHER_BARE = "z-ai/glm-5.3-flash";
const OTHER = `openrouter/${OTHER_BARE}`;
const SESSION_URL = "https://atrium.example.test/?session=5e55c0de-0000-4000-8000-0000000000aa";

// The create's own refusal text (src/models/model-slug-validation.ts `assertNoBracketOnProvisioned`).
const BRACKET_MESSAGE =
  /carries a \[high\] suffix, and this harness sends the model id to its provider exactly as typed/u;

/** The env every adapter command resolves through: the real-shaped commands, never the box's. */
function commandEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ACPX_PI_ACP_COMMAND: PI_COMMAND,
    ACPX_CODEX_ACP_COMMAND: CODEX_COMMAND,
    ACPX_CLAUDE_ACP_COMMAND: CLAUDE_COMMAND,
    ...extra,
  };
}

/**
 * A control pod: pod placement, no pod file ⇒ a create is RECORD-ONLY (C1.3). A `set` asks the
 * (fake) API server whether the session has a pod — it has none — and is answered from the record.
 */
function podEnv(rig: Rig, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const { f } = rig;
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  fs.writeFileSync(path.join(sa, "token"), "tok-1\n");
  return asAgent(f, {
    ACPX_SESSION_URL: SESSION_URL,
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    ACPX_POD_API_URL: rig.apiUrl,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
    ...commandEnv(extra),
  });
}

/** An agent's shell OFF pod mode: its prompt for another session is routed through atrium. */
function routedAgentEnv(f: Fixture): NodeJS.ProcessEnv {
  return asAgent(f, { ACPX_SESSION_URL: SESSION_URL, ...commandEnv() });
}

const catalogueRow = (id: string, name: string) => ({
  id,
  name,
  supported_parameters: ["tools"],
  context_length: 1_048_576,
  pricing: { prompt: "0.000001", completion: "0.000002" },
});

/** The catalogue cache every gate reads (never the network): two OpenRouter rows. */
function seedCatalogue(f: Fixture): void {
  fs.mkdirSync(path.join(f.root, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(f.root, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        catalogueRow(BARE, "DeepSeek V4.1 Flash"),
        catalogueRow(OTHER_BARE, "GLM 5.3 Flash"),
      ],
    }),
  );
}

type Rig = { f: Fixture; atrium: StubAtrium; apiUrl: string };

async function withRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const f = makeBox({ requestMib: 4000 });
  seedCatalogue(f);
  const api = await startFakeApiServer({ namespace: "dev-devbox", token: "tok-1", pods: [] });
  const atrium = await startStubAtrium((request: RecordedRequest) => {
    const body = request.body as { delivery_id?: string } | undefined; // none on the GET probe
    return {
      status: 202,
      body: {
        delivery_id: body?.delivery_id,
        from: SESSION_URL,
        to: "recipient",
        status: "queued",
      },
    };
  });
  writeAtriumJson(f, { internalUrl: atrium.url });
  try {
    await run({ f, atrium, apiUrl: api.url });
  } finally {
    await Promise.all([atrium.close(), api.close()]);
  }
}

const work = (f: Fixture) => path.join(f.root, "work");
const recordFile = (f: Fixture, id: string) => path.join(f.root, ".acpx", "sessions", `${id}.json`);

type DiskAcpx = {
  session_options?: { model?: string; model_source?: string };
  current_model_id?: string;
};

function diskAcpx(f: Fixture, id: string): DiskAcpx {
  return (JSON.parse(fs.readFileSync(recordFile(f, id), "utf8")) as { acpx?: DiskAcpx }).acpx ?? {};
}

function recordIds(f: Fixture): string[] {
  return fs
    .readdirSync(path.join(f.root, ".acpx", "sessions"))
    .filter((n) => /^[0-9a-f-]{36}\.json$/u.test(n))
    .map((n) => n.replace(/\.json$/u, ""));
}

const messages = (atrium: StubAtrium) => atrium.requests.filter((r) => r.url.includes("/message"));

function messageModel(m: RecordedRequest | undefined): string | undefined {
  return (m?.body as { task_options?: { sessionOptions?: { model?: string } } } | undefined)
    ?.task_options?.sessionOptions?.model;
}

/** A record-only create in pod mode (nothing spawned): the existing session every row changes. */
async function create(rig: Rig, agent: string, model: string): Promise<string> {
  const { f } = rig;
  const before = new Set(recordIds(f));
  const run = await runCli(
    ["--cwd", work(f), "--approve-all", "--format", "json", "--model", model, agent].concat([
      "sessions",
      "new",
      "--name",
      `${agent}-target`,
    ]),
    podEnv(rig),
    work(f),
  );
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  const created = recordIds(f).filter((id) => !before.has(id));
  assert.equal(created.length, 1, run.stdout);
  return created[0];
}

/** A source a copy can be cut from: it has an ACP session, as a session that has run once does. */
function makeCopyable(f: Fixture, id: string, extra: Record<string, unknown> = {}): void {
  const raw = JSON.parse(fs.readFileSync(recordFile(f, id), "utf8")) as Record<string, unknown>;
  const acpx = { ...(raw.acpx as Record<string, unknown>), sleeping: false };
  fs.writeFileSync(
    recordFile(f, id),
    `${JSON.stringify({ ...raw, ...extra, acp_session_id: randomUUID(), acpx }, null, 2)}\n`,
  );
}

const output = (run: { stdout: string; stderr: string }) => `${run.stdout}\n${run.stderr}`;

// ─── SET: `acpx pi set model <id>` on an existing session (pod mode: a record write) ───────────────

// A routed call runs only from a shared root (`isUnderSharedRoot`), as on a real box — the ee99 rows'
// `/workspace` cwd. Nothing is written there: the pod-less `set` is a write to the rig's record.
const setModel = (rig: Rig, agent: string, id: string, model: string) =>
  runCli(
    ["--format", "json", agent, "set", "model", model, "--session-id", id],
    podEnv(rig),
    "/workspace",
  );

test("c005 SET-1 (RED before the fix): pi `set model <bare>` writes the COMPOSED wire id to the record, never the bare one", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    assert.equal(diskAcpx(rig.f, id).session_options?.model, OTHER, "positive control on the path");
    const run = await setModel(rig, "pi", id, BARE);
    assert.equal(run.code, 0, output(run));
    const acpx = diskAcpx(rig.f, id);
    assert.equal(acpx.session_options?.model, PREFIXED);
    assert.equal(acpx.current_model_id, PREFIXED);
  });
});

test("c005 SET-2 (RED before the fix): pi `set model openrouter:<id>` (the source-prefixed spelling) is composed too", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const run = await setModel(rig, "pi", id, `openrouter:${BARE}`);
    assert.equal(run.code, 0, output(run));
    assert.equal(diskAcpx(rig.f, id).session_options?.model, PREFIXED);
  });
});

test("c005 SET-3 NEGATIVE (RED before the fix): pi `set model <id>[high]` is REFUSED with the create's message, rc 2, and the record is not touched", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const before = fs.readFileSync(recordFile(rig.f, id), "utf8");
    const run = await setModel(rig, "pi", id, `${BARE}[high]`);
    assert.equal(run.code, 2, output(run));
    assert.match(output(run), /MODEL_BRACKET_NOT_SUPPORTED/u);
    assert.match(output(run), BRACKET_MESSAGE);
    assert.equal(fs.readFileSync(recordFile(rig.f, id), "utf8"), before, "record byte-identical");
  });
});

test("c005 SET-4 NEGATIVE (RED before the fix): pi `set model <unknown id>` is refused MODEL_SLUG_UNKNOWN, as the create refuses it", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const before = fs.readFileSync(recordFile(rig.f, id), "utf8");
    const run = await setModel(rig, "pi", id, "deepseek/zzq7-nope");
    assert.equal(run.code, 2, output(run));
    assert.match(output(run), /MODEL_SLUG_UNKNOWN/u);
    assert.equal(fs.readFileSync(recordFile(rig.f, id), "utf8"), before);
  });
});

test("c005 SET-5 (control): pi `set model openrouter/<id>` is written byte-identical", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const run = await setModel(rig, "pi", id, PREFIXED);
    assert.equal(run.code, 0, output(run));
    assert.equal(diskAcpx(rig.f, id).session_options?.model, PREFIXED);
  });
});

test("c005 SET-6 (non-pi untouched, DISCRIMINATING): claude `opus[1m]` and codex `gpt-5.6-sol[high]` are written as typed — the pi gate would refuse both brackets", async () => {
  await withRig(async (rig) => {
    const claude = await create(rig, "claude", "sonnet");
    const c = await setModel(rig, "claude", claude, "opus[1m]");
    assert.equal(c.code, 0, output(c));
    assert.equal(diskAcpx(rig.f, claude).session_options?.model, "opus[1m]");
    const codex = await create(rig, "codex", "gpt-5.6-sol[medium]");
    const x = await setModel(rig, "codex", codex, "gpt-5.6-sol[high]");
    assert.equal(x.code, 0, output(x));
    assert.equal(diskAcpx(rig.f, codex).session_options?.model, "gpt-5.6-sol[high]");
  });
});

// ─── P: `acpx pi prompt --model <id>` — the routed turn (an agent's prompt goes through atrium) ──────

const promptWithModel = (rig: Rig, agent: string, id: string, model: string) =>
  runCli(
    ["--approve-all", "--format", "json", "--model", model, agent, "prompt"].concat([
      "--session-id",
      id,
      "--no-wait",
      "go",
    ]),
    routedAgentEnv(rig.f),
    work(rig.f),
  );

test("c005 P-1 (RED before the fix): pi `prompt --model <bare>` queues the turn with the COMPOSED wire id", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const run = await promptWithModel(rig, "pi", id, BARE);
    assert.equal(run.code, 0, output(run));
    const sent = messages(rig.atrium);
    assert.equal(sent.length, 1, "the turn was routed through atrium (positive control)");
    assert.equal(messageModel(sent[0]), PREFIXED);
  });
});

test("c005 P-2 NEGATIVE (RED before the fix): pi `prompt --model <id>[high]` is refused with the create's message, rc 2, and NOTHING is queued", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const run = await promptWithModel(rig, "pi", id, `${BARE}[high]`);
    assert.equal(run.code, 2, output(run));
    assert.match(output(run), /MODEL_BRACKET_NOT_SUPPORTED/u);
    assert.match(output(run), BRACKET_MESSAGE);
    assert.equal(messages(rig.atrium).length, 0);
  });
});

test("c005 P-3 (control): pi `prompt --model openrouter/<id>` queues it byte-identical", async () => {
  await withRig(async (rig) => {
    const id = await create(rig, "pi", OTHER);
    const run = await promptWithModel(rig, "pi", id, PREFIXED);
    assert.equal(run.code, 0, output(run));
    assert.equal(messageModel(messages(rig.atrium)[0]), PREFIXED);
  });
});

test("c005 P-4 (non-pi untouched, DISCRIMINATING): claude `--model opus[1m]` and codex `--model gpt-5.6-sol[high]` ride the turn as typed", async () => {
  await withRig(async (rig) => {
    const claude = await create(rig, "claude", "sonnet");
    const c = await promptWithModel(rig, "claude", claude, "opus[1m]");
    assert.equal(c.code, 0, output(c));
    const codex = await create(rig, "codex", "gpt-5.6-sol[medium]");
    const x = await promptWithModel(rig, "codex", codex, "gpt-5.6-sol[high]");
    assert.equal(x.code, 0, output(x));
    const sent = messages(rig.atrium);
    assert.equal(sent.length, 2);
    assert.equal(messageModel(sent[0]), "opus[1m]");
    assert.equal(messageModel(sent[1]), "gpt-5.6-sol[high]");
  });
});

// ─── C / T: `sessions copy --model` and `--from-template --model` — the record AND the first turn ────

async function copyWithModel(rig: Rig, agent: string, source: string, model: string) {
  const { f } = rig;
  const before = new Set(recordIds(f));
  const run = await runCli(
    ["--approve-all", "--format", "json", "--model", model, agent, "sessions", "copy"].concat([
      "--from",
      source,
    ]),
    podEnv(rig),
    work(f),
  );
  const created = recordIds(f).filter((id) => !before.has(id));
  return { run, created };
}

test("c005 C-1 (RED before the fix): pi `sessions copy --model <bare>` — the copy's record AND its fork-notice first turn carry the COMPOSED id", async () => {
  await withRig(async (rig) => {
    const source = await create(rig, "pi", OTHER);
    makeCopyable(rig.f, source);
    const { run, created } = await copyWithModel(rig, "pi", source, BARE);
    assert.equal(run.code, 0, output(run));
    assert.equal(created.length, 1, output(run));
    assert.equal(diskAcpx(rig.f, created[0]).session_options?.model, PREFIXED);
    const sent = messages(rig.atrium);
    assert.equal(sent.length, 1, "the fork notice was queued (positive control)");
    const model = messageModel(sent[0]);
    assert.ok(
      model === undefined || model === PREFIXED,
      `first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});

test("c005 C-2 NEGATIVE (RED before the fix): pi `sessions copy --model <id>[high]` is refused with the create's message — no record, nothing queued", async () => {
  await withRig(async (rig) => {
    const source = await create(rig, "pi", OTHER);
    makeCopyable(rig.f, source);
    const { run, created } = await copyWithModel(rig, "pi", source, `${BARE}[high]`);
    assert.equal(run.code, 2, output(run));
    assert.match(output(run), /MODEL_BRACKET_NOT_SUPPORTED/u);
    assert.match(output(run), BRACKET_MESSAGE);
    assert.deepEqual(created, [], "no copy was made");
    assert.equal(messages(rig.atrium).length, 0);
  });
});

test("c005 C-3 (control): pi `sessions copy --model openrouter/<id>` — record and first turn byte-identical", async () => {
  await withRig(async (rig) => {
    const source = await create(rig, "pi", OTHER);
    makeCopyable(rig.f, source);
    const { run, created } = await copyWithModel(rig, "pi", source, PREFIXED);
    assert.equal(run.code, 0, output(run));
    assert.equal(diskAcpx(rig.f, created[0]).session_options?.model, PREFIXED);
    const model = messageModel(messages(rig.atrium)[0]);
    assert.ok(model === undefined || model === PREFIXED, String(model));
  });
});

test("c005 C-4 (non-pi untouched, DISCRIMINATING): codex `sessions copy --model gpt-5.6-sol[high]` — record and first turn as typed", async () => {
  await withRig(async (rig) => {
    const source = await create(rig, "codex", "gpt-5.6-sol[medium]");
    makeCopyable(rig.f, source);
    const { run, created } = await copyWithModel(rig, "codex", source, "gpt-5.6-sol[high]");
    assert.equal(run.code, 0, output(run));
    assert.equal(diskAcpx(rig.f, created[0]).session_options?.model, "gpt-5.6-sol[high]");
    const model = messageModel(messages(rig.atrium)[0]);
    assert.ok(model === undefined || model === "gpt-5.6-sol[high]", String(model));
  });
});

test("c005 T-1 (RED before the fix): pi `sessions new --from-template <t> --model <bare> --prompt …` — the record AND the first turn carry the COMPOSED id", async () => {
  await withRig(async (rig) => {
    const template = await create(rig, "pi", OTHER);
    makeCopyable(rig.f, template, { template: { enabled: true } });
    const before = new Set(recordIds(rig.f));
    const run = await runCli(
      ["--approve-all", "--format", "json", "--model", BARE, "pi", "sessions", "new"].concat([
        "--from-template",
        template,
        "--prompt",
        "do the work",
      ]),
      podEnv(rig),
      work(rig.f),
    );
    assert.equal(run.code, 0, output(run));
    const created = recordIds(rig.f).filter((id) => !before.has(id));
    assert.equal(created.length, 1, output(run));
    assert.equal(diskAcpx(rig.f, created[0]).session_options?.model, PREFIXED);
    const sent = messages(rig.atrium);
    assert.equal(sent.length, 1, "the first turn was queued (positive control)");
    const model = messageModel(sent[0]);
    assert.ok(
      model === undefined || model === PREFIXED,
      `first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});

// ─── WIRE: a pi-classified mock adapter, off pod mode — which id reached `session/set_model` ─────────

type Wire = { f: Fixture; opsLog: string; env: NodeJS.ProcessEnv };

function wireRig(): Wire {
  const f = makeBox({ requestMib: 4000 });
  seedCatalogue(f);
  const dir = path.join(f.root, "adapters", "pi-acp");
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "index.js");
  fs.symlinkSync(MOCK_AGENT_PATH, entry);
  const opsLog = path.join(f.root, "pi-ops.ndjson");
  const piMock = [
    `node ${JSON.stringify(entry)}`,
    "--supports-load-session",
    `--extra-models ${PREFIXED},${OTHER}`,
    `--operation-log ${JSON.stringify(opsLog)}`,
  ].join(" ");
  return { f, opsLog, env: { ...f.env, ...commandEnv({ ACPX_PI_ACP_COMMAND: piMock }) } };
}

function setModelIds(wire: Wire): string[] {
  if (!fs.existsSync(wire.opsLog)) {
    return [];
  }
  return fs
    .readFileSync(wire.opsLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method?: string; modelId?: string })
    .filter((op) => op.method === "session/set_model")
    .map((op) => String(op.modelId));
}

async function wireCreate(wire: Wire): Promise<string> {
  const before = new Set(recordIds(wire.f));
  const run = await runCli(
    ["--cwd", work(wire.f), "--approve-all", "--format", "json", "--model", OTHER, "pi"].concat([
      "sessions",
      "new",
    ]),
    wire.env,
    work(wire.f),
  );
  assert.equal(run.code, 0, output(run));
  const created = recordIds(wire.f).filter((id) => !before.has(id));
  assert.equal(created.length, 1);
  return created[0];
}

test("c005 WIRE-P (RED before the fix): pi `prompt --model <bare>` on a live session — `session/set_model` carries the COMPOSED id, never the bare one", async () => {
  const wire = wireRig();
  const id = await wireCreate(wire);
  const run = await runCli(
    ["--approve-all", "--format", "json", "--model", BARE, "pi", "prompt"].concat([
      "--session-id",
      id,
      "go",
    ]),
    wire.env,
    work(wire.f),
  );
  assert.equal(run.code, 0, output(run));
  const ids = setModelIds(wire);
  assert.ok(ids.includes(PREFIXED), `set_model ids: ${JSON.stringify(ids)}`);
  assert.equal(ids.includes(BARE), false, `the bare id reached the wire: ${JSON.stringify(ids)}`);
  assert.equal(diskAcpx(wire.f, id).current_model_id, PREFIXED);
});

test("c005 WIRE-E (RED before the fix): pi `exec --model <bare>` — `session/set_model` carries the COMPOSED id", async () => {
  const wire = wireRig();
  const run = await runCli(
    ["--cwd", work(wire.f), "--approve-all", "--format", "json", "--model", BARE, "pi"].concat([
      "exec",
      "go",
    ]),
    wire.env,
    work(wire.f),
  );
  assert.equal(run.code, 0, output(run));
  const ids = setModelIds(wire);
  assert.ok(ids.includes(PREFIXED), `set_model ids: ${JSON.stringify(ids)}`);
  assert.equal(ids.includes(BARE), false, `the bare id reached the wire: ${JSON.stringify(ids)}`);
});

test("c005 WIRE-E2 NEGATIVE (RED before the fix): pi `exec --model <id>[high]` is refused with the create's message before any adapter starts", async () => {
  const wire = wireRig();
  const run = await runCli(
    ["--cwd", work(wire.f), "--approve-all", "--format", "json", "--model", `${BARE}[high]`].concat(
      ["pi", "exec", "go"],
    ),
    wire.env,
    work(wire.f),
  );
  assert.equal(run.code, 2, output(run));
  assert.match(output(run), BRACKET_MESSAGE);
  assert.equal(fs.existsSync(wire.opsLog), false, "no adapter was started");
});

/** Polls the ops log: a `--no-wait` turn runs in a detached owner, after the CLI returned. */
async function waitForSetModel(wire: Wire, id: string, timeoutMs = 60_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ids = setModelIds(wire);
    if (ids.includes(id) || ids.includes(BARE)) {
      return ids;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return setModelIds(wire);
}

test("c005 WIRE-SET (RED before the fix): pi `set model <bare>` on a live session — the record holds the COMPOSED id and the next turn's `session/set_model` carries it", async () => {
  const wire = wireRig();
  const id = await wireCreate(wire);
  const set = await runCli(
    ["--format", "json", "pi", "set", "model", BARE, "--session-id", id],
    wire.env,
    work(wire.f),
  );
  assert.equal(set.code, 0, output(set));
  assert.equal(diskAcpx(wire.f, id).session_options?.model, PREFIXED);
  const turn = await runCli(
    ["--approve-all", "--format", "json", "pi", "prompt", "--session-id", id, "go"],
    wire.env,
    work(wire.f),
  );
  assert.equal(turn.code, 0, output(turn));
  const ids = setModelIds(wire);
  assert.ok(ids.includes(PREFIXED), `set_model ids: ${JSON.stringify(ids)}`);
  assert.equal(ids.includes(BARE), false, `the bare id reached the wire: ${JSON.stringify(ids)}`);
});

test("c005 WIRE-B (RED before the fix): a `--batch-file` member whose own options carry a bare `--model` — `session/set_model` carries the COMPOSED id", async () => {
  const wire = wireRig();
  const id = await wireCreate(wire);
  const batch = JSON.stringify({
    v: 1,
    messages: [
      {
        messageId: "11111111-1111-4111-8111-aaaaaaaaaaaa",
        prompt: [{ type: "text", text: "go" }],
        options: { sessionOptions: { model: BARE, modelSource: "explicit" } },
      },
    ],
  });
  const run = await runCli(
    ["--approve-all", "--format", "json", "pi", "prompt", "--session-id", id].concat([
      "--no-wait",
      "--batch-file",
      "-",
    ]),
    wire.env,
    work(wire.f),
    batch,
  );
  assert.equal(run.code, 0, output(run));
  const ids = await waitForSetModel(wire, PREFIXED);
  assert.ok(ids.includes(PREFIXED), `set_model ids: ${JSON.stringify(ids)}`);
  assert.equal(ids.includes(BARE), false, `the bare id reached the wire: ${JSON.stringify(ids)}`);
});

test("c005 WIRE-F (RED before the fix): `flow run --model <bare>` with a pi node — `session/set_model` carries the COMPOSED id", async () => {
  const wire = wireRig();
  const flowPath = path.join(wire.f.root, "model.flow.ts");
  fs.writeFileSync(
    flowPath,
    [
      'import { acp, defineFlow } from "acpx/flows";',
      "",
      "export default defineFlow({",
      '  name: "c005-model-flow",',
      '  startAt: "ask",',
      "  nodes: {",
      "    ask: acp({",
      '      prompt: () => "hello",',
      "      parse: (text) => ({ reply: text }),",
      "    }),",
      "  },",
      "  edges: [],",
      "});",
      "",
    ].join("\n"),
  );
  const run = await runCli(
    ["--approve-all", "--cwd", work(wire.f), "--format", "json", "--model", BARE].concat([
      "flow",
      "run",
      flowPath,
      "--default-agent",
      "pi",
    ]),
    wire.env,
    work(wire.f),
  );
  assert.equal(run.code, 0, output(run));
  const ids = setModelIds(wire);
  assert.ok(ids.includes(PREFIXED), `set_model ids: ${JSON.stringify(ids)}`);
  assert.equal(ids.includes(BARE), false, `the bare id reached the wire: ${JSON.stringify(ids)}`);
});
