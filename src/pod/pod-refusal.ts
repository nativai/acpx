import { listBuiltInAgents } from "../agent-registry.js";
import { admissionClassDeclared, capacityRefusal } from "../capacity/admission.js";
import { AcpxOperationalError, CapacityRefusedError } from "../errors.js";
import type { CapacityRefusalDetail } from "../types.js";
import { BROKER_UNAVAILABLE_LEGS } from "./broker-client.js";
import { classifyArgv } from "./command-classes.js";

/**
 * C7.2 — the two refusal lines of the pod plane, in the wire format every capacity refusal has:
 * exit 75, the machine token, and on the next line one plain sentence. Atrium's `capacityRefusalToken.ts`
 * finds the token by its head (`acpx: REFUSED `) and the exit code — never by its place among the stderr
 * lines (A-53): a progress line or a warning may precede it. Its shape is public.
 */

export const POD_STARTING_PHASES = [
  "scheduling",
  "scaling-up",
  "pulling",
  "starting",
  "turnover",
  "unfit",
] as const;
export type PodStartingPhase = (typeof POD_STARTING_PHASES)[number];

export const AGENT_CAP_WHYS = [
  "cap",
  "quota",
  "pool-at-maximum",
  "home_full",
  "waiting-line",
] as const;
export type AgentCapWhy = (typeof AGENT_CAP_WHYS)[number];

const AGENT_CAP_RETRY_AFTER_S = 60;

/**
 * A-79 (C7.2 "Whose hold a refusal may promise"): what a refusal's sentence may say after its lead. The builders'
 * DEFAULT promises nothing and names no message (`none`: nothing was run, repeat the command). Two callers add more,
 * through {@link refusalForCaller} and {@link withHoldPromise}: a `prompt` with no holder is told `prompt` (neither
 * queued nor sent, `retry_after_s`, `send-message.sh`), and a caller that DOES hold the message (atrium's delivery
 * spawns, `capacity admit-wake`) gets `hold` — the sentence the refusals had before A-79.
 */
type Promise_ = "none" | "prompt" | "hold";
type PromiseReason = "pod_starting" | "agent_cap" | "admission_busy";
const PROMISES: readonly Promise_[] = ["none", "prompt", "hold"];
const HOLD_TAILS: Record<PromiseReason, string> = {
  pod_starting: "the message stays queued and is delivered when the pod is ready.",
  agent_cap: "the message stays queued until room frees.",
  admission_busy: "the message stays queued and is delivered when they answer.",
};

/**
 * The hold tail of `pod_starting phase=unfit` (M-1): the pod fits no machine now and will not become ready unless the
 * cluster or the request changes, so "delivered when the pod is ready" would be predictably false. Atrium does hold
 * the item (`queued: true`) and retries it for a while, then fails it visibly. Names nothing internal.
 */
const UNFIT_HOLD_TAIL =
  "the message stays queued and is retried for a while; it fails visibly if no machine can take the pod.";

function tailOf(
  reason: PromiseReason,
  promise: Promise_,
  retryAfterS: number,
  phase?: string,
): string {
  if (promise === "hold") {
    return reason === "pod_starting" && phase === "unfit" ? UNFIT_HOLD_TAIL : HOLD_TAILS[reason];
  }
  return promise === "prompt"
    ? `the message was NOT queued and NOT sent. Run the same command again in about ${retryAfterS} s; ` +
        `a message that must wait for room goes through atrium (send-message.sh), which holds it.`
    : `repeat the command after about ${retryAfterS} s.`;
}

/**
 * `unfit` (f8078700 C5): the broker answered `too_big` — the pod fits no machine the cluster has now. Held like any
 * start, so atrium's one hold deadline covers it and records the failure where the sender looks; it is NOT final
 * here, because a bigger machine (or a changed request) can heal it. Long, because a wait of seconds does not.
 */
const UNFIT_RETRY_AFTER_S = 300;

