import { Command, Option } from "commander";
import { DEFAULT_HISTORY_LIMIT, parseSeatRefOrThrow } from "../session/persistence.js";
import { registerAgentFoldersCommand } from "./agent-folders-command.js";
import { registerAgentsCommand } from "./agents-command.js";
import {
  addArchiveRunIntentOptions,
  handleSessionsArchive,
  handleSessionsRestore,
  type SessionsArchiveFlags,
} from "./archive-command.js";
import { registerBoxCommand } from "./box-command.js";
import { registerCapacityCommand } from "./capacity-command.js";
import {
  handleCancel,
  handleExec,
  handlePrompt,
  handleSessionsClose,
  handleSessionsCopy,
  handleSessionsExport,
  handleSessionsHistory,
  handleSessionsImport,
  handleSessionsList,
  handleSessionsNew,
  handleSessionsOwnerStatus,
  handleSessionsPrune,
  handleSessionsRecover,
  handleSessionsReopen,
  handleSessionsReindex,
  handleSessionsRepairAccountSeam,
  handleSessionsSetMetadata,
  handleSessionsActivate,
  handleSessionsHandover,
  handleSessionsSetOs,
  handleSessionsSetParent,
  handleSessionsShow,
  handleSessionsTemplate,
  handleSessionsTemplates,
  handleSessionsTemplatesMigrateSlugs,
  handleSessionsTemplatesRollback,
  handleListOutputStyles,
  handleModelCatalogue,
  handleSetConfigOption,
  handleSetMode,
  parseHistoryLimit,
  type SessionsSetParentFlags,
} from "./command-handlers.js";
import { registerConfigCommand } from "./config-command.js";
import type { ResolvedAcpxConfig } from "./config.js";
import { registerContextCommand } from "./context-command.js";
import {
  addSeatSelectorOption,
  addSessionIdentityOptions,
  addPromptInputOption,
  addSessionNameOption,
  addSessionOption,
  parseCreatedByCall,
  parseDaysOlderThan,
  parseDrainTimeoutMs,
  parseExpectEntry,
  parseForkAtIndex,
  parseForkAtLogIndex,
  parseMessageId,
  parseMetadataEntry,
  parseNonEmptyValue,
  parseOutputFormat,
  parsePruneBeforeDate,
  parseSessionName,
  type PromptFlags,
  type SessionsCloseFlags,
  type SessionsCopyFlags,
  type SessionsExportFlags,
  type SessionsHistoryFlags,
  type SessionsImportFlags,
  type SessionsListFlags,
  type SessionsNewFlags,
  type SessionsOwnerStatusFlags,
  type SessionsPruneFlags,
  type SessionsTemplateFlags,
  type SetConfigFlags,
  type StatusFlags,
} from "./flags.js";
import { resolveGlobalFlags } from "./flags.js";
import { registerGovernorCommand } from "./governor-command.js";
import { SET_MODE_HELP_AFTER } from "./mode-advisory.js";
import { registerModelsCommand } from "./models-command.js";
import { registerPeopleCommand } from "./people-command.js";
import { registerProfilesCommand } from "./profiles-command.js";
import { registerProvidersCommand } from "./providers-command.js";
import { registerSeatsCommand } from "./seats-command.js";
import { DEFAULT_CLOSE_DRAIN_TIMEOUT_MS } from "./session/contracts.js";
import { registerStatusCommand } from "./status-command.js";
import { registerSubscriptionsCommand } from "./subscriptions-command.js";
import { registerTranscriptsCommand } from "./transcripts-command.js";

type FlowRunFlags = {
  inputJson?: string;
  inputFile?: string;
  defaultAgent?: string;
};

type SharedSubcommandDescriptions = {
  prompt: string;
  exec: string;
  cancel: string;
  setMode: string;
  setConfig: string;
  outputStyles: string;
  modelCatalogue: string;
  status: string;
};

class LocalAttributeOption extends Option {
  constructor(
    flags: string,
    description: string,
    private readonly localAttributeName: string,
  ) {
    super(flags, description);
  }

  override attributeName(): string {
    return this.localAttributeName;
  }
}

function addSessionsListOptions(command: Command): Command {
  return command
    .option("--local", "List local acpx session records instead of agent protocol sessions")
    .option("--cursor <cursor>", "Opaque ACP session/list cursor", (value: string) =>
      parseNonEmptyValue("Cursor", value),
    )
    .option("--filter-cwd <dir>", "Filter agent sessions by working directory", (value: string) =>
      parseNonEmptyValue("Filter cwd", value),
    )
    .option(
      "--include-byways",
      "With --local: also list by-the-way side-threads (a human's side conversations, hidden by default)",
    );
}

