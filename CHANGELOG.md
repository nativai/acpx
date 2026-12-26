# Changelog

<!-- markdownlint-disable MD024 -->

Repo: https://github.com/openclaw/acpx

## Unreleased

### Changes

- CLI/sessions: `sessions copy --compact <keep>` / `--compact-file <path>` — a
  fork that shrinks its copied memory once, directly after its first turn. The
  fork's own queue owner runs `/compact` between two turns
  (`acpx.fork_compaction` on the record, removed before the compaction starts,
  so at most once); a first turn that failed or was stopped does not count. The
  answer carries `compactPlanned: "after-first-turn"`. Claude only
  (`supportsSessionCompact` in `acpx agents show`); refused for every other
  agent, with `--sleeping`, and on `--ephemeral` without a prompt. Off by
  default. (brick 5d9051df)
- Seats/identity: **the name lives on the SEAT only** (D-NAME-HARD-MIGRATION, brick
  15f4ad42). The session record has no `name` — no type field, no writer, no
  parse — and `ACPX_SESSION_NAME` and every display derive from the seat's name
  (a seat-less record shows its uuid8). `acpx seats backfill` gains the strip
  step: a seat that has no name takes its record's, a seat whose name differs
  keeps it (counted and listed by id), the field is deleted per record (rollback
  copy kept) and the index is re-projected; an unparseable record's name is left
  in place and listed. The index entry's `name` is PROJECTED from the seat (on every
  index write and on every seat-name change: rename, mint, backfill); a seat-less entry
  carries none. The brick outbox projects the seat's name and no longer
  writes one back onto the record; `templates migrate-slugs` derives no slug
  from a name any more.
- Pi provisioning: acpx-spawned pi sessions now **see the box's deployed pi
  extensions**. Until now, acpx re-pointed `PI_CODING_AGENT_DIR` to a per-session
  dir whose `settings.json` is the only global settings file the session reads
  — so a box deploy under `~/.pi/agent/extensions/` (or `settings.json`
  `extensions: []`) was silently invisible to every acpx session while working
  for every direct `pi` run. `writePiConfigDir` now seeds the session's
  `extensions/` from the box-level source as a spawn-time snapshot (copy, not
  symlink): source is the received `PI_CODING_AGENT_DIR` (a nested spawn
  inherits its parent's view) or `<HOME>/.pi/agent`; the grammar mirrored is
  pi's own discovery (top-level `*.ts`/`*.js`, subdirs with an `index.ts`/
  `index.js` or a `package.json` with a `pi` field); a missing source dir is a
  silent no-op; per-entry failures warn on stderr and never fail provisioning;
  `ACPX_PI_EXTENSIONS_SEED=off` disables the channel. (brick af6907f4)
- CLI/sessions: new `acpx sessions reopen <id>` verb — the lifecycle inverse
  of `sessions close`. Until now nothing in the CLI reopened a closed session:
  `sessions recover` force-restarts a wedged queue owner and leaves `closed`
  untouched (returning `{"ownerFound":false,"state":"no_owner"}` at exit 0 on a
  closed session), and `sessions ensure` created a fresh empty one — so the only
  routes were acpx-ui's Reopen button or a message delivered with `--reopen`,
  neither reachable from the shell that printed the refusal. `reopen` is
  idempotent (an already-open session exits 0 with `reopened: false`), spawns
  nothing (the next prompt cold-respawns the owner) and does not cascade to
  subagents. It uses the privileged lifecycle write, because the ordinary
  daemon write read-preserves `closed`/`closed_at` from disk and would have
  reported success while leaving the record closed.
- CLI/sessions: `sessions ensure` no longer creates over a **closed** same-scope
  session in silence. The directory walk skips closed entries, so a closed
  session was invisible and `ensure` fell through to create at exit 0 with no
  signal — an operator meaning to recover landed in a fresh empty session with
  the history abandoned. It still creates (recurring automation legitimately
  ensures a fixed name whose previous record is closed and needs a new session
  each run), but now reports it: a warning on **stderr** — never stdout, so
  `--format json` consumers keep parsing — naming what happened, that the
  history is not carried over, and how to revive the old session instead; plus
  an additive `createdBecauseClosed: { count, nearestRecordId, nearestName }`
  key in the JSON result for scripted callers.
- CLI/errors: the `SESSION_CLOSED` refusal stopped telling the truth. It
  promised that delivering a message to the session URL would
  "reopen-and-deliver", a behaviour that had been removed — a plain delivery to
  a closed session is rejected `409 SESSION_CLOSED` and reopening requires
  `--reopen`, which the text never mentioned. It now names only routes that
  exist (`acpx sessions reopen`, the acpx-ui Reopen button, `send-message.sh
--reopen`) and states the 409. The text is asserted directly, and every
  `acpx sessions <verb>` it names is checked against the CLI's own
  `sessions --help`, so the CLI and its error text cannot drift apart again.
- CLI/subscriptions: new `acpx subscriptions remove <id>` (alias `rm`) verb,
  beside `lock`/`unlock`, for retiring a cancelled or dead account without
  hand-editing `registry.json`. Removes any profile kind — including a
  `claude-home` bridge, which the subscription-only `list` view never showed —
  via a whole-file read-modify-write that preserves every sibling entry, its
  lock metadata, and `quarantined`, with a compare-and-swap that aborts rather
  than clobber a concurrent registry write. Refuses by default to strand state:
  removing the registry `default` requires `--set-default <id>` or
  `--clear-default`, and removing a profile that open sessions are still pinned
  to requires `--reassign <id>` (re-pins them) or `--force`. `--purge` also
  deletes the profile's credential dir, but only strictly beneath
  `~/.acpx/subscriptions`. `--dry-run` reports the impact and writes nothing.
