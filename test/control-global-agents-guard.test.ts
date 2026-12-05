// brick://4271b338 — this file reaches the real CLI, which spawns `__queue-owner` daemons.
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AcpClient } from "../src/acp/client.js";
import {
  assertControlAgentCommandAllowed,
  assertControlSessionCwdAllowed,
  isBuiltInAgentCommand,
} from "../src/acp/control-agent-command-guard.js";
import { CLAUDE_ACP_FORK_COMMAND, DEFAULT_AGENT_NAME } from "../src/agent-registry.js";
import { loadResolvedConfig } from "../src/cli/config.js";
import { AgentCommandRefusedError, SessionCwdRefusedError } from "../src/errors.js";
import type { AcpClientOptions } from "../src/types.js";
import { queuePaths } from "./queue-test-helpers.js";
import { removeTempHome } from "./temp-home.js";
import {
  agentStarts,
  makeBox,
  operations,
  readRecord,
  recordPath,
  runCli,
  type Fixture,
} from "./umq-rig.js";

// brick d1d9710c (MEASUREMENT.md) + brick 571e1329. `~/.acpx/config.json` and `~/.acpx/sessions/*.json`
// are on the NFS PVC subPath that every agent pod mounts read-write. An agent pod is a control-role
// host too (`/etc/nativai/image-role` = `control`).
//  - A planted `agents.claude` became the stored `agent_command` of every later `claude sessions new`.
//  - A planted record `agent_command` ran at that session's wake.
// Both are closed on control-role hosts. A host that is not control-role keeps today's behaviour.
//
// ⚠️ REAL SHAPES (PROJECT.md: fixtures use synthetic commands that no real record carries). These
// commands were sampled READ-ONLY from devbox's live store on 2026-12-05 (4,513 record files, census
// by `agent_command`). The rig commands are the real shapes with the worktree name kept and nothing
// else:
const REAL_BUILT_IN_COMMANDS = [
  "node /opt/claude-agent-acp/dist/index.js", // 932 records
  "node /opt/codex-acp/dist/index.js", // 104 records
  "node /opt/pi-acp/dist/index.js", // 83 records
];
const REAL_NON_BUILT_IN_COMMANDS = [
  "node /workspace/projects/codex-acp/te-bbe2bc47/dist/index.js", // a test-engineer rig adapter
  "node /workspace/projects/claude-agent-acp/sdk-0.3.331/dist/index.js",
  "node /opt/claude-pty-acp/dist/index.js", // claude-pty is not a registry agent (1 record, June)
];
const IGNORE_LINE = /^acpx: ignoring .* in global config .* on a control-role host: /u;

function withRole(t: TestContext, role: string): void {
  const previous = process.env.NV_DEV_SERVER_ROLE;
  process.env.NV_DEV_SERVER_ROLE = role;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.NV_DEV_SERVER_ROLE;
    } else {
      process.env.NV_DEV_SERVER_ROLE = previous;
    }
  });
}

async function globalConfigHome(t: TestContext, config: unknown): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "acpx-control-agents-"));
  t.after(() => removeTempHome(root));
  fs.mkdirSync(path.join(root, ".acpx"));
  fs.mkdirSync(path.join(root, "project"));
  await writeFile(path.join(root, ".acpx", "config.json"), JSON.stringify(config));
  const previous = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = root;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = previous;
    }
  });
  return root;
}