export function registerSessionsCommand(
  parent: Command,
  explicitAgentName: string | undefined,
  config: ResolvedAcpxConfig,
): void {
  const sessionsCommand = parent
    .command("sessions")
    .description("List, create, or close sessions for this agent");
  addSessionsListOptions(sessionsCommand);

  sessionsCommand.action(async function (this: Command, flags: SessionsListFlags) {
    await handleSessionsList(explicitAgentName, flags, this, config);
  });

  addSessionsListOptions(sessionsCommand.command("list"))
    .description("List sessions")
    .action(async function (this: Command, flags: SessionsListFlags) {
      await handleSessionsList(explicitAgentName, flags, this, config);
    });

  const templatesCommand = sessionsCommand
    .command("templates")
    .description(
      "List saved templates for this agent: machine-wide ones plus your own (ACPX_PRINCIPAL_ID) " +
        "(subcommands: rollback, migrate-slugs)",
    )
    .action(async function (this: Command, flags: SessionsListFlags) {
      await handleSessionsTemplates(explicitAgentName, flags, this, config);
    });

  templatesCommand
    .command("rollback")
    .description(
      "Retract a template name's latest version (default: soft-retract, reversible; --delete hard-removes). The name is `reviewer` or `<handle>/<base>`",
    )
    .argument("<slug>", "Template slug to roll back", (value: string) =>
      parseNonEmptyValue("Template slug", value),
    )
    .option(
      "--delete",
      "Hard-delete the latest version (record + sidecars + index entry) instead of soft-retracting it",
    )
    .action(async function (this: Command, slug: string, flags: { delete?: boolean }) {
      await handleSessionsTemplatesRollback(slug, flags, this, config);
    });

  templatesCommand
    .command("migrate-slugs")
    .description(
      "Backfill slug+version on existing templates (idempotent; disambiguates name collisions)",
    )
    .option("--dry-run", "Preview slug/version assignments without writing records")
    .action(async function (this: Command, flags: { dryRun?: boolean }) {
      await handleSessionsTemplatesMigrateSlugs(flags, this, config);
    });

  sessionsCommand
    .command("reindex")
    .description(
      "Re-project every session-index entry from its own record (reads records, rewrites only " +
        "index.json; idempotent) — the backfill after an acpx upgrade adds an index field",
    )
    .action(async function (this: Command) {
      await handleSessionsReindex(this, config);
    });

  sessionsCommand
    .command("repair-account-seam")
    .description(
      "Clear Claude-family profile / account_switch from NON-Claude session records that the " +
        "account seam wedged (idempotent; backs up every record it rewrites)",
    )
    .option("--dry-run", "List what would be repaired and write nothing")
    .option(
      "--backup-dir <dir>",
      "Where to copy each record before rewriting it. Default: " +
        "<root>/.acpx/backups/account-seam-repair-<ts>, where <root> is $ACPX_STATE_HOME when " +
        "that is set and $HOME otherwise — i.e. the HOME OF THE PROCESS THAT RAN THE SWEEP, " +
        "which under an isolated HOME is NOT your own. The run prints the directory it actually " +
        "used; read that, not this.",
      (value: string) => parseNonEmptyValue("Backup dir", value),
    )
    // ⚠️ THIS HELP TEXT IS A BUG FIX, NOT DOCUMENTATION POLISH. On 2026-09-04 TWO
    // independent readers each concluded that a real, correct, fully-evidenced
    // production sweep had NEVER RUN — because they looked in ~/.acpx/backups,
    // found nothing, and the backups were elsewhere. The sweep was fine; its
    // findability was not. Two readers making the identical wrong inference is a
    // design signal, not two mistakes.
    //
    // MEASURED ON THIS BOX 2026-09-04, which is why the wording below says $HOME
    // rather than "~": `/home/node/.acpx/backups` DOES NOT EXIST, while
    // `/workspace/hp/home/.acpx/backups/account-seam-repair-<ts>` holds three
    // real backup sets. `defaultBackupDir()` resolves
    // `process.env.ACPX_STATE_HOME || os.homedir()`, and `os.homedir()` honours
    // $HOME — so under any isolated HOME (every rig, every sandboxed slot) the
    // old "(default: ~/.acpx/backups/…)" was simply false, and "~" is precisely
    // the token a reader resolves against their OWN home.
    // https://acpx.devbox.nativai.de/?brick=27cdb9fa
    .addHelpText(
      "after",
      [
        "",
        "Backups:",
        "  Every rewritten record is copied to the backup dir FIRST, and the copy is read back",
        "  and compared before the rewrite — so a backup that did not land fails the record",
        "  loudly instead of leaving it unrecoverable. The run prints `backups: <dir>`; that",
        "  line is authoritative, the default above is only where it will be when you pass no flag.",
        "",
        "Restoring a record from a backup — a HAND COPY, and know what it does not give you:",
        "    acpx sessions owner-status <record-id>      # MUST show no live owner first",
        "    cp <backup-dir>/<urlencoded-record-id>.json <sessions-dir>/",
        "  where <sessions-dir> is $ACPX_STATE_HOME/.acpx/sessions (or ~/.acpx/sessions), and the",
        "  file name is the record id URL-encoded — the backup already carries the right name.",
        "  ⚠️ THE SWEEP'S TWO SAFETY PROPERTIES DO NOT COME WITH THAT cp, AND THERE IS NO",
        "  RESTORE MODE THAT WOULD GIVE THEM TO YOU. When the sweep writes a record it writes",
        "  ATOMICALLY (unique tmp file + rename, so no reader ever sees a partial record) and it",
        "  REFUSES any record with a live queue owner. A cp is neither: it can be read half-written,",
        "  and against a live owner it will be silently overwritten by that owner's next checkpoint",
        "  — the restore looks like it worked and is gone minutes later. Hence the owner-status",
        "  check first; it is the only guard you get.",
      ].join("\n"),
    )
    .action(async function (this: Command, flags: { dryRun?: boolean; backupDir?: string }) {
      await handleSessionsRepairAccountSeam(flags, this, config);
    });

  // A-71 (brick 70921280): the one-time removal of the legacy queue leases acpx cannot parse, before a
  // box's control pod first runs A-69's code with the pod's identity. DRY RUN BY DEFAULT (the census);
  // `--apply` removes. Its code is loaded by a dynamic import, so the bundle's static graph gains nothing.
  sessionsCommand
    .command("unparsable-leases")
    .description(
      "Census of queue leases whose body cannot be read, is not JSON, or is JSON that is not an " +
        "object (A-71). Removes and writes NOTHING unless --apply: then each is removed only if " +
        "older than the control pod's start by more than 10 min and unchanged across two reads " +
        "15 s apart, under the lease guard, with a durable record",
    )
    .option("--apply", "Remove the leases that meet every condition (default: census only)")
    .option(
      "--records-file <path>",
      "With --apply: where the removal records go (default <root>/.acpx/maintenance/unparsable-lease-removal-<UTC>-<pid>.ndjson)",
    )
    .action(async function (this: Command, flags: { apply?: boolean; recordsFile?: string }) {
      const { handleUnparsableLeases } = await import("./lease-removal-command.js");
      await handleUnparsableLeases(flags, resolveGlobalFlags(this, config).format);
    });

  // ⚠️ THIS VERB REQUIRES AN EXPLICIT INTENT AND REFUSES SILENCE (exit 2). It is the
  // only one of the dry-run-bearing verbs on this surface that ever had an
  // INVERTED polarity: `prune`, `templates migrate-slugs` and `repair-account-seam`
  // all declare only an affirmative `--dry-run`, so a bare invocation means APPLY
  // for every one of them. acpx-ui's scheduler generalised
  // that — reasonably — to archive, emitted nothing to mean apply, and therefore
  // never archived anything in any configuration. Refusing silence removes this
  // verb from the inconsistency rather than adding a sixth variant to it, and
  // `sessions prune` already refuses an under-specified invocation ("Requires a
  // scope ... unless --dry-run"), so this is the surface's existing idiom.
  //
  // The three intent options are declared by `addArchiveRunIntentOptions` so the
  // test parses through the SAME declaration rather than a replica — see its
  // comment for why that matters and for the load-bearing declaration order.
  addArchiveRunIntentOptions(sessionsCommand.command("archive"))
    .description(
      "Move cold sessions to the archive tier (NEVER deletes — every move is a rename). " +
        "Requires an explicit intent — --dry-run or --apply — and refuses without one. " +
        "Also hosts --status, --list, --list-orphans, --verify, --repair and --reindex, " +
        "none of which needs an intent.",
    )
    .option("--closed-before <N|YYYY-MM-DD>", "Closed-session tier boundary (default 14 days)")
    .option(
      "--stale-before <N|YYYY-MM-DD>",
      "Not-closed tier boundary (default 45 days — NOT 14; see conception §6.4's cliff)",
    )
    .option("--subagents-before <N|YYYY-MM-DD>", "Subagent tier boundary (default 14 days)")
    .option("--orphans", "Also sweep record-less sidecar sets (the plurality of the corpus)")
    .option("--quiet-minutes <N>", "Skip ids with any file touched within N minutes (default 60)")
    .option(
      "--restore-grace-days <N>",
      "Skip ids restored within the last N days (default 7). Without this a restore is undone as soon as the quiet window elapses.",
    )
    .option("--limit <N>", "Stop after N ids")
    .option(
      "--ids <id...>",
      "Archive exactly these ids (bypasses the age tiers; every blocker still applies)",
    )
    .option(
      "--exclude-ids <file>",
      "File of ids to treat as LIVE, one per line. The acpx-ui scheduler's channel for live-state only a running process can see. An absent flag means 'no live-state exclusions known' — every on-disk blocker still applies.",
    )
    .option(
      "--allow-first-run",
      "Permit the first run on a box with no archive dir to APPLY. Without it that run is dry-run only (also settable as ACPX_ARCHIVE_ALLOW_FIRST_RUN=1).",
    )
    .option("--wave <token>", "Override the manifest wave id (default cli-<ts>)")
    .option("--status", "Counts and bytes for both directories, plus the orphan aggregate")
    .option("--list", "List archived sessions from the shard index")
    .option("--list-orphans", "List archived orphan ids (normally reported only in aggregate)")
    .option("--month <YYYY-MM>", "Restrict --list or --reindex to one shard")
    .option("--verify", "Check MANIFEST.tsv against both directories")
    .option("--repair", "Complete interrupted renames recorded in MANIFEST.tsv")
    .option("--reindex", "Rebuild ARCHIVE-INDEX shards from the archive directory")
    .option("--deep", "With --verify: decode and check every .zst file (CORRUPT ⇒ exit 1)")
    .option(
      "--compress",
      "Compression sweep (acpx-archive-zst/v1): compress fully-archived transcript files. Needs --dry-run or --apply.",
    )
    .option(
      "--initialize",
      "With --compress --apply: create COMPRESSION/ on this box (the operator's first run only; arms the nightly sweep)",
    )
    .option(
      "--decompress [ids...]",
      "Rollback primitive: decompress the .zst files of these ids (or --all) back to plain, inside the archive. Needs --dry-run or --apply.",
    )
    .option("--all", "With --decompress: every .zst in the archive")
    .option(
      "--thaw <id>",
      "Copy an archived session's record + transcripts, verified and plain, into --to",
    )
    .option(
      "--to <dir>",
      "With --thaw: an existing EMPTY directory outside the hot and archive dirs",
    )
    .option("--cat <file>", "Print one archived file's verified logical bytes (plain or .zst)")
    .option(
      "--max-bytes <N>",
      "--compress: logical-byte budget; --thaw: refuse above this size (K/M/G binary suffixes)",
    )
    .option("--pace-mbps <N>", "--compress: throttle to N MiB/s of input")
    .option(
      "--skip-reader-check",
      "--compress --apply: skip the atrium capability probe and the runtime-state check (logged)",
    )
    .option(
      "--manifest-out <path>",
      "--compress --apply: also write this wave's journal rows to <path>",
    )
    .option("--json", "Machine-readable output")
    .addHelpText(
      "after",
      [
        "",
        "⚠️ This frees ZERO bytes of disk. Every move is a same-device rename(2), so",
        "   not one byte is reclaimed — it bounds acpx-ui's memory and CPU only.",
        "   Deletion is `acpx sessions prune`, a separate and explicitly destructive verb.",
        "",
        "Exit codes: 0 ok · 1 completed with reported problems · 2 refused before acting.",
      ].join("\n"),
    )
    .action(async function (this: Command, flags: SessionsArchiveFlags) {
      await handleSessionsArchive(flags, this, config);
    });

  sessionsCommand
    .command("restore")
    .description("Move archived sessions back to the hot directory (the true inverse of archive)")
    .argument(
      "<ids...>",
      "Session ids to restore (exact ids only — archived ids do not resolve by suffix)",
    )
    .option("--json", "Machine-readable output")
    .action(async function (this: Command, ids: string[], flags: { json?: boolean }) {
      await handleSessionsRestore(ids, flags, this, config);
    });

  sessionsCommand
    .command("template")
    .description("Mark/unmark a session as a reusable template (default: --enable)")
    .argument(
      "<id>",
      "Session id (acpx record id, ACP session id, or unique suffix)",
      (value: string) => parseNonEmptyValue("Session id", value),
    )
    .option("--enable", "Mark the session as a template (also closes it); the default action")
    .option(
      "--disable",
      "Retract the template (soft: the record, slug and version are kept; --enable restores it)",
    )
    .option(
      "--auto-prompt <text>",
      "Prompt auto-sent on every spawn from this template (empty string clears it). " +
        "Stored plaintext — do not put secrets here.",
    )
    .option(
      "--slug <slug>",
      "Template BASE name for --enable (canonicalized; '/' is refused). Required for a new " +
        "template: a session has no name to derive one from, so without it the template is " +
        "slug-less and resolves by id only.",
    )
    .option(
      "--owner <person>",
      "Make the template one person's (private: listed only to them, still startable by name " +
        "with --from-template <handle>/<base>). A handle, former handle, person id or full name " +
        "from `acpx people list`. Needs --slug, applies on the first mark only, and a different " +
        "owner on a re-mark is an error. Absent ⇒ machine-wide.",
      (value: string) => parseNonEmptyValue("Owner", value),
    )
    .option(
      "--kill-background-tasks",
      "Mark it as a template even though the session has live background tasks (Monitor, " +
        "background Bash, background Agent). Those tasks are killed.",
    )
    .action(async function (this: Command, id: string, flags: SessionsTemplateFlags) {
      await handleSessionsTemplate(explicitAgentName, id, flags, this, config);
    });

  const newCommand = sessionsCommand
    .command("new")
    .option(
      "--record-id <uuid>",
      "Use this local record UUID (distinct from the adapter session id)",
    )
    .description(
      "Create a new session (optionally from a template); new sessions start in the session root",
    )
    .option(
      "-s, --name <name>",
      "Name for the new SEAT (a display label — it identifies nothing). Refused with --seat: that seat already has its name (`seats rename`).",
      parseSessionName,
    )
    .option(
      "--resume-session <id>",
      "Resume an existing ACP conversation by id. It keeps the folder it started in: pass --cwd " +
        "<that folder> (without --cwd it is looked for under the session root)",
      (value: string) => parseNonEmptyValue("Resume session id", value),
    )
    .option(
      "--parent-seat <seat>",
      "The parent as a SEAT (seat id or ?seat= URL) — the primary form: records that seat's ACTIVE holder as parent, and the seat beside it. An unknown, closed or vacant seat is refused. --parent-session-url / --parent-id remain the deliberate session forms.",
      (value: string) => parseNonEmptyValue("Parent seat", value),
    )
    .option(
      "--parent-session-url <url>",
      "Record the spawning session's acpx-ui URL as parent: ?session=<id> names that session; ?seat=<id> names that seat's ACTIVE holder (as --parent-seat). A URL carrying neither is refused.",
      (value: string) => parseNonEmptyValue("Parent session URL", value),
    )
    .option(
      "--parent-id <uuid>",
      "Record the spawning session's acpxRecordId as parent_session_id (falls back to ACPX_SESSION_URL env). Use --parent-session-url for the URL form.",
      (value: string) => parseNonEmptyValue("Parent session id", value),
    )
    // Brick b40a9a5d — commander's `--no-*` idiom, as `--no-brick` beside it.
    .option(
      "--no-parent",
      "Create a TOP-LEVEL session: record no parent session and no parent seat, so the session's agent gets no ACPX_PARENT_SESSION_URL / ACPX_PARENT_SEAT_URL. Only the edge is dropped — agent type, model, effort, credentials and brick are still inherited from the calling session as without the flag. Refused with --parent-seat, --parent-session-url or --parent-id.",
    )
    .option(
      "--favorite",
      "Star the new session's SEAT, as `acpx seats favorite <seat> --on` would. Refused when the session joins an existing seat (--seat, or --from into the old session's seat): star that seat with `seats favorite`.",
    )
    // D11 (brick b64dfbb3) — CREATE INTO AN EXISTING SEAT. Registered on `new` ONLY,
    // and deliberately NOT on `copy`: a fork or copy always mints a fresh seat, so an
    // unknown-option error there is the correct refusal. The library-level guard
    // (`refuseSeatJoinOnForkPath`) is what covers the combination on any other path.
    // A flag rather than a new verb because `sessions` is already in TOP_LEVEL_VERBS,
    // so this touches neither registration and cannot trip the two-registration hazard.
    .option(
      "--seat <uuid>",
      "Create this session INTO an existing seat, PREPARED BUT NOT ACTIVE (no ordinal is " +
        "allocated until `sessions activate` draws one). Omit it — the default — to mint a " +
        "fresh seat, which is what every create does today. The seat must already exist: " +
        "this never creates one as a side effect. Refused on a fork/copy, because every " +
        "fork mints a new seat.",
      (value: string) => parseSeatRefOrThrow("Seat id", value),
    )
    // Brick 06b01b6b — the handover's create step. `new` only, like `--seat`.
    .option(
      "--from <id|url>",
      "Create this session as the successor of an existing one (acpx record id or session URL): " +
        "its exact model (Fable included), effort, subscription/profile, auto-failover policy, " +
        "allowed tools, system " +
        "prompt, output style, cwd, parent and brick link become this session's defaults — any " +
        "explicit flag overrides — and, when it holds a seat, this session is created INTO that " +
        "seat, prepared and not active (what `--seat <that seat>` does). The name, history, " +
        "favorite and closed state do not transfer. If this session's agent differs, the " +
        "agent-specific options are skipped, with a note on stderr. Refuses an unknown id.",
      (value: string) => parseNonEmptyValue("From session", value),
    )
    .option(
      "--metadata <key=value>",
      "Set a metadata entry on the session (repeatable; e.g. --metadata brick=<uuid>)",
      parseMetadataEntry,
    )
    .option(
      "--brick <ref>",
      "Link the session to a brick (full uuid, uuid8, slug, or slug__uuid8; non-uuid refs resolve via the brick CLI). Links the session's SEAT — the seat's brick_id decides the session's brick, the record keeps only a cache of it; reaches the agent as $ACPX_BRICK / $ACPX_BRICK_PATH.",
      (value: string) => parseNonEmptyValue("Brick ref", value),
    )
    .option("--no-brick", "Do not link, and do not inherit the spawning session's brick.")
    .option(
      "--os <default|path>",
      "The session's Operating System: `default` (follows this box) or an OS root under /workspace/ " +
        "or /opt/atrium-os/ (a directory holding agents.md). Without it: a successor, fork or " +
        "by-the-way takes its source's; a child its parent's; otherwise $ATRIUM_OS, else default.",
      // NOT parseNonEmptyValue: `--os ""` means default (§1.4 rule 1); validateOsChoice decides.
      (value: string) => value,
    )
    .option(
      "--from-template <id>",
      "Instantiate from a saved template: an acpx record id, ACP session id or unique suffix; a " +
        "machine-wide template name (`reviewer`); or a person's template (`<handle>/<base>`, e.g. " +
        "`laatz/reviewer`; the person id form `p-…/<base>` also works). A plain name never " +
        "matches a person's template, and an unknown person is an error, never a fallback. " +
        "Inherits the template's agent type + context; the new session is a normal open session. " +
        "Combine with -s to name its seat.",
      (value: string) => parseNonEmptyValue("Template id", value),
    )
    // Brick b40a9a5d — create AND enqueue the first turn in one call, through the same
    // delivery `acpx prompt --no-wait` uses. Validated before anything is created.
    .option(
      "--prompt <text>",
      "Enqueue this text as the new session's first turn right after creation (non-blocking: " +
        "returns once it is queued). With --from-template it REPLACES the template's stored " +
        "auto-prompt (which is then not sent). Refused with --seat, --from and --no-prompt.",
    )
    .option(
      "--prompt-file <path>",
      "As --prompt, reading the first turn from a file (use - for stdin): with --from-template " +
        "it likewise REPLACES the template's stored auto-prompt. A relative path resolves " +
        "against the directory you run acpx in, NOT --cwd. A missing, unreadable or empty file " +
        "is refused and nothing is created.",
    )
    .option(
      "--no-prompt",
      "With --from-template: do not auto-fire the template's stored auto-prompt (create a pure copy).",
    )
    // UMQ K7 (CONCEPTION §6.1) — hidden: atrium's automated starts only (ACPX_ADMISSION_CLASS=automation).
    .addOption(new Option("--sleeping").hideHelp())
    // C6.2 — hidden: atrium's pass-through creates (at most once; needs --record-id).
    .addOption(
      new Option("--created-by-call <uuid>")
        .hideHelp()
        .argParser((value: string) => parseCreatedByCall(value)),
    );
  // `--prompt <text>` and `--no-prompt` share commander's ONE `prompt` key and the last one
  // wins, so "both given" cannot be read off the parsed flags; these record each occurrence.
  newCommand.on("option:prompt", () => newCommand.setOptionValue("promptTextGiven", true));
  newCommand.on("option:no-prompt", () => newCommand.setOptionValue("noPromptGiven", true));
  newCommand.action(async function (this: Command, flags: SessionsNewFlags) {
    await handleSessionsNew(explicitAgentName, flags, this, config);
  });

  const closeCommand = sessionsCommand
    .command("close")
    .description("Close a session (addressed by --session-id)")
    .argument("[name]", "REFUSED — sessions are addressed by --session-id", parseSessionName)
    // D1 (brick://53437107) — the close-drain barrier's surface. Defaults keep a
    // close of an idle worker indistinguishable from before.
    .option(
      "--drain-timeout <ms>",
      `How long to wait for an in-flight turn to end before terminalizing the rest of the queue owner's custody (default ${DEFAULT_CLOSE_DRAIN_TIMEOUT_MS})`,
      parseDrainTimeoutMs,
    )
    .option(
      "--no-drain",
      "Skip the close-drain barrier and terminate the queue owner immediately (the pre-barrier behaviour, chosen explicitly)",
    )
    .option(
      "--fail-on-undelivered",
      "Exit 3 instead of 0 when the close found undelivered messages in the queue owner's custody",
    )
    // brick ad6ba1c2 (Contract C2). Shown in --help on purpose: agents SHOULD read this one.
    .option(
      "--kill-background-tasks",
      "Close even though the session has live background tasks (Monitor, background Bash, " +
        "background Agent). Those tasks are killed.",
    )
    // brick 2587d30e — shown in --help on purpose: an agent must read it before it reaches for it.
    .option(
      "--force",
      "Agent callers: close despite open questions to people. Open questions and messages " +
        "remain open; plain messages do not require --force. Only a person's Close in atrium acknowledges them.",
    )
    // brick 9d34a178 — shown in --help on purpose: an agent closing ITSELF must read these two.
    .option(
      "--now",
      "Closing your OWN session: close immediately instead of at the end of your turn. This ends " +
        "your turn on the spot — nothing you would write after it is generated.",
    )
    .option(
      "--after-turn",
      "Any caller: if the session has a turn in flight, close it when that turn ends (returns at " +
        "once); if it is idle, close now. A close of your OWN session does this by default.",
    )
    .addHelpText(
      "after",
      `
Closing your OWN session (run from inside it, e.g. --seat "$ACPX_SEAT_URL"):
  The close is scheduled, the command returns at once, and the session closes when your
  current turn ends. Write your final reply AFTER the command — it is kept and delivered.
  Messages that arrive in the meantime are not started; they end SESSION_CLOSED_UNDELIVERED
  and their senders are told. --now restores the immediate close (nothing after it is
  generated). --drain-timeout, --no-drain and --fail-on-undelivered apply only to an
  immediate close.
`,
    );
  addSessionIdentityOptions(closeCommand);
  addSeatSelectorOption(closeCommand);
  closeCommand.action(async function (
    this: Command,
    name: string | undefined,
    flags: SessionsCloseFlags,
  ) {
    await handleSessionsClose(explicitAgentName, name, flags, this, config);
  });

  sessionsCommand
    .command("copy")
    .option("--record-id <uuid>", "Use this local destination record UUID")
    .alias("fork")
    .description("Copy/fork a session with the source agent type")
    .requiredOption(
      "--from <id>",
      "Source session id (acpx record id, ACP session id, or unique suffix)",
      (value: string) => parseNonEmptyValue("Source session id", value),
    )
    .option(
      "--at-index <n>",
      "Truncate the copy at acpx message index N (omit = full copy)",
      parseForkAtIndex,
    )
    .option(
      "--at-log-index <n>",
      "Keep the first N entries of the source's FULL history, counted from messages_log.base_index (exclusive with --at-index)",
      parseForkAtLogIndex,
    )
    .option(
      "--expect-entry <fingerprint>",
      "With --at-log-index: refuse (FORK_CUT_MOVED, no record created) unless entry N-1 is user:<id> / agent:<sha1 of its raw log line>",
      parseExpectEntry,
    )
    .option("-s, --name <name>", "Name for the copy's new SEAT (display only)", parseSessionName)
    .option(
      "--parent-seat <seat>",
      "The parent as a SEAT (seat id or ?seat= URL) — the primary form: records that seat's ACTIVE holder as parent, and the seat beside it. An unknown, closed or vacant seat is refused. --parent-session-url / --parent-id remain the deliberate session forms.",
      (value: string) => parseNonEmptyValue("Parent seat", value),
    )
    .option(
      "--parent-session-url <url>",
      "Record the spawning session's acpx-ui URL as parent (?session=<id>, or ?seat=<id> for that seat's ACTIVE holder; falls back to ACPX_SESSION_URL env only when no parent flag is given). Roots the copy/fork under its spawner in addition to its fork origin.",
      (value: string) => parseNonEmptyValue("Parent session URL", value),
    )
    .option(
      "--parent-id <uuid>",
      "Record the spawning session's acpxRecordId as parent_session_id (falls back to ACPX_SESSION_URL env). Use --parent-session-url for the URL form.",
      (value: string) => parseNonEmptyValue("Parent session id", value),
    )
    .option(
      "--metadata <key=value>",
      "Set a metadata entry on the copied session (repeatable)",
      parseMetadataEntry,
    )
    .option(
      "--brick <ref>",
      "Link the copied session to a brick (full uuid, uuid8, slug, or slug__uuid8; non-uuid refs resolve via the brick CLI). Links the session's SEAT — the seat's brick_id decides the session's brick, the record keeps only a cache of it; reaches the agent as $ACPX_BRICK / $ACPX_BRICK_PATH.",
      (value: string) => parseNonEmptyValue("Brick ref", value),
    )
    .option("--no-brick", "Do not link, and do not inherit the spawning session's brick.")
    .option(
      "--os <default|path>",
      "The session's Operating System: `default` (follows this box) or an OS root under /workspace/ " +
        "or /opt/atrium-os/ (a directory holding agents.md). Without it: a successor, fork or " +
        "by-the-way takes its source's; a child its parent's; otherwise $ATRIUM_OS, else default.",
      // NOT parseNonEmptyValue: `--os ""` means default (§1.4 rule 1); validateOsChoice decides.
      (value: string) => value,
    )
    .option("--ephemeral", "Mark the copy as a by-the-way ephemeral side-thread")
    .option(
      "--prompt <text>",
      "Prompt to enqueue into the copied session immediately after creation (non-blocking)",
      (value: string) => parseNonEmptyValue("Prompt", value),
    )
    .option(
      "--prompt-file <path>",
      "Read prompt handoff from file path (use - for stdin) and enqueue it after creation " +
        "(non-blocking). A relative path resolves against the directory you run acpx in, not --cwd",
      (value: string) => parseNonEmptyValue("Prompt file", value),
    )
    // No argParser: an empty text is refused by the handler (exit 2, a JSON error), like --prompt on `sessions new`.
    .option(
      "--compact <keep>",
      "Shrink the fork's copied memory once, right after its first turn: that turn runs with the full memory, " +
        "then the fork is compacted and keeps what <keep> says (and that it is a fork); what <keep> does not name " +
        "is lost, so name every topic the fork will need. It costs one extra model " +
        "call and pays off only if the fork goes on for several turns. A first turn that fails or is stopped does " +
        "not count; the next one that ends normally does. Claude only; refused for Codex and Pi, with --sleeping, " +
        "and on --ephemeral without a prompt. At most 64 KiB",
    )
    .option(
      "--compact-file <path>",
      "Like --compact, with the text read from a file (use - for stdin). A relative path resolves against the " +
        "directory you run acpx in, not --cwd. In a shell of the control pod only - works: --compact-file - < <file>",
    )
    // UMQ K7 (CONCEPTION §6.1) — hidden: atrium's automated starts only (ACPX_ADMISSION_CLASS=automation).
    .addOption(new Option("--sleeping").hideHelp())
    // C6.2 — hidden: atrium's pass-through creates (at most once; needs --record-id).
    .addOption(
      new Option("--created-by-call <uuid>")
        .hideHelp()
        .argParser((value: string) => parseCreatedByCall(value)),
    )
    .action(async function (this: Command, flags: SessionsCopyFlags) {
      await handleSessionsCopy(explicitAgentName, flags, this, config);
    });

  // brick://16712ece — the CLI-reachable inverse of `sessions close`. Registered
  // beside `recover` on purpose: they read as synonyms and are not. `recover`
  // kills a wedged queue owner and leaves `closed` untouched; `reopen` flips the
  // lifecycle bit and spawns nothing.
  sessionsCommand
    .command("reopen")
    .description(
      "Reopen a CLOSED session so prompts are accepted again (the inverse of `sessions close`; the next prompt cold-respawns its owner). Idempotent — an already-open session exits 0 with reopened=false. NOT `sessions recover`, which restarts a wedged owner and leaves the session closed.",
    )
    .argument(
      "<id>",
      "Session id (acpx record id, ACP session id, or unique suffix)",
      (value: string) => parseNonEmptyValue("Session id", value),
    )
    .action(async function (this: Command, id: string) {
      await handleSessionsReopen(explicitAgentName, id, this, config);
    });

  sessionsCommand
    .command("recover")
    .description(
      "Force-restart a wedged session: SIGKILL its queue-owner process group and clear the lease so the next prompt cold-respawns a fresh owner; also kills the session's background tasks. Idempotent (no owner = success).",
    )
    .argument(
      "<id>",
      "Session id (acpx record id, ACP session id, or unique suffix)",
      (value: string) => parseNonEmptyValue("Session id", value),
    )
    .action(async function (this: Command, id: string) {
      await handleSessionsRecover(explicitAgentName, id, this, config);
    });

  sessionsCommand
    .command("owner-status")
    .description(
      "Print read-only queue-owner state as JSON. Use --all for a bounded scan of open local sessions.",
    )
    .argument(
      "[id]",
      "Session id (acpx record id, ACP session id, or unique suffix). Omit only with --all.",
      (value: string) => parseNonEmptyValue("Session id", value),
    )
    .option("--all", "Scan all open local sessions. Read-only; does not recover leases.")
    .option(
      "--descendants-of <id>",
      "Scan transitive local descendants of a parent/root session. Read-only; does not recover leases.",
      (value: string) => parseNonEmptyValue("Parent session id", value),
    )
    .action(async function (
      this: Command,
      id: string | undefined,
      flags: SessionsOwnerStatusFlags,
    ) {
      await handleSessionsOwnerStatus(id, flags);
    });

  const showCommand = sessionsCommand
    .command("show")
    .description("Show session metadata (addressed by --session-id)")
    .argument("[name]", "REFUSED — sessions are addressed by --session-id", parseSessionName);
  addSessionIdentityOptions(showCommand);
  showCommand.action(async function (this: Command, name: string | undefined, flags: StatusFlags) {
    await handleSessionsShow(explicitAgentName, name, flags, this, config);
  });

  const setMetadataCommand = sessionsCommand
    .command("set-metadata")
    .description(
      "Set/update a metadata entry on a session in place (e.g. brick) — no agent connection. An env-projected key reaches the agent on its next prompt/exec turn, not the in-flight one",
    )
    .argument("<key>", "Metadata key", (value: string) => parseNonEmptyValue("Metadata key", value))
    .argument("<value>", "Metadata value", (value: string) =>
      parseNonEmptyValue("Metadata value", value),
    );
  addSessionNameOption(setMetadataCommand);
  setMetadataCommand.option(
    "--reassign",
    "For the brick key: allow moving a session whose seat is ALREADY on a different brick. " +
      "Without it that is refused (SEAT_BRICK_REASSIGN_REQUIRED) and nothing is written",
  );
  setMetadataCommand.action(async function (
    this: Command,
    key: string,
    value: string,
    flags: StatusFlags & { reassign?: boolean },
  ) {
    await handleSessionsSetMetadata(explicitAgentName, key, value, flags, this, config);
  });

  sessionsCommand
    .command("set-os")
    .description(
      "Set a session's Operating System in place — `default` (follows this box) or an OS root under " +
        "/workspace/ or /opt/atrium-os/. No agent connection, no restart: it takes effect at the " +
        "session's next agent start (codex keeps the primer it was created with)",
    )
    .argument(
      "<session>",
      "acpx record id, ACP session id, unique suffix, or acpx-ui ?session= URL (never a name)",
      (value: string) => parseNonEmptyValue("Session", value),
    )
    // `""` reads as default, like `--os ""` (§1.4 rule 1): validateOsChoice decides, not the parser.
    .argument("<choice>", "`default` (or empty) or an OS root path")
    .option("--dry-run", "Validate and show the change; write nothing")
    .action(async function (
      this: Command,
      session: string,
      choice: string,
      flags: { dryRun?: boolean },
    ) {
      await handleSessionsSetOs(session, choice, flags, this, config);
    });

  sessionsCommand
    .command("set-parent")
    .description(
      "Change which session is recorded as a session's parent — one session via --session-id, or EVERY open direct child of a session via --children-of (the agent-handover form) — or clear one session's parent with --no-parent. Moves the session graph only.",
    )
    // ⚠️ NONE of the four id/url options gets `parseNonEmptyValue`, and that is
    // deliberate: an EMPTY value must reach the handler so it can refuse BY NAME
    // (`PARENT_DETACH_UNSUPPORTED` for `--parent-id ''`) instead of dying in the
    // option parser with a generic "must not be empty" that says nothing about why
    // detaching is unsupported.
    .option(
      "--session-id <id>",
      "Re-parent this ONE session (acpx record id, ACP session id, or unique suffix)",
    )
    .option(
      "--children-of <id>",
      "Re-parent every OPEN DIRECT child of this session. Must resolve locally — a typo refuses rather than matching zero children. Never moves closed children, Task-tool subagents or by-the-way side-threads (reported as skipped).",
    )
    .option(
      "--parent-seat <seat>",
      "The new parent as a SEAT (seat id or ?seat= URL): that seat's ACTIVE holder. Same-box only.",
    )
    .option("--parent-id <uuid>", "The new parent, by local acpx record id")
    .option(
      "--parent-session-url <url>",
      "The new parent, by full acpx-ui URL (?session=<id> — the form that also accepts a parent on ANOTHER box — or ?seat=<id>, as --parent-seat)",
    )
    .option(
      "--no-parent",
      "CLEAR the parent of the ONE session named by --session-id: it becomes top-level (its parent session, parent seat and parent URL are removed from the record and the index). Refused with --children-of and with any --parent-* flag.",
    )
    .option("--dry-run", "Preview the move and write nothing")
    .option("--format <fmt>", "Output format: text, json, quiet", parseOutputFormat)
    .addHelpText(
      "after",
      `
THIS MOVES THE SESSION GRAPH. IT DOES NOT REDIRECT A RUNNING CHILD'S REPORTS.
  The board and \`session-tree.sh --descendants\` follow immediately. A running
  child's $ACPX_PARENT_SESSION_URL is composed at PROCESS SPAWN TIME and stays
  frozen in its process env until its queue owner respawns — as does the OS primer
  text it was started with. Message each child as well: see the \`agent-handover\`
  skill, section 4.

AN EXPLICITLY SET PARENT OVERRIDES A FORK EDGE.
  A forked session re-parented with this verb renders under its NEW parent, not its
  fork source. Its \`forked_from_session_id\` is left intact, so the fork provenance
  badge still renders. \`--dry-run\` marks such a child \`[fork edge -> spawn]\`.

  ⚠️ THAT HINT IS ADVISORY AND CAN BE WRONG — the MOVE is not. \`wasForkEdge\` /
  \`[fork edge -> spawn]\` is this CLI's own copy of a rule that lives in acpx-ui, so
  it can disagree with the real edge; it has been measured wrong for a BYWAY that
  carries a fork source, reported as not-a-fork while the edge genuinely was one.
  Read it as a courtesy label, never as the graph. If you need the edge itself, ask
  acpx-ui (\`/api/session-tree\`), not this hint.

WARNING: GIVING A PARENT TO A SESSION THAT HAD NONE STRIPS ITS USER-FACING FACET.
  The \`user-facing-via-acpx-ui\` facet is gated \`unless_env="ACPX_PARENT_SESSION_URL"\`,
  so a previously top-level session that acquires a parent loses its ability to hand
  work to Daniel when its owner next respawns. Reported in \`warnings\` at runtime too.

CLEARING A PARENT (--no-parent) MAKES THE SESSION TOP-LEVEL.
  Its user-facing facet comes back when its owner next respawns (the running process
  keeps the old ACPX_PARENT_SESSION_URL until then). A session that was FORKED keeps
  its fork source, and acpx-ui's board and relations views place a fork with no parent
  under that source — the session list shows it top-level. Reported in \`warnings\`.

OTHER THINGS WORTH KNOWING.
  - An EMPTY parent flag (\`--parent-id ''\`) is not a clear and refuses by name
    (PARENT_DETACH_UNSUPPORTED); --no-parent is the clear.
  - A cross-box parent (given by --parent-session-url and absent locally) is NOT
    cycle-checked: the remote graph is unwalkable from here.
  - --children-of is N separate writes, not a transaction. A crash midway leaves some
    moved; the operation is idempotent, so re-running finishes it.
  - --children-of matching zero children is a SUCCESS (exit 0, moved: []). A handover
    from an agent with no live children is a normal outcome.
`,
    )
    .action(async function (this: Command, flags: SessionsSetParentFlags) {
      await handleSessionsSetParent(flags, this, config);
    });

  // THE SUCCESSION VERB (§2.7, brick b64dfbb3). Its placement on the `sessions` surface —
  // one name, no alias — is PINNED in `CONCEPTION.md` §3.6 (amended bullet 2); the
  // reasoning lives there rather than here.
  //
  // ⚠️ RE-EXAMINED AND DELIBERATELY KEPT when B2b made `seats` a MUTATION surface
  // (`seats set-brick` / `rename` / `delete`), which retired the earlier "`seats` is a
  // read surface" argument. Read §3.6 before moving it; do not move it on the strength of
  // the retired one.
  //
  // (Cited rather than restated on purpose: a citation cannot go stale the way a copy
  // can — finding F6 on this same block was exactly a quotation that had rotted while
  // the property it described was fine.)
  sessionsCommand
    .command("activate")
    .description(
      "Make an already-created holder the ACTIVE holder of its seat — the succession write. " +
        "The successor must already have been created INTO the seat (`sessions new --seat`); " +
        "activate never re-seats a session. Retires the current holder WITHOUT closing it: " +
        "closing it is the handover party's own duty, and the command to do so is printed.",
    )
    .argument("<seat>", "The seat, by id (a lowercase UUID)")
    .argument(
      "<successor>",
      "The holder to activate (acpx record id, ACP session id, or unique suffix). Must already belong to this seat.",
    )
    .option("--format <fmt>", "Output format: text, json, quiet", parseOutputFormat)
    .option(
      "--no-notify",
      "Do not deliver the activation notice to the successor; print it for you to paste instead",
    )
    .addHelpText(
      "after",
      `
🛑 CLOSING THE PREDECESSOR IS YOUR DUTY, NOT THIS VERB'S.
  Retirement is not a close: the retired holder keeps \`closed: false\` so its old
  address still RESOLVES and a sender addressing it can be WARNED rather than getting
  a bare closed error. That makes "retired but open" a TRANSITIONAL state — this
  command prints the exact \`sessions close\` to run, and nobody else will run it.

The two steps of a handover, in order:
  1. acpx sessions new --seat <seat>            # create the successor, prepared, no ordinal
  2. acpx sessions activate <seat> <new>        # retire the old holder, point the seat, draw the ordinal
  3. acpx sessions close --session-id <old>     # YOUR duty — printed by step 2; from inside
                                                #   <old> it closes when that turn ends

Two concurrent activations on one seat are safe: both read the seat row fresh under a
lock, exactly one wins, and the loser refuses rather than overwriting. The ordinal is a
DISPLAY LABEL and never a key — nothing resolves a holder by it.
`,
    )
    .action(async function (this: Command, seat: string, successor: string) {
      await handleSessionsActivate(seat, successor, this, config);
    });

  // Brick f74abb05 (Daniel, 7f61daf9 DECISION.md item F) — one command for the agent at its
  // context alarm: `new --from <self>` + `activate` + one handover turn pointing at the brief.
  sessionsCommand
    .command("handover")
    .description(
      "Hand your seat to a successor: create it in your seat with your exact settings, activate " +
        "it and prompt it with a standard prompt pointing at your brief. Never forks; does not close you.",
    )
    .requiredOption(
      "--brief <file>",
      "The handover brief the successor reads first (keep it under 20 KB)",
    )
    .option(
      "--session-id <id>",
      "The session handing over (default: your own, from $ACPX_SESSION_URL)",
      (value: string) => parseNonEmptyValue("Session id", value),
    )
    .option("--format <fmt>", "Output format: text, json, quiet", parseOutputFormat)
    .action(async function (this: Command, flags: { brief: string; sessionId?: string }) {
      await handleSessionsHandover(explicitAgentName, flags, this, config);
    });

  const historyCommand = sessionsCommand
    .command("history")
    .description("Show recent session history entries")
    .argument("[name]", "REFUSED — sessions are addressed by --session-id", parseSessionName)
    .option(
      "--limit <count>",
      `Maximum number of entries to show (default: ${DEFAULT_HISTORY_LIMIT})`,
      parseHistoryLimit,
      DEFAULT_HISTORY_LIMIT,
    );
  addSessionIdentityOptions(historyCommand);
  historyCommand.action(async function (
    this: Command,
    name: string | undefined,
    flags: SessionsHistoryFlags,
  ) {
    await handleSessionsHistory(explicitAgentName, name, flags, this, config);
  });

  const readCommand = sessionsCommand
    .command("read")
    .description("Read full session history")
    .argument("[name]", "REFUSED — sessions are addressed by --session-id", parseSessionName)
    .option(
      "--tail <count>",
      "Show only the last N entries instead of all history",
      parseHistoryLimit,
    );
  addSessionIdentityOptions(readCommand);
  readCommand.action(async function (
    this: Command,
    name: string | undefined,
    flags: { tail?: number } & StatusFlags,
  ) {
    await handleSessionsHistory(
      explicitAgentName,
      name,
      {
        limit: flags.tail ?? 0,
        session: flags.session,
        sessionId: flags.sessionId,
        sessionUrl: flags.sessionUrl,
      },
      this,
      config,
    );
  });

  const exportCommand = sessionsCommand
    .command("export")
    .description("Export a portable session archive")
    .argument("[name]", "REFUSED — sessions are addressed by --session-id", parseSessionName)
    .requiredOption("--output <path>", "Output archive path", (value: string) =>
      parseNonEmptyValue("Output path", value),
    );
  addSessionIdentityOptions(exportCommand);
  exportCommand.action(async function (
    this: Command,
    name: string | undefined,
    flags: SessionsExportFlags,
  ) {
    await handleSessionsExport(explicitAgentName, name, flags, this, config);
  });

  sessionsCommand
    .command("import")
    .description("Import a portable session archive")
    .argument("<archive-path>", "Archive path", (value: string) =>
      parseNonEmptyValue("Archive path", value),
    )
    .addOption(
      new LocalAttributeOption(
        "--cwd <cwd>",
        "Imported session cwd (inert where the session root applies: imports start there)",
        "destinationCwd",
      ).argParser((value: string) => parseNonEmptyValue("Imported session cwd", value)),
    )
    .option(
      "--record-id <uuid>",
      "Use this local record UUID for the imported session",
      (value: string) => parseCreatedByCall(value),
    )
    // C6.2 — hidden: atrium's pass-through creates (at most once; needs --record-id).
    .addOption(
      new Option("--created-by-call <uuid>")
        .hideHelp()
        .argParser((value: string) => parseCreatedByCall(value)),
    )
    .action(async function (this: Command, archivePath: string, flags: SessionsImportFlags) {
      await handleSessionsImport(explicitAgentName, archivePath, flags, this, config);
    });

  sessionsCommand
    .command("prune")
    .description(
      "Delete closed sessions: removes each session's record AND its messages sidecar (after which its transcript cannot be rebuilt). Requires a scope — session ids, --cwd, --whole-box, --older-than or --before — unless --dry-run. Template blueprints are skipped.",
    )
    .argument(
      "[ids...]",
      "Session ids to prune (acpx record id, ACP session id, or unique suffix). All must resolve to closed sessions or nothing is deleted.",
    )
    .option("--dry-run", "Preview what would be pruned without deleting anything (needs no scope)")
    .option("--cwd", "Prune closed sessions whose cwd is the current directory")
    .option(
      "--whole-box",
      "Prune EVERY closed session for this agent on this box (the box-wide sweep; cannot be combined with ids or --cwd)",
    )
    .option("--before <date>", "Prune sessions closed before this date", parsePruneBeforeDate)
    .option("--older-than <days>", "Prune sessions closed more than N days ago", parseDaysOlderThan)
    // ⚠️ DECLARATION ORDER IS LOAD-BEARING. `--no-include-history` MUST be
    // registered FIRST, and no type check catches it if you swap them.
    //
    // Measured against the pinned Commander 14.0.3
    // (brick 401a6216 conception/evidence/commander-probe.txt):
    //
    //   declared                          bare        --include-history  --no-include-history
    //   --include-history then --no-...    {} (!!)     true               false
    //   only --no-include-history          true        ERROR unknown      false
    //   --no-... then --include-history    true        true               false
    //
    // Only the third gives all three required behaviours. The natural order —
    // affirmative first — leaves the default UNDEFINED, which a core reading
    // `=== true` silently treats as "keep stranding": the flip would look
    // shipped and do nothing.
    //
    // ⚠️ THIS ORDER AND `!== false` IN THE HANDLER ARE **REDUNDANT, NOT
    // COMPLEMENTARY**. The conception (§4.2.1) called them "belt and braces,
    // both required"; that is FALSE and the correction is measured, not argued.
    // Mutating each alone and running the whole behavioural suite:
    //
    //   swap these two .option() calls          -> 0 behavioural reds
    //   handler `!== false` becomes `=== true`  -> 0 reds
    //   BOTH mutated together                   -> 6 reds (T-F1 and others)
    //
    // Because: swapped + `!== false` parses `undefined`, and
    // `undefined !== false` is true, so streams still get deleted. Correct order
    // + `=== true` parses `true`, and `true === true`, so streams still get
    // deleted. Only swapped + `=== true` gives `undefined === true` -> false ->
    // SILENT STRANDING, with no test to catch it.
    //
    // So EITHER ONE ALONE YIELDS CORRECT BEHAVIOUR, and **no behavioural test
    // can catch a swap here while the handler reads `!== false`**. Do not remove
    // this order believing the handler covers you, and do not remove the
    // handler's `!== false` believing this order covers you — each is true only
    // while the other stands. Removing both strands every stream silently.
    // The only pin that exists is at the PARSE layer: the test "rider 2: a bare
    // prune parses includeHistory as true, not undefined"
    // (test/deletion-manifest.test.ts), which is what reds if these two are
    // swapped. A source-text check for the order was considered and rejected —
    // a convention check is not a control.
    .option(
      "--no-include-history",
      "Keep each session's event stream files (.stream.*) and its timestamp sidecar. They are then unreachable: prune selects off the record index, so once the record is gone no later prune can reclaim them.",
    )
    .option(
      "--include-history",
      "Also delete event stream files (.stream.*). This is the default; the flag is accepted so existing invocations keep working.",
    )
    .option(
      "--include-templates",
      "Also delete template blueprints (breaks every session spawned from their slug)",
    )
    .action(async function (this: Command, ids: string[], flags: SessionsPruneFlags) {
      await handleSessionsPrune(explicitAgentName, ids, flags, this, config);
    });
}

