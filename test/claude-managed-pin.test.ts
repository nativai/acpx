import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_MANAGED_BASE_URL_PIN_REASON,
  CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV,
  ClaudeManagedBaseUrlPinError,
  claudeManagedSettingsBaseDir,
  readManagedAnthropicBaseUrlPin,
} from "../src/acp/claude-managed-policy.js";
import { AcpClient } from "../src/acp/client.js";
import { buildCatalogue } from "../src/models/catalogue.js";
import { ModelSlugError, validateModelSelection } from "../src/models/model-slug-validation.js";
import type { OpenRouterRawModel, OpenRouterSnapshot } from "../src/models/openrouter-catalogue.js";
import { removeTempHomeSync } from "./temp-home.js";

// Brick 60ffb95f (staging red M1-D2). A managed Claude policy that pins ANTHROPIC_BASE_URL
// overrides the shim URL, so a Claude picker turn could only end as Anthropic's "401 Invalid
// bearer token". acpx now refuses the route up front — at create, at spawn — and greys the
// OpenRouter rows for claude in the catalogue. Root cause and real-Claude reproduction:
// brick 9a6b5469 verification/M1-D2-INVESTIGATION.md.

const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const FIXTURE_PATH = path.resolve(process.cwd(), "test/fixtures/openrouter-models-2026-09-04.json");
const META = { fetchedAt: "2026-09-04T00:10:56.992Z", stale: false, error: null };
const CLAUDE_COMMAND = "node /opt/claude-agent-acp/dist/index.js";
const PI_COMMAND = "node /opt/pi-acp/dist/index.js";
const LITERAL_KEY = "sk-or-v1-TESTONLY-MANAGED-PIN-0000000000000000000000";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A scratch managed-settings base dir; `pin` writes env.ANTHROPIC_BASE_URL into `file`. */
function managedDir(
  options: { pin?: string; file?: "main" | "dropin"; raw?: string; dropInName?: string } = {},
): string {
  const dir = tempDir("acpx-managed-");
  const target =
    options.file === "dropin"
      ? path.join(dir, "managed-settings.d", options.dropInName ?? "50-hardening.json")
      : path.join(dir, "managed-settings.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const body =
    options.raw ??
    JSON.stringify({
      allowManagedHooksOnly: true,
      env: {
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        ...(options.pin === undefined ? {} : { ANTHROPIC_BASE_URL: options.pin }),
      },
    });
  fs.writeFileSync(target, body);
  return dir;
}

async function withSeam<T>(dir: string | undefined, body: () => Promise<T> | T): Promise<T> {
  const before = process.env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV];
  if (dir === undefined) {
    delete process.env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV];
  } else {
    process.env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV] = dir;
  }
  try {
    return await body();
  } finally {
    if (before === undefined) {
      delete process.env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV];
    } else {
      process.env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV] = before;
    }
  }
}

// ── detection ────────────────────────────────────────────────────────────────

test("PIN · Claude Code's fixed managed-settings base directories, per platform", () => {
  assert.equal(claudeManagedSettingsBaseDir("linux"), "/etc/claude-code");
  assert.equal(claudeManagedSettingsBaseDir("darwin"), "/Library/Application Support/ClaudeCode");
  assert.equal(claudeManagedSettingsBaseDir("win32"), "C:\\Program Files\\ClaudeCode");
});

