import type {
  AgentCapabilities,
  AnyMessage,
  McpServer,
  RequestPermissionRequest,
  SessionNotification,
  SessionConfigOption,
  SessionInfo,
  SetSessionConfigOptionResponse,
  StopReason,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { CostUnit, SessionCostFigure } from "./models/cost-provenance.js";
import type { ReapReport } from "./process-tree-reap.js";
import type { DepthProjection } from "./session/depth-projection.js";
export type { McpServer, SessionNotification } from "@agentclientprotocol/sdk";
import type { AgentSessionContext, EffectiveAccountMetadata } from "./acp/auth-env.js";
import type { LastTurnProviderBreadcrumb } from "./acp/openrouter-attribution.js";
import type { RoutingPolicyWarningBreadcrumb } from "./acp/openrouter-provider-policy.js";
import type { SleepingPlanState } from "./pod/create-plan.js";
import type { RecordPidIdentity } from "./process-identity.js";
import type { PromptInput } from "./prompt-content.js";
import type { ForkCompactionState } from "./session/fork-compaction.js";

export type AcpPermissionRequest = {
  sessionId: string;
  raw: RequestPermissionRequest;
  inferredKind: ToolKind | undefined;
};

export type AcpPermissionDecision =
  | { outcome: "allow_once" }
  | { outcome: "allow_always" }
  | { outcome: "reject_once" }
  | { outcome: "reject_always" }
  | { outcome: "cancel" };

export const EXIT_CODES = {
  SUCCESS: 0,
  ERROR: 1,
  USAGE: 2,
  TIMEOUT: 3,
  NO_SESSION: 4,
  PERMISSION_DENIED: 5,
  /** Temporary, nothing ran — the box has no memory for it (`acpx capacity --need`), as `workbench-exec`'s 75. */
  CAPACITY: 75,
  INTERRUPTED: 130,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/**
 * `detailCode` of a NO_SESSION refusal for a seat address that resolves to no holder
 * (unknown, closed or vacant seat — `resolveSeatActiveHolder`). The output layer gives it
 * a SEAT hint instead of the generic "start a fresh session with `sessions new`": a fresh
 * session mints a NEW seat, so that retry fails again and leaves a stray session behind
 * (brick e7c106cc).
 */
export const SEAT_UNRESOLVED_DETAIL_CODE = "SEAT_UNRESOLVED";

export const OUTPUT_FORMATS = ["text", "json", "quiet"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

// Claude thinking-depth vocabulary for the `--reasoning-effort` spawn flag. The
// value lands on the record as `acpx.desired_config_options.effort`; creation
// then maps it onto the child model's advertised/safe `effort` levels before any
// live config mutation.
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const PERMISSION_MODES = ["approve-all", "approve-reads", "deny-all"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * THE ENFORCED PERMISSION MODE — one value, and the only one any surface sees.
 *
 * Daniel, 2026-09-03 23:17:00Z (program DECISIONS.md row "7 (amended)"): agents
 * must *"always have our permissions"*; approve-all is *"the enforced default,
 * NOT a per-spawn flag"*. The dev box is the boundary — an agent may do what its
 * own process may do.
 *
 * ⚠️ **Change it HERE, never at a surface, and never by adding a second
 * default.** Every consumer reaches it through {@link enforcePermissionMode}.
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "approve-all";

/**
 * THE POLICY SOURCE for brick https://acpx.devbox.nativai.de/?brick=a4369a7e.
 *
 * ## The property, which is deliberately NOT a list of surfaces
 *
 * **NO FLAG REDUCES PERMISSIONS AT ANY SURFACE, PRESENT OR FUTURE.**
 *
 * It is stated as a property rather than as an enumeration because the
 * enumeration was tried and was wrong twice in one night: the ruling first named
 * `session/request_permission` alone, then `session/request_permission` +
 * `terminal/create` — and the FILESYSTEM (`fs/write_text_file`) was a third,
 * found only by a test going red. `AcpClient.refreshRuntimePermissionPolicy`
 * fans `this.options.permissionMode` out to `filesystem` AND `terminalManager`,
 * and `resolvePermissionRequestFromMode` reads the same field, so "how many
 * surfaces are there" is a question nobody should have to answer correctly.
 *
 * ## How it is enforced BY CONSTRUCTION
 *
 * `AcpClient` never *stores* a reducing mode: this function is applied at the
 * two — and only two — places `this.options.permissionMode` is written (the
 * constructor's option normalisation, and `updateRuntimeOptions`). Every READ of
 * that field therefore yields the enforced value, including reads that do not
 * exist yet. **A new permission surface inherits the guarantee without anyone
 * remembering this decision**, which is the whole point.
 *
 * ⚠️ **DO NOT "fix" this by patching the known consumers instead.** Updating
 * `FileSystemHandlers`, `TerminalManager` and the permission resolver one by one
 * looks like the same change and is not: it reproduces the four-copies defect
 * B0.1b spent a night collapsing, and it is exactly how the fifth surface gets
 * missed. `test/permission-property.test.ts` asserts the property behaviourally
 * — it drives the real surfaces — so a per-surface patch that misses one goes
 * red rather than passing.
 *
 * ⚠️ **DO NOT re-gate the `session/request_permission` short-circuit on `mode`**
 * (`src/permissions.ts`). That short-circuit is unconditional by Daniel's ruling,
 * and re-gating it wears the appearance of a consistency fix while reversing the
 * decision; its own carrier comment says so.
 *
 * ## The flags are NOT removed and are NOT silently ignored
 *
 * `--deny-all` / `--approve-reads` still parse, still reject being combined, and
 * now emit one parse-time warning saying they are inert (`resolvePermissionMode`,
 * `src/cli/flags.ts`). Accepting a flag and quietly doing nothing is the IR-2
 * family this programme has spent a night eliminating; saying so out loud is what
 * turns a lying flag into an honest one.
 *
 * `requested` is accepted and deliberately unused — the parameter exists so call
 * sites read as *"the requested mode, enforced"* rather than as an unexplained
 * constant, and so the one place that decides can be found by its callers.
 */
export function enforcePermissionMode(_requested?: PermissionMode): PermissionMode {
  return DEFAULT_PERMISSION_MODE;
}

/** `true` when a mode would reduce permissions, i.e. when the enforcement bites. */
export function isReducingPermissionMode(mode: PermissionMode | undefined): boolean {
  return mode !== undefined && mode !== DEFAULT_PERMISSION_MODE;
}

export const AUTH_POLICIES = ["skip", "fail"] as const;
export type AuthPolicy = (typeof AUTH_POLICIES)[number];

export const NON_INTERACTIVE_PERMISSION_POLICIES = ["deny", "fail"] as const;
export type NonInteractivePermissionPolicy = (typeof NON_INTERACTIVE_PERMISSION_POLICIES)[number];

export const PERMISSION_POLICY_ACTIONS = ["approve", "deny", "escalate"] as const;
export type PermissionPolicyAction = (typeof PERMISSION_POLICY_ACTIONS)[number];

export type PermissionPolicy = {
  autoApprove?: string[];
  autoDeny?: string[];
  escalate?: string[];
  defaultAction?: PermissionPolicyAction;
};

export type PermissionEscalationEvent = {
  type: "permission_escalation";
  sessionId: string;
  toolCallId: string;
  toolName?: string;
  toolTitle: string;
  toolInput?: unknown;
  toolKind?: ToolKind;
  action: "escalate";
  matchedRule?: string;
  message: string;
  timestamp: string;
};

export const SESSION_RESUME_POLICIES = ["allow-new", "same-session-only"] as const;
export type SessionResumePolicy = (typeof SESSION_RESUME_POLICIES)[number];

export const OUTPUT_STREAMS = ["prompt", "control"] as const;
export type OutputStream = (typeof OUTPUT_STREAMS)[number];
export type AcpJsonRpcMessage = AnyMessage;
export type AcpMessageDirection = "outbound" | "inbound";

export const OUTPUT_ERROR_CODES = [
  "NO_SESSION",
  "TIMEOUT",
  "PERMISSION_DENIED",
  "PERMISSION_PROMPT_UNAVAILABLE",
  "RUNTIME",
  "USAGE",
  /** The create gate refused for memory (CONCEPTION f7587c86 §8.2): exit 75, nothing started. */
  "CAPACITY",
] as const;
export type OutputErrorCode = (typeof OUTPUT_ERROR_CODES)[number];

export const OUTPUT_ERROR_ORIGINS = ["cli", "runtime", "queue", "acp"] as const;
export type OutputErrorOrigin = (typeof OUTPUT_ERROR_ORIGINS)[number];

export const QUEUE_ERROR_DETAIL_CODES = [
  "QUEUE_OWNER_CLOSED",
  "QUEUE_OWNER_SHUTTING_DOWN",
  "QUEUE_OWNER_OVERLOADED",
  "QUEUE_OWNER_GENERATION_MISMATCH",
  "QUEUE_REQUEST_INVALID",
  "QUEUE_REQUEST_PAYLOAD_INVALID_JSON",
  "QUEUE_ACK_MISSING",
  "QUEUE_DISCONNECTED_BEFORE_ACK",
  "QUEUE_DISCONNECTED_BEFORE_COMPLETION",
  "QUEUE_PROTOCOL_INVALID_JSON",
  "QUEUE_PROTOCOL_MALFORMED_MESSAGE",
  "QUEUE_PROTOCOL_UNEXPECTED_RESPONSE",
  "QUEUE_NOT_ACCEPTING_REQUESTS",
  "QUEUE_OWNER_RELEASING",
  "QUEUE_OWNER_UNREACHABLE",
  "QUEUE_OWNER_FOREIGN",
  "QUEUE_OWNER_IDENTITY_UNVERIFIED",
  "QUEUE_OWNER_SUPERSEDED",
  "QUEUE_CONTROL_REQUEST_FAILED",
  "QUEUE_RUNTIME_PROMPT_FAILED",
] as const;
export type QueueErrorDetailCode = (typeof QUEUE_ERROR_DETAIL_CODES)[number];

export type OutputErrorAcpPayload = {
  code: number;
  message: string;
  data?: unknown;
};

export type AutomationEligibilitySource =
  | "five-hour-reset"
  | "weekly-reset"
  | "unlock"
  | "policy-change";

/** Additive JSON-RPC data for the pre-provider automatic-capacity terminal. */
export type AutomationCapacityReservedDetail = {
  code: "automation-capacity-reserved";
  accountId: string;
  accountLabel: string;
  weeklyPercentUsed: number;
  effectiveWeeklyCeiling: number;
  reservedPercent: number;
  providerSubmitted: false;
  lastCheckedAt: string;
  weeklyResetAt?: string;
  nextAutomationEligibleAt?: string;
  nextEligibilityAccountId?: string;
  nextEligibilityAccountLabel?: string;
  nextEligibilitySource?: AutomationEligibilitySource;
};

/** Why the create gate refused (CONCEPTION f7587c86 §8.2) — the `reason=` token on stderr. */
export type CapacityRefusalReason =
  | "no_room_for_build"
  | "no_capacity"
  | "memory_pressure"
  | "node_pressure"
  | "cpu_pressure"
  | "admission_busy"
  // C7.2 — the pod plane (a pod is on its way / no pod can be started now).
  | "pod_starting"
  | "agent_cap";

/**
 * Additive JSON-RPC data of a capacity refusal. `capacity` is the same snapshot `acpx capacity
 * --format json` prints (absent only for `admission_busy`, which never took a reading).
 */
export type CapacityRefusalDetail = {
  reason: CapacityRefusalReason;
  nothingStarted: true;
  retryAfterS: number;
  /** Automation sessions queued for room at decision time (`queued_ahead=` on the token line). */
  queuedAhead: number;
  capacity?: unknown;
  /**
   * A WAKE refusal only (brick 2b3b259f, CONCEPTION §5.2): the refusal's sentences — every line
   * after the token line, joined by `\n` — as the one product text every surface relays.
   */
  message?: string;
  /**
   * `pod_starting` / `agent_cap` / `admission_busy` of a session's pod only (brick ee9980e3): does the
   * sentence promise a hold? `true` = atrium's delivery runner (`--message-id`) is the caller and holds the item;
   * `false` = the CLI had no holder and said so (NOT queued). Absent = the refusal promises nothing.
   */
  queued?: boolean;
  /** A WAKE refusal only: the released session that was not started. */
  wake?: { sessionId: string; seatId: string | null };
  /** `pod_starting` / `agent_cap` only (C7.2): the fields of the token line beyond the common ones. */
  pod?: { phase?: string; why?: string; live?: number; cap?: number; box?: string };
  /**
   * The C7.2 token line, repeated in JSON (`error.data.tokenLine`) like the placement refusals do. In text mode
   * it is NOT necessarily the first stderr line (A-53): a reader finds it by its head — the first line that
   * begins `acpx: REFUSED ` (exit 75 or 2) or `acpx: ROUTED ` / `acpx: CALL_HOME ` (exit 1) — and skips the
   * progress lines and warnings before it.
   */
  tokenLine?: string;
  /**
   * `admission_busy` of the pod plane only (brick 9c316c74 F4): WHICH leg of "the broker or the Kubernetes API server
   * did not answer" refused — one of `ADMISSION_BUSY_LEGS` (`src/pod/pod-refusal.ts`; `admissionBusyLegOf` reads it
   * back as that union). A plain string here because `types.ts` is the wire shape and cannot import from the pod
   * plane. Never on the token line: the line is byte-identical to what it was before the field existed.
   */
  detail?: string;
};

/**
 * Local-box Codex subscription-cap admission result. This intentionally names
 * neither an account nor a fleet: the observation comes from the submitting
 * box's acpx-ui quota endpoint.
 */
export type CodexSubscriptionCapDetail = {
  code: "codex-subscription-cap";
  providerSubmitted: false;
  weeklyCapPercent: number;
  /**
   * Only two hold reasons exist, and the narrowness is the point: a hold is
   * either positive evidence of breach ("at-cap") or a dependency outage
   * ("read-failed"). The retired "stale" | "elapsed" | "absent" values were all
   * states that occur precisely when Codex has NOT run recently — the one moment
   * the gate must not block — and holding on them deadlocked the cap
   * permanently. See `src/runtime/engine/codex-subscription-cap.ts`.
   * Records persisted before 2026-09-28 may still carry the retired values.
   */
  status: "at-cap" | "read-failed";
  observedWeeklyPercent?: number;
  capturedAt?: string;
  /** Reported freshness of `capturedAt`; never a hold reason on its own. */
  observationFreshness?: "fresh" | "stale";
  /** ISO reset of the weekly window — when an at-cap hold clears by itself. */
  resetsAt?: string;
};

export type PermissionStats = {
  requested: number;
  approved: number;
  denied: number;
  cancelled: number;
};

export type ClientOperationMethod =
  | "fs/read_text_file"
  | "fs/write_text_file"
  | "terminal/create"
  | "terminal/output"
  | "terminal/wait_for_exit"
  | "terminal/kill"
  | "terminal/release";

export type ClientOperationStatus = "running" | "completed" | "failed";

export type ClientOperation = {
  method: ClientOperationMethod;
  status: ClientOperationStatus;
  summary: string;
  details?: string;
  timestamp: string;
};

export type SessionEventLog = {
  active_path: string;
  segment_count: number;
  max_segment_bytes: number;
  max_segments: number;
  last_write_at?: string;
  last_write_error?: string | null;
};

export type PerfMetricSummary = {
  count: number;
  totalMs: number;
  maxMs: number;
};

export type PerfMetricsSnapshot = {
  counters: Record<string, number>;
  timings: Record<string, PerfMetricSummary>;
  gauges: Record<string, number>;
};

export type OutputFormatterContext = {
  sessionId: string;
};

export type OutputPolicy = {
  format: OutputFormat;
  jsonStrict: boolean;
  suppressReads: boolean;
  suppressNonJsonStderr: boolean;
  queueErrorAlreadyEmitted: boolean;
  suppressSdkConsoleErrors: boolean;
};

export type OutputErrorEmissionPolicy = {
  queueErrorAlreadyEmitted: boolean;
};

export interface OutputFormatter {
  setContext(context: OutputFormatterContext): void;
  onAcpMessage(message: AcpJsonRpcMessage): void;
  onError(params: {
    code: OutputErrorCode;
    detailCode?: string;
    origin?: OutputErrorOrigin;
    message: string;
    retryable?: boolean;
    acp?: OutputErrorAcpPayload;
    effectiveAccount?: EffectiveAccountMetadata;
    automationCapacityReserved?: AutomationCapacityReservedDetail;
    codexSubscriptionCap?: CodexSubscriptionCapDetail;
    capacityRefusal?: CapacityRefusalDetail;
    timestamp?: string;
  }): void;
  onPermissionEscalation(event: PermissionEscalationEvent): void;
  flush(): void;
}

export type AcpClientOptions = {
  agentCommand: string;
  cwd: string;
  mcpServers?: McpServer[];
  permissionMode: PermissionMode;
  nonInteractivePermissions?: NonInteractivePermissionPolicy;
  permissionPolicy?: PermissionPolicy;
  authCredentials?: Record<string, string>;
  authPolicy?: AuthPolicy;
  terminal?: boolean;
  suppressSdkConsoleErrors?: boolean;
  verbose?: boolean;
  /** One type with the env builder's (P3a §6): a field added there is a field here. */
  sessionContext?: AgentSessionContext;
  /**
   * P3a §4.5 (C11 refuse) — set ONLY by the two creates that host an agent conversation
   * (`createSessionWithClient`, `acpx exec`), to `isOsCompatLinkInPlace()`. When true, a primer that
   * fails at THIS client's creating render (claude/codex `session/new`, pi's config dir) is retried
   * once and then the create throws `OsPrimerRequiredError`. Never inferred from `acpxRecordId === ""`:
   * model-probe and advertisement spawns carry that marker too and must never refuse.
   */
  requireOsPrimer?: boolean;
  sessionOptions?: {
    model?: string;
    /**
     * brick://ab3bf660 (W7-L12) — provenance of `model` for THIS invocation, one
     * of the `ModelSource` flat-string values ("explicit" iff `--model` was on the
     * command line). Travels PAIRED with `model` so the apply-tier Fable belt can
     * judge how the pin arrived NOW rather than reading the record's creation-time
     * value, which on a prompt to an existing session is stale by construction.
     */
    modelSource?: string;
    allowedTools?: string[];
    /**
     * Tool names the Claude Code adapter must refuse regardless of `allowedTools`
     * (e.g. blocking self-scheduling tools like `ScheduleWakeup`/`CronCreate` at
     * the spawn caller — the adapter and acpx cannot tell "the model chose this"
     * from "the operator typed this", only the spawn site can). Forwarded
     * verbatim to `claude-agent-acp`, which merges it with its own hardcoded
     * `["AskUserQuestion"]` — acpx never hardcodes a block list of its own.
     */
    disallowedTools?: string[];
    /**
     * Skill names the Claude Agent SDK exposes to the model as a context filter
     * (NOT a sandbox — omitting this is not "skills off"). `skills: []` is the
     * documented way to strip skill descriptions from context; pair it with
     * `disallowedTools: ["Skill"]` to also block the Skill tool itself.
     */
    skills?: string[];
    maxTurns?: number;
    systemPrompt?: string | { append: string };
    subscription?: string;
    profile?: string;
    /**
     * brick://874fee67 — the Claude Code output style this session's query must
     * be BUILT with. Unlike every other option here it has no live-apply path at
     * all: the style is only ever honoured through the adapter's creation
     * settings, so it must travel in the `session/new` and resume `_meta`.
     */
    outputStyle?: string;
  };
  onAcpMessage?: (direction: AcpMessageDirection, message: AcpJsonRpcMessage) => void;
  onAcpOutputMessage?: (direction: AcpMessageDirection, message: AcpJsonRpcMessage) => void;
  onSessionUpdate?: (notification: SessionNotification) => void;
  onClientOperation?: (operation: ClientOperation) => void;
  onPermissionEscalation?: (event: PermissionEscalationEvent) => void;
  onPermissionRequest?: (
    req: AcpPermissionRequest,
    ctx: { signal: AbortSignal },
  ) => Promise<AcpPermissionDecision | undefined>;
};

export const SESSION_RECORD_SCHEMA = "acpx.session.v1" as const;

/** The `SessionRecord` key under which the unknown top-level fields of a record travel (A-65). */
export const UNKNOWN_TOP_LEVEL_FIELDS: unique symbol = Symbol.for(
  "acpx.session-record.unknown-top-level-fields",
);
export type SessionMessageImage = {
  source: string;
  size?: {
    width: number;
    height: number;
  } | null;
};

export type SessionMessageAudio = {
  source: string;
  mime_type: string;
};

export type SessionUserContent =
  | {
      Text: string;
    }
  | {
      Mention: {
        uri: string;
        content: string;
      };
    }
  | {
      Image: SessionMessageImage;
    }
  | {
      Audio: SessionMessageAudio;
    };

export type SessionToolUse = {
  id: string;
  name: string;
  raw_input: string;
  input: unknown;
  is_input_complete: boolean;
  thought_signature?: string | null;
};

export type SessionToolResultContent =
  | {
      Text: string;
    }
  | {
      Image: SessionMessageImage;
    };

export type SessionToolResult = {
  tool_use_id: string;
  tool_name: string;
  is_error: boolean;
  content: SessionToolResultContent;
  output?: unknown;
};

export type SessionAgentContent =
  | {
      Text: string;
    }
  | {
      Thinking: {
        text: string;
        signature?: string | null;
      };
    }
  | {
      RedactedThinking: string;
    }
  | {
      ToolUse: SessionToolUse;
    };

export type SessionUserMessage = {
  id: string;
  content: SessionUserContent[];
  /**
   * Claude transcript record uuid this messages_log entry corresponds to
   * (durable byway-fork provenance). Stamped from the steer ack
   * `_meta.steerBoundaryUuid`, or inherited from the immediately preceding
   * entry as a deterministic fallback. Absent on the very first User entry
   * (no predecessor) → fork falls back to the legacy index path.
   */
  claude_uuid?: string;
};

/**
 * Structured terminal-turn-error marker (FIX-A). When a turn ends in a terminal
 * error (all-subscriptions-exhausted / auth-gated / turn-ending rate_limit /
 * future kinds), acpx mirrors it into the conversation as a synthetic Agent
 * message so a child that dies on such an error AND its spawner are TOLD in
 * `.messages.ndjson` (not only `.stream.ndjson`, which is human/UI-only). This
 * marker carries the normalized cross-repo `detail_code` so an agent reading
 * `messages.ndjson` can classify the failure programmatically; the human-readable
 * message is also rendered as an Agent `Text` block ("⚠ turn failed: <message>").
 *
 * Snake_case throughout — the persisted-key policy (`persisted-key-policy.ts`)
 * requires it, and the class-agnostic mirror maps `normalizeOutputError`'s camelCase
 * fields onto these keys once at the write site.
 */
export type SessionTerminalError = {
  message: string;
  detail_code?: string;
  output_code?: string;
  origin?: string;
  retryable?: boolean;
};

export type SessionAgentMessage = {
  content: SessionAgentContent[];
  tool_results: Record<string, SessionToolResult>;
  reasoning_details?: unknown;
  /**
   * Claude transcript record uuid of the last record streamed into this
   * entry (durable byway-fork provenance). Stamped last-wins from
   * `update._meta.claudeUuid`.
   *
   * ⚠️ THE WIRE FIELD IS camelCase `claudeUuid`; THE PERSISTED FIELD IS
   * snake_case `claude_uuid`, AND THEY MUST NOT BE UNIFIED. The ACP update
   * carries `_meta.claudeUuid` (claude-agent-acp's format — changing it would
   * need a lockstep two-repo deploy), while `persisted-key-policy.ts` requires
   * `/^[a-z][a-z0-9_]*$/` for every persisted key. `conversation-model.ts`
   * maps one onto the other at the read site, the same way `SessionTerminalError`
   * maps `normalizeOutputError`'s camelCase fields. Persisting the wire spelling
   * instead made `serializeSessionRecordForDisk` throw, which SILENTLY STOPPED
   * THE SESSION RECORD FROM BEING WRITTEN for the rest of the session — 33
   * sessions on 2026-09-22 (brick://94b6f8fb). Guarded by
   * `scripts/lint-persisted-key-casing.ts`, whose fixture carries a provenance
   * message for exactly this reason.
   */
  claude_uuid?: string;
  /**
   * Present only on a synthetic terminal-error entry (FIX-A). Absent on every
   * normal streamed Agent turn.
   */
  terminal_error?: SessionTerminalError;
  /**
   * Marks an Agent entry that acpx MIRRORED into the log as a system breadcrumb
   * rather than a real model turn — the implicit-Fable→opus guard notice
   * (brick://5bac5564), the fable→opus degrade notice (brick://4d517be2), and
   * the below-floor serve warning. It carries NO conversation the adapter ever
   * produced, so the fallback-safety gate must not treat it as irreplaceable
   * history — see `sessionHasRealAgentTurn` (brick://de3645c6; breadcrumb set
   * completed by brick://509b4ee1). Absent on every real streamed Agent turn.
   * Every acpx-authored breadcrumb builder MUST set this — an untagged
   * breadcrumb pushed before a fresh session's first successful turn makes that
   * session permanently unpromptable on its cold resume (-32002 → fallback
   * refused). The FIX-A `terminal_error` mirror is deliberately NOT tagged: a
   * terminal error reflects a real prompt attempt and must keep surfacing loudly.
   */
  synthetic?: true;
  /**
   * brick 7312b7d5 K5-2 — the machine marker of acpx ending (or holding back for) a session's
   * background tasks outside the caller's own output. Present only on that synthetic entry.
   * ⚠️ snake_case throughout (CONCEPTION Amendment A-1): this entry is persisted, and the persisted-key
   * policy throws — silently stopping the record's writes — on any camelCase key, in this build and
   * in every older acpx writer still on the fleet.
   */
  acpx_event?: SessionAcpxEvent;
};

/** brick 7312b7d5 K5-2 — see {@link SessionAgentMessage.acpx_event}. */
export type SessionAcpxEvent = {
  kind: "background_tasks_ended" | "setting_pending";
  reason: string;
  at: string;
  /** One person-facing sentence. */
  summary: string;
  /** Profile ids, or model ids for a fable-degrade. */
  from?: string;
  to?: string;
  tasks: Array<{
    task_id: string;
    task_type: string;
    tool_name?: string;
    description: string;
    consented: boolean;
  }>;
  reap?: {
    measured: boolean;
    task_processes: number;
    survivors: number;
    survivor_pids: number[];
    skipped?: string;
  };
  /** `setting_pending`: which setting waits, its waiting value, and the task ids it waits for. */
  setting?: string;
  value?: unknown;
  waiting_for?: string[];
};

export type SessionMessage =
  | {
      User: SessionUserMessage;
    }
  | {
      Agent: SessionAgentMessage;
    }
  | "Resume";

export type SessionTokenUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

export type AgentProgressPhase = "thinking" | "responding" | "tool_calling" | "idle";

export type AgentProgressTokens = {
  reasoning?: number;
  output?: number;
  input?: number;
  total?: number;
};

export type AgentProgress = {
  phase: AgentProgressPhase;
  label?: string;
  tokens?: AgentProgressTokens;
  final?: boolean;
  source?: string;
};

export type SessionConversation = {
  title?: string | null;
  messages: SessionMessage[];
  updated_at: string;
  cumulative_token_usage: SessionTokenUsage;
  request_token_usage: Record<string, SessionTokenUsage>;
};

export type SessionMessagesLogState = {
  v: 1;
  count: number;
  base_index: number;
  bytes: number;
};

export type SessionOwnerOptions = {
  permission_mode: PermissionMode;
  non_interactive_permissions?: NonInteractivePermissionPolicy;
  auth_policy?: AuthPolicy;
  terminal?: boolean;
};

/** `acpx.context_fill` — see `SessionAcpxState.context_fill`. */
export type SessionContextFill = {
  used_tokens: number;
  window_tokens: number;
  compaction_tokens?: number;
};

/**
 * `acpx.sleeping` (UMQ K7, CONCEPTION §6) — the session exists but no agent has ever run: the record
 * carries `acpSessionId: ""` until the first wake materialises it (`runtime/engine/reconnect.ts`)
 * and deletes this field. `fork.from` = the template record the first wake forks. In pod mode it
 * carries the whole create plan (C1.3, `src/pod/create-plan.ts`).
 */
export type SessionSleepingState = SleepingPlanState;

export type SessionAcpxState = {
  /** See {@link SessionSleepingState}. Present only until the first wake. */
  sleeping?: SessionSleepingState;
  /** `sessions copy --compact`: see `src/session/fork-compaction.ts`. Present until the compaction starts. */
  fork_compaction?: ForkCompactionState;
  reset_on_next_ensure?: boolean;
  current_mode_id?: string;
  desired_mode_id?: string;
  desired_config_options?: Record<string, string>;
  current_model_id?: string;
  /**
   * brick://874fee67 — the output style THE CURRENT LIVE QUERY WAS BUILT WITH.
   * RUNTIME-OBSERVED STATE, not a user option: it is written by the owner at the
   * moment it hands the resolved options to the adapter (session/new or
   * session/load), which is why it lives on `acpx` beside `current_model_id`
   * rather than inside `session_options`.
   *
   * It exists so a style change is never SILENTLY FORGOTTEN. "A change is
   * pending" is a DERIVED comparison — `normalize(session_options.output_style)
   * !== normalize(applied_output_style)`, `normalize(x) = (x ?? "default").trim()`
   * — never a remembered flag and never an IPC message to the owner. A lost
   * message, a lost socket or a dead owner can then only make the recycle LATE,
   * never make the change vanish: forgetting would require desired and applied to
   * AGREE while the query was built with something else, and this field is
   * written by the same code that builds the query.
   *
   * ⚠️ Do NOT label a UI chip from the harness's `output_style` readback and call
   * it "applied" — that readback is unvalidated inbound and disconnected from
   * behaviour outbound. `applied` is OUR action record; keep the names distinct
   * all the way to the client (spec §7).
   *
   * Stamped UNCONDITIONALLY, including for the default: an absent value on a live
   * session is indistinguishable from "unknown" and would force a spurious recycle.
   */
  applied_output_style?: string;
  /**
   * brick://874fee67 F6 — an output style the agent DECLINED for the current
   * query (e.g. a custom style that does not exist under the subscription this
   * session failed over to). Runtime-observed, like `applied_output_style`.
   *
   * It exists so the record can be HONEST about a refusal without spinning: with
   * only desired/applied, stamping the truthful `applied = "default"` after a
   * decline leaves `desired != applied` forever, and the pending predicate would
   * recycle the owner on every turn boundary trying to apply something the agent
   * has already refused. Recording WHICH value was refused lets `pending`
   * distinguish "not yet applied" from "applied-attempt refused".
   *
   * Cleared whenever a style is accepted, and bypassed the moment the user picks
   * a DIFFERENT style — a new choice is always worth one attempt.
   */
  refused_output_style?: string;
  /** Fix A (brick 92a994a0): the context-window size (in tokens) the adapter
   *  last reported for `context_window_model_id`, round-tripped back to the
   *  adapter on resume as `_meta.claudeCode.contextWindowSizeHint` so a restored
   *  session reports the correct window from its first post-resume usage_update
   *  instead of re-guessing 200k. Tagged with the observing model so a model
   *  switch invalidates it: a resume only injects the hint while the tag still
   *  matches `current_model_id`, never carrying a stale 1M across a 1M→200k
   *  switch. */
  context_window_size?: number;
  context_window_model_id?: string;
  available_models?: string[];
  available_commands?: string[];
  progress?: AgentProgress;
  config_options?: SessionConfigOption[];
  owner_options?: SessionOwnerOptions;
  /**
   * The session's cost, with its PROVENANCE (brick 5026423b).
   *
   * ⚠️ `amount === 0` and "free" are INDEPENDENT facts and the type permits any
   * pairing — a consumer must key on `provenance`, never on `amount === 0`. A
   * `$0.00` that is really `unpriced` is the defect this field exists to make
   * impossible to render as free.
   */
  cost?: SessionCostFigure;
  /**
   * The priced units behind {@link cost}, one per assistant message, each
   * carrying THE RATES IN FORCE WHEN IT WAS OBSERVED.
   *
   * ⚠️ The rates are stored rather than looked up at read time on purpose: a cold
   * catalogue cache makes every model look price-less, so re-pricing on read
   * would flap a correctly-`computed` session to `unpriced` and back with cache
   * weather. See `src/session/cost-ingest.ts`.
   */
  cost_units?: CostUnit[];
  /**
   * Per-turn SERVED truth (brick://07dd62c9): what was actually served, as
   * opposed to what was pinned. LIVE observation, deliberately kept SEPARATE
   * from the desired pin (`current_model_id` / `session_options.model`): under
   * load the API can serve a cheaper model than the pin, and this field records
   * that fact without ever mutating the pin.
   *
   * ⚠️ **THERE ARE TWO PRODUCERS AND THEY MEAN DIFFERENT THINGS BY `effort`.**
   * `source` is what tells them apart, and exactly one runs per record — the
   * agent family is the gate that guarantees it:
   *
   * | `source` | producer | what `effort` means |
   * |---|---|---|
   * | `claude-transcript` | `captureServedState` (`src/session/model-floor.ts`), post-turn, from the last `assistant.message.model` in the Claude transcript | **DERIVED from the served model** (effort follows model), not an independent observation |
   * | `depth-projection` | `recordDepthOutcome` (`src/session/depth-application.ts`), at apply time, from projecting a canonical depth request onto the target's ladder (B3, CONCEPTION §6.2) | **an INDEPENDENT observation** — the depth actually sent to the harness, which may differ from the request |
   *
   * The transcript producer is Claude-only by construction: `readLastServedModel`
   * returns undefined unless `isClaudeAcpAgentCommand`. The depth producer is
   * gated on `!isClaudeFamilyAgent` for the same reason from the other side. So
   * this block is **no longer absent for non-Claude agents** — for Pi it
   * carries the depth outcome and no model.
   *
   * ⚠️ `setServedState` REPLACES this whole block rather than merging.
   * `recordDepthOutcome` therefore merges by hand instead of calling it. A third
   * producer must respect that or it will silently destroy a sibling's write.
   *
   * ⚠️ `effort` here cannot express the outcomes that send NO value (a depth
   * request that was unavailable, or an advertised-then-rejected mode). Those
   * live in {@link depth_projection}, which is why that field exists.
   */
  served?: {
    model?: string;
    effort?: string;
    at?: string;
    source?: string;
  };
  /**
   * Which OpenRouter PROVIDER served the most recent message, and its own
   * un-normalised finish reason (brick 4c272cab §8).
   *
   * ⚠️ **A SEPARATE FIELD FROM {@link served}, DELIBERATELY, AND NOT FOLDED INTO
   * IT.** `setServedState` REPLACES that whole block (its own comment says a
   * third producer must respect that), and on a Claude session the post-turn
   * transcript producer runs AFTER this is written — so living there would mean
   * the provider is silently erased on exactly the path that can observe it.
   *
   * ⚠️ **AND NOT ONLY ON `cost_units`, WHICH IS WHY THIS FIELD EXISTS AT ALL.**
   * The per-unit stamp was the first home and it is unreachable on the shim
   * path: the cost ingest fires only for a `_meta.piAcp.message` block, so a
   * Claude/OpenRouter session produces **zero cost units** — measured on a live
   * rig turn, `cost_units: []` with the attribution log holding two responses.
   * The one path that CAN observe a provider was the one path with nowhere to
   * put it.
   *
   * 🛑 `provider_name: null` MEANS "NOT RECORDED" AND IS NEVER THE PREFERRED
   * PROVIDER. See `src/acp/openrouter-attribution.ts`: substituting the policy's
   * first choice would make provider routing un-falsifiable. Values are stored
   * **verbatim** as OpenRouter returns them (`"BaseTen"`, `"Z.AI"`) — display
   * names, not slugs; a consumer comparing against the bare-slug `order`
   * normalises at read time.
   */
  last_turn_provider?: LastTurnProviderBreadcrumb;
  /**
   * The subscription that served the session's last COMPLETED turn, and when that
   * turn ended (brick 6b7f8661) — the anchor of the 1-hour prompt-cache window that
   * proactive selection keeps a session on its subscription inside.
   *
   * ⚠️ Written ONLY at turn end (`savePromptSuccess`), never at prompt start or by
   * a control command. `lastUsedAt` / `lastPromptAt` / `served.at` are all also
   * advanced without model traffic, and a prompt-start write would make every
   * turn read its own window as just opened: a session that never moves back.
   */
  last_turn_subscription?: { subscription: string; at: string };
  /**
   * The context fill the adapter LAST reported (brick 4f3fa88c) — what `acpx context`
   * shows and what the context alarm is computed from after an owner respawn.
   * `window_tokens: 0` is UNKNOWN (Daniel: an unknown window is 0, never a guess);
   * `compaction_tokens` is where the harness said it auto-compacts, absent when it did not
   * say. Overwritten whole by every `usage_update`.
   */
  context_fill?: SessionContextFill;
  /**
   * What a `--reasoning-effort` request ACTUALLY produced (B3, CONCEPTION §6.2).
   *
   * **The invariant this exists for: a depth request is never silently dropped.**
   * Before B3 it was — `persistAndApplyRequestedEffort` returned with no error
   * and no persist when the `effort` option was not advertised, so the request
   * sat in `session_options.effort` with nothing anywhere recording that it had
   * not been honoured.
   *
   * ⚠️ `served.effort` alone CANNOT carry this, which is why the field exists
   * rather than being folded into that block. Three of the six outcomes send no
   * value at all (`unavailable`, `send-nothing`, a rejected mode), and a bare
   * effort string cannot distinguish "served exactly what you asked" from
   * "clamped because this model cannot disable reasoning". A field that can only
   * express the satisfiable cases would leave precisely the dropped ones silent.
   *
   * `outcome` is a {@link DepthProjectionKind}; `reason` is present whenever the
   * served value differs from the requested one or nothing was sent, and is the
   * string a UI renders beside a control it must show as unavailable-with-a-reason
   * rather than silently absent.
   */
  /**
   * The per-session harness config dir acpx wrote for the CURRENT spawn
   * (brick fa2e54ec + 161294ce). Absent for every harness that gets none.
   *
   * ⚠️ THIS IS A CHANNEL, NOT A BREADCRUMB. acpx-ui's injected-primer modal reads
   * the primer out of this directory and reports it as an "actual stream block".
   * Before this field it RE-DERIVED the location by scanning tmp for a name
   * ending in the session id — which breaks the moment the directory is named
   * with anything else (it is, on the create spawn, where no record id exists
   * yet) and which also silently assumed both processes resolve the same
   * `os.tmpdir()`. A recorded path that does not resolve is a DETECTABLE error;
   * a failed scan is indistinguishable from "there was no config dir", and the
   * modal then falls back to a re-render that drifts as the OS is edited.
   */
  harness_config_dir?: string;
  /**
   * The BOX-store directory acpx handed pi as `PI_CODING_AGENT_SESSION_DIR` for
   * the CURRENT spawn (brick://cb214e48). Absent for every harness but pi, and for
   * a pi spawn that declined to set one (no cwd, or the directory could not be
   * created).
   *
   * ⚠️ THE DIRECTORY, NOT THE FILE PATH, AND THAT IS NOT A SHORTCUT. acpx never
   * learns the filename: pi mints `<ISO>_<pi-session-id>.jsonl` and only pi's own
   * store ever sees it. A recorded directory is a fact acpx OWNS; a recorded file
   * path would be a guess that goes stale on every fork.
   *
   * ⚠️ AND IT IS DIAGNOSIS, NOT A SUBSTITUTE FOR THE PLACEMENT FIX. Recording
   * where the transcript went does not stop it being written into a directory
   * another session deletes — that is `resolveBoxPiAgentDir`'s job. This field
   * exists so the resume-failure message can NAME the directory that was searched
   * even against a pi-acp too old to say so itself, and so the next occurrence is
   * diagnosable from the record instead of from `/proc`.
   *
   * Refreshed at every spawn, like {@link harness_config_dir} and for the same
   * reason: a value written once at create is stale after the first resume, and a
   * stale path that still resolves is a silent wrong answer.
   */
  pi_session_dir?: string;
  /**
   * P1 (brick e9f71106, ruling row (c)) — the byte size of this session's pi JSONL in the box store at the
   * end of its last COMPLETED turn, stamped by the owner that ran it (`stampPiTranscriptWatermark`). A fork
   * of this session reads it as a floor: the source file the fork's own pod sees must be at least this
   * long, or the fork is refused `PI_FORK_SOURCE_SHORT_READ` (`assertPiForkSourceComplete`). pi only appends
   * to a session file, so a later read is never legitimately shorter. ABSENT on every record written before
   * this acpx — and then a fork runs exactly as before (no floor, no refusal).
   */
  pi_transcript_bytes?: number;
  /**
   * Brick 2def626e (W6 §5b) — the ABSOLUTE history position right after this session's last COMPLETED turn,
   * stamped by the owner at that turn's end (`stampLastCompleteTurnEnd`, `src/session/complete-turn.ts`). A full
   * copy of the session cuts here: entries after it are a running (or interrupted) turn, steers included.
   * ABSENT on records written before this acpx — a copy then falls back to the structural snap.
   */
  last_complete_turn_end?: number;
  /**
   * LEARNED: this session's adapter answered `-32601 Method not found` for
   * `session/set_model` (F-12, brick 2dc93747).
   *
   * ⚠️ IT IS LEARNED, NOT DECLARED, AND THAT IS THE WHOLE POINT. The static
   * descriptor says pi's model mechanism is `set-model`, citing a measurement
   * taken on pi-acp 0.0.26 — but the registry pins `^0.0.33`, whose adapter has
   * no such handler. A static claim of this kind must cite the adapter version it
   * was proven on, and that discipline decays the moment someone forgets it. A
   * LEARNED fact cannot: any adapter missing any method self-corrects on first
   * contact, with no table entry to go stale and no version to keep current.
   *
   * A `-32601` is a CAPABILITY fact about the adapter, not a transient error —
   * "this method does not exist" does not become true later for the same binary.
   * That is why it is persisted rather than retried.
   *
   * ⚠️ IT STORES THE ADAPTER KEY IT WAS LEARNED ON, NOT A BOOLEAN, AND THE KEY IS
   * THE WHOLE POINT. Measured on the rig with the adapter swapped under an
   * identical acpx: `session/set_model` EXISTED in pi-acp 0.0.26, is GONE in
   * 0.0.33, and our fork's job is to RESTORE it. A bare flag would be wrong in
   * the other direction — a `-32601` learned on 0.0.33 would keep the capability
   * switched off FOREVER, the restoration would be invisible, and it would be
   * blamed on the fork.
   *
   * The key is the resolved launch command, which carries the registry pin
   * (`npx pi-acp@^0.0.33`). For a `0.0.x` range a caret pins exactly, so a
   * restored method requires a pin bump — which changes this key, which re-probes.
   * A `/proc`-resolved package version would be a stronger key still; the command
   * is what the record already carries, so the comparison needs no new state.
   */
  model_set_unsupported_for?: string;
  depth_projection?: {
    requested: string;
    outcome: string;
    served?: string;
    reason?: string;
  };
  /**
   * Breadcrumb stamped when a turn was served below the pinned floor
   * (brick://07dd62c9). Records the observed served model/effort alongside the
   * pinned floor + when, so the dip is auditable after the fact. Auto-CLEARED on
   * the next at-floor serve. The desired pin is NEVER mutated by this.
   */
  served_below_floor?: {
    served_model?: string;
    served_effort?: string;
    pinned_model?: string;
    pinned_effort?: string;
    at: string;
  };
  /**
   * Set under `--floor-hard` when a below-floor turn was refused/quarantined and
   * bounded auto-retry did not recover (brick://07dd62c9). The session awaits an
   * at-floor serve (auto-clears) or a parent/operator ack. Distinct from the
   * `served_below_floor` audit breadcrumb: this one drives the parked state +
   * debounced parent notification.
   */
  floor_parked?: {
    at: string;
    reason: string;
    observed_model?: string;
  };
  /**
   * Block A4 (C3.3): the end of the session's last agent pod, recorded by the control pod when its
   * death proof said `gone`. `reason` is the pod's terminal reason (`OOMKilled`, `Error`, `Evicted`)
   * read from the pod object when the API server still held it; absent when the pod was already
   * gone (nothing left to read). An agent-pod OOM is invisible to the control pod's governor — this
   * is where it shows. Idempotent per pod uid.
   */
  last_pod_end?: {
    at: string;
    /** The pod's name (`ag-<key>`). */
    pod: string;
    uid: string;
    proof: "pod-gone" | "pod-terminal";
    reason?: string;
    exit_code?: number;
  };
  session_options?: {
    model?: string;
    allowed_tools?: string[];
    /** Persisted twin of sessionOptions.disallowedTools — see its doc comment above. */
    disallowed_tools?: string[];
    /** Persisted twin of sessionOptions.skills — see its doc comment above. */
    skills?: string[];
    max_turns?: number;
    system_prompt?: string | { append: string };
    subscription?: string;
    /** Profile id selected via `--profile <id>`. Takes priority over `subscription`. */
    profile?: string;
    /**
     * Requested Claude thinking depth (the `effort` config option), persisted as
     * the durable end-to-end contract field. Carries the value requested via
     * `--reasoning-effort` so it survives cold-resume (an adapter reads
     * `session_options.effort` when reconstructing source state from the acpx
     * record). Kept alongside `acpx.desired_config_options.effort`, which remains
     * the live-config / reconnect-reapply field. Opaque string (an advertised
     * effort level), validated at the flag boundary.
     */
    effort?: string;
    /**
     * Requested Claude Code output style (the `outputStyle` config option),
     * persisted as the durable end-to-end contract field (brick://874fee67,
     * design brick://4d16ab8b). Opaque non-empty string — the style's `name:`
     * frontmatter, which MAY CONTAIN SPACES ("Nativai Probe Shared"); never a
     * slug, enum, or filename. Kept alongside
     * `acpx.desired_config_options.outputStyle`, the live-config /
     * reconnect-reapply field, exactly as `effort` is.
     *
     * ⚠️ ABSENT means "whatever the settings cascade resolves" — never backfill
     * `"default"`, which would convert unset into an explicit pin and defeat any
     * future box- or role-level default (design §9).
     *
     * ⚠️ CLEARING writes the LITERAL `"default"` id, never null/undefined-as-clear:
     * `applyFlagSettings({outputStyle:null})` cannot reach the create-time flag
     * slot our styles arrive through (measured — design §8.6 / F5a).
     */
    output_style?: string;
    /**
     * Per-session automatic credential/subscription failover policy. Absent
     * means enabled (the historical behavior); only explicit false opts out.
     */
    auto_failover?: boolean;
    /**
     * Per-session hard model-floor policy (brick://07dd62c9). When true, a turn
     * that is served below the pinned model floor is NOT silently accepted: it is
     * refused pre-turn when knowably-down and quarantined behind a loud terminal
     * post-serve. Absent/false = the default "detect + surface + accept" mode.
     * Durable per-session policy, carried forward across owner respawns by
     * `carryForwardPinnedFloor` (same shape as `auto_failover`).
     */
    floor_hard?: boolean;
    /**
     * Per-session autonomous subscription-selection policy (brick://4d517be2).
     * Absent means enabled (default-ON): before each turn acpx auto-picks the
     * best-headroom subscription (≥30% 5h headroom → soonest weekly reset). Only
     * explicit false opts out. Mirrors `auto_failover` exactly; durable per-session
     * policy, carried forward across owner respawns.
     */
    auto_subscription?: boolean;
    /**
     * Per-session opt-in allowing a Fable session to degrade to Opus when no
     * subscription has Fable available (brick://4d517be2). Absent/false = NOT
     * allowed (the loud FableShareExhaustedError terminal is preserved). Only
     * explicit true opts in. Mirrors `floor_hard` (default-false durable policy).
     */
    fable_degrade_ok?: boolean;
    /**
     * Provenance of `session_options.model` — how the pin was chosen
     * (brick://5bac5564 Layer C). A single FLAT STRING (one of the `ModelSource`
     * values: explicit | inherited | default | failover | guard-forced |
     * explicit-degrade | succession); a nested
     * value would fail the whole record load (brick://d4f7d808). Load-bearing for
     * CORRECTNESS, not just audit: the apply-tier
     * guard uses it to distinguish an explicit Fable (keep) from an implicit one
     * (force) once the resolution context is gone. Threaded through EVERY
     * session_options transform leg (parse/clone/merge/carry-forward) or it
     * silently drops (brick://07dd62c9).
     */
    model_source?: string;
    /**
     * Loud breadcrumb recorded when the invariant guard rewrote an IMPLICIT
     * Fable resolution to the non-Fable default (brick://5bac5564 Layer B).
     * Validated + round-tripped exactly like `subscription_switch`. Absent unless
     * the guard actually fired.
     */
    model_guard?: {
      /** The implicit Fable value that was blocked (e.g. "fable"). */
      blocked: string;
      /** The non-Fable model forced in (e.g. "opus"). */
      forced_to: string;
      /** The pre-guard provenance that would have produced Fable. */
      source: string;
      at: string;
    };
    /**
     * Loud breadcrumb recorded when a Fable session was degraded to Opus because
     * no subscription had Fable available and `fable_degrade_ok` was set
     * (brick://4d517be2). Validated + round-tripped exactly like `model_guard`.
     * `from` preserves the original Fable model id so a future auto-restore
     * (v2) can flip back with no data migration. Absent unless a degrade fired.
     */
    fable_degrade?: {
      /** The Fable model degraded away from (e.g. "claude-fable-5"). */
      from: string;
      /** The non-Fable model degraded to (e.g. "opus"). */
      to: string;
      at: string;
    };
    /**
     * Breadcrumb recorded when a session's subscription is changed in place
     * (manual switch or auto-failover). Drives the acpx-ui badge/notice and
     * survives restart. `from` is '' / undefined when the prior selection was
     * the registry default or raw global (no explicit sub).
     */
    subscription_switch?: {
      from?: string;
      to: string;
      reason: "manual" | "failover" | "locked" | "selection";
      at: string;
    };
    /**
     * Breadcrumb recorded when the provider-domain seam switches the unified
     * profile/account selection. W5 keeps this separate from the legacy
     * subscription breadcrumb so Wave 4 can converge without writing
     * session_options.subscription.
     */
    account_switch?: {
      fromProfile?: string;
      toProfile: string;
      fromAccount?: string;
      toAccount: string;
      /** Physically effective source account at the time the switch was decided. */
      effectiveAccount?: string;
      effectiveProfile?: string;
      effectiveAuthMode?: string;
      effectiveAnchor?: string;
      effectiveResolutionMethod?: "path" | "selection";
      reason: "manual" | "failover" | "locked" | "selection";
      at: string;
    };
    /**
     * Latest best-effort OS harness provisioning warning for this session.
     * Provisioning must never fail the spawn; this breadcrumb makes degraded
     * harness state visible to operators.
     */
    provisioning_warning?: {
      at: string;
      /**
       * ⚠️ snake_case, and NOT cosmetic: these two were `profileId`/`authMode`
       * from 2026-06-13 until brick://48aca560, and that made this breadcrumb
       * DEAD ON ARRIVAL. `assertPersistedKeyPolicy` runs before `fs.writeFile`,
       * so the first warning to fire threw inside the write, the throw was
       * swallowed by `LiveSessionCheckpoint`, and the session's record silently
       * froze — losing not just this breadcrumb but every field written after
       * it. No exception, correct in-memory state, green suite.
       *
       * Renaming needed no back-compat parse leg: the policy (a44dd8b,
       * 2026-02-28) predates the field (5f474d5, 2026-06-13), so no record can
       * ever have been written carrying the camelCase form.
       */
      profile_id?: string;
      auth_mode?: string;
      adapter?: string;
      anchor?: string;
      message: string;
    };
    /**
     * The box's OpenRouter routing settings file EXISTS and was REJECTED, so the
     * whole policy was dropped for this session (brick 4c272cab, TE finding F-1).
     *
     * **Why a breadcrumb and not just a log line.** Measured by the test
     * engineer: acpx and acpx-ui's validators agreed on 37 of 40 candidates and
     * disagreed on a family of 8 — an empty value of the WRONG type
     * (`perModel: []`, `ignore: ""`) is "neutral" to the UI and a type error to
     * acpx. The user-visible result was the settings gear reading *"Minimum
     * precision 8-bit · Never: Wafer"* while the box applied **nothing at all**,
     * with no error on either side. The file was never PATCHed, so the UI's
     * save-time validation cannot catch it; only the component that rejected it
     * can say so, and only the record carries that to a UI.
     *
     * ⚠️ Written only when a policy was actually dropped. Absent is the normal
     * state — no settings file, no `openrouterRouting` key, and a legal policy
     * all leave it unset — so a UI may treat presence as "policy file invalid".
     *
     * ⚠️ snake_case, like every persisted key here: `assertPersistedKeyPolicy`
     * runs before `fs.writeFile`, and the throw is swallowed by
     * `LiveSessionCheckpoint` — a camelCase key freezes the WHOLE record
     * silently (that is what killed `provisioning_warning` above for months).
     */
    routing_policy_warning?: RoutingPolicyWarningBreadcrumb;
    /**
     * `true` once ANY of this session's turns were served through the OpenRouter
     * shim rather than by Claude credentials (brick://a89c3cd4).
     *
     * WHY IT IS PERSISTED AT ALL: acpx knows this at spawn — it is the moment it
     * starts the shim — and every consumer that needs it runs LATER, on a cold
     * resume, when the in-memory handle is long gone. The resume gate
     * (`ensurePendingSwitchTranscript`) previously keyed on
     * `isClaudeFamilyAgent(agentCommand)`, i.e. the ADAPTER, and so demanded a
     * Claude SDK transcript from a claude adapter whose turns OpenRouter served —
     * a transcript that cannot exist. Measured: 0 of 5 such sessions on devbox had
     * one, against 92–96% for age-matched ordinary claude sessions.
     *
     * ⚠️ **STICKY — once `true`, never written back to `false`.** It records what
     * SERVED THE TURNS, not what is running now. A shim stopping (teardown, an
     * idle reap) does not un-serve the turns it already served, and the consumer
     * reads this precisely after teardown. The write path enforces that
     * structurally rather than by rule: `applyLifecycleSnapshotToRecord` writes
     * only on a truthy snapshot value, exactly as it does for
     * `provisioning_warning`, so a falsy one leaves the stored value alone.
     *
     * ⚠️ **ABSENT ON RECORDS WRITTEN BEFORE THIS FIELD**, and absent must be read
     * as *"acpx cannot say"*, never as `false`. Those sessions keep the previous
     * behaviour — a deliberate decision, not a default: the population is small
     * and inert (5 bare-slug OpenRouter-served claude sessions on devbox, none
     * carrying a pending switch, so none reachable by the gate), and inventing a
     * `false` for them would assert a fact acpx never observed.
     */
    served_via_shim?: boolean;
  };
};

export type SubagentRef = {
  acpxRecordId: string;
  name: string;
  color?: string;
  spawnedAt: string;
  claudeJsonlPath?: string;
};

export type SessionImportedFrom = {
  recordId: string;
  cwdOriginal: string;
  exportedBy: string;
  exportedAt: string;
};

/**
 * acpx-ui-owned passthrough. acpx-ui marks a session as a reusable template by
 * writing this block into the record (and flipping `closed`). The daemon does
 * not author it, but parses + re-serializes it untouched so a daemon rewrite of
 * a template session no longer drops the flag, and so `toSessionIndexEntry` can
 * project `templateEnabled`/`templateCreatedAt` into the index sidecar (lets
 * acpx-ui's hot rebuild path skip the per-session record read). All fields
 * optional — acpx-ui owns the schema.
 */
export type SessionTemplateState = {
  enabled?: boolean;
  created_at?: string;
  source_session_id?: string;
  /** Literal prompt text auto-sent on every spawn from this template. Absent or
   *  empty ⇒ no auto-prompt (pure copy). Stored plaintext — do not put secrets here. */
  auto_prompt?: string;
  /** Stable human handle for the template: the NAME KEY, `<base>` (machine-wide) or
   *  `<person-id>/<base>` (one person's, private) — see template-name-key.ts. The base is
   *  lowercase kebab (canonical slugify, template-slug.ts Appendix A). Global across the
   *  store — one stored key = one logical template, and the owner is part of the key.
   *  Read-side derives `slug ?? slugify(name)` so slug-less records still group/resolve.
   *  acpx is the sole author (W13-01). */
  slug?: string;
  /** Monotonic version within a slug, assigned `max(existing for slug)+1` at
   *  mark-time. Latest-wins resolution picks the max-version enabled record
   *  (see template-slug.ts Appendix B). A refresh always sorts latest because
   *  the new version is derived from existing data, not the wall clock. */
  version?: number;
  /** Who marked THIS version (actor-contract object, opaque to acpx; template-actor.ts). */
  created_actor?: PersistedActor;
  /** Who last re-marked, edited the auto-prompt, unmarked or re-enabled it. */
  updated_actor?: PersistedActor;
};

/** An actor-contract object (brick 47e89f5c §2.2) as stored: snake_case keys, at most 4,096 bytes of JSON. */
export type PersistedActor = Record<string, unknown>;

/** What failed when a session record could not be written (brick dce67687 D2). */
export type RecordPersistFailureCause = "key_policy" | "spawn_ledger" | "record_lock" | "other";

/**
 * Brick dce67687 D2 — THE MARK A SESSION RECORD CARRIES WHILE IT CANNOT BE WRITTEN (`persist_failure` on
 * disk, the same snake_case object in memory and on the index entry). Written by a raw patch of the disk
 * record (`writePersistFailureOnFreshRecord`), never by `serializeSessionRecordForDisk`, which does not
 * emit it — so the next successful ordinary write drops it by construction.
 *
 * - `since` / `last_failure_at`: ISO timestamps of the episode's first and latest failed write.
 * - `failures`: how many distinct 5-second WINDOWS saw a failed write — not a raw count: one failed
 *   turn attempt fails three or more writes within milliseconds, so `failures >= 2` means the record
 *   still could not be written seconds later.
 * - `detail`: the error's first line (≤ 500 chars); for `key_policy`, the violating key paths.
 */
export type RecordPersistFailure = {
  since: string;
  last_failure_at: string;
  failures: number;
  cause: RecordPersistFailureCause;
  detail: string;
};

export type SessionRecord = {
  schema: typeof SESSION_RECORD_SCHEMA;
  acpxRecordId: string;
  acpSessionId: string;
  agentSessionId?: string;
  /** Stable acpx agent name; preferred over mutable agentCommand for routing. */
  agentName?: string;
  agentCommand: string;
  cwd: string;
  createdAt: string;
  lastUsedAt: string;
  lastSeq: number;
  lastRequestId?: string;
  eventLog: SessionEventLog;
  closed?: boolean;
  closedAt?: string;
  /** Set by the ONE authorised writer of a closed:true->false transition
   * (`reopenSession`) at the moment it writes. The record-write seam's
   * monotonicity guard (repository.ts) treats this as the warrant for that
   * transition — present and newer than the disk `closedAt` being cleared —
   * and refuses the transition otherwise (brick 1bfb95ed deliverable 3). */
  reopenedAt?: string;
  favorite?: boolean;
  favoritedAt?: string;
  pid?: number;
  /**
   * The birth identity of the adapter process `pid` names (brick ae547131 §4.2), persisted as
   * `pid_identity`. It counts ONLY when its own `pid` equals `pid` (`validRecordPidIdentity`): an
   * old writer that moves `pid` drops or mismatches it, and no identity ⇒ the adapter is never
   * signalled by `sessions close`. Every leg that writes, copies or clears `pid` does the same here.
   */
  pidIdentity?: RecordPidIdentity;
  agentStartedAt?: string;
  lastPromptAt?: string;
  lastAgentExitCode?: number | null;
  lastAgentExitSignal?: NodeJS.Signals | null;
  lastAgentExitAt?: string;
  lastAgentDisconnectReason?: string;
  /** True when the last disconnect happened mid-turn (a prompt was active) — the
   * signal that tells a mid-turn death apart from a routine idle TTL-reap (both
   * otherwise serialize as connection_close/null/null). */
  lastAgentUnexpectedDuringPrompt?: boolean;
  protocolVersion?: number;
  agentCapabilities?: AgentCapabilities;
  title?: string | null;
  messages: SessionMessage[];
  messagesLog?: SessionMessagesLogState;
  updated_at: string;
  cumulative_token_usage: SessionTokenUsage;
  request_token_usage: Record<string, SessionTokenUsage>;
  acpx?: SessionAcpxState;
  kind?: "session" | "subagent";
  parentSessionId?: string;
  /**
   * The parent's FULL acpx-ui URL (host + id), persisted as `parent_session_url`.
   * `parentSessionId` alone is a BARE UUID, and sessions never resolve cross-box —
   * each box runs its own acpx-ui over its own store — so for a parent on another
   * box the id identifies nothing locally and only the host makes it actionable.
   * Absent for a same-box parent, where the local base URL reconstructs it exactly.
   * Read by acpx-ui's relations tree to link out to a remote parent. (brick://c6e3618b)
   */
  parentSessionUrl?: string;
  /**
   * ISO-8601 stamp of the last `sessions set-parent`, persisted as `parent_set_at`.
   * Its PRESENCE is the marker "this parent was set by an operator AFTER creation",
   * which acpx-ui's lineage derivation reads to let an explicit re-parent override a
   * derived fork edge. Absent on every spawn-time parent. Overwritten on each
   * re-parent (it answers *when*, at the same cost as a boolean).
   *
   * ⚠️ NOT session metadata, deliberately: metadata cannot reach acpx-ui's hot-path
   * derivation without a per-record read (`metadataTemplateSource` is the specimen).
   * It is a top-level record field, projected onto the index entry. (brick c99f9994)
   */
  parentSetAt?: string;
  /**
   * WRITE-ONCE provenance, persisted as `spawned_by_session_id`: who spawned this
   * session. Written at ONE of two moments, never both: at CREATION by
   * `sessions new --no-parent` (plain, `--from`, `--from-template`) — the parent the
   * session would have had without the flag, kept with no edge (brick 5eaf316c) — or,
   * for a session created WITH a parent, captured from `parentSessionId` immediately
   * before the FIRST re-parent (brick c99f9994). Never overwritten (after A→B→C it
   * still reads A), never cleared.
   *
   * ⚠️ ABSENT means "nobody to record": created with no resolvable parent (a human in
   * atrium, a bare shell, a `--no-parent` with no caller) and never re-parented from
   * one, or still under its spawn parent. Do NOT back-fill a sentinel.
   * It exists because the relations upsert overwrites the edge in place, so the
   * original spawn parent is otherwise unrecoverable. Provenance, not a foreign key:
   * it may name an archived, pruned or other-box session and nothing dereferences it —
   * no hierarchy view (session tree, relations, board) draws an edge from it.
   */
  spawnedBySessionId?: string;
  forkedFromSessionId?: string;
  /**
   * The message index the fork ACTUALLY landed on — the effective boundary, not
   * the requested one. For a `turn-granular` harness (codex: 2 acpx messages =
   * 1 turn, rounding down) an odd request lands lower, and this field reports
   * where it landed. See `forkedAtMessageIndexRequested` below.
   */
  forkedAtMessageIndex?: number;
  /**
   * The index that was ASKED for, present ONLY when it differs from
   * `forkedAtMessageIndex` above. Its presence IS the signal that the fork did
   * not land where it was asked to, so the common case stays byte-identical to a
   * pre-B0.2 record and no consumer has to compare two always-present numbers.
   */
  forkedAtMessageIndexRequested?: number;
  subagents?: SubagentRef[];
  metadata?: Record<string, string>;
  importedFrom?: SessionImportedFrom;
  /** acpx-ui-owned template marker; daemon round-trips it untouched. */
  template?: SessionTemplateState;
  /**
   * SEATS (brick 5ad22d5d, contract C1/C2). UUID identity of the durable
   * "seat" this record is a holder of — minted independently of
   * `acpxRecordId`'s id shape. Every creation path (normal create,
   * fork/copy, subagent shadow) mints a FRESH seat: a fork never inherits
   * the source's seat (Daniel, 2026-09-22 — "the easiest way ... no matter
   * what kind of fork"). Persisted `seat_id`. Absent on a pre-Seat record —
   * a record with no `seatId` IS its own seat (skew/back-compat contract,
   * never an error state).
   */
  seatId?: string;
  /**
   * Creation-assigned position of this holder within its seat's history —
   * never renumbered (so a displayed ordinal survives an earlier holder
   * being archived). Persisted `holder_ordinal`. B1 mints exactly one
   * holder per seat, so every record B1 creates carries `1`.
   *
   * THE NUMBER COMES FROM THE SEAT'S STORED `next_ordinal` COUNTER — read,
   * incremented and written under ONE hold of the index lock, inside the
   * activation's phase-2 critical section (`seat-store.ts`'s
   * `withSeatStoreWrite`; ACTIVATION-PROTOCOL.md §2.7 steps 2.4-2.5). Two
   * concurrent activations on one seat therefore cannot take the same
   * number, for the same reason `persistTemplateMark` computes its `max+1`
   * inside the lock rather than before it.
   *
   * ⚠️ AN EARLIER VERSION OF THIS COMMENT SPECIFIED A DIFFERENT RULE BY NAME
   * AND IT IS WITHDRAWN — do not reinstate it from memory or from a document
   * that still carries it. Struck by Daniel on 2026-09-28 (Cluster A
   * requirement 8, `Bricks/346ae7cf-.../decision/DECISION.md`): the
   * `next = max(hot holders ∪ {predecessor}) + 1` contract, its LOUD REFUSAL
   * on a seat with zero hot holders, and any archive/cold-tier read. His
   * words: *"I guess it should be very well possible to make sure that we
   * only assign numbers which have not yet been used in a seat. … Don't make
   * it overcomplicated."* A stored counter does that with no scan at all, so
   * a fully-cold seat is an ordinary case rather than a refusal.
   *
   * 🛑 **AND THE DOCUMENT THAT CITES THIS COMMENT STILL CARRIES THE WITHDRAWN
   * RULE.** `Bricks/5ad22d5d-.../conception/B1-SHAPE-AS-SHIPPED.md` (§"The
   * holder ordinal's single atomic home", ~:170-174) states the max-rule, the
   * loud zero-hot-holder refusal and the no-cold-scan clause as current, and
   * says they are *"now the doc comment at"* this field — so the two
   * pointed at each other and only this side has been corrected. That file is
   * B1's dated record of what B1 shipped and is accurate AS OF 2026-09-22;
   * it has deliberately not been rewritten here. **Do not reinstate the rule
   * from it.** Cluster A (2026-09-28) is later and governs.
   *
   * ⚠️ AND THE "KNOWN, ACCEPTED LIMITATION" THAT SAT HERE IS CLOSED, NOT
   * DOCUMENTED. A label is never RE-ISSUED — archived holders included —
   * because the counter only ever increases and never consults the
   * population. A repeat is now a DEFECT, not a tolerated residual.
   * **GAPS ARE LEGAL; REPEATS ARE NOT** (D4a): the guarantee is that a
   * number is never handed out twice, never that none is skipped. A crashed
   * activation's ordinal is deliberately burned rather than recovered —
   * deriving it as `next_ordinal - 1` would be wrong the moment any other
   * activation interleaved.
   *
   * 🛑 THE ORDINAL IS A DISPLAY LABEL AND MUST NEVER BE A KEY. This is what
   * makes the re-issue residual harmless rather than a live correctness bug:
   * no lookup, join, filter, sort-key, URL segment, filename, cache key, map
   * key, dedupe key or identity/equality test may resolve a holder BY its
   * ordinal — the session id is the only identifier. Ordering a holder list
   * BY ordinal for display (AC8) is fine; using it to FIND one is not. The
   * one-line test: "if two holders in this seat shared an ordinal, would
   * this code do the wrong thing?" — rendering two `#3` rows is cosmetic;
   * deduping or looking up "holder #3" returns the wrong holder and is
   * forbidden.
   */
  holderOrdinal?: number;
  /**
   * True iff this holder is its seat's current ACTIVE holder.
   *
   * 🛑 THIS FIELD IS A MIRROR, NOT THE AUTHORITY — changed by Cluster A on
   * 2026-09-28. The authority is `active_holder_id` ON THE SEAT RECORD in
   * `~/.acpx/sessions/control/seats.json` (`seat-store.ts`). This flag is a
   * write-both projection of it with EXACTLY ONE WRITER — B2's activation
   * flip — kept only until every box reads the store. **Where the two
   * disagree, THE SEAT WINS**, and the disagreement is reported rather than
   * reconciled (one structured line at the flip; the count of currently
   * divergent seats is DERIVED on demand and stored nowhere).
   *
   * ⚠️ Do not add a second writer. The two-source ambiguity the seat record
   * exists to delete comes straight back, and it does not announce itself —
   * both values simply look plausible.
   *
   * At most one record per `seatId` may carry `true` at a time. On the seat
   * record that is true BY CONSTRUCTION (one field cannot hold two values);
   * across these two mirrored records it is B2's own ordering that keeps it,
   * which is why the retirement write precedes the pointer move. Persisted
   * `holder_active`, and protected across every write — the privileged
   * close included — by `preserveSeatHolderFieldsForPersist` under the
   * `authoritative.seatHolder` gate (D1, brick c99f9994's precedent one
   * field group over).
   *
   * Projected onto the index entry — NOT only the record — because acpx-ui's
   * hot path never opens `<id>.json` and synthesises its view from the index
   * entry instead (see `SessionIndexEntry.holderActive`); a marker that
   * stopped at the record would be a routing failure, not a cosmetic one.
   */
  holderActive?: boolean;
  /**
   * The PARENT session's seat id, captured at THIS record's creation from
   * the parent record then in hand (same-box only — a cross-box parent,
   * known only by URL, has no locally resolvable seat). Used solely to
   * compose `ACPX_PARENT_SEAT_URL` at every subsequent spawn of THIS
   * record (mirrors `parentSessionUrl`'s role for `ACPX_PARENT_SESSION_URL`).
   * Persisted `parent_seat_id`.
   *
   * ⚠️ AN EARLIER VERSION OF THIS COMMENT SAID THIS FIELD IS "NOT kept live
   * across a `set-parent` re-parent". THAT IS NO LONGER TRUE — verified in
   * the code, not inferred: `applyParentToRecord` writes
   * `record.parentSeatId = parent.seatId` (`session-reparent.ts:647`) on the
   * line beside `parentSessionId`, and CLEARS it for a cross-box parent whose
   * seat is unknowable, so a re-parented child cannot keep composing
   * `ACPX_PARENT_SEAT_URL` from its OLD parent's seat. `set-parent` is
   * therefore this field's ONE authorised writer after creation, which is
   * exactly why D1 puts it in the LINKAGE half of the seat group — preserved
   * by `preserveParentLinkageForPersist` under the existing
   * `authoritative.parent` gate, alongside the parent linkage it pairs with,
   * rather than in the holder half whose writer is the activation flip.
   */
  parentSeatId?: string;
  /**
   * Brick dce67687 D2 — present while the record on disk carries `persist_failure` (see
   * {@link RecordPersistFailure}). Read from disk only; `writeSessionRecordInternal` clears it on the
   * in-memory record before every write, so a written record — and the index entry projected from it —
   * never carries a stale one.
   */
  persistFailure?: RecordPersistFailure;
  /**
   * A-65 / C3.5 (iv): THE TOP-LEVEL KEYS OF THE RECORD ON DISK THAT THIS RELEASE DOES NOT KNOW, as
   * `parseSessionRecord` read them, so a writer through `serializeSessionRecordForDisk` puts them back
   * unchanged and a field a newer release added survives this release's write.
   *
   * ⚠️ A SYMBOL KEY, NOT A NAMED FIELD, ON PURPOSE. A symbol-keyed own property is skipped by
   * `JSON.stringify` (so `sessions show --format json` and every API body stay free of keys that were
   * never this release's fields), is not read by any index projection (they copy field by field), and is
   * still carried by an object spread, which most rebuilds of a record in this codebase use. Absent when
   * the record had no unknown key. Never set it by hand: the only writers are `parseSessionRecord` and the
   * locked write in `repository.ts`, which also takes the keys from the disk record under the lock.
   */
  [UNKNOWN_TOP_LEVEL_FIELDS]?: Readonly<Record<string, unknown>>;
};

/**
 * A session as a listing prints it (`sessions list --local`, `sessions templates`): every record
 * field except `messages`. A listing never loads a conversation (brick 38465e2c).
 */
export type SessionListing = Omit<SessionRecord, "messages">;

export type RunPromptResult = {
  stopReason: StopReason;
  permissionStats: PermissionStats;
  sessionId: string;
};

export type SessionSendResult = RunPromptResult & {
  record: SessionRecord;
  resumed: boolean;
  loadError?: string;
};

/**
 * brick 5c44d8ba: which check vouched for an ownerless `set` — the record's own stored advertisement
 * (`record`, nothing started) or a live adapter (`adapter`: the owner arm or the gated direct
 * connect). CLI JSON output only; never persisted.
 */
export type SetValidatedAgainst = "record" | "adapter";

export type SessionSetModeResult = {
  record: SessionRecord;
  resumed: boolean;
  loadError?: string;
  validatedAgainst?: SetValidatedAgainst;
};

export type SessionSetConfigOptionResult = {
  record: SessionRecord;
  response: SetSessionConfigOptionResponse;
  resumed: boolean;
  loadError?: string;
  validatedAgainst?: SetValidatedAgainst;
  /** True when a live queue owner existed and was recycled to bind the change. */
  ownerRestarted?: boolean;
  ownerRestartSkipped?: string;
  ownerRebind?: "next-turn";
  /** brick ad6ba1c2 — what the owner recycle did to the session's task processes. */
  reap?: ReapReport;
  /** brick e18c10a3 — set while the session's turn ran: recorded, served from its next turn. */
  pending?: true;
};

/**
 * Live thinking-depth change on a `mode`-mechanism harness (brick a3c65f0f).
 *
 * `projection` is what actually happened — the canonical request, the outcome kind,
 * the served value and (when a mode was sent) the id that was sent. The record
 * carries the same facts (`desired_config_options.effort`, `desired_mode_id`,
 * `depth_projection`); the result surfaces them so the CLI can print and acpx-ui's
 * failure/observability parsing can read them without re-reading the record.
 */
export type SessionSetDepthResult = {
  record: SessionRecord;
  projection: DepthProjection;
  resumed: boolean;
  loadError?: string;
  validatedAgainst?: SetValidatedAgainst;
};

export type SessionSetModelResult = {
  record: SessionRecord;
  resumed: boolean;
  loadError?: string;
  validatedAgainst?: SetValidatedAgainst;
  /** True when a live queue owner existed and was recycled to bind the change. */
  ownerRestarted?: boolean;
  ownerRestartSkipped?: string;
  ownerRebind?: "next-turn";
  /** brick ad6ba1c2 — what the owner recycle did to the session's task processes. */
  reap?: ReapReport;
  /** brick 7312b7d5 K2 — C2's object when a consent was handed to the owner. */
  backgroundTasks?: Record<string, unknown>;
  /** brick e18c10a3 — set while the session's turn ran: recorded, served from its next turn. */
  pending?: true;
};

export type AgentSessionListResult = {
  _meta?: {
    [key: string]: unknown;
  } | null;
  source: "agent";
  sessions: SessionInfo[];
  cursor?: string;
  cwd?: string;
  nextCursor?: string | null;
};

export type SessionEnqueueResult = {
  queued: true;
  sessionId: string;
  requestId: string;
};

export type SessionSendOutcome = SessionSendResult | SessionEnqueueResult;
export type { PromptInput };