/** C7.2: 3 for scheduling, starting, turnover; 15 for pulling (a pull took 43 s); 60 for scaling-up; 300 for unfit. */
export function podStartingRetryAfterS(phase: PodStartingPhase): number {
  if (phase === "unfit") {
    return UNFIT_RETRY_AFTER_S;
  }
  if (phase === "pulling") {
    return 15;
  }
  return phase === "scaling-up" ? 60 : 3;
}

const PHASE_SENTENCE: Record<PodStartingPhase, string> = {
  scheduling: "is being placed on a machine",
  "scaling-up": "waits for a machine to be added (about 2 minutes)",
  pulling: "is pulling its image",
  starting: "is starting",
  turnover: "is being replaced by a newer one",
  unfit: "is too big for any machine the cluster has now",
};

export function podStartingRefusal(input: {
  phase: PodStartingPhase;
  /** Absent for a utility pod (A-10): it belongs to no session, so no message waits for it. */
  wake?: string;
  sessionId?: string;
  seatId?: string | null;
}): CapacityRefusedError {
  const retryAfterS = podStartingRetryAfterS(input.phase);
  const tokenLine =
    `acpx: REFUSED reason=pod_starting nothing_started=true protocol=1 ` +
    `retry_after_s=${retryAfterS} phase=${input.phase}` +
    (input.wake === undefined ? "" : ` wake=${input.wake}`);
  const sentence =
    input.wake === undefined
      ? `acpx: the box's utility pod ${PHASE_SENTENCE[input.phase]}. Nothing was run; this is not available right now.`
      : `acpx: the session's agent pod ${PHASE_SENTENCE[input.phase]}. Nothing was run; ` +
        tailOf("pod_starting", "none", retryAfterS);
  return new CapacityRefusedError({
    tokenLine,
    sentence,
    detail: {
      tokenLine,
      reason: "pod_starting",
      nothingStarted: true,
      retryAfterS,
      queuedAhead: 0,
      message: sentence,
      ...(input.wake === undefined ? {} : { queued: false }),
      ...(input.wake === undefined
        ? {}
        : { wake: { sessionId: input.sessionId ?? input.wake, seatId: input.seatId ?? null } }),
      pod: { phase: input.phase },
    },
  });
}

/** The sentence of an `agent_cap` refusal, and whether it is a session's (a wake — carries `queued`; never a create's waiting line). */
function agentCapSentence(input: { live: number; cap: number; why: AgentCapWhy; wake?: string }): {
  sentence: string;
  promisesHold: boolean;
} {
  const state = `${input.live} of ${input.cap} in use; ${input.why}`;
  // `waiting-line` is a CREATE's refusal only (C7.2): no message waits and nothing was created.
  if (input.why === "waiting-line") {
    return {
      sentence: `acpx: the box's line of sessions waiting for a pod is full (${state}). Nothing was created; try again in a minute.`,
      promisesHold: false,
    };
  }
  if (input.wake === undefined) {
    return {
      sentence: `acpx: the box's utility pod cannot be started now (${state}). Nothing was started; this is not available right now.`,
      promisesHold: false,
    };
  }
  return {
    sentence: `acpx: no agent pod can be started on this box now (${state}). Nothing was started; ${tailOf("agent_cap", "none", AGENT_CAP_RETRY_AFTER_S)}`,
    promisesHold: true,
  };
}

export function agentCapRefusal(input: {
  live: number;
  cap: number;
  box: string;
  why: AgentCapWhy;
  wake?: string;
  sessionId?: string;
  seatId?: string | null;
}): CapacityRefusedError {
  const tokenLine =
    `acpx: REFUSED reason=agent_cap nothing_started=true protocol=1 ` +
    `retry_after_s=${AGENT_CAP_RETRY_AFTER_S} live=${input.live} cap=${input.cap} ` +
    `box=${input.box} why=${input.why}` +
    (input.wake === undefined ? "" : ` wake=${input.wake}`);
  const { sentence, promisesHold } = agentCapSentence(input);
  return new CapacityRefusedError({
    tokenLine,
    sentence,
    detail: {
      tokenLine,
      reason: "agent_cap",
      nothingStarted: true,
      retryAfterS: AGENT_CAP_RETRY_AFTER_S,
      queuedAhead: 0,
      message: sentence,
      ...(promisesHold ? { queued: false } : {}),
      ...(input.wake === undefined
        ? {}
        : { wake: { sessionId: input.sessionId ?? input.wake, seatId: input.seatId ?? null } }),
      pod: { why: input.why, live: input.live, cap: input.cap, box: input.box },
    },
  });
}

