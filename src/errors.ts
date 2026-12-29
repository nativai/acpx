import { noteRegistryRefusal } from "./pod/target-verdict.js";
import type {
  AutomationCapacityReservedDetail,
  CapacityRefusalDetail,
  CodexSubscriptionCapDetail,
  OutputErrorAcpPayload,
  OutputErrorCode,
  OutputErrorOrigin,
} from "./types.js";

type AcpxErrorOptions = ErrorOptions & {
  outputCode?: OutputErrorCode;
  detailCode?: string;
  origin?: OutputErrorOrigin;
  retryable?: boolean;
  acp?: OutputErrorAcpPayload;
  outputAlreadyEmitted?: boolean;
  /**
   * WHICH POLICY refused this, as a stable machine-readable token — the SAME token
   * the catalogue puts on `availability.<agent>.reason` (brick daed4261).
   *
   * ⚠️ **IT EXISTS BECAUSE `detailCode` CANNOT ANSWER THE QUESTION.** One policy is
   * enforced at two tiers that necessarily carry different `detailCode`s — the Tier 1
   * `--model` gate answers `MODEL_NOT_AVAILABLE_FOR_AGENT` (it is the generic
   * availability refusal) while the spawn-path guard answers
   * `OPENROUTER_MODEL_NOT_ENTITLED`. So *"was this refused for entitlement?"* was
   * answerable only by matching prose, which is exactly the coupling a refusal
   * message must not create: the wording is tuned for an agent to READ and is
   * expected to change.
   *
   * `policyReason` is the same on both tiers for one policy, so a caller
   * discriminates on it and never on the message.
   */
  policyReason?: string;
};

export class AcpxOperationalError extends Error {
  readonly outputCode?: OutputErrorCode;
  readonly detailCode?: string;
  readonly origin?: OutputErrorOrigin;
  readonly retryable?: boolean;
  readonly acp?: OutputErrorAcpPayload;
  readonly outputAlreadyEmitted?: boolean;
  /** Which POLICY refused this — see `AcpxErrorOptions.policyReason`. */
  readonly policyReason?: string;

  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.outputCode = options?.outputCode;
    this.detailCode = options?.detailCode;
    this.origin = options?.origin;
    this.retryable = options?.retryable;
    this.acp = options?.acp;
    this.outputAlreadyEmitted = options?.outputAlreadyEmitted;
    this.policyReason = options?.policyReason;
  }
}

/**
 * UMQ K7 (CONCEPTION §6.2) — the one code for EVERY failure inside a sleeping session's first-wake
 * materialisation: the adapter would not start, the model was unservable, credentials, the template is
 * gone, the fork is unsupported. atrium classifies a failed delivery by its detail code, and a code it has
 * no row for reads "outcome unknown — resending may duplicate it"; this one has a row
 * (`not_delivered`, `resendSafe`, `never_reached`) because it is minted ONLY before the prompt reaches
 * the model — before `accepted`, before `session/prompt` (test "N-A2-6 terminal").
 */
export const SESSION_MATERIALISATION_FAILED_DETAIL_CODE = "SESSION_MATERIALISATION_FAILED";

export class SessionMaterialisationError extends AcpxOperationalError {
  readonly sessionId: string;
  /**
   * The error the wake failed with, kept as a plain field (NOT `cause`, see below) so the delivery terminal can
   * tell a harness that was refused its start (`PiSessionStoreUnwritableError`, `CodexStartRefusedError`) apart:
   * it ends on the same terminal at a first wake as on a later turn (`runtime.ts` `deliveryErrorFrom`). Every
   * other wrapped error keeps this code.
   */
  readonly wrapped: unknown;

  // ⚠️ NO `cause` option: the output normalizer would surface the cause's bare message instead of this
  // one. The cause's own text is quoted below.
  constructor(sessionId: string, cause: unknown) {
    super(
      `Session ${sessionId} could not be started: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        `Nothing was sent to the agent; the session is still sleeping.`,
      {
        outputCode: "RUNTIME",
        detailCode: SESSION_MATERIALISATION_FAILED_DETAIL_CODE,
        origin: "runtime",
        retryable: true,
      },
    );
    this.sessionId = sessionId;
    this.wrapped = cause;
  }
}

export class SessionNotFoundError extends AcpxOperationalError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.sessionId = sessionId;
  }
}

export class SessionResolutionError extends AcpxOperationalError {}

/**
 * A-52 (brick d6cc6af3): the resolver could not READ a session record that exists — EACCES, EIO, EMFILE, EISDIR on the
 * record file, or its messages log failing to hydrate. ⚠️ DO NOT make this a subclass of `SessionNotFoundError` or
 * `SessionResolutionError`: every consumer that tests those (the pod target resolver's `not-found` / `ambiguous`, the
 * armed verdict child's agreement check, the template selector's slug fall-through) would then answer "Session not
 * found" for a session that is there — the defect this class exists to end (`test/resolver-lookup-failure.test.ts`).
 */
export class SessionLookupError extends AcpxOperationalError {
  readonly sessionId: string;
  readonly filePath: string;

  constructor(sessionId: string, filePath: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Session lookup failed for ${sessionId}: cannot read ${filePath}: ${reason}`, {
      cause,
      outputCode: "RUNTIME",
      origin: "cli",
    });
    this.sessionId = sessionId;
    this.filePath = filePath;
  }
}