export function registerSharedAgentSubcommands(
  parent: Command,
  explicitAgentName: string | undefined,
  config: ResolvedAcpxConfig,
  descriptions: SharedSubcommandDescriptions,
): void {
  const promptCommand = parent
    .command("prompt")
    .description(descriptions.prompt)
    .argument("[prompt...]", "Prompt text")
    .showHelpAfterError();
  addSessionOption(promptCommand);
  addSeatSelectorOption(promptCommand);
  addPromptInputOption(promptCommand);
  promptCommand.option(
    "--message-id <uuid>",
    "External prompt message identity to forward through ACP",
    parseMessageId,
  );
  // UMQ K3 — atrium's one call for N waiting messages (CONTRACTS §1.1); not taught to agents.
  promptCommand.addOption(
    new Option(
      "--batch-file <path>",
      "Deliver a batch file v1 as ONE submission (use - for stdin); requires --no-wait",
    ).hideHelp(),
  );
  promptCommand.action(async function (this: Command, promptParts: string[], flags: PromptFlags) {
    await handlePrompt(explicitAgentName, promptParts, flags, this, config);
  });

  const execCommand = parent
    .command("exec")
    .description(descriptions.exec)
    .argument("[prompt...]", "Prompt text")
    .showHelpAfterError();
  addPromptInputOption(execCommand);
  execCommand.action(async function (this: Command, promptParts: string[], flags) {
    await handleExec(explicitAgentName, promptParts, flags, this, config);
  });

  const cancelCommand = parent.command("cancel").description(descriptions.cancel);
  addSessionNameOption(cancelCommand);
  addSeatSelectorOption(cancelCommand);
  cancelCommand.action(async function (this: Command, flags: StatusFlags) {
    await handleCancel(explicitAgentName, flags, this, config);
  });

  const setModeCommand = parent
    .command("set-mode")
    .description(descriptions.setMode)
    .argument("<mode>", "Mode id", (value: string) => parseNonEmptyValue("Mode", value))
    .addHelpText("after", SET_MODE_HELP_AFTER);
  addSessionNameOption(setModeCommand);
  setModeCommand.action(async function (this: Command, modeId: string, flags: StatusFlags) {
    await handleSetMode(explicitAgentName, modeId, flags, this, config);
  });

  const setConfigCommand = parent
    .command("set")
    .description(descriptions.setConfig)
    .argument("<key>", "Config option id", (value: string) =>
      parseNonEmptyValue("Config option key", value),
    )
    .argument("<value>", "Config option value", (value: string) =>
      parseNonEmptyValue("Config option value", value),
    );
  addSessionNameOption(setConfigCommand);
  // brick 7312b7d5 K2 — the gated settings (outputStyle, subscription, profile, a model on another
  // provider route) refuse while the session has live background tasks, unless one of these is given.
  setConfigCommand
    .addOption(
      new Option(
        "--kill-background-tasks",
        "Change it now even though the session has live background tasks (Monitor, background " +
          "Bash, background Agent) that the change ends: they are ended, and reported.",
      ).conflicts("whenTasksEnd"),
    )
    .addOption(
      new Option(
        "--when-tasks-end",
        "set outputStyle only: write it now and apply it at the first turn after the session's " +
          "live background tasks have ended.",
      ).conflicts("killBackgroundTasks"),
    );
  setConfigCommand.action(async function (
    this: Command,
    key: string,
    value: string,
    flags: SetConfigFlags,
  ) {
    await handleSetConfigOption(explicitAgentName, key, value, flags, this, config);
  });

  // brick://874fee67 §4.2 #40 — enumeration for acpx-ui's create dialog, where
  // no session exists yet. Read-only: it opens a transient ACP session, reads the
  // adapter's advertised style list from the initialize handshake, and closes.
  // No prompt, no tokens, no record written.
  const outputStylesCommand = parent
    .command("output-styles")
    .description(descriptions.outputStyles);
  addSessionNameOption(outputStylesCommand);
  outputStylesCommand.action(async function (this: Command, flags: StatusFlags) {
    await handleListOutputStyles(explicitAgentName, flags, this, config);
  });

  // brick 574b137e — the adapter's advertised model catalogue, read through the
  // same transient session as `output-styles`: no prompt, no record written.
  parent
    .command("model-catalogue")
    .description(descriptions.modelCatalogue)
    .action(async function (this: Command) {
      await handleModelCatalogue(explicitAgentName, this, config);
    });

  registerStatusCommand(parent, explicitAgentName, config, descriptions.status);
}