/**
 * brick 9c316c74 F4 — WHICH leg of "the broker or the Kubernetes API server did not answer" refused, as the JSON field
 * `detail` of the refusal (`error.data.detail`). It is NOT on the token line: the line is byte-identical to what it was
 * before the field existed (A-79; atrium parses it). Every leg is a place the code can tell apart:
 *   `lookup_unknown` — the pod lookup at the API server answered `unknown` (3 s bound, or any failure);
 *   `no_origin` — no broker address could be resolved, so nothing was asked;
 *   `broker_*` — the broker POST gave no answer (`BROKER_UNAVAILABLE_LEGS`: no headers, connection failed, 5xx,
 *     stream broke, no final line);
 *   `agents_read_failed` — the `GET /v1/agents` read (the pool-at-maximum figures, or `capacity admit-wake`'s probe)
 *     got no usable answer.
 */
export const ADMISSION_BUSY_LEGS = [
  "lookup_unknown",
  "no_origin",
  "agents_read_failed",
  ...BROKER_UNAVAILABLE_LEGS,
] as const;
export type AdmissionBusyLeg = (typeof ADMISSION_BUSY_LEGS)[number];

/** The `detail` of an `admission_busy` refusal, or undefined (the box plane's refusals and old builds carry none). */
export function admissionBusyLegOf(error: CapacityRefusedError): AdmissionBusyLeg | undefined {
  const { detail } = error.capacityRefusal as { detail?: unknown };
  return ADMISSION_BUSY_LEGS.find((leg) => leg === detail);
}

/**
 * The leg of a failed `GET /v1/agents` read (`readAgentsFigures`, `capacity admit-wake`'s probe): "no broker address" is
 * the origin that could not be resolved, any other failure (http status, malformed answer, no answer) is the read's.
 */
export function agentsReadLeg(detail: string): AdmissionBusyLeg {
  return detail === "no broker address" ? "no_origin" : "agents_read_failed";
}

/**
 * The existing token line — byte for byte — for "the broker or the API server did not answer" (C2
 * table), with a sentence that says so: the shared builder's sentence blames the admission lock and
 * says "nothing queued", neither of which is true in the pod plane (TE L-2).
 *
 * ⚠️ `leg` (the failed leg, {@link AdmissionBusyLeg}) is REQUIRED by the type: a refusal that names none is what made the
 * 14 admission_busy of the 2026-11-29 staging burst unattributable. `test/pod-admission-busy-leg.test.ts` also scans
 * `src/` for a call without one. `leg` lands in the JSON `detail` only — never on the token line. A call site that can
 * must ALSO leave the leg in the box's log (`admission-busy-log.ts`): the JSON is not printed on atrium's path.
 */
export function admissionBusyRefusal(options: {
  utility?: boolean;
  queuedAhead?: number;
  leg: AdmissionBusyLeg;
}): CapacityRefusedError {
  // `queued_ahead=` is the real count of items waiting, as on the box (A9 TE K3): the JSON said it already.
  const base = capacityRefusal("admission_busy", undefined, options.queuedAhead ?? 0);
  // A utility pod belongs to no session and no message waits for it (A-10): its sentence says so.
  const sentence = options.utility
    ? "acpx: the broker or the Kubernetes API server did not answer, so the box's utility pod could not be checked or started. " +
      "Nothing was started; this is not available right now."
    : "acpx: the broker or the Kubernetes API server did not answer, so the session's agent pod could not be checked or started. " +
      `Nothing was started; ${tailOf("admission_busy", "none", base.capacityRefusal.retryAfterS)}`;
  return new CapacityRefusedError({
    tokenLine: base.stderrLine,
    sentence,
    detail: {
      ...base.capacityRefusal,
      tokenLine: base.stderrLine,
      message: sentence,
      ...(options.utility ? {} : { queued: false }),
      detail: options.leg,
    } as CapacityRefusalDetail,
  });
}

