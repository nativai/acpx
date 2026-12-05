import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  AGENT_REGISTRY,
  agentCommandEnvSeam,
  findBuiltInAgentPackage,
  listAgentLaunchForms,
} from "../agent-registry.js";
import { isControlPod } from "../config/control-pod.js";
import { resolveSessionRoot } from "../config/session-root.js";
import { AgentCommandRefusedError, AgentSpawnError, SessionCwdRefusedError } from "../errors.js";

/**
 * Whether `agentCommand` is a command acpx itself would launch for a built-in agent. That is one of:
 *  - every form the registry SHIPS (`listAgentLaunchForms`, for any box);
 *  - this process's registry snapshot (`AGENT_REGISTRY`), which carries an `ACPX_*_ACP_COMMAND` seam;
 *  - that seam as `env` holds it now;
 *  - a shipped built-in package spec's command (`findBuiltInAgentPackage`).
 *
 * Exact string match after trim. The seam is the dev-rig path, and the person running the process
 * sets it. Nothing in a session record or in `~/.acpx/config.json` can set it.
 */
export function isBuiltInAgentCommand(
  agentCommand: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const command = agentCommand.trim();
  if (!command) {
    return false;
  }
  return (
    Object.keys(AGENT_REGISTRY).some((name) => isCommandOfBuiltIn(name, command, env)) ||
    findBuiltInAgentPackage(command) !== undefined
  );
}

function isCommandOfBuiltIn(name: string, command: string, env: NodeJS.ProcessEnv): boolean {
  if (AGENT_REGISTRY[name]?.trim() === command || listAgentLaunchForms(name).includes(command)) {
    return true;
  }
  const seam = agentCommandEnvSeam(name);
  return seam !== undefined && env[seam]?.trim() === command;
}

/**
 * brick 571e1329: on a control-role host (the control pod AND every agent pod, which run the control
 * image), refuse to launch an adapter whose command is not a built-in's. Called first in
 * `AcpClient.resolveAgentLaunchPlan`, before anything can execute the command. That includes
 * the gemini `--version` probe and provisioning, which both run before the spawn.
 *
 * ⚠️ THERE IS NO "unless a person or the control pod created it" EXEMPTION, AND THERE CANNOT BE ONE.
 * Every provenance field acpx has is plain JSON in the record's own `metadata`: `created_by_*`,
 * `started_by_*`, `principal_*`. Agent pods can write `~/.acpx/sessions/*.json`, so an attacker who
 * plants `agent_command` can plant "created by a person" in the same write. An exemption keyed on
 * those fields would be a bypass, so this check fails closed. Test:
 * `test/control-global-agents-guard.test.ts` (forged provenance, still refused).
 *
 * A host that is not control-role (a workbench, a laptop, the test suite) keeps today's behaviour.
 * There a raw `--agent <cmd>` is the caller running its own command at its own privilege.
 */
export function assertControlAgentCommandAllowed(
  agentCommand: string,
  sessionContext?: { acpxRecordId?: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isControlPod(env) && !isBuiltInAgentCommand(agentCommand, env)) {
    throw new AgentCommandRefusedError({ sessionId: sessionContext?.acpxRecordId });
  }
}

/**
 * The directories a control-role host looks in for an adapter's bare-name binary: the directory of the
 * node acpx itself runs on, then the system directories. NEVER the adapter env's PATH.
 */
function fixedAdapterPath(): string[] {
  return [
    path.dirname(process.execPath),
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
  ];
}

function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * brick d1d9710c (VERIFICATION.md C1): on a control-role host, the binary an adapter launches is resolved
 * here, on a FIXED path. `spawn(cmd, …, { env })` would otherwise resolve a bare `cmd` through
 * `env.PATH`, and that PATH starts with the session's OS `bin/`. The OS root comes from a record that
 * agent pods can write, so a planted `<root>/bin/node` ran in place of the built-in
 * `node /opt/claude-agent-acp/dist/index.js`. `node` is `process.execPath`, the node acpx runs on.
 * Other bare names (`gemini`, `cursor-agent`, …) come from `fixedAdapterPath()`. An absolute or
 * relative path is returned unchanged.
 *
 * Belt and braces with `isAllowedStoredOsRoot`, which keeps a planted root out of PATH in the first place.
 * A host that is not control-role keeps resolving through the adapter env's PATH, as before.
 */
export function controlFixedSpawnCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isControlPod(env) || command.includes("/") || command.includes(path.sep)) {
    return command;
  }
  if (command === "node") {
    return process.execPath;
  }
  for (const dir of fixedAdapterPath()) {
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  throw new AgentSpawnError(command, new Error(`not found in ${fixedAdapterPath().join(":")}`));
}

function realOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Belt for brick d1d9710c R2-C1b: on a control-role host whose session root is enforced (`/workspace`, the
 * fixed root; `resolveSessionRoot`), an adapter launch's cwd must be inside that root, by REALPATH, so a
 * symlink out of `/workspace` does not pass. A record's `cwd` is agent-writable, and the adapter reads its
 * cwd: claude loads the project's `.claude/` settings and `CLAUDE.md` from it, and a package runner (now
 * refused on control, `assertControlNpxLaunchAllowed`) ran `node_modules` from it.
 *
 * A host that is not control-role, or whose session root is switched off (`ACPX_SESSION_ROOT=`, which only
 * a rig or test sets in its own process env), keeps today's behaviour.
 */
export function assertControlSessionCwdAllowed(
  cwd: string,
  sessionContext?: { acpxRecordId?: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isControlPod(env)) {
    return;
  }
  const sessionRoot = resolveSessionRoot(env, true);
  if (!sessionRoot.enforced) {
    return;
  }
  const root = realOrResolved(sessionRoot.root);
  const real = realOrResolved(cwd);
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
    throw new SessionCwdRefusedError({
      sessionId: sessionContext?.acpxRecordId,
      root: sessionRoot.root,
    });
  }
}