// brick 7312b7d5 — what a `set` does to the session's live background tasks (K1/K2).
const SET_LIVE_TASKS_NOTE =
  "While the session has live background tasks (Monitor, background Bash, background Agent), " +
  "`model` and `effort` change without ending them; `outputStyle`, `subscription`, `profile` and a " +
  "`model` on another provider route need a new agent process, so they are refused (exit 7) unless " +
  "--kill-background-tasks or, for `outputStyle`, --when-tasks-end is given";

export function registerAgentCommand(
  program: Command,
  agentName: string,
  config: ResolvedAcpxConfig,
): void {
  const agentCommand = program
    .command(agentName)
    .description(`Use ${agentName} agent`)
    .argument("[prompt...]", "Prompt text")
    .enablePositionalOptions()
    .passThroughOptions()
    .showHelpAfterError();

  addSessionOption(agentCommand);
  addPromptInputOption(agentCommand);
  agentCommand.action(async function (this: Command, promptParts: string[], flags: PromptFlags) {
    await handlePrompt(agentName, promptParts, flags, this, config);
  });

  registerSharedAgentSubcommands(agentCommand, agentName, config, {
    prompt: "Prompt using persistent session",
    exec: "One-shot prompt without saved session",
    cancel: "Cooperatively cancel current in-flight prompt",
    setMode: "Set session mode",
    setConfig:
      "Set session config option (special keys: `model`, `subscription` <id> — switch the Claude subscription in place; `profile` <id> — move the session to a different credential profile, SDK sub1↔sub2; `outputStyle` <name> — set the Claude Code output style. `outputStyle`, `model` and `effort`|`reasoning_effort` are accepted even mid-turn (an agent may set its own) and bound when the turn ends; other options and modes are not deferred to the next turn). " +
      SET_LIVE_TASKS_NOTE,
    outputStyles:
      "List the output styles this agent offers (pass --session-id to read a session's own advertised list instead of opening a transient one)",
    modelCatalogue:
      "Print the model catalogue this agent's adapter advertises (transient session; writes no session record)",
    status: "Show local status of current session agent process",
  });

  registerSessionsCommand(agentCommand, agentName, config);
  registerSubscriptionsCommand(agentCommand, config);
  registerProfilesCommand(agentCommand, config);
}