/**
 * Re-says a session's capacity refusal with another promise. The TOKEN LINE, the exit code, the reason and every
 * other field are untouched, byte for byte — atrium and scripts parse them. Only the sentence, `detail.message` and
 * `detail.queued` change (`queued` is true exactly for `hold`). A refusal that carries no `queued` (a utility
 * pod's, the waiting line's, a non-capacity error) is returned as it is.
 */
function withPromise(error: CapacityRefusedError, promise: Promise_): CapacityRefusedError {
  const detail = error.capacityRefusal;
  const reason = detail.reason as string;
  if (
    detail.queued === undefined ||
    (reason !== "pod_starting" && reason !== "agent_cap" && reason !== "admission_busy")
  ) {
    return error;
  }
  const sentence = error.message.slice(error.stderrLine.length + 1);
  const phase = detail.pod?.phase;
  const current = PROMISES.find((candidate) =>
    sentence.endsWith(tailOf(reason, candidate, detail.retryAfterS, phase)),
  );
  if (current === undefined) {
    return error;
  }
  const lead = sentence.slice(
    0,
    sentence.length - tailOf(reason, current, detail.retryAfterS, phase).length,
  );
  const rewritten = lead + tailOf(reason, promise, detail.retryAfterS, phase);
  return new CapacityRefusedError({
    tokenLine: error.stderrLine,
    sentence: rewritten,
    detail: { ...detail, message: rewritten, queued: promise === "hold" },
  });
}

/** `capacity admit-wake` (atrium's pre-admission verb): atrium holds what it is refused, so the hold sentence stands (A-79). */
export function withHoldPromise(error: CapacityRefusedError): CapacityRefusedError {
  return withPromise(error, "hold");
}

/**
 * A-79: whose hold may a refusal promise? Only a `prompt` that carries one of atrium's two marks —
 * `--message-id` (one message) or `--batch-file` (a batch) — WITH the admission class the runner sets
 * (`ACPX_ADMISSION_CLASS`, read once at start): atrium holds that item on the token line and exit 75 and sends it
 * again. A mark passed by hand, without the class, counts for nothing. Every other `prompt` is told: neither
 * queued nor sent, retry after `retry_after_s`, `send-message.sh` holds a message for room. A command that carries
 * no message names none (the builders' default).
 *
 * ONE helper for the two places that print such a refusal: the routed branch's catch (pod mode) and A-16's guard
 * (`turnover-guard.ts`, the switch off). `argv` is the command's own arguments.
 */
export function refusalForCaller(
  error: CapacityRefusedError,
  argv?: readonly string[],
  hasClass?: boolean,
): CapacityRefusedError;
export function refusalForCaller(
  error: unknown,
  argv?: readonly string[],
  hasClass?: boolean,
): unknown;
export function refusalForCaller(
  error: unknown,
  argv: readonly string[] = process.argv.slice(2),
  hasClass: boolean = admissionClassDeclared(),
): unknown {
  if (!(error instanceof CapacityRefusedError)) {
    return error;
  }
  if (!carriesMessage(argv)) {
    return withPromise(error, "none");
  }
  return withPromise(error, hasClass && carriesHoldMark(argv) ? "hold" : "prompt");
}

/** The paths whose command carries a message to a session (`prompt`, and the implicit forms `acpx <agent> <text>`). */
const MESSAGE_PATHS = new Set(["", "<agent>", "prompt"]);

