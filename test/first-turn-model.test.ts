import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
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

// brick 370fb13b — a create's FIRST PROMPT was sent with the RAW `--model`, not the id the create resolved.
//
// Production, konsiq, acpx 6015c64a: `--model deepseek/deepseek-v4.1-flash pi sessions new … --prompt <text>`
// in pod mode. `validateSessionModelFlags` composes `openrouter/<id>` for the RECORD (brick 9ced8148), and
// `deliverHandoffPrompt` then re-read the flags from the raw command line, so `routedTaskOptions` queued the
// BARE id as the first message's `sessionOptions.model`. The owner applies a per-turn model and refused it
// (MODEL_NOT_ADVERTISED: pi advertises only `openrouter/<slug>`). The same create WITHOUT `--prompt`, then
// `acpx pi prompt`, served — the prompt line carries no `--model`.
//
// The guarantee pinned here, for EVERY harness: the model on a create's first message is the model the
// create wrote into the record (`.acpx.session_options.model`) — never the raw flag when the two differ.
//
// ⚠️ THE AGENT COMMANDS ARE THE REAL ONES, NOT SYNTHETIC: sampled from this box's live store (2026-11-30) —
// pi `00158772-e958-420e-ad55-83e0cc6ce6d4` → `node /opt/pi-acp/dist/index.js`, codex
// `019edbeb-53e3-7a83-a3d0-ab305b914d2a` → `node /opt/codex-acp/dist/index.js`, claude
// `00005636-1254-481e-ac59-e70d0186c888` → `node /opt/claude-agent-acp/dist/index.js`. The adapter-keyed
// predicates (`harnessIdForAgentCommand`) classify on that shape, so a fixture command like `"agent"` would
// stand aside for every row and go green in both directions. The registry's own pi resolution depends on
// whether THIS box has built `/opt/pi-acp`, so the rows pin each adapter's command through its env seam.
const PI_COMMAND = "node /opt/pi-acp/dist/index.js";
const CODEX_COMMAND = "node /opt/codex-acp/dist/index.js";
const CLAUDE_COMMAND = "node /opt/claude-agent-acp/dist/index.js";

const BARE = "deepseek/deepseek-v4.1-flash";
const PREFIXED = `openrouter/${BARE}`;
const SESSION_URL = "https://atrium.example.test/?session=5e55c0de-0000-4000-8000-0000000000aa";

type Created = { acpxRecordId: string };
type FirstMessageOptions =
  | { sessionOptions?: { model?: string; modelSource?: string } }
  | undefined;

/** A control pod's env: pod placement, no pod file ⇒ a RECORD-ONLY create (C1.3), nothing spawned. */
function podEnv(f: Fixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const sa = path.join(f.root, "serviceaccount");
  fs.mkdirSync(sa, { recursive: true });
  fs.writeFileSync(path.join(sa, "namespace"), "dev-devbox\n");
  return asAgent(f, {
    ACPX_SESSION_URL: SESSION_URL,
    ACPX_OWNER_PLACEMENT: "pod",
    ACPX_POD_TEST_HOME: f.root,
    ACPX_POD_SA_DIR: sa,
    NV_POD_NAME: "dev-server-0",
    NV_POD_UID: "00000000-0000-0000-0000-000000000001",
    NV_NODE_NAME: "node-a",
    ACPX_PI_ACP_COMMAND: PI_COMMAND,
    ACPX_CODEX_ACP_COMMAND: CODEX_COMMAND,
    ACPX_CLAUDE_ACP_COMMAND: CLAUDE_COMMAND,
    ...extra,
  });
}

/** The catalogue cache the create path reads (never the network): one OpenRouter row, plus the claude plan rows. */
function seedCatalogue(f: Fixture): void {
  fs.mkdirSync(path.join(f.root, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(f.root, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        {
          id: BARE,
          name: "DeepSeek V4.1 Flash",
          supported_parameters: ["tools"],
          context_length: 1_048_576,
          pricing: { prompt: "0.000001", completion: "0.000002" },
        },
      ],
    }),
  );
}