/**
 * brick://16712ece — ⚠️ THIS MESSAGE IS TESTED, WORD BY ROUTE. Every route it
 * names must EXIST, and every route that exists and an operator can reach from
 * a CLI must be named.
 *
 * The text this replaced said *"deliver a message to its session URL to
 * **reopen-and-deliver**"* — a behaviour that had already been REMOVED
 * (brick://8f3aaa73's no-auto-reopen rule): a plain delivery to a closed session
 * is now rejected `409 SESSION_CLOSED`, and reopening needs `--reopen`, which
 * the old text never mentioned. So the refusal handed the operator two routes,
 * of which one (acpx-ui's button) needs a browser and the other simply did not
 * work — measured, and it is the defect this brick is named for.
 *
 * ⚠️ THIS IS THE SECOND TIME, IN THE OPPOSITE DIRECTION. Before `2deef5c`
 * (2026-06-30) the message named ``acpx sessions reopen <name>`` — a verb that,
 * settled with `git log -S` over all refs, **never existed in this repo**. That
 * commit fixed the lie by DELETING the mention and pinning its absence
 * (`doesNotMatch(/sessions reopen/)`) in two test files. The replacement text
 * then went stale in its turn, and those pins actively forbade the honest fix.
 * The loop only ends by BUILDING the verb the message wants to name — which is
 * what this change does. If you are about to make this text name a route again,
 * make sure the route EXISTS first; that is the whole lesson, twice over.
 *
 * It survived because NOTHING TESTED THE TEXT; worse, the one assertion that
 * touched it PINNED THE OLD REALITY (`assert.doesNotMatch(message,
 * /sessions reopen/)`), so the message could only ever go staler. The guard is
 * now the other way round in test/session-closed-recovery.test.ts: the message
 * must name `sessions reopen` and `--reopen`, and must NOT re-acquire the
 * removed `reopen-and-deliver` promise. If you change a recovery route, change
 * it here and there in the same commit.
 */
/**
 * A read reached an ARCHIVED session and the caller then tried to mutate it.
 *
 * ⚠️ THIS MUST NEVER SILENTLY RESTORE. Restoring is a state change with disk and
 * hot-set consequences, so it is the operator's call — the same discipline as
 * `SESSION_CLOSED`, where reopen is an explicit opt-in and a plain delivery to a
 * closed session is rejected rather than quietly reopening it. The message names
 * the remedy because the alternative is a user who cannot tell an archived id from
 * a typo.
 */
export class SessionArchivedError extends AcpxOperationalError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`session ${sessionId} is archived — run: acpx sessions restore ${sessionId}`, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_ARCHIVED",
      origin: "runtime",
    });
    this.sessionId = sessionId;
  }
}

export class SessionClosedError extends AcpxOperationalError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session '${sessionId}' is closed; prompts are rejected until it is reopened. ` +
        `Reopen it with \`acpx sessions reopen ${sessionId}\`, or click Reopen in acpx-ui. ` +
        `To reopen and deliver in one step, use \`send-message.sh --reopen <session-url> '<text>'\` — ` +
        `a plain delivery to a closed session does NOT reopen it, it is rejected with 409 SESSION_CLOSED.`,
      {
        outputCode: "RUNTIME",
        detailCode: "SESSION_CLOSED",
        origin: "runtime",
      },
    );
    this.sessionId = sessionId;
  }
}

export class AgentSpawnError extends AcpxOperationalError {
  readonly agentCommand: string;

  constructor(agentCommand: string, cause?: unknown) {
    super(`Failed to spawn agent command: ${agentCommand}`, {
      cause: cause instanceof Error ? cause : undefined,
    });
    this.agentCommand = agentCommand;
  }
}

/**
 * brick 571e1329 / d1d9710c — on a control-role host, an adapter launch whose command is not a built-in
 * agent's command is REFUSED before anything runs (`assertControlAgentCommandAllowed`). The message
 * never echoes the command: on this path it is a value someone else may have planted.
 */
export class AgentCommandRefusedError extends AcpxOperationalError {
  readonly sessionId?: string;

  constructor(params: { sessionId?: string }) {
    const subject = params.sessionId ? `Session ${params.sessionId} cannot start` : "Refused";
    super(
      `${subject}: its agent command is not a built-in agent's command, and a control-role host ` +
        `launches built-in adapters only. Session records and ~/.acpx/config.json are agent-pod ` +
        `writable, so a stored command cannot prove who wrote it. Start a new session with a built-in ` +
        `agent. For a dev adapter, set ACPX_<AGENT>_ACP_COMMAND or run in a workbench.` +
        (params.sessionId
          ? ` If its record was repaired and it still refuses, run: acpx sessions recover ${params.sessionId}`
          : ""),
      { outputCode: "RUNTIME", detailCode: "AGENT_COMMAND_REFUSED", origin: "runtime" },
    );
    this.sessionId = params.sessionId;
  }
}

/**
 * brick d1d9710c (VERIFICATION.md R2-C1b belt) — on a control-role host whose session root is enforced, an
 * adapter launch whose cwd (realpath) is outside that root is REFUSED. A record's `cwd` is agent-writable,
 * and the adapter reads its cwd: claude loads the project's `.claude/` settings and `CLAUDE.md` from it.
 */
export class SessionCwdRefusedError extends AcpxOperationalError {
  readonly sessionId?: string;

  constructor(params: { sessionId?: string; root: string }) {
    const id = params.sessionId;
    super(
      `${id ? `Session ${id} cannot start` : "Refused"}: its working directory is outside the session ` +
        `root ${params.root}, and a control-role host starts adapters only inside it.` +
        (id
          ? ` Continue it as a copy, which starts in ${params.root}: acpx sessions copy --from ${id}`
          : ""),
      { outputCode: "RUNTIME", detailCode: "SESSION_CWD_REFUSED", origin: "runtime" },
    );
    this.sessionId = id;
  }
}

/**
 * brick 45917618 §5.6 — a session's working directory is gone (a reaped worktree, a deleted temp
 * folder). The turn is REFUSED: the folder is never re-created and the session never continues
 * somewhere else. `detailCode` `SESSION_CWD_MISSING` is the contract atrium keys on.
 */
export class SessionCwdMissingError extends AcpxOperationalError {
  readonly cwd: string;
  readonly sessionId?: string;

  constructor(params: { cwd: string; sessionId?: string; piSource?: boolean; root?: string }) {
    super(sessionCwdMissingMessage(params), {
      outputCode: "RUNTIME",
      detailCode: "SESSION_CWD_MISSING",
      origin: "runtime",
    });
    this.cwd = params.cwd;
    this.sessionId = params.sessionId;
  }
}

