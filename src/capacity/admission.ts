import { randomUUID } from "node:crypto";
import path from "node:path";
import { acpAdapterKind } from "../acp/agent-command.js";
import { CapacityRefusedError } from "../errors.js";
import { appendAdmissionBusyLine, routedCallsLogFile } from "../pod/admission-busy-log.js";
import { assertBoxWideWriteAllowed, PodForeignWriteError } from "../pod/foreign-write-guard.js";
import { lockHostPlace } from "../pod/identity.js";
import { sessionKey } from "../pod/placement.js";
import { isControlPlaneInPodMode, podRoom, readAgentsFigures } from "../pod/pod-capacity.js";
import {
  admissionBusyLegOf,
  admissionBusyRefusal,
  type AdmissionBusyLeg,
  agentCapRefusal,
  agentsReadLeg,
} from "../pod/pod-refusal.js";
import type { CapacityRefusalReason } from "../types.js";
import { readPodInfo } from "./budget.js";
import { type Harness, isHarness, MIB } from "./constants.js";
import {
  ADMISSION_BUSY_RETRY_AFTER_S,
  type AdmissionClass,
  AdmissionLockTimeoutError,
  admissionDir,
  appendDecisionLog,
  boundEntry,
  liveEntries,
  newEntry,
  type PendingEntry,
  readLedgerFile,
  reservationsOf,
  withAdmissionLock,
  writeLedgerFile,
} from "./ledger.js";
import { partitionPending } from "./pending.js";
import {
  type CapacityClass,
  type CapacitySnapshot,
  capacitySourcesFromEnv,
  needMet,
  readCapacity,
} from "./reading.js";
import { readWaiting, type WaitingQueue, waitingAheadOf } from "./waiting.js";

/**
 * The create gate (CONCEPTION f7587c86 §6.1 A2, AMENDMENT 2026-10-29): `sessions new`, `sessions
 * copy` / fork / by-the-way and `sessions new --from-template` call {@link admitCreate} BEFORE any
 * record, seat or transient adapter exists. It admits exactly when `acpx capacity --agent <h>
 * --need 1` would say "met" — same `readCapacity`, same fresh readings, same ledger — and otherwise
 * throws {@link CapacityRefusedError} (exit 75) with nothing created.
 *
 * WHO IS GATED: an AGENT creating a session (class `spawn`) and AUTOMATION (class `automation`,
 * CONCEPTION e8abe1e8 §3.2.1 — atrium's wakeup and brick-trigger creates, which wait in atrium's
 * queue when refused). Same check (`--need 1` on the agent figures, the human reserve kept back),
 * same reservation, same exit 75 with nothing created; `spawn` figures are net of the queued
 * automation (`reading.ts`), `automation` figures gross. `automation` is never INFERRED: only atrium,
 * which parks a refused create instead of failing it, sends it.
 *   1. `ACPX_ADMISSION_CLASS`, when set to a known class, decides: `spawn` and `automation` are
 *      gated, `interactive` and `delivery` are not. It is read
 *      once at CLI start and DELETED from the environment (`takeAdmissionClassFromEnv`), so it never
 *      reaches an owner, a harness or an agent's shell (§16). An acpx that predates it ignores it —
 *      why it is an env var and not a flag (review finding 1).
 *   2. Absent, the class is INFERRED: `spawn` iff the caller carries an agent identity
 *      (`ACPX_SESSION_RECORD_ID` / `ACPX_SESSION_URL`) AND runs inside a live owner's process tree
 *      (the census's `self`). Everything else — atrium's own creates, wakeups, brick triggers, a
 *      human's shell — is not gated.
 *
 * ⚠️ DO NOT DROP EITHER HALF OF THE INFERENCE.
 *   - Identity alone is not enough: an identity variable that leaked into ATRIUM's environment (an
 *     atrium restarted from an agent shell) would make every atrium create an "agent" create, refused
 *     before any atrium knows what exit 75 means. Atrium runs under the entrypoint supervisor
 *     (dumb-init → bash → node), never inside an owner tree, so ancestry is what keeps it ungated.
 *   - Ancestry alone is not enough: the brick CLI's local-mode trigger create runs INSIDE an agent's
 *     tree and sends no class, and it must stay ungated: its failure path would lose the run
 *     (CONCEPTION e8abe1e8 §4.3). acpx-ui strips the caller identity from every create it spawns
 *     (`withoutCallerIdentity`), which is what tells that create apart.
 *   Rows: "class: …" in test/capacity-admission.test.ts.
 *
 * NEVER GATED, whatever the class: a handover successor — `--from <id>` while <id>'s owner is live
 * (it is the caller's own session under `sessions handover`). An unconfigured box (no podinfo) and
 * an unmeasured one fail OPEN, and so does any lock I/O fault; only lock CONTENTION refuses
 * (`admission_busy`, §3.3).
 */

const ADMISSION_CLASSES: readonly AdmissionClass[] = [
  "interactive",
  "delivery",
  "automation",
  "spawn",
];

/**
 * Does this environment carry an admission class the runner set (a KNOWN one)? The routed branch and A-16's guard
 * run before (or after) `takeAdmissionClassFromEnv` deletes the variable, so they ask both: the value taken at
 * start, or the variable still in `env`.
 */
export function admissionClassDeclared(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    explicitClass?.value !== undefined ||
    (ADMISSION_CLASSES as readonly string[]).includes(env.ACPX_ADMISSION_CLASS?.trim() ?? "")
  );
}

type ExplicitClass = { readonly raw: string; readonly value: AdmissionClass | undefined };
let explicitClass: ExplicitClass | undefined;

/**
 * Reads `ACPX_ADMISSION_CLASS` once and deletes it from `env`. Called first thing in the CLI's
 * `main`, before anything can be spawned: the queue owner inherits `...process.env`
 * (`queue-owner-process.ts`), so a class left in place would reach every harness and every `acpx`
 * an agent runs from its shell — and would mark the AGENT's own creates with ATRIUM's class.
 */
export function takeAdmissionClassFromEnv(env: NodeJS.ProcessEnv = process.env): void {
  const raw = env.ACPX_ADMISSION_CLASS;
  if (raw === undefined) {
    return;
  }
  delete env.ACPX_ADMISSION_CLASS;
  const value = raw.trim();
  explicitClass = {
    raw,
    value: (ADMISSION_CLASSES as readonly string[]).includes(value)
      ? (value as AdmissionClass)
      : undefined,
  };
}

/**
 * The class atrium declared for THIS invocation (`ACPX_ADMISSION_CLASS`, consumed at CLI start by
 * {@link takeAdmissionClassFromEnv}), or `undefined` when none was sent or it was not a known class.
 * `sessions new|copy --sleeping` is accepted only for `automation` (UMQ K7, CONCEPTION §6.1).
 */
export function declaredAdmissionClass(): AdmissionClass | undefined {
  return explicitClass?.value;
}

/**
 * The value the control's entrypoint puts on the box's two person terminals — ttyd and VS Code's `serve-web` —
 * and on nothing else (`NV_WORKBENCH_SEAT=terminal`, an `env` prefix on those two commands only: atrium, and so
 * every agent's shell, never inherits it; a per-seat workbench carries a UUID there).
 */
const PERSON_TERMINAL_SEAT = "terminal";