function carriesMessage(argv: readonly string[]): boolean {
  const classified = classifyArgv(argv, { builtInAgents: listBuiltInAgents() });
  return classified.kind === "classified" && MESSAGE_PATHS.has(classified.path);
}

/** `--message-id[=<id>]` or `--batch-file[=<path>]` before any `--`: atrium's two delivery spawn shapes (A-79). */
function carriesHoldMark(argv: readonly string[]): boolean {
  const stop = argv.indexOf("--");
  return argv
    .slice(0, stop >= 0 ? stop : argv.length)
    .some(
      (arg) =>
        arg === "--message-id" ||
        arg.startsWith("--message-id=") ||
        arg === "--batch-file" ||
        arg.startsWith("--batch-file="),
    );
}

/**
 * Exit 1; the token is the line beginning `acpx: ROUTED outcome=… call_id=…` (C2, found by its head and the
 * exit code — A-53, not by its place) — the atrium server reads `outcome=unknown` as "retry with the same message id". `stderrLine` keeps it on stderr in
 * json mode too, as `CapacityRefusedError` does.
 */
export class RoutedCallError extends AcpxOperationalError {
  readonly stderrLine: string;
  readonly outcome: "not_run" | "unknown";
  readonly reason: string;
  readonly callId: string;
  readonly tool: string | undefined;

  constructor(params: {
    outcome: "not_run" | "unknown";
    reason: string;
    callId: string;
    /** `release_unresolved` only (C9): the tool whose link could not be resolved. */
    tool?: string;
    /** A sentence AFTER the token line (b10cf6a3: `closeNotClosedNote`); the token line and `stderrLine` never carry it. */
    sentence?: string;
  }) {
    const tool = params.tool === undefined ? "" : ` tool=${params.tool}`;
    const line = `acpx: ROUTED outcome=${params.outcome} reason=${params.reason}${tool} call_id=${params.callId}`;
    super(params.sentence === undefined ? line : `${line}\n${params.sentence}`, {
      outputCode: "RUNTIME",
      detailCode: `routed-${params.outcome}`,
      origin: "cli",
      retryable: params.outcome === "unknown",
    });
    this.stderrLine = line;
    this.outcome = params.outcome;
    this.reason = params.reason;
    this.callId = params.callId;
    this.tool = params.tool;
  }
}

/**
 * brick b10cf6a3 — a routed `sessions close` that did NOT run says so in a second sentence: the session is NOT closed, its
 * record is unchanged, repeat the close. Both shapes a close meets in a pod that is ending or cannot be reached carry it:
 * a `CapacityRefusedError` (`REFUSED pod_starting phase=turnover`, `nothing_started=true`) and a `RoutedCallError` with
 * `outcome=not_run` (`agent_unreachable`, its delete not confirmed). ⚠️ THE TOKEN LINE, `stderrLine`, the exit code, the
 * reason and every `detail` field but `message` stay BYTE-IDENTICAL — atrium finds the line by its head and the code
 * (A-53, A-79). An `outcome=unknown` call (a deadline, a broken connection) MAY have closed the session and is returned
 * as it is: "NOT closed" would be a guess there. Anything that is neither is returned as it is.
 * `test/close-truth.test.ts` holds each of these.
 */
export function closeNotClosedNote(error: unknown, sessionId: string): unknown {
  const note =
    `acpx: session ${sessionId} was NOT closed and its record is unchanged; ` +
    `repeat \`acpx sessions close --session-id ${sessionId}\`.`;
  if (error instanceof CapacityRefusedError) {
    const sentence = `${error.message.slice(error.stderrLine.length + 1)} ${note}`;
    return new CapacityRefusedError({
      tokenLine: error.stderrLine,
      sentence,
      detail: { ...error.capacityRefusal, message: sentence },
    });
  }
  if (error instanceof RoutedCallError && error.outcome === "not_run") {
    return new RoutedCallError({
      outcome: "not_run",
      reason: error.reason,
      callId: error.callId,
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      sentence: note,
    });
  }
  return error;
}
