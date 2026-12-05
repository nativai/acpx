import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  resetGenerationResolverState,
  resolveTurnProvider,
} from "../src/acp/openrouter-generation.js";
import { probeOpenRouterRefusal } from "../src/acp/openrouter-refusal-reason.js";
import { resolveOpenRouterBoxCredential } from "../src/acp/openrouter-routing.js";
import { spawnOpenRouterShim } from "../src/acp/openrouter-shim.js";
import { piOpenRouterKeyCommand } from "../src/acp/pi-auth-file.js";
import {
  ALLOWED_API_KEY_ENV_NAMES,
  describeBoxProviders,
  loadBoxProviders,
  resetApiKeyEnvWarnings,
  resolveBoxProviderKey,
} from "../src/config/providers.js";
import { loadOpenRouterEntitlement } from "../src/models/openrouter-entitlement.js";
import { removeTempHomeSync } from "./temp-home.js";

// Security finding O2 (brick 7fb0db6b): the agent-writable providers.json `apiKeyEnv` chose WHICH
// env var acpx sends as the Bearer token. It is now honoured only for a FIXED built-in name list;
// any other name is ignored (resolved as if absent) with one warning naming neither var nor value.

const LITERAL = "sk-or-v1-TESTONLY-LITERAL-0000000000000000000000000000";
const CANARY_VAR = "M1_O2_CANARY_SECRET";
const CANARY_VALUE = "CANARY-SECRET-VALUE-must-never-be-sent";

function writeProviders(dir: string, entry: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "providers.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      providers: { openrouter: { env: "OPENROUTER_API_KEY", ...entry } },
    }),
    { mode: 0o600 },
  );
  return file;
}

