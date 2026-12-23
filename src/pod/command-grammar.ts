/**
 * The command GRAMMAR acpx registers with commander, as data (brick b479441f, C1.2).
 *
 * Why it exists: the placement step must find a command's path BEFORE acpx loads commander's
 * registration and its handlers — that graph costs ~0.5 s per invocation (measured, see the brick's
 * CLASS-TABLE.md) and is exactly what "route before loading the world" forbids (CONCEPTION r4 §12).
 * So `classifyArgv` walks this table instead of commander.
 *
 * ⚠️ DO NOT EDIT BY HAND AS A GUESS. It must equal what commander registers — every path, every
 * alias, every value-taking flag. `test/pod-command-classes.test.ts` derives the same object from the
 * real registration and deep-compares; on a mismatch its message prints the expected object to paste.
 * A flag missing here makes `classifyArgv` read the flag's VALUE as a subcommand or an operand.
 *
 * Keys: `""` is the program (its value flags are the global flags of `addGlobalFlags`); `"<agent>"`
 * is the per-agent command `acpx <agent> …` (`registerAgentCommand`) and lists which top-level paths
 * exist beneath it; every other key is a space-joined command path.
 */
export type GrammarNode = {
  readonly aliases?: readonly string[];
  readonly valueFlags: readonly string[];
  readonly children?: readonly string[];
  /**
   * Commander gives this command an implicit `help` subcommand (it has subcommands and no action of
   * its own). ⚠️ The program and every agent command have an action, so they have NONE: there the
   * token `help` is prompt text (F1). Read from commander's own `Help.visibleCommands`.
   */
  readonly helpCommand?: true;
  /**
   * `""` only: tokens `TOP_LEVEL_VERBS` claims that no command answers (`help`). configurePublicCli
   * registers no agent of that name, so the token is the program's prompt.
   */
  readonly claimed?: readonly string[];
};

