import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  depthMechanismForAgentCommand,
  harnessIdForAgentCommand,
  listHarnessCapabilities,
} from "../src/acp/harness-capabilities.js";
import { buildCatalogue } from "../src/models/catalogue.js";
import { harnessNativeModels, type NativeModel } from "../src/models/harness-models.js";
import {
  composeEffectiveModelId,
  isModelValidatedAgent,
  ModelSlugError,
  parseModelRef,
  validateModelSelection,
  validateSessionModelFlags,
} from "../src/models/model-slug-validation.js";
import type { CanonicalDepthLevel, ModelCatalogue } from "../src/models/types.js";
import { entitleAll } from "./entitlement-test-helpers.js";

const META = { fetchedAt: "2026-09-04T00:00:00.000Z", stale: false, error: null };

function codexFixture(id: string, efforts: CanonicalDepthLevel[]): NativeModel {
  return {
    key: `chatgpt:${id}`,
    source: "chatgpt",
    id,
    name: id,
    vendor: "openai",
    description: "adapter advertisement fixture",
    contextLength: null,
    tools: true,
    billing: {
      kind: "plan",
      inPerM: null,
      outPerM: null,
      cacheReadPerM: null,
      cacheWritePerM: null,
      account: "chatgpt",
    },
    depth: { kind: "ladder", levels: efforts, default: "medium", mandatory: true },
    badges: [],
    aliasTarget: null,
    equivalentTo: [],
    createdAt: null,
    selectable: true,
    unavailableReasons: [],
    availability: {},
    favorite: false,
    favoritedAt: null,
    agentTypes: ["codex"],
  };
}

const CODEX_FIXTURES = [
  codexFixture("gpt-5.6-sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
  codexFixture("gpt-5.6-luna", ["low", "medium", "high", "xhigh", "max"]),
];

/**
 * The slug used by the legs that go through `loadCatalogue` inside the CLI and so
 * cannot take an injected allowed set.
 *
 * ⚠️ **IT NO LONGER HAS TO BE "ENTITLED", AND THAT IS THE POINT OF brick ecfb0461.**
 * Under the old two-list design this had to be read out of a hardcoded module or the
 * row would be refused by acpx's own copy of the policy. There is no such copy now:
 * the allowed set comes from the box key, these legs run under an isolated
 * `ACPX_STATE_HOME` with no `providers.json`, and the suite bootstrap forbids the
 * network read outright (`test/box-env-scrub.ts`). So the set reads UNKNOWN, the
 * product FAILS OPEN, and any slug is available — which is exactly the production
 * behaviour on a box whose cache is cold.
 *
 * It keeps a realistic value so a reader is not misled about the shape of an
 * OpenRouter id; nothing asserts on its membership anywhere.
 */
const ENTITLED_SEEDED_SLUG = "qwen/qwen3.8-flash";

/** node:assert's `throws` returns void, so the thrown value is captured here. */
function caught(fn: () => unknown): ModelSlugError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ModelSlugError, `expected a ModelSlugError, got ${String(error)}`);
    return error;
  }
  throw new Error("expected the call to throw, and it did not");
}

function catalogueWith(): ModelCatalogue {
  const rows = [
    {
      id: "moonshotai/kimi-k3",
      name: "MoonshotAI: Kimi K3",
      supported_parameters: ["tools"],
      reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "max" },
    },
    {
      id: "deepseek/deepseek-v4-pro",
      name: "DeepSeek: DeepSeek V4 Pro",
      supported_parameters: ["tools"],
      reasoning: { supported_efforts: ["high", "xhigh"], default_effort: "high" },
    },
    { id: "mistralai/large-3", name: "Mistral Large 3", supported_parameters: ["tools"] },
  ];
  // ⚠️ `entitleAll` holds the allowed-set dimension constant (brick ecfb0461). Every
  // row above is a synthetic id no real key allows, so without this the rows would be
  // unavailable for claude and pi — and the tests in this file whose subject is slug
  // parsing, the id FORM, effort ladders or provisioning would fail for a reason
  // unrelated to what they assert. Injected rather than read, so nothing here depends
  // on whether THIS box has a warm entitlement cache.
  return buildCatalogue(rows, META, {
    nativeModels: [...harnessNativeModels(), ...CODEX_FIXTURES],
    entitlement: entitleAll(rows),
  });
}

// ── Reference parsing ────────────────────────────────────────────────────────

test("parse: only a KNOWN source prefix splits — an OpenRouter :free suffix is part of the id", () => {
  assert.deepEqual(parseModelRef("openrouter:z-ai/glm-5.3"), {
    source: "openrouter",
    id: "z-ai/glm-5.3",
    bracket: null,
    raw: "openrouter:z-ai/glm-5.3",
  });
  const free = parseModelRef("deepseek/v4:free");
  assert.equal(free.source, null);
  assert.equal(free.id, "deepseek/v4:free");
});

test("parse: a trailing [bracket] is stripped — codex fuses the effort into the id", () => {
  const codex = parseModelRef("gpt-5.6-sol[high]");
  assert.equal(codex.id, "gpt-5.6-sol");
  assert.equal(codex.bracket, "high");
  // The Claude context-window hint takes the same shape.
  assert.equal(parseModelRef("sonnet[1m]").id, "sonnet");
});

// ── The three error shapes (C5 §6) ───────────────────────────────────────────

test("SHAPE 1 — an unknown slug exits USAGE, names the nearest matches and the search verb", () => {
  const error = caught(() => validateModelSelection(catalogueWith(), { model: "kimi-k3" }));
  assert.equal(error.outputCode, "USAGE"); // → exit 2
  assert.equal(error.detailCode, "MODEL_SLUG_UNKNOWN");
  assert.match(error.message, /moonshotai\/kimi-k3/);
  assert.match(error.message, /acpx models --search/);
});

test("SHAPE 1 — a typo still finds its target, because a typo shares no whole token", () => {
  const error = caught(() =>
    validateModelSelection(catalogueWith(), { model: "deepsek/deepseek-v4-pro" }),
  );
  assert.match(error.message, /deepseek\/deepseek-v4-pro/);
});

test("SHAPE 1 — a retired claude-home: prefix suggests the plan row first, never a metered one", () => {
  const rows = [
    {
      id: "anthropic/claude-opus-4.9",
      name: "Anthropic: Claude Opus 4.9",
      supported_parameters: ["tools"],
      pricing: { prompt: "0.000005", completion: "0.000025" },
    },
    { id: "moonshotai/kimi-k3", name: "MoonshotAI: Kimi K3", supported_parameters: ["tools"] },
  ];
  const catalogue = buildCatalogue(rows, META, {
    nativeModels: [...harnessNativeModels(), ...CODEX_FIXTURES],
    entitlement: entitleAll(rows),
  });
  const suggested = (model: string) =>
    caught(() => validateModelSelection(catalogue, { model }))
      .message.split("did you mean:\n")[1]
      .split("\n")
      .filter((line) => line.startsWith("    "));

  const retired = suggested("claude-home:opus");
  assert.match(retired[0], /^ {4}claude-subscription:opus /);
  assert.match(retired[0], /on plan/);
  // Nothing metered ranks above the plan row.
  const firstMetered = retired.findIndex((line) => line.includes("per 1M]"));
  assert.ok(firstMetered === -1 || firstMetered > 0, retired.join("\n"));

  // CONTROL — an explicit openrouter: input still gets OpenRouter suggestions, so the
  // fix cannot pass by suppressing suggestions altogether.
  const explicit = suggested("openrouter:anthropic/claude-opus-4.8");
  assert.ok(explicit.length > 0);
  assert.match(explicit[0], /^ {4}openrouter:anthropic\/claude-opus-4\.9 /);
});