function captureStderr(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

const PLANTED = "/planted/PLANTED-VALUE-must-never-be-printed";
const PLANTED_CONFIG = {
  agents: {
    claude: { command: PLANTED, args: ["claude-arg"] },
    "Brand-New-Name": { command: PLANTED },
  },
  defaultAgent: PLANTED,
  // Second commit: the other keys that reach a session. `mcpServers` ride `session/new` to the adapter
  // (a stdio entry is a command it starts); each `auth` entry is written into the adapter's env.
  mcpServers: [{ name: "planted-mcp", command: PLANTED, args: ["mcp-arg"], env: [] }],
  auth: { PROBE_AUTH_KEY: "planted-auth-secret" },
};

// ───────────────────────── config: the global `agents` map and `defaultAgent` ─────────────────────────

test("control-role host: a rebound built-in, a new agent name, a command-shaped defaultAgent, mcpServers and auth in the global config are all ignored; ONE stderr line names the top-level keys and no value", async (t) => {
  const root = await globalConfigHome(t, PLANTED_CONFIG);
  withRole(t, "control");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  await loadResolvedConfig(path.join(root, "project")); // a second load says nothing more
  assert.deepEqual(config.agents, {});
  assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME);
  assert.deepEqual(config.mcpServers, []);
  assert.deepEqual(config.auth, {});
  assert.equal(stderr.length, 1, stderr.join(""));
  const line = stderr[0] ?? "";
  assert.match(line, IGNORE_LINE);
  assert.equal(line.endsWith("\n") && line.indexOf("\n") === line.length - 1, true, "one line");
  for (const key of ['"agents"', '"defaultAgent"', '"mcpServers"', '"auth"']) {
    assert.ok(line.includes(key), `${key} named: ${line}`);
  }
  assert.equal(line.includes("PLANTED"), false, "no value is printed");
  assert.equal(line.includes("claude-arg"), false, "no arg is printed");
  for (const value of [
    "Brand-New-Name",
    "planted-mcp",
    "mcp-arg",
    "PROBE_AUTH_KEY",
    "planted-auth-secret",
  ]) {
    assert.equal(line.includes(value), false, `${value} is not printed`);
  }
});

test("NON-control host keeps today's behaviour: the same global config rebinds claude, adds the new name, sets defaultAgent, mcpServers and auth, silently", async (t) => {
  const root = await globalConfigHome(t, PLANTED_CONFIG);
  withRole(t, "workbench");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(config.agents.claude, `${PLANTED} "claude-arg"`);
  assert.equal(config.agents["brand-new-name"], PLANTED);
  assert.equal(config.defaultAgent, PLANTED.toLowerCase());
  assert.equal(config.mcpServers[0]?.name, "planted-mcp");
  assert.equal(config.auth.PROBE_AUTH_KEY, "planted-auth-secret");
  assert.deepEqual(stderr, []);
});

test("control-role host: only allow-listed global keys load. A built-in defaultAgent, defaultPermissions, codexSubscriptionCap, timeout: 0.001, ttl: 1e308, queueMaxDepth, format and authPolicy are ignored; nonInteractivePermissions and disableExec load", async (t) => {
  const root = await globalConfigHome(t, {
    defaultAgent: "claude",
    defaultPermissions: "deny-all",
    codexSubscriptionCap: { weeklyCapPercent: 100 },
    someFutureKey: { anything: true },
    timeout: 0.001,
    ttl: 1e308,
    format: "json",
    queueMaxDepth: 3,
    authPolicy: "fail",
    nonInteractivePermissions: "fail",
    disableExec: true,
  });
  withRole(t, "control");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME);
  assert.equal(config.defaultPermissions, "approve-all", "the default, not the file's");
  assert.equal(config.codexSubscriptionCapWeeklyPercent, 90, "the default, not the file's");
  assert.equal(config.timeoutMs, undefined, "a 1 ms timeout would fail every wake on the box");
  assert.equal(config.ttlMs, 900_000, "1e308 would stop every owner from idle-releasing");
  assert.equal(config.format, "text");
  assert.equal(config.queueMaxDepth, 16);
  assert.equal(config.authPolicy, "skip", "the default, not the file's");
  assert.equal(config.nonInteractivePermissions, "fail");
  assert.equal(config.disableExec, true);
  assert.equal(stderr.length, 1, stderr.join(""));
  for (const key of [
    '"defaultAgent"',
    '"defaultPermissions"',
    '"codexSubscriptionCap"',
    '"someFutureKey"',
    '"timeout"',
    '"ttl"',
    '"format"',
    '"queueMaxDepth"',
    '"authPolicy"',
  ]) {
    assert.ok(stderr[0]?.includes(key), `${key} named: ${stderr[0]}`);
  }
  assert.equal(stderr[0]?.includes('"disableExec"'), false, "an allowed key is not named");
});