- Agents: register the `claude-pty` bridge agent (independent-claude-acp) with
  the `ACPX_CLAUDE_PTY_ACP_COMMAND` override seam.
- Profiles: new `authMode: "claude-home"` profile kind (`homePath`, optional
  `accountEmail`) selecting an interactive Claude HOME via the bridge's
  `INDEPENDENT_CLAUDE_HOME_MAP` env + `independent-claude-acp/home` session
  `_meta` selector, re-resolved from the session record on every spawn.
  Incompatible agent/profile combinations fail fast at spawn; claude-home
  sessions skip subscription configDir resolution and subscription failover.
- CLI/sessions: raise the default queue-owner idle TTL from 5 minutes to 90
  minutes while preserving `--ttl 0` as keep-alive forever.
- CLI/sessions: let existing-session commands resolve one exact explicit name
  across cwd boundaries after their existing local lookup misses, while
  preserving scoped creation and failing closed on name collisions.

- Usage: persist vendor-neutral request units from `_meta.acpxUsage.unit`, including
  the observed model and informational reasoning count, with legacy Pi fallback.
  Unknown prices remain null and reasoning is not charged twice.
- CLI/subscriptions: add account-scoped automatic weekly ceilings with
  `subscriptions ceiling show|set|set-default|clear|clear-default`. Explicit
  registry policy enforces a hard automatic turn boundary (switch or typed
  `automation-capacity-reserved` before provider submission), while absent and
  legacy-environment policy retains the previous soft 0.90 behavior. Usage JSON
  now exposes vendor availability, automation eligibility, the effective ceiling,
  reason, provenance, and telemetry freshness.