function sessionCwdMissingMessage(params: {
  cwd: string;
  sessionId?: string;
  piSource?: boolean;
  root?: string;
}): string {
  if (!params.sessionId) {
    return params.root !== undefined && params.cwd === params.root
      ? `Cannot start a new session: the session root ${params.cwd} does not exist on this box.`
      : `Cannot start a new session: its working directory ${params.cwd} does not exist.`;
  }
  const id = params.sessionId;
  const successor = `start a fresh successor: acpx sessions new --from ${id}.`;
  const head =
    `Session ${id} cannot start: its working directory ${params.cwd} no longer exists, and ` +
    `sessions do not move.`;
  return params.piSource
    ? `${head} Start a fresh successor: acpx sessions new --from ${id}.`
    : `${head} Continue it as a copy, which starts in ${params.root ?? "/workspace"} and keeps the ` +
        `conversation: acpx sessions copy --from ${id} (atrium: Fork or By the way). Or ${successor}`;
}

/**
 * brick 45917618 §5.5 — a cross-cwd Pi copy whose source JSONL is in no store acpx knows, or whose
 * `session` header acpx cannot rewrite to the destination (CONCEPTION v1.5 D7).
 */
export class SourceTranscriptMissingError extends AcpxOperationalError {
  constructor(params: {
    sessionId?: string;
    acpSessionId: string;
    cwd: string;
    unparseableHeaderAt?: string;
  }) {
    const subject = params.sessionId ? `Session ${params.sessionId}` : "The source session";
    const what = params.unparseableHeaderAt
      ? `the Pi transcript ${params.unparseableHeaderAt} has no session header acpx can rewrite ` +
        `(a first line with type "session" and string id and cwd)`
      : `the Pi transcript of ACP session ${params.acpSessionId} (from ${params.cwd}) was not ` +
        `found in the box session store or any stranded session dir`;
    super(
      `${subject} cannot be copied: ${what}. Start a fresh successor: acpx sessions new --from ` +
        `${params.sessionId ?? "<id>"}.`,
      { outputCode: "RUNTIME", detailCode: "SOURCE_TRANSCRIPT_MISSING", origin: "runtime" },
    );
  }
}

/**
 * P1 (brick e9f71106, ruling row (a)) — the box's Pi session store cannot be written, so pi is NOT started.
 * Thrown from the launch plan, before the per-session `/tmp/acpx-pi-<id>` dir exists and before any spawn.
 *
 * ⚠️ DO NOT "DEGRADE" THIS BACK INTO UNSETTING `PI_CODING_AGENT_SESSION_DIR`. That was the old behaviour and it
 * looks kinder: pi then writes its JSONL into the per-session temp dir, which on a pool pod dies with the pod —
 * a lost transcript that nothing reports. In a queued turn this ends the delivery `QUEUE_TURN_START_FAILED`
 * (never reached the model, resend-safe, sender told); the message text carries `PI_SESSION_STORE_UNWRITABLE`.
 * Rows: `test/pi-session-store-fail-closed.test.ts`.
 */
export const PI_SESSION_STORE_UNWRITABLE_DETAIL_CODE = "PI_SESSION_STORE_UNWRITABLE";

export class PiSessionStoreUnwritableError extends AcpxOperationalError {
  readonly sessionDir: string;

  constructor(params: { sessionDir: string; cause?: unknown }) {
    const why = params.cause instanceof Error ? params.cause.message : "unknown error";
    super(
      `${PI_SESSION_STORE_UNWRITABLE_DETAIL_CODE}: the box's Pi session store ${params.sessionDir} cannot be ` +
        `written (${why}); pi was not started, so no transcript is written anywhere else. Check that this ` +
        `pod mounts the box's pi-home read-write.`,
      {
        cause: params.cause instanceof Error ? params.cause : undefined,
        outputCode: "RUNTIME",
        detailCode: PI_SESSION_STORE_UNWRITABLE_DETAIL_CODE,
        origin: "runtime",
        retryable: false,
      },
    );
    this.sessionDir = params.sessionDir;
  }
}

/**
 * Codex in a pool pod (brick c216661f, contract §4b-c): Codex is NOT started, because this pod has no usable
 * copy of the box's login or could not prepare its own Codex home. Thrown from the launch plan, before any
 * adapter is spawned, so a queued turn ends like {@link PiSessionStoreUnwritableError}'s: `QUEUE_TURN_START_FAILED`,
 * never reached the model, resend-safe, sender told, the code in the message text.
 * ⚠️ `why` must never quote the login file, nor an error made from its content (`JSON.parse` quotes its input).
 * Rows: `test/codex-pool-home.test.ts`.
 */
export type CodexStartRefusalCode =
  | "CODEX_LOGIN_UNAVAILABLE"
  | "CODEX_LOGIN_EXPIRED"
  | "CODEX_HOME_UNPREPARED";

const CODEX_LOGIN_REMEDY =
  "Atrium renews this copy on the control pod by itself. If this stays, run `codex login --device-auth` in " +
  "the box's web terminal.";

const CODEX_REFUSAL_REMEDY: Record<CodexStartRefusalCode, string> = {
  CODEX_LOGIN_UNAVAILABLE: CODEX_LOGIN_REMEDY,
  CODEX_LOGIN_EXPIRED: CODEX_LOGIN_REMEDY,
  CODEX_HOME_UNPREPARED:
    "This folder belongs to this pod alone: the pod ends when it is idle, and the next one prepares a new one.",
};

export class CodexStartRefusedError extends AcpxOperationalError {
  constructor(code: CodexStartRefusalCode, why: string) {
    super(`${code}: ${why}. Codex was not started and got nothing. ${CODEX_REFUSAL_REMEDY[code]}`, {
      outputCode: "RUNTIME",
      detailCode: code,
      origin: "runtime",
      retryable: false,
    });
  }
}