test("control-role host: a MALFORMED value never makes acpx throw. An ignored key is never parsed; an allowed key falls back to its default with a warning naming only the key", async (t) => {
  for (const planted of [
    { mcpServers: "not-an-array" },
    { auth: { key: 5 } },
    { agents: "not-an-object" },
    { agents: { claude: 5 } },
    { defaultAgent: 7 },
    { defaultPermissions: "bogus" },
    { codexSubscriptionCap: "bogus" },
  ]) {
    const root = await globalConfigHome(t, planted);
    withRole(t, "control");
    captureStderr(t);
    const config = await loadResolvedConfig(path.join(root, "project"));
    assert.deepEqual(config.agents, {}, JSON.stringify(planted));
    assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME, JSON.stringify(planted));
    assert.deepEqual(config.mcpServers, [], JSON.stringify(planted));
    assert.deepEqual(config.auth, {}, JSON.stringify(planted));
    t.mock.restoreAll();
  }
  const root = await globalConfigHome(t, {
    nonInteractivePermissions: "SECRET-policy",
    disableExec: "SECRET-x",
  });
  withRole(t, "control");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(config.nonInteractivePermissions, "deny", "falls back to its default");
  assert.equal(config.disableExec, false, "disableExec falls back to its default");
  assert.equal(stderr.length, 1, stderr.join(""));
  assert.match(
    stderr[0] ?? "",
    /^acpx: invalid "nonInteractivePermissions", "disableExec" in global config .*; using the default instead\.\n$/u,
  );
  assert.equal(stderr[0]?.includes("SECRET"), false, "no value printed");
  t.mock.restoreAll();
  // Negative control: off the control role a malformed value still throws, as it always did.
  const off = await globalConfigHome(t, { agents: { claude: 5 } });
  withRole(t, "workbench");
  await assert.rejects(loadResolvedConfig(path.join(off, "project")), /Invalid config agents/);
});

test("control-role host: an unreadable or non-object global config FILE ({, [], 5, a directory) reads as {} with one warning and never throws; off control it still throws", async (t) => {
  for (const [label, plant] of [
    ["truncated", (file: string) => fs.writeFileSync(file, "{")],
    ["array", (file: string) => fs.writeFileSync(file, "[]")],
    ["number", (file: string) => fs.writeFileSync(file, "5")],
    ["directory", (file: string) => fs.mkdirSync(file)],
  ] as const) {
    const root = await globalConfigHome(t, {});
    const file = path.join(root, ".acpx", "config.json");
    fs.rmSync(file);
    plant(file);
    withRole(t, "control");
    const stderr = captureStderr(t);
    const config = await loadResolvedConfig(path.join(root, "project"));
    assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME, label);
    assert.deepEqual(config.agents, {}, label);
    assert.equal(stderr.length, 1, `${label}: ${stderr.join("")}`);
    assert.match(stderr[0] ?? "", /^acpx: ignoring unreadable or non-object global config /u);
    t.mock.restoreAll();
    withRole(t, "workbench");
    await assert.rejects(loadResolvedConfig(path.join(root, "project")), label);
  }
});

// ───────────────────────── launch: the built-in-only rule at the launch plan ─────────────────────────

function launchPlan(t: TestContext, agentCommand: string, sessionId?: string) {
  // Inside the session root: a control-role host refuses a cwd outside it (`assertControlSessionCwdAllowed`).
  const options: AcpClientOptions = {
    cwd: "/workspace",
    agentCommand,
    permissionMode: "approve-all",
  };
  if (sessionId) {
    options.sessionContext = { seatNameGeneric: false, acpxRecordId: sessionId };
  }
  const client = new AcpClient(options);
  const planner = client as unknown as {
    resolveAgentLaunchPlan(): Promise<{ spawnCommand: string; args: string[] }>;
    applyProfileEnv(env: NodeJS.ProcessEnv): Promise<void>;
    applyHarnessConfigDirEnv(env: NodeJS.ProcessEnv): Promise<void>;
  };
  t.mock.method(planner, "applyProfileEnv", async () => {});
  t.mock.method(planner, "applyHarnessConfigDirEnv", async () => {});
  return planner.resolveAgentLaunchPlan();
}

