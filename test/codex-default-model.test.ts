import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test as row } from "node:test";
import { AGENT_REGISTRY } from "../src/agent-registry.js";
import {
  DEFAULT_CODEX_MODEL,
  servedCodexDefault,
  withDefaultModelForNewSession,
} from "../src/session/default-model.js";
import {
  type Fixture,
  makeBox,
  operations,
  readRecord,
  recordPath,
  runCli,
  startStubAtrium,
} from "./umq-rig.js";

// brick c476e539 — a Codex agent started without a model was refused once OpenAI retired the default.
//
// The guarantee, for every way of starting: nobody named a model ⇒ the default, or, when the adapter's
// list lacks it, the model Codex names as current. Somebody named one ⇒ that one, or a refusal.
// Each row reads the model the turn was SERVED by (the mock's `session/prompt` log line) and the record.

const DEFAULT = DEFAULT_CODEX_MODEL;
const CURRENT = "gpt-6.1-terra[low]";
const NAMED = "gpt-6-astra[high]";
const WITH_DEFAULT = { current: CURRENT, models: [CURRENT, DEFAULT, "gpt-6.1-sol[high]", NAMED] };
const WITHOUT_DEFAULT = { current: CURRENT, models: [CURRENT, "gpt-6.1-terra[high]", NAMED] };
type List = typeof WITH_DEFAULT;

type Rig = { f: Fixture; env: NodeJS.ProcessEnv; offer: (list: List) => void };

function rig(list: List, extra: NodeJS.ProcessEnv = {}): Rig {
  const f = makeBox({ requestMib: 4000 });
  const file = path.join(f.root, "model-list.json");
  const offer = (next: List) => fs.writeFileSync(file, JSON.stringify(next));
  offer(list);
  const command = `${f.agent} --codex-acp --model-list ${JSON.stringify(file)}`;
  return { f, offer, env: { ...f.env, ACPX_CODEX_ACP_COMMAND: command, ...extra } };
}

/** Pod mode without a pod file: a create writes the record only and starts nothing (C1.3). */
function pod(f: Fixture, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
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
}

const QUICK_RELEASE = { ACPX_OWNER_IDLE_RELEASE_MS: "1000" };