/**
 * brick 234fb6c8 — a stored conversation could not be opened, so its harness was not asked and the prompt
 * reached nobody. ⚠️ It goes to the caller AS IT IS, never wrapped into `SessionResumeRequiredError`: that
 * one says `retryable: true`, and a caller that repeats by itself would never stop on a damaged file.
 */
const CONVERSATION_NOT_OPENED_RETRYABLE = {
  PACKED_CONVERSATION_DAMAGED: false,
  PACKED_CONVERSATION_NOT_UNPACKED: false,
  CONVERSATION_LOCKED: true,
} as const;

export type ConversationNotOpenedCode = keyof typeof CONVERSATION_NOT_OPENED_RETRYABLE;

export class ConversationNotOpenedError extends AcpxOperationalError {
  constructor(code: ConversationNotOpenedCode, message: string, cause?: unknown) {
    super(message, {
      cause: cause instanceof Error ? cause : undefined,
      outputCode: "RUNTIME",
      detailCode: code,
      origin: "runtime",
      retryable: CONVERSATION_NOT_OPENED_RETRYABLE[code],
    });
  }
}

/**
 * P1 (brick e9f71106, ruling row (c)) — a fork of a Pi session whose source pi JSONL, as THIS pod sees it, is
 * shorter than the source's owner recorded at its last completed turn (`acpx.pi_transcript_bytes`). On a pool
 * box the source can live in a pod on another machine whose writes this machine's NFS client has not seen yet;
 * pi-acp, spawned in this same pod, would fork from that short read while acpx's record looks whole. Refused
 * before the adapter forks.
 */
export const PI_FORK_SOURCE_SHORT_READ_DETAIL_CODE = "PI_FORK_SOURCE_SHORT_READ";

export class PiForkSourceShortReadError extends AcpxOperationalError {
  constructor(params: {
    sessionId: string;
    path: string | undefined;
    recordedBytes: number;
    fileBytes: number;
  }) {
    super(
      `${PI_FORK_SOURCE_SHORT_READ_DETAIL_CODE}: the Pi transcript of session ${params.sessionId} ` +
        `(${params.path ?? "not found in the box store"}) holds ${params.fileBytes} bytes here, but its ` +
        `owner recorded ${params.recordedBytes} at its last completed turn; the fork was not made. Retry ` +
        `once the source's writes are visible on this machine.`,
      {
        outputCode: "RUNTIME",
        detailCode: PI_FORK_SOURCE_SHORT_READ_DETAIL_CODE,
        origin: "runtime",
        retryable: false,
      },
    );
  }
}

export class AgentStartupError extends AcpxOperationalError {
  readonly agentCommand: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrSummary?: string;

  constructor(params: {
    agentCommand: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderrSummary?: string;
    cause?: unknown;
  }) {
    const exitSummary = `exit=${params.exitCode ?? "null"}, signal=${params.signal ?? "null"}`;
    const stderrSuffix =
      typeof params.stderrSummary === "string" && params.stderrSummary.trim().length > 0
        ? `: ${params.stderrSummary.trim()}`
        : "";
    super(`ACP agent exited before initialize completed (${exitSummary})${stderrSuffix}`, {
      cause: params.cause instanceof Error ? params.cause : undefined,
      outputCode: "RUNTIME",
      detailCode: "AGENT_STARTUP_FAILED",
      origin: "acp",
    });
    this.agentCommand = params.agentCommand;
    this.exitCode = params.exitCode;
    this.signal = params.signal;
    this.stderrSummary = params.stderrSummary?.trim() || undefined;
  }
}

export class AgentDisconnectedError extends AcpxOperationalError {
  readonly reason: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;

  constructor(
    reason: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    options?: AcpxErrorOptions,
  ) {
    super(
      `ACP agent disconnected during request (${reason}, exit=${exitCode ?? "null"}, signal=${signal ?? "null"})`,
      {
        outputCode: "RUNTIME",
        detailCode: "AGENT_DISCONNECTED",
        origin: "acp",
        ...options,
      },
    );
    this.reason = reason;
    this.exitCode = exitCode;
    this.signal = signal;
  }
}

export class UnsupportedPromptContentError extends AcpxOperationalError {
  constructor(message: string) {
    super(message, {
      outputCode: "USAGE",
      detailCode: "UNSUPPORTED_PROMPT_CONTENT",
      origin: "acp",
    });
  }
}

export class SessionResumeRequiredError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_RESUME_REQUIRED",
      origin: "acp",
      retryable: true,
      ...options,
    });
  }
}

export class SessionOwnerRestoreError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_OWNER_RESTORE_FAILED",
      origin: "runtime",
      retryable: false,
      ...options,
    });
  }
}

export class GeminiAcpStartupTimeoutError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "TIMEOUT",
      detailCode: "GEMINI_ACP_STARTUP_TIMEOUT",
      origin: "acp",
      ...options,
    });
  }
}

// Generic bound on every OTHER agent command's ACP `initialize` handshake
// (gemini gets its own dedicated timeout + error above). This is the catch-all
// that keeps `sessions new` from hanging forever against a spawned process
// that never speaks ACP at all — e.g. a mistyped `--agent` escape-hatch value
// that resolves to an unrelated interactive CLI on PATH (brick 618f1dbf).
export class AgentStartupTimeoutError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "TIMEOUT",
      detailCode: "AGENT_STARTUP_TIMEOUT",
      origin: "acp",
      retryable: true,
      ...options,
    });
  }
}

// A subscription id was requested that is not in the registry. Usage error.
export class SubscriptionUnknownError extends AcpxOperationalError {
  constructor(id: string, knownIds?: readonly string[]) {
    noteRegistryRefusal();
    const known =
      knownIds && knownIds.length > 0
        ? ` Known subscription ids: ${knownIds.join(", ")}.`
        : " Known subscription ids: none.";
    super(
      `subscription "${id}" not found in registry (~/.acpx/subscriptions/registry.json).${known}`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_UNKNOWN",
        origin: "cli",
      },
    );
  }
}

