import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { AcpxOperationalError } from "../errors.js";

// Claude Code's MANAGED settings, read for ONE question: does this box's managed Claude
// policy pin `ANTHROPIC_BASE_URL`? (Brick 60ffb95f; staging red M1-D2, root cause in brick
// 9a6b5469 verification/M1-D2-INVESTIGATION.md.)
//
// 🛑 WHY IT MATTERS: the Claude OpenRouter picker route works by pointing Claude Code at a
// loopback shim through `ANTHROPIC_BASE_URL` (`auth-env.ts` `pointAdapterAtShim`). Claude
// Code applies a managed policy's `env` ABOVE the process environment — and the Claude
// adapter copies it onto its own `process.env` at start (`claude-agent-acp` `index.js`,
// `resolveSettings({settingSources: []})`). With the base pinned, acpx's shim URL is
// overridden, Claude Code sends the shim's PLACEHOLDER token straight to the pinned host, and
// the turn fails as `401 Invalid bearer token` with nothing pointing at the cause. Measured
// on devbox-staging 2026-12-06 (`argocd-master-application`
// `tool-containers/dev-server-control/managed-settings.json`, commit 455cff6f) and reproduced
// with a real Claude Code 2.1.337.
//
// ⚠️ acpx MUST NOT TRY TO OVERRIDE THE POLICY — it is a deliberate security control
// (security coordinator #19: "(a) refused"). This module only lets acpx REFUSE the route up
// front with a message that says why and what to use instead.
//
// WHERE CLAUDE CODE READS MANAGED SETTINGS (Claude Code 2.1.334, the binary the deployed
// `claude-agent-acp` 160c002 bundles — read from that binary, 2026-12-06):
//   - base directory: `/etc/claude-code` (Linux), `/Library/Application Support/ClaudeCode`
//     (macOS), `C:\Program Files\ClaudeCode` (Windows);
//   - `<base>/managed-settings.json`;
//   - `<base>/managed-settings.d/*.json` drop-ins, skipping dot-files (the binary's filter is
//     `name.endsWith(".json") && !name.startsWith(".")`).
// ⚠️ The binary DOES contain `CLAUDE_CODE_MANAGED_SETTINGS_PATH` ("the one
// CLAUDE_CODE_MANAGED_SETTINGS_PATH names"), but the TE measured it NOT honoured in this build,
// neither by the native CLI nor by the SDK `resolveSettings` the adapter calls (brick 60ffb95f
// VERIFICATION.md §3). acpx therefore ignores it. If a later Claude Code honours it, a policy
// relocated that way is missed here, and the old 401 returns.
// NOT READ HERE, and stated rather than implied: macOS MDM plists, the Windows HKLM/HKCU
// registry policy, `--managed-settings` / `--managed-settings-in-initialize` (acpx passes
// neither), and server-delivered settings. The fleet runs Linux; on another platform a pin
// from those sources is not detected and the turn fails as it did before this module.

/** The fixed managed-settings base directory Claude Code uses on this platform. */
export function claudeManagedSettingsBaseDir(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "/Library/Application Support/ClaudeCode";
    case "win32":
      return "C:\\Program Files\\ClaudeCode";
    default:
      return "/etc/claude-code";
  }
}

/**
 * TEST SEAM: a scratch base directory, honoured ONLY under a non-empty `NODE_TEST_CONTEXT`
 * (`node --test` sets it; the repo's rule for path seams — `box-command.ts`). A suite cannot
 * write `/etc/claude-code`.
 *
 * ⚠️ It can only make acpx refuse LESS or MORE than the real policy, never weaken the policy:
 * the pin is enforced by Claude Code itself, so a seam that hid a real pin would merely bring
 * back the old 401, not a working redirect.
 */
export const CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV = "ACPX_TEST_CLAUDE_MANAGED_SETTINGS_DIR";

function baseDirFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const seam = env[CLAUDE_MANAGED_SETTINGS_DIR_TEST_ENV];
  if ((env.NODE_TEST_CONTEXT ?? "") !== "" && seam) {
    return seam;
  }
  return claudeManagedSettingsBaseDir(platform);
}

/** The managed-settings files Claude Code reads, in its merge order. */
export function claudeManagedSettingsFiles(baseDir: string): string[] {
  const files = [path.join(baseDir, "managed-settings.json")];
  try {
    const dropInDir = path.join(baseDir, "managed-settings.d");
    for (const name of readdirSync(dropInDir).toSorted()) {
      // Claude Code ignores hidden drop-ins; counting one would refuse where Claude does not pin.
      if (name.endsWith(".json") && !name.startsWith(".")) {
        files.push(path.join(dropInDir, name));
      }
    }
  } catch {
    // No drop-in directory is the normal case.
  }
  return files;
}

/** Where the pin was found — the FILE, never the value (it is a URL, but one we never need). */
export type ManagedBaseUrlPin = { file: string };

/**
 * The managed-policy `ANTHROPIC_BASE_URL` pin, or `undefined` when none of the managed files
 * defines one.
 *
 * ⚠️ ANY DEFINITION IS A PIN, empty string included: Claude Code sets the variable from the
 * policy either way, so the shim URL is gone whatever the value is.
 * ⚠️ NEVER THROWS. An unreadable or malformed file is skipped — acpx then behaves as before
 * this module (Claude Code decides what a broken policy means), rather than refusing on a
 * guess.
 */
export function readManagedAnthropicBaseUrlPin(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; baseDir?: string } = {},
): ManagedBaseUrlPin | undefined {
  const baseDir =
    options.baseDir ?? baseDirFor(options.env ?? process.env, options.platform ?? process.platform);
  for (const file of claudeManagedSettingsFiles(baseDir)) {
    if (definesBaseUrl(file)) {
      return { file };
    }
  }
  return undefined;
}

function definesBaseUrl(file: string): boolean {
  let parsed: unknown;
  try {
    // Claude Code applies a managed file that starts with a UTF-8 BOM; `JSON.parse` throws on
    // one, so strip it, or such a pin is missed and the old 401 returns.
    parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, ""));
  } catch {
    return false;
  }
  const env =
    typeof parsed === "object" && parsed !== null ? (parsed as { env?: unknown }).env : undefined;
  return (
    typeof env === "object" &&
    env !== null &&
    Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_BASE_URL")
  );
}

/** The availability reason a catalogue row carries for claude on such a box. */
export const CLAUDE_MANAGED_BASE_URL_PIN_REASON = "claude-managed-base-url-pin";

/** One sentence, shared by every surface: the refusal and the catalogue annotation. */
export const CLAUDE_MANAGED_BASE_URL_PIN_WHY =
  "this box's managed Claude policy pins ANTHROPIC_BASE_URL, so Claude cannot be routed " +
  "through the OpenRouter shim";

/** The refusal text: which model, why, what to do. */
export function managedBaseUrlPinMessage(model: string, pin: ManagedBaseUrlPin): string {
  return (
    `[acpx] --model "${model}" is an OpenRouter model for claude, but ` +
    `${CLAUDE_MANAGED_BASE_URL_PIN_WHY} (${pin.file}). ` +
    `Use Pi for OpenRouter models.`
  );
}

/** Thrown when the Claude picker route is asked for on a box whose managed policy pins the base. */
export class ClaudeManagedBaseUrlPinError extends AcpxOperationalError {
  constructor(model: string, pin: ManagedBaseUrlPin) {
    super(managedBaseUrlPinMessage(model, pin), {
      outputCode: "USAGE",
      detailCode: "CLAUDE_MANAGED_BASE_URL_PIN",
      origin: "cli",
      policyReason: CLAUDE_MANAGED_BASE_URL_PIN_REASON,
    });
    this.name = "ClaudeManagedBaseUrlPinError";
  }
}
