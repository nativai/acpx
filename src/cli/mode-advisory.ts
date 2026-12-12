/**
 * `plan` (Claude) and `read-only` (Codex) are ADVISORY under this stack's permission posture
 * (the dev box is the boundary; acpx approves every permission request — Daniel, 2026-09-03;
 * brick 00d9673b, VP of Atrium 2026-12-12). They ask the agent to hold back; they are not a
 * hard limit. The wording is shown wherever a person picks the mode: `set-mode --help`
 * (short form) and the `set-mode` result (long form).
 *
 * Label only: nothing here touches permission handling.
 */

const ADVISORY_MODE_IDS: ReadonlySet<string> = new Set(["plan", "read-only"]);

/** Long form: printed after a `set-mode plan|read-only` result, for any harness. */
export const MODE_ADVISORY_LINE =
  "Advisory — not a hard limit. The agent is asked to hold back, but this stack approves every permission request, so it can still write.";

/** Short form: the `set-mode --help` footer. */
export const MODE_ADVISORY_HELP_LINE = "Advisory: asked to hold back, not enforced.";

/** The `set-mode --help` footer text. */
export const SET_MODE_HELP_AFTER = `
Modes "plan" and "read-only": ${MODE_ADVISORY_HELP_LINE}
`;

/** True when the mode id being set is one of the two advisory modes. */
export function isAdvisoryMode(modeId: string): boolean {
  return ADVISORY_MODE_IDS.has(modeId.trim().toLowerCase());
}

/** The advisory line for this mode id, or undefined for every other mode. */
export function modeAdvisoryLine(modeId: string): string | undefined {
  return isAdvisoryMode(modeId) ? MODE_ADVISORY_LINE : undefined;
}