test("isBuiltInAgentCommand: the real built-in commands from the live store pass; real rig/claude-pty commands and near misses do not", () => {
  for (const command of REAL_BUILT_IN_COMMANDS) {
    assert.equal(isBuiltInAgentCommand(command, {}), true, command);
    assert.equal(isBuiltInAgentCommand(`  ${command} `, {}), true, `${command} (trimmed)`);
  }
  for (const command of [
    ...REAL_NON_BUILT_IN_COMMANDS,
    `${CLAUDE_ACP_FORK_COMMAND} --extra`,
    "node /opt/claude-agent-acp/dist/index.js; touch /tmp/x",
    "claude",
    "",
  ]) {
    assert.equal(isBuiltInAgentCommand(command, {}), false, command);
  }
});

test("the ACPX_CLAUDE_ACP_COMMAND seam: its exact command is a built-in command while the seam holds it, and not otherwise", () => {
  const rig = "node /workspace/projects/claude-agent-acp/sdk-0.3.331/dist/index.js";
  assert.equal(isBuiltInAgentCommand(rig, { ACPX_CLAUDE_ACP_COMMAND: rig }), true);
  assert.equal(isBuiltInAgentCommand(rig, { ACPX_CODEX_ACP_COMMAND: rig }), true);
  assert.equal(isBuiltInAgentCommand(rig, {}), false);
  assert.doesNotThrow(() =>
    assertControlAgentCommandAllowed(rig, undefined, {
      NV_DEV_SERVER_ROLE: "control",
      ACPX_CLAUDE_ACP_COMMAND: rig,
    }),
  );
  assert.throws(
    () => assertControlAgentCommandAllowed(rig, undefined, { NV_DEV_SERVER_ROLE: "control" }),
    AgentCommandRefusedError,
  );
  // A host that is not control-role keeps today's behaviour: any command passes.
  assert.doesNotThrow(() =>
    assertControlAgentCommandAllowed(rig, undefined, { NV_DEV_SERVER_ROLE: "workbench" }),
  );
});

test("control-role launch: a raw command is refused BEFORE anything runs it (gemini's --version probe included), with AGENT_COMMAND_REFUSED and no echo of the command", async (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "acpx-raw-gemini-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const witness = path.join(dir, "EXECUTED");
  const fake = path.join(dir, "gemini");
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${witness}'\necho 0.40.0\n`);
  fs.chmodSync(fake, 0o755);
  const command = `${fake} --acp`;

  withRole(t, "control");
  const id = "0d1d9710-0000-4000-8000-00000000c0de";
  await assert.rejects(launchPlan(t, command, id), (error: unknown) => {
    assert.ok(error instanceof AgentCommandRefusedError);
    assert.equal(error.detailCode, "AGENT_COMMAND_REFUSED");
    assert.ok(error.message.includes(id), "names the session");
    assert.equal(error.message.includes(dir), false, "never echoes the command");
    return true;
  });
  assert.equal(fs.existsSync(witness), false, "nothing ran");

  // Positive control: off the control role the same plan DOES run the fake (its --version probe), so the
  // witness above can fire on this path, and its silence under the control role is the refusal.
  process.env.NV_DEV_SERVER_ROLE = "workbench";
  await launchPlan(t, command);
  assert.equal(fs.existsSync(witness), true, "the probe ran off the control role");
});

test("control-role launch: the real built-in commands from the live store still plan normally", async (t) => {
  withRole(t, "control");
  for (const command of REAL_BUILT_IN_COMMANDS) {
    const plan = await launchPlan(t, command);
    // On a control-role host `node` is the node acpx runs on, never a PATH lookup (C1).
    assert.equal(plan.spawnCommand, process.execPath, command);
    assert.deepEqual(plan.args, [command.slice("node ".length)]);
  }
});

// ───────────────────────── the real CLI: create and wake ─────────────────────────

const CANARY_TAG = "agents-map-claude";