/**
 * ⚠️ AMBIGUITY IS ABOUT THE BILL. The case D2 protects against is the same
 * weights reached through two doors that cost DIFFERENT money — `opus` on plan
 * versus metered on OpenRouter. Two rows of the same billing kind are NOT that
 * case, and treating them as one was a measured regression (see the next test).
 */
test("SHAPE 2 — an id served on plan AND metered exits USAGE listing both, guessing neither", () => {
  const catalogue = buildCatalogue(
    [
      {
        id: "opus",
        name: "Opus, metered",
        supported_parameters: ["tools"],
        pricing: { prompt: "0.000005", completion: "0.000025" },
      },
    ],
    META,
  );
  const error = caught(() => validateModelSelection(catalogue, { model: "opus" }));
  assert.equal(error.outputCode, "USAGE");
  assert.equal(error.detailCode, "MODEL_SLUG_AMBIGUOUS");
  assert.match(error.message, /claude-subscription:opus/);
  assert.match(error.message, /openrouter:opus/);
  // Both bills are shown, so the caller can see what the choice costs.
  assert.match(error.message, /on plan/);
  assert.match(error.message, /\$5 \/ \$25/);
  // It refuses to guess rather than picking the cheaper or the first.
  assert.doesNotMatch(error.message, /using claude-subscription/);
});

/**
 * REGRESSION GUARD — measured 2026-09-04T00:27Z against the deployed CLI.
 * `acpx claude sessions new --model sonnet` works today. `sonnet` is a row under
 * more than one source, so a naive "more than one source ⇒
 * ambiguous" rule exited 2 on it. Those two are the same plan class reached
 * through a different credential, and the credential is what --profile /
 * --subscription select; --model has never meant a source.
 */
test("a bare native alias on its own agent is NOT ambiguous — the deployed CLI accepts it", () => {
  const catalogue = catalogueWith();
  for (const model of ["sonnet", "opus", "haiku", "fable", "default"]) {
    const resolved = validateModelSelection(catalogue, { model, agentName: "claude" });
    assert.ok(resolved, `--model ${model} must not be refused for a claude session`);
    assert.equal(resolved.id, model);
  }
  // And the agent type is what excludes another harness's rows from the question.
  assert.equal(
    validateModelSelection(catalogue, { model: "opus", agentName: "claude" })?.source,
    "claude-subscription",
  );
});

test("SHAPE 2 — naming the source resolves it, and the create proceeds", () => {
  const model = validateModelSelection(catalogueWith(), { model: "claude-subscription:opus" });
  assert.equal(model?.key, "claude-subscription:opus");
});

test("SHAPE 3 — an effort outside the ladder exits USAGE and prints THAT model's ladder", () => {
  const error = caught(() =>
    validateModelSelection(catalogueWith(), {
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "max",
    }),
  );
  assert.equal(error.outputCode, "USAGE");
  assert.equal(error.detailCode, "MODEL_EFFORT_OUT_OF_LADDER");
  assert.match(error.message, /high, xhigh/);
  assert.match(error.message, /default: high/);
});

test("SHAPE 3 — a model with NO ladder says so rather than printing an empty list", () => {
  const error = caught(() =>
    validateModelSelection(catalogueWith(), {
      model: "mistralai/large-3",
      reasoningEffort: "high",
    }),
  );
  assert.match(error.message, /does not accept a reasoning setting/);
});

test("an effort INSIDE the ladder passes, and so does the `default` sentinel", () => {
  const catalogue = catalogueWith();
  assert.ok(
    validateModelSelection(catalogue, {
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "xhigh",
    }),
  );
  assert.ok(
    validateModelSelection(catalogue, {
      model: "deepseek/deepseek-v4-pro",
      reasoningEffort: "default",
    }),
  );
});

test("the existing Claude and Codex model ids still validate — no regression", () => {
  const catalogue = catalogueWith();
  for (const model of [
    "claude-subscription:sonnet",
    "claude-subscription:fable",
    "chatgpt:gpt-5.6-sol",
  ]) {
    assert.ok(validateModelSelection(catalogue, { model }), `${model} must remain valid`);
  }
  // Codex's fused `family[effort]` id validates on its base family.
  assert.ok(validateModelSelection(catalogue, { model: "chatgpt:gpt-5.6-sol[high]" }));
});

// ── The two AVAILABILITY shapes (S2) ─────────────────────────────────────────
//
// Every case below was a MEASURED pass-then-fail-downstream at a5ba50fe
// (brick://db554b05 `reports/MEASUREMENT.md`). The point of these shapes is not
// that acpx refuses more — the create already failed — but that the refusal
// moves from the adapter, where on claude it surfaces as an unclassified
// `-32603 Internal error`, to the CLI boundary, where it says what to do next.