// A subscription/profile was requested while it is user-locked. Locks are not
// quota exhaustion: they are operator intent and must render with lock-specific
// recovery UI.
export class SubscriptionLockedError extends AcpxOperationalError {
  readonly subscriptionId: string;

  constructor(
    id: string,
    options?: { origin?: "cli" | "runtime"; outputCode?: "USAGE" | "RUNTIME" },
  ) {
    super(
      `subscription "${id}" is locked. Unlock it or select a different subscription before starting another turn.`,
      {
        outputCode: options?.outputCode ?? "USAGE",
        detailCode: "subscription-locked",
        origin: options?.origin ?? "cli",
      },
    );
    this.subscriptionId = id;
  }
}

export class SubscriptionChangeRequiresSwitchError extends AcpxOperationalError {
  constructor(params: {
    sessionLabel: string;
    currentSubscription?: string;
    requestedSubscription: string;
    switchCommand: string;
  }) {
    const current = params.currentSubscription
      ? `"${params.currentSubscription}"`
      : "no recorded subscription";
    super(
      `Cannot apply --subscription "${params.requestedSubscription}" to existing session ${params.sessionLabel}: current subscription is ${current}. Use \`${params.switchCommand}\` to switch the session before prompting; no prompt was sent.`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_CHANGE_REQUIRES_SWITCH",
        origin: "cli",
      },
    );
  }
}

// Every registered subscription is dead (401) or maxed (≥ threshold) — there is
// nothing to fail over to. Terminal turn error; the record's selection is left
// unchanged so a later turn re-probes and auto-recovers when a window resets.
// `code` (OutputErrorCode) is a closed set, so the cross-repo contract string
// lives in detailCode = "all-subscriptions-exhausted" (acpx-ui maps it to its
// "all subscriptions exhausted" notice).
export class AllSubscriptionsExhaustedError extends AcpxOperationalError {
  constructor(statuses: string) {
    super(`All subscriptions are exhausted or unavailable. ${statuses}`, {
      outputCode: "RUNTIME",
      detailCode: "all-subscriptions-exhausted",
      origin: "runtime",
    });
  }
}

/**
 * The create gate refused an agent's new session for memory (CONCEPTION f7587c86 §8.2 — wire
 * format, hard to reverse). Exit 75 via the `CAPACITY` output code. Text mode prints the message:
 * line 1 is the machine token acpx-ui and agents match (`acpx: REFUSED reason=… nothing_started=true
 * …`), line 2 one plain sentence saying what to do. JSON mode carries `capacityRefusal` in
 * `error.data` and keeps line 1 on stderr (`stderrLine`), so a stderr-only reader still sees it.
 *
 * Thrown only BEFORE anything is created: no record, no seat, no owner, nothing queued.
 */
export class CapacityRefusedError extends AcpxOperationalError {
  readonly capacityRefusal: CapacityRefusalDetail;
  readonly stderrLine: string;

  constructor(params: { tokenLine: string; sentence: string; detail: CapacityRefusalDetail }) {
    super(`${params.tokenLine}\n${params.sentence}`, {
      outputCode: "CAPACITY",
      detailCode: params.detail.reason.replaceAll("_", "-"),
      origin: "cli",
      retryable: true,
    });
    this.capacityRefusal = params.detail;
    this.stderrLine = params.tokenLine;
  }
}

/**
 * An automatic turn reached an explicitly configured weekly reserve and no
 * eligible account could take it. This is policy capacity, not vendor
 * exhaustion; the turn is retryable after usage resets or policy changes.
 */
export class AutomationCapacityReservedError extends AcpxOperationalError {
  readonly account: string;
  readonly profile: string;
  readonly effectiveWeeklyCeiling: number;
  readonly automationCapacityReserved: AutomationCapacityReservedDetail;

  constructor(params: {
    account: string;
    accountLabel: string;
    profile: string;
    effectiveWeeklyCeiling: number;
    utilization: number;
    lastCheckedAt: string;
    reset?: string;
    nextAutomationEligibleAt?: string;
    nextEligibilityAccountId?: string;
    nextEligibilityAccountLabel?: string;
    nextEligibilitySource?: AutomationCapacityReservedDetail["nextEligibilitySource"];
  }) {
    const ceilingPercent = (params.effectiveWeeklyCeiling * 100).toFixed(1);
    const utilizationPercent = (params.utilization * 100).toFixed(1);
    const reset = params.reset ? ` Weekly capacity resets ${params.reset}.` : "";
    super(
      `Automatic work is parked before provider submission: account "${params.account}" ` +
        `(profile "${params.profile}") is at ${utilizationPercent}% weekly utilization, ` +
        `at or above its configured ${ceilingPercent}% automation ceiling, and no eligible ` +
        `account switch completed.${reset} Pin the session manually to override the automation ` +
        `reserve, or wait for eligible capacity.`,
      {
        outputCode: "RUNTIME",
        detailCode: "automation-capacity-reserved",
        origin: "runtime",
        retryable: true,
      },
    );
    this.account = params.account;
    this.profile = params.profile;
    this.effectiveWeeklyCeiling = params.effectiveWeeklyCeiling;
    this.automationCapacityReserved = {
      code: "automation-capacity-reserved",
      accountId: params.account,
      accountLabel: params.accountLabel,
      weeklyPercentUsed: Number((params.utilization * 100).toFixed(10)),
      effectiveWeeklyCeiling: params.effectiveWeeklyCeiling,
      reservedPercent: Number(((1 - params.effectiveWeeklyCeiling) * 100).toFixed(10)),
      providerSubmitted: false,
      lastCheckedAt: params.lastCheckedAt,
      ...(params.reset ? { weeklyResetAt: params.reset } : {}),
      ...(params.nextAutomationEligibleAt
        ? { nextAutomationEligibleAt: params.nextAutomationEligibleAt }
        : {}),
      ...(params.nextEligibilityAccountId
        ? { nextEligibilityAccountId: params.nextEligibilityAccountId }
        : {}),
      ...(params.nextEligibilityAccountLabel
        ? { nextEligibilityAccountLabel: params.nextEligibilityAccountLabel }
        : {}),
      ...(params.nextEligibilitySource
        ? { nextEligibilitySource: params.nextEligibilitySource }
        : {}),
    };
  }
}