/** Waits until the session's owner has let its idle adapter go. */
async function released(r: Rig, id: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const { pid } = readRecord(r.f, id) as { pid?: number };
    try {
      process.kill(pid ?? 0x7fffffff, 0);
    } catch {
      return;
    }
    assert.ok(Date.now() < deadline, `adapter ${pid} is still running`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const base = (f: Fixture, flags: string[] = []): string[] => [
  "--cwd",
  path.join(f.root, "work"),
  "--approve-all",
  "--format",
  "json",
  ...flags,
  "codex",
];

type Stored = {
  acpx: {
    sleeping?: unknown;
    current_model_id?: string;
    session_options?: { model?: string; model_source?: string };
  };
};
const stored = (r: Rig, id: string): Stored => readRecord(r.f, id) as Stored;
const pinOf = (r: Rig, id: string) => {
  const { acpx } = stored(r, id);
  return [acpx.session_options?.model, acpx.current_model_id, acpx.session_options?.model_source];
};
const served = (r: Rig): unknown[] =>
  operations(r.f)
    .filter((op) => op.method === "session/prompt")
    .map((op) => op.modelId);

async function sessions(
  r: Rig,
  mode: "live" | "pod",
  verb: string[],
  flags: string[] = [],
): Promise<string> {
  const stub = await startStubAtrium(() => ({
    status: 202,
    body: { delivery_id: "d-1", to: "x", status: "queued" },
  }));
  try {
    const env = { ...r.env, ACPX_UI_INTERNAL_URL: stub.url };
    const run = await runCli(
      [...base(r.f, flags), "sessions", ...verb],
      mode === "pod" ? pod(r.f, env) : env,
      r.f.root,
    );
    assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
    return (JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { acpxRecordId: string })
      .acpxRecordId;
  } finally {
    await stub.close();
  }
}

const prompt = (r: Rig, id: string, flags: string[] = []) =>
  runCli([...base(r.f, flags), "prompt", "--session-id", id, "hello"], r.env, r.f.root);

async function turn(r: Rig, id: string, flags: string[] = []) {
  const run = await prompt(r, id, flags);
  assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
  return run;
}

// Every row has a box of its own; run four at a time, because each starts several real processes.
describe("c476", { concurrency: 4 }, () => {
  for (const [offered, list, expected] of [
    ["offered", WITH_DEFAULT, DEFAULT],
    ["not offered", WITHOUT_DEFAULT, CURRENT],
  ] as const) {
    row(`c476 default ${offered}: one-shot exec is served by ${expected}`, async () => {
      const r = rig(list);
      const run = await runCli([...base(r.f), "exec", "hello"], r.env, r.f.root);
      assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
      assert.deepEqual(served(r), [expected]);
      const said = run.stderr.match(/is not offered; using/gu)?.length ?? 0;
      assert.equal(said, expected === DEFAULT ? 0 : 1, run.stderr);
    });

    for (const mode of ["live", "pod"] as const) {
      for (const flags of [[], ["--model", "default"]]) {
        row(
          `c476 default ${offered}: sessions new (${mode}) ${flags.join(" ") || "without a model"} — two turns served by ${expected}`,
          async () => {
            const r = rig(list);
            const id = await sessions(r, mode, ["new"], flags);
            assert.equal(stored(r, id).acpx.sleeping !== undefined, mode === "pod");
            await turn(r, id);
            const second = await turn(r, id);
            assert.deepEqual(served(r), [expected, expected]);
            assert.deepEqual(pinOf(r, id), [expected, expected, "default"]);
            assert.doesNotMatch(second.stderr, /is not offered/u, "said once");
          },
        );
      }
    }
  }

  row("c476: a depth without a model is kept, on the default and on the fallback", async () => {
    for (const [list, expected] of [
      [WITH_DEFAULT, "gpt-6.1-sol[high]"],
      [WITHOUT_DEFAULT, "gpt-6.1-terra[high]"],
    ] as const) {
      for (const flags of [
        ["--model", "default[high]"],
        ["--reasoning-effort", "high"],
      ]) {
        const r = rig(list);
        await turn(r, await sessions(r, "pod", ["new"], flags));
        assert.deepEqual(served(r), [expected], flags.join(" "));
      }
    }
  });

  row(
    "c476 ✗: a NAMED model that is not served is refused — exec, a live create, a first wake",
    async () => {
      const flags = ["--model", DEFAULT];
      const exec = rig(WITHOUT_DEFAULT);
      const run = await runCli([...base(exec.f, flags), "exec", "hello"], exec.env, exec.f.root);
      assert.notEqual(run.code, 0);
      assert.deepEqual(served(exec), []);

      const live = rig(WITHOUT_DEFAULT);
      const created = await runCli(
        [...base(live.f, flags), "sessions", "new"],
        live.env,
        live.f.root,
      );
      assert.notEqual(created.code, 0);
      assert.match(`${created.stderr}${created.stdout}`, /did not advertise that model/u);

      const wake = rig(WITHOUT_DEFAULT);
      const id = await sessions(wake, "pod", ["new"], flags);
      const refused = await prompt(wake, id);
      assert.notEqual(refused.code, 0);
      assert.deepEqual(served(wake), []);
      assert.equal(stored(wake, id).acpx.session_options?.model, DEFAULT, "the pin is kept");
    },
  );

  row(
    "c476: a model named later on a default session is a named one — served, then refused once retired",
    async () => {
      const r = rig(WITH_DEFAULT, QUICK_RELEASE);
      const id = await sessions(r, "pod", ["new"]);
      await turn(r, id);
      await turn(r, id, ["--model", NAMED]);
      assert.deepEqual(served(r), [DEFAULT, NAMED]);
      assert.deepEqual(pinOf(r, id), [NAMED, NAMED, "explicit"]);
      await released(r, id);
      r.offer({ current: CURRENT, models: [CURRENT, DEFAULT] });
      assert.notEqual((await prompt(r, id)).code, 0);
      assert.equal(served(r).length, 2);
    },
  );

  row(
    "c476: the default is retired under a session that already ran — it goes on, and the record says with what",
    async () => {
      const r = rig(WITH_DEFAULT, QUICK_RELEASE);
      const id = await sessions(r, "pod", ["new"]);
      await turn(r, id);
      await released(r, id);
      r.offer(WITHOUT_DEFAULT);
      await turn(r, id);
      await turn(r, id);
      assert.deepEqual(served(r), [DEFAULT, CURRENT, CURRENT]);
      assert.deepEqual(pinOf(r, id), [CURRENT, CURRENT, "default"]);
    },
  );

  for (const mode of ["live", "pod"] as const) {
    row(
      `c476 copy (${mode}): of a session nobody named a model for it moves to today's default; of a named one it is refused`,
      async () => {
        const r = rig(WITH_DEFAULT);
        const source = await sessions(r, "live", ["new"]);
        await turn(r, source);
        const repin = (model: string, model_source: string) => {
          const record = readRecord(r.f, source) as Stored;
          Object.assign(record.acpx.session_options ?? {}, { model, model_source });
          fs.writeFileSync(recordPath(r.f, source), JSON.stringify(record));
        };
        repin("gpt-5.6-sol[medium]", "default");
        const copy = await sessions(r, mode, ["copy", "--from", source]);
        await turn(r, copy);
        assert.equal(served(r).at(-1), DEFAULT);
        assert.deepEqual(pinOf(r, copy), [DEFAULT, DEFAULT, "default"]);

        repin("gpt-5.6-sol[medium]", "explicit");
        const turns = served(r).length;
        const env = mode === "pod" ? pod(r.f, r.env) : r.env;
        const run = await runCli(
          [...base(r.f), "sessions", "copy", "--from", source],
          env,
          r.f.root,
        );
        if (run.code === 0) {
          const id = (
            JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, string>
          ).acpxRecordId;
          assert.notEqual((await prompt(r, id)).code, 0);
        }
        assert.equal(served(r).length, turns, "no turn was served");
      },
    );
  }

  row(
    "c476: `--model default` under a Codex parent takes the default; without it the parent's model",
    async () => {
      const r = rig(WITH_DEFAULT);
      const parent = await sessions(
        r,
        "pod",
        ["new"],
        ["--model", NAMED, "--reasoning-effort", "high"],
      );
      const own = await sessions(r, "pod", ["new", "--parent-id", parent], ["--model", "default"]);
      assert.deepEqual(pinOf(r, own), [DEFAULT, DEFAULT, "default"]);
      const inherited = await sessions(r, "pod", ["new", "--parent-id", parent]);
      assert.deepEqual(pinOf(r, inherited), [NAMED, NAMED, "inherited"]);
    },
  );

  row("c476: a first message sent with `--model default` names no model", async () => {
    const r = rig(WITH_DEFAULT);
    const bodies: unknown[] = [];
    const stub = await startStubAtrium((request) => {
      bodies.push(request.body);
      return { status: 202, body: { delivery_id: "d-1", to: "x", status: "queued" } };
    });
    try {
      const run = await runCli(
        [...base(r.f, ["--model", "default"]), "sessions", "new", "--prompt", "go"],
        pod(r.f, { ...r.env, ACPX_UI_INTERNAL_URL: stub.url }),
        r.f.root,
      );
      assert.equal(run.code, 0, `${run.stderr}\n${run.stdout}`);
    } finally {
      await stub.close();
    }
    const sent = JSON.stringify(bodies.filter(Boolean));
    assert.match(sent, /go/u);
    assert.doesNotMatch(sent, /"model":/u);
  });

  row("c476: no list at all — the default stands as it is", () => {
    assert.equal(servedCodexDefault(DEFAULT, { currentModelId: "", availableModels: [] }), DEFAULT);
  });

  row(
    "c476 (Claude, Pi and a foreign command untouched): no default, and `default` keeps its own meaning",
    () => {
      for (const command of [AGENT_REGISTRY.claude, AGENT_REGISTRY.pi, "node my-codex.js"]) {
        for (const options of [undefined, {}, { model: "default" }, { model: "default[high]" }]) {
          assert.equal(withDefaultModelForNewSession(command, options), options);
        }
      }
      const named = { model: NAMED, modelSource: "explicit" };
      assert.equal(withDefaultModelForNewSession(AGENT_REGISTRY.codex, named), named);
    },
  );
});
