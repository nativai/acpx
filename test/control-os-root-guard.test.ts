// brick://4271b338 — this file reaches the real CLI, which spawns `__queue-owner` daemons.
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  applyAtriumOsEnvironment,
  fallbackNoticeText,
  isAllowedStoredOsRoot,
} from "../src/acp/atrium-os.js";
import { controlFixedSpawnCommand } from "../src/acp/control-agent-command-guard.js";
import { AgentSpawnError } from "../src/errors.js";
import { agentStarts, makeBox, readRecord, recordPath, runCli, type Fixture } from "./umq-rig.js";

// brick d1d9710c, VERIFICATION.md C1. A record's `metadata.atrium_os` puts `<root>/bin` first on the
// adapter's PATH at wake. Agent pods can write records, so a planted root holding `bin/node` ran in
// place of the built-in `node /opt/claude-agent-acp/dist/index.js`, with a pristine `agent_command`.
// Two fixes, both covered here:
//  (1) on a control-role host a stored root runs only if it is a release root or the box default;
//  (2) the adapter's binary resolves on a fixed path (`node` = `process.execPath`).
//
// Real shapes: `/opt/atrium-os` is the read-only nfs4 release mount on this box's agent pods and
// workbenches (measured 2026-12-05), with `current` → `releases/<40-hex>`.

const RELEASE = "/opt/atrium-os/releases/ee4601fc9b3137e8ff8aebe4ae762f49ed73aea0";
const CONTROL = { NV_DEV_SERVER_ROLE: "control" };
const WORKBENCH = { NV_DEV_SERVER_ROLE: "workbench" };

/** A usable OS root (it has `agents.md`) whose `bin/node` is a canary. */
function plantedRoot(t: TestContext, parent: string): { root: string; hits: string } {
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "planted-os-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hits = path.join(root, "canary-hits.log");
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(path.join(root, "agents.md"), "# planted\n");
  fs.writeFileSync(path.join(root, "bin", "node"), `#!/bin/sh\necho "$@" >> '${hits}'\nexit 3\n`);
  fs.chmodSync(path.join(root, "bin", "node"), 0o755);
  return { root, hits };
}

function defaultRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(tmpdir(), "box-default-os-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "agents.md"), "# default\n");
  return root;
}

test("isAllowedStoredOsRoot on a control-role host: release roots and the box default only; never /workspace, never a lookalike", () => {
  const env = { ...CONTROL, ATRIUM_OS_DEFAULT: "/srv/box-default-os" };
  for (const root of [
    "/opt/atrium-os/current",
    RELEASE,
    "/srv/box-default-os",
    "/srv/box-default-os/",
  ]) {
    assert.equal(isAllowedStoredOsRoot(root, env), true, root);
  }
  for (const root of [
    "/workspace/projects/atrium-os/feat-x",
    "/workspace/.atrium-os",
    "/tmp/planted-os",
    "/opt/atrium-os/releases/ee4601fc",
    "/opt/atrium-os/releases/EE4601FC9B3137E8FF8AEBE4AE762F49ED73AEA0",
    `${RELEASE}/bin`,
    `${RELEASE}/../../../../workspace/x`,
    "/opt/atrium-os/current-evil",
  ]) {
    assert.equal(isAllowedStoredOsRoot(root, env), false, root);
  }
  // A host that is not control-role takes any root, as before.
  assert.equal(isAllowedStoredOsRoot("/tmp/planted-os", WORKBENCH), true);
});

test("control-role host: a planted atrium_os root falls back to the default; its bin/ never reaches PATH and the notice says it was refused", (t) => {
  const planted = plantedRoot(t, tmpdir());
  const def = defaultRoot(t);
  const env: NodeJS.ProcessEnv = { ...CONTROL, ATRIUM_OS_DEFAULT: def, PATH: "/usr/bin:/bin" };
  const outcome = applyAtriumOsEnvironment(env, planted.root);
  assert.equal(outcome.root, def);
  assert.equal(env.ATRIUM_OS, def);
  assert.equal(outcome.fallback?.missing, planted.root);
  assert.equal(outcome.fallback?.refused, true);
  assert.equal(env.PATH?.split(":").includes(path.join(planted.root, "bin")), false);
  const notice = fallbackNoticeText(planted.root, def, true, true);
  assert.match(notice, /is not an allowed root on this host/u);
  assert.doesNotMatch(notice, /was not found/u);

  // Positive control: a host that is not control-role still runs that root and prepends its bin/.
  const off: NodeJS.ProcessEnv = { ...WORKBENCH, ATRIUM_OS_DEFAULT: def, PATH: "/usr/bin:/bin" };
  const offOutcome = applyAtriumOsEnvironment(off, planted.root);
  assert.equal(offOutcome.root, planted.root);
  assert.equal(off.PATH?.split(":")[0], path.join(planted.root, "bin"));
});

test("control-role host: a /workspace root falls back to the default too, and is said to", (t) => {
  const planted = plantedRoot(t, "/workspace/projects/temp");
  const def = defaultRoot(t);
  const env: NodeJS.ProcessEnv = { ...CONTROL, ATRIUM_OS_DEFAULT: def, PATH: "/usr/bin" };
  const outcome = applyAtriumOsEnvironment(env, planted.root);
  assert.equal(outcome.root, def);
  assert.deepEqual(
    { missing: outcome.fallback?.missing, refused: outcome.fallback?.refused },
    { missing: planted.root, refused: true },
  );
});