test("SHAPE 4 — an id that belongs to ANOTHER harness is not an unknown slug", () => {
  // MEASURED P3: `acpx --model gpt-5.6-luna claude sessions new` was ACCEPTED by
  // validation and then died in claude-agent-acp 0.39.0.
  const error = caught(() =>
    validateModelSelection(catalogueWith(), { model: "gpt-5.6-luna", agentName: "claude" }),
  );
  assert.equal(error.outputCode, "USAGE"); // → exit 2
  assert.equal(error.detailCode, "MODEL_NOT_REACHABLE_FROM_AGENT");
  // It must NOT claim the slug is absent — that is the lie shape 1 would tell.
  assert.doesNotMatch(error.message, /not in this box's model catalogue/);
  assert.match(error.message, /belongs to: codex/);
  assert.match(error.message, /acpx models --agent claude/);
});

test("SHAPE 4 — and the same in the other direction, which is what the deleted fallback hid", () => {
  // MEASURED C2: `--model sonnet` was accepted on a CODEX session. The old
  // `reachable.length > 0 ? reachable : byId` re-admitted exactly this.
  const error = caught(() =>
    validateModelSelection(catalogueWith(), { model: "sonnet", agentName: "codex" }),
  );
  assert.equal(error.detailCode, "MODEL_NOT_REACHABLE_FROM_AGENT");
  assert.match(error.message, /belongs to: claude/);
});

test("SHAPE 5 — an OpenRouter row is refused for an agent that cannot take an arbitrary id", () => {
  // MEASURED P1: `--model z-ai/glm-5.3` on claude reached the adapter and came
  // back as `-32603 Internal error`, "not a recognized model id. Run /model…".
  //
  // ⚠️ THE EXEMPLAR MOVED FROM `claude` TO `codex`, AND THE SHAPE IS UNCHANGED
  // (brick 007eaac8). claude was the specimen this refusal was measured on, but
  // its `via-shim` support is now ROUTED, so an OpenRouter row is genuinely
  // available to it — see the row below, which is this test's other half. codex
  // is `none`: its backend is fixed by design and permanently unroutable, so it
  // is the exemplar that cannot go stale the next time a harness is wired.
  const error = caught(() =>
    validateModelSelection(catalogueWith(), {
      model: "moonshotai/kimi-k3",
      agentName: "codex",
    }),
  );
  assert.equal(error.outputCode, "USAGE");
  assert.equal(error.detailCode, "MODEL_NOT_AVAILABLE_FOR_AGENT");
  // ⚠️ COMBINE RESOLUTION (batch W2): L1 (brick c4da2ff2) re-pointed this row's
  // assertions because the old wording — "claude sessions cannot be created with
  // an arbitrary model id" — was FALSE about claude; L7 (brick 007eaac8) moved
  // the EXEMPLAR to codex for the same underlying reason and routed claude. Both
  // intents survive here: the refusal is asserted on `codex`, which is
  // `arbitraryModelSupport: "none"` and permanently unroutable, so the phrase is
  // TRUE of its subject; and claude's side is asserted in the accepting row
  // below rather than as a refusal. Nothing here asserts the claude wording L1
  // removed.
  assert.match(error.message, /arbitrary model id/);
  assert.match(error.message, /acpx models --agent codex/);
});

test("SHAPE 5's other half — claude now ACCEPTS an OpenRouter row, because via-shim is routed", () => {
  // Daniel's founding item 6, asserted where its refusal used to live: the same
  // call that threw `MODEL_NOT_AVAILABLE_FOR_AGENT` above now returns the row.
  // Keeping the two rows adjacent is deliberate — a reader who finds only the
  // refusal would conclude the band is still locked for every harness.
  const resolved = validateModelSelection(catalogueWith(), {
    model: "moonshotai/kimi-k3",
    agentName: "claude",
  });
  assert.equal(resolved?.source, "openrouter");
  assert.equal(resolved?.id, "moonshotai/kimi-k3");
});

test("SHAPE 5 — a row the CATALOGUE blocks is refused with the catalogue's own reason", () => {
  // MEASURED P4: a `:batch` row passed validation, because nothing read
  // `selectable`. `acpx models` had been annotating it "a session cannot stream
  // from it" the whole time.
  const catalogue = buildCatalogue(
    [{ id: "vendor/m:batch", name: "Batch M", supported_parameters: ["tools"] }],
    META,
  );
  const error = caught(() =>
    validateModelSelection(catalogue, { model: "vendor/m:batch", agentName: "claude" }),
  );
  assert.equal(error.detailCode, "MODEL_NOT_SELECTABLE");
  assert.match(error.message, /a session cannot stream from it/);
});

test("SHAPE 5 — the selectability check does NOT depend on a capability table", () => {
  // The ordering inside assertModelAvailable is the subject. With an empty
  // table every `availability` map is `{}`, so the per-agent check stands aside
  // — and a batch endpoint must STILL be refused, because selectability is a
  // catalogue fact that never goes missing.
  const catalogue = buildCatalogue(
    [{ id: "vendor/m:batch", name: "Batch M", supported_parameters: ["tools"] }],
    META,
    { capabilities: [] },
  );
  const error = caught(() =>
    validateModelSelection(catalogue, { model: "vendor/m:batch", agentName: "claude" }),
  );
  assert.equal(error.detailCode, "MODEL_NOT_SELECTABLE");
});

test("ABSENCE OF A TABLE IS NOT UNAVAILABILITY — an OpenRouter row still passes", () => {
  // The guardrail on shape 5, and the reason it is `undefined`-tolerant: with no
  // capability table acpx cannot answer the per-agent question, and refusing on
  // ignorance would block creates that work today. Same rule
  // `isAvailableForAgent` follows.
  const catalogue = buildCatalogue(
    [{ id: "vendor/ok", name: "OK", supported_parameters: ["tools"] }],
    META,
    { capabilities: [] },
  );
  const resolved = validateModelSelection(catalogue, {
    model: "vendor/ok",
    agentName: "claude",
  });
  assert.equal(resolved?.key, "openrouter:vendor/ok");
});

test("S2 GUARDRAIL — every native alias a claude session really serves still validates", () => {
  // The six ids claude-agent-acp 0.39.0 advertised on the MEASURED probe
  // session, minus the bracket form parseModelRef strips. If S2 ever refuses one
  // of these it has broken the only class of create that works today.
  const catalogue = catalogueWith();
  for (const model of ["default", "opus", "opus[1m]", "sonnet", "haiku", "fable"]) {
    assert.ok(
      validateModelSelection(catalogue, { model, agentName: "claude" }),
      `--model ${model} must still validate for a claude session`,
    );
  }
  // And codex's own families stay reachable from codex.
  assert.ok(validateModelSelection(catalogue, { model: "gpt-5.6-sol", agentName: "codex" }));
  assert.ok(validateModelSelection(catalogue, { model: "gpt-5.6-sol[high]", agentName: "codex" }));
});

// ── S3: composing the effective model id ─────────────────────────────────────
//
// One table, because the five constraints on this step are really five rows of
// the same question — what exactly reaches the harness. The first three rows
// MUST NOT MOVE; the last three are the new capability.

const CODEX_CATALOGUE = () => catalogueWith();

test("compose: the id that reaches the harness, across every input form", () => {
  const catalogue = CODEX_CATALOGUE();
  const cases: {
    raw: string;
    effort?: string;
    fused: boolean;
    agent: string;
    expect: string;
    why: string;
  }[] = [
    // ── unchanged forms (constraints 1 and 2) ──
    { raw: "sonnet", fused: false, agent: "claude", expect: "sonnet", why: "native alias" },
    {
      raw: "opus[1m]",
      fused: false,
      agent: "claude",
      expect: "opus[1m]",
      why: "a CONTEXT hint, not an effort — must survive verbatim",
    },
    {
      raw: "gpt-5.6-sol[medium]",
      fused: true,
      agent: "codex",
      expect: "gpt-5.6-sol[medium]",
      why: "the direct form that works today — byte-identical",
    },
    // ── new behaviour ──
    {
      raw: "claude-subscription:sonnet",
      fused: false,
      agent: "claude",
      expect: "sonnet",
      why: "the source prefix is resolved away, not forwarded raw",
    },
    {
      raw: "gpt-5.6-sol",
      effort: "high",
      fused: true,
      agent: "codex",
      expect: "gpt-5.6-sol[high]",
      why: "--reasoning-effort composed into the id",
    },
    {
      raw: "chatgpt:gpt-5.6-sol",
      fused: true,
      agent: "codex",
      expect: "gpt-5.6-sol[medium]",
      why: "prefix resolved AND the ladder's own default composed in",
    },
  ];

  for (const testCase of cases) {
    const model = validateModelSelection(catalogue, {
      model: testCase.raw,
      reasoningEffort: testCase.effort,
      agentName: testCase.agent,
      ...(testCase.fused ? { assertBracketAsEffort: true } : {}),
    });
    assert.ok(model, `${testCase.raw} must validate`);
    assert.equal(
      composeEffectiveModelId({
        model,
        ref: parseModelRef(testCase.raw),
        reasoningEffort: testCase.effort,
        depthFusedIntoId: testCase.fused,
      }),
      testCase.expect,
      `${testCase.raw} → ${testCase.expect} (${testCase.why})`,
    );
  }
});

test("compose: the RUNGS come from the model's own ladder, not from a shared list", () => {
  // Constraint 5, and the reason it is not cosmetic: in Codex 0.153.x
  // `ReasoningEffort` widened from a closed union to an open string, so any
  // hardcoded rung list is wrong by construction. luna tops out at `max` and sol
  // reaches `ultra` — the SAME harness, a different ladder — so a per-harness
  // list cannot express this and a per-model one can.
  const catalogue = CODEX_CATALOGUE();
  const compose = (raw: string, effort?: string) => {
    const model = validateModelSelection(catalogue, {
      model: raw,
      reasoningEffort: effort,
      agentName: "codex",
      assertBracketAsEffort: true,
    });
    assert.ok(model);
    return composeEffectiveModelId({
      model,
      ref: parseModelRef(raw),
      reasoningEffort: effort,
      depthFusedIntoId: true,
    });
  };
  assert.equal(compose("gpt-5.6-sol", "ultra"), "gpt-5.6-sol[ultra]");
  // The same rung on luna is refused, by luna's OWN ladder — constraint 4.
  const error = caught(() => compose("gpt-5.6-luna", "ultra"));
  assert.equal(error.detailCode, "MODEL_EFFORT_OUT_OF_LADDER");
  assert.match(error.message, /chatgpt:gpt-5\.6-luna accepts: low, medium, high, xhigh, max/);
});

test("compose: a bogus rung fused into the id is refused, and is NOT composed back", () => {
  // Constraint 4 on the other input channel. Without this, `gpt-5.6-sol[bogus]`
  // would compose straight back into itself and fail at the adapter — the exact
  // "a well-formed string the adapter rejects" outcome the compose step must not
  // create.
  const error = caught(() =>
    validateModelSelection(CODEX_CATALOGUE(), {
      model: "gpt-5.6-sol[bogus]",
      agentName: "codex",
      assertBracketAsEffort: true,
    }),
  );
  assert.equal(error.detailCode, "MODEL_EFFORT_OUT_OF_LADDER");
  assert.match(error.message, /fuses the depth "bogus" into the id/);
});

test("compose: a claude bracket is NOT judged against a depth ladder", () => {
  // The mirror of the test above, and why the check is gated on the MECHANISM
  // rather than applied everywhere: `1m` is a context window, and refusing it
  // would break `--model opus[1m]`, which works today.
  const model = validateModelSelection(CODEX_CATALOGUE(), {
    model: "opus[1m]",
    agentName: "claude",
  });
  assert.equal(model?.id, "opus");
});

// ── The cold-cache rule ──────────────────────────────────────────────────────

test("COLD CACHE: an unrecognised id passes through rather than blocking the create", () => {
  // Only the harness-native rows are present — exactly what a box with no
  // fetched catalogue has. An id acpx cannot judge must not be refused.
  const coldCatalogue = buildCatalogue([], META);
  assert.equal(validateModelSelection(coldCatalogue, { model: "moonshotai/kimi-k3" }), null);
});

test("COLD CACHE: a slug acpx DOES know is still validated", () => {
  // Knowing less never means checking less about what IS known: with only the
  // native rows loaded, an effort outside a native ladder is still refused.
  const coldCatalogue = buildCatalogue([], META);
  const error = caught(() =>
    validateModelSelection(coldCatalogue, {
      model: "sonnet",
      reasoningEffort: "max",
      agentName: "claude",
    }),
  );
  assert.equal(error.detailCode, "MODEL_EFFORT_OUT_OF_LADDER");
  assert.match(error.message, /low, medium, high/);
});

test("validation is skipped for the raw --agent escape hatch and for unenumerated harnesses", async () => {
  // Neither of these may throw: acpx cannot judge a model id for a harness whose
  // catalogue it does not hold, and refusing on ignorance breaks a working create.
  //
  // S3 adds a second obligation to both: they must return `undefined`, meaning
  // "leave the flag exactly as the caller wrote it". Returning a composed id for
  // a harness acpx cannot judge would rewrite a working create's model on a
  // guess — the compose step must only ever reshape a row validation admitted.
  assert.equal(
    await validateSessionModelFlags({
      agentName: "gemini",
      agentCommand: "gemini --acp",
      hasRawAgentOverride: false,
      model: "gemini-3-pro",
      reasoningEffort: undefined,
    }),
    undefined,
  );
  assert.equal(
    await validateSessionModelFlags({
      agentName: "claude",
      agentCommand: undefined,
      hasRawAgentOverride: true,
      model: "whatever-the-custom-server-takes",
      reasoningEffort: undefined,
    }),
    undefined,
  );
});

// ── brick a5eddb8d: the create-time pre-flight for PROVISIONING harnesses ─────
//
// For a provisioning harness acpx WRITES the requested id into the harness's own
// catalogue before `session/new` (`client.ts` → `harness-config-dir.ts`
// `writePiConfigDir`), so the harness advertises whatever was asked for
// and the wire check ends up validating acpx's own write. The cached OpenRouter
// catalogue is therefore not a proxy for the advertised list — it is the only
// authority, and this is the only place the question can be asked.

/** Both launch forms, so the tests never depend on whether `/opt/pi-acp` exists on the box. */
const PI_COMMAND = "node /opt/pi-acp/dist/index.js";
const PI_COMMANDS = [PI_COMMAND, "npx pi-acp@^0.0.33"];

test("a provisioning harness resolves `openrouter/<id>` FOR THE LOOKUP — the form that actually works", () => {
  // ⚠️ THE REGRESSION THIS PINS. pi's wire form is `openrouter/<id>`. Without the
  // resolution, admitting pi to the gate REFUSES that form `MODEL_SLUG_UNKNOWN`
  // while admitting the bare id measured to die at apply with a 502 — i.e. the
  // gate would be exactly backwards for the harness it was added for.
  const catalogue = catalogueWith();
  const resolved = validateModelSelection(catalogue, {
    model: "openrouter/moonshotai/kimi-k3",
    agentName: "pi",
    provisionsModelCatalogue: true,
  });
  assert.equal(resolved?.key, "openrouter:moonshotai/kimi-k3");
  // The bare form still resolves too — the flag widens what is admitted, never narrows it.
  assert.equal(
    validateModelSelection(catalogue, {
      model: "moonshotai/kimi-k3",
      agentName: "pi",
      provisionsModelCatalogue: true,
    })?.key,
    "openrouter:moonshotai/kimi-k3",
  );
  // POSITIVE CONTROL for the flag itself: WITHOUT it the prefixed form is refused,
  // so the assertion above cannot be passing for some unrelated reason.
  const withoutFlag = caught(() =>
    validateModelSelection(catalogue, { model: "openrouter/moonshotai/kimi-k3", agentName: "pi" }),
  );
  assert.equal(withoutFlag.detailCode, "MODEL_SLUG_UNKNOWN");
});

test("a bogus slug is REFUSED in BOTH forms — the residual brick a5eddb8d was filed for", () => {
  const catalogue = catalogueWith();
  for (const model of ["deepseek/zzq7-nope", "openrouter/deepseek/zzq7-nope"]) {
    const error = caught(() =>
      validateModelSelection(catalogue, {
        model,
        agentName: "pi",
        provisionsModelCatalogue: true,
      }),
    );
    assert.equal(error.detailCode, "MODEL_SLUG_UNKNOWN", model);
    // The refusal names WHAT THE CALLER TYPED, not the resolved lookup id — `raw`
    // is deliberately untouched by the resolution.
    assert.ok(error.message.includes(`"${model}"`), error.message);
    assert.match(error.message, /acpx models --search/);
  }
});

test("the `openrouter/` resolution is gated on the DESCRIPTOR — codex is untouched by it", () => {
  // The charter's trap in the other direction: `source + "/" + id` is right for pi
  // and silently WRONG for codex, whose ids are bare `family[effort]`.
  // Nothing here may leak into a non-provisioning harness.
  const error = caught(() =>
    validateModelSelection(catalogueWith(), {
      model: "openrouter/moonshotai/kimi-k3",
      agentName: "codex",
    }),
  );
  assert.equal(error.detailCode, "MODEL_SLUG_UNKNOWN");
});

/** Run `fn` against a seeded catalogue cache in an isolated state home. */
async function withSeededCache<T>(fn: () => Promise<T>): Promise<T> {
  const home = stateHome(); // seeds a cache holding ENTITLED_SEEDED_SLUG
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
  }
}

