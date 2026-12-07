import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startOpenRouterShimForSession } from "../src/acp/auth-env.js";
import { applyHarnessConfigDir } from "../src/acp/harness-config-dir.js";
import {
  resetGenerationResolverState,
  resolveTurnProvider,
} from "../src/acp/openrouter-generation.js";
import { probeOpenRouterRefusal } from "../src/acp/openrouter-refusal-reason.js";
import { resetPiKnowledgeMemo } from "../src/acp/pi-model-knowledge.js";
import {
  DEFAULT_OPENROUTER_BASE_URL,
  describeBoxProviders,
  normalizeOpenRouterBaseUrl,
  OPENROUTER_BASE_ALLOW_ENV,
  OPENROUTER_GATEWAY_BASE_URL,
  resetOpenRouterBaseUrlWarnings,
  resolveOpenRouterBaseUrl,
  resolveOpenRouterLookupBaseUrl,
} from "../src/config/providers.js";
import {
  loadOpenRouterCatalogue,
  readOpenRouterCacheSync,
} from "../src/models/openrouter-catalogue.js";
import { loadOpenRouterEndpoints } from "../src/models/openrouter-endpoints.js";
import {
  loadOpenRouterEntitlement,
  readOpenRouterEntitlementSync,
} from "../src/models/openrouter-entitlement.js";
import { removeTempHomeSync } from "./temp-home.js";

// M1 (brick 9a6b5469): ONE setting — `providers.json` → `providers.openrouter.baseUrl`
// — read by every OpenRouter caller acpx has. Contract:
// /wisdom/Bricks/c4ebbab9-…/briefs/m1-contract.md.
//
// Every row here observes the OUTGOING URL (an intercepted fetch, or a capture
// server a real child process forwards to), never the code that builds it.

const SYNTHETIC_KEY = "sk-or-v1-TESTONLY-0000000000000000000000000000000000000000";
const STUB_BASE = "http://127.0.0.1:9/stub/api/v1";
const SLUG = "z-ai/glm-5.3-flash";

// 🛑 THE ALLOWLIST (brick 7fb0db6b): a configured base is used only when it is the
// default, the gateway, or listed in THIS process's ACPX_OPENROUTER_BASE_ALLOW. The
// rows below that point at STUB_BASE do so BECAUSE it is listed here — the
// "not listed ⇒ zero requests" rows at the end of the file unset it on purpose.
let allowBefore: string | undefined;
test.beforeEach(() => {
  allowBefore = process.env[OPENROUTER_BASE_ALLOW_ENV];
  process.env[OPENROUTER_BASE_ALLOW_ENV] = STUB_BASE;
});
test.afterEach(() => {
  if (allowBefore === undefined) {
    delete process.env[OPENROUTER_BASE_ALLOW_ENV];
  } else {
    process.env[OPENROUTER_BASE_ALLOW_ENV] = allowBefore;
  }
});

/** Run `body` with exactly these extra bases allowed (`undefined` ⇒ the env unset). */
async function withAllowedBases<T>(
  bases: string[] | undefined,
  body: () => Promise<T>,
): Promise<T> {
  const before = process.env[OPENROUTER_BASE_ALLOW_ENV];
  if (bases === undefined) {
    delete process.env[OPENROUTER_BASE_ALLOW_ENV];
  } else {
    process.env[OPENROUTER_BASE_ALLOW_ENV] = bases.join(",");
  }
  try {
    return await body();
  } finally {
    if (before === undefined) {
      delete process.env[OPENROUTER_BASE_ALLOW_ENV];
    } else {
      process.env[OPENROUTER_BASE_ALLOW_ENV] = before;
    }
  }
}

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A providers.json with the openrouter entry, optionally carrying `baseUrl`. */
function writeProviders(dir: string, baseUrl?: unknown): string {
  const file = path.join(dir, "providers.json");
  const entry: Record<string, unknown> = { env: "OPENROUTER_API_KEY", apiKey: SYNTHETIC_KEY };
  if (baseUrl !== undefined) {
    entry.baseUrl = baseUrl;
  }
  writeFileSync(file, JSON.stringify({ version: 1, providers: { openrouter: entry } }), {
    mode: 0o600,
  });
  return file;
}

/**
 * Point the PROCESS's `providers.json` lookup (`ACPX_STATE_HOME`) at a scratch home —
 * the path every default-lookup call site uses in production. Restored after `body`.
 */
async function withStateHome<T>(baseUrl: unknown, body: (home: string) => Promise<T>): Promise<T> {
  const home = tempDir("acpx-m1-state-");
  mkdirSync(path.join(home, ".acpx"), { recursive: true });
  writeProviders(path.join(home, ".acpx"), baseUrl);
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = home;
  try {
    return await body(home);
  } finally {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
    removeTempHomeSync(home);
  }
}

/** A fetch that records every URL and answers 200 with `body`. */
function recordingFetch(body: unknown = { data: [] }): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