function acceptingAtrium(): Promise<StubAtrium> {
  return startStubAtrium((request: RecordedRequest) => {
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
}

type Rig = { f: Fixture; atrium: StubAtrium };

async function withRig(
  options: { cold?: boolean },
  run: (rig: Rig) => Promise<void>,
): Promise<void> {
  const f = makeBox({ requestMib: 4000 });
  if (options.cold !== true) {
    seedCatalogue(f);
  }
  const atrium = await acceptingAtrium();
  writeAtriumJson(f, { internalUrl: atrium.url });
  try {
    await run({ f, atrium });
  } finally {
    await atrium.close();
  }
}

const createArgs = (f: Fixture, global: string[], agent: string, tail: string[]): string[] => [
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
  ...global,
  ...(agent === "" ? [] : [agent]),
  "sessions",
  "new",
  "--name",
  "child",
  ...tail,
];

/** Runs the create and returns the created record's id, its stored model, and the queued first messages. */
async function create(
  rig: Rig,
  global: string[],
  agent: string,
  tail: string[],
  env: NodeJS.ProcessEnv = {},
) {
  const { f, atrium } = rig;
  const run = await runCli(
    createArgs(f, global, agent, tail),
    podEnv(f, env),
    path.join(f.root, "work"),
  );
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  const created = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Created;
  assert.match(created.acpxRecordId, /^[0-9a-f-]{36}$/u, run.stdout);
  const record = JSON.parse(
    fs.readFileSync(path.join(f.root, ".acpx", "sessions", `${created.acpxRecordId}.json`), "utf8"),
  ) as { acpx?: { session_options?: { model?: string; model_source?: string } } };
  const messages = atrium.requests.filter((r) => r.url.includes("/message"));
  return {
    id: created.acpxRecordId,
    storedModel: record.acpx?.session_options?.model,
    messages,
    firstModel: (m: RecordedRequest | undefined): string | undefined =>
      (m?.body as { task_options?: FirstMessageOptions } | undefined)?.task_options?.sessionOptions
        ?.model,
  };
}

// ─── PATH P — the defect: a bare id on pi + a first prompt ───────────────────────────────────────

test("370f P1 (RED before the fix): pi, bare --model + first prompt — the queued first message carries the COMPOSED id, never the bare one", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", BARE], "pi", ["--prompt", "do the work"]);
    assert.equal(out.storedModel, PREFIXED, "the create composed the wire id into the record");
    assert.equal(out.messages.length, 1, "the first message was queued in atrium");
    const model = out.firstModel(out.messages[0]);
    assert.notEqual(model, BARE, "the raw flag must never ride the first turn");
    assert.ok(
      model === undefined || model === PREFIXED,
      `first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});

test("370f P2 (RED before the fix): the same create through --prompt-file carries the composed id too", async () => {
  await withRig({}, async (rig) => {
    fs.writeFileSync(path.join(rig.f.root, "work", "brief.md"), "the brief\n");
    const out = await create(rig, ["--model", BARE], "pi", ["--prompt-file", "brief.md"]);
    assert.equal(out.storedModel, PREFIXED);
    const model = out.firstModel(out.messages[0]);
    assert.ok(
      model === undefined || model === PREFIXED,
      `first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});

test("370f P3 (RED before the fix): `openrouter:<id>` — the source-prefixed spelling — is composed on the first turn as well", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", `openrouter:${BARE}`], "pi", ["--prompt", "go"]);
    assert.equal(out.storedModel, PREFIXED);
    assert.equal(out.firstModel(out.messages[0]), PREFIXED);
  });
});

// ─── the controls: what must not change ──────────────────────────────────────────────────────────

test("370f N1 (PATH N, control): a create with NO prompt composes the record and queues nothing — the later `prompt` line carries no --model of its own", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", BARE], "pi", []);
    assert.equal(out.storedModel, PREFIXED, "the record holds the composed wire id");
    assert.equal(out.messages.length, 0, "no first message, nothing queued");
    // The `acpx pi prompt` that follows names no `--model`, so its per-turn options carry none and
    // the record's value rules — which is why this path always served. (Its routing is held by
    // test/prompt-routing.test.ts "task_options carry what THIS command line asked … and nothing it did not".)
  });
});