- Models: Claude model names now come from the adapter itself. Every
  `claude-subscription` row in `acpx models` is named with the label the
  bundled Claude Code binary advertises for that alias, probed once per
  deployed adapter build on a transient session (no prompt, no tokens, no
  record), cached in `~/.acpx/claude-advertisement.json`, and cited per row
  (`advertisedBy`) and in the footer; the envelope's `claudeAdvertisement`
  reports `fresh` / `stale` / `none`. The hardcoded, version-bearing names are
  gone — with no advertisement the rows read `Default` / `Opus` / `Sonnet` /
  `Haiku` / `Fable`. `acpx models --refresh` also re-probes the adapter. The
  session index gains `resolvedModelLabel` (the session's own advertised label)
  and `servedModel` (what the API last served), and the new
  `acpx sessions reindex` backfills them. A locally generated `<synthetic>`
  transcript entry is no longer recorded as the served model. (brick ebfe4c3c)
- A prompt an agent sends with `prompt`, `sessions new --from-template` or
  `sessions copy` (including the fork notice) is now recorded as one NDJSON
  line in `<state home>/message-ledger/<UTC date>.ndjson` — sender session and
  seat, target session and seat, whether a seat or a session was addressed,
  accepted or refused, and the text — so acpx-ui can show CLI sends in the
  message history. Only callers carrying an agent identity
  (`ACPX_SESSION_URL` with `?session=`, or `ACPX_SESSION_RECORD_ID`) and no
  `--message-id` are recorded. A ledger write failure prints one
  `acpx: message ledger not written: …` line on stderr and changes nothing
  else. (brick c6bab3aa)
- CLI: `sessions new --prompt <text>` and the new `--prompt-file <path>`
  (`-` = stdin) create the session AND enqueue its first turn in one call,
  non-blocking, through the same delivery `prompt --no-wait` uses. The prompt
  is validated before anything is created; the JSON result adds
  `promptQueued` (absent when no first turn was asked for). A session created
  whose first turn could not be enqueued is kept, the exit is non-zero, and
  the result carries `promptQueued: false` + `promptError`. **Behaviour
  change:** `--prompt` without `--from-template` used to be silently ignored;
  it now enqueues a real first turn, and an empty `--prompt ""` is refused
  instead of acting as "no auto-prompt". With `--from-template` both flags
  replace the stored auto-prompt, as `--prompt` always did, now with a stderr
  note. Refused with `--seat`, `--from` and `--no-prompt`. (brick b40a9a5d)
- CLI: `sessions new --no-parent` creates a top-level session — no parent
  session or parent seat is recorded even when `ACPX_SESSION_URL` names a
  caller — while agent, model, effort, credentials and brick still inherit
  from the caller. `sessions new --favorite` creates the seat starred.
  `sessions set-parent --session-id <id> --no-parent` clears a session's
  parent. (brick b40a9a5d)
- CLI: `--prompt-file` refusals on `sessions new` and `sessions copy` name the
  flag and the RESOLVED absolute path (`cannot be read (ENOENT)`, `is empty`)
  instead of `--file` or a raw filesystem error; text output says
  `[acpx] first turn queued (from <path>)`. (brick b40a9a5d)
- CLI: `sessions new --no-parent` (plain, `--from`, `--from-template`) keeps
  the parent it dropped as write-once provenance: `spawned_by_session_id` names
  the caller (under `--from`, the old session's parent), visible in
  `sessions show` and the index entry, never drawn as a hierarchy edge. A later
  `set-parent` does not overwrite it; with no caller it stays absent.
  (brick 5eaf316c)
- CLI: by-the-way side-threads (a human's side conversations, `metadata.byway`)
  are kept out of agents' hands. An agent's `sessions close` on one is refused
  with `BYWAY_CLOSE_REFUSED` (the human closes it in acpx-ui); `set-parent`
  refuses or skips one with `BYWAY_PARENT_IMMUTABLE`; a byway copy no longer
  stamps `session-started` on its inherited brick; `sessions list --local`
  hides them unless `--include-byways`. (brick 6867bbfc)
- Subscriptions: proactive selection is **cache-sticky**. A session whose last
  completed turn on its current subscription ended less than an hour ago (the
  provider's prompt-cache window, recorded as `acpx.last_turn_subscription`)
  is no longer moved to a better-ranked subscription that became available —
  the move would re-write its whole conversation into the new account's cache.
  It moves once the window has passed. Forced moves are unchanged and still
  happen at once inside the window: a locked subscription, an exhausted 5h/7d
  window, the account's weekly-ceiling margin, unusable telemetry, or 5h use at
  70 % or more. Each proactive switch now logs whether it was
  `forced:<reason>` or `optimization`, and a hold logs its own
  `held for prompt cache` line. (brick 6b7f8661)
- Claude transcripts: a subscription switch no longer leaves duplicate transcript
  copies behind. The port copies first and swaps in. The replaced destination is
  deleted when it is a byte-prefix of the new copy, or reduced when it is that copy
  plus Claude Code's exit-metadata block: the block is kept byte-exactly in an
  `<id>.exit-tail-<ISO>.acpx` file beside it. A real divergence still stays as
  `.superseded-*.jsonl`. The queue owner's idle exit does the same for the copy the
  session left in its previous subscription, after the owner's process group is
  empty. A copy with no timestamped entry no longer wins the freshest-copy selection.
  New `acpx transcripts dedup` (dry run unless `--apply --manifest <file>`) cleans up
  copies that already exist. `acpx transcripts restore` rebuilds a reduced copy bit
  for bit. (brick 81433524)
- Claude transcripts: closing a session from outside (`acpx sessions close`, acpx-ui)
  now also removes the copy it left in its previous subscription, as the close's
  last step. It runs once the queue owner, its whole process group and the recorded
  adapter are proven gone and `closed:true` is read back. The rules are the
  idle-exit ones: a byte-prefix is deleted, an exit-block copy is reduced, anything
  else is kept. It skips a copy written in the last 60 s and is bounded to
  2 s / 256 MiB. The close's output is unchanged. A session that closes itself with
  `--now` keeps the copy for `acpx transcripts dedup`. (brick 1e77037f)
- Sessions: **an agent closing its own session keeps its final reply** (brick
  9d34a178). `sessions close` run from inside the session it closes used to
  terminate that session's queue owner on the spot, which killed the agent inside
  its tool call — nothing it would have written afterwards was ever generated. The
  close is now scheduled with the owner and performed when the turn ends (the
  command returns at once: `session_close_scheduled`, `deferred: true`); queued
  messages end `SESSION_CLOSED_UNDELIVERED`, a background task started after the
  request keeps the session open unless `--kill-background-tasks` was given, and an
  owner that dies first leaves the session open. `--now` keeps the immediate close;
  `--after-turn` gives any caller the deferral.

### Breaking

- CLI: a relative `--prompt-file` on `sessions new` and `sessions copy`
  resolves against the directory acpx is run in, no longer against `--cwd`.
  On these verbs `--cwd` is where the NEW session lives, so a same-named file
  in that directory could be sent instead of the caller's brief. Pass an
  absolute path to be explicit. `acpx prompt -f` is unchanged. (brick
  b40a9a5d)

- CLI: remove the agent-facing `acpx usage` and `acpx sessions tree` commands;
  agents should use the deployed acpx wisdom usage and session-tree scripts.

- Seats/CLI: **a session stays on the brick it was assigned to.** `acpx seats set-brick`
  and `acpx sessions set-metadata brick` now refuse to move a seat that is already on a
  DIFFERENT brick (`SEAT_BRICK_REASSIGN_REQUIRED`, exit non-zero, nothing written; the
  `--format json` refusal carries `seatId`, `currentBrickId`, `requestedBrickId`) unless
  `--reassign` is passed, which writes it and reports `reassigned` (JSON `reassigned: true`).
  Linking an unlinked seat, re-setting the same brick and `seats set-brick --unset` are
  unchanged. The `sessions new --seat … --brick` mismatch hint now names `--reassign`.
  (brick a91f8d23)

- Agent Git calls disable fsmonitor and no longer chain repository pre-commit
  hooks. Run project formatters and gates through `workbench-exec` before
  committing; the platform's commit attribution hook is retained.
- Control pods ignore project `.acpxrc.json` files (with a warning), retaining
  control-only global configuration and explicit CLI choices.

- Control pods refuse npx/npm-exec adapter launches from shared working directories;
  check both configured commands and resolved launches. Use an installed
  control-runtime adapter or a workbench instead.

### Fixes

- Runtime/reconnect: recover a never-prompted session whose `session/load` is
  rejected with the structured `independent-claude-acp/load-session/v1` payload
  (e.g. transcript-gone) by falling back to a fresh `session/new`; load
  failures after real turns keep surfacing loudly.
- CLI/sessions: map inherited Claude effort levels to the child model's supported
  range when spawning model-overridden child sessions.
- CLI/sessions: keep Claude effort application from failing child-session
  creation when an adapter advertises stale effort options, including explicit
  `--reasoning-effort xhigh|max` requests.
- CLI: `sessions new --from <id>` no longer makes the new session the
  CALLER's child when the old session has no parent and no seat: the
  `ACPX_SESSION_URL` fallback was closed only for a succession. `--from`
  now takes its parent from the old session or an explicit flag only.
  `sessions new --from-template` also honours `--parent-seat`, which it
  silently dropped. (brick b40a9a5d)

- Agent environment: remove inherited descriptive `CLAUDE_EFFORT` from non-Claude
  spawns, preserving recognized SDK Claude and legacy PTY metadata, active effort
  input, and existing Codex environment handling.
- Sessions: the session index no longer reverts a closed session to open. An
  index update a process had queued before a close (trailing 5 s flush, lock
  wait, deferral) used to be written over that close; every flush now
  re-projects the entry from the session record, read under the index lock.
  When the index lock stays unavailable, a CLI now retries once at exit and then
  exits with a `WARNING: session index update dropped` naming the sessions
  (it used to wait for as long as the lock was held, or drop the update silently
  on `process.exit()`), and a self-close makes its second index attempt before
  terminating its own owner. `sessions close` still exits 0; the record stays
  authoritative. (brick 19ee17ab)
- Subscriptions: a Claude account without a 5-hour limit is no longer treated as
  unusable telemetry. When a successful usage probe carries the unified 7-day
  window but no 5-hour window, `SubscriptionUsage` sets `noFiveHourLimit: true`
  and the account is eligible for failover and auto-selection on its 7-day window
  alone (it used to read `eligibility.reason: "usage-error"`,
  `vendorAvailable: false`); text output shows `5h no limit`. A missing 5-hour
  window without the flag still means unknown. (brick 01f8824e)
- Subscriptions: `noFiveHourLimit` is now set only when the usage probe carries
  no `anthropic-ratelimit-unified-5h-*` header at all; an unparseable or partial
  5-hour header set stays unknown (`usage-error`). A missing or blank `-reset`
  header now reads as `reset: null` instead of a 1970 reset, which used to sort
  that account first on "soonest 7-day reset" (and, for the Fable window, made
  every gated read re-probe). (brick 770f290b)

## 2026.5.23 (v0.10.0)

### Changes

- CLI/sessions: add `sessions export` and `sessions import` for moving portable session archives between machines. Thanks @mvanhorn.

### Breaking

### Fixes

## 2026.5.22 (v0.9.0)

### Changes

- Tooling: add Slophammer TypeScript quality gates for coverage, complexity,
  unsafe types, mutation testing, DRY checks, and dependency boundaries.
- Agents/built-ins: switch the default Codex adapter to `@agentclientprotocol/codex-acp`, with Codex model selection handled through advertised ACP model ids, and bump the default Claude ACP adapter range.
- Tooling: add a repo-local autoreview skill and helper for Codex-first
  closeout review with acpx checks in parallel.

### Breaking

### Fixes

- CLI: treat `--version` after `--` as prompt text instead of intercepting it as a top-level version request.
- CLI: keep custom raw agent commands routed correctly when global flags such as `--system-prompt`, `--append-system-prompt`, `--prompt-retries`, or `--no-terminal` appear before the agent name. Thanks @amknight.
- CLI/API: avoid installing CLI-only process handlers when the package entrypoint is imported as a module.
- CLI/sessions: use agent-side ACP `session/list` when available, including
  cursor pagination, cwd filtering, and agent-native session metadata. Thanks
  @amknight.
- Sessions/reconnect: use ACP `session/resume` when adapters advertise it, so resume-only agents can reuse saved sessions without requiring `session/load`. Thanks @amknight.
- CLI/ACP: validate rich prompt blocks against advertised ACP
  `promptCapabilities` and support audio prompt content end-to-end. Thanks
  @amknight.
- CLI/status: hide stale cached session PIDs when no live helper process exists. Thanks @dutifulbob.

## 2026.5.15 (v0.8.0)

### Changes

- Runtime/embedding: add an optional `onPermissionRequest` callback to `AcpRuntimeOptions` and `AcpClientOptions` so embedders can intercept ACP per-call permission requests with their own UI. Returning a decision short-circuits the mode-based resolver; returning `undefined` falls through to it, leaving CLI behavior unchanged. Thanks @DaniAkash.
- Runtime/embedding: `AcpRuntime.ensureSession` now accepts `sessionOptions` (`systemPrompt`, `model`, `allowedTools`, `maxTurns`) for fresh sessions, threading the values into `_meta.systemPrompt` (and `_meta.claudeCode.options.*`) on the underlying `session/new` request and persisting them onto the new record. Reusing an existing persistent record continues to ignore `sessionOptions` since system prompts are fixed at `newSession` time. `SessionAgentOptions` and `SystemPromptOption` are now re-exported from `acpx/runtime`. Thanks @DaniAkash.
- Runtime/embedding: surface advertised models on `AcpRuntimeStatus.models` so embedders can build model pickers without reaching into private session records. Thanks @DaniAkash.
- CLI/permissions: add `--permission-policy`/`--policy` for per-tool ACP permission rules with `autoApprove`, `autoDeny`, `escalate`, and `defaultAction`; non-interactive escalations now surface structured tool name/input metadata for orchestrators.

### Breaking

### Fixes

- Runtime/embedding: preserve structured ACP `tool_call_update` details on public runtime events, including content, output, locations, kind, and raw payload fields, so embedders can display live tool progress. (#306) Thanks @joeia26.
- CLI/sessions: checkpoint live assistant and tool updates while prompt turns are still running, so `sessions read` and `sessions history` can show in-flight progress instead of only the submitted prompt. (#314) Thanks @AndroidPoet.
- Flows: keep external TypeScript flow modules that import `acpx/flows` compatible with current `tsx` loader behavior.
- Terminal: run no-argument `terminal/create` command lines so agents that send an unsplit command do not fail with `ENOENT`. Thanks @xdjyxu.
- CLI/config: accept command-local `--format` on `config show` and `config init`.
- CLI/sessions: accept the documented `-s` shorthand on `sessions new` and `sessions ensure`.
- Replay viewer: add help output for `pnpm viewer --help` without starting a server.
- Replay viewer: make `pnpm viewer status` and `pnpm viewer stop` dispatch to the requested command instead of always prepending `start`.
- Package: keep `npm pack --json` output parseable by running the prepack build quietly.
- CLI/output: exit cleanly on broken pipes so common pipelines such as `acpx ... | grep -q ...` do not crash with an unhandled `EPIPE`.
- Tooling: document the current Node.js 22.13+ and pnpm 10.33.2 floor.
- Tooling/docs: document npm-based pnpm bootstrap for clean Node 22.13 setups with stale Corepack signing keys.
- Docs/auth: document the supported `authPolicy` values and ACP credential selection behavior.
- Docs/skills: make the quick setup skill-install command noninteractive and route unsupported harnesses to the reference URL.
- CLI/queue: honor per-request `--prompt-retries` when sending a prompt to an already-warm persistent queue owner.
- Runtime/embedding: reject unsupported advertised config option keys before forwarding them to adapters, and map generic `thinking` controls to advertised `effort` options when available. (#293)

## 2026.5.5 (v0.7.0)

### Changes

- Flows/authoring: add `decision()` and `decisionEdge()` helpers for constrained LLM branching on top of the existing `acp`, `parse`, and `switch` machinery. (#278) Thanks @JoshuaLelon.

### Breaking

### Fixes

- Runtime/embedding: preserve normalized ACP `detailCode` values on failed turn results and legacy error events, so embedders can branch on stable error detail codes. (#288) Thanks @kunchenguid.
- Runtime/config: persist advertised `configOptions` from `session/new` and `session/load` and expose their keys through handle-aware runtime capabilities. (#282) Thanks @samithaj.
- CLI/queue: ask active queue owners to send ACP `session/close` before `sessions close` terminates their adapter process. (#283) Thanks @codefromthecrypt.
- CLI/models: fail clearly when `--model` targets a non-Claude ACP agent that does not advertise ACP model support, and reject model ids outside an adapter's advertised `availableModels` instead of silently falling back to the adapter default.
- Windows/Claude: resolve the `claude.exe` executable from PATH before spawning Claude ACP sessions, so native Windows launches do not depend on shell-specific command lookup. (#289) Thanks @MikeChongCan.
- Client/ACP: send `session/close` from `closeSession()` instead of the experimental `nes/close` method, so adapters without NES support can tear down sessions cleanly. (#291) Thanks @hexsprite.
- Runtime/WSL: recognize Windows `.cmd` and `.bat` ACP agent wrappers for cwd translation, including wrappers installed on non-C drives. (#280) Thanks @solomonneas.

## 2026.4.25 (v0.6.0)

### Changes

- CLI/claude: add `--system-prompt <text>` and `--append-system-prompt <text>` global flags that forward through ACP `_meta.systemPrompt` on `session/new`, letting callers replace or append to the Claude Code system prompt without dropping out of persistent acpx sessions. The value is persisted in `session_options.system_prompt` so ensure/reuse flows keep the override. Codex and other agents ignore the field. (#229) Thanks @Vercantez.
- CLI/sessions: add `sessions prune` with `--dry-run`, age filters, and `--include-history` so closed session records and optional event streams can be cleaned up explicitly. (#227) Thanks @coder999999999.
- Runtime/embedding: add `startTurn(...)` turn handles so embedders can observe live runtime events separately from terminal completion, cancel a turn, or close only the event stream while preserving `runTurn(...)` compatibility. (#262) Thanks @enki.
- CLI/ACP: add `--no-terminal` to disable advertised ACP terminal capability for new agent clients. (#155) Thanks @DMQ.
- Agents/built-ins: bump the default `@agentclientprotocol/claude-agent-acp`, `@zed-industries/codex-acp`, and `pi-acp` package ranges so fresh built-in launches pick up the latest adapter releases. (#253, #275) Thanks @flowforgelab.
- Conformance/ACP: add a post-success drain case that catches late tool updates emitted after `session/prompt` resolves. (#252) Thanks @logofet85-ai.
- Docs/session identity: clarify when CLI output shows ACPX runtime session IDs versus backend agent session IDs.
- Dependencies/CI: update ACP SDK, runtime dependencies, TypeScript-native tooling, formatter/lint tooling, and workflow actions.

### Breaking

### Fixes

- CLI/runtime: persist non-mode `session/set_config_option` values and replay them on fresh adapter sessions, so options such as Codex `reasoning_effort` survive session fallback/reuse. (#138)
- CLI/prompt: honor `--model` when sending prompts to existing persistent sessions, including queued owner paths. (#211) Thanks @skywills.
- Runtime/persistent sessions: keep reusable persistent ACP clients warm across turns and close pooled clients during runtime close. (#265) Thanks @Sway-Chan.
- Runtime/ACP: drain late post-success session updates before closing prompt turns so adapters that resolve `session/prompt` before final updates do not drop assistant output. (#251) Thanks @logofet85-ai.
- Runtime/embedding: reuse the saved persistent session when sending runtime controls instead of creating a new backend session for control operations.
- CLI/sessions: persist the submitted prompt at turn start so `sessions history` and `sessions read` no longer report `No history` while an active prompt is already running. (#157)
- Runtime/WSL: translate session cwd with `wslpath` when running under WSL and spawning Windows `.exe` ACP agents, so `session/new` and `session/load` receive paths the agent can access. (#232)
- Client/auth: require explicit `ACPX_AUTH_*` env vars or config `auth` entries for ACP auth-method selection, so ambient provider env like `OPENAI_API_KEY` no longer triggers unintended login flows in adapters such as `codex-acp`.
- Config/agents: honor custom agent `args` arrays from config instead of silently dropping required adapter subcommands. (#199) Thanks @log-li.
- CLI/queue: tighten persistent queue and IPC socket directories to owner-only permissions, including previously-created permissive directories. (#216) Thanks @garagon.
- CLI/queue: use cryptographically random owner generation IDs so rapid queue owner restarts cannot reuse a stale generation token. (#207) Thanks @Yuan-ManX.
- Output/errors: add text-mode remediation hints for auth-required, missing-session, ACP session failures, timeouts, provider rate limits, and invalid model names while keeping JSON error payloads stable. (#256) Thanks @SJeffZhang.
- CLI/quiet output: emit final token usage and cost metadata to stderr when adapters include it in the ACP prompt result, while keeping quiet stdout as assistant text only. (#257)
- CLI/status: report resumable persistent sessions as `idle` when no queue owner is running, instead of marking pre-prompt or TTL-expired sessions as dead. (#185)
- Client/ACP: use the locked ACP SDK close API path so session closing stays compatible with the current SDK.
- Runtime/doctor: guarantee `doctor().details` contains strings even when probe failures include Error or object values. (#267)
- Replay viewer: protect run-bundle file reads from run-id boundary escapes.

## 2026.4.8 (v0.5.3)

### Changes

- Dependencies: upgrade Vite to 8.0.7. (#231) Thanks @hxy91819.

### Breaking

### Fixes

## 2026.4.7 (v0.5.2)

### Changes

### Breaking

### Fixes

- Sessions/reset: close the live backend session when discarding persistent state so reset flows start a fresh ACP session instead of silently reopening the old one. (#228) Thanks @dutifulbob.

## 2026.4.6 (v0.5.1)

### Changes

### Breaking

### Fixes

- Runtime/processes: own built-in adapter launches so child processes are managed consistently. (#226) Thanks @dutifulbob.

## 2026.4.6 (v0.5.0)

### Changes

- Flows: validate flow definitions and require `defineFlow`. (#219) Thanks @osolmaz.
- Runtime/embedding: add a supported `acpx/runtime` API for embedding ACPX session lifecycle, turn execution, status/control, and file-backed runtime storage. (#220) Thanks @osolmaz.
- Runtime/prompt turns: stabilize runtime prompt turn handling. (#222) Thanks @osolmaz.

### Breaking

### Fixes

## 2026.4.4 (v0.4.1)

### Changes

- Flows/replay viewer: keep recent runs and the active recent-run view live over a WebSocket snapshot/patch transport so in-progress runs update without manual refresh while rewind stays available. (#205) Thanks @osolmaz.
- Agents/built-ins: bump the default pinned `@zed-industries/codex-acp` and `@agentclientprotocol/claude-agent-acp` package ranges. (#215) Thanks @osolmaz.
- Dependencies: update ACP SDK, TypeScript, and TypeScript-native dev tooling. (#200, #202, #203)

### Breaking

### Fixes

## 2026.3.29 (v0.4.0)

### Changes

- Flows/workflows: add an initial `flow run` command, an `acpx/flows` runtime surface, and file-backed flow run state under `~/.acpx/flows/runs` for user-authored workflow modules. (#179) Thanks @osolmaz.
- Flows/replay: store flow runs as trace bundles with `manifest.json`, `flow.json`, `trace.ndjson`, projections, bundled session replay data, and per-attempt ACP/action receipts for later inspection. (#181) Thanks @osolmaz.
- Flows/replay viewer: add a React Flow-based replay viewer example that replays saved run bundles and shows the bundled ACP session beside the graph. (#183) Thanks @osolmaz.
- Flows/permissions: let flows declare explicit required permission modes, fail fast when a flow requires an explicit `--approve-all` grant, and preserve the granted mode through persistent ACP queue-owner paths. (#186) Thanks @osolmaz.
- Flows/workspaces: let ACP validation choose PR test plans and broaden PR-triage refactor judgment. (#189, #190) Thanks @osolmaz.
- Flows/titles: add a flow run title API. (#197) Thanks @osolmaz.
- Agents/trae: add built-in Trae agent support backed by `trae-cli`. (#171) Thanks @hqwuzhaoyi.
- Agents/qoder: add built-in Qoder CLI ACP support via `qoder -> qodercli --acp` and document Qoder-specific auth notes. (#178) Thanks @xinyuan0801.
- Agents/codex: support `--model` for Codex sessions. (#192) Thanks @osolmaz.
- Models: add generic model selection via ACP `session/set_model`. (#150) Thanks @ironerumi.
- Output: add `--suppress-reads` to mask raw file-read bodies in text and JSON output while keeping normal tool activity visible. (#193) Thanks @osolmaz.
- CLI/prompts: add `--prompt-retries` to retry transient prompt failures with exponential backoff while preserving strict JSON behavior and avoiding replay after prompt side effects. (#196) Thanks @osolmaz.
- Docs/PR triage: add conflict gates and standard check validation guidance for maintenance PRs. (#180, #187) Thanks @osolmaz.
- Dependencies: update ACP SDK, workflow actions, TypeScript-native tooling, and development dependencies. (#131, #133, #146, #154, #177)

### Breaking

### Fixes

- Sessions/load: fall back to a fresh ACP session when adapters reject `session/load` with JSON-RPC `-32601` or `-32602`, so persistent session reconnects do not crash on partial load support. (#174) Thanks @Bortlesboat.
- Flows/runtime: finalize interrupted `flow run` bundles as failed instead of leaving them stuck at `running` when the process receives `SIGHUP`, `SIGINT`, or `SIGTERM`. (#188) Thanks @osolmaz.
- Windows/process spawning: enable shell mode for terminal spawn on Windows. (#173) Thanks @Bortlesboat.
- Client/startup: add connection timeout and max buffer size limits. (#168) Thanks @Yuan-ManX.
- Client/auth: cache derived auth env key lists per auth method to avoid repeated allocations during credential lookup. (#167) Thanks @Yuan-ManX.
- Output/thinking: preserve line breaks in text-mode `[thinking]` output instead of flattening multi-line thought chunks into one line. (#194) Thanks @osolmaz.
- Agents/cursor: recognize Cursor's `Session "..." not found` `session/load` error format so reconnects fall back to `session/new` instead of failing. (#195) Thanks @osolmaz.
- Agents/kiro: use `kiro-cli-chat acp` for the built-in Kiro adapter command to avoid orphan child processes. (#129) Thanks @vokako.

## 2026.3.18 (v0.3.1)

### Changes

- Conformance/ACP: add a data-driven ACP core v1 conformance suite with CI smoke coverage, nightly coverage, and a hardened runner that reports startup failures cleanly and scopes filesystem checks to the session cwd. (#130) Thanks @lynnzc.
- Agents/droid: add `factory-droid` and `factorydroid` aliases for the built-in Factory Droid adapter and sync the built-in docs. (#156) Thanks @vincentkoc.

### Breaking

### Fixes

## 2026.3.12 (v0.3.0)

### Changes

- Agents/built-ins: add Factory Droid and iFlow as built-in ACP agents and document their built-in commands. (#112, #109) Thanks @ironerumi and @gandli.
- Dependencies: update TypeScript-native and tsdown development tooling. (#106, #107, #118, #125, #126)

### Breaking

### Fixes

- Codex/session config: treat `thought_level` as a compatibility alias for codex-acp `reasoning_effort` so `acpx codex set thought_level <value>` works on current codex-acp releases. (#127) Thanks @vincentkoc.
- Session control/errors: surface actionable `set-mode` and `set` error messages when adapters reject unsupported session control params, and preserve wrapped adapter metadata in those failures. (#123) Thanks @manthan787.
- Sessions/load fallback: suppress recoverable `session/load` error payloads during first-run prompt recovery and keep the session record rotated to the fresh ACP session. (#122) Thanks @lynnzc.
- Permissions/stats: track client permission denials in permission stats. (#120) Thanks @lynnzc.
- Agents/gemini: default to `--acp` for Gemini CLI and fall back to `--experimental-acp` for pre-0.33 releases. (#113) Thanks @imWildCat.
- Images/prompt validation: validate structured image prompt block MIME types and base64 payloads, emit human-readable CLI usage errors, and add an explicit non-CI live Cursor ACP smoke test path. (#110) Thanks @vincentkoc.
- Windows/process spawning: detect PATH-resolved batch wrappers such as `npx` on Windows and enable shell mode only for those commands. (#102) Thanks @lynnzc.

## 2026.3.10 (v0.2.0)

### Changes

- Docs/changelog: add missing changelog entries, align the changelog with OpenClaw style, and clean up duplicate ACP and queue helpers. (#104, #105, #108) Thanks @vincentkoc.

### Breaking

### Fixes

- ACP/prompt blocks: preserve structured ACP prompt blocks instead of flattening them during prompt handling to support images and non-text. (#103) Thanks @vincentkoc.

## 2026.3.10 (v0.1.16)

### Changes

- Tooling: align `acpx` tooling with the wider OpenClaw stack. (#43) Thanks @dutifulbob.
- Docs/contributors: sync contributor guidance with OpenClaw, add the vision doc, and refocus the agent contributor guide. (#68, #97) Thanks @onutc.
- ACP/set-mode: clarify that `set-mode` mode IDs are adapter-defined. (#27) Thanks @z-x-yang.
- Tests/coverage: expand CLI, adapter, and session-runtime coverage and keep the coverage lane on Node 22. (#69, #89) Thanks @vincentkoc and @frankekn.
- Agents/built-ins: add built-in agent support for Copilot, Cursor, Kimi CLI, Kiro CLI, kilocode, and qwen. (#72, #98, #56, #40, #62, #53) Thanks @vincentkoc, @osolmaz, @gandli, @vokako, and @kimptoc.
- Sessions/read: add a `sessions read` command. (#88) Thanks @frankekn.
- Config/exec: add a `disableExec` config option. (#91) Thanks @gandli.
- Claude/session options: add CLI passthrough flags for Claude session options. (#94) Thanks @frankekn.
- Sessions/resume: add `--resume-session` to attach to an existing agent session. (#95) Thanks @frankekn.
- ACP/config: pass `mcpServers` through ACP session setup. (#96) Thanks @frankekn.
- Docs/registry: sync the agent registry documentation with the live built-in registry. (#55) Thanks @gandli.
- Runtime/perf: improve runtime performance and queue coordination, tighten perf capture, reuse warm queue-owner ACP clients, and lazy-load CLI startup modules. (#73, #84, #87, #86) Thanks @vincentkoc.
- Repo/maintenance: add Dependabot configuration and pin ACP adapter package ranges. (#74, #99) Thanks @vincentkoc and @osolmaz.
- Docs/alpha: refresh code and adapter alpha docs. (#75) Thanks @vincentkoc.
- Dependencies: batch pending dependency upgrades. (#83) Thanks @vincentkoc.

### Breaking

### Fixes

- Queue/runtime: stabilize queue sockets and related runtime coordination paths. (#73) Thanks @vincentkoc.
- Gemini/ACP startup: harden Gemini ACP startup and reconnect handling, then fix follow-on session reconnect regressions. (#70, #93) Thanks @vincentkoc and @Takhoffman.
- Claude/ACP startup: harden Claude ACP session creation stalls. (#71) Thanks @vincentkoc.
- Windows/process spawning: use `cross-spawn` for Windows compatibility. (#57) Thanks @sawyer0x110.
- Release/CI: restore the CI release bump flow and keep release jobs on GitHub-hosted runners. (#100, #101) Thanks @osolmaz.

## 2026.3.1 (v0.1.15)

### Changes

### Breaking

### Fixes

- CLI/version: restore `--version` behavior and staged adapter shutdown fallback. (#41) Thanks @dutifulbob.

## 2026.3.1 (v0.1.14)

### Changes

- ACP/session model: land the ACP session model work and define the ACP-only JSON stream contract. (#28, #34) Thanks @osolmaz and @dutifulbob.
- Queue/owner: make the queue owner self-spawn through the `acpx` CLI entrypoint. (#36) Thanks @dutifulbob.
- Metadata/release: restore OpenClaw package metadata for trusted publishing. (#39) Thanks @dutifulbob.
- Tests/queue owner: stabilize queue-owner integration teardown with additional tests. (#37) Thanks @dutifulbob.

### Breaking

### Fixes

- Gemini/session restore: recognize Gemini CLI `Invalid session identifier` failures as session-not-found reconnect cases. (#35) Thanks @louria.
- Sessions/output: suppress replayed `loadSession` updates from user-facing output. (#38) Thanks @dutifulbob.

## 2026.2.26 (v0.1.13)

### Changes

### Breaking

### Fixes

- CLI/version env: ignore foreign `npm_package_version` values in `npx` contexts when resolving the CLI version. (#25) Thanks @dutifulbob.

## 2026.2.26 (v0.1.12)

### Changes

- CLI/version: add dynamic `--version` resolution at runtime. (#24) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.25 (v0.1.11)

### Changes

- Runtime/owners: detach warm session owners from prompt callers and run the `opencode` adapter in ACP mode. (#23) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.25 (v0.1.10)

### Changes

### Breaking

### Fixes

- ACP/reconnect: fall back cleanly when a persisted ACP session is no longer found. (#22) Thanks @dutifulbob.

## 2026.2.25 (v0.1.9)

### Changes

- Docs/session identity: clarify the ACP session identity model and current coverage status. (#21) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.24 (v0.1.8)

### Changes

- Docs/runtime: specify runtime session id passthrough from ACP metadata. (#18) Thanks @dutifulbob.
- Metadata/repo: update repository metadata for `openclaw/acpx`. (#19) Thanks @osolmaz.

### Breaking

### Fixes

## 2026.2.23 (v0.1.7)

### Changes

- Docs/install: restore global install instructions, badges, and skillflag guidance. (#14) Thanks @dutifulbob.
- Runtime/OpenClaw: add OpenClaw ACP integration runtime and CLI primitives. (#17) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.20 (v0.1.6)

### Changes

- Docs/readme: add banner, badges, skillflag 0.1.4 guidance, and simplified setup. (#12, #13) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.20 (v0.1.5)

### Changes

- Docs/install: clarify `npx` usage and use `@latest` in install commands. (#5, #6) Thanks @dutifulbob.
- Runtime/session UX: implement high-priority runtime, config, and session UX features. (#7) Thanks @dutifulbob.
- Tests/integration: add mock ACP agent and integration tests. (#9) Thanks @dutifulbob.

### Breaking

### Fixes

- Startup/cancel: cancel prompts during startup correctly. (#10) Thanks @dutifulbob.

## 2026.2.18 (v0.1.4)

### Changes

- Docs/setup: add quick-setup guidance for agent skill install. (#3) Thanks @dutifulbob.
- Sessions/prompts: require explicit sessions and route prompts by directory walk. (#4) Thanks @dutifulbob.

### Breaking

### Fixes

## 2026.2.18 (v0.1.3)

### Changes

- CI/tests: align CI and test setup with SimpleDoc and expand coverage. (#1) Thanks @dutifulbob.

### Breaking

### Fixes

- Release: align release workflow with the skillflag in-memory bump pattern. (#2) Thanks @dutifulbob.

## 2026.2.18 (v0.1.2)

### Changes

- Initial public release of the ACP CLI client, including npm-first docs, agent-first prompt/exec/session commands, async prompt queueing, the initial agent registry, CI, trusted publishing, and MIT licensing.

### Breaking

### Fixes