async function withGlobalFetch<T>(fetchImpl: typeof fetch, body: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

// ── the resolver ─────────────────────────────────────────────────────────────

test("M1 resolver · no file, no entry, no field, or an empty field ⇒ the default base", () => {
  const dir = tempDir("acpx-m1-resolve-");
  try {
    assert.equal(
      resolveOpenRouterBaseUrl({ providersPath: path.join(dir, "absent.json") }),
      DEFAULT_OPENROUTER_BASE_URL,
    );
    assert.equal(
      resolveOpenRouterBaseUrl({ providersPath: writeProviders(dir) }),
      DEFAULT_OPENROUTER_BASE_URL,
    );
    assert.equal(
      resolveOpenRouterBaseUrl({ providersPath: writeProviders(dir, "  ") }),
      DEFAULT_OPENROUTER_BASE_URL,
    );
    assert.equal(DEFAULT_OPENROUTER_BASE_URL, "https://openrouter.ai/api/v1");
  } finally {
    removeTempHomeSync(dir);
  }
});

test("M1 resolver · a configured base is used as-is, trailing slashes stripped, /api/v1 never added", () => {
  const dir = tempDir("acpx-m1-resolve-");
  try {
    assert.equal(
      resolveOpenRouterBaseUrl({
        providersPath: writeProviders(
          dir,
          " http://llm-gateway.llm-gateway.svc.cluster.local:8080/api/v1// ",
        ),
      }),
      "http://llm-gateway.llm-gateway.svc.cluster.local:8080/api/v1",
    );
    // No path at all stays no path: the setting INCLUDES /api/v1 by contract.
    assert.equal(normalizeOpenRouterBaseUrl("https://gw.example"), "https://gw.example");
  } finally {
    removeTempHomeSync(dir);
  }
});

test("M1 resolver · a bad value ⇒ ONE warning naming the setting, never the value, and the default", () => {
  resetOpenRouterBaseUrlWarnings();
  const dir = tempDir("acpx-m1-resolve-");
  try {
    // A schemeless host is the likeliest typo. (Not `openrouter.ai/…`: that is a
    // substring of the default URL the line legitimately names.)
    for (const bad of ["not a url", "ftp://host/api/v1", "gw.example.internal/api/v1", 42]) {
      resetOpenRouterBaseUrlWarnings();
      const warnings: string[] = [];
      const options = {
        providersPath: writeProviders(dir, bad),
        warn: (message: string) => warnings.push(message),
      };
      assert.equal(resolveOpenRouterBaseUrl(options), DEFAULT_OPENROUTER_BASE_URL, String(bad));
      assert.equal(resolveOpenRouterBaseUrl(options), DEFAULT_OPENROUTER_BASE_URL, String(bad));
      if (typeof bad === "number") {
        // A non-string is not a value at all (parse drops it): plain default, no line.
        assert.deepEqual(warnings, []);
        continue;
      }
      assert.equal(warnings.length, 1, `exactly one line for ${bad}, however often it is read`);
      assert.match(warnings[0], /providers\.openrouter\.baseUrl/);
      assert.equal(warnings[0].includes(bad), false, "the bad value itself is never echoed");
    }
  } finally {
    removeTempHomeSync(dir);
  }
});

// Amendment 2026-12-05 (acpx-ui TE N1/N2): userinfo, a query or a fragment is invalid.
const SECRET = "s3cretPW-M1";
const AMENDMENT_CASES: [string, string][] = [
  ["userinfo user:pass", `http://gwuser:${SECRET}@gw.example.internal:8080/api/v1`],
  ["userinfo user only", "https://gwuser@gw.example.internal/api/v1"],
  ["userinfo empty @", "https://@gw.example.internal/api/v1"],
  ["query", "https://gw.example.internal/api/v1?tenant=a"],
  ["query empty ?", "https://gw.example.internal/api/v1?"],
  ["fragment", "https://gw.example.internal/api/v1#frag"],
  ["fragment empty #", "https://gw.example.internal/api/v1#"],
];

for (const [label, bad] of AMENDMENT_CASES) {
  test(`M1 resolver · NEGATIVE ${label} ⇒ default + one warning that never contains the value`, () => {
    resetOpenRouterBaseUrlWarnings();
    const dir = tempDir("acpx-m1-amend-");
    try {
      const warnings: string[] = [];
      const options = {
        providersPath: writeProviders(dir, bad),
        warn: (message: string) => warnings.push(message),
      };
      assert.equal(normalizeOpenRouterBaseUrl(bad), undefined);
      assert.equal(resolveOpenRouterBaseUrl(options), DEFAULT_OPENROUTER_BASE_URL);
      assert.equal(resolveOpenRouterBaseUrl(options), DEFAULT_OPENROUTER_BASE_URL);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /providers\.openrouter\.baseUrl/);
      assert.equal(warnings[0].includes(bad), false);
      assert.equal(warnings[0].includes(SECRET), false);
      assert.equal(warnings[0].includes("gwuser"), false);
      assert.equal(warnings[0].includes("gw.example.internal"), false);
    } finally {
      removeTempHomeSync(dir);
    }
  });
}

// Amendment 2 (2026-12-05): surrounding whitespace trimmed; inner whitespace invalid;
// the value used is always the normalised one.
test("M1 resolver · amendment 2: a trailing space and a trailing /\\n are trimmed, silently", () => {
  resetOpenRouterBaseUrlWarnings();
  const dir = tempDir("acpx-m1-ws-");
  try {
    for (const raw of [`${STUB_BASE} `, `${STUB_BASE}/\n`, `\t ${STUB_BASE}//\r\n `]) {
      const warnings: string[] = [];
      assert.equal(normalizeOpenRouterBaseUrl(raw), STUB_BASE, JSON.stringify(raw));
      // A lookup honours the allowed stub (beforeEach); a session takes only default/gateway.
      assert.equal(
        resolveOpenRouterLookupBaseUrl({
          providersPath: writeProviders(dir, raw),
          warn: (message: string) => warnings.push(message),
        }),
        STUB_BASE,
        JSON.stringify(raw),
      );
      const gatewayRaw = raw.replace(STUB_BASE, OPENROUTER_GATEWAY_BASE_URL);
      assert.equal(
        resolveOpenRouterBaseUrl({
          providersPath: writeProviders(dir, gatewayRaw),
          warn: (message: string) => warnings.push(message),
        }),
        OPENROUTER_GATEWAY_BASE_URL,
        JSON.stringify(gatewayRaw),
      );
      assert.deepEqual(warnings, [], "a trimmed value is valid — no warning");
    }
  } finally {
    removeTempHomeSync(dir);
  }
});