test("370f N2 (control): an already-prefixed id on pi is byte-identical in the record AND on the first turn", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", PREFIXED], "pi", ["--prompt", "go"]);
    assert.equal(out.storedModel, PREFIXED);
    assert.equal(out.firstModel(out.messages[0]), PREFIXED);
  });
});

test("370f N3 (control): a raw --agent override stands validation aside — the bare id is as typed, in the record and on the first turn", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", BARE, "--agent", PI_COMMAND], "", ["--prompt", "go"]);
    assert.equal(out.storedModel, BARE, "raw --agent: nothing composed");
    assert.equal(out.firstModel(out.messages[0]), BARE, "as typed");
  });
});

test("370f N4 (control): a COLD catalogue cache stands aside — the bare id is as typed on both (nothing resolved, nothing to substitute)", async () => {
  await withRig({ cold: true }, async (rig) => {
    const out = await create(rig, ["--model", BARE], "pi", ["--prompt", "go"]);
    assert.equal(out.storedModel, BARE);
    assert.equal(out.firstModel(out.messages[0]), BARE);
  });
});

test("370f N5 (control): a create with no --model puts no model on the first turn", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, [], "pi", ["--prompt", "go"]);
    assert.equal(out.messages.length, 1);
    assert.equal(out.firstModel(out.messages[0]), undefined);
  });
});

test("370f C1 (claude control): the first turn's model is what the create stored — whatever the create resolved", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", "sonnet"], "claude", ["--prompt", "go"]);
    assert.equal(out.messages.length, 1);
    assert.ok(out.storedModel, "the create stored a model");
    assert.equal(out.firstModel(out.messages[0]), out.storedModel);
  });
});

test("370f C2 (codex control, the fused [rung]): the first turn's model is what the create stored", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", "gpt-5.6-sol[medium]"], "codex", ["--prompt", "go"]);
    assert.equal(out.messages.length, 1);
    assert.equal(out.storedModel, "gpt-5.6-sol[medium]");
    assert.equal(out.firstModel(out.messages[0]), out.storedModel);
  });
});

// ─── TE rows (independent test-engineer, brick 370fb13b) — cases nobody listed ───────────────────
// Each row asserts the property the fix exists for: the model on the create's first message is the
// model the create stored. TE1 is the one control above C1/C2 that DISCRIMINATES: C1 (`sonnet`) and C2
// (`gpt-5.6-sol[medium]`) are typed exactly as stored, so they hold with or without the fix.

function firstSessionOptions(m: RecordedRequest | undefined): Record<string, unknown> | undefined {
  return (m?.body as { task_options?: { sessionOptions?: Record<string, unknown> } } | undefined)
    ?.task_options?.sessionOptions;
}

test("370f TE1 (claude, DISCRIMINATING): `claude-subscription:sonnet` is stored as `sonnet` and the first turn carries `sonnet`, never the prefixed spelling", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", "claude-subscription:sonnet"], "claude", [
      "--prompt",
      "go",
    ]);
    assert.equal(out.storedModel, "sonnet", "the create resolved the source prefix away");
    assert.equal(out.messages.length, 1);
    assert.equal(out.firstModel(out.messages[0]), "sonnet");
  });
});

test("370f TE2 (codex stands aside): `--model gpt-5.6-sol --reasoning-effort high` — the first turn carries no rung the record does not hold", async () => {
  await withRig({}, async (rig) => {
    const out = await create(
      rig,
      ["--model", "gpt-5.6-sol", "--reasoning-effort", "high"],
      "codex",
      ["--prompt", "go"],
    );
    assert.equal(out.messages.length, 1);
    assert.equal(out.firstModel(out.messages[0]), out.storedModel);
  });
});

