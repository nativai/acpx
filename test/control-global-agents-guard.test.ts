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
  isBuiltInAgentCommand,
} from "../src/acp/control-agent-command-guard.js";
import { CLAUDE_ACP_FORK_COMMAND, DEFAULT_AGENT_NAME } from "../src/agent-registry.js";
import { loadResolvedConfig } from "../src/cli/config.js";
import { AgentCommandRefusedError } from "../src/errors.js";
import type { AcpClientOptions } from "../src/types.js";
import { removeTempHome } from "./temp-home.js";
import { agentStarts, makeBox, readRecord, recordPath, runCli, type Fixture } from "./umq-rig.js";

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
};

// ───────────────────────── config: the global `agents` map and `defaultAgent` ─────────────────────────

test("control-role host: a rebound built-in, a new agent name and a command-shaped defaultAgent in the global config are all ignored; ONE stderr line names the keys and no value", async (t) => {
  const root = await globalConfigHome(t, PLANTED_CONFIG);
  withRole(t, "control");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  await loadResolvedConfig(path.join(root, "project")); // a second load says nothing more
  assert.deepEqual(config.agents, {});
  assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME);
  assert.equal(stderr.length, 1, stderr.join(""));
  const line = stderr[0] ?? "";
  assert.match(line, IGNORE_LINE);
  assert.equal(line.endsWith("\n") && line.indexOf("\n") === line.length - 1, true, "one line");
  for (const key of ['"agents.claude"', '"agents.Brand-New-Name"', '"defaultAgent"']) {
    assert.ok(line.includes(key), `${key} named: ${line}`);
  }
  assert.equal(line.includes("PLANTED"), false, "no value is printed");
  assert.equal(line.includes("claude-arg"), false, "no arg is printed");
});

test("NON-control host keeps today's behaviour: the same global config rebinds claude, adds the new name and sets defaultAgent, silently", async (t) => {
  const root = await globalConfigHome(t, PLANTED_CONFIG);
  withRole(t, "workbench");
  const stderr = captureStderr(t);
  const config = await loadResolvedConfig(path.join(root, "project"));
  assert.equal(config.agents.claude, `${PLANTED} "claude-arg"`);
  assert.equal(config.agents["brand-new-name"], PLANTED);
  assert.equal(config.defaultAgent, PLANTED.toLowerCase());
  assert.deepEqual(stderr, []);
});

test("control-role host: a built-in defaultAgent (and an alias) is honoured, and the other global keys still load", async (t) => {
  for (const name of ["claude", "Factory-Droid"]) {
    const root = await globalConfigHome(t, { defaultAgent: name, ttl: 42 });
    withRole(t, "control");
    const stderr = captureStderr(t);
    const config = await loadResolvedConfig(path.join(root, "project"));
    assert.equal(config.defaultAgent, name.toLowerCase());
    assert.equal(config.ttlMs, 42_000);
    assert.deepEqual(stderr, [], "nothing ignored, nothing said");
    t.mock.restoreAll();
  }
});

test("control-role host: a MALFORMED planted agents map or defaultAgent is ignored, never parsed; it cannot make every acpx command throw", async (t) => {
  for (const planted of [
    { agents: "not-an-object" },
    { agents: { claude: 5 } },
    { agents: { claude: { command: "" } } },
    { defaultAgent: 7 },
    { defaultAgent: "" },
  ]) {
    const root = await globalConfigHome(t, planted);
    withRole(t, "control");
    captureStderr(t);
    const config = await loadResolvedConfig(path.join(root, "project"));
    assert.deepEqual(config.agents, {}, JSON.stringify(planted));
    assert.equal(config.defaultAgent, DEFAULT_AGENT_NAME, JSON.stringify(planted));
    t.mock.restoreAll();
  }
  // Negative control: off the control role the same malformed value still throws, as it always did.
  const root = await globalConfigHome(t, { agents: { claude: 5 } });
  withRole(t, "workbench");
  await assert.rejects(loadResolvedConfig(path.join(root, "project")), /Invalid config agents/);
});

// ───────────────────────── launch: the built-in-only rule at the launch plan ─────────────────────────

function launchPlan(t: TestContext, agentCommand: string, sessionId?: string) {
  const options: AcpClientOptions = { cwd: tmpdir(), agentCommand, permissionMode: "approve-all" };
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
    assert.equal(plan.spawnCommand, "node", command);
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
  assert.ok(lines[0]?.includes('"agents.claude"'));
  assert.equal(control.stderr.includes(script), false, "the value is never printed");
  assert.equal(control.stderr.includes(CANARY_TAG), false, "nor its args");

  // Positive control, same HOME: a host that is NOT control-role reads that config and stores the
  // planted command, as today. So the control-role row above was reading this very file.
  const workbench = await createSleeping(f, "workbench");
  assert.equal(readRecord(f, workbench.id).agent_command, `${script} "${CANARY_TAG}"`);
  assert.equal(workbench.stderr.split("\n").filter((l) => IGNORE_LINE.test(l)).length, 0);
});

test("real CLI, control-role host: a raw agent_command written straight into a record file does NOT run at wake, even with forged person provenance; a record carrying the seam's built-in command does", async () => {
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
});