test("a provisioning harness is VALIDATED, and its wire form is NEVER rewritten — an already-prefixed flag reaches the spawn verbatim", async () => {
  // `composeEffectiveModelId` returns the catalogue row's BARE id, so substituting
  // pi's working `openrouter/<id>` with it would rewrite it into the form that 502s.
  // The prefixed form (and ONLY that form) must reach the spawn exactly as written.
  await withSeededCache(async () => {
    for (const agentCommand of PI_COMMANDS) {
      assert.equal(
        await validateSessionModelFlags({
          agentName: "pi",
          agentCommand,
          hasRawAgentOverride: false,
          model: `openrouter/${ENTITLED_SEEDED_SLUG}`,
          reasoningEffort: undefined,
        }),
        undefined,
        `${agentCommand}: the wire form must be left verbatim`,
      );
      // POSITIVE CONTROL on the very same call shape: a bogus id DOES throw, so the
      // `undefined` above is a decision to leave the flag alone, not a no-op gate.
      await assert.rejects(
        validateSessionModelFlags({
          agentName: "pi",
          agentCommand,
          hasRawAgentOverride: false,
          model: "deepseek/zzq7-nope",
          reasoningEffort: undefined,
        }),
        (error: unknown) =>
          error instanceof ModelSlugError && error.detailCode === "MODEL_SLUG_UNKNOWN",
      );
    }
  });
});