test("370f TE3 (pi + --reasoning-effort beside --model): the first turn carries the composed id; the effort stays the record's", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", BARE, "--reasoning-effort", "high"], "pi", [
      "--prompt",
      "go",
    ]);
    assert.equal(out.storedModel, PREFIXED);
    assert.equal(out.messages.length, 1);
    const first = firstSessionOptions(out.messages[0]);
    assert.equal(first?.model, PREFIXED, "the model follows the record");
    // The record holds the effort; the queued first turn carries none, so the owner's merge keeps the
    // record's value — effort cannot diverge from the record on this path.
    const record = JSON.parse(
      fs.readFileSync(path.join(rig.f.root, ".acpx", "sessions", `${out.id}.json`), "utf8"),
    ) as { acpx?: { session_options?: { effort?: string } } };
    assert.equal(record.acpx?.session_options?.effort, "high", "the record holds the effort");
    assert.equal(first?.reasoningEffort, undefined, "the first turn carries no effort of its own");
  });
});

test("370f TE4 (pi, whitespace around the id): ` <bare> ` is composed on the record and the first turn alike", async () => {
  await withRig({}, async (rig) => {
    const out = await create(rig, ["--model", ` ${BARE} `], "pi", ["--prompt", "go"]);
    assert.equal(out.storedModel, PREFIXED);
    assert.equal(out.firstModel(out.messages[0]), PREFIXED);
  });
});

test("370f TE5 (pi, --model + --from + first prompt): refused before anything exists — no record, nothing queued, so no first turn can carry a model", async () => {
  await withRig({}, async (rig) => {
    const parent = await create(rig, ["--model", PREFIXED], "pi", []);
    const sessionsDir = path.join(rig.f.root, ".acpx", "sessions");
    const recordsBefore = fs
      .readdirSync(sessionsDir)
      .filter((n) => /^[0-9a-f-]{36}\.json$/u.test(n));
    const { f } = rig;
    const run = await runCli(
      createArgs(f, ["--model", BARE], "pi", ["--from", parent.id, "--prompt", "go"]),
      podEnv(f),
      path.join(f.root, "work"),
    );
    assert.equal(run.code, 2, `${run.stderr}\n${run.stdout}`);
    assert.match(`${run.stdout}${run.stderr}`, /cannot be combined with --from/u);
    const recordsAfter = fs
      .readdirSync(sessionsDir)
      .filter((n) => /^[0-9a-f-]{36}\.json$/u.test(n));
    assert.deepEqual(recordsAfter.toSorted(), recordsBefore.toSorted(), "no record was created");
    assert.equal(
      rig.atrium.requests.filter((r) => r.url.includes("/message")).length,
      0,
      "nothing was queued",
    );
  });
});

test("370f TE7 (json output): the pi bare create with a first prompt still answers one parseable line naming the record and promptQueued", async () => {
  await withRig({}, async (rig) => {
    const { f } = rig;
    const run = await runCli(
      createArgs(f, ["--model", BARE], "pi", ["--prompt", "go"]),
      podEnv(f),
      path.join(f.root, "work"),
    );
    assert.equal(run.code, 0, run.stderr);
    const lines = run.stdout.trim().split("\n");
    const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    assert.match(String(last.acpxRecordId), /^[0-9a-f-]{36}$/u);
    assert.equal(last.promptQueued, true, run.stdout);
  });
});

// ─── brick 370fb13b, reopened (authority #19): the SAME create from a control shell and from inside an agent ───
//
// Which path each leg takes through `deliverHandoffPrompt` (src/cli/command-handlers.ts):
//   both legs   → `isRecordOnlyCreate()` (pod placement, no pod file) → `postFirstMessageToAtrium`;
//   (b) agent   → `resolveLedgerCaller()` finds ACPX_SESSION_URL / ACPX_SESSION_RECORD_ID and `readAtriumJson()`
//                 finds a fresh atrium.json → `runRoutedPrompt` with `routedTaskOptions(...)`: the message carries
//                 `task_options.sessionOptions.model` — the only place a raw `--model` could ride (the 370f defect);
//   (a) control → no caller → `deliverActivationNotice`: POST `{text, from:"acpx:first-message"}` to the
//                 internal origin — a body with NO `task_options` at all, so no model of any kind can ride it.
// `maybeRouteAgentPrompt` is NOT reached by either leg in pod mode (it is the non-pod branch below the
// `isRecordOnlyCreate()` return).