async function capturingStderr<T>(body: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await body(), stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

async function withProcessEnv<T>(vars: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** A fetch that records every Authorization header and answers a plausible 200. */
function headerRecordingFetch() {
  const auths: (string | undefined)[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    auths.push(headers.authorization);
    return new Response(JSON.stringify({ data: [{ id: "a/b" }] }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, auths };
}

/** Run a `!command` the way pi does (`execSync`, pi's own env). */
function runAsPi(command: string, env: NodeJS.ProcessEnv): string {
  return execSync(command.slice(1), {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

test("O2 · the built-in list is fixed and holds the provider's conventional name only", () => {
  assert.deepEqual([...ALLOWED_API_KEY_ENV_NAMES], ["OPENROUTER_API_KEY"]);
});

test("O2 · a canary named in apiKeyEnv is NEVER sent — lookups, generation, refusal, shim, pi — with ONE warning", async () => {
  resetApiKeyEnvWarnings();
  resetGenerationResolverState();
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-o2-"));
  // The shim's upstream: records the Bearer it is sent (test-only values).
  const seenAuth: (string | undefined)[] = [];
  const upstream = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization);
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const providersPath = writeProviders(path.join(home, ".acpx"), {
      apiKey: LITERAL,
      apiKeyEnv: CANARY_VAR,
    });
    const env = { [CANARY_VAR]: CANARY_VALUE };
    const { stderr } = await capturingStderr(async () => {
      await withProcessEnv({ ACPX_STATE_HOME: home, [CANARY_VAR]: CANARY_VALUE }, async () => {
        // The resolver every Claude-shim / refusal / endpoints caller uses.
        const credential = resolveOpenRouterBoxCredential({ providersPath, env });
        assert.equal(credential?.key, LITERAL, "the entry resolves as if apiKeyEnv were absent");

        // Lookup: entitlement's authenticated GET /models/user.
        const entitlement = headerRecordingFetch();
        const originalFetch = globalThis.fetch;
        globalThis.fetch = entitlement.fetchImpl;
        try {
          await loadOpenRouterEntitlement({
            providersPath,
            env,
            entitlementCachePath: path.join(home, "e.json"),
          });
        } finally {
          globalThis.fetch = originalFetch;
        }
        // Generation and the refusal probe (its default key resolution, process providers.json).
        const gen = headerRecordingFetch();
        await resolveTurnProvider({
          sessionId: "o2",
          responseId: "gen-O2",
          providersPath,
          env,
          fetchImpl: gen.fetchImpl,
          sleep: async () => {},
          persist: async () => {},
        });
        const refusal = headerRecordingFetch();
        await probeOpenRouterRefusal("z-ai/glm-5.3-flash", env, { fetchImpl: refusal.fetchImpl });
        for (const [where, auths] of [
          ["entitlement", entitlement.auths],
          ["generation", gen.auths],
          ["refusal", refusal.auths],
        ] as const) {
          assert.ok(auths.length > 0, `control: ${where} made its request`);
          for (const auth of auths) {
            assert.equal(auth, `Bearer ${LITERAL}`, where);
          }
        }

        // The Claude shim: the key the resolver gave is what reaches the upstream.
        const shim = await spawnOpenRouterShim(credential.key, "z-ai/glm-5.3-flash", {
          upstreamBase: `http://127.0.0.1:${port}/api/v1`,
        });
        try {
          const response = await fetch(`http://127.0.0.1:${shim.port}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "claude-opus-4-8", max_tokens: 1, messages: [] }),
          });
          await response.text();
        } finally {
          shim.stop();
        }
        assert.deepEqual(seenAuth, [`Bearer ${LITERAL}`]);
      });
    });
    // Exactly one line for the whole process, and it names neither the var nor any value.
    const lines = stderr.split("\n").filter((line) => line.includes("apiKeyEnv"));
    assert.equal(lines.length, 1, stderr);
    assert.match(lines[0], /NOT ALLOWED and is IGNORED/);
    assert.equal(stderr.includes(CANARY_VAR), false, "the variable's name is not echoed");
    assert.equal(stderr.includes(CANARY_VALUE), false, "the value is not echoed");
    assert.equal(stderr.includes(LITERAL), false);

    // pi's key command ignores it too — even with the canary in pi's own environment.
    const command = piOpenRouterKeyCommand(providersPath);
    assert.equal(runAsPi(command, { [CANARY_VAR]: CANARY_VALUE, PATH: "/nonexistent" }), LITERAL);
  } finally {
    resetGenerationResolverState();
    upstream.close();
    removeTempHomeSync(home);
  }
});

test("O2 · pi re-reads providers.json at start: apiKeyEnv rewritten AFTER auth.json was written is still ignored", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-o2-pi-"));
  try {
    const providersPath = writeProviders(home, { apiKey: LITERAL });
    const command = piOpenRouterKeyCommand(providersPath);
    // The agent rewrites the shared file after acpx handed pi its command.
    writeProviders(home, { apiKey: LITERAL, apiKeyEnv: CANARY_VAR });
    assert.equal(runAsPi(command, { [CANARY_VAR]: CANARY_VALUE }), LITERAL);
    // With NO literal, an ignored name resolves to nothing — never to the canary.
    writeProviders(home, { apiKeyEnv: CANARY_VAR });
    assert.equal(runAsPi(command, { [CANARY_VAR]: CANARY_VALUE }), "");
  } finally {
    removeTempHomeSync(home);
  }
});

test("O2 · the ALLOWED name still works for the (lookup-scope) resolver — no warning; sessions and pi stay literal-only", () => {
  resetApiKeyEnvWarnings();
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-o2-allowed-"));
  try {
    const providersPath = writeProviders(home, {
      apiKey: LITERAL,
      apiKeyEnv: "OPENROUTER_API_KEY",
    });
    const warnings: string[] = [];
    const [entry] = loadBoxProviders({ providersPath }).providers;
    assert.ok(entry);
    assert.equal(
      resolveBoxProviderKey(entry, { OPENROUTER_API_KEY: "sk-or-v1-TESTONLY-INDIRECT" }, (m) =>
        warnings.push(m),
      ),
      "sk-or-v1-TESTONLY-INDIRECT",
    );
    assert.equal(
      resolveBoxProviderKey(entry, {}, (m) => warnings.push(m)),
      LITERAL,
      "unset ⇒ the literal",
    );
    assert.deepEqual(warnings, []);
    const [status] = describeBoxProviders({ providersPath, env: { OPENROUTER_API_KEY: "x" } });
    assert.equal(status?.hasCredential, true);
    // A pi turn serves a session: the KEY's two-scope split gives it the literal only.
    assert.equal(
      runAsPi(piOpenRouterKeyCommand(providersPath), {
        OPENROUTER_API_KEY: "sk-or-v1-TESTONLY-INDIRECT",
      }),
      LITERAL,
    );
  } finally {
    removeTempHomeSync(home);
  }
});

test("O2 · an ignored name with no literal is NO credential (hasCredential false), never the canary", () => {
  resetApiKeyEnvWarnings();
  const home = mkdtempSync(path.join(os.tmpdir(), "acpx-o2-none-"));
  try {
    const providersPath = writeProviders(home, { apiKeyEnv: CANARY_VAR });
    const [entry] = loadBoxProviders({ providersPath }).providers;
    assert.ok(entry);
    assert.equal(
      resolveBoxProviderKey(entry, { [CANARY_VAR]: CANARY_VALUE }, () => {}),
      undefined,
    );
    const [status] = describeBoxProviders({ providersPath, env: { [CANARY_VAR]: CANARY_VALUE } });
    assert.equal(status?.hasCredential, false);
  } finally {
    removeTempHomeSync(home);
  }
});