/**
 * A Codex turn was held before provider submission. Exactly two things can
 * produce this, and the message names which:
 *
 *   "at-cap"      — the local weekly observation is AT OR OVER this box's cap,
 *                   inside a window that has not yet reset. It clears by itself
 *                   at `resetsAt`, which the message states.
 *   "read-failed" — the same-box acpx-ui quota endpoint could not be read. That
 *                   is a dependency outage, not a usage fact; it clears when
 *                   acpx-ui answers again.
 *
 * Missing, stale or post-reset telemetry never reaches here — the gate admits on
 * all three, because that observation only advances when an admitted Codex turn
 * runs (`runtime/engine/codex-subscription-cap.ts`).
 *
 * Deliberately a pre-provider terminal: callers must not retry through a
 * different account, and must not read an at-cap hold as anything but this box's
 * own local policy on an account-global quota.
 */
export class CodexSubscriptionCapError extends AcpxOperationalError {
  readonly codexSubscriptionCap: CodexSubscriptionCapDetail;

  constructor(detail: CodexSubscriptionCapDetail) {
    super(codexSubscriptionCapMessage(detail), {
      outputCode: "RUNTIME",
      detailCode: "codex-subscription-cap",
      origin: "runtime",
      retryable: true,
    });
    this.codexSubscriptionCap = detail;
  }
}

function codexSubscriptionCapMessage(detail: CodexSubscriptionCapDetail): string {
  const prefix = "Codex subscription cap held before provider submission";
  const cap = `local box cap ${detail.weeklyCapPercent.toFixed(1)}%`;
  if (detail.status !== "at-cap") {
    return (
      `${prefix}: the local acpx-ui quota endpoint could not be read, so this box ` +
      `cannot check its weekly usage (${cap}). This is an acpx-ui outage, not a ` +
      `usage reading — it clears when the endpoint answers again.`
    );
  }
  const observed =
    detail.observedWeeklyPercent === undefined
      ? "weekly utilization at or above the cap"
      : `${detail.observedWeeklyPercent.toFixed(1)}% weekly utilization`;
  const age = detail.observationFreshness === "stale" ? ", reading is stale" : "";
  const asOf = detail.capturedAt === undefined ? "" : ` as of ${detail.capturedAt}${age}`;
  const resets =
    detail.resetsAt === undefined
      ? " The hold clears when the weekly window resets."
      : ` The hold clears when the weekly window resets at ${detail.resetsAt}.`;
  return `${prefix}: ${observed}${asOf} (${cap}).${resets}`;
}

// Every Fable-eligible subscription rejects claude-fable-5 with 429 while the
// unified 5h/7d windows are HEALTHY (the per-model "fallback" cap). A SEPARATE
// terminal condition from AllSubscriptionsExhaustedError, whose unified-window
// premise is FALSE here. detailCode 'fable-share-exhausted' is the cross-repo
// contract string; normalizeOutputError reads outputCode+detailCode off the
// AcpxOperationalError base, so it flows through the SAME builder + persist mirror
// as the existing terminal errors with ZERO persist-path changes. Record
// selection is left unchanged so a later turn re-probes and auto-recovers when
// the Fable-share window resets. Only ever thrown when isFableModel(sessionModel).
export class FableShareExhaustedError extends AcpxOperationalError {
  constructor(statuses: string) {
    super(
      `Fable-share limit reached on all subscriptions (per-model fallback cap; ` +
        `unified 5h/7d windows are healthy). ${statuses} — switch to a non-Fable ` +
        `model (e.g. \`--model opus\` / \`sessions set-model opus\`) or wait for the ` +
        `Fable-share window to reset (this Fable-share limit is intermittent — a ` +
        `later turn may succeed).`,
      {
        outputCode: "RUNTIME",
        detailCode: "fable-share-exhausted",
        origin: "runtime",
      },
    );
  }
}

// The turn was served (or is knowably about to be served) BELOW a pinned model
// floor — the API silently downgraded the pinned model (e.g. fable → sonnet)
// under load, which acpx cannot PREVENT (the serving choice is the harness/API's,
// not acpx's) but MUST refuse to silently ACCEPT. Raised in two places under
// `--floor-hard`: (i) the pre-turn probe-gate, when the pinned model probes
// cleanly unavailable (retryable, no prompt submitted); (ii) the post-serve
// check, when the last served assistant model is not the pinned model (the turn
// does NOT settle as end_turn — its content is quarantined behind this terminal).
// detailCode 'model-floor-unmet' is the cross-repo contract string; acpx-ui maps
// it to a dedicated "served below pinned floor" banner. Retryable so a bounded
// auto-retry can re-probe; the record's desired pin is NEVER mutated by this
// error, so a later at-floor serve auto-recovers.
export class ModelFloorUnmetError extends AcpxOperationalError {
  readonly pinnedModel: string;
  readonly servedModel: string | undefined;
  readonly phase: "pre-turn" | "post-serve";

  constructor(params: {
    pinnedModel: string;
    servedModel?: string;
    phase: "pre-turn" | "post-serve";
    detail?: string;
  }) {
    const servedClause =
      params.phase === "pre-turn"
        ? `the pinned model "${params.pinnedModel}" is not servable right now (probed cleanly unavailable)`
        : `the turn was served "${params.servedModel ?? "unknown"}" instead of the pinned model "${params.pinnedModel}"`;
    super(
      `Model floor not met: ${servedClause}. Under --floor-hard, below-floor work is not accepted — ` +
        `the pinned model+effort are unchanged and the session auto-recovers once the pin is served again` +
        (params.detail ? ` (${params.detail})` : "") +
        `.`,
      {
        outputCode: "RUNTIME",
        detailCode: "model-floor-unmet",
        origin: "runtime",
        retryable: true,
      },
    );
    this.pinnedModel = params.pinnedModel;
    this.servedModel = params.servedModel;
    this.phase = params.phase;
  }
}