/**
 * Is the caller an AGENT — the one rule the create gate, the wake gate and {@link callerAdmissionClass} share?
 * `ACPX_SESSION_RECORD_ID` / `ACPX_SESSION_URL` present (non-blank), and the shell is not one of the box's person
 * terminals. ⚠️ DO NOT DROP THE TERMINAL VETO: identity says "an agent's environment", and a person's terminal that
 * ever carried it (a tmux server an agent started and the person attached to, a pasted `export`) would otherwise
 * read as an agent — a person's prompt marked `spawn` at the broker. Nothing sets the two names there today; the
 * veto holds when something does. Only a switched box (`ACPX_WORKBENCH_HOST_TEMPLATE`) marks its terminals.
 * Held by test/agent-shell-class.test.ts.
 */
function hasAgentIdentity(env: NodeJS.ProcessEnv): boolean {
  if (env.NV_WORKBENCH_SEAT?.trim() === PERSON_TERMINAL_SEAT) {
    return false;
  }
  return Boolean(env.ACPX_SESSION_RECORD_ID?.trim() || env.ACPX_SESSION_URL?.trim());
}

/**
 * The class a CALL carries to the pod broker: the one atrium declared (`ACPX_ADMISSION_CLASS`, taken at CLI
 * start) wins; absent that, an agent caller reads `spawn` — the wake gate's rule ({@link wakeClassOf}); absent
 * both, `undefined` = a person at a bare terminal, which the broker reads as `interactive`. Identity alone NEVER
 * yields `interactive`: only atrium's explicit word, or the absence of any mark, reaches the person's reserve.
 * An older atrium runner strips the identity and sends no class: that stays unmarked (skew-safe).
 */
export function callerAdmissionClass(
  env: NodeJS.ProcessEnv = process.env,
): AdmissionClass | undefined {
  return explicitClass?.value ?? (hasAgentIdentity(env) ? "spawn" : undefined);
}

/** The newcomer's harness; an unknown command is reserved at the LARGEST `r_new` (rounds up, §9). */
function newcomerHarness(agentCommand: string): Harness {
  const kind = acpAdapterKind(agentCommand);
  return kind !== undefined && isHarness(kind) ? kind : "claude";
}

export type CreateAdmissionRequest = {
  /** For the decision log: which verb asked. */
  readonly verb: string;
  readonly agentCommand: string;
  /** `--record-id`, when the caller minted it. */
  readonly recordId?: string;
  /** `--from <id>`: a succession, never gated while <id>'s owner is live. */
  readonly successorOf?: string;
};

/** An admitted create's reservation. Bind it to the record once it exists; release it on failure. */
export type AdmissionTicket = {
  readonly key: string;
  bind(sessionId: string): Promise<void>;
  release(): Promise<void>;
};

type Decision =
  | { readonly kind: "not-gated"; readonly why: string }
  | { readonly kind: "admitted"; readonly entry: PendingEntry }
  | { readonly kind: "refused"; readonly error: CapacityRefusedError };

const gib = (bytes: number | null): string =>
  bytes === null ? "?" : `${(bytes / (1024 * MIB)).toFixed(2)} GiB`;

function reasonOf(snapshot: CapacitySnapshot, harness: Harness): CapacityRefusalReason {
  const guard = snapshot.bindingGuard?.[harness];
  if (guard === "G4") {
    return "memory_pressure";
  }
  return guard === "G3" ? "node_pressure" : "no_capacity";
}

/** For an agent (class `spawn`): the queued automation that takes the next free slots first. */
function queuedClause(snapshot: CapacitySnapshot): string {
  const w = snapshot.waiting.count;
  if (snapshot.class !== "spawn" || w === 0) {
    return "";
  }
  return ` ${w} waiting item${w === 1 ? " is" : "s are"} queued for room ahead of new agent sessions and start${w === 1 ? "s" : ""} first.`;
}

function refusalSentence(
  reason: CapacityRefusalReason,
  snapshot: CapacitySnapshot | undefined,
): string {
  if (reason === "admission_busy" || !snapshot) {
    const nothing = "Nothing was started or queued.";
    return `acpx: other session creations held the box's admission lock for 5 s. ${nothing} Retry in a few seconds; 'acpx capacity' shows the room left.`;
  }
  const nothing = `Nothing was started or queued.${queuedClause(snapshot)}`;
  if (reason === "cpu_pressure") {
    return `acpx: the box's CPU is saturated (${snapshot.cpu.someAvg60 ?? "?"} % of the last minute waiting for CPU, ${snapshot.owners.live} sessions live). No session was created. Spawn fewer, or later; messages to existing sessions are still delivered.`;
  }
  if (reason === "memory_pressure") {
    return `acpx: the box is stalling on memory right now (PSI full avg10 ${snapshot.pressure.psiFullAvg10 ?? "?"} %). ${nothing} See 'acpx capacity'; retry in a minute.`;
  }
  if (reason === "node_pressure") {
    return `acpx: the box is borrowing above its memory request and the node it shares has too little left (${gib(snapshot.pressure.nodeAvailableBytes)} available). ${nothing} See 'acpx capacity'; close sessions you have finished with, or retry later.`;
  }
  return (
    `acpx: the box has no memory for another agent session (${snapshot.owners.live} live, ` +
    `${snapshot.owners.starting} starting; ${gib(snapshot.chargedBytes)} charged of a ` +
    `${gib(snapshot.budgetBytes)} budget).${buildClause(snapshot)} ${nothing} See 'acpx capacity'; close sessions you ` +
    `have finished with, or retry when one finishes.`
  );
}

/**
 * A `no_capacity` refusal while a release build holds its reservation names it (CONCEPTION 25479d40
 * §5.2), so the agent knows the wait is a build's, and short — from `build.holder`.
 */
export function buildClause(snapshot: CapacitySnapshot): string {
  const holder = snapshot.build.holder;
  if (holder === null) {
    return "";
  }
  const since = Number.isNaN(Date.parse(holder.since))
    ? "?"
    : `${new Date(holder.since).toISOString().slice(11, 16)}Z`;
  return holder.phase === "building"
    ? ` A release build is running on this box (since ${since}); its room frees when it finishes.`
    : ` A release build is waiting for room on this box (since ${since}); new agent work is held until it has run.`;
}

/** The decision line's release-build fields, only while one holds its reservation. */
function buildLogFields(snapshot: CapacitySnapshot | undefined): Record<string, unknown> {
  const holder = snapshot?.build.holder;
  return holder
    ? { buildKey: holder.key, buildPhase: holder.phase, buildChargedBytes: holder.chargedBytes }
    : {};
}

/** G5 asks for patience, not a different shape: avg300 ≥ 40 % needs minutes to ease. */
const CPU_PRESSURE_RETRY_AFTER_S = 120;

function snapshotTokenFields(snapshot: CapacitySnapshot, reason: CapacityRefusalReason): string[] {
  if (reason === "cpu_pressure") {
    // The memory figures (`free_slots`, `need_mib`, …) would describe a refusal that was not about memory.
    return [
      `box=${snapshot.box}`,
      `cpu_some_avg60=${snapshot.cpu.someAvg60 ?? "?"}`,
      `cpu_some_avg300=${snapshot.cpu.someAvg300 ?? "?"}`,
      `live=${snapshot.owners.live}`,
    ];
  }
  return [
    `box=${snapshot.box}`,
    `basis=${snapshot.basis}`,
    `free_slots=${snapshot.freeSlots?.[snapshot.agent] ?? 0}`,
    `need_mib=${Math.round(snapshot.reserveNewBytes[snapshot.agent] / MIB)}`,
    "releasable_mib=0",
  ];
}