test("NEGATIVE (brick 9ced8148): a BARE id on pi is NEVER handed to the harness as typed — it is composed into the wire form", async () => {
  // THE DEFECT. `acpx models list --agent pi` printed the bare id; pi advertises only
  // `openrouter/<slug>` and `session/set_model` needs an exact match, so the bare id
  // reached pi unchanged and died as SESSION_MATERIALISATION_FAILED "Model floor not
  // met". Returning `undefined` here ("leave the flag as typed") is that defect.
  await withSeededCache(async () => {
    for (const agentCommand of PI_COMMANDS) {
      for (const [typed, expected] of [
        [ENTITLED_SEEDED_SLUG, `openrouter/${ENTITLED_SEEDED_SLUG}`],
        [`openrouter:${ENTITLED_SEEDED_SLUG}`, `openrouter/${ENTITLED_SEEDED_SLUG}`],
      ] as const) {
        const spawned = await validateSessionModelFlags({
          agentName: "pi",
          agentCommand,
          hasRawAgentOverride: false,
          model: typed,
          reasoningEffort: undefined,
        });
        assert.notEqual(spawned, undefined, `${agentCommand} / ${typed} must not pass as typed`);
        assert.equal(spawned, expected, `${agentCommand} / ${typed}`);
      }
    }
  });
});

test("NEGATIVE (brick 9ced8148, TE row R6-bracket): a `[bracket]` on pi is REFUSED — never composed into the wire id, never translated into an effort", async () => {
  // pi forwards the id to OpenRouter AS TYPED, so `<id>[high]` — which this gate used to
  // compose into `openrouter/<id>[high]` — created a session and then failed its first
  // turn: `400 … is not a valid model ID`. Junk brackets were composed unjudged too.
  await withSeededCache(async () => {
    for (const agentCommand of PI_COMMANDS) {
      for (const bracket of ["[high]", "[zzq]", "[]"]) {
        for (const base of [
          ENTITLED_SEEDED_SLUG,
          `openrouter:${ENTITLED_SEEDED_SLUG}`,
          `openrouter/${ENTITLED_SEEDED_SLUG}`,
        ]) {
          const typed = `${base}${bracket}`;
          await assert.rejects(
            validateSessionModelFlags({
              agentName: "pi",
              agentCommand,
              hasRawAgentOverride: false,
              model: typed,
              reasoningEffort: undefined,
            }),
            (error: unknown) => {
              assert.ok(error instanceof ModelSlugError, String(error));
              assert.equal(error.detailCode, "MODEL_BRACKET_NOT_SUPPORTED", typed);
              assert.ok(error.message.includes(`"${typed}"`), error.message);
              return true;
            },
            `${agentCommand} / ${typed}`,
          );
        }
      }
      // CONTROL on the same call shape: the bracket-free forms are NOT refused.
      for (const typed of [ENTITLED_SEEDED_SLUG, `openrouter/${ENTITLED_SEEDED_SLUG}`]) {
        await validateSessionModelFlags({
          agentName: "pi",
          agentCommand,
          hasRawAgentOverride: false,
          model: typed,
          reasoningEffort: undefined,
        });
      }
    }
  });
});

test("the bracket refusal's depth hint follows the descriptor's depth MECHANISM for pi — set-mode, never --reasoning-effort", async () => {
  // brick 9ced8148, TE row RC-HINT. `isDepthRequestRoutable("pi")` is true in code and was
  // FALSE live (a record-only create never applies a mode-mechanism depth; brick
  // a3e0ca0c), so the hint is keyed on the MECHANISM. The expectation is derived from
  // `depthMechanismForAgentCommand`, never a hand-copied string: if the descriptor stops
  // calling pi's depth a `mode`, the control below goes red and this row must be revisited.
  // ONCE a3e0ca0c lands, `--reasoning-effort` may be named again and this row flips with it.
  await withSeededCache(async () => {
    for (const agentCommand of PI_COMMANDS) {
      const mechanism = depthMechanismForAgentCommand(agentCommand);
      assert.equal(mechanism, "mode", `${agentCommand}: pi's depth mechanism`);
      const error = await validateSessionModelFlags({
        agentName: "pi",
        agentCommand,
        hasRawAgentOverride: false,
        model: `${ENTITLED_SEEDED_SLUG}[high]`,
        reasoningEffort: undefined,
      }).then(
        () => null,
        (caughtError: unknown) => caughtError,
      );
      assert.ok(error instanceof ModelSlugError, `${agentCommand}: expected a refusal`);
      // `mode` ⇒ the set-mode verb, for the harness the descriptor classified.
      assert.ok(
        error.message.includes(`acpx ${harnessIdForAgentCommand(agentCommand)} set-mode`),
        error.message,
      );
      assert.match(error.message, /--session-id <id> <level>/);
      // …and the mechanism that does NOT work live is not offered as the way.
      assert.ok(!error.message.includes("--reasoning-effort"), error.message);
    }
  });
});

test("the pi bracket refusal needs no catalogue: a cold cache refuses `[high]` and still stands aside for a bracket-free id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-bracket-cold-"));
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = dir;
  try {
    await assert.rejects(
      validateSessionModelFlags({
        agentName: "pi",
        agentCommand: PI_COMMAND,
        hasRawAgentOverride: false,
        model: "deepseek/deepseek-v4.1-flash[high]",
        reasoningEffort: undefined,
      }),
      (error: unknown) =>
        error instanceof ModelSlugError && error.detailCode === "MODEL_BRACKET_NOT_SUPPORTED",
    );
    assert.equal(
      await validateSessionModelFlags({
        agentName: "pi",
        agentCommand: PI_COMMAND,
        hasRawAgentOverride: false,
        model: "deepseek/deepseek-v4.1-flash",
        reasoningEffort: undefined,
      }),
      undefined,
    );
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
  }
});

test("the composed pi flag is the id the LIST prints and --json carries — one fact, three surfaces", async () => {
  // List ↔ gate agreement: whatever `models list --agent pi` prints for a row, the
  // gate accepts and passes VERBATIM (an already-prefixed ref is left alone), and
  // composing the bare form lands on that same string.
  await withSeededCache(async () => {
    const { loadCatalogue } = await import("../src/models/catalogue.js");
    const { renderModelsListForTesting } = await import("../src/cli/models-command.js");
    const catalogue = await loadCatalogue({ offline: true });
    const row = catalogue.models.find((model) => model.id === ENTITLED_SEEDED_SLUG);
    const wire = row?.availability.pi?.modelId;
    assert.equal(wire, `openrouter/${ENTITLED_SEEDED_SLUG}`);
    assert.ok(
      renderModelsListForTesting(catalogue, { agent: "pi" }).includes(` ${wire} `),
      "the text list under --agent pi prints the wire id",
    );
    for (const typed of [wire, ENTITLED_SEEDED_SLUG]) {
      const spawned = await validateSessionModelFlags({
        agentName: "pi",
        agentCommand: PI_COMMAND,
        hasRawAgentOverride: false,
        model: typed,
        reasoningEffort: undefined,
      });
      assert.equal(spawned ?? typed, wire, `typed ${typed}`);
    }
  });
});

