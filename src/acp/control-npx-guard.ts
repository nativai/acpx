import path from "node:path";
import { isControlPod } from "../config/control-pod.js";
import { basenameToken, type CommandParts } from "./client-process.js";

/** Package runners by name: `true` = always a runner, else the subcommands that make it one. */
const PACKAGE_RUNNERS: Readonly<Record<string, true | readonly string[]>> = {
  npx: true,
  pnpx: true,
  bunx: true,
  npm: ["exec", "x"],
  pnpm: ["dlx"],
  yarn: ["dlx"],
  bun: ["x"],
};

function packageExecutor({ command, args }: CommandParts): boolean {
  const name = basenameToken(command);
  if (name === "node" || name === "nodejs") {
    return nodePackageExecutor(args);
  }
  const runner = Object.hasOwn(PACKAGE_RUNNERS, name) ? PACKAGE_RUNNERS[name] : undefined;
  return runner === true || (runner !== undefined && runner.some((sub) => args.includes(sub)));
}

function nodePackageExecutor(args: readonly string[]): boolean {
  const script = args[0] ? path.basename(args[0]).toLowerCase() : "";
  return (
    script === "npx-cli.js" ||
    (script === "npm-cli.js" && (args.includes("exec") || args.includes("x")))
  );
}

/**
 * A control-role host (the control pod and every agent pod) refuses EVERY package-runner adapter launch,
 * from any cwd: `npx`, `npm exec`/`npm x`, `pnpm dlx`, `yarn dlx`, `pnpx`, `bunx`, `bun x`. Called on the
 * configured command and again on the resolved launch.
 *
 * WHY (brick d1d9710c, VERIFICATION.md R2-C1b): a package runner runs a matching package from its cwd's
 * `node_modules`. A record's `cwd` is agent-writable, and so are the pod-shared `~/.acpx` and `~/.claude`,
 * outside `/workspace` and `/wisdom`. A record with `agent_command = npx pi-acp@^0.0.33` (a SHIPPED
 * launch form) and a cwd holding a planted `node_modules/pi-acp` ran the plant. This guard used to refuse
 * only under `/workspace` or `/wisdom`.
 *
 * ⚠️ DO NOT RESTORE A CWD CONDITION. Every adapter a box needs ships as a fixed `/opt` path; the live
 * census had 0 package-runner built-in records. Test: `test/control-npx-guard.test.ts`.
 */
export function assertControlNpxLaunchAllowed(
  command: CommandParts,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isControlPod(env) && packageExecutor(command)) {
    throw new Error(
      "Control-role host refused a package-runner (npx/npm exec/dlx) adapter launch. " +
        "Install the adapter into the control runtime (/opt), or run it in a workbench.",
    );
  }
}