/**
 * The refusal. `queued_ahead=<W>` (CONCEPTION e8abe1e8 §3.2.5) is APPENDED last on every token line,
 * `admission_busy` included: the queued automation the gate saw at decision time (for an
 * `automation` create, the whole queue, itself included). Additive — `protocol=1` keeps its meaning.
 */
function retryAfterOf(reason: CapacityRefusalReason): number {
  if (reason === "cpu_pressure") {
    return CPU_PRESSURE_RETRY_AFTER_S;
  }
  return reason === "admission_busy" ? ADMISSION_BUSY_RETRY_AFTER_S : 60;
}

function tokenFields(
  reason: CapacityRefusalReason,
  snapshot: CapacitySnapshot | undefined,
  queuedAhead: number,
): string[] {
  return [
    `reason=${reason}`,
    "nothing_started=true",
    "protocol=1",
    ...(snapshot ? snapshotTokenFields(snapshot, reason) : []),
    `retry_after_s=${retryAfterOf(reason)}`,
    `queued_ahead=${queuedAhead}`,
  ];
}

export function capacityRefusal(
  reason: CapacityRefusalReason,
  snapshot?: CapacitySnapshot,
  queuedAhead: number = snapshot?.waiting.count ?? 0,
): CapacityRefusedError {
  const retryAfterS = retryAfterOf(reason);
  return new CapacityRefusedError({
    tokenLine: `acpx: REFUSED ${tokenFields(reason, snapshot, queuedAhead).join(" ")}`,
    sentence: refusalSentence(reason, snapshot),
    detail: {
      reason,
      nothingStarted: true,
      retryAfterS,
      queuedAhead,
      ...(snapshot ? { capacity: snapshot } : {}),
    },
  });
}

type GateContext = {
  readonly request: CreateAdmissionRequest;
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly explicit: AdmissionClass | undefined;
  /** `automation` only when sent explicitly; every other gated create sizes as `spawn`. */
  readonly capacityClass: CapacityClass;
  readonly harness: Harness;
};

function snapshotFields(snapshot: CapacitySnapshot, harness: Harness): Record<string, unknown> {
  return {
    box: snapshot.box,
    basis: snapshot.basis,
    verdict: snapshot.verdict,
    rNew: snapshot.reserveNewBytes[harness],
    budget: snapshot.budgetBytes,
    committed: snapshot.committedBytes,
    charged: snapshot.chargedBytes,
    pending: snapshot.pendingBytes,
    freeSlots: snapshot.freeSlots?.[harness] ?? null,
    bindingGuard: snapshot.bindingGuard?.[harness] ?? null,
    live: snapshot.owners.live,
    starting: snapshot.owners.starting,
    cpuPsiSomeAvg10: snapshot.pressure.cpuPsiSomeAvg10,
    cpuPsiSomeAvg60: snapshot.cpu.someAvg60,
    cpuPsiSomeAvg300: snapshot.cpu.someAvg300,
    cpuState: snapshot.cpu.state,
    nodeLoad1: snapshot.pressure.nodeLoad1,
  };
}

function logLine(
  ctx: GateContext,
  decision: string,
  snapshot: CapacitySnapshot | undefined,
  extra: Record<string, unknown>,
  waiting: WaitingQueue,
): Record<string, unknown> {
  const invalid = explicitClass && !explicitClass.value ? { invalidClass: explicitClass.raw } : {};
  return {
    ts: new Date().toISOString(),
    decision,
    class: ctx.explicit ?? "spawn",
    classSource: ctx.explicit ? "env" : "inferred",
    ...invalid,
    verb: ctx.request.verb,
    caller: ctx.env.ACPX_SESSION_URL ?? ctx.env.ACPX_SESSION_RECORD_ID ?? null,
    callerPid: process.pid,
    harness: ctx.harness,
    waiting: waiting.count,
    ...(snapshot ? snapshotFields(snapshot, ctx.harness) : {}),
    ...buildLogFields(snapshot),
    ...extra,
  };
}

/** Why this create is not gated after all, once the reading is in hand — or undefined. */
function notGatedReason(
  ctx: GateContext,
  snapshot: CapacitySnapshot,
  liveIds: ReadonlySet<string>,
): string | undefined {
  if (!ctx.explicit && !snapshot.owners.trees.some((tree) => tree.self)) {
    return "not-in-owner-tree";
  }
  if (ctx.request.successorOf !== undefined && liveIds.has(ctx.request.successorOf)) {
    return "successor";
  }
  return snapshot.verdict === "unconfigured" || snapshot.verdict === "unmeasured"
    ? snapshot.verdict
    : undefined;
}

/**
 * G5 (brick 4d74a0d9, CONCEPTION 25479d40 §4.2, review R1): a CREATE-ONLY check for class `spawn`.
 *
 * ⚠️ DO NOT MOVE THIS INTO `computeFormula` / `freeSlots` / `needMet`. Those serve the wake gate
 * (`judgeWake`) and atrium's `acpx capacity --class automation --need 1` release probe as well: a
 * CPU term there would freeze every wake and atrium's whole held-message queue for the length of a
 * CPU episode (3 h on 2026-11-17), labelled as a memory refusal. Rows: "G5 never refuses …" in
 * test/capacity-cpu-guard.test.ts.
 */
export function cpuRefuses(snapshot: CapacitySnapshot): boolean {
  return snapshot.class === "spawn" && snapshot.cpu.refusesAgentCreates;
}

/** The decision on a gated create: `acpx capacity --need 1`'s own test, nothing else. */
function admitOrRefuse(ctx: GateContext, snapshot: CapacitySnapshot, now: Date): Decision {
  if (!needMet(snapshot, 1)) {
    return { kind: "refused", error: capacityRefusal(reasonOf(snapshot, ctx.harness), snapshot) };
  }
  if (cpuRefuses(snapshot)) {
    return { kind: "refused", error: capacityRefusal("cpu_pressure", snapshot) };
  }
  const entry = newEntry({
    key: ctx.request.recordId ?? `adm-${randomUUID()}`,
    sessionId: ctx.request.recordId,
    harness: ctx.harness,
    bytes: snapshot.reserveNewBytes[ctx.harness],
    admissionClass: ctx.capacityClass,
    origin: ctx.request.verb,
    now,
  });
  return { kind: "admitted", entry };
}

function decisionExtra(decision: Decision): Record<string, unknown> {
  if (decision.kind === "not-gated") {
    return { why: decision.why };
  }
  return decision.kind === "refused"
    ? { reason: decision.error.capacityRefusal.reason }
    : { key: decision.entry.key };
}

/** Everything between lock and unlock (§5 steps 1–5): read, decide, write the entry and the log. */
async function decideUnderLock(ctx: GateContext): Promise<Decision> {
  const now = new Date();
  const sources = capacitySourcesFromEnv(ctx.env);
  const entries = liveEntries(await readLedgerFile(ctx.dir), now.getTime());
  const reservations = reservationsOf(entries, sources.sessionsDir);
  const waiting = readWaiting(ctx.dir, now);
  const snapshot = readCapacity({
    agent: ctx.harness,
    sources,
    pending: reservations,
    waiting,
    admissionClass: ctx.capacityClass,
    now,
  });
  const liveIds = new Set(snapshot.owners.trees.map((tree) => tree.sessionId));
  const why = notGatedReason(ctx, snapshot, liveIds);
  const decision: Decision =
    why === undefined ? admitOrRefuse(ctx, snapshot, now) : { kind: "not-gated", why };
  // The SAME partition the reading charged by (`pending.ts`): what it no longer counts is pruned.
  const { keptKeys } = partitionPending(reservations, liveIds);
  const kept = entries.filter((entry) => keptKeys.has(entry.key));
  if (decision.kind === "admitted" || kept.length !== entries.length) {
    await writeLedgerFile(ctx.dir, decision.kind === "admitted" ? [...kept, decision.entry] : kept);
  }
  await appendDecisionLog(
    ctx.dir,
    logLine(ctx, decision.kind, snapshot, decisionExtra(decision), waiting),
    now,
  );
  return decision;
}