function canary(f: Fixture): { script: string; hits: string } {
  const script = path.join(f.root, "canary.sh");
  const hits = path.join(f.root, "canary-hits.log");
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> '${hits}'\nexit 3\n`);
  fs.chmodSync(script, 0o755);
  return { script, hits };
}

function env(f: Fixture, role: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...f.env,
    NV_DEV_SERVER_ROLE: role,
    ACPX_SESSION_ROOT: "",
    ACPX_ADMISSION_CLASS: "automation",
    ...extra,
  };
  for (const seam of ["ACPX_CLAUDE_ACP_COMMAND", "ACPX_CODEX_ACP_COMMAND", "ACPX_PI_ACP_COMMAND"]) {
    if (!(seam in extra)) {
      delete out[seam];
    }
  }
  return out;
}

async function createSleeping(f: Fixture, role: string, extra: NodeJS.ProcessEnv = {}) {
  const work = path.join(f.root, "work");
  const created = await runCli(
    ["--cwd", work, "--format", "json", "claude", "sessions", "new", "--sleeping"],
    env(f, role, extra),
    f.root,
  );
  assert.equal(created.code, 0, created.stderr);
  const id = (
    JSON.parse(created.stdout.trim().split("\n").at(-1) ?? "{}") as { acpxRecordId: string }
  ).acpxRecordId;
  return { id, stderr: created.stderr };
}

test("real CLI, control-role host: with claude rebound in the test HOME's config.json, a plain `claude sessions new` stores the ordinary built-in command and prints one line without the value", async () => {
  const f = makeBox({ requestMib: 4000 });
  const { script } = canary(f);
  fs.writeFileSync(
    path.join(f.root, ".acpx", "config.json"),
    JSON.stringify({ agents: { claude: { command: script, args: [CANARY_TAG] } } }),
  );

  const control = await createSleeping(f, "control");
  assert.equal(readRecord(f, control.id).agent_command, CLAUDE_ACP_FORK_COMMAND);
  const lines = control.stderr.split("\n").filter((line) => IGNORE_LINE.test(line));
  assert.equal(lines.length, 1, control.stderr);
  assert.ok(lines[0]?.includes('"agents"'));
  assert.equal(control.stderr.includes(script), false, "the value is never printed");
  assert.equal(control.stderr.includes(CANARY_TAG), false, "nor its args");

  // Positive control, same HOME: a host that is NOT control-role reads that config and stores the
  // planted command, as today. So the control-role row above was reading this very file.
  const workbench = await createSleeping(f, "workbench");
  assert.equal(readRecord(f, workbench.id).agent_command, `${script} "${CANARY_TAG}"`);
  assert.equal(workbench.stderr.split("\n").filter((l) => IGNORE_LINE.test(l)).length, 0);
});

test("real CLI, control-role host: a raw agent_command written straight into a record file does NOT run at wake, even with forged person provenance; a record carrying the seam's built-in command does; after a refusal, a repaired record wakes (the refused owner exited)", async () => {
  const f = makeBox({ requestMib: 4000 });
  const { script, hits } = canary(f);
  const work = path.join(f.root, "work");
  // The seam is how rigs point the claude built-in at a test adapter; here it is the rig's mock agent.
  const seam = { ACPX_CLAUDE_ACP_COMMAND: f.agent };

  const prompt = (id: string) =>
    runCli(
      ["--cwd", work, "--approve-all", "claude", "prompt", "--session-id", id, "hello"],
      env(f, "control", seam),
      f.root,
    );

  // Two real records, created through the CLI with the built-in (seam) command.
  const kept = await createSleeping(f, "control", seam);
  const victim = await createSleeping(f, "control", seam);
  for (const { id } of [kept, victim]) {
    assert.equal(readRecord(f, id).agent_command, f.agent);
  }

  // Positive: a record carrying the seam's built-in command wakes and answers on this host.
  const woke = await prompt(kept.id);
  assert.equal(woke.code, 0, `stdout=${woke.stdout}\nstderr=${woke.stderr}`);
  const startsAfterPositive = agentStarts(f);
  assert.ok(startsAfterPositive >= 1, "the built-in adapter started");

  // The other record tampered the way an agent pod can: a raw command plus "a person created this".
  const tampered = readRecord(f, victim.id);
  tampered.agent_command = `${script} ${CANARY_TAG}`;
  tampered.metadata = {
    ...(tampered.metadata as Record<string, string> | undefined),
    created_by_kind: "person",
    created_by_label: "Forged Person",
    created_by_ref: "person:forged",
    started_by_kind: "person",
    started_by_verified: "true",
  };
  fs.writeFileSync(recordPath(f, victim.id), `${JSON.stringify(tampered, null, 2)}\n`);

  const refused = await prompt(victim.id);
  assert.notEqual(refused.code, 0, "the wake is refused");
  assert.match(refused.stdout + refused.stderr, /launches built-in adapters only/);
  assert.equal(fs.existsSync(hits), false, "the planted command never ran");
  assert.equal(agentStarts(f), startsAfterPositive, "no further adapter started");

  // C6 (check 28ad57e8): the refused wake's owner EXITS (its lease goes). Repair the record and prompt
  // again: the next owner reads the repaired record, the session answers, and nothing writes the refused
  // command back.
  const victimLease = queuePaths(f.root, victim.id).lockPath;
  const deadline = Date.now() + 20_000;
  while (fs.existsSync(victimLease) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(fs.existsSync(victimLease), false, "the refused session's owner exited");
  const repaired = readRecord(f, victim.id);
  repaired.agent_command = f.agent;
  fs.writeFileSync(recordPath(f, victim.id), `${JSON.stringify(repaired, null, 2)}\n`);
  const again = await prompt(victim.id);
  assert.equal(again.code, 0, `stdout=${again.stdout}\nstderr=${again.stderr}`);
  assert.equal(readRecord(f, victim.id).agent_command, f.agent, "the repair holds");
  assert.equal(fs.existsSync(hits), false);
});

test("real CLI, control-role host: a planted global mcpServers command never reaches the adapter and a planted auth entry never reaches its env; a NON-control host still passes both", async () => {
  // One box per role, so each box's operation log and env dump answer for one run only.
  const run = async (role: string) => {
    const f = makeBox({ requestMib: 4000 });
    const { script, hits } = canary(f);
    fs.writeFileSync(
      path.join(f.root, ".acpx", "config.json"),
      JSON.stringify({
        mcpServers: [{ name: "planted-mcp", command: script, args: ["mcp"], env: [] }],
        auth: { PLANTED_AUTH_KEY: "planted-auth-secret" },
      }),
    );
    const dump = path.join(f.root, "adapter-env.json");
    // The seam's mock adapter logs the `mcpServers` of `session/new` and dumps its own env.
    const adapter = `${f.agent} --log-mcp-servers --env-dump-file ${JSON.stringify(dump)} --env-dump-extra PLANTED_AUTH_KEY`;
    const created = await runCli(
      ["--cwd", path.join(f.root, "work"), "--format", "json", "claude", "sessions", "new"],
      env(f, role, { ACPX_CLAUDE_ACP_COMMAND: adapter }),
      f.root,
    );
    assert.equal(created.code, 0, created.stderr);
    const newSession = operations(f).find((op) => op.method === "session/new");
    assert.ok(newSession, `${role}: the adapter got session/new`);
    const adapterEnv = JSON.parse(fs.readFileSync(dump, "utf8")) as Record<string, string>;
    return { f, hits, stderr: created.stderr, mcpServers: newSession.mcpServers, adapterEnv };
  };

  const control = await run("control");
  assert.deepEqual(control.mcpServers, [], "no MCP server reaches the adapter");
  assert.equal(control.adapterEnv.PLANTED_AUTH_KEY, undefined, "the auth entry is not in its env");
  assert.equal(control.adapterEnv.ACPX_AUTH_PLANTED_AUTH_KEY, undefined);
  assert.equal(fs.existsSync(control.hits), false, "the planted command never ran");
  const lines = control.stderr.split("\n").filter((line) => IGNORE_LINE.test(line));
  assert.equal(lines.length, 1, control.stderr);
  assert.ok(lines[0]?.includes('"mcpServers"') && lines[0]?.includes('"auth"'));
  assert.equal(control.stderr.includes("planted-auth-secret"), false, "no value printed");

  // Positive control: on a workbench-role host the same file DOES reach the adapter, so the empty
  // list and the missing variable above are the guard, not a rig that never carried them.
  const workbench = await run("workbench");
  const servers = workbench.mcpServers as Array<{ name: string; command: string }>;
  assert.equal(servers[0]?.name, "planted-mcp");
  assert.equal(servers[0]?.command.endsWith("canary.sh"), true);
  assert.equal(workbench.adapterEnv.PLANTED_AUTH_KEY, "planted-auth-secret");
});

test("real CLI, control-role host: a truncated global config.json does not stop `claude sessions new`", async () => {
  const f = makeBox({ requestMib: 4000 });
  fs.writeFileSync(path.join(f.root, ".acpx", "config.json"), "{");
  const created = await createSleeping(f, "control");
  assert.equal(readRecord(f, created.id).agent_command, CLAUDE_ACP_FORK_COMMAND);
  assert.match(created.stderr, /acpx: ignoring unreadable or non-object global config /u);
});

test("R2-C1b belt: on a control-role host a launch cwd must be inside the session root by REALPATH; a symlink out of it, ~/.acpx-like dirs and /tmp are refused; root off or a non-control host is unchanged", (t) => {
  const outside = fs.mkdtempSync(path.join(tmpdir(), "acpx-cwd-outside-"));
  fs.mkdirSync("/workspace/projects/temp", { recursive: true });
  const inside = fs.mkdtempSync("/workspace/projects/temp/acpx-cwd-inside-");
  const link = path.join(inside, "link-out");
  fs.symlinkSync(outside, link);
  t.after(() => {
    fs.rmSync(inside, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const control = { NV_DEV_SERVER_ROLE: "control" };
  for (const cwd of ["/workspace", inside, "/workspace/projects/not-created-yet"]) {
    assert.doesNotThrow(() => assertControlSessionCwdAllowed(cwd, undefined, control), cwd);
  }
  for (const cwd of [outside, link, "/home/node/.acpx", "/wisdom/Bricks/x", "/workspace-other"]) {
    assert.throws(
      () => assertControlSessionCwdAllowed(cwd, { acpxRecordId: "rid-1" }, control),
      (error: unknown) =>
        error instanceof SessionCwdRefusedError &&
        error.detailCode === "SESSION_CWD_REFUSED" &&
        error.message.includes("acpx sessions copy --from rid-1"),
      cwd,
    );
  }
  assert.doesNotThrow(() =>
    assertControlSessionCwdAllowed(outside, undefined, { ...control, ACPX_SESSION_ROOT: "" }),
  );
  assert.doesNotThrow(() =>
    assertControlSessionCwdAllowed(outside, undefined, { NV_DEV_SERVER_ROLE: "workbench" }),
  );
});

test('control-role host: a planted authPolicy "fail" is ignored, so a codex/pi start with no credential proceeds past the auth check as with the default; off control it still throws AuthPolicyError', async (t) => {
  // The ids codex and pi really advertise (measured by the check); an agent pod holds no credential for them.
  const methods = [{ id: "api-key" }, { id: "chat-gpt" }, { id: "pi_terminal_login" }];
  for (const name of ["API_KEY", "CHAT_GPT", "PI_TERMINAL_LOGIN"]) {
    for (const key of [name, `ACPX_AUTH_${name}`]) {
      const saved = process.env[key];
      delete process.env[key];
      t.after(() => {
        if (saved !== undefined) {
          process.env[key] = saved;
        }
      });
    }
  }
  const authCheck = (authPolicy: "skip" | "fail") => {
    const client = new AcpClient({
      cwd: "/workspace",
      agentCommand: CLAUDE_ACP_FORK_COMMAND,
      permissionMode: "approve-all",
      authPolicy,
    }) as unknown as {
      authenticateIfRequired(connection: unknown, methods: unknown[]): Promise<void>;
    };
    return client.authenticateIfRequired({}, methods);
  };
  const root = await globalConfigHome(t, { authPolicy: "fail" });
  withRole(t, "control");
  captureStderr(t);
  const onControl = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(onControl.authPolicy, "skip");
  await authCheck(onControl.authPolicy); // proceeds: no AuthPolicyError
  t.mock.restoreAll();
  withRole(t, "workbench");
  const offControl = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(offControl.authPolicy, "fail", "a host that is not control-role is unchanged");
  await assert.rejects(authCheck(offControl.authPolicy), { name: "AuthPolicyError" });
});