for (const [label, bad] of [
  ["an inner space in the path", "http://127.0.0.1:9/stub/api v1"],
  ["an inner space in the host", "http://gw example.internal/api/v1"],
  ["a space a stripped trailing / would re-expose", `${STUB_BASE} /`],
  ["an inner tab", "http://127.0.0.1:9/stub/api/\tv1"],
] as const) {
  test(`M1 resolver · amendment 2 NEGATIVE: ${label} ⇒ default + one warning without the value`, () => {
    resetOpenRouterBaseUrlWarnings();
    const dir = tempDir("acpx-m1-ws-");
    try {
      const warnings: string[] = [];
      const options = {
        providersPath: writeProviders(dir, bad),
        warn: (message: string) => warnings.push(message),
      };
      assert.equal(normalizeOpenRouterBaseUrl(bad), undefined);
      assert.equal(resolveOpenRouterBaseUrl(options), DEFAULT_OPENROUTER_BASE_URL);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes(bad.trim()), false);
      assert.equal(warnings[0].includes("127.0.0.1:9"), false);
    } finally {
      removeTempHomeSync(dir);
    }
  });
}

test("M1 amendment 2 · the cache stamp and the request URL use the NORMALISED base, not the raw string", async () => {
  const dir = tempDir("acpx-m1-ws-cache-");
  try {
    const cachePath = path.join(dir, "models-cache.json");
    const { fetchImpl, urls } = recordingFetch({ data: [{ id: "a/b" }] });
    await withGlobalFetch(fetchImpl, () =>
      loadOpenRouterCatalogue({ cachePath, providersPath: writeProviders(dir, `${STUB_BASE}/\n`) }),
    );
    assert.deepEqual(urls, [`${STUB_BASE}/models`], "no //models, no %0A");
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).baseUrl, STUB_BASE);
  } finally {
    removeTempHomeSync(dir);
  }
});

test("M1 amendment 2 · pi models.json carries the NORMALISED base for a raw value with a trailing space", () => {
  const fx = piFixture(`${OPENROUTER_GATEWAY_BASE_URL} `);
  try {
    const plan = applyHarnessConfigDir({
      env: fx.env,
      agentCommand: "node /opt/pi-acp/dist/index.js",
      sessionId: `m1-ws-${Math.random().toString(36).slice(2)}`,
      provisionModelId: "openrouter/vendor/unknown-to-pi",
      rootDir: path.join(fx.root, "cfg"),
      providersPath: fx.providersPath,
    });
    assert.ok(plan);
    const openrouter = JSON.parse(readFileSync(path.join(plan.dir, "models.json"), "utf8"))
      .providers.openrouter;
    assert.equal(openrouter.baseUrl, OPENROUTER_GATEWAY_BASE_URL);
    assert.equal(openrouter.models[0].baseUrl, OPENROUTER_GATEWAY_BASE_URL);
  } finally {
    removeTempHomeSync(fx.root);
  }
});

test("M1 resolver · CONTROL: the same base without userinfo/query/fragment is accepted", () => {
  // Guards the negative rows above against passing because the host itself is rejected.
  assert.equal(
    normalizeOpenRouterBaseUrl("http://gw.example.internal:8080/api/v1"),
    "http://gw.example.internal:8080/api/v1",
  );
});