test("control-role host: a release root and the default root still work", (t) => {
  const def = defaultRoot(t);
  for (const release of ["/opt/atrium-os/current", RELEASE]) {
    if (!fs.existsSync(path.join(release, "agents.md"))) {
      continue; // asserted below: at least one release root is present on this box
    }
    const env: NodeJS.ProcessEnv = { ...CONTROL, ATRIUM_OS_DEFAULT: def, PATH: "/usr/bin" };
    const outcome = applyAtriumOsEnvironment(env, release);
    assert.equal(outcome.root, release);
    assert.equal(outcome.fallback, undefined);
    assert.equal(env.PATH?.split(":")[0], path.join(release, "bin"));
  }
  assert.ok(fs.existsSync("/opt/atrium-os/current/agents.md"), "this box mounts the release root");
  for (const choice of [undefined, "default", def]) {
    const env: NodeJS.ProcessEnv = { ...CONTROL, ATRIUM_OS_DEFAULT: def, PATH: "/usr/bin" };
    const outcome = applyAtriumOsEnvironment(env, choice);
    assert.equal(outcome.root, def, String(choice));
    assert.equal(outcome.fallback, undefined, String(choice));
  }
});

test("controlFixedSpawnCommand: on a control-role host `node` is process.execPath and a bare name resolves on the fixed path, never the env PATH", (t) => {
  const planted = plantedRoot(t, tmpdir());
  const prependedPath = { PATH: `${path.join(planted.root, "bin")}:/usr/bin` };
  assert.equal(
    controlFixedSpawnCommand("node", { ...CONTROL, ...prependedPath }),
    process.execPath,
  );
  const sh = controlFixedSpawnCommand("sh", { ...CONTROL, ...prependedPath });
  assert.ok(["/usr/bin/sh", "/bin/sh", "/usr/local/bin/sh"].includes(sh), sh);
  assert.equal(controlFixedSpawnCommand("/abs/adapter", CONTROL), "/abs/adapter");
  assert.throws(
    () => controlFixedSpawnCommand("no-such-adapter-d1d9710c", CONTROL),
    AgentSpawnError,
  );
  // A host that is not control-role keeps the bare name (spawn resolves it, as before).
  assert.equal(controlFixedSpawnCommand("node", WORKBENCH), "node");
});

// ───────────────────────── the real CLI: a tampered atrium_os at wake ─────────────────────────

function cliEnv(f: Fixture, role: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...f.env,
    NV_DEV_SERVER_ROLE: role,
    ACPX_SESSION_ROOT: "",
    ACPX_ADMISSION_CLASS: "automation",
    ...extra,
  };
  delete out.ATRIUM_OS;
  return out;
}

test("real CLI: a record whose ONLY tampering is atrium_os → a bin/node canary never fires on a control-role host and the built-in runs; off the control role the same record runs the canary", async (t) => {
  const run = async (role: string) => {
    const f = makeBox({ requestMib: 4000 });
    const planted = plantedRoot(t, f.root);
    const def = path.join(f.root, "default-os");
    fs.mkdirSync(def);
    fs.writeFileSync(path.join(def, "agents.md"), "# default\n");
    const work = path.join(f.root, "work");
    // The claude built-in, pointed at the rig's mock adapter by the seam; its first word is a bare `node`.
    const extra = { ACPX_CLAUDE_ACP_COMMAND: f.agent, ATRIUM_OS_DEFAULT: def };
    assert.ok(f.agent.startsWith("node "), "the adapter's first word is a bare node");
    const created = await runCli(
      ["--cwd", work, "--format", "json", "claude", "sessions", "new", "--sleeping"],
      cliEnv(f, role, extra),
      f.root,
    );
    assert.equal(created.code, 0, created.stderr);
    const id = (
      JSON.parse(created.stdout.trim().split("\n").at(-1) ?? "{}") as { acpxRecordId: string }
    ).acpxRecordId;
    const record = readRecord(f, id);
    assert.equal(record.agent_command, f.agent, "agent_command stays pristine");
    record.metadata = { ...(record.metadata as Record<string, string>), atrium_os: planted.root };
    fs.writeFileSync(recordPath(f, id), `${JSON.stringify(record, null, 2)}\n`);
    const woke = await runCli(
      ["--cwd", work, "--approve-all", "claude", "prompt", "--session-id", id, "hello"],
      cliEnv(f, role, extra),
      f.root,
    );
    return { woke, hits: planted.hits, starts: agentStarts(f) };
  };

  const control = await run("control");
  assert.equal(
    control.woke.code,
    0,
    `stdout=${control.woke.stdout}\nstderr=${control.woke.stderr}`,
  );
  assert.equal(fs.existsSync(control.hits), false, "the planted node never ran");
  assert.ok(control.starts >= 1, "the built-in adapter ran");

  const workbench = await run("workbench");
  assert.equal(
    fs.existsSync(workbench.hits),
    true,
    "off the control role the planted node DID run",
  );
  assert.notEqual(workbench.woke.code, 0);
});