export function isModelFloorUnmetError(error: unknown): error is ModelFloorUnmetError {
  return error instanceof ModelFloorUnmetError;
}

export function isSessionResumeRequiredError(error: unknown): error is SessionResumeRequiredError {
  return error instanceof SessionResumeRequiredError;
}

// Every same-family subscription target is locked by operator action. Distinct
// from exhausted/quota so retry-exhausted semantics remain untouched.
export class AllSubscriptionsLockedError extends AcpxOperationalError {
  constructor(statuses: string) {
    super(`All compatible subscriptions are locked. ${statuses}`, {
      outputCode: "RUNTIME",
      detailCode: "all-subscriptions-locked",
      origin: "runtime",
    });
  }
}

// `subscriptions remove` targeted the registry's current default. Removing it
// would silently drop every unselected spawn to the raw global ~/.claude, so the
// operator must say what the new default is — `--set-default <id>` to repoint it
// or `--clear-default` to accept the fallthrough deliberately.
export class SubscriptionRemoveDefaultError extends AcpxOperationalError {
  constructor(id: string, candidates: readonly string[]) {
    const suggestion =
      candidates.length > 0
        ? ` Pass --set-default <id> (candidates: ${candidates.join(", ")}) or --clear-default.`
        : " No other profile remains; pass --clear-default to remove it anyway.";
    super(
      `subscription "${id}" is the registry default; refusing to leave the default dangling.${suggestion}`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_REMOVE_DEFAULT",
        origin: "cli",
      },
    );
  }
}

// A `subscriptions remove` flag that must name a DIFFERENT profile (--set-default,
// --reassign) was pointed at the very profile being removed — it would re-point
// straight back at the entry about to disappear.
export class SubscriptionRemoveSelfReferenceError extends AcpxOperationalError {
  constructor(flag: string, id: string, candidates: readonly string[]) {
    const suggestion = candidates.length > 0 ? ` Candidates: ${candidates.join(", ")}.` : "";
    super(
      `${flag} cannot be "${id}" — that is the profile being removed; it needs a different id.${suggestion}`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_REMOVE_SELF_REFERENCE",
        origin: "cli",
      },
    );
  }
}

// `--purge` was asked to delete a dir that is not strictly beneath
// ~/.acpx/subscriptions. A registry entry is just a string on disk, so a
// malformed or hand-edited credentialSource would otherwise turn a routine
// removal into a recursive delete of something else. Refused BEFORE any
// mutation so the operator can fix the entry or re-run without --purge.
export class SubscriptionPurgeOutsideRootError extends AcpxOperationalError {
  constructor(id: string, dir: string, root: string) {
    super(
      `refusing to --purge "${dir}" for "${id}": it is not inside ${root}. ` +
        `Re-run without --purge to drop the registry entry only, then remove the directory yourself.`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_PURGE_OUTSIDE_ROOT",
        origin: "cli",
      },
    );
  }
}

// `subscriptions remove` targeted a profile that live sessions are still pinned
// to. Their persisted session_options.profile would dangle, and applyProfileAuth
// throws on an unknown profile rather than silently spawning under another
// account — so those sessions would fail at their next spawn. Refuse by default;
// `--reassign <id>` re-pins them, `--force` accepts the breakage.
export class SubscriptionRemoveInUseError extends AcpxOperationalError {
  readonly openSessions: number;

  constructor(id: string, openSessions: number, candidates: readonly string[]) {
    const suggestion = candidates.length > 0 ? ` (candidates: ${candidates.join(", ")})` : "";
    super(
      `subscription "${id}" is still pinned by ${openSessions} open session(s); ` +
        `they would fail to spawn once it is gone. ` +
        `Pass --reassign <id> to re-pin them${suggestion}, or --force to remove anyway.`,
      {
        outputCode: "USAGE",
        detailCode: "SUBSCRIPTION_REMOVE_IN_USE",
        origin: "cli",
      },
    );
    this.openSessions = openSessions;
  }
}

// A turn failed because the adapter's Claude login is gated/expired and no
// sibling account has a usable login. NOT quota — detailCode
// 'auth-gated' so acpx-ui renders the existing AuthGatedBanner (keyed on
// lastError.code === 'auth-gated'), never the exhausted/quota one. Sibling of
// AllSubscriptionsExhaustedError; the record's selection is left unchanged so a
// later turn re-probes and auto-recovers once the login is refreshed.
export class BridgeAuthGatedError extends AcpxOperationalError {
  constructor(statuses: string) {
    super(`Claude bridge needs an interactive login on this box. ${statuses}`, {
      outputCode: "RUNTIME",
      detailCode: "auth-gated",
      origin: "runtime",
    });
  }
}

// A manual subscription switch was requested while a turn is in flight on the
// live queue owner. Refused (not queued) — switching mid-stream would tear the
// client down. acpx-ui maps the "turn-in-flight" detailCode to a 409.
export class SubscriptionTurnInFlightError extends AcpxOperationalError {
  constructor() {
    super(
      `Cannot switch subscription while a turn is in flight on this session; wait for the current turn to finish (turn-in-flight).`,
      {
        outputCode: "USAGE",
        detailCode: "TURN_IN_FLIGHT",
        origin: "queue",
      },
    );
  }
}

// `set profile <id>` names a profile not in the registry. Sibling of
// SubscriptionUnknownError for the unified credential-move path.
export class ProfileUnknownError extends AcpxOperationalError {
  constructor(id: string, knownIds?: readonly string[]) {
    noteRegistryRefusal();
    const known =
      knownIds && knownIds.length > 0
        ? ` Known profile ids: ${knownIds.join(", ")}.`
        : " Known profile ids: none.";
    super(`profile "${id}" not found in registry (~/.acpx/subscriptions/registry.json).${known}`, {
      outputCode: "USAGE",
      detailCode: "PROFILE_UNKNOWN",
      origin: "cli",
    });
  }
}