test("M1 · a failing lookup under a userinfo base never echoes the password in its error", async () => {
  resetOpenRouterBaseUrlWarnings();
  const dir = tempDir("acpx-m1-echo-");
  try {
    const warnings: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let result;
    try {
      result = await withGlobalFetch(
        (async () =>
          new Response("down", { status: 503, statusText: "Service Unavailable" })) as typeof fetch,
        () =>
          loadOpenRouterCatalogue({
            cachePath: path.join(dir, "cache.json"),
            providersPath: writeProviders(dir, AMENDMENT_CASES[0][1]),
          }),
      );
    } finally {
      process.stderr.write = original;
    }
    assert.ok(result.error, "the lookup failed, so there is an error message to inspect");
    assert.match(result.error, /^https:\/\/openrouter\.ai\/api\/v1\/models responded 503/);
    assert.equal(result.error.includes(SECRET), false);
    assert.equal(warnings.join("").includes(SECRET), false);
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── `acpx providers list` (TE finding F-1): the RESOLVED base, never the raw value ──

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/** The real CLI, against a scratch HOME holding `providers.json` with this `baseUrl`. */
function providersList(baseUrl: unknown, format: "json" | "text"): string {
  const home = tempDir("acpx-m1-providers-cli-");
  try {
    mkdirSync(path.join(home, ".acpx"), { recursive: true });
    writeProviders(path.join(home, ".acpx"), baseUrl);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ACPX_STATE_HOME: home };
    for (const key of ["ACPX_SESSION_URL", "ACPX_SEAT_URL", "ACPX_BRICK", "ACPX_BRICK_PATH"]) {
      delete env[key];
    }
    const result = spawnSync(
      process.execPath,
      [CLI_PATH, "--cwd", home, "--format", format, "providers", "list"],
      { env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return `${result.stdout}\n${result.stderr}`;
  } finally {
    removeTempHomeSync(home);
  }
}

test("M1 providers · a valid base is reported normalised; no base reports the default", () => {
  const dir = tempDir("acpx-m1-resolve-");
  try {
    const [configured] = describeBoxProviders({
      providersPath: writeProviders(dir, ` ${OPENROUTER_GATEWAY_BASE_URL}/ `),
    });
    assert.equal(configured.baseUrl, OPENROUTER_GATEWAY_BASE_URL);
    assert.equal("baseUrlInvalid" in configured, false);
    const [unset] = describeBoxProviders({ providersPath: writeProviders(dir) });
    assert.equal(unset.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
    assert.equal("baseUrlInvalid" in unset, false);
    assert.equal(JSON.stringify([configured, unset]).includes(SYNTHETIC_KEY), false);
  } finally {
    removeTempHomeSync(dir);
  }
  // Positive control for the CLI rows below: a valid base DOES appear, in both forms.
  const json = JSON.parse(providersList(OPENROUTER_GATEWAY_BASE_URL, "json").split("\n")[0]) as {
    providers: { baseUrl?: string; baseUrlInvalid?: boolean }[];
  };
  assert.equal(json.providers[0].baseUrl, OPENROUTER_GATEWAY_BASE_URL);
  assert.ok(
    providersList(OPENROUTER_GATEWAY_BASE_URL, "text").includes(
      `base ${OPENROUTER_GATEWAY_BASE_URL}`,
    ),
  );
});

for (const [label, bad, needle] of [
  ["userinfo u:pw@", `http://gwuser:${SECRET}@gw.example.internal/api/v1`, SECRET],
  ["a query", "https://gw.example.internal/api/v1?token=QUERYSECRET", "QUERYSECRET"],
  ["a fragment", "https://gw.example.internal/api/v1#FRAGSECRET", "FRAGSECRET"],
  ["inner whitespace", "https://gw.example.internal/api WSSECRET/v1", "WSSECRET"],
] as const) {
  test(`M1 providers · NEGATIVE ${label}: neither JSON nor text output carries the raw value`, () => {
    const [status] = (() => {
      const dir = tempDir("acpx-m1-resolve-");
      try {
        return describeBoxProviders({ providersPath: writeProviders(dir, bad) });
      } finally {
        removeTempHomeSync(dir);
      }
    })();
    assert.equal(status.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
    assert.equal(status.baseUrlInvalid, true);

    const json = providersList(bad, "json");
    const text = providersList(bad, "text");
    for (const [form, output] of [
      ["json", json],
      ["text", text],
    ] as const) {
      assert.equal(output.includes(bad), false, `${form}: the raw value`);
      assert.equal(output.includes(needle), false, `${form}: the secret part`);
      assert.equal(output.includes("gw.example.internal"), false, `${form}: the configured host`);
    }
    const parsed = JSON.parse(json.split("\n")[0]) as {
      providers: { baseUrl?: string; baseUrlInvalid?: boolean }[];
    };
    assert.equal(parsed.providers[0].baseUrl, DEFAULT_OPENROUTER_BASE_URL);
    assert.equal(parsed.providers[0].baseUrlInvalid, true);
    assert.match(text, /configured baseUrl is INVALID/);
  });
}

// ── structural: no call site keeps its own host ──────────────────────────────

/**
 * Every CODE line under `root` that names `openrouter.ai`, except the two constants
 * allowed to: the default base, and pi's own shipped broken value (matched, never sent).
 * Comment lines are documentation, not call sites.
 */
function hardcodedOpenRouterHosts(root: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith(".ts")) {
        continue;
      }
      readFileSync(full, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (!line.includes("openrouter.ai")) {
            return;
          }
          const trimmed = line.trim();
          if (/^(\/\/|\*|\/\*)/.test(trimmed)) {
            return;
          }
          if (
            /^export const DEFAULT_OPENROUTER_BASE_URL = "https:\/\/openrouter\.ai\/api\/v1";$/.test(
              trimmed,
            )
          ) {
            return;
          }
          if (
            /^const PI_SHIPPED_OPENROUTER_BASE_NO_V1 = "https:\/\/openrouter\.ai\/api";$/.test(
              trimmed,
            )
          ) {
            return;
          }
          hits.push(`${path.relative(root, full)}:${index + 1}: ${trimmed}`);
        });
    }
  };
  walk(root);
  return hits;
}

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

test("M1 inventory · no code line in src/ names openrouter.ai outside the two allowed constants", () => {
  assert.ok(
    statSync(path.join(SRC_ROOT, "config", "providers.ts")).isFile(),
    "scanning the real src/",
  );
  assert.deepEqual(hardcodedOpenRouterHosts(SRC_ROOT), []);
});

test("M1 inventory · NEGATIVE: the scan flags a fresh file nobody registered", () => {
  const dir = tempDir("acpx-m1-scan-");
  try {
    mkdirSync(path.join(dir, "nested"));
    writeFileSync(
      path.join(dir, "nested", "fresh.ts"),
      [
        "// a comment naming https://openrouter.ai is fine",
        'export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";',
        'const URL = "https://openrouter.ai/api/v1/models";',
        "  const shimHost = (process.env.X || 'openrouter.ai').trim()",
      ].join("\n"),
    );
    assert.deepEqual(hardcodedOpenRouterHosts(dir), [
      'nested/fresh.ts:3: const URL = "https://openrouter.ai/api/v1/models";',
      "nested/fresh.ts:4: const shimHost = (process.env.X || 'openrouter.ai').trim()",
    ]);
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── 1. catalogue: GET <base>/models ──────────────────────────────────────────

test("M1 catalogue · default ⇒ today's URL; configured ⇒ <base>/models", async () => {
  const dir = tempDir("acpx-m1-cat-");
  try {
    for (const [base, expected] of [
      [undefined, "https://openrouter.ai/api/v1/models"],
      [STUB_BASE, `${STUB_BASE}/models`],
    ] as const) {
      const { fetchImpl, urls } = recordingFetch({ data: [{ id: "a/b" }] });
      await withGlobalFetch(fetchImpl, () =>
        loadOpenRouterCatalogue({
          cachePath: path.join(dir, `cache-${String(base)}.json`.replaceAll("/", "_")),
          providersPath: writeProviders(dir, base),
        }),
      );
      assert.deepEqual(urls, [expected]);
    }
  } finally {
    removeTempHomeSync(dir);
  }
});

test("M1 catalogue cache · rows from the default base are NOT served after the base moves", async () => {
  const dir = tempDir("acpx-m1-catcache-");
  try {
    const cachePath = path.join(dir, "models-cache.json");
    // A pre-M1 cache: no stamp, so it belongs to the default base.
    writeFileSync(
      cachePath,
      JSON.stringify({ fetchedAt: new Date().toISOString(), models: [{ id: "old/row" }] }),
    );
    // Same base ⇒ served (pre-M1 behaviour unchanged, no refetch on deploy).
    const sameBase = await loadOpenRouterCatalogue({
      cachePath,
      providersPath: writeProviders(dir),
      offline: true,
    });
    assert.deepEqual(
      sameBase.snapshot?.models.map((m) => m.id),
      ["old/row"],
    );
    assert.equal(readOpenRouterCacheSync(cachePath, DEFAULT_OPENROUTER_BASE_URL)?.models.length, 1);

    // Moved base ⇒ cold, offline AND as a stale-on-error fallback AND to the price readers.
    const providersPath = writeProviders(dir, STUB_BASE);
    const offline = await loadOpenRouterCatalogue({ cachePath, providersPath, offline: true });
    assert.equal(offline.snapshot, null);
    const failed = await loadOpenRouterCatalogue({
      cachePath,
      providersPath,
      fetchModels: async () => {
        throw new Error("stub down");
      },
    });
    assert.equal(failed.snapshot, null, "the other base's rows must not stand in on error");
    assert.equal(readOpenRouterCacheSync(cachePath, STUB_BASE), null);

    // A fetch from the new base re-stamps the file; the old base then reads it as cold.
    await loadOpenRouterCatalogue({
      cachePath,
      providersPath,
      fetchModels: async (base) => {
        assert.equal(base, STUB_BASE);
        return { fetchedAt: new Date().toISOString(), models: [{ id: "new/row" }] };
      },
    });
    assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).baseUrl, STUB_BASE);
    assert.deepEqual(
      readOpenRouterCacheSync(cachePath, STUB_BASE)?.models.map((m) => m.id),
      ["new/row"],
    );
    assert.equal(readOpenRouterCacheSync(cachePath, DEFAULT_OPENROUTER_BASE_URL), null);
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── 2. entitlement: GET <base>/models/user ───────────────────────────────────

test("M1 entitlement · default ⇒ today's URL; configured ⇒ <base>/models/user", async () => {
  const dir = tempDir("acpx-m1-ent-");
  try {
    for (const [base, expected] of [
      [undefined, "https://openrouter.ai/api/v1/models/user"],
      [STUB_BASE, `${STUB_BASE}/models/user`],
    ] as const) {
      const { fetchImpl, urls } = recordingFetch({ data: [{ id: "a/b" }] });
      await withGlobalFetch(fetchImpl, () =>
        loadOpenRouterEntitlement({
          entitlementCachePath: path.join(dir, `ent-${base ? "stub" : "default"}.json`),
          providersPath: writeProviders(dir, base),
          // NOT process.env: the suite bootstrap sets ACPX_NO_OPENROUTER_ENTITLEMENT_FETCH there.
          env: {},
        }),
      );
      assert.deepEqual(urls, [expected]);
    }
  } finally {
    removeTempHomeSync(dir);
  }
});

test("M1 entitlement cache · a set read from the default base is not believed after the base moves", async () => {
  const dir = tempDir("acpx-m1-entcache-");
  try {
    const entitlementCachePath = path.join(dir, "openrouter-entitlement.json");
    const defaultProviders = writeProviders(dir);
    await loadOpenRouterEntitlement({
      entitlementCachePath,
      providersPath: defaultProviders,
      env: {},
      fetchAllowed: async (_key, base) => {
        assert.equal(base, DEFAULT_OPENROUTER_BASE_URL);
        return { fetchedAt: new Date().toISOString(), modelIds: ["a/b"] };
      },
    });
    const sameBase = readOpenRouterEntitlementSync({
      entitlementCachePath,
      providersPath: defaultProviders,
      env: {},
    });
    assert.deepEqual([...(sameBase.allowed ?? [])], ["a/b"]);

    const moved = readOpenRouterEntitlementSync({
      entitlementCachePath,
      providersPath: writeProviders(dir, STUB_BASE),
      env: {},
    });
    assert.equal(moved.allowed, null, "UNKNOWN (fail open), never the other base's set");
    assert.match(moved.error ?? "", /different OpenRouter API base/);
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── 3. endpoints: GET <base>/models/{author}/{slug}/endpoints ────────────────

test("M1 endpoints · default ⇒ today's URL; configured (process providers.json) ⇒ <base>/models/…/endpoints", async () => {
  for (const [base, expected] of [
    [undefined, `https://openrouter.ai/api/v1/models/${SLUG}/endpoints`],
    [STUB_BASE, `${STUB_BASE}/models/${SLUG}/endpoints`],
  ] as const) {
    await withStateHome(base, async (home) => {
      const { fetchImpl, urls } = recordingFetch({ data: { endpoints: [] } });
      await withGlobalFetch(fetchImpl, () =>
        loadOpenRouterEndpoints(SLUG, SYNTHETIC_KEY, { cachePath: path.join(home, "ep.json") }),
      );
      assert.deepEqual(urls, [expected]);
    });
  }
});

test("M1 endpoints cache · rows from the default base are not served after the base moves", async () => {
  const dir = tempDir("acpx-m1-epcache-");
  try {
    const cachePath = path.join(dir, "ep.json");
    writeFileSync(
      cachePath,
      JSON.stringify({
        slug: SLUG,
        fetchedAt: new Date().toISOString(),
        endpoints: [{ providerSlug: "x" }],
      }),
    );
    const fail = async () => {
      throw new Error("stub down");
    };
    const same = await loadOpenRouterEndpoints(SLUG, undefined, {
      cachePath,
      baseUrl: DEFAULT_OPENROUTER_BASE_URL,
      fetchEndpoints: fail,
    });
    assert.equal(same.snapshot?.endpoints.length, 1, "pre-M1 file ⇒ default base, still served");
    const moved = await loadOpenRouterEndpoints(SLUG, undefined, {
      cachePath,
      baseUrl: STUB_BASE,
      fetchEndpoints: fail,
    });
    assert.equal(moved.snapshot, null, "not even as stale-on-error");
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── 4. generation: GET <base>/generation?id= ─────────────────────────────────

test("M1 generation · default ⇒ today's URL; configured ⇒ <base>/generation?id=", async () => {
  const dir = tempDir("acpx-m1-gen-");
  try {
    for (const [base, expected] of [
      [undefined, "https://openrouter.ai/api/v1/generation?id=gen-M1-1"],
      // Session-serving: only the default or the gateway (the allow env never applies, F-A1).
      [OPENROUTER_GATEWAY_BASE_URL, `${OPENROUTER_GATEWAY_BASE_URL}/generation?id=gen-M1-1`],
    ] as const) {
      resetGenerationResolverState();
      const { fetchImpl, urls } = recordingFetch({ data: { provider_name: "Modal" } });
      await resolveTurnProvider({
        sessionId: "m1",
        responseId: "gen-M1-1",
        providersPath: writeProviders(dir, base),
        env: {},
        fetchImpl,
        sleep: async () => {},
        persist: async () => {},
      });
      assert.deepEqual(urls, [expected]);
    }
  } finally {
    resetGenerationResolverState();
    removeTempHomeSync(dir);
  }
});

// ── 5. refusal probe: POST <base>/chat/completions ───────────────────────────

test("M1 refusal · default ⇒ today's URL; configured (process providers.json) ⇒ <base>/chat/completions", async () => {
  for (const [base, expected] of [
    [undefined, "https://openrouter.ai/api/v1/chat/completions"],
    [OPENROUTER_GATEWAY_BASE_URL, `${OPENROUTER_GATEWAY_BASE_URL}/chat/completions`],
  ] as const) {
    await withStateHome(base, async () => {
      const { fetchImpl, urls } = recordingFetch({});
      await probeOpenRouterRefusal(
        "z-ai/glm-5.3-flash",
        {},
        {
          fetchImpl,
          resolveKey: () => SYNTHETIC_KEY,
        },
      );
      assert.deepEqual(urls, [expected]);
    });
  }
});

// ── 6. pi: models.json provider baseUrl, the /v1 repair, the provisioned row ─

function piFixture(base: unknown) {
  const root = tempDir("acpx-m1-pi-");
  const home = path.join(root, "home");
  const agentDir = path.join(home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  // The box overlay with one of pi's 15 broken anthropic-messages rows.
  writeFileSync(
    path.join(agentDir, "models-store.json"),
    JSON.stringify({
      openrouter: {
        lastModified: 1,
        checkedAt: 1,
        models: [
          {
            id: "anthropic/claude-x",
            api: "anthropic-messages",
            provider: "openrouter",
            baseUrl: "https://openrouter.ai/api",
          },
        ],
      },
    }),
  );
  const knowledgePath = path.join(root, "pi-knowledge.json");
  writeFileSync(knowledgePath, JSON.stringify({ fetchedAt: new Date().toISOString(), ids: [] }));
  resetPiKnowledgeMemo();
  return {
    root,
    providersPath: writeProviders(root, base),
    env: {
      HOME: home,
      ACPX_PI_KNOWLEDGE_CACHE: knowledgePath,
      ACPX_MODELS_CACHE: path.join(root, "models-cache.json"),
      PATH: "/nonexistent-so-a-spawn-cannot-silently-succeed",
    } as NodeJS.ProcessEnv,
  };
}

test("M1 pi · models.json, the repaired row and a provisioned row all carry the resolved base", () => {
  for (const [base, expected] of [
    [undefined, "https://openrouter.ai/api/v1"],
    [OPENROUTER_GATEWAY_BASE_URL, OPENROUTER_GATEWAY_BASE_URL],
  ] as const) {
    const fx = piFixture(base);
    try {
      const plan = applyHarnessConfigDir({
        env: fx.env,
        agentCommand: "node /opt/pi-acp/dist/index.js",
        sessionId: `m1-${Math.random().toString(36).slice(2)}`,
        provisionModelId: "openrouter/vendor/unknown-to-pi",
        rootDir: path.join(fx.root, "cfg"),
        providersPath: fx.providersPath,
      });
      assert.ok(plan);
      const config = JSON.parse(readFileSync(path.join(plan.dir, "models.json"), "utf8"));
      const openrouter = config.providers.openrouter;
      // The provider id stays `openrouter`: pi's OpenRouter mode keys on it.
      assert.deepEqual(Object.keys(config.providers), ["openrouter"]);
      assert.equal(openrouter.baseUrl, expected);
      // A models.json definition's own baseUrl beats the provider's in pi.
      assert.equal(openrouter.models[0].id, "vendor/unknown-to-pi");
      assert.equal(openrouter.models[0].baseUrl, expected);
      const store = JSON.parse(readFileSync(path.join(plan.dir, "models-store.json"), "utf8"));
      const repaired = store.openrouter.models.find(
        (m: { id: string }) => m.id === "anthropic/claude-x",
      );
      assert.equal(repaired.baseUrl, expected, "the /v1 repair lands on the configured base");
      assert.equal(JSON.stringify(config).includes(SYNTHETIC_KEY), false);
      assert.equal(JSON.stringify(store).includes(SYNTHETIC_KEY), false);
    } finally {
      removeTempHomeSync(fx.root);
    }
  }
});

// ── 7. Claude picker shim: a real shim child, started by the production function ─

async function captureServer() {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(
      `${req.method ?? "?"} ${req.url ?? ""} auth=${req.headers.authorization ? "present" : "absent"}`,
    );
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen-1", type: "message", content: [] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    requests,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// The shim's FORWARDING to a configured base is proven against capture servers in
// test/openrouter-shim-provider.test.ts (the upstreamBase option). Through the SESSION path the only
// non-default base is the gateway literal, which does not exist here, so these rows read what
// startOpenRouterShimForSession handed the child — OR_UPSTREAM_BASE — and send nothing.
for (const [label, configured] of [
  ["the gateway literal", OPENROUTER_GATEWAY_BASE_URL],
  ["amendment 2: the gateway with a trailing space and slash", `${OPENROUTER_GATEWAY_BASE_URL}/ `],
] as const) {
  test(`M1 shim · startOpenRouterShimForSession hands the child providers.json's NORMALISED base (${label})`, async () => {
    await withStateHome(configured, async (home) => {
      const env: NodeJS.ProcessEnv = { HOME: home };
      const shim = await startOpenRouterShimForSession(
        env,
        "m1-shim",
        SYNTHETIC_KEY,
        SLUG,
        undefined,
      );
      try {
        assert.equal(env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${shim.port}`);
        assert.equal(childEnvVar(shim.pid, "OR_UPSTREAM_BASE"), OPENROUTER_GATEWAY_BASE_URL);
      } finally {
        shim.stop();
      }
    });
  });
}

// ── the allowlist (brick 7fb0db6b): providers.json is one box-wide, agent-writable file ──

/** Capture process.stderr for the duration of `body`. */
async function capturingStderr<T>(body: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await body();
    return { result, stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

/** One variable out of a child's environment — never the rest of it. */
function childEnvVar(pid: number, name: string): string | undefined {
  const entry = readFileSync(`/proc/${pid}/environ`, "utf8")
    .split("\0")
    .find((line) => line.startsWith(`${name}=`));
  return entry?.slice(name.length + 1);
}

test("ALLOWLIST · a NOT-listed stub gets ZERO requests on all 7 paths and never sees the key", async () => {
  resetOpenRouterBaseUrlWarnings();
  resetGenerationResolverState();
  const capture = await captureServer();
  const rogue = `${capture.origin}/api/v1`;
  try {
    await withAllowedBases(undefined, async () => {
      const { stderr } = await capturingStderr(async () => {
        const urls: string[] = [];
        // 1-5. the lookups (fetch recorded, never sent anywhere)
        await withStateHome(rogue, async (home) => {
          const providersPath = path.join(home, ".acpx", "providers.json");
          const recording = recordingFetch({ data: [{ id: "a/b" }] });
          await withGlobalFetch(recording.fetchImpl, async () => {
            await loadOpenRouterCatalogue({ cachePath: path.join(home, "c.json"), providersPath });
            await loadOpenRouterEntitlement({
              entitlementCachePath: path.join(home, "e.json"),
              providersPath,
              env: {},
            });
            await loadOpenRouterEndpoints(SLUG, SYNTHETIC_KEY, {
              cachePath: path.join(home, "ep.json"),
            });
          });
          urls.push(...recording.urls);
          const gen = recordingFetch({ data: { provider_name: "Modal" } });
          await resolveTurnProvider({
            sessionId: "allow",
            responseId: "gen-ALLOW",
            providersPath,
            env: {},
            fetchImpl: gen.fetchImpl,
            sleep: async () => {},
            persist: async () => {},
          });
          const refusal = recordingFetch({});
          await probeOpenRouterRefusal(
            SLUG,
            {},
            { fetchImpl: refusal.fetchImpl, resolveKey: () => SYNTHETIC_KEY },
          );
          urls.push(...gen.urls, ...refusal.urls);

          // 7. the shim: its child is handed the DEFAULT, not the rogue base
          const env: NodeJS.ProcessEnv = { HOME: home };
          const shim = await startOpenRouterShimForSession(
            env,
            "allow-shim",
            SYNTHETIC_KEY,
            SLUG,
            undefined,
          );
          try {
            assert.equal(childEnvVar(shim.pid, "OR_UPSTREAM_BASE"), DEFAULT_OPENROUTER_BASE_URL);
          } finally {
            shim.stop();
          }
        });
        assert.equal(urls.length, 5, "all five lookups were attempted");
        for (const url of urls) {
          assert.ok(url.startsWith(`${DEFAULT_OPENROUTER_BASE_URL}/`), url);
          assert.equal(url.includes(capture.origin), false, url);
        }
        // 6. pi models.json (its own providers.json path, same rogue value)
        const fx = piFixture(rogue);
        try {
          const plan = applyHarnessConfigDir({
            env: fx.env,
            agentCommand: "node /opt/pi-acp/dist/index.js",
            sessionId: `allow-${Math.random().toString(36).slice(2)}`,
            provisionModelId: "openrouter/vendor/unknown-to-pi",
            rootDir: path.join(fx.root, "cfg"),
            providersPath: fx.providersPath,
          });
          assert.ok(plan);
          const written = readFileSync(path.join(plan.dir, "models.json"), "utf8");
          const openrouter = JSON.parse(written).providers.openrouter;
          assert.equal(openrouter.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
          assert.equal(openrouter.models[0].baseUrl, DEFAULT_OPENROUTER_BASE_URL);
          assert.equal(written.includes(capture.origin), false);
        } finally {
          removeTempHomeSync(fx.root);
        }
      });
      // Nothing reached the rogue endpoint — no request, so no key either.
      assert.deepEqual(capture.requests, []);
      // …and it was said LOUDLY, without the value.
      assert.match(stderr, /baseUrl is NOT ALLOWED/);
      assert.equal(stderr.includes(capture.origin), false);
      assert.equal(stderr.includes(SYNTHETIC_KEY), false);
    });
  } finally {
    resetGenerationResolverState();
    await capture.close();
  }
});

test("ALLOWLIST · `providers list` reports baseUrlNotAllowed and the default, never the value", async () => {
  await withAllowedBases(undefined, async () => {
    const dir = tempDir("acpx-allow-status-");
    try {
      const [status] = describeBoxProviders({ providersPath: writeProviders(dir, STUB_BASE) });
      assert.equal(status.baseUrl, DEFAULT_OPENROUTER_BASE_URL);
      assert.equal(status.baseUrlNotAllowed, true);
      assert.equal("baseUrlInvalid" in status, false);
    } finally {
      removeTempHomeSync(dir);
    }
    const json = providersList(STUB_BASE, "json");
    const text = providersList(STUB_BASE, "text");
    assert.equal(json.includes("127.0.0.1:9"), false);
    assert.equal(text.includes("127.0.0.1:9"), false);
    const parsed = JSON.parse(json.split("\n")[0]) as {
      providers: { baseUrl?: string; baseUrlNotAllowed?: boolean }[];
    };
    assert.equal(parsed.providers[0].baseUrl, DEFAULT_OPENROUTER_BASE_URL);
    assert.equal(parsed.providers[0].baseUrlNotAllowed, true);
    assert.match(text, /configured baseUrl is NOT ALLOWED/);
  });
});

test("ALLOWLIST · the gateway literal is accepted with NO env", async () => {
  await withAllowedBases(undefined, async () => {
    const dir = tempDir("acpx-allow-gw-");
    try {
      const warnings: string[] = [];
      const providersPath = writeProviders(dir, `${OPENROUTER_GATEWAY_BASE_URL}/ `);
      assert.equal(
        resolveOpenRouterBaseUrl({ providersPath, warn: (m) => warnings.push(m) }),
        OPENROUTER_GATEWAY_BASE_URL,
      );
      assert.deepEqual(warnings, []);
      assert.equal(
        OPENROUTER_GATEWAY_BASE_URL,
        "http://llm-gateway.llm-gateway.svc.cluster.local:8080/api/v1",
      );
      const [status] = describeBoxProviders({ providersPath });
      assert.equal(status.baseUrl, OPENROUTER_GATEWAY_BASE_URL);
      assert.equal("baseUrlNotAllowed" in status, false);
    } finally {
      removeTempHomeSync(dir);
    }
  });
});

test("ALLOWLIST · a stub is accepted for LOOKUPS only when listed in the env — exact match, no prefix", async () => {
  const dir = tempDir("acpx-allow-env-");
  try {
    const providersPath = writeProviders(dir, STUB_BASE);
    const resolve = () => resolveOpenRouterLookupBaseUrl({ providersPath, warn: () => {} });
    await withAllowedBases(undefined, async () => {
      assert.equal(resolve(), DEFAULT_OPENROUTER_BASE_URL, "unset ⇒ refused");
    });
    await withAllowedBases(["https://other.example/api/v1"], async () => {
      assert.equal(resolve(), DEFAULT_OPENROUTER_BASE_URL, "listing something else ⇒ refused");
    });
    await withAllowedBases(["not a url", ` ${STUB_BASE}/ `], async () => {
      assert.equal(resolve(), STUB_BASE, "listed (normalised) ⇒ used; a garbage entry is ignored");
      // 🛑 F-A1: the SESSION resolver never takes it, listed or not.
      assert.equal(
        resolveOpenRouterBaseUrl({ providersPath, warn: () => {} }),
        DEFAULT_OPENROUTER_BASE_URL,
        "a session never uses an allow-env base",
      );
    });
    // Exact, not prefix: a longer path or a different port on the same host is refused.
    for (const near of [
      `${STUB_BASE}/x`,
      "http://127.0.0.1:9/stub/api/v10",
      "http://127.0.0.1:99/stub/api/v1",
    ]) {
      const nearPath = writeProviders(dir, near);
      await withAllowedBases([STUB_BASE], async () => {
        assert.equal(
          resolveOpenRouterLookupBaseUrl({ providersPath: nearPath, warn: () => {} }),
          DEFAULT_OPENROUTER_BASE_URL,
          near,
        );
      });
    }
  } finally {
    removeTempHomeSync(dir);
  }
});