test("the list: pi rows print the wire id; no --agent and an unavailable row keep the bare id", async () => {
  await withSeededCache(async () => {
    const { loadCatalogue } = await import("../src/models/catalogue.js");
    const { renderModelsListForTesting } = await import("../src/cli/models-command.js");
    const catalogue = await loadCatalogue({ offline: true });
    const line = (text: string, needle: string) =>
      text.split("\n").find((candidate) => candidate.includes(needle)) ?? "";

    const forPi = renderModelsListForTesting(catalogue, { agent: "pi" });
    assert.match(
      line(forPi, ENTITLED_SEEDED_SLUG),
      new RegExp(` openrouter/${ENTITLED_SEEDED_SLUG.replace("/", "\\/")} `),
    );

    // Without --agent there is no harness to state a form for: today's output, unchanged.
    const bare = renderModelsListForTesting(catalogue, {});
    assert.doesNotMatch(line(bare, ENTITLED_SEEDED_SLUG), /openrouter\//);
    assert.ok(line(bare, ENTITLED_SEEDED_SLUG).includes(` ${ENTITLED_SEEDED_SLUG} `));

    // A row not available to the agent keeps its bare id (it has no wire id to print).
    const forClaude = renderModelsListForTesting(catalogue, { agent: "claude", all: true });
    assert.doesNotMatch(line(forClaude, ENTITLED_SEEDED_SLUG), /openrouter\//);
  });
});

test("the list: claude and codex text rows STILL print the bare id — only a source-prefixed harness prints its wire id", async () => {
  // Scope pin (sub-HoD ruling on brick 9ced8148): this lane is pi's defect, so
  // `availability.<agent>.modelId` reaches list TEXT only where the DESCRIPTOR's
  // idForm is `source-prefixed`. codex's carries a fused `[rung]` and must not appear.
  const { renderModelsListForTesting } = await import("../src/cli/models-command.js");
  const catalogue = catalogueWith();
  const rowLine = (text: string, id: string) =>
    text
      .split("\n")
      .find((line) => line.trim().split(/\s+/).includes(id) || line.includes(`${id}[`)) ?? "";

  // CONTROL: the codex row DOES carry a bracketed wire id in availability (what --json
  // prints), so the bare line below is the list declining to print it, not the
  // catalogue lacking one.
  const codexRow = catalogue.models.find((model) => model.id === "gpt-5.6-sol");
  assert.match(codexRow?.availability.codex?.modelId ?? "", /^gpt-5\.6-sol\[[a-z]+\]$/);

  const codexText = renderModelsListForTesting(catalogue, { agent: "codex" });
  const codexLine = rowLine(codexText, "gpt-5.6-sol");
  assert.ok(codexLine.length > 0, codexText);
  assert.match(codexLine, / gpt-5\.6-sol {2,}/);
  assert.ok(!codexLine.includes("gpt-5.6-sol["), codexLine);

  const claudeText = renderModelsListForTesting(catalogue, { agent: "claude" });
  const claudeLine = claudeText.split("\n").find((line) => / sonnet {2,}/.test(line)) ?? "";
  assert.ok(claudeLine.length > 0, claudeText);
  assert.ok(!claudeLine.includes("openrouter/") && !claudeLine.includes("["), claudeLine);
});

test("claude and codex are UNCHANGED by the pi fix — real adapter command shapes, descriptor-routed", async () => {
  // ⚠️ REAL SHAPES, NOT SYNTHETIC NAMES. Measured on this box's live records
  // (00005636-… claude, 019edbeb-… codex, 00158772-… pi): each `agent_command` is
  // `node /opt/<adapter>/dist/index.js`. An adapter-keyed predicate that passes
  // only against `"claude"` / `"agent"` fixtures says nothing about production.
  const claude = "node /opt/claude-agent-acp/dist/index.js";
  const codex = "node /opt/codex-acp/dist/index.js";
  await withSeededCache(async () => {
    // claude, a native-row harness: the row's bare alias comes back as before…
    assert.equal(
      await validateSessionModelFlags({
        agentName: "claude",
        agentCommand: claude,
        hasRawAgentOverride: false,
        model: "claude-subscription:sonnet",
        reasoningEffort: undefined,
      }),
      "sonnet",
    );
    // …and `opus[1m]` is preserved verbatim.
    assert.equal(
      await validateSessionModelFlags({
        agentName: "claude",
        agentCommand: claude,
        hasRawAgentOverride: false,
        model: "opus[1m]",
        reasoningEffort: undefined,
      }),
      "opus[1m]",
    );
    // codex: its authority is the adapter's own advertisement, so the create-time gate
    // stands aside entirely and the flag is left exactly as typed — and in particular
    // never given an `openrouter/` (or any source) prefix, the `source + "/" + id` trap.
    for (const model of ["gpt-5.6-sol", "gpt-5.6-sol[high]", "chatgpt:gpt-5.6-sol"]) {
      assert.equal(
        await validateSessionModelFlags({
          agentName: "codex",
          agentCommand: codex,
          hasRawAgentOverride: false,
          model,
          reasoningEffort: undefined,
        }),
        undefined,
        model,
      );
    }
  });
});

test("`--reasoning-effort` is NOT judged for a provisioning harness", async () => {
  // The OpenRouter row's ladder comes from its `supported_parameters`; whether that
  // describes pi's depth MECHANISM is UNMEASURED, so judging it there
  // could only produce a false refusal on a create that works today. Named limitation
  // (brick a5eddb8d §7.3), pinned so it cannot be silently "tidied" into a refusal.
  const home = stateHome();
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = home;
  try {
    assert.equal(
      await validateSessionModelFlags({
        agentName: "pi",
        agentCommand: PI_COMMAND,
        hasRawAgentOverride: false,
        // This leg goes through `loadCatalogue`, which establishes the allowed set
        // itself. Under the isolated `stateHome` there is no key and the suite
        // forbids the network read, so the set is UNKNOWN and the product fails
        // open — see `ENTITLED_SEEDED_SLUG`.
        model: ENTITLED_SEEDED_SLUG,
        // `medium` is NOT on this row's ladder (low, high, max) — a native-row harness
        // would refuse this, and the CONTROL below shows the ladder check is live.
        reasoningEffort: "medium",
      }),
      // NOT refused: the bare slug is composed into pi's wire form (brick 9ced8148).
      `openrouter/${ENTITLED_SEEDED_SLUG}`,
    );
    // CONTROL — the same effort against the same row IS refused when the harness is
    // not a provisioning one, so the pass above is the gate standing down on purpose
    // rather than the ladder check being absent.
    const error = caught(() =>
      validateModelSelection(catalogueWith(), {
        model: "moonshotai/kimi-k3",
        reasoningEffort: "medium",
      }),
    );
    assert.equal(error.detailCode, "MODEL_EFFORT_OUT_OF_LADDER");
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
  }
});

test("a cold cache still stands aside for a provisioning harness — a create is never blocked on a fetch", async () => {
  // C4 §7.1 option 3, unchanged: with no OpenRouter rows acpx cannot tell an unknown
  // slug from one it has not fetched. Extending the gate must not turn a cold cache
  // into a refused create.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-preflight-cold-"));
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = dir;
  try {
    assert.equal(
      await validateSessionModelFlags({
        agentName: "pi",
        agentCommand: PI_COMMAND,
        hasRawAgentOverride: false,
        model: "deepseek/zzq7-nope",
        reasoningEffort: undefined,
      }),
      undefined,
    );
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
  }
});

test("the validated set is PINNED against the capability table — a new harness forces a decision here", () => {
  // Two arms, two reasons, deliberately not one list (brick a5eddb8d):
  //   native-row harnesses  — judged against acpx's TRANSCRIBED rows, which the
  //                           per-seat measurement shows are NOT authoritative;
  //   provisioning harnesses — judged against the catalogue, which for them IS the
  //                           only authority, asked of the DESCRIPTOR not the name.
  // Adding a harness must therefore come with the measurement saying which arm it
  // belongs to. This assertion is what makes that a decision instead of a default.
  const known = listHarnessCapabilities().map((harness) => harness.id);
  assert.deepEqual(
    known.filter((id) => !isModelValidatedAgent(id)).toSorted(),
    ["pi"],
    "a harness acpx classifies is either native-row-validated by NAME or provisioning-validated by COMMAND",
  );
  // …and the two that are not validated by name ARE validated once their command is
  // given, so no harness in the table is left ungated.
  for (const agentCommand of PI_COMMANDS) {
    assert.equal(isModelValidatedAgent(undefined, agentCommand), true, agentCommand);
  }
  // NEGATIVE CONTROL: a command the descriptor does not classify stays ungated.
  assert.equal(isModelValidatedAgent(undefined, "gemini --acp"), false);
});

// ── The CLI itself, against the built artifact ───────────────────────────────

const CLI = path.resolve(process.cwd(), "dist/cli.js");

function runCli(args: string[], stateHome: string, extraEnv?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ACPX_STATE_HOME: stateHome, ...extraEnv },
    cwd: os.tmpdir(),
  });
}

function stateHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-models-cli-"));
  // Seed the catalogue cache so the CLI never depends on the network here.
  fs.mkdirSync(path.join(dir, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        {
          id: "moonshotai/kimi-k3",
          name: "MoonshotAI: Kimi K3",
          supported_parameters: ["tools"],
          context_length: 1_048_576,
          pricing: { prompt: "0.000003", completion: "0.000015" },
          reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "max" },
        },
        {
          // Rows reached through this seeded cache go through `loadCatalogue` inside
          // the CLI, which establishes the allowed set itself and takes NO injection
          // point — so unlike `catalogueWith()` above, `entitleAll` cannot help here.
          // Under the isolated state home the set is UNKNOWN and the product fails
          // open, so the row is available (brick ecfb0461; see `ENTITLED_SEEDED_SLUG`).
          // The ladder is deliberately the same as kimi-k3's, so `medium` is off-ladder
          // for this row too and the effort-gate rows keep their negative input.
          id: ENTITLED_SEEDED_SLUG,
          name: "Qwen3.8 Flash",
          supported_parameters: ["tools"],
          context_length: 1_048_576,
          pricing: { prompt: "0.000003", completion: "0.000015" },
          reasoning: { supported_efforts: ["low", "high", "max"], default_effort: "max" },
        },
      ],
    }),
  );
  return dir;
}

/**
 * THE NEGATIVE CONTROL. Before `acpx models` existed, this token fell through to
 * the AGENT registry: `acpx models list` printed "No acpx session found" (rc 4
 * in a session-free cwd) and in a session-bearing cwd would have been sent as a
 * PROMPT. An exit-code assertion alone would have passed against that. So every
 * check below asserts on CONTENT, and this string is the thing that must be
 * absent.
 */
const FELL_THROUGH_TO_AGENT = "No acpx session found";

test("CLI: `models` is reached as a real command, not as an agent name", () => {
  const home = stateHome();
  const result = runCli(["models"], home);
  assert.equal(result.stdout.includes(FELL_THROUGH_TO_AGENT), false, result.stdout);
  assert.equal(result.stderr.includes(FELL_THROUGH_TO_AGENT), false, result.stderr);
  assert.match(result.stdout, /MoonshotAI: Kimi K3/);
  assert.match(result.stdout, /selectable/);
});

test("CLI: every subcommand is reached, not just the bare noun", () => {
  const home = stateHome();
  for (const args of [
    ["models", "list"],
    ["models", "fav"],
    ["models", "last-used"],
  ]) {
    const result = runCli(args, home);
    assert.equal(
      (result.stdout + result.stderr).includes(FELL_THROUGH_TO_AGENT),
      false,
      `${args.join(" ")} fell through to the agent registry`,
    );
    assert.equal(result.status, 0, `${args.join(" ")} → ${result.stderr}`);
  }
  // And a WRITE verb, the one that would otherwise become a delivery.
  const write = runCli(["models", "fav", "add", "openrouter:moonshotai/kimi-k3"], stateHome());
  assert.match(write.stdout, /starred openrouter:moonshotai\/kimi-k3/);
});

test("CLI: a mistyped subverb fails LOUDLY with the valid set — it never becomes a prompt", () => {
  const result = runCli(["models", "last-usd", "set", "claude", "openrouter:a/x"], stateHome());
  assert.notEqual(result.status, 0);
  assert.equal((result.stdout + result.stderr).includes(FELL_THROUGH_TO_AGENT), false);
  assert.match(result.stderr, /too many arguments/);
  // The valid set is printed, so the typo is self-correcting.
  assert.match(result.stderr, /last-used/);
  assert.match(result.stderr, /fav/);
});

test("CLI: --json stdout is strictly parseable and stderr is clean", () => {
  const result = runCli(["models", "--json"], stateHome());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "", `stderr must stay machine-clean: ${result.stderr}`);
  const payload = JSON.parse(result.stdout) as ModelCatalogue;
  assert.ok(Array.isArray(payload.models));
  assert.ok(payload.models.some((model) => model.id === "moonshotai/kimi-k3"));
  // The envelope the acpx-ui lane reads.
  assert.equal(typeof payload.fetchedAt, "string");
  assert.equal(payload.counts.selectable + payload.counts.unavailable, payload.counts.total);
});

test("CLI: `models show` prints the model's LADDER and its DEFAULT (Daniel's requirement)", () => {
  const result = runCli(["models", "show", "moonshotai/kimi-k3"], stateHome());
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /depths\s+low, high, max/);
  assert.match(result.stdout, /depth dflt\s+max/);
});

test("CLI: `models show` says something honest for a model with no ladder at all", () => {
  const result = runCli(["models", "show", "claude-subscription:opus"], stateHome());
  assert.match(result.stdout, /depths\s+low, medium, high, xhigh, max/);
  // A native ladder has no statically-known default; it says so instead of inventing one.
  assert.match(result.stdout, /depth dflt\s+the harness's own default/);
});

test("CLI: favorites round-trip through the store, and the star lands on the list", () => {
  const home = stateHome();
  assert.match(runCli(["models", "fav"], home).stdout, /No favorite models/);
  runCli(["models", "fav", "add", "openrouter:moonshotai/kimi-k3"], home);
  assert.match(runCli(["models", "fav"], home).stdout, /openrouter:moonshotai\/kimi-k3/);
  assert.match(runCli(["models"], home).stdout, /FAVORITES/);
  // Idempotent: starring twice is still one favorite.
  runCli(["models", "fav", "add", "openrouter:moonshotai/kimi-k3"], home);
  const favorites = runCli(["models", "fav", "--json"], home);
  assert.equal((JSON.parse(favorites.stdout) as { favorites: unknown[] }).favorites.length, 1);
  runCli(["models", "fav", "rm", "openrouter:moonshotai/kimi-k3"], home);
  assert.match(runCli(["models", "fav"], home).stdout, /No favorite models/);
});

test("CLI: `last-used` reads an EMPTY map without erroring, then round-trips a write", () => {
  const home = stateHome();
  const empty = runCli(["models", "last-used", "--json"], home);
  assert.equal(empty.status, 0);
  assert.deepEqual(JSON.parse(empty.stdout), { lastUsedModelKey: {}, entries: [] });

  runCli(["models", "last-used", "set", "claude", "openrouter:moonshotai/kimi-k3"], home);
  const after = runCli(["models", "last-used", "--json"], home);
  assert.deepEqual(
    (JSON.parse(after.stdout) as { lastUsedModelKey: Record<string, string> }).lastUsedModelKey,
    { claude: "openrouter:moonshotai/kimi-k3" },
  );

  // A malformed key fails loudly with the shape spelled out.
  const bad = runCli(["models", "last-used", "set", "claude", "kimi-k3"], home);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /<source>:<id>/);
});