test("PIN · env.ANTHROPIC_BASE_URL in managed-settings.json, in a drop-in, or EMPTY is a pin; other env is not", () => {
  for (const [label, options, expected, file] of [
    ["main file", { pin: "https://api.anthropic.com" }, true, "managed-settings.json"],
    [
      "drop-in",
      { pin: "https://api.anthropic.com", file: "dropin" as const },
      true,
      "50-hardening.json",
    ],
    ["empty value", { pin: "" }, true, "managed-settings.json"],
    ["no base url in env", {}, false, undefined],
    ["malformed json", { raw: "{not json" }, false, undefined],
    // Claude Code applies a BOM-prefixed managed file, so acpx must see its pin (TE N1).
    [
      "UTF-8 BOM",
      {
        raw: `\uFEFF${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } })}`,
      },
      true,
      "managed-settings.json",
    ],
    // Claude Code skips hidden drop-ins (`!name.startsWith(".")`), so acpx must not refuse on one (TE N2).
    [
      "hidden drop-in",
      { pin: "https://api.anthropic.com", file: "dropin" as const, dropInName: ".99-pin.json" },
      false,
      undefined,
    ],
    // Control for the row above: the same pin in a visible drop-in IS seen.
    [
      "visible drop-in, same pin",
      { pin: "https://api.anthropic.com", file: "dropin" as const, dropInName: "99-pin.json" },
      true,
      "99-pin.json",
    ],
  ] as const) {
    const dir = managedDir(options);
    try {
      const pin = readManagedAnthropicBaseUrlPin({ baseDir: dir });
      assert.equal(pin !== undefined, expected, label);
      if (file) {
        assert.equal(path.basename(pin?.file ?? ""), file, label);
      }
    } finally {
      removeTempHomeSync(dir);
    }
  }
  assert.equal(
    readManagedAnthropicBaseUrlPin({ baseDir: path.join(os.tmpdir(), "acpx-no-such-managed") }),
    undefined,
  );
});

