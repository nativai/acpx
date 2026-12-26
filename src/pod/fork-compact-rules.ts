/**
 * `sessions copy --compact <keep>` / `--compact-file <path>`: the rules both readers of the flags share, the
 * command itself (`cli/command-handlers.ts`) and an agent pod's pass-through client (`pod/pass-through-args.ts`).
 *
 * ⚠️ KEEP THIS MODULE FREE OF IMPORTS: the pass-through client is loaded before acpx loads the world.
 */

/**
 * The text travels as ONE command argument through the pass-through, and Linux allows 128 KiB for one
 * (`MAX_ARG_STRLEN`). Half of it leaves room, and it is far more than a summary instruction needs.
 */
export const FORK_COMPACT_MAX_BYTES = 64 * 1024;

/** Why this text cannot be the `--compact` text, or undefined. `label` names where it came from. */
export function forkCompactTextRefusal(text: string, label: string): string | undefined {
  if (text.trim().length === 0) {
    return `${label} must not be empty: say what the fork has to keep`;
  }
  if (text.includes("\0")) {
    return `${label} must not contain a NUL byte`;
  }
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes > FORK_COMPACT_MAX_BYTES
    ? `${label} is ${bytes} bytes; at most ${FORK_COMPACT_MAX_BYTES} are allowed`
    : undefined;
}

export type ForkCompactFlags = {
  compact: boolean;
  compactFile: boolean;
  sleeping: boolean;
  ephemeral: boolean;
  /** A `--prompt` / `--prompt-file` is given, or atrium holds the prompt (a pass-through's control-pod half). */
  prompt: boolean;
};

/** Why these flags cannot stand together, or undefined. Asked before anything is read or created. */
export function forkCompactFlagRefusal(flags: ForkCompactFlags): string | undefined {
  if (!flags.compact && !flags.compactFile) {
    return undefined;
  }
  if (flags.compact && flags.compactFile) {
    return "Use only one of --compact or --compact-file";
  }
  if (flags.sleeping) {
    return "--sleeping cannot be combined with --compact/--compact-file";
  }
  if (flags.ephemeral && !flags.prompt) {
    return (
      "--compact/--compact-file on an --ephemeral copy needs --prompt or --prompt-file: " +
      "the compaction follows the first turn, and without a prompt there is none"
    );
  }
  return undefined;
}