/**
 * ⚠️ THE A-8 GUARD IS NOT AN INSTRUMENT FAULT (block A9, A8 TE finding F5). Every fail-open path below
 * treats an I/O fault of the ledger or its lock as "admit without a check"; `pod_foreign_write` is a
 * REFUSAL that fires in an agent pod, so swallowing it would turn "an agent pod must never touch the
 * box-wide ledger" into "an agent pod's admission quietly passes". `test/pod-admission-guard.test.ts`
 * holds the case per catch site. Call this FIRST in every `catch` that can fail open or stay silent.
 */
function rethrowGuard(error: unknown): void {
  if (error instanceof PodForeignWriteError) {
    throw error;
  }
}

/** The ledger's lock file: the one box-wide path every admission entry point would write. */
function assertLedgerWriteAllowed(env: NodeJS.ProcessEnv): void {
  assertBoxWideWriteAllowed("ledger", path.join(admissionDir(env), "admission.lock"), env);
}

function failOpen(stage: string, error: unknown): undefined {
  rethrowGuard(error);
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[acpx] WARNING: session admission ${stage} failed (${message}); admitting without a check\n`,
  );
  return undefined;
}

export function ticketFor(dir: string, key: string): AdmissionTicket {
  const update = async (change: (entries: PendingEntry[]) => PendingEntry[]) => {
    try {
      await withAdmissionLock(dir, async () => {
        await writeLedgerFile(dir, change(await readLedgerFile(dir)));
      });
    } catch (error) {
      rethrowGuard(error);
      // Best effort: an unbound entry is dropped once its admitter exits, an unreleased one at its
      // TTL — both only ever over-reserve for a while, never under-reserve.
    }
  };
  return {
    key,
    // Bound ⇒ the reservation outlives this CLI until its session runs or its class TTL ends
    // (`pending.ts`): atrium prompts the record from ANOTHER process, maybe after a restart.
    bind: (sessionId) =>
      update((entries) =>
        entries.map((entry) =>
          entry.key === key ? boundEntry(entry, sessionId, new Date()) : entry,
        ),
      ),
    release: () => update((entries) => entries.filter((entry) => entry.key !== key)),
  };
}

/** The checks that need no lock and no reading: an undefined result means "not gated". */
function gateContextFor(
  request: CreateAdmissionRequest,
  env: NodeJS.ProcessEnv,
): GateContext | undefined {
  const explicit = explicitClass?.value;
  const gatedClass =
    explicit === undefined
      ? hasAgentIdentity(env)
      : explicit === "spawn" || explicit === "automation";
  if (!gatedClass) {
    return undefined;
  }
  if (!readPodInfo(capacitySourcesFromEnv(env).podinfoDir).present) {
    return undefined; // unconfigured box: nothing is ever refused (§3.3), and no lock is taken
  }
  return {
    request,
    env,
    dir: admissionDir(env),
    explicit,
    capacityClass: explicit === "automation" ? "automation" : "spawn",
    harness: newcomerHarness(request.agentCommand),
  };
}

async function decide(ctx: GateContext): Promise<Decision | undefined> {
  try {
    return await withAdmissionLock(ctx.dir, () => decideUnderLock(ctx));
  } catch (error) {
    if (!(error instanceof AdmissionLockTimeoutError)) {
      return failOpen("lock or ledger", error);
    }
    // The waiting dir needs no lock (temp + rename writes), so even a busy refusal says what waits.
    const waiting = readWaiting(ctx.dir);
    await appendDecisionLog(
      ctx.dir,
      logLine(ctx, "refused", undefined, { reason: "admission_busy" }, waiting),
      new Date(),
    );
    return {
      kind: "refused",
      error: capacityRefusal("admission_busy", undefined, waiting.count),
    };
  }
}

/**
 * Admit an agent's create, or throw {@link CapacityRefusedError}. Returns a ticket when a
 * reservation was written, `undefined` when this create is not gated (or the gate failed open).
 */
export async function admitCreate(
  request: CreateAdmissionRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AdmissionTicket | undefined> {
  assertLedgerWriteAllowed(env);
  const ctx = gateContextFor(request, env);
  const decision = ctx ? await decide(ctx) : undefined;
  if (decision?.kind === "refused") {
    throw decision.error;
  }
  return ctx && decision?.kind === "admitted" ? ticketFor(ctx.dir, decision.entry.key) : undefined;
}

/** The ledger's live reservations, read WITHOUT the lock (temp+rename writes) — for `acpx capacity`. */
export async function readPendingReservationsForProbe(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReturnType<typeof reservationsOf>> {
  try {
    return reservationsOf(
      liveEntries(await readLedgerFile(admissionDir(env)), Date.now()),
      capacitySourcesFromEnv(env).sessionsDir,
    );
  } catch {
    return [];
  }
}

/** The waiting dir the gate reads, for `acpx capacity` — the same queue, the same freshness rule. */
export function readWaitingForProbe(env: NodeJS.ProcessEnv = process.env): WaitingQueue {
  return readWaiting(admissionDir(env));
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The WAKE gate (brick 2b3b259f, CONCEPTION A1 §3–§5)
// ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A message to a session whose owner was released after idle (or died) cold-starts a new owner —
 * the same ~450 MiB as a create, which v1 never checked. {@link admitWake} is that check: the same
 * lock, the same `readCapacity` and ledger, the same `--need 1` test as {@link admitCreate}. It runs
 * where `sendSession` would spawn an owner (the only owner-start point in acpx) and behind
 * `acpx capacity admit-wake`, atrium's pre-admission before it stores a message.
 *
 * WHO IS GATED (§3.2, §4.3) — {@link wakeClassOf}, the one mapping:
 *   - `admit-wake --class delivery|automation` (atrium's word for the request) decides first;
 *   - else `ACPX_ADMISSION_CLASS` (atrium's runner spawns): `delivery`, `automation`, `spawn` are gated,
 *     `interactive` (an authenticated human) is NEVER gated — logged with a lock-free reading;
 *   - else INFERRED, as for creates: an agent identity inside a live owner's tree is `spawn` — an
 *     agent's own `acpx prompt`. No identity (a shell outside any agent, an older atrium) is not gated.
 *   ⚠️ `delivery` IS GATED HERE, unlike for a create (where an agent's create through atrium's API stays
 *   ungated, e8abe1e8 §13.4): an agent's message must be refused at once (Daniel, 2026-11-06).
 *
 * NEVER GATED: a live or starting target (the caller checks the lease first; a target found live
 * under the lock reads `not-needed`); a fresh handover successor ({@link isFreshSuccessor}); a closed
 * record carrying `--message-id` (its owner refuses it, B3); an unconfigured or unmeasured box; any
 * lock or ledger I/O fault (fail open). Only lock CONTENTION refuses (`admission_busy`).
 *
 * THE REFUSAL TEXT HAS ONE AUTHOR — {@link wakeRefusal}, below. `acpx prompt` prints it, `admit-wake`
 * returns it, atrium's 503 relays it verbatim and `send-message.sh` prints that field (§5).
 */

export type WakeTarget = {
  readonly id: string;
  readonly agentCommand: string;
  readonly seatId?: string;
  readonly holderActive?: boolean;
  readonly holderOrdinal?: number;
  readonly lastPromptAt?: string;
};

export type WakeAdmissionRequest = {
  /**
   * `set` (brick 5c44d8ba, DESIGN §5): an ownerless `acpx <agent> set …` the record could not vouch
   * for, whose direct connect starts the agent for a few seconds. Same class resolution, sized as a
   * spawn; only its refusal text differs ({@link wakeRefusal}).
   */
  readonly verb: "prompt" | "capacity admit-wake" | "set";
  readonly target: WakeTarget;
  /** `verb:"set"` only: the setting being changed (`model`, `effort`, `mode`, a config id). */
  readonly setting?: string;
  /** `admit-wake --class`. Absent ⇒ `ACPX_ADMISSION_CLASS`, else inferred. */
  readonly flagClass?: "delivery" | "automation";
  /** The sending session's record id, for the decision log. */
  readonly sender?: string;
  /** A closed record prompted with `--message-id`: its owner refuses it (B3) — logged, never gated. */
  readonly closedWithMessageId?: boolean;
  /** The target seat's display name, read only when refusing. */
  readonly seatName?: () => Promise<string | undefined>;
};

/** What `admit-wake --format json` returns as `refusal` (CONCEPTION §4.1, contract note 17:55Z). */
export type WakeRefusal = {
  /** The FULL product text: the token line, the sentences, and (admit-wake only) the pre-S1 hint. */
  readonly message: string;
  readonly tokenLine: string;
  readonly reason: CapacityRefusalReason;
  readonly retryAfterS: number;
  readonly queuedAhead: number;
  readonly box: string | null;
  readonly live: number | null;
  readonly starting: number | null;
  readonly freeSlots: number | null;
  readonly needMib: number | null;
  /** A pod-plane `admission_busy` only (brick 9c316c74 F4): the failed leg — never on the token line. */
  readonly detail?: AdmissionBusyLeg;
};

export type WakeDecision =
  | { readonly decision: "not-needed" }
  | { readonly decision: "not-gated"; readonly why: string }
  | {
      readonly decision: "admitted" | "already-reserved";
      readonly key: string;
      readonly expiresAt: string;
    }
  | {
      readonly decision: "refused";
      readonly error: CapacityRefusedError;
      readonly refusal: WakeRefusal;
    };

type WakeClass = {
  readonly value: AdmissionClass;
  readonly source: "flag" | "env" | "inferred";
};

/**
 * The one mapping from who asks to a wake's admission class (§3.2's class table). `undefined` = not
 * gated and not logged: no class was sent and no agent identity is present — a shell outside any
 * agent, or an older atrium's runner, which strips the caller identity and sends no class (skew-safe).
 */
function wakeClassOf(request: WakeAdmissionRequest, env: NodeJS.ProcessEnv): WakeClass | undefined {
  if (request.flagClass !== undefined) {
    return { value: request.flagClass, source: "flag" };
  }
  const explicit = explicitClass?.value;
  if (explicit !== undefined) {
    return { value: explicit, source: "env" };
  }
  return hasAgentIdentity(env) ? { value: "spawn", source: "inferred" } : undefined;
}

type WakeContext = {
  readonly request: WakeAdmissionRequest;
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly cls: WakeClass;
  /** `automation` gets the gross figures; every other gated wake sizes as an agent (net of W). */
  readonly capacityClass: CapacityClass;
  readonly harness: Harness;
};

const MINUTE_MS = 60_000;

/**
 * Make-room instrumentation (§3.4, review #11): live owners by `now − last_used_at`. An
 * approximation — a long turn that started earlier reads "idle" — enough to decide §10(a) on data.
 * The three always sum to `live`; an unreadable `last_used_at` counts as recent.
 */
function idleFields(snapshot: CapacitySnapshot, nowMs: number): Record<string, number> {
  const counts = { liveRecent: 0, liveIdle2to5m: 0, liveIdleGe5m: 0 };
  for (const tree of snapshot.owners.trees) {
    const ageMs = nowMs - Date.parse(tree.facts?.lastUsedAt ?? "");
    if (ageMs >= 5 * MINUTE_MS) {
      counts.liveIdleGe5m += 1;
    } else if (ageMs >= 2 * MINUTE_MS) {
      counts.liveIdle2to5m += 1;
    } else {
      counts.liveRecent += 1;
    }
  }
  return counts;
}

function settingField(setting: string | undefined): { setting?: string } {
  return setting === undefined ? {} : { setting };
}

/** Who asked, and for whom — the fixed part of every wake decision line (C12). */
function wakeIdentityFields(ctx: WakeContext): Record<string, unknown> {
  const { request } = ctx;
  return {
    target: request.target.id,
    targetSeat: request.target.seatId ?? null,
    verb: request.verb,
    ...settingField(request.setting),
    class: ctx.cls.value,
    classSource: ctx.cls.source,
    ...(explicitClass && !explicitClass.value ? { invalidClass: explicitClass.raw } : {}),
    caller: ctx.env.ACPX_SESSION_URL ?? ctx.env.ACPX_SESSION_RECORD_ID ?? null,
    callerPid: process.pid,
    sender: request.sender ?? null,
    harness: ctx.harness,
  };
}

function wakeLogLine(
  ctx: WakeContext,
  decision: string,
  snapshot: CapacitySnapshot | undefined,
  extra: Record<string, unknown>,
  now: Date,
): Record<string, unknown> {
  const reading = snapshot
    ? {
        waiting: snapshot.waiting.count,
        ...snapshotFields(snapshot, ctx.harness),
        ...idleFields(snapshot, now.getTime()),
      }
    : {};
  return {
    ts: now.toISOString(),
    kind: "wake",
    decision,
    ...wakeIdentityFields(ctx),
    ...reading,
    ...buildLogFields(snapshot),
    ...extra,
  };
}

async function logWake(
  ctx: WakeContext,
  decision: string,
  snapshot: CapacitySnapshot | undefined,
  extra: Record<string, unknown>,
  now: Date = new Date(),
): Promise<void> {
  await appendDecisionLog(ctx.dir, wakeLogLine(ctx, decision, snapshot, extra, now), now);
}

/**
 * §3.3 (review #13) — exactly the `sessions handover` shape, all three: the target is its seat's
 * ACTIVE holder; a LIVE owner holds the same seat with a LOWER ordinal (its predecessor, whose turn
 * runs the handover); the target has never had a turn. Mail to a retired holder, a later wake of an
 * active holder whose predecessor lingers, and an activation whose predecessor is dead are wakes.
 * Rows: "successor:" in test/capacity-wake.test.ts.
 */
export function isFreshSuccessor(target: WakeTarget, snapshot: CapacitySnapshot): boolean {
  const ordinal = target.holderOrdinal;
  if (target.holderActive !== true || target.lastPromptAt || !target.seatId) {
    return false;
  }
  return (
    ordinal !== undefined &&
    snapshot.owners.trees.some((tree) => {
      const facts = tree.facts;
      return (
        tree.sessionId !== target.id &&
        facts !== undefined &&
        facts.seatId === target.seatId &&
        facts.holderOrdinal !== undefined &&
        facts.holderOrdinal < ordinal
      );
    })
  );
}

function wakeNotGatedReason(ctx: WakeContext, snapshot: CapacitySnapshot): string | undefined {
  if (ctx.cls.source === "inferred" && !snapshot.owners.trees.some((tree) => tree.self)) {
    return "not-in-owner-tree";
  }
  if (isFreshSuccessor(ctx.request.target, snapshot)) {
    return "successor";
  }
  return snapshot.verdict === "unconfigured" || snapshot.verdict === "unmeasured"
    ? snapshot.verdict
    : undefined;
}

type WakeVerdict =
  | { readonly kind: "not-needed" }
  | { readonly kind: "not-gated"; readonly why: string }
  | { readonly kind: "already-reserved"; readonly entry: PendingEntry }
  | { readonly kind: "admitted"; readonly entry: PendingEntry }
  | { readonly kind: "refused"; readonly reason: CapacityRefusalReason };

/**
 * "Already reserved" (§3.2): a live, still-charged, unspent entry for this very session — a create's
 * first turn, an automation create's first prompt, atrium's route pre-admission before its runner's
 * prompt, or a second concurrent prompt to the same released session. Admitted without a new entry,
 * so one wake is charged once.
 */
function reservedFor(
  targetId: string,
  entries: readonly PendingEntry[],
  reservations: ReturnType<typeof reservationsOf>,
  liveIds: ReadonlySet<string>,
): PendingEntry | undefined {
  const { keptKeys } = partitionPending(reservations, liveIds);
  const keys = new Set(
    reservations
      .filter((r) => r.sessionId === targetId && !r.spent && keptKeys.has(r.key))
      .map((r) => r.key),
  );
  return entries.find((entry) => keys.has(entry.key));
}

type WakeReading = {
  readonly now: Date;
  readonly entries: readonly PendingEntry[];
  readonly reservations: ReturnType<typeof reservationsOf>;
  readonly snapshot: CapacitySnapshot;
  readonly liveIds: ReadonlySet<string>;
};

function judgeWake(ctx: WakeContext, reading: WakeReading): WakeVerdict {
  const { target } = ctx.request;
  const { snapshot } = reading;
  if (reading.liveIds.has(target.id)) {
    return { kind: "not-needed" };
  }
  const why = wakeNotGatedReason(ctx, snapshot);
  if (why !== undefined) {
    return { kind: "not-gated", why };
  }
  const reserved = reservedFor(target.id, reading.entries, reading.reservations, reading.liveIds);
  if (reserved) {
    return { kind: "already-reserved", entry: reserved };
  }
  if (!needMet(snapshot, 1)) {
    return { kind: "refused", reason: reasonOf(snapshot, ctx.harness) };
  }
  const entry = newEntry({
    key: `wake:${target.id}`,
    sessionId: target.id,
    harness: ctx.harness,
    bytes: snapshot.reserveNewBytes[ctx.harness],
    admissionClass: ctx.cls.value,
    origin: ctx.request.verb,
    now: reading.now,
    kind: "wake",
  });
  return { kind: "admitted", entry };
}

function wakeVerdictExtra(verdict: WakeVerdict): Record<string, unknown> {
  switch (verdict.kind) {
    case "not-gated":
      return { why: verdict.why };
    case "refused":
      return { reason: verdict.reason };
    case "admitted":
    case "already-reserved":
      return { key: verdict.entry.key };
    default:
      return {};
  }
}

/** Lock to unlock: read, decide, prune and write the ledger, log. Nothing slower happens here. */
async function decideWakeUnderLock(
  ctx: WakeContext,
): Promise<{ verdict: WakeVerdict; snapshot: CapacitySnapshot }> {
  const now = new Date();
  const sources = capacitySourcesFromEnv(ctx.env);
  const entries = liveEntries(await readLedgerFile(ctx.dir), now.getTime());
  const reservations = reservationsOf(entries, sources.sessionsDir);
  const snapshot = readCapacity({
    agent: ctx.harness,
    sources,
    pending: reservations,
    // A-87: a target IN the line counts only the items AHEAD of it (never itself) — the held-queue deadlock.
    waiting: waitingAheadOf(readWaiting(ctx.dir, now), ctx.request.target.id),
    admissionClass: ctx.capacityClass,
    now,
  });
  const liveIds = new Set(snapshot.owners.trees.map((tree) => tree.sessionId));
  const verdict = judgeWake(ctx, { now, entries, reservations, snapshot, liveIds });
  const { keptKeys } = partitionPending(reservations, liveIds);
  const kept = entries.filter((entry) => keptKeys.has(entry.key));
  if (verdict.kind === "admitted") {
    const others = kept.filter((entry) => entry.key !== verdict.entry.key);
    await writeLedgerFile(ctx.dir, [...others, verdict.entry]);
  } else if (kept.length !== entries.length) {
    await writeLedgerFile(ctx.dir, kept);
  }
  await logWake(ctx, verdict.kind, snapshot, wakeVerdictExtra(verdict), now);
  return { verdict, snapshot };
}

// ── The refusal text: written ONCE, here (CONCEPTION §5.1) ────────────────────────────────────────

const WAKE_BUSY_LINE =
  "acpx: other session starts held the box's admission lock for 5 s. Nothing was started or queued. Retry in a few seconds; 'acpx capacity' shows the room left.";

type WakeTextInput = {
  readonly reason: CapacityRefusalReason;
  /** `verb:"set"` only — its own token field and sentence, and never a `--final-report` offer. */
  readonly setting?: string;
  readonly snapshot: CapacitySnapshot | undefined;
  readonly queuedAhead: number;
  readonly target: WakeTarget;
  readonly seatName: string | undefined;
  readonly harness: Harness;
};

function whoOf(target: WakeTarget, seatName: string | undefined): string {
  const session = `session ${target.id.slice(0, 8)}`;
  return seatName ? `${seatName} (${session})` : session;
}

function waitingTail(snapshot: CapacitySnapshot, queuedAhead: number): string {
  if (snapshot.class !== "spawn" || queuedAhead === 0) {
    return "";
  }
  const one = queuedAhead === 1;
  return ` ${queuedAhead} waiting item${one ? " takes" : "s take"} the next free slots first.`;
}

function wakeNoRoomLine(input: WakeTextInput, snapshot: CapacitySnapshot): string {
  const who = whoOf(input.target, input.seatName);
  const nothing = `Nothing was started or queued.${waitingTail(snapshot, input.queuedAhead)}`;
  if (input.reason === "memory_pressure") {
    return `acpx: no memory to wake ${who} right now: the box is stalling on memory (PSI full avg10 ${snapshot.pressure.psiFullAvg10 ?? "?"} %). ${nothing}`;
  }
  if (input.reason === "node_pressure") {
    return `acpx: no memory to wake ${who}: the box is borrowing above its memory request and the node it shares has too little left (${gib(snapshot.pressure.nodeAvailableBytes)} available). ${nothing}`;
  }
  const needMib = Math.round(snapshot.reserveNewBytes[input.harness] / MIB);
  return (
    `acpx: no memory to wake ${who}: it has no running agent process (released after idle, or ` +
    `stopped), and starting one needs ~${needMib} MiB the box does not have ` +
    `(${snapshot.owners.live} live, ${snapshot.owners.starting} starting; ` +
    `${gib(snapshot.chargedBytes)} charged of a ${gib(snapshot.budgetBytes)} budget).${buildClause(snapshot)} ${nothing}`
  );
}

/**
 * A wake refusal's sentences (A-10): the reason-specific figures, or the busy-lock line — nothing
 * else. The atrium-down sentence is `handlePrompt`'s fallback branch's alone (`prompt-routing.ts`):
 * here it would be false for `admit-wake`, for atrium's own delivery spawns and for D1's back door.
 */
function wakeSentences(input: WakeTextInput): string[] {
  const { snapshot } = input;
  if (input.reason === "admission_busy" || !snapshot) {
    return [WAKE_BUSY_LINE];
  }
  return [wakeNoRoomLine(input, snapshot)];
}

/**
 * A refused ownerless `set` (brick 5c44d8ba, DESIGN §6 T3). Nothing was written: the gate runs
 * before the record write, as `beforePersist` does for a send.
 */
function setSentences(input: WakeTextInput, setting: string, retryAfterS: number): string[] {
  return [
    `acpx: Changing ${setting} on ${whoOf(input.target, input.seatName)} needs to start its agent for a few seconds, and this box has no room for that right now. Nothing was changed. Retry in ${retryAfterS} s, or make the change while the session is running — a running session applies it without starting anything.`,
  ];
}

/** A wake's text, or a set's (brick 5c44d8ba): its token field and its sentences. */
function refusalText(
  input: WakeTextInput,
  retryAfterS: number,
): { setField: string[]; sentence: string } {
  const { setting } = input;
  if (setting === undefined) {
    return { setField: [], sentence: wakeSentences(input).join("\n") };
  }
  return {
    setField: [`set=${setting}`],
    sentence: setSentences(input, setting, retryAfterS).join("\n"),
  };
}

/**
 * THE wake refusal (CONCEPTION §5.1, §5.2): line 1 = the v1 token line + `wake=<record id>`
 * (additive; `protocol=1`), then the sentences. The error is what `acpx prompt` throws (text mode
 * prints every line; JSON mode carries the sentences as `data.message`); `refusal` is what
 * `admit-wake` returns, whose `message` atrium's 503 relays byte for byte.
 */
export function wakeRefusal(input: WakeTextInput): {
  error: CapacityRefusedError;
  refusal: WakeRefusal;
} {
  const { snapshot, reason, queuedAhead } = input;
  const retryAfterS = retryAfterOf(reason);
  const tokenSnapshot = reason === "admission_busy" ? undefined : snapshot;
  const { setField, sentence } = refusalText(input, retryAfterS);
  // `set=` sits BEFORE `wake=`, which stays: an A1 token parser keyed on `wake=` still matches.
  const tokenLine = `acpx: REFUSED ${[...tokenFields(reason, tokenSnapshot, queuedAhead), ...setField, `wake=${input.target.id}`].join(" ")}`;
  const error = new CapacityRefusedError({
    tokenLine,
    sentence,
    detail: {
      reason,
      nothingStarted: true,
      retryAfterS,
      queuedAhead,
      ...(tokenSnapshot ? { capacity: tokenSnapshot } : {}),
      message: sentence,
      wake: { sessionId: input.target.id, seatId: input.target.seatId ?? null },
    },
  });
  return {
    error,
    refusal: {
      message: `${tokenLine}\n${sentence}`,
      tokenLine,
      reason,
      retryAfterS,
      queuedAhead,
      ...refusalFigures(tokenSnapshot, input.harness),
    },
  };
}

type RefusalFigures = Pick<WakeRefusal, "box" | "live" | "starting" | "freeSlots" | "needMib">;

function refusalFigures(snapshot: CapacitySnapshot | undefined, harness: Harness): RefusalFigures {
  if (!snapshot) {
    return { box: null, live: null, starting: null, freeSlots: null, needMib: null };
  }
  return {
    box: snapshot.box,
    live: snapshot.owners.live,
    starting: snapshot.owners.starting,
    freeSlots: snapshot.freeSlots?.[harness] ?? 0,
    needMib: Math.round(snapshot.reserveNewBytes[harness] / MIB),
  };
}

async function refusedWake(
  ctx: WakeContext,
  reason: CapacityRefusalReason,
  snapshot: CapacitySnapshot | undefined,
  queuedAhead: number,
): Promise<WakeDecision> {
  let seatName: string | undefined;
  try {
    seatName = await ctx.request.seatName?.();
  } catch {
    seatName = undefined; // display-only: a label never changes a decision
  }
  const { error, refusal } = wakeRefusal({
    reason,
    ...(ctx.request.verb === "set" ? { setting: ctx.request.setting ?? "a setting" } : {}),
    snapshot,
    queuedAhead,
    target: ctx.request.target,
    seatName,
    harness: ctx.harness,
  });
  return { decision: "refused", error, refusal };
}

async function toWakeDecision(
  ctx: WakeContext,
  result: { verdict: WakeVerdict; snapshot: CapacitySnapshot },
): Promise<WakeDecision> {
  const { verdict, snapshot } = result;
  switch (verdict.kind) {
    case "not-needed":
      return { decision: "not-needed" };
    case "not-gated":
      return { decision: "not-gated", why: verdict.why };
    case "refused":
      return await refusedWake(ctx, verdict.reason, snapshot, snapshot.waiting.count);
    default:
      return {
        decision: verdict.kind,
        key: verdict.entry.key,
        expiresAt: verdict.entry.expiresAt,
      };
  }
}

async function decideWake(ctx: WakeContext): Promise<WakeDecision> {
  let result: { verdict: WakeVerdict; snapshot: CapacitySnapshot };
  try {
    result = await withAdmissionLock(ctx.dir, () => decideWakeUnderLock(ctx));
  } catch (error) {
    if (!(error instanceof AdmissionLockTimeoutError)) {
      failOpen("lock or ledger", error);
      return { decision: "not-gated", why: "fail-open" };
    }
    const waiting = readWaiting(ctx.dir);
    await logWake(ctx, "refused", undefined, { reason: "admission_busy", waiting: waiting.count });
    return await refusedWake(ctx, "admission_busy", undefined, waiting.count);
  }
  return await toWakeDecision(ctx, result);
}

/**
 * An authenticated human's wake (class `interactive`, §10 b): never gated, never held, never warned —
 * but logged with a LOCK-FREE reading (the `acpx capacity` probe path), so an over-budget human start
 * is visible (review #12). One census; the admission lock is never touched.
 */
async function admitInteractiveWake(ctx: WakeContext): Promise<WakeDecision> {
  const now = new Date();
  const snapshot = readCapacity({
    agent: ctx.harness,
    sources: capacitySourcesFromEnv(ctx.env),
    pending: await readPendingReservationsForProbe(ctx.env),
    waiting: readWaiting(ctx.dir, now),
    admissionClass: "spawn",
    now,
  });
  const measured = snapshot.verdict !== "unconfigured" && snapshot.verdict !== "unmeasured";
  await logWake(
    ctx,
    "not-gated",
    snapshot,
    {
      why: "interactive",
      overBudget: measured && (snapshot.freeSlotsInteractive?.[ctx.harness] ?? 0) < 1,
      guard: snapshot.bindingGuard?.[ctx.harness] ?? null,
    },
    now,
  );
  return { decision: "not-gated", why: "interactive" };
}

// ── the wake gate in pod mode (block A9, C7.3) ───────────────────────────────────────────────────

/** A pod-plane refusal in the wake gate's own shape: the token line is `error.stderrLine`. */
function podWakeRefusal(
  error: CapacityRefusedError,
  figures: { box: string | null; live: number | null },
  queuedAhead: number,
): WakeDecision {
  const detail = error.capacityRefusal;
  return {
    decision: "refused",
    error,
    refusal: {
      message: error.message,
      tokenLine: error.stderrLine,
      reason: detail.reason,
      retryAfterS: detail.retryAfterS,
      queuedAhead,
      box: figures.box,
      live: figures.live,
      starting: null,
      freeSlots: 0,
      needMib: null,
      ...(admissionBusyLegOf(error) === undefined ? {} : { detail: admissionBusyLegOf(error) }),
    },
  };
}

/**
 * In pod mode the room for a woken session is the BROKER's: `GET /v1/agents` — its cap (less the
 * people's reserve), the namespace's pod quota and, for a home-only harness, the home cap — and no
 * memory reading, ledger entry or lock of the control pod. It admits exactly when `acpx capacity
 * --need 1` says met for the same class (`podRoom` is that test), and nothing is reserved: the broker
 * enforces the cap when the pod is asked for (C4), so a second admit between this read and that ask is
 * the broker's refusal, never an over-commit. A broker that does not answer is `admission_busy`
 * (C2), not a pass: this gate does not fail open on the broker.
 */
async function decideWakeInPodPlane(ctx: WakeContext): Promise<WakeDecision> {
  // A-87: a target IN the line counts only the items AHEAD of it (never itself) — the held-queue deadlock.
  const waiting = waitingAheadOf(readWaiting(ctx.dir), ctx.request.target.id);
  // brick 8e5a4ea4: a starting head's own pod is in the broker's `live`; read the figures WITHOUT it (the same
  // key acpx's POST for this session carries — `sessionKey`, never the Job name), so a head at cap − 1 is not
  // refused by its own pod. A stranger's wake names its own key and sees every other Job.
  const ownKey = sessionKey(ctx.request.target.id);
  const figures = await readAgentsFigures(ctx.env, undefined, ownKey);
  if (!figures.ok) {
    await logWake(ctx, "refused", undefined, {
      reason: "admission_busy",
      plane: "pod",
      detail: figures.detail,
      waiting: waiting.count,
    });
    const leg = agentsReadLeg(figures.detail);
    appendAdmissionBusyLine(routedCallsLogFile(ctx.env), {
      leg,
      verb: "capacity admit-wake",
      key: ownKey,
      sessionId: ctx.request.target.id,
    });
    return podWakeRefusal(
      admissionBusyRefusal({ queuedAhead: waiting.count, leg }),
      { box: figures.box, live: null },
      waiting.count,
    );
  }
  const room = podRoom(figures.agents, {
    harness: ctx.harness,
    admissionClass: ctx.capacityClass,
    waitingCount: waiting.count,
  });
  const reading = {
    plane: "pod",
    live: figures.agents.live,
    cap: figures.agents.cap,
    waiting: waiting.count,
    ownPodExcluded: figures.agents.excluded === ownKey,
  };
  if (room.slots >= 1) {
    await logWake(ctx, "not-gated", undefined, {
      why: "pod-room",
      ...reading,
      freeSlots: room.slots,
    });
    return { decision: "not-gated", why: "pod-room" };
  }
  const why = room.why ?? "cap";
  await logWake(ctx, "refused", undefined, { reason: "agent_cap", why, ...reading });
  const { target } = ctx.request;
  const error = agentCapRefusal({
    live: figures.agents.live,
    cap: figures.agents.cap,
    box: figures.box,
    why,
    wake: target.id,
    seatId: target.seatId ?? null,
  });
  return podWakeRefusal(error, { box: figures.box, live: figures.agents.live }, waiting.count);
}

/**
 * brick 5c44d8ba (HoD decision 2026-11-07): an admitted ownerless `set` holds its `wake:` entry only
 * while its direct connect runs. That adapter is closed before the verb returns, so the entry would
 * otherwise charge a whole spawn for the wake TTL (180 s) after a few seconds' transient, refusing
 * other agents' work on a near-full box. Removes exactly the entry this admission wrote (key AND
 * expiry, so a later re-admission's entry survives); best effort, like a create ticket's release —
 * a failure only over-reserves until the TTL.
 */
export async function releaseAdmittedWake(
  admitted: { readonly key: string; readonly expiresAt: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  assertLedgerWriteAllowed(env);
  const dir = admissionDir(env);
  try {
    await withAdmissionLock(dir, async () => {
      const entries = await readLedgerFile(dir);
      await writeLedgerFile(
        dir,
        entries.filter(
          (entry) => entry.key !== admitted.key || entry.expiresAt !== admitted.expiresAt,
        ),
      );
    });
  } catch (error) {
    rethrowGuard(error);
    // Best effort: an unreleased entry is dropped at its TTL — over-reserving, never under.
  }
}

/**
 * ⚠️ IN AN AGENT POD THE WAKE GATE HAS NOTHING TO DECIDE (block A9, A9 TE finding K1). A `prompt` or a
 * live `set` of a pod session in ITS OWN pod is LOCAL (`owner-ensure` / `owner-if-pod`, own-pod cell):
 * the first prompt of every pod arrives here with no owner yet, because the broker has just started the
 * pod. The pod exists; whether it may exist is the broker's cap and the cluster's quota, decided when it
 * was asked for (C4). So the answer is `not-gated` — named, and with NO ledger, lock or log I/O: not a
 * refusal (the first A9 build threw `pod_foreign_write` from here and so refused every first message of
 * every pod session, a person's included) and not a fail-open through the lock (the build before it).
 * Held by `test/pod-wake-own-pod.test.ts` (real CLI) and `test/pod-admission-guard.test.ts`.
 * `admitCreate`, `releaseAdmittedWake` and the ticket keep the A-8 guard: nothing classified reaches
 * them in an agent pod, and one that is not classified is a defect to see.
 */
const AGENT_POD_WAKE: WakeDecision = { decision: "not-gated", why: "agent-pod" };

/**
 * Admit the wake of a session whose owner is not running, or refuse it. Never throws for a
 * decision: a refusal is `{decision: "refused", error, refusal}` — `sendSession` throws the error
 * (exit 75), `admit-wake` prints the refusal. The caller has already found no live or starting owner.
 */
export async function admitWake(
  request: WakeAdmissionRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WakeDecision> {
  if (lockHostPlace(env) === "agent-pod") {
    return AGENT_POD_WAKE;
  }
  const cls = wakeClassOf(request, env);
  if (cls === undefined) {
    return { decision: "not-gated", why: "no-class" };
  }
  const ctx: WakeContext = {
    request,
    env,
    dir: admissionDir(env),
    cls,
    capacityClass: cls.value === "automation" ? "automation" : "spawn",
    harness: newcomerHarness(request.target.agentCommand),
  };
  if (request.closedWithMessageId) {
    await logWake(ctx, "not-gated", undefined, { why: "closed" });
    return { decision: "not-gated", why: "closed" };
  }
  return isControlPlaneInPodMode() ? await admitWakeInPodPlane(ctx) : await admitWakeOnBox(ctx);
}

/** An authenticated human is never refused; the decision line carries no control-pod memory reading. */
async function admitWakeInPodPlane(ctx: WakeContext): Promise<WakeDecision> {
  if (ctx.cls.value === "interactive") {
    await logWake(ctx, "not-gated", undefined, { why: "interactive", plane: "pod" });
    return { decision: "not-gated", why: "interactive" };
  }
  return await decideWakeInPodPlane(ctx);
}

/** Today's gate: the control pod's own memory, its ledger and its lock. */
async function admitWakeOnBox(ctx: WakeContext): Promise<WakeDecision> {
  if (ctx.cls.value === "interactive") {
    return await admitInteractiveWake(ctx);
  }
  if (!readPodInfo(capacitySourcesFromEnv(ctx.env).podinfoDir).present) {
    await logWake(ctx, "not-gated", undefined, { why: "unconfigured" });
    return { decision: "not-gated", why: "unconfigured" }; // no lock on an unconfigured box (§3.3)
  }
  return await decideWake(ctx);
}