export function registerFlowCommand(program: Command, config: ResolvedAcpxConfig): void {
  const flowCommand = program
    .command("flow")
    .description("Run multi-step ACP workflows from flow files");

  flowCommand
    .command("run")
    .description("Run a flow file")
    .argument("<file>", "Flow module path")
    .option("--input-json <json>", "Flow input as JSON")
    .option("--input-file <path>", "Read flow input JSON from file")
    .option(
      "--default-agent <name>",
      "Default agent profile for ACP nodes without profile",
      (value: string) => parseNonEmptyValue("Default agent", value),
    )
    .action(async function (this: Command, file: string, flags: FlowRunFlags) {
      const { handleFlowRun } = await import("../flows/cli.js");
      await handleFlowRun(file, flags, this, config);
    });
}

export function registerDefaultCommands(program: Command, config: ResolvedAcpxConfig): void {
  registerSharedAgentSubcommands(program, undefined, config, {
    prompt: `Prompt using ${config.defaultAgent} by default`,
    exec: `One-shot prompt using ${config.defaultAgent} by default`,
    cancel: `Cancel active prompt for ${config.defaultAgent} by default`,
    setMode: `Set session mode for ${config.defaultAgent} by default`,
    setConfig: `Set session config option for ${config.defaultAgent} by default (special keys: \`model\`, \`subscription\` <id>, \`profile\` <id> — move the session's credential, SDK sub1↔sub2; \`outputStyle\` <name>). ${SET_LIVE_TASKS_NOTE}`,
    outputStyles: `List the output styles ${config.defaultAgent} offers`,
    modelCatalogue: `Print the model catalogue ${config.defaultAgent}'s adapter advertises`,
    status: `Show local status for ${config.defaultAgent} by default`,
  });

  registerSessionsCommand(program, undefined, config);
  // ⚠️ EXACTLY ONE CALL, AND THE MERGE PRODUCED TWO. B2b and B10 each added their
  // own; git folded the identical import into one but kept both calls, which is
  // valid TypeScript and so invisible to typecheck. Commander 14 does catch it —
  // measured: `cannot add command 'seats' as already have command 'seats'`, thrown
  // at CLI setup, breaking EVERY `acpx` invocation rather than just `acpx seats`.
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS`. Registered top-level
  // only — the seat store is one agent-agnostic file, so `acpx claude seats …`
  // would be meaningless.
  registerSeatsCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"context"`, brick 4f3fa88c).
  registerContextCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"agent-folders"`) — same commit, or the
  // token is absorbed as an agent name (C7, brick 09197f03).
  registerAgentFoldersCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"transcripts"`, brick 81433524).
  registerTranscriptsCommand(program, config);
  registerSubscriptionsCommand(program, config);
  registerProfilesCommand(program, config);
  registerAgentsCommand(program, config);
  registerModelsCommand(program, config);
  registerProvidersCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"capacity"`, brick afdb5784).
  registerCapacityCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"people"`, brick b0968426).
  registerPeopleCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"governor"`, brick 5d7a23b6).
  registerGovernorCommand(program, config);
  // ⚠️ SECOND HALF IN `src/cli-core.ts`'s `TOP_LEVEL_VERBS` (`"box"`, A-17, brick f2fde405).
  registerBoxCommand(program, config);
  registerConfigCommand(program, config);
  registerFlowCommand(program, config);
}
