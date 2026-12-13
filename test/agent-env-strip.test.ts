import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripAgentInheritedEnv } from "../src/acp/agent-credential-env.js";
import { buildAgentSpawnOptions } from "../src/acp/auth-env.js";
import { AcpClient } from "../src/acp/client.js";
import { buildTerminalSpawnOptions } from "../src/acp/terminal-manager.js";
import { runShellAction } from "../src/flows/executors/shell.js";
import { removeTempHome } from "./temp-home.js";

// bricks 21f9228d + f705e77a (container dfc030e9) — ONE strip for every agent-reachable spawn.
//
// `stripAgentInheritedEnv` (src/acp/agent-credential-env.ts) is the single builder step that removes
// the box credentials (plain + ACPX_AUTH_), the bricks-realm credential prefix, the caller-scoped names,
// ACPX_QUEUE_OWNER_PAYLOAD (the owner's options JSON, `authCredentials` included) and ACPX_OWNER_LOG from
// an INHERITED environment. Each class-A spawn path below gets one case that plants all of them in the
// parent (`process.env`), spawns a REAL child, and reads what the child itself saw — with positive
// controls in the same case (a planted marker, GITHUB_TOKEN, HOST all arrive; an explicit value wins),
// so a child with an empty env cannot pass.
//
// ── Spawn-path table (src/, at dfc030e9) ─────────────────────────────────────────────────────────────
// Class A — agent-reachable: runs a harness or a command an agent / flow author wrote. MUST strip.
//   acp/client.ts spawnAgentProcess (adapter)     env: buildAgentSpawnOptions → buildAgentEnvironment
//                                                  → stripAgentInheritedEnv (last write)   test: (A1)(A2)
//   acp/session-primer.ts execSessionPrimer       env: the adapter env above (client.ts renderOsPrimer
//                                                  passes agentSpawnEnv)                    test: via (A1)
//   acp/terminal-manager.ts spawn (terminal/create) env: toEnvObject → stripAgentInheritedEnv  test: (T)
//   flows/executors/shell.ts runShellAction       env: buildShellActionEnv → stripAgentInheritedEnv
//                                                                                            test: (F)
// Class B — acpx-internal fixed command, exempt or on its own builder (unchanged by this lane):
//   terminal-manager.ts ps / powershell / taskkill   process-tree probes of our own children; fixed argv
//   process-identity.ts, queue-owner-runtime.ts ps    fixed `ps` probes
//   client-process.ts execFile wslpath                fixed path conversion (Windows only)
//   atrium-os.ts execFile git rev-parse               fixed git read of the OS root
//   agent-command.ts readCommandOutput                fixed `<agent> --version`-style probe, no prompt
//   brick-context.ts / cli/session/brick-link.ts      `brick` CLI — own builders brickContextEnv/brickChildEnv
//   acp/openrouter-shim.ts                            our shim; needs the key it is handed; deleteCallerScopedEnv
//   models/catalogue-warm.ts                          this CLI (`models --warm`); withoutCallerScopedEnv
//   acp/pi-model-knowledge.ts spawnSync (+ inner pi)  pi `--mode rpc` model-list read, no prompt; own
//                                                     piKnowledgeReadEnv (placeholder OpenRouter key)
//   cli/session/queue-owner-process.ts                the queue owner itself — keeps its env (needs e.g.
//                                                     the OpenRouter key for the shim); own builder
//   pod/verdict-child.ts, pod/routed-call.ts          this CLI / the routed transport; own childEnv / input.env
//   cli/box-command.ts                                box refresh script — may restart the acpx-ui SERVER,
//                                                     which needs QDRANT_API_KEY / *_PG_PASSWORD: NOT stripped
//   capacity/run-build.ts                             build wrapper; an agent-invoked build already carries
//                                                     the agent's stripped env, a refresh's needs the box's
//   pod/armed-guards.ts                               wraps child_process to REFUSE spawns; spawns nothing
//
// Which test goes red if a fix line is reverted:
//   auth-env.ts `stripAgentInheritedEnv(env)`          → (A1), (A2)
//   terminal-manager.ts `stripAgentInheritedEnv(merged)` → (T)
//   flows/executors/shell.ts `buildShellActionEnv`     → (F)
//   agent-credential-env.ts `delete env[QUEUE_OWNER_PAYLOAD_ENV]` → (A1), (A2), (T), (F), (U)
//   cli/queue/owner-env.ts owner self-delete           → test/queue-owner-env.test.ts
//     "removes the payload from the env it was read from"
//
// ⚠️ SENTINELS ONLY: every planted value is `TESTONLY-…`; names are restored afterwards.

const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const SENTINEL = "TESTONLY-dfc030e9-sentinel";
const PAYLOAD = JSON.stringify({ sessionId: "TESTONLY", authCredentials: { k: SENTINEL } });

/** Planted in the parent; each MUST be absent in the child. */
const STRIPPED: Record<string, string> = {
  QDRANT_API_KEY: SENTINEL,
  ACPX_AUTH_TRANSCRIPTS_PG_PASSWORD: SENTINEL,
  ACPX_BRICKS_CREDENTIAL_FILE: `/tmp/${SENTINEL}`,
  ACPX_QUEUE_OWNER_PAYLOAD: PAYLOAD,
  ACPX_OWNER_LOG: "1",
};
/** Planted in the parent; each MUST arrive in the child unchanged (positive controls). */
const KEPT: Record<string, string> = {
  FLOW_TEST_MARKER: "marker-dfc030e9",
  GITHUB_TOKEN: "kept-github-token",
  HOST: "0.0.0.0",
};
const DUMPED = [...Object.keys(STRIPPED), ...Object.keys(KEPT), "EXPLICIT_WINS"];

async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