/** The identity an agent's own shell carries into an `acpx … sessions new`. */
const AGENT_IDENTITY: NodeJS.ProcessEnv = {
  ACPX_SESSION_URL: SESSION_URL,
  ACPX_SESSION_NAME: "an agent",
  ACPX_SEAT_URL: "https://atrium.example.test/?seat=11111111-1111-4111-8111-111111111111",
  ACPX_SESSION_RECORD_ID: "5e55c0de-0000-4000-8000-0000000000aa",
};

/** A control shell: no caller identity at all, as atrium's `withoutCallerIdentity` and a person's terminal have it. */
function controlShellEnv(atriumUrl: string): NodeJS.ProcessEnv {
  const gone = Object.fromEntries(
    [
      "ACPX_SESSION_URL",
      "ACPX_SESSION_NAME",
      "ACPX_SEAT_URL",
      "ACPX_SESSION_RECORD_ID",
      "ACPX_PARENT_SESSION_URL",
      "ACPX_PARENT_SEAT_URL",
    ].map((name) => [name, undefined]),
  );
  // The notice has no atrium.json to find: it resolves the internal origin from this variable.
  return { ...gone, ACPX_UI_INTERNAL_URL: atriumUrl };
}

async function createLeg(rig: Rig, env: NodeJS.ProcessEnv) {
  const { f, atrium } = rig;
  const full = podEnv(f, env);
  for (const [name, value] of Object.entries(full)) {
    if (value === undefined) {
      delete full[name];
    }
  }
  const run = await runCli(
    createArgs(f, ["--model", BARE], "pi", ["--prompt", "do the work"]),
    full,
    path.join(f.root, "work"),
  );
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  const created = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Created;
  const record = JSON.parse(
    fs.readFileSync(path.join(f.root, ".acpx", "sessions", `${created.acpxRecordId}.json`), "utf8"),
  ) as { acpx?: { session_options?: { model?: string } } };
  const messages = atrium.requests.filter((r) => r.url.includes("/message"));
  assert.equal(messages.length, 1, "exactly one first message was queued in atrium");
  const body = messages[0]?.body as {
    from?: string;
    text?: string;
    task_options?: FirstMessageOptions;
  };
  return { stored: record.acpx?.session_options?.model, body };
}

test("370f L1b: a bare Pi id + --prompt in pod mode, from INSIDE an agent's session (the routed path) — the queued first message carries the COMPOSED id or none", async () => {
  await withRig({}, async (rig) => {
    const agent = await createLeg(rig, AGENT_IDENTITY);
    assert.equal(agent.stored, PREFIXED, "the record holds the composed id");
    assert.equal(agent.body.text, "do the work");
    assert.notEqual(
      agent.body.from,
      "acpx:first-message",
      "went the agent-send route, not the notice",
    );
    const model = agent.body.task_options?.sessionOptions?.model;
    assert.ok(
      model === undefined || model === PREFIXED,
      `agent leg: first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});

test("370f L1a: the same create from a CONTROL SHELL (no ACPX_SESSION_* / seat / parent env; the activation-notice path) — the queued first message carries the COMPOSED id or none", async () => {
  await withRig({}, async (rig) => {
    const control = await createLeg(rig, controlShellEnv(rig.atrium.url));
    assert.equal(control.stored, PREFIXED, "the record holds the composed id");
    assert.equal(control.body.from, "acpx:first-message", "went the first-message notice path");
    assert.equal(control.body.text, "do the work");
    const model = control.body.task_options?.sessionOptions?.model;
    assert.ok(
      model === undefined || model === PREFIXED,
      `control leg: first-turn model must be the composed id or none, got ${String(model)}`,
    );
  });
});