// A `set profile` move was requested across credential classes (e.g. an SDK
// subscription session → a chatgpt profile). The auth layer requires
// a move to stay within the session's adapter/authMode class (chatgpt⟺codex
// vs subscription⟺SDK), so the move is refused before it can wedge the next
// turn's auth.
export class ProfileClassMismatchError extends AcpxOperationalError {
  constructor(params: {
    targetId: string;
    targetAuthMode: string;
    currentId: string;
    currentAuthMode: string;
  }) {
    super(
      `Cannot move session to profile "${params.targetId}" (authMode "${params.targetAuthMode}"): ` +
        `the session's current credential "${params.currentId}" is authMode "${params.currentAuthMode}". ` +
        `A move must stay within the same credential class (subscription↔subscription or chatgpt↔chatgpt).`,
      {
        outputCode: "USAGE",
        detailCode: "PROFILE_CLASS_MISMATCH",
        origin: "cli",
      },
    );
  }
}

// A manual profile move was requested while a turn is in flight on the live
// queue owner. Refused (not queued) — moving mid-stream would tear the client
// down. Shares the "TURN_IN_FLIGHT" detailCode with the subscription path so
// acpx-ui maps it to the same 409.
export class ProfileTurnInFlightError extends AcpxOperationalError {
  constructor() {
    super(
      `Cannot move the session to a different credential while a turn is in flight on this session; wait for the current turn to finish (turn-in-flight).`,
      {
        outputCode: "USAGE",
        detailCode: "TURN_IN_FLIGHT",
        origin: "queue",
      },
    );
  }
}

/** brick e18c10a3 — why a mid-turn set could not be accepted for the next turn. */
function unvouchedSuffix(reason: string | undefined): string {
  return reason ? ` and the session record cannot vouch for the value (${reason})` : "";
}

// A manual `set model` (CLI verb) was requested while a turn is in flight on the
// live queue owner AND the session record cannot vouch for the value (brick
// e18c10a3: a value the record vouches for is accepted for the next turn instead —
// `reason` names why this one is not). Shares the "TURN_IN_FLIGHT" detailCode with
// the subscription/profile paths so acpx-ui maps it to the same 409.
export class ModelTurnInFlightError extends AcpxOperationalError {
  constructor(reason?: string) {
    super(
      `Cannot change the model while a turn is in flight on this session${unvouchedSuffix(reason)}; wait for the current turn to finish (turn-in-flight).`,
      {
        outputCode: "USAGE",
        detailCode: "TURN_IN_FLIGHT",
        origin: "queue",
      },
    );
  }
}

// A manual `set <configId>` (CLI verb, recycle path — e.g. thinking depth via
// `set effort`) was requested while a turn is in flight on the live queue owner.
// Refused for the same reason as ModelTurnInFlightError; same 409 contract.
export class ConfigOptionTurnInFlightError extends AcpxOperationalError {
  constructor(configId: string, reason?: string) {
    super(
      `Cannot change config option "${configId}" while a turn is in flight on this session${unvouchedSuffix(reason)}; wait for the current turn to finish (turn-in-flight).`,
      {
        outputCode: "USAGE",
        detailCode: "TURN_IN_FLIGHT",
        origin: "queue",
      },
    );
  }
}

/**
 * brick://874fee67 — the session's agent advertises no `outputStyle` config
 * option, so a style would be persisted and then silently ignored.
 *
 * Support is derived from the live ADVERTISEMENT, never from the agent name: a
 * name check would call a claude session on a not-yet-updated adapter
 * "supported" and hand the user a control that does nothing. Codex lands here
 * with no special-casing anywhere, which is the point.
 */
export class OutputStyleNotSupportedError extends AcpxOperationalError {
  constructor(agent: string) {
    super(
      `Agent "${agent}" does not support output styles (it advertises no "outputStyle" config option).`,
      { outputCode: "USAGE", detailCode: "UNSUPPORTED_ADAPTER", origin: "queue" },
    );
  }
}

/**
 * brick://874fee67 — the requested style is not one the session's agent offers.
 *
 * ⚠️ This error exists because CLAUDE CODE ITSELF DOES NOT VALIDATE: it accepts
 * any string and echoes it back as the active style (measured). Without this
 * refusal a typo produces a session that reports a style it does not have, on
 * every surface. Never relax it into a warning.
 */
export class OutputStyleUnknownError extends AcpxOperationalError {
  constructor(requested: string, available: string[]) {
    super(`Unknown output style "${requested}"; this session offers: ${available.join(", ")}.`, {
      outputCode: "USAGE",
      detailCode: "UNKNOWN_OUTPUT_STYLE",
      origin: "queue",
    });
  }
}

export class SessionModeReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_MODE_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class SessionModelReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_MODEL_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class SessionConfigOptionReplayError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "SESSION_CONFIG_OPTION_REPLAY_FAILED",
      origin: "acp",
      ...options,
    });
  }
}

export class ClaudeAcpSessionCreateTimeoutError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "TIMEOUT",
      detailCode: "CLAUDE_ACP_SESSION_CREATE_TIMEOUT",
      origin: "acp",
      ...options,
    });
  }
}

export class CopilotAcpUnsupportedError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "COPILOT_ACP_UNSUPPORTED",
      origin: "acp",
      ...options,
    });
  }
}

export class AuthPolicyError extends AcpxOperationalError {
  constructor(message: string, options?: AcpxErrorOptions) {
    super(message, {
      outputCode: "RUNTIME",
      detailCode: "AUTH_REQUIRED",
      origin: "acp",
      ...options,
    });
  }
}

export class QueueConnectionError extends AcpxOperationalError {}

export class QueueProtocolError extends AcpxOperationalError {}

export class PermissionDeniedError extends AcpxOperationalError {}

export class PermissionPromptUnavailableError extends AcpxOperationalError {
  constructor() {
    super("Permission prompt unavailable in non-interactive mode");
  }
}