function assertStrippedAndKept(seen: Record<string, string | null | undefined>, where: string) {
  for (const [name, value] of Object.entries(KEPT)) {
    assert.equal(seen[name], value, `control (${where}): ${name} must reach the child`);
  }
  for (const name of Object.keys(STRIPPED)) {
    assert.equal(seen[name] ?? null, null, `${where}: ${name} reached the child`);
  }
  assert.ok(!JSON.stringify(seen).includes(SENTINEL), `${where}: a sentinel reached the child`);
}

/** `node -e` that prints the named variables as the CHILD sees them. */
const PRINT_ENV = [
  "-e",
  "process.stdout.write(JSON.stringify(Object.fromEntries(process.argv.slice(1).map((n) => [n, process.env[n] ?? null]))))",
  ...DUMPED,
];

test("(U) stripAgentInheritedEnv removes every family in place and nothing else", () => {
  const env: NodeJS.ProcessEnv = {
    ...STRIPPED,
    ...KEPT,
    FAL_KEY: SENTINEL,
    ACPX_AUTH_FAL_KEY: SENTINEL,
    ACPX_BRICKS_ANYTHING_NEW: SENTINEL,
    ACPX_OPENROUTER_BASE_ALLOW: SENTINEL,
    // The no-S family is ordinary config every agent needs (bricks-credential.ts) — must stay.
    ACPX_BRICK_POOL_DIR: "/pool",
    PORT: "3456",
  };
  stripAgentInheritedEnv(env);
  assert.deepEqual(
    Object.keys(env).toSorted(),
    [...Object.keys(KEPT), "ACPX_BRICK_POOL_DIR", "PORT"].toSorted(),
  );
});

test("(A2) buildAgentSpawnOptions: ACPX_QUEUE_OWNER_PAYLOAD and the credentials are not in the adapter env", async () => {
  await withEnv({ ...STRIPPED, ...KEPT }, async () => {
    const env = buildAgentSpawnOptions(os.tmpdir(), undefined).env;
    assert.equal("ACPX_QUEUE_OWNER_PAYLOAD" in env, false);
    assertStrippedAndKept(env, "buildAgentSpawnOptions");
  });
});

test("(A1) adapter: a real agent process does not inherit the payload or the credentials", async () => {
  const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-dfc-home-"));
  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-dfc-cwd-"));
  await fs.mkdir(path.join(stateHome, ".acpx"), { recursive: true });
  const envDumpPath = path.join(scratchDir, "env-dump.json");
  try {
    await withEnv({ ...STRIPPED, ...KEPT, ACPX_STATE_HOME: stateHome }, async () => {
      const client = new AcpClient({
        agentCommand:
          `node ${JSON.stringify(MOCK_AGENT_PATH)} ` +
          `--env-dump-file ${JSON.stringify(envDumpPath)} ` +
          `--env-dump-extra ${DUMPED.join(",")}`,
        cwd: scratchDir,
        permissionMode: "approve-reads",
        sessionContext: { seatNameGeneric: false, acpxRecordId: "rec-dfc030e9" },
      });
      try {
        await client.start();
        await client.createSession();
      } finally {
        await client.close().catch(() => {});
      }
    });
    const dump = JSON.parse(await fs.readFile(envDumpPath, "utf8")) as Record<string, string>;
    assertStrippedAndKept(dump, "adapter");
  } finally {
    await removeTempHome(stateHome);
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});

test("(T) terminal/create: a real terminal command does not inherit them; a requested name wins", async () => {
  await withEnv({ ...STRIPPED, ...KEPT }, async () => {
    const options = buildTerminalSpawnOptions(process.execPath, os.tmpdir(), [
      { name: "EXPLICIT_WINS", value: "requested" },
      { name: "QDRANT_API_KEY", value: "requested-explicitly" },
    ]);
    const child = spawnSync(process.execPath, PRINT_ENV, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    const seen = JSON.parse(child.stdout) as Record<string, string | null>;
    assert.equal(seen.EXPLICIT_WINS, "requested");
    // Same rule as PORT: a request that names a stripped credential keeps it.
    assert.equal(seen.QDRANT_API_KEY, "requested-explicitly");
    assertStrippedAndKept({ ...seen, QDRANT_API_KEY: null }, "terminal");
  });
});

test("(F) flow shell action: the real child does not inherit them; spec.env wins", async () => {
  await withEnv({ ...STRIPPED, ...KEPT }, async () => {
    const result = await runShellAction({
      command: process.execPath,
      args: PRINT_ENV,
      env: { EXPLICIT_WINS: "from-spec", ACPX_BRICKS_CREDENTIAL_FILE: "set-by-flow-author" },
    });
    const seen = JSON.parse(result.stdout) as Record<string, string | null>;
    assert.equal(seen.EXPLICIT_WINS, "from-spec");
    // A name the flow author sets explicitly wins over the strip, as in the terminal.
    assert.equal(seen.ACPX_BRICKS_CREDENTIAL_FILE, "set-by-flow-author");
    assertStrippedAndKept({ ...seen, ACPX_BRICKS_CREDENTIAL_FILE: null }, "flow shell");
  });
});

test("(F) flow shell action through a shell: the payload and credentials are absent from `env`", async () => {
  await withEnv({ ...STRIPPED, ...KEPT }, async () => {
    const result = await runShellAction({ command: "env", shell: true });
    const names = new Set(result.stdout.split("\n").map((line) => line.split("=")[0]));
    assert.ok(names.has("FLOW_TEST_MARKER"), "control: the inherited marker reaches the shell");
    for (const name of Object.keys(STRIPPED)) {
      assert.equal(names.has(name), false, `flow shell \`env\` lists ${name}`);
    }
    assert.ok(!result.stdout.includes(SENTINEL));
  });
});