test("PIN · the test seam is honoured ONLY under a non-empty NODE_TEST_CONTEXT", () => {
  const dir = managedDir({ pin: "https://api.anthropic.com" });
  try {
    const seamed = { [CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV]: dir };
    assert.ok(
      readManagedAnthropicBaseUrlPin({
        env: { ...seamed, NODE_TEST_CONTEXT: "child" },
        platform: "win32",
      }),
    );
    // Without the test context the seam is ignored and the fixed (here: absent) dir is read.
    assert.equal(readManagedAnthropicBaseUrlPin({ env: seamed, platform: "win32" }), undefined);
    assert.equal(
      readManagedAnthropicBaseUrlPin({
        env: { ...seamed, NODE_TEST_CONTEXT: "" },
        platform: "win32",
      }),
      undefined,
    );
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── the catalogue: OpenRouter rows greyed for claude, with the reason ─────────

function fixtureRows(): OpenRouterRawModel[] {
  return (JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as OpenRouterSnapshot).models;
}

test("CATALOGUE · with the pin, OpenRouter rows are unavailable for claude with the reason; pi and native rows unchanged", () => {
  const rows = fixtureRows();
  const open = buildCatalogue(rows, META, { managedClaudeBaseUrlPin: false });
  const pinned = buildCatalogue(rows, META, { managedClaudeBaseUrlPin: true });
  // A row claude CAN reach without the pin — so the pinned answer below can fail.
  const reachable = open.models.find((m) => m.source === "openrouter" && m.availability.claude?.ok);
  assert.ok(reachable, "control: the fixture has an OpenRouter row claude can reach");
  const same = pinned.models.find((m) => m.source === reachable.source && m.id === reachable.id);
  assert.equal(same?.availability.claude?.ok, false);
  assert.equal(same?.availability.claude?.reason, CLAUDE_MANAGED_BASE_URL_PIN_REASON);
  assert.match(
    same?.availability.claude?.message ?? "",
    /managed Claude policy pins ANTHROPIC_BASE_URL.*use Pi/,
  );
  // pi is not routed through the shim: unchanged.
  assert.deepEqual(same?.availability.pi, reachable.availability.pi);
  // A harness-native claude row is not an OpenRouter route: unchanged.
  const native = open.models.find((m) => m.source !== "openrouter" && m.availability.claude?.ok);
  assert.ok(native, "control: a native claude row");
  const nativePinned = pinned.models.find((m) => m.source === native.source && m.id === native.id);
  assert.deepEqual(nativePinned?.availability.claude, native.availability.claude);
  // Rows are annotated, never filtered.
  assert.equal(pinned.models.length, open.models.length);
});

// ── the create tier ──────────────────────────────────────────────────────────

test("CREATE · an OpenRouter model for claude is refused on a pinned box (prefixed and bare); pi and no-pin pass", async () => {
  const rows = fixtureRows();
  const catalogue = buildCatalogue(rows, META, {});
  const bare = catalogue.models.find((m) => m.source === "openrouter" && m.availability.claude?.ok);
  assert.ok(bare);
  const dir = managedDir({ pin: "https://api.anthropic.com" });
  const openDir = managedDir();
  try {
    await withSeam(dir, () => {
      for (const model of [`openrouter:${bare.id}`, bare.id]) {
        assert.throws(
          () =>
            validateModelSelection(catalogue, {
              model,
              agentName: "claude",
              agentCommand: CLAUDE_COMMAND,
            }),
          (error: unknown) =>
            error instanceof ModelSlugError &&
            error.detailCode === "MODEL_CLAUDE_MANAGED_BASE_URL_PIN" &&
            error.policyReason === CLAUDE_MANAGED_BASE_URL_PIN_REASON &&
            error.message.includes(`"${model}"`) &&
            error.message.includes(
              "managed Claude policy pins ANTHROPIC_BASE_URL, so Claude cannot be routed through the OpenRouter shim",
            ) &&
            error.message.includes("Use Pi for OpenRouter models"),
          model,
        );
      }
      // pi is not routed through the shim: no refusal for the same model.
      assert.doesNotThrow(() =>
        validateModelSelection(catalogue, {
          model: bare.id,
          agentName: "pi",
          agentCommand: PI_COMMAND,
        }),
      );
    });
    // CONTROL: no pin ⇒ the same claude create validates.
    await withSeam(openDir, () => {
      assert.doesNotThrow(() =>
        validateModelSelection(catalogue, {
          model: `openrouter:${bare.id}`,
          agentName: "claude",
          agentCommand: CLAUDE_COMMAND,
        }),
      );
    });
  } finally {
    removeTempHomeSync(dir);
    removeTempHomeSync(openDir);
  }
});

// ── the spawn path: refused before the key, the shim and the adapter ──────────

async function withStateHome<T>(body: (home: string) => Promise<T>): Promise<T> {
  const home = tempDir("acpx-managed-home-");
  fs.mkdirSync(path.join(home, ".acpx"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".acpx", "providers.json"),
    JSON.stringify({
      version: 1,
      providers: { openrouter: { env: "OPENROUTER_API_KEY", apiKey: LITERAL_KEY } },
    }),
    { mode: 0o600 },
  );
  const before = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = home;
  try {
    return await body(home);
  } finally {
    if (before === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = before;
    }
    removeTempHomeSync(home);
  }
}

function claudeMockClient(home: string, envDump: string): AcpClient {
  const linkDir = path.join(home, "claude-agent-acp");
  fs.mkdirSync(linkDir, { recursive: true });
  const link = path.join(linkDir, "mock-agent.js");
  if (!fs.existsSync(link)) {
    fs.symlinkSync(MOCK_AGENT_PATH, link);
  }
  return new AcpClient({
    agentCommand: `node ${JSON.stringify(link)} --env-dump-file ${JSON.stringify(envDump)} --env-dump-extra ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN`,
    cwd: home,
    permissionMode: "approve-reads",
    sessionOptions: { model: "openrouter:z-ai/glm-5.3-flash" },
    sessionContext: { seatNameGeneric: false, acpxRecordId: "rec-managed-pin" },
  });
}

test("SPAWN · NEGATIVE: with the pin the picker route is refused before ANY shim or adapter exists — 0 requests anywhere", async () => {
  const dir = managedDir({ pin: "https://api.anthropic.com" });
  try {
    await withSeam(dir, () =>
      withStateHome(async (home) => {
        const envDump = path.join(home, "adapter-env.json");
        const client = claudeMockClient(home, envDump);
        try {
          await assert.rejects(
            () => client.start(),
            (error: unknown) =>
              error instanceof ClaudeManagedBaseUrlPinError &&
              error.detailCode === "CLAUDE_MANAGED_BASE_URL_PIN" &&
              // The model as typed, prefix kept, like the create tier (TE N5).
              error.message.includes('"openrouter:z-ai/glm-5.3-flash"') &&
              error.message.includes("Use Pi for OpenRouter models"),
          );
        } finally {
          await client.close().catch(() => {});
        }
        // No adapter was spawned (it would have dumped its env), and no shim was started
        // (it creates the session's or-<id> config dir first): nothing could send a request —
        // not to the shim, OpenRouter or Anthropic.
        assert.equal(fs.existsSync(envDump), false, "an adapter was spawned");
        const subs = path.join(home, ".acpx", "subscriptions");
        const orDirs = fs.existsSync(subs)
          ? fs.readdirSync(subs).filter((d) => d.startsWith("or-"))
          : [];
        assert.deepEqual(orDirs, [], "a shim was started");
      }),
    );
  } finally {
    removeTempHomeSync(dir);
  }
});

test("SPAWN · CONTROL: no pin — the picker route works as today (adapter pointed at the loopback shim)", async () => {
  const dir = managedDir();
  try {
    await withSeam(dir, () =>
      withStateHome(async (home) => {
        const envDump = path.join(home, "adapter-env.json");
        const client = claudeMockClient(home, envDump);
        try {
          await client.start();
        } finally {
          await client.close().catch(() => {});
        }
        const dump = JSON.parse(fs.readFileSync(envDump, "utf8")) as Record<string, string>;
        assert.match(dump.ANTHROPIC_BASE_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.equal(dump.ANTHROPIC_AUTH_TOKEN, "acpx-openrouter-shim-placeholder");
      }),
    );
  } finally {
    removeTempHomeSync(dir);
  }
});

// ── the real CLI: create is refused, and `models list` shows the reason ───────

function runCli(
  args: string[],
  home: string,
  extra: Record<string, string>,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      ACPX_STATE_HOME: home,
      ACPX_NO_CATALOGUE_WARM: "1",
      ...extra,
    };
    for (const key of [
      "ACPX_SESSION_URL",
      "ACPX_SESSION_NAME",
      "ACPX_PARENT_SESSION_URL",
      "ACPX_SEAT_URL",
      "ACPX_BRICK",
      "ACPX_BRICK_PATH",
      "ACPX_OWNER_LOG",
    ]) {
      delete env[key];
    }
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

test("CLI · `claude sessions new --model openrouter:<slug>` on a pinned box is refused with the clear message, not a 401", async () => {
  const dir = managedDir({ pin: "https://api.anthropic.com" });
  const home = tempDir("acpx-managed-cli-");
  try {
    const result = await runCli(
      ["--format", "json", "--model", "openrouter:z-ai/glm-5.3-flash", "claude", "sessions", "new"],
      home,
      { [CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV]: dir },
    );
    assert.notEqual(result.code, 0, result.out);
    assert.match(result.out, /managed Claude policy pins ANTHROPIC_BASE_URL/);
    assert.match(result.out, /Use Pi for OpenRouter models/);
    assert.doesNotMatch(result.out, /401|Invalid bearer token/);
  } finally {
    removeTempHomeSync(home);
    removeTempHomeSync(dir);
  }
});

test("CLI · `models list --agent claude` on a pinned box marks OpenRouter rows unavailable with the reason", async () => {
  const dir = managedDir({ pin: "https://api.anthropic.com" });
  const openDir = managedDir();
  const home = tempDir("acpx-managed-list-");
  try {
    fs.mkdirSync(path.join(home, ".acpx"), { recursive: true });
    const rows = fixtureRows();
    fs.writeFileSync(
      path.join(home, ".acpx", "models-cache.json"),
      JSON.stringify({ fetchedAt: new Date().toISOString(), models: rows }),
    );
    const listed = await runCli(["--format", "json", "models", "list", "--agent", "claude"], home, {
      [CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV]: dir,
    });
    assert.equal(listed.code, 0, listed.out);
    assert.match(listed.out, new RegExp(CLAUDE_MANAGED_BASE_URL_PIN_REASON));
    // CONTROL: the same list without the pin carries no such reason.
    const open = await runCli(["--format", "json", "models", "list", "--agent", "claude"], home, {
      [CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV]: openDir,
    });
    assert.equal(open.code, 0, open.out);
    assert.doesNotMatch(open.out, new RegExp(CLAUDE_MANAGED_BASE_URL_PIN_REASON));
  } finally {
    removeTempHomeSync(home);
    removeTempHomeSync(dir);
    removeTempHomeSync(openDir);
  }
});
