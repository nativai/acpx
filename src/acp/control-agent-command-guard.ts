import {
  AGENT_REGISTRY,
  agentCommandEnvSeam,
  findBuiltInAgentPackage,
  listAgentLaunchForms,
} from "../agent-registry.js";
import { isControlPod } from "../config/control-pod.js";
import { AgentCommandRefusedError } from "../errors.js";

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