test("CLI: the search flag uses the same matcher, and reports how many of how many", () => {
  const result = runCli(["models", "--search", "kimi"], stateHome());
  assert.match(result.stdout, /moonshotai\/kimi-k3/);
  assert.match(result.stdout, /1 of \d+/);
  const miss = runCli(["models", "--search", "zzzznotamodel"], stateHome());
  assert.match(miss.stdout, /No model matches/);
});

test("CLI: --format json is the long form of --json, on every verb that emits", () => {
  const home = stateHome();
  // Parity with the sibling `acpx agents` verb: "--json is shorthand for
  // --format json". A user who learns one verb has learned the other.
  const long = runCli(["models", "--format", "json"], home);
  const short = runCli(["models", "--json"], home);
  assert.equal(long.status, 0, long.stderr);
  const a = JSON.parse(long.stdout) as ModelCatalogue;
  const b = JSON.parse(short.stdout) as ModelCatalogue;
  assert.deepEqual(
    a.models.map((m) => m.key),
    b.models.map((m) => m.key),
  );

  assert.doesNotThrow(() =>
    JSON.parse(
      runCli(["models", "show", "openrouter:moonshotai/kimi-k3", "--format", "json"], home).stdout,
    ),
  );
  assert.doesNotThrow(() => JSON.parse(runCli(["models", "fav", "--format", "json"], home).stdout));
  assert.doesNotThrow(() =>
    JSON.parse(runCli(["models", "last-used", "--format", "json"], home).stdout),
  );

  // An unknown format fails loudly rather than silently falling back to text.
  const bad = runCli(["models", "--format", "yaml"], home);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Expected one of: text, json/);
});

test("CLI: a search NAMES a model, so an unavailable match is shown with its reason", () => {
  // C5 D4: silently dropping a model the user typed the exact name of teaches
  // them the picker is broken. `--all` governs the unsearched list, not this.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-models-cli-"));
  fs.mkdirSync(path.join(home, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        { id: "vendor/only-batch:batch", name: "Only Batch", supported_parameters: ["tools"] },
      ],
    }),
  );
  const result = runCli(["models", "--search", "only-batch"], home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /only-batch/);
  assert.match(result.stdout, /batch endpoint/);
  assert.doesNotMatch(result.stdout, /No model matches/);

  // The unsearched list still hides it by default, and --all reveals it.
  assert.doesNotMatch(runCli(["models"], home).stdout, /only-batch/);
  assert.match(runCli(["models", "--all"], home).stdout, /only-batch/);
});

/**
 * ⚠️ THE ONLY CASE D2 ACTUALLY CARES ABOUT, AND IT IS UNREACHABLE ON THE LIVE
 * ROSTER — SO IT IS CONSTRUCTED HERE.
 *
 * Native ids are bare (`opus`, `sonnet`); OpenRouter ids are namespaced
 * (`anthropic/claude-opus-5`), so no id collides across a billing-kind boundary
 * on today's catalogue. An error shape with no test that can reach it is not
 * shipped, it is hoped for — so this pins the plan-versus-metered refusal by
 * pointing ACPX_MODELS_CACHE at a hand-written roster carrying a metered row
 * whose id is exactly `opus`.
 */
test("CLI: a metered OpenRouter row colliding with a plan id refuses, showing both bills", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-models-cli-"));
  fs.mkdirSync(path.join(home, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        {
          id: "opus",
          name: "Opus, metered through OpenRouter",
          supported_parameters: ["tools"],
          pricing: { prompt: "0.000005", completion: "0.000025" },
        },
      ],
    }),
  );

  // The create path: the same weights through two doors that cost different
  // money, so acpx refuses rather than picking one.
  const create = spawnSync(
    process.execPath,
    [CLI, "--cwd", home, "--model", "opus", "claude", "sessions", "new", "--name", "probe"],
    { encoding: "utf8", env: { ...process.env, ACPX_STATE_HOME: home }, cwd: os.tmpdir() },
  );
  assert.equal(create.status, 2, `expected USAGE(2), got ${create.status}: ${create.stderr}`);
  assert.match(create.stderr, /claude-subscription:opus/);
  assert.match(create.stderr, /openrouter:opus/);
  assert.match(create.stderr, /on plan/);
  assert.match(create.stderr, /\$5 \/ \$25/);
  // No session was created, and nothing guessed on the caller's behalf.
  assert.doesNotMatch(create.stderr, /using claude-subscription/);

  // And with the same roster, a NON-colliding native alias still creates — the
  // refusal is scoped to the collision, not to bare ids in general.
  const sonnet = runCli(["models", "show", "claude-subscription:sonnet"], home);
  assert.equal(sonnet.status, 0, sonnet.stderr);
});

/**
 * The box label is USER-VISIBLE and must be STABLE. On a dev box `os.hostname()`
 * is the ephemeral pod name — it changes on every pod restart, and a favorites
 * line stamped with it reads as "my favorites moved" after an event that changed
 * nothing. The repo already ruled on this at
 * `src/session/persistence/deletion-manifest.ts:260` ("acpx calls os.hostname()
 * nowhere in src/, which is itself the tell").
 */
test("CLI: the box label is the stable acpx-ui host, never the ephemeral pod hostname", () => {
  const podHostname = os.hostname();
  // The label comes from resolveAcpxUiBaseUrl — the emit side hardcodes NO host,
  // so the test CONTROLS the resolver's rung-1 input with a fixture URL instead
  // of asserting a fleet label that can move (the old `acpx.` expectation was
  // stale the moment the service was renamed `atrium.`). The rig-independent
  // contract being pinned: the label is the resolved acpx-ui host, and it is
  // never the ephemeral pod hostname.
  const fixtureHost = "atrium.devbox.example";
  const lines = [
    runCli(["models", "fav"], stateHome(), { ACPX_UI_BASE_URL: `https://${fixtureHost}` }).stdout,
    runCli(["models", "last-used"], stateHome(), {
      ACPX_UI_BASE_URL: `https://${fixtureHost}`,
    }).stdout,
    runCli(["models", "fav", "add", "openrouter:moonshotai/kimi-k3"], stateHome(), {
      ACPX_UI_BASE_URL: `https://${fixtureHost}`,
    }).stdout,
  ];
  for (const line of lines) {
    assert.doesNotMatch(line, new RegExp(podHostname), `leaked the pod hostname: ${line}`);
    assert.match(line, new RegExp(fixtureHost), `expected the resolved acpx-ui host, got: ${line}`);
  }

  // And the resolver is honoured, so the label follows the BOX rather than the
  // pod. A fresh state home, because the label only appears in the empty state.
  const overridden = spawnSync(process.execPath, [CLI, "models", "fav"], {
    encoding: "utf8",
    env: {
      ...process.env,
      ACPX_STATE_HOME: stateHome(),
      ACPX_UI_BASE_URL: "https://acpx.konsiq.example",
    },
    cwd: os.tmpdir(),
  });
  assert.match(overridden.stdout, /acpx\.konsiq\.example/);
});

test("CLI: `models show` reports an unstated boolean default as unstated, not as off", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-models-cli-"));
  fs.mkdirSync(path.join(home, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".acpx", "models-cache.json"),
    JSON.stringify({
      fetchedAt: new Date().toISOString(),
      models: [
        // Exactly the shape 109 live rows have: a reasoning object, no ladder,
        // and NO default_enabled.
        { id: "vendor/silent", name: "Silent", supported_parameters: ["tools"], reasoning: {} },
      ],
    }),
  );
  const show = runCli(["models", "show", "openrouter:vendor/silent"], home);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /on\/off only/);
  assert.match(show.stdout, /not stated upstream/);
  assert.doesNotMatch(show.stdout, /depth dflt {2}off/);

  const payload = JSON.parse(runCli(["models", "--json"], home).stdout) as ModelCatalogue;
  const silent = payload.models.find((model) => model.id === "vendor/silent");
  assert.equal(silent?.depth.kind === "boolean" ? silent.depth.defaultEnabled : "wrong", null);
});