export const COMMAND_GRAMMAR: Readonly<Record<string, GrammarNode>> = {
  "": {
    valueFlags: [
      "--agent",
      "--allowed-tools",
      "--append-system-prompt",
      "--auth-policy",
      "--cwd",
      "--disallowed-tools",
      "--format",
      "--max-turns",
      "--model",
      "--non-interactive-permissions",
      "--output-style",
      "--permission-policy",
      "--policy",
      "--profile",
      "--prompt-retries",
      "--reasoning-effort",
      "--skills",
      "--subscription",
      "--system-prompt",
      "--timeout",
      "--ttl",
    ],
    claimed: ["help"],
  },
  prompt: {
    valueFlags: [
      "--batch-file",
      "--file",
      "--message-id",
      "--seat",
      "--session",
      "--session-id",
      "--session-url",
      "-f",
      "-s",
    ],
  },
  exec: { valueFlags: ["--file", "-f"] },
  cancel: { valueFlags: ["--seat", "--session", "--session-id", "--session-url", "-s"] },
  "set-mode": { valueFlags: ["--session", "--session-id", "--session-url", "-s"] },
  set: { valueFlags: ["--session", "--session-id", "--session-url", "-s"] },
  "output-styles": { valueFlags: ["--session", "--session-id", "--session-url", "-s"] },
  "model-catalogue": { valueFlags: [] },
  jobs: { valueFlags: [], helpCommand: true },
  "jobs list": { valueFlags: ["--seat", "--session", "--session-id", "--session-url", "-s"] },
  "jobs end": {
    valueFlags: ["--job", "--seat", "--session", "--session-id", "--session-url", "-s"],
  },
  status: { valueFlags: ["--seat", "--session", "--session-id", "--session-url", "-s"] },
  sessions: { valueFlags: ["--cursor", "--filter-cwd"] },
  "sessions list": { valueFlags: ["--cursor", "--filter-cwd"] },
  "sessions templates": { valueFlags: [] },
  "sessions templates rollback": { valueFlags: [] },
  "sessions templates migrate-slugs": { valueFlags: [] },
  "sessions reindex": { valueFlags: [] },
  "sessions repair-account-seam": { valueFlags: ["--backup-dir"] },
  "sessions archive": {
    valueFlags: [
      "--cat",
      "--closed-before",
      "--decompress",
      "--exclude-ids",
      "--ids",
      "--limit",
      "--manifest-out",
      "--max-bytes",
      "--month",
      "--pace-mbps",
      "--quiet-minutes",
      "--restore-grace-days",
      "--stale-before",
      "--subagents-before",
      "--thaw",
      "--to",
      "--wave",
    ],
  },
  "sessions unparsable-leases": { valueFlags: ["--records-file"] },
  "sessions restore": { valueFlags: [] },
  "sessions template": { valueFlags: ["--auto-prompt", "--owner", "--slug"] },
  "sessions new": {
    valueFlags: [
      "--brick",
      "--created-by-call",
      "--from",
      "--from-template",
      "--metadata",
      "--name",
      "--os",
      "--parent-id",
      "--parent-seat",
      "--parent-session-url",
      "--prompt",
      "--prompt-file",
      "--record-id",
      "--resume-session",
      "--seat",
      "-s",
    ],
  },
  "sessions close": { valueFlags: ["--drain-timeout", "--seat", "--session-id", "--session-url"] },
  "sessions copy": {
    aliases: ["fork"],
    valueFlags: [
      "--at-index",
      "--at-log-index",
      "--brick",
      "--created-by-call",
      "--expect-entry",
      "--from",
      "--metadata",
      "--name",
      "--os",
      "--parent-id",
      "--parent-seat",
      "--parent-session-url",
      "--prompt",
      "--prompt-file",
      "--record-id",
      "-s",
    ],
  },
  "sessions reopen": { valueFlags: [] },
  "sessions recover": { valueFlags: [] },
  "sessions owner-status": { valueFlags: ["--descendants-of"] },
  "sessions show": { valueFlags: ["--session-id", "--session-url"] },
  "sessions set-metadata": { valueFlags: ["--session", "--session-id", "--session-url", "-s"] },
  "sessions set-os": { valueFlags: [] },
  "sessions set-parent": {
    valueFlags: [
      "--children-of",
      "--format",
      "--parent-id",
      "--parent-seat",
      "--parent-session-url",
      "--session-id",
    ],
  },
  "sessions activate": { valueFlags: ["--format"] },
  "sessions handover": { valueFlags: ["--brief", "--format", "--session-id"] },
  "sessions history": { valueFlags: ["--limit", "--session-id", "--session-url"] },
  "sessions read": { valueFlags: ["--session-id", "--session-url", "--tail"] },
  "sessions export": { valueFlags: ["--output", "--session-id", "--session-url"] },
  "sessions import": { valueFlags: ["--created-by-call", "--cwd", "--record-id"] },
  "sessions prune": { valueFlags: ["--before", "--older-than"] },
  seats: { valueFlags: [], helpCommand: true },
  "seats reconcile-archive": { valueFlags: ["--format"] },
  "seats set-brick": { valueFlags: ["--format"] },
  "seats rename": { valueFlags: ["--format"] },
  "seats favorite": { valueFlags: ["--format"] },
  "seats delete": { valueFlags: ["--format"] },
  "seats backfill": { valueFlags: ["--format"] },
  "seats control-init": { valueFlags: ["--format"] },
  "seats close": { valueFlags: ["--format"] },
  "seats reopen": { valueFlags: ["--format"] },
  "seats show": { valueFlags: ["--format"] },
  "seats list": { valueFlags: ["--format"] },
  context: {
    valueFlags: ["--alarm", "--seat", "--session", "--session-id", "--session-url", "-s"],
  },
  "agent-folders": { valueFlags: [], helpCommand: true },
  "agent-folders migrate": { valueFlags: ["--format", "--pool", "--sessions-dir"] },
  transcripts: { valueFlags: [], helpCommand: true },
  "transcripts dedup": { valueFlags: ["--format", "--manifest", "--session"] },
  "transcripts restore": { valueFlags: ["--format", "--to"] },
  subscriptions: { valueFlags: [] },
  "subscriptions list": { valueFlags: ["--format"] },
  "subscriptions usage": { valueFlags: ["--format"] },
  "subscriptions ceiling": { valueFlags: [], helpCommand: true },
  "subscriptions ceiling show": { valueFlags: ["--format"] },
  "subscriptions ceiling set": { valueFlags: ["--format"] },
  "subscriptions ceiling set-default": { valueFlags: ["--format"] },
  "subscriptions ceiling clear": { valueFlags: ["--format"] },
  "subscriptions ceiling clear-default": { valueFlags: ["--format"] },
  "subscriptions lock": { valueFlags: ["--format"] },
  "subscriptions unlock": { valueFlags: ["--format"] },
  "subscriptions remove": {
    aliases: ["rm"],
    valueFlags: ["--format", "--reassign", "--set-default"],
  },
  profiles: { valueFlags: [] },
  "profiles list": { valueFlags: ["--format"] },
  "profiles show": { valueFlags: ["--format"] },
  agents: { valueFlags: ["--format"] },
  "agents list": { valueFlags: ["--format"] },
  "agents show": { valueFlags: ["--format"] },
  models: { valueFlags: ["--agent", "--format", "--search"] },
  "models list": { valueFlags: ["--agent", "--format", "--search"] },
  "models show": { valueFlags: ["--agent", "--format", "--search"] },
  "models endpoints": { valueFlags: ["--format"] },
  "models fav": { valueFlags: ["--format"] },
  "models fav add": { aliases: ["star"], valueFlags: [] },
  "models fav rm": { aliases: ["unstar"], valueFlags: [] },
  "models last-used": { valueFlags: ["--format"] },
  "models last-used set": { valueFlags: [] },
  providers: { valueFlags: [] },
  "providers list": { valueFlags: ["--format"] },
  capacity: { valueFlags: ["--agent", "--class", "--format", "--need"] },
  "capacity admit-wake": {
    valueFlags: ["--class", "--format", "--sender", "--sender-role", "--session-id"],
  },
  "capacity run-build": { valueFlags: ["--bytes", "--format", "--wait"] },
  people: { valueFlags: [], helpCommand: true },
  "people list": { valueFlags: [] },
  "people resolve": { valueFlags: [] },
  "people set-owner": { valueFlags: ["--session"] },
  "people principal": { valueFlags: ["--session"] },
  box: { valueFlags: [], helpCommand: true },
  "box refresh": { valueFlags: ["--format"] },
  governor: { valueFlags: [], helpCommand: true },
  "governor status": { valueFlags: ["--format"] },
  "governor scan": { valueFlags: ["--format"] },
  config: { valueFlags: [] },
  "config show": { valueFlags: ["--format"] },
  "config init": { valueFlags: ["--format"] },
  flow: { valueFlags: [], helpCommand: true },
  "flow run": { valueFlags: ["--default-agent", "--input-file", "--input-json"] },
  "<agent>": {
    valueFlags: ["--file", "--session", "--session-id", "--session-url", "-f", "-s"],
    children: [
      "prompt",
      "exec",
      "cancel",
      "set-mode",
      "set",
      "output-styles",
      "model-catalogue",
      "status",
      "sessions",
      "subscriptions",
      "profiles",
    ],
  },
};
