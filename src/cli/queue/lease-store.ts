import { randomInt, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import {
  proveDeathDetailed,
  type DeathProofDetail,
  type PodTerminal,
} from "../../pod/death-proof.js";
import {
  lockHostPlace,
  lockPodIdentity,
  podFieldOf,
  type PodField,
  type PodRef,
} from "../../pod/identity.js";
import {
  isOwnPod,
  leasePodFields,
  podSocketDir,
  podSocketPath,
  type LeasePodFields,
} from "../../pod/owner-pod.js";
import {
  classifyRecordedIdentity,
  getOwnProcessIdentity,
  getOwnProcessScope,
  identityScope,
  isOwnProcessScopeVerified,
  observeProcessIncarnation,
  processHostName,
  readProcessBirthIdentity,
  serializeProcessBirthIdentity,
  type ProcessBirthIdentity,
  type RecordedIdentity,
} from "../../process-identity.js";
import { isProcessAlive, isProcessDefinitelyDead } from "../../process-liveness.js";
import { terminateVerifiedProcess } from "../../process-signal.js";
import {
  joinSnapshots,
  reapSnapshot,
  snapshotSessionTree,
  unmeasuredReap,
  withholdEndedForLeftovers,
  type BackgroundTaskSet,
  type ReapReport,
  type ReapSnapshot,
} from "../../process-tree-reap.js";

/**
 * brick ad6ba1c2 v3 — what a CLOSER knows about the session's background tasks: the live set `BG`
 * (the gate's answer, or a `query_background_tasks` made just before the stop) and S, the record's
 * `acp_session_id`. Without `bg` the closer can prove nothing, so it signals nothing and reports
 * `skipped:"no-task-set"` (RV-5); the owner's own handler still reaps whenever it runs.
 */
export type CloserTaskContext = {
  bg: BackgroundTaskSet | undefined;
  acpSessionId: string | undefined;
};

const NO_TASK_CONTEXT: CloserTaskContext = { bg: undefined, acpSessionId: undefined };
import { tryCreateLockFile } from "../../session/persistence/identity-file-lock.js";
import { pingQueueSocket, type QueueSocketPing } from "./ipc-transport.js";
import { isQueueLeaseGuardTimeout, withQueueLeaseMutation } from "./lease-mutation.js";
import {
  MAX_QUEUE_SOCKET_PATH_BYTES,
  isReapableQueueSocketPath,
  isSharedQueueSocketPath,
  queueBaseDir,
  queueLockFilePath,
  queueSharedSocketDir,
  queueSocketBaseDir,
  queueSocketPath,
} from "./paths.js";

export { isProcessAlive } from "../../process-liveness.js";

/**
 * The queue-owner LEASE (`~/.acpx/queues/<sha24>.lock`) and every judgement made from it.
 *
 * 🛑 brick ae547131 — A LEASE'S PID IS JUDGED BY PID ONLY IN THE READER'S OWN SCOPE (boot + pid
 * namespace + time namespace, process-identity.ts). Seen from another pod (or from this container
 * after a restart) a healthy owner's pid reads ESRCH; the old pid-only rule then called it
 * `dead_owner`, and even READ verbs unlinked its lease and socket, so the next prompt started a SECOND
 * owner. Now a FOREIGN owner is judged by time alone — heartbeat age plus one socket ping — and
 * nothing here signals or unlinks anything without proof (CONCEPT §5.2 decision table, rows L1–L4,
 * F1–F5, G1; each row is a test in test/queue-lease-identity.test.ts).
 *
 * North Star (unchanged): a stale heartbeat ≠ a dead process; never auto-act on a live owner. Only a
 * PROVABLY gone owner is reaped — and only through the lease guard, as a compare-and-delete of the
 * generation that was judged dead, so a successor is never hit.
 */

const PROCESS_EXIT_GRACE_MS = 1_500;
/** FRESH: three missed 5 s beats (Q5). */
const QUEUE_OWNER_STALE_HEARTBEAT_MS = 15_000;
/** FOREIGN_DEAD: six missed beats, AND no listener at a shared socket path (Q5). */
const QUEUE_OWNER_FOREIGN_DEAD_MS = 30_000;
/** An unparsable lease is removed only once older than this and unchanged (port of 92cd5f8d). */
const UNPARSABLE_LEASE_STALE_MS = 15_000;

/** The lease's on-disk identity: the fork's legacy kind + scope (Q1), or a timestamp kind. */
export type QueueOwnerProcessIdentity = Record<string, string>;

export type QueueOwnerStateKind =
  | "no_owner"
  | "healthy"
  | "dead_owner"
  | "stale_owner"
  | "socket_unreachable"
  | "pid_reused"
  | "foreign_owner"
  | "owner_unverified";

/** How the lease's recorded identity relates to this reader. */
export type QueueOwnerScope = "local" | "foreign" | "legacy";

export type QueueOwnerRecord = {
  pid: number;
  sessionId: string;
  socketPath: string;
  createdAt: string;
  heartbeatAt: string;
  ownerGeneration: number;
  queueDepth: number;
  processIdentity?: QueueOwnerProcessIdentity;
  /** Pod name of the writer. Diagnostics only — no decision reads it. */
  host?: string;
  /** Rollback guard, written never read: see {@link SETTINGS_REBIND_MARKER}. */
  settingsRebind?: 1;
  /**
   * The owner has begun its shutdown (idle release, close, fatal signal): its socket is going or gone, its lease
   * stays until the release. A reader that finds a lease with no listener answers `QUEUE_OWNER_RELEASING` instead
   * of "not accepting" (brick 1fc4cd36, A2). Absent on every lease an older acpx wrote or reads past.
   */
  closing?: true;
  /** See {@link ownerSupportsBatchSubmit}. */
  protocolFeatures?: readonly string[];
  /** C3.1: the agent pod that wrote this lease. Never absent in an agent pod (A-25). */
  pod?: PodRef;
  /**
   * A-68: the file has a `pod` KEY whose value names no pod (`pod` is then absent). Such a lease is a
   * holder in another pod — never judged by pid, birth identity or age (`judgeLease`).
   */
  podUnreadable?: true;
  /** C3.1: `pool` | `home`, from the pod's `NV_AGENT_PLACEMENT`. */
  placement?: "pool" | "home";
  /** C3.1: the C2 version the writer's acpx speaks. */
  routedContract?: number;
  /** C3.1: the pinned release name of the writer's acpx (C9). */
  acpxRelease?: string;
};

export type QueueOwnerLease = {
  sessionId: string;
  lockPath: string;
  socketPath: string;
  createdAt: string;
  ownerGeneration: number;
  processIdentity?: QueueOwnerProcessIdentity;
  host?: string;
  settingsRebind?: 1;
  /** Set by the owner's heartbeat at the start of its shutdown (see {@link QueueOwnerRecord.closing}). */
  closing?: true;
  protocolFeatures?: readonly string[];
  pod?: LeasePodFields["pod"];
  placement?: LeasePodFields["placement"];
  routedContract?: number;
  acpxRelease?: string;
};

export type QueueOwnerStatus = {
  pid: number;
  socketPath: string;
  heartbeatAt: string;
  ownerGeneration: number;
  queueDepth: number;
  alive: boolean | null;
  stale: boolean;
  state: Exclude<QueueOwnerStateKind, "no_owner">;
  recoverable: boolean;
  pidAlive: boolean;
  heartbeatAgeMs: number | null;
  processIdentity?: QueueOwnerProcessIdentity;
  currentProcessIdentity?: QueueOwnerProcessIdentity;
  processIdentityMatched: boolean | null;
  socketReachable: boolean | null;
  scope: QueueOwnerScope;
  host: string | null;
};

/** Read-only owner liveness snapshot — never mutates/reaps the lease. */
export type QueueOwnerLiveness = {
  sessionId: string;
  ownerFound: boolean;
  state: QueueOwnerStateKind;
  recoverable: boolean;
  pid: number | null;
  /** The lease's pid exists IN THIS PID NAMESPACE. Meaningless for a foreign owner (false). */
  pidAlive: boolean;
  /** true = alive; false = provably gone; null = cannot be told from here (CONCEPT §5.2). */
  alive: boolean | null;
  stale: boolean;
  socketPath: string | null;
  socketReachable: boolean | null;
  heartbeatAt: string | null;
  heartbeatAgeMs: number | null;
  createdAt: string | null;
  ownerGeneration: number | null;
  queueDepth: number;
  processIdentity?: QueueOwnerProcessIdentity;
  currentProcessIdentity?: QueueOwnerProcessIdentity;
  processIdentityMatched: boolean | null;
  /** `local` — judged by pid + start ticks; `foreign` — by time; `legacy` — pre-0a lease, today's rule. */
  scope: QueueOwnerScope | null;
  host: string | null;
  /** Why a foreign owner reads dead: `foreign-stale-no-listener` (row F4), `pod-gone`, `pod-terminal`. */
  deathReason?: string;
  /** C3.3 + A4: the pod whose death was proven, and (when its object was still readable) why it ended. */
  podEnd?: {
    pod: PodRef;
    proof: "pod-gone" | "pod-terminal";
    terminal?: PodTerminal;
  };
};

export type QueueOwnerSkipReason = "foreign-owner" | "identity-unverified";

/** Outcome of a force-restart (recover) of a session's queue owner. */
export type QueueOwnerRecoveryResult = {
  /** The session id whose lease was targeted (acpx record id). */
  sessionId: string;
  /** A lease/owner record existed when recovery started. */
  ownerFound: boolean;
  /** The owner pid from the lease, if any. */
  pid: number | undefined;
  /** The owner was alive (or could not be proven dead) when recovery started. */
  wasAlive: boolean;
  /** A live owner was found and is now confirmed gone. */
  killed: boolean;
  /** The owner is STILL alive after recovery (true), or cannot be told (null). Non-false ⇒ exit 1. */
  alive: boolean | null;
  /** Precise owner-state classification observed before recovery. */
  state: QueueOwnerStateKind;
  /** The pid in the lease was alive in THIS pid namespace. */
  pidAlive: boolean;
  /** True when a live pid matched the persisted process identity, false on PID reuse, null when unknown. */
  processIdentityMatched: boolean | null;
  /** True when a live (or unprovably dead) owner was deliberately NOT signalled. Exit 1. */
  killSkipped: boolean;
  /** Why it was not signalled: it lives in another pid namespace, or its identity cannot be proven. */
  skipReason?: QueueOwnerSkipReason;
  ownerHost?: string | null;
  ownerScope?: QueueOwnerScope | null;
  /** brick ad6ba1c2 — the session's task processes after the recover. `measured:false` is no census. */
  reap: ReapReport;
};

/** What `terminateQueueOwnerForSession` did (CONCEPT §8.4) — callers report it honestly. */
export type QueueOwnerStopOutcome = {
  stopped: boolean;
  /** brick ad6ba1c2 — the session's task processes after the stop. `measured:false` is no census. */
  reap: ReapReport;
  reason:
    | "no-owner"
    | "released"
    | "stopped"
    | "already-gone"
    | "successor"
    | "survived"
    | QueueOwnerSkipReason;
};

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseIdentityField(value: unknown): QueueOwnerProcessIdentity | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseQueueOwnerRecord(raw: unknown): QueueOwnerRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (!hasValidQueueOwnerRecordFields(record)) {
    return null;
  }
  const processIdentity = parseIdentityField(record.processIdentity);
  return {
    pid: record.pid,
    sessionId: record.sessionId,
    socketPath: record.socketPath,
    createdAt: record.createdAt,
    heartbeatAt: record.heartbeatAt,
    ownerGeneration: record.ownerGeneration,
    queueDepth: record.queueDepth,
    ...(processIdentity ? { processIdentity } : {}),
    ...(typeof record.host === "string" ? { host: record.host } : {}),
    ...(record.settingsRebind === 1 ? { settingsRebind: 1 as const } : {}),
    ...closingField(record),
    ...protocolFeaturesField(record.protocolFeatures),
    ...podFieldsOf(record),
  };
}

/** `closing` (brick 1fc4cd36 A2): kept only as the literal `true`. */
function closingField(record: Record<string, unknown>): { closing?: true } {
  return record.closing === true ? { closing: true } : {};
}

/** C3.1's four pod fields as read from a lease file; each is kept only when well formed. */
function podFieldsOf(
  record: Record<string, unknown>,
): Pick<
  QueueOwnerRecord,
  "pod" | "podUnreadable" | "placement" | "routedContract" | "acpxRelease"
> {
  const podField = podFieldOf(record);
  const { placement, routedContract, acpxRelease } = record;
  return {
    ...(podField.kind === "pod" ? { pod: podField.pod } : {}),
    ...(podField.kind === "unreadable" ? { podUnreadable: true as const } : {}),
    ...(placement === "pool" || placement === "home" ? { placement } : {}),
    ...(isPositiveInteger(routedContract) ? { routedContract } : {}),
    ...(typeof acpxRelease === "string" ? { acpxRelease } : {}),
  };
}

// Kept only as an array; within it, only the string entries (unknown feature names are kept).
function protocolFeaturesField(value: unknown): { protocolFeatures?: readonly string[] } {
  if (!Array.isArray(value)) {
    return {};
  }
  return { protocolFeatures: value.filter((entry): entry is string => typeof entry === "string") };
}

/** The request types this build's owners understand beyond `submit_prompt` (UMQ K3). */
export const OWNER_PROTOCOL_FEATURES: readonly string[] = ["submit_prompt_batch", "bind_settings"];

/**
 * UMQ K3 — PERMANENT, not scaffolding. An owner started by an older acpx can live indefinitely
 * (ttl 0, a live background task), and it answers an unknown request type under requestId
 * "unknown" — which the client reads as a stale protocol and KILLS that owner (`ipc.ts`). So a
 * `submit_prompt_batch` goes only to an owner whose lease lists it; never sent to find out.
 */
export function ownerSupportsBatchSubmit(owner: QueueOwnerRecord | undefined | null): boolean {
  return owner?.protocolFeatures?.includes("submit_prompt_batch") === true;
}

/**
 * brick 7312b7d5 Amendment A-3 — PERMANENT, like the batch flag: an owner whose lease lists
 * `bind_settings` takes a consent AND holds a gated settings change back while background tasks
 * live (K3.1). An owner built before 7312b7d5 does neither — it rebinds and ends the tasks at its
 * next turn — so "the change waits" may be promised only for an owner that says so here.
 */
export function ownerSupportsSettingsDefer(owner: QueueOwnerRecord | undefined | null): boolean {
  return owner?.protocolFeatures?.includes("bind_settings") === true;
}

/**
 * ROLLBACK GUARD — WRITTEN, NEVER READ. Nothing in this build branches on it (the settings verbs
 * never stop a live owner any more, so no build-time distinction is left to make). It stays on every
 * new lease for one more release because production `main` 5c21f164 still READS it: that build's
 * `set` recycles any owner whose lease lacks the marker, and a recycle kills a dequeued or starting
 * prompt (the 6e27669f bug). A rollback, or a mixed-build window, would bring that back for owners
 * this build spawned. Removal: https://atrium.devbox.nativai.de/?brick=c36e09c3
 * ⚠️ DO NOT "CLEAN UP" THIS UNUSED-LOOKING CONSTANT — test/settings-rebind.test.ts (NA7) fails if a
 * lease this build writes lacks it.
 */
export const SETTINGS_REBIND_MARKER = 1 as const;

function hasValidQueueOwnerRecordFields(record: Record<string, unknown>): record is Record<
  string,
  unknown
> & {
  pid: number;
  sessionId: string;
  socketPath: string;
  createdAt: string;
  heartbeatAt: string;
  ownerGeneration: number;
  queueDepth: number;
} {
  return (
    isPositiveInteger(record.pid) &&
    typeof record.sessionId === "string" &&
    typeof record.socketPath === "string" &&
    typeof record.createdAt === "string" &&
    typeof record.heartbeatAt === "string" &&
    isPositiveInteger(record.ownerGeneration) &&
    isNonNegativeInteger(record.queueDepth)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function createOwnerGeneration(): number {
  return randomInt(1, 2 ** 48);
}

function nowIso(): string {
  return new Date().toISOString();
}

function heartbeatAgeMs(owner: QueueOwnerRecord, nowMs: number = Date.now()): number | null {
  const heartbeatMs = Date.parse(owner.heartbeatAt);
  if (!Number.isFinite(heartbeatMs)) {
    return null;
  }
  return Math.max(0, nowMs - heartbeatMs);
}

function isQueueOwnerHeartbeatStale(owner: QueueOwnerRecord): boolean {
  const ageMs = heartbeatAgeMs(owner);
  return ageMs == null || ageMs > QUEUE_OWNER_STALE_HEARTBEAT_MS;
}

/** `pid`'s current identity in the lease's on-disk form, or undefined when unreadable. */
export async function readQueueOwnerProcessIdentity(
  pid: number,
): Promise<QueueOwnerProcessIdentity | undefined> {
  const identity = readProcessBirthIdentity(pid);
  return identity ? serializeProcessBirthIdentity(identity) : undefined;
}

/**
 * WHY a lease cannot be parsed (A-69). `bytes` is kind (1): the file cannot be read, is not JSON (empty,
 * truncated), or is JSON that is not an object (A-72 — `null`, an array, a number, a string, a boolean).
 * `schema` is kind (2): a JSON OBJECT that `parseQueueOwnerRecord` refuses (a newer writer's field type),
 * judged by its `pod` KEY (`podFieldOf`, A-68). ⚠️ A body that is not an object is NEVER `schema` with no
 * `pod` key: that would put it under the control pod's 15 s rule. `test/pod-a69-unparsable-lease.test.ts`
 * holds all five non-object bodies on the `bytes` side.
 */
export type UnparsableShape = { kind: "bytes" } | { kind: "schema"; pod: PodField };

export type LeaseFile =
  | { kind: "missing" }
  | { kind: "unparsable"; shape: UnparsableShape }
  /**
   * A `pod` key that names no pod is `record.podUnreadable` (A-68), never "no pod": a caller that read
   * "no pod" from it would fail OPEN (block A11, TE LOW-1) — `localProofScope` fails closed on it and
   * `judgeLease` takes it for a holder in another pod.
   */
  | { kind: "ok"; record: QueueOwnerRecord };

const UNPARSABLE_BYTES: LeaseFile = { kind: "unparsable", shape: { kind: "bytes" } };

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readLeaseFile(lockPath: string): Promise<LeaseFile> {
  let payload: string;
  try {
    payload = await fs.readFile(lockPath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : UNPARSABLE_BYTES;
  }
  return classifyLeasePayload(payload);
}

/**
 * The pure half of `readLeaseFile`: what a lease BODY is, whoever read it (A-69, A-72). Exported so the
 * A-71 removal verb classifies the very bytes it fingerprints with the store's own rule, not a second one.
 */
export function classifyLeasePayload(payload: string): LeaseFile {
  let json: unknown;
  let record: QueueOwnerRecord | null;
  try {
    json = JSON.parse(payload);
    record = parseQueueOwnerRecord(json);
  } catch {
    return UNPARSABLE_BYTES;
  }
  if (record) {
    return { kind: "ok", record };
  }
  return isPlainJsonObject(json)
    ? { kind: "unparsable", shape: { kind: "schema", pod: podFieldOf(json) } }
    : UNPARSABLE_BYTES;
}

/**
 * The lease file as `readQueueOwnerRecord` reads it, but keeping "there is none" and "there is one I
 * cannot read" apart. A caller that judges by what a lease says about a pod (`localProofScope`) must
 * treat the second as "cannot tell", never as the first.
 */
export async function readQueueOwnerLeaseFile(sessionId: string): Promise<LeaseFile> {
  return await readLeaseFile(queueLockFilePath(sessionId));
}

export async function readQueueOwnerRecord(
  sessionId: string,
): Promise<QueueOwnerRecord | undefined> {
  const file = await readLeaseFile(queueLockFilePath(sessionId));
  return file.kind === "ok" ? file.record : undefined;
}

/**
 * Does the session have a LIVE queue owner — a lease whose heartbeat is no older than three missed beats
 * (`QUEUE_OWNER_STALE_HEARTBEAT_MS`) and that is not closing (a releasing owner is not live)? One file read: it judges, signals and unlinks nothing and asks no API server,
 * so a routed call may use it to size its deadline (`ownerLive`, routed-call.ts). A released owner removes its
 * lease, so "no lease" is "no live owner"; a lease that cannot be read is "not live" too.
 */
export async function queueOwnerHeartbeatFresh(sessionId: string): Promise<boolean> {
  const owner = await readQueueOwnerRecord(sessionId);
  return owner !== undefined && owner.closing !== true && !isQueueOwnerHeartbeatStale(owner);
}

/** `matchesQueueOwner` (port of openclaw/acpx 92cd5f8d): one tenure of one owner process. */
export function matchesQueueOwner(
  lease: Pick<QueueOwnerLease, "sessionId" | "ownerGeneration" | "pod">,
  record: QueueOwnerRecord,
  pid: number = process.pid,
): boolean {
  // C3.1: a lease is refreshed and released only inside the pod it names — two pods can share a pid.
  const podUid = lease.pod?.uid;
  const samePod = podUid === undefined || record.pod === undefined || record.pod.uid === podUid;
  return (
    record.sessionId === lease.sessionId &&
    record.pid === pid &&
    record.ownerGeneration === lease.ownerGeneration &&
    samePod
  );
}

// ---------------------------------------------------------------------------
// Socket and filesystem helpers
// ---------------------------------------------------------------------------

async function isQueueSocketPresent(socketPath: string): Promise<boolean | null> {
  if (process.platform === "win32") {
    return null;
  }
  try {
    await fs.stat(socketPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureQueueDir(): Promise<void> {
  const baseDir = queueBaseDir();
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  await fs.chmod(baseDir, 0o700);
  const socketDirs = [queueSocketBaseDir(), queueSharedSocketDir(), podSocketDir()];
  for (const socketDir of socketDirs) {
    if (socketDir && process.platform !== "win32") {
      await fs.mkdir(socketDir, { recursive: true, mode: 0o700 });
      await fs.chmod(socketDir, 0o700);
    }
  }
}

async function removeSocketFile(socketPath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  try {
    await fs.unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function unlinkIgnoringMissing(filePath: string): Promise<void> {
  await fs.unlink(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
  });
}

/** The `dev:ino` of whatever is at `socketPath` now, or undefined. */
export async function socketInode(socketPath: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(socketPath);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Classification (CONCEPT §5.2)
// ---------------------------------------------------------------------------

type LeaseJudgement = {
  liveness: QueueOwnerLiveness;
  /** Present only when the owner may be signalled: local scope, and provably the recorded process. */
  signalIdentity?: ProcessBirthIdentity;
  /** Why it may not be, when it is alive or unprovable. */
  skipReason?: QueueOwnerSkipReason;
};

type StateInputs = {
  pidAlive: boolean;
  stale: boolean;
  socketReachable: boolean | null;
  processIdentityMatched: boolean | null;
};

function classifyLocalState(inputs: StateInputs): QueueOwnerStateKind {
  if (inputs.processIdentityMatched === false) {
    return "pid_reused";
  }
  if (!inputs.pidAlive) {
    return "dead_owner";
  }
  if (inputs.stale) {
    return "stale_owner";
  }
  if (inputs.socketReachable === false) {
    return "socket_unreachable";
  }
  return "healthy";
}

function isRecoverableQueueOwnerState(state: QueueOwnerStateKind): boolean {
  // North Star: a stale heartbeat != a dead process; never auto-act on a live owner. Only a
  // provably gone owner is auto-cleanable: dead_owner (dead in its own scope, or a foreign owner
  // with a 30 s silent heartbeat and no listener at a shared path — row F4) or pid_reused.
  return state === "dead_owner" || state === "pid_reused";
}

function baseLiveness(
  sessionId: string,
  owner: QueueOwnerRecord,
  scope: QueueOwnerScope,
): Omit<
  QueueOwnerLiveness,
  "state" | "recoverable" | "pidAlive" | "alive" | "socketReachable" | "processIdentityMatched"
> {
  return {
    sessionId,
    ownerFound: true,
    pid: owner.pid,
    stale: isQueueOwnerHeartbeatStale(owner),
    socketPath: owner.socketPath,
    heartbeatAt: owner.heartbeatAt,
    heartbeatAgeMs: heartbeatAgeMs(owner),
    createdAt: owner.createdAt,
    ownerGeneration: owner.ownerGeneration,
    queueDepth: owner.queueDepth,
    ...(owner.processIdentity ? { processIdentity: owner.processIdentity } : {}),
    scope,
    host: owner.host ?? null,
  };
}

function currentIdentityField(
  pid: number,
  pidAlive: boolean,
): { currentProcessIdentity?: QueueOwnerProcessIdentity } {
  const current = pidAlive ? readProcessBirthIdentity(pid) : undefined;
  return current ? { currentProcessIdentity: serializeProcessBirthIdentity(current) } : {};
}

function localIncarnationFacts(
  pid: number,
  birth: ProcessBirthIdentity,
): { pidAlive: boolean; matched: boolean | null } {
  const incarnation = observeProcessIncarnation(pid, birth);
  if (incarnation === "matching") {
    return { pidAlive: true, matched: true };
  }
  const dead = isProcessDefinitelyDead(pid);
  if (incarnation === "gone") {
    return { pidAlive: !dead, matched: dead ? null : false };
  }
  return { pidAlive: !dead, matched: null };
}

/** Rows L1–L4: the recorded scope is ours, so the pid is judged — by pid AND start ticks. */
async function judgeLocalLease(
  sessionId: string,
  owner: QueueOwnerRecord,
  birth: ProcessBirthIdentity,
): Promise<LeaseJudgement> {
  const base = baseLiveness(sessionId, owner, "local");
  const { pidAlive, matched } = localIncarnationFacts(owner.pid, birth);
  const socketReachable = await isQueueSocketPresent(owner.socketPath);
  const unverified = pidAlive && matched === null;
  const state: QueueOwnerStateKind = unverified
    ? "owner_unverified"
    : classifyLocalState({
        pidAlive,
        stale: base.stale,
        socketReachable,
        processIdentityMatched: matched,
      });
  return {
    liveness: {
      ...base,
      ...currentIdentityField(owner.pid, pidAlive),
      state,
      recoverable: isRecoverableQueueOwnerState(state),
      pidAlive,
      alive: unverified ? null : matched === true,
      socketReachable,
      processIdentityMatched: matched,
    },
    ...(matched === true ? { signalIdentity: birth } : {}),
    ...(unverified ? { skipReason: "identity-unverified" as const } : {}),
  };
}

/**
 * Scope fields equal to ours but no start ticks (HoD alignment): ESRCH is proof of death, a live
 * pid is alive-but-unverifiable — never signalled.
 */
async function judgeScopeOnlyLocalLease(
  sessionId: string,
  owner: QueueOwnerRecord,
): Promise<LeaseJudgement> {
  const base = baseLiveness(sessionId, owner, "local");
  const dead = isProcessDefinitelyDead(owner.pid);
  const state: QueueOwnerStateKind = dead ? "dead_owner" : "owner_unverified";
  return {
    liveness: {
      ...base,
      state,
      recoverable: dead,
      pidAlive: !dead,
      alive: !dead,
      socketReachable: await isQueueSocketPresent(owner.socketPath),
      processIdentityMatched: null,
    },
    ...(dead ? {} : { skipReason: "identity-unverified" as const }),
  };
}

type LegacyFacts = { pidAlive: boolean; matched: boolean | null };

function legacyIncarnationFacts(pid: number, legacyStartTicks: string | undefined): LegacyFacts {
  const pidAlive = isProcessAlive(pid);
  const current = pidAlive ? readProcessBirthIdentity(pid) : undefined;
  const currentTicks = current?.kind === "linux-proc" ? current.startTicks : undefined;
  if (!legacyStartTicks || !currentTicks) {
    return { pidAlive, matched: null };
  }
  return { pidAlive, matched: legacyStartTicks === currentTicks };
}

/** Signalled only with start ticks that still match — pre-0a code also signalled on `null`. */
function legacySignalIdentity(
  facts: LegacyFacts,
  legacyStartTicks: string | undefined,
): ProcessBirthIdentity | undefined {
  const own = getOwnProcessScope();
  if (!facts.pidAlive || facts.matched !== true || !own || !legacyStartTicks) {
    return undefined;
  }
  return { kind: "linux-proc", ...own, startTicks: legacyStartTicks };
}

/** Row G1: a pre-0a lease with no scope — today's rule, legitimate under the §4.5 invariant. */
async function judgeLegacyLease(
  sessionId: string,
  owner: QueueOwnerRecord,
  legacyStartTicks: string | undefined,
): Promise<LeaseJudgement> {
  const base = baseLiveness(sessionId, owner, "legacy");
  const facts = legacyIncarnationFacts(owner.pid, legacyStartTicks);
  const socketReachable = await isQueueSocketPresent(owner.socketPath);
  const state = classifyLocalState({
    pidAlive: facts.pidAlive,
    stale: base.stale,
    socketReachable,
    processIdentityMatched: facts.matched,
  });
  const alive = facts.pidAlive && facts.matched !== false;
  const signalIdentity = legacySignalIdentity(facts, legacyStartTicks);
  return {
    liveness: {
      ...base,
      ...currentIdentityField(owner.pid, facts.pidAlive),
      state,
      recoverable: isRecoverableQueueOwnerState(state),
      pidAlive: facts.pidAlive,
      alive,
      socketReachable,
      processIdentityMatched: facts.matched,
    },
    ...(signalIdentity ? { signalIdentity } : {}),
    ...(alive && !signalIdentity ? { skipReason: "identity-unverified" as const } : {}),
  };
}

type ForeignRow = { state: QueueOwnerStateKind; alive: boolean | null; deathReason?: string };

function isFresh(ageMs: number | null, limitMs: number): boolean {
  return ageMs !== null && ageMs <= limitMs;
}

function foreignRow(
  ageMs: number | null,
  shared: boolean,
  ping: QueueSocketPing | null,
): ForeignRow {
  if (isFresh(ageMs, QUEUE_OWNER_STALE_HEARTBEAT_MS)) {
    return { state: "foreign_owner", alive: true }; // F1
  }
  if (!shared || ping === null) {
    return { state: "foreign_owner", alive: null }; // F5: a pod-local socket proves nothing here
  }
  if (ping === "listening" || ping === "inconclusive") {
    return { state: "foreign_owner", alive: true }; // F2: a listener means a live (maybe wedged) owner
  }
  if (isFresh(ageMs, QUEUE_OWNER_FOREIGN_DEAD_MS)) {
    return { state: "foreign_owner", alive: null }; // F3: not yet
  }
  return { state: "dead_owner", alive: false, deathReason: "foreign-stale-no-listener" }; // F4
}

/**
 * Rows F1–F5: the owner lives in another pid namespace (or another boot, or this reader's own scope
 * is unverified). Its pid means nothing here, so it is judged by TIME: heartbeat age, and — once the
 * heartbeat is stale — one ping of a socket path both pods can see.
 */
async function judgeForeignLease(
  sessionId: string,
  owner: QueueOwnerRecord,
): Promise<LeaseJudgement> {
  const base = baseLiveness(sessionId, owner, "foreign");
  const ageMs = base.heartbeatAgeMs;
  const shared = isSharedQueueSocketPath(owner.socketPath);
  const needsPing = shared && (ageMs === null || ageMs > QUEUE_OWNER_STALE_HEARTBEAT_MS);
  const ping = needsPing ? await pingQueueSocket(owner.socketPath) : null;
  const row = foreignRow(ageMs, shared, ping);
  return {
    liveness: {
      ...base,
      state: row.state,
      recoverable: isRecoverableQueueOwnerState(row.state),
      pidAlive: false,
      alive: row.alive,
      socketReachable: ping === null ? null : ping === "listening",
      processIdentityMatched: null,
      ...(row.deathReason ? { deathReason: row.deathReason } : {}),
    },
    ...(row.alive !== false
      ? {
          // An unverified OWN scope (§3.3) also lands here: then the reason is ours, not theirs.
          skipReason: isOwnProcessScopeVerified()
            ? ("foreign-owner" as const)
            : ("identity-unverified" as const),
        }
      : {}),
  };
}

/**
 * C3.1 / C3.3: a lease that NAMES A POD, read from outside that pod. Never judged by pid (a pid means
 * nothing across pods) and never by a socket ping (its socket is pod-local):
 *
 *   fresh heartbeat (≤ 15 s)               → alive (no API call needed)
 *   stale, reader is the control pod       → the death proof: `gone` is dead_owner (the ONLY way a
 *                                            pod's lease is ever reaped); `exists` is alive;
 *                                            `unknown` is "cannot be told" — alive everywhere
 *   stale, reader is anywhere else         → cannot be told: an agent pod, a workbench or a rig never
 *                                            asks the API server about a lease holder (C3.3 A-4)
 *
 * A lease whose `pod.uid` is not the uid of the pod now under that name is dead — the proof's own
 * rule (a pod of the name with another uid is "no pod with that uid").
 */
async function judgePodLease(
  sessionId: string,
  owner: QueueOwnerRecord,
  pod: PodRef,
): Promise<LeaseJudgement> {
  const base = baseLiveness(sessionId, owner, "foreign");
  const fresh = isFresh(base.heartbeatAgeMs, QUEUE_OWNER_STALE_HEARTBEAT_MS);
  const proof = fresh ? undefined : await proofFromControlPod(pod);
  if (proof?.answer === "gone") {
    return { liveness: { ...base, ...podLeaseRow(proof, pod) } };
  }
  return heldInAnotherPod(base, fresh || proof?.answer === "exists" ? true : null);
}

/**
 * A-68: a lease with a `pod` KEY that names no pod (`QueueOwnerRecord.podUnreadable`) is a holder in
 * another pod on every host. No pod can be fetched, so C3.3 can only answer `unknown` — no request is
 * made: alive while the heartbeat is fresh, otherwise "cannot be told", and never `dead_owner`. Nothing
 * judges it away; it stays until its writer releases it or a reader that can read its `pod` judges it.
 */
function judgeUnreadablePodLease(sessionId: string, owner: QueueOwnerRecord): LeaseJudgement {
  const base = baseLiveness(sessionId, owner, "foreign");
  return heldInAnotherPod(
    base,
    isFresh(base.heartbeatAgeMs, QUEUE_OWNER_STALE_HEARTBEAT_MS) ? true : null,
  );
}

function heldInAnotherPod(
  base: ReturnType<typeof baseLiveness>,
  alive: true | null,
): LeaseJudgement {
  return {
    liveness: {
      ...base,
      ...NO_LOCAL_FACTS,
      state: "foreign_owner",
      recoverable: false,
      alive,
    },
    skipReason: foreignSkipReason(),
  };
}

function foreignSkipReason(): QueueOwnerSkipReason {
  return isOwnProcessScopeVerified() ? "foreign-owner" : "identity-unverified";
}

/** What a pod lease never has: a pid of this namespace, a pingable socket, a matched identity. */
const NO_LOCAL_FACTS = {
  pidAlive: false,
  socketReachable: null,
  processIdentityMatched: null,
} as const;

function podLeaseRow(proof: Extract<DeathProofDetail, { answer: "gone" }>, pod: PodRef) {
  return {
    ...NO_LOCAL_FACTS,
    state: "dead_owner" as const,
    recoverable: true,
    alive: false as const,
    deathReason: proof.proof,
    podEnd: podEndOf(proof, pod),
  };
}

function podEndOf(proof: Extract<DeathProofDetail, { answer: "gone" }>, pod: PodRef) {
  return { pod, proof: proof.proof, ...(proof.terminal ? { terminal: proof.terminal } : {}) };
}

/** The API server is asked ONLY on the control pod (C3.3 A-4); anywhere else there is no proof. */
async function proofFromControlPod(pod: PodRef): Promise<DeathProofDetail | undefined> {
  return lockHostPlace() === "control" ? await proveDeathDetailed(pod) : undefined;
}

function leaseScopeFor(recorded: RecordedIdentity): QueueOwnerScope | "scope-only-local" {
  if (!isOwnProcessScopeVerified()) {
    // §3.3: with an unverified own scope every lease takes the foreign rows, legacy included.
    return "foreign";
  }
  if (recorded.kind === "legacy") {
    return "legacy";
  }
  if (recorded.kind === "scope-only") {
    return recorded.local ? "scope-only-local" : "foreign";
  }
  return identityScope(recorded.birth) === "local" ? "local" : "foreign";
}

/** A lease that places its holder in ANOTHER pod, on every host (A-68 included): never the pid rule. */
async function judgeAsPodLease(
  sessionId: string,
  owner: QueueOwnerRecord,
): Promise<LeaseJudgement | undefined> {
  if (owner.podUnreadable) {
    return judgeUnreadablePodLease(sessionId, owner);
  }
  return owner.pod && !isOwnPod(owner.pod)
    ? await judgePodLease(sessionId, owner, owner.pod)
    : undefined;
}

async function judgeLease(sessionId: string, owner: QueueOwnerRecord): Promise<LeaseJudgement> {
  const asPodLease = await judgeAsPodLease(sessionId, owner);
  if (asPodLease) {
    return asPodLease;
  }
  const recorded = classifyRecordedIdentity(owner.processIdentity);
  const scope = leaseScopeFor(recorded);
  if (scope === "local" && recorded.kind === "birth") {
    return await judgeLocalLease(sessionId, owner, recorded.birth);
  }
  if (scope === "scope-only-local") {
    return await judgeScopeOnlyLocalLease(sessionId, owner);
  }
  if (scope === "legacy" && recorded.kind === "legacy") {
    return await judgeLegacyLease(sessionId, owner, recorded.startTicks);
  }
  return await judgeForeignLease(sessionId, owner);
}

function noQueueOwnerState(sessionId: string): QueueOwnerLiveness {
  return {
    sessionId,
    ownerFound: false,
    state: "no_owner",
    recoverable: false,
    pid: null,
    pidAlive: false,
    alive: false,
    stale: false,
    socketPath: null,
    socketReachable: null,
    heartbeatAt: null,
    heartbeatAgeMs: null,
    createdAt: null,
    ownerGeneration: null,
    queueDepth: 0,
    processIdentityMatched: null,
    scope: null,
    host: null,
  };
}

// ---------------------------------------------------------------------------
// Guarded, generation-checked reap (CONCEPT §7.2)
// ---------------------------------------------------------------------------

/** Inside the guard: removes the lease (and its socket) ONLY if it still holds the judged generation. */
async function reapJudgedLeaseUnderGuard(
  sessionId: string,
  judged: QueueOwnerRecord,
): Promise<boolean> {
  const current = await readQueueOwnerRecord(sessionId);
  if (
    !current ||
    current.ownerGeneration !== judged.ownerGeneration ||
    current.pid !== judged.pid
  ) {
    return false; // a successor holds it, or it is already gone
  }
  await unlinkIgnoringMissing(queueLockFilePath(sessionId));
  if (isReapableQueueSocketPath(judged.socketPath)) {
    await removeSocketFile(judged.socketPath).catch(() => {
      // best effort: the lease is what gates the next owner
    });
  }
  return true;
}

/**
 * `proven` is the judgement that licensed the reap: when it names a pod's end (C3.3), a reap that
 * REALLY removed the lease records that end on the session — by construction at every reaper
 * (status, ensure, recover, close), so the OOM is never lost to whichever verb read first.
 */
async function reapJudgedLease(
  sessionId: string,
  judged: QueueOwnerRecord,
  proven?: QueueOwnerLiveness,
): Promise<boolean> {
  try {
    const reaped = await withQueueLeaseMutation(
      sessionId,
      async () => await reapJudgedLeaseUnderGuard(sessionId, judged),
    );
    if (reaped && proven) {
      await recordProvenPodEnd(sessionId, proven);
    }
    return reaped;
  } catch (error) {
    if (isQueueLeaseGuardTimeout(error)) {
      return false; // the reap does not happen this time
    }
    throw error;
  }
}

async function cleanupRecoverableQueueOwner(
  sessionId: string,
  owner: QueueOwnerRecord,
  state: QueueOwnerLiveness,
): Promise<boolean> {
  if (!state.recoverable) {
    return false;
  }
  // INVARIANT (North Star): cleanup NEVER signals a process, and removes only the generation that
  // was judged provably gone.
  return await reapJudgedLease(sessionId, owner, state);
}

/** A4: a pod proven gone leaves its end (OOMKilled included) on the session record. Never throws. */
async function recordProvenPodEnd(sessionId: string, state: QueueOwnerLiveness): Promise<void> {
  if (state.podEnd) {
    const { recordPodEnd } = await import("../../pod/pod-end.js");
    await recordPodEnd(sessionId, state.podEnd);
  }
}

// ---------------------------------------------------------------------------
// Read verbs — never unlink a live lease (T05)
// ---------------------------------------------------------------------------

export async function ensureOwnerIsUsable(
  sessionId: string,
  owner: QueueOwnerRecord,
): Promise<boolean> {
  const { liveness } = await judgeLease(sessionId, owner);
  if (liveness.state === "healthy") {
    return true;
  }
  await cleanupRecoverableQueueOwner(sessionId, owner, liveness);
  return false;
}

export async function readQueueOwnerStatus(
  sessionId: string,
): Promise<QueueOwnerStatus | undefined> {
  const owner = await readQueueOwnerRecord(sessionId);
  if (!owner) {
    return undefined;
  }
  const { liveness } = await judgeLease(sessionId, owner);
  if (liveness.recoverable) {
    await cleanupRecoverableQueueOwner(sessionId, owner, liveness);
    return undefined;
  }
  return {
    pid: owner.pid,
    socketPath: owner.socketPath,
    heartbeatAt: owner.heartbeatAt,
    ownerGeneration: owner.ownerGeneration,
    queueDepth: owner.queueDepth,
    alive: liveness.alive,
    stale: liveness.stale,
    state: liveness.state as Exclude<QueueOwnerStateKind, "no_owner">,
    recoverable: liveness.recoverable,
    pidAlive: liveness.pidAlive,
    heartbeatAgeMs: liveness.heartbeatAgeMs,
    ...(owner.processIdentity ? { processIdentity: owner.processIdentity } : {}),
    ...(liveness.currentProcessIdentity
      ? { currentProcessIdentity: liveness.currentProcessIdentity }
      : {}),
    processIdentityMatched: liveness.processIdentityMatched,
    socketReachable: liveness.socketReachable,
    scope: liveness.scope ?? "legacy",
    host: liveness.host,
  };
}

export async function readQueueOwnerState(sessionId: string): Promise<QueueOwnerLiveness> {
  const owner = await readQueueOwnerRecord(sessionId);
  return owner ? (await judgeLease(sessionId, owner)).liveness : noQueueOwnerState(sessionId);
}

// Read-only owner liveness — never calls ensureOwnerIsUsable() and therefore never terminates or
// removes a lease. Safe for the acpx-ui server or heartbeat tooling to poll.
export async function readQueueOwnerLiveness(sessionId: string): Promise<QueueOwnerLiveness> {
  return await readQueueOwnerState(sessionId);
}

// ---------------------------------------------------------------------------
// The owner's own lease: acquire, refresh, release (CONCEPT §7)
// ---------------------------------------------------------------------------

function ownLeaseIdentity(): { processIdentity?: QueueOwnerProcessIdentity } {
  const identity = getOwnProcessIdentity();
  return identity ? { processIdentity: serializeProcessBirthIdentity(identity) } : {};
}

/** The pod fields a lease writes (C3.1): absent ones are not written, so a podless lease is today's. */
function podPayloadFields(lease: QueueOwnerLease): Partial<QueueOwnerLease> {
  return {
    ...(lease.pod ? { pod: lease.pod } : {}),
    ...(lease.placement ? { placement: lease.placement } : {}),
    ...(lease.routedContract ? { routedContract: lease.routedContract } : {}),
    ...(lease.acpxRelease ? { acpxRelease: lease.acpxRelease } : {}),
  };
}

function leasePayload(lease: QueueOwnerLease, heartbeatAt: string, queueDepth: number): string {
  return `${JSON.stringify(
    {
      pid: process.pid,
      sessionId: lease.sessionId,
      socketPath: lease.socketPath,
      createdAt: lease.createdAt,
      heartbeatAt,
      ownerGeneration: lease.ownerGeneration,
      queueDepth: Math.max(0, Math.round(queueDepth)),
      ...(lease.processIdentity ? { processIdentity: lease.processIdentity } : {}),
      ...(lease.host ? { host: lease.host } : {}),
      ...(lease.settingsRebind ? { settingsRebind: lease.settingsRebind } : {}),
      ...(lease.closing ? { closing: lease.closing } : {}),
      ...(lease.protocolFeatures ? { protocolFeatures: lease.protocolFeatures } : {}),
      ...podPayloadFields(lease),
    },
    null,
    2,
  )}\n`;
}

/**
 * An unparsable lease is removed only once it is older than 15 s AND unchanged (dev, ino, mtime and
 * content re-checked). A pre-0a owner creates its lease with `writeFile(wx)`, which exists EMPTY for
 * a moment — the old code unlinked it at once and so deleted a starting owner's lease. Port of
 * openclaw/acpx 92cd5f8d.
 *
 * `judged` is the part of the body's shape the caller's rule rests on. The final re-read must still show an
 * unparsable body of that shape: a file replaced between the judgement and the unlink is never removed on
 * the old judgement. `pod` (A-69 (2), a body whose readable `pod` names another pod) adds C3.3's proof:
 * removed only when the pod is `gone`, and the file unchanged again after the proof took its time.
 */
async function removeUnparsableLeaseIfStale(
  sessionId: string,
  lockPath: string,
  judged: (shape: UnparsableShape) => boolean,
  pod?: PodRef,
): Promise<void> {
  const before = await fs.stat(lockPath).catch(() => undefined);
  if (!before || !(await isUnchangedFor15s(lockPath, before))) {
    return;
  }
  const end = pod ? await podEndWhenGone(lockPath, before, pod) : undefined;
  if (pod && !end) {
    return;
  }
  if (!(await unlinkWhileStillJudged(lockPath, judged))) {
    return;
  }
  if (end) {
    const { recordPodEnd } = await import("../../pod/pod-end.js");
    await recordPodEnd(sessionId, end);
  }
}

/** The final re-read: unlinks only a body that is still unparsable AND still the shape that was judged. */
async function unlinkWhileStillJudged(
  lockPath: string,
  judged: (shape: UnparsableShape) => boolean,
): Promise<boolean> {
  const found = await readLeaseFile(lockPath);
  if (found.kind !== "unparsable" || !judged(found.shape)) {
    return false;
  }
  await unlinkIgnoringMissing(lockPath);
  return true;
}

/** C3.3 for a body's readable `pod`: its end when `gone` AND the file is still unchanged after the proof. */
async function podEndWhenGone(
  lockPath: string,
  before: { dev: number; ino: number; mtimeMs: number },
  pod: PodRef,
) {
  const proof = await proofFromControlPod(pod);
  return proof?.answer === "gone" && (await isLeaseFileUnchanged(lockPath, before))
    ? podEndOf(proof, pod)
    : undefined;
}

/** Older than 15 s AND unchanged across two reads. */
async function isUnchangedFor15s(
  lockPath: string,
  before: { dev: number; ino: number; mtimeMs: number },
): Promise<boolean> {
  return (
    Date.now() - before.mtimeMs > UNPARSABLE_LEASE_STALE_MS &&
    (await isLeaseFileUnchanged(lockPath, before))
  );
}

/**
 * A-69, the ONE call site that removes a lease acpx cannot parse. A host WITHOUT the pod's identity (never
 * switched) keeps today's rule exactly: any unparsable body, once 15 s old and unchanged. On a host WITH it
 * (every agent pod, and a control pod from the commit that brings it the identity — not yet switched,
 * switched, and after a revert) the body is the lease of a writer this release may not know:
 *   (1) `bytes` (unreadable, not JSON, JSON that is not an object): held, never removed;
 *   (2) `schema`, judged by its `pod` KEY: unreadable → held (A-68); readable → only the control pod, on
 *       C3.3 `gone` and 15 s unchanged; no key → a control-pod writer's lease: the 15 s rule on the control
 *       pod, and in an agent pod (or anywhere else) it waits (C3.2 row 3).
 */
async function removeUnparsableLease(sessionId: string, found: UnparsableShape): Promise<void> {
  const lockPath = queueLockFilePath(sessionId);
  if (lockPodIdentity() === undefined) {
    return await removeUnparsableLeaseIfStale(sessionId, lockPath, () => true);
  }
  if (found.kind === "bytes" || found.pod.kind === "unreadable" || lockHostPlace() !== "control") {
    return;
  }
  if (found.pod.kind === "absent") {
    return await removeUnparsableLeaseIfStale(
      sessionId,
      lockPath,
      (shape) => shape.kind === "schema" && shape.pod.kind === "absent",
    );
  }
  const judgedPod = found.pod.pod;
  await removeUnparsableLeaseIfStale(
    sessionId,
    lockPath,
    (shape) =>
      shape.kind === "schema" &&
      shape.pod.kind === "pod" &&
      shape.pod.pod.name === judgedPod.name &&
      shape.pod.pod.uid === judgedPod.uid,
    judgedPod,
  );
}

/** dev, ino, mtime and content are all unchanged across two reads. */
async function isLeaseFileUnchanged(
  lockPath: string,
  before: { dev: number; ino: number; mtimeMs: number },
): Promise<boolean> {
  const raw = await fs.readFile(lockPath, "utf8").catch(() => undefined);
  const after = await fs.stat(lockPath).catch(() => undefined);
  const again = await fs.readFile(lockPath, "utf8").catch(() => undefined);
  if (!after || raw === undefined || raw !== again) {
    return false;
  }
  return after.dev === before.dev && after.ino === before.ino && after.mtimeMs === before.mtimeMs;
}

async function acquireUnderGuard(
  sessionId: string,
  nowIsoFactory: () => string,
): Promise<QueueOwnerLease | undefined> {
  const createdAt = nowIsoFactory();
  // A-25: in an agent pod a lease without `pod` is never written — this throws BEFORE the file exists.
  const podFields = leasePodFields();
  const lease: QueueOwnerLease = {
    sessionId,
    lockPath: queueLockFilePath(sessionId),
    // C3.1: pod-local `/run/acpx/q/<key>.sock` in every agent pod, today's path elsewhere.
    socketPath: podSocketPath(sessionId, MAX_QUEUE_SOCKET_PATH_BYTES) ?? queueSocketPath(sessionId),
    ...podFields,
    createdAt,
    ownerGeneration: createOwnerGeneration(),
    ...ownLeaseIdentity(),
    host: processHostName(),
    settingsRebind: SETTINGS_REBIND_MARKER,
    protocolFeatures: OWNER_PROTOCOL_FEATURES,
  };
  // Exclusive hardlink acquire (port of 92cd5f8d): the lease never exists without its content.
  if (await tryCreateLockFile(lease.lockPath, leasePayload(lease, createdAt, 0))) {
    await removeSocketFile(lease.socketPath).catch(() => {
      // best-effort stale socket cleanup after ownership is acquired
    });
    return lease;
  }
  const existing = await readLeaseFile(lease.lockPath);
  if (existing.kind === "unparsable") {
    await removeUnparsableLease(sessionId, existing.shape);
  } else if (existing.kind === "ok") {
    const { liveness } = await judgeLease(sessionId, existing.record);
    if (liveness.recoverable && (await reapJudgedLeaseUnderGuard(sessionId, existing.record))) {
      await recordProvenPodEnd(sessionId, liveness);
    }
  }
  return undefined; // the caller's existing handshake retries
}

export async function tryAcquireQueueOwnerLease(
  sessionId: string,
  nowIsoFactory: () => string = nowIso,
): Promise<QueueOwnerLease | undefined> {
  await ensureQueueDir();
  try {
    return await withQueueLeaseMutation(
      sessionId,
      async () => await acquireUnderGuard(sessionId, nowIsoFactory),
    );
  } catch (error) {
    if (isQueueLeaseGuardTimeout(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * What a heartbeat did. `superseded` is the fence: the lease names ANOTHER owner generation or pid,
 * so this owner must stop touching the lease and the socket path and exit (CONCEPT §7.4).
 */
export type QueueOwnerLeaseRefresh = "refreshed" | "republished" | "superseded" | "skipped";

async function renameLeasePayload(lease: QueueOwnerLease, payload: string): Promise<void> {
  // Readers use a malformed/missing lease as the machine signal for `no_owner`. Rewriting the live
  // pathname with writeFile() truncates it before the new JSON is complete, so publish a complete
  // sibling inode in one rename. A unique name: heartbeat and queue-depth refreshes may overlap.
  const tempPath = `${lease.lockPath}.${String(process.pid)}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(tempPath, lease.lockPath);
  } finally {
    await unlinkIgnoringMissing(tempPath);
  }
}

async function refreshUnderGuard(
  lease: QueueOwnerLease,
  makePayload: () => string,
  isCurrent: () => boolean,
): Promise<QueueOwnerLeaseRefresh> {
  if (!isCurrent()) {
    return "skipped";
  }
  // brick 1fc4cd36 A1: the heartbeat time is read HERE, under the guard, when the write is about to happen — never
  // when the beat was queued. On a guard slower than the beat interval the old order stamped a time that grew
  // staler with every queued beat (live: 0.5–2 h).
  const payload = makePayload();
  let current = await readLeaseFile(lease.lockPath);
  if (current.kind === "missing") {
    // Re-publish the SAME generation with the atomic create; EEXIST falls through to the fence.
    if (await tryCreateLockFile(lease.lockPath, payload)) {
      return "republished";
    }
    current = await readLeaseFile(lease.lockPath);
  }
  if (current.kind !== "ok") {
    return "skipped";
  }
  if (!matchesQueueOwner(lease, current.record)) {
    return "superseded";
  }
  await renameLeasePayload(lease, payload);
  return "refreshed";
}

/**
 * The heartbeat (port of openclaw/acpx 92cd5f8d's fence-on-refresh). Under the lease guard it
 * rewrites the lease ONLY while it is still this owner's generation, re-publishes it if it vanished,
 * and otherwise reports `superseded` — it never renames over a successor's lease, which is what the
 * old unconditional temp+rename did.
 */
export async function refreshQueueOwnerLease(
  lease: QueueOwnerLease,
  options: {
    queueDepth: number;
    /** Re-checked inside the guard: false ⇒ the owner has stopped beating, write nothing. */
    isCurrent?: () => boolean;
  },
  nowIsoFactory: () => string = nowIso,
): Promise<QueueOwnerLeaseRefresh> {
  const isCurrent = options.isCurrent ?? (() => true);
  const makePayload = () => leasePayload(lease, nowIsoFactory(), options.queueDepth);
  try {
    return await withQueueLeaseMutation(
      lease.sessionId,
      async () => await refreshUnderGuard(lease, makePayload, isCurrent),
    );
  } catch (error) {
    if (isQueueLeaseGuardTimeout(error)) {
      return "skipped"; // one beat skipped
    }
    throw error;
  }
}

async function releaseUnderGuard(
  lease: QueueOwnerLease,
  ownSocketInode: string | undefined,
): Promise<boolean> {
  const current = await readLeaseFile(lease.lockPath);
  if (current.kind !== "ok" || !matchesQueueOwner(lease, current.record)) {
    return false; // not ours (any more): unlink nothing
  }
  await unlinkIgnoringMissing(lease.lockPath);
  if (ownSocketInode !== undefined && (await socketInode(lease.socketPath)) === ownSocketInode) {
    await removeSocketFile(lease.socketPath).catch(() => {});
  }
  return true;
}

/**
 * Releases THIS owner's lease (CONCEPT §7.2 release row): the lease only if it is still our
 * generation, the socket path only if it still holds the inode this owner bound. Never a successor's
 * files. Retries the guard 3× and then leaves the lease for a reaper. Returns whether it was ours.
 */
export async function releaseQueueOwnerLease(
  lease: QueueOwnerLease,
  ownSocketInode?: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await withQueueLeaseMutation(
        lease.sessionId,
        async () => await releaseUnderGuard(lease, ownSocketInode),
      );
    } catch (error) {
      if (!isQueueLeaseGuardTimeout(error)) {
        throw error;
      }
    }
  }
  return false;
}

/**
 * The fatal-signal path's own release (CONCEPT §7.3): SYNCHRONOUS — a signal handler cannot await —
 * compare-and-unlink of this owner's lease and socket inode. No guard; the window is microseconds
 * and every reaper re-checks the generation anyway. A superseded owner finds another generation and
 * unlinks nothing. Aligns with openclaw/acpx 87327c6e / bad3e934.
 */
export function releaseQueueOwnerLeaseSync(
  lease: QueueOwnerLease,
  ownSocketInode: string | undefined,
  syncFs: {
    readFileSync: (path: string, encoding: "utf8") => string;
    unlinkSync: (path: string) => void;
    statSync: (path: string) => { dev: number; ino: number };
  },
): boolean {
  try {
    const record = parseQueueOwnerRecord(JSON.parse(syncFs.readFileSync(lease.lockPath, "utf8")));
    if (!record || !matchesQueueOwner(lease, record)) {
      return false;
    }
    syncFs.unlinkSync(lease.lockPath);
  } catch {
    return false;
  }
  try {
    const stat = syncFs.statSync(lease.socketPath);
    if (ownSocketInode !== undefined && `${stat.dev}:${stat.ino}` === ownSocketInode) {
      syncFs.unlinkSync(lease.socketPath);
    }
  } catch {
    // no socket, or already gone
  }
  return true;
}

// ---------------------------------------------------------------------------
// Signalling: terminate, recover (CONCEPT §8)
// ---------------------------------------------------------------------------

/** Re-verifies the generation under the guard, then sends the first SIGTERM-to-exit sequence. */
async function stopVerifiedOwner(
  sessionId: string,
  owner: QueueOwnerRecord,
  identity: ProcessBirthIdentity,
): Promise<{ gone: boolean; signalled: boolean }> {
  const stillSame = await withQueueLeaseMutation(sessionId, async () => {
    const current = await readQueueOwnerRecord(sessionId);
    return !current || current.ownerGeneration === owner.ownerGeneration;
  }).catch(() => false);
  if (!stillSame) {
    return { gone: false, signalled: false };
  }
  // Waiting for the exit happens OUTSIDE the guard; every signal re-verifies the identity first.
  const outcome = await terminateVerifiedProcess(owner.pid, identity, PROCESS_EXIT_GRACE_MS);
  return { gone: outcome.gone, signalled: outcome.signalled };
}

async function waitForReleasedOwner(expected: QueueOwnerRecord): Promise<void> {
  const recorded = classifyRecordedIdentity(expected.processIdentity);
  if (recorded.kind !== "birth" || identityScope(recorded.birth) !== "local") {
    return;
  }
  const deadline = Date.now() + PROCESS_EXIT_GRACE_MS;
  while (
    Date.now() < deadline &&
    observeProcessIncarnation(expected.pid, recorded.birth) === "matching"
  ) {
    await waitMs(50);
  }
}

function isSuccessor(
  expectedOwner: QueueOwnerRecord | null | undefined,
  owner: QueueOwnerRecord,
): boolean {
  if (expectedOwner === undefined) {
    return false;
  }
  return (
    expectedOwner === null ||
    expectedOwner.ownerGeneration !== owner.ownerGeneration ||
    expectedOwner.pid !== owner.pid
  );
}

/**
 * Stops a session's queue owner — and says whether it did (CONCEPT §8.4, port of openclaw/acpx
 * 44a0a18e). With `expectedOwner` (the generation a close drained and sent `close_session` to, or
 * `null` when there was none), a DIFFERENT generation now in the lease is a successor and is never
 * signalled; a released lease is waited on (local) without a signal. `early` is the close's
 * {@link lookAtOwnerTasks}: its processes are followed to the end too.
 */
export async function terminateQueueOwnerForSession(
  sessionId: string,
  expectedOwner?: QueueOwnerRecord | null,
  tasks?: CloserTaskContext,
  early?: ReapSnapshot,
): Promise<QueueOwnerStopOutcome> {
  const owner = await readQueueOwnerRecord(sessionId);
  if (!owner) {
    if (expectedOwner) {
      // The owner released its own lease: its own exit path reaps (§5.2 E).
      await waitForReleasedOwner(expectedOwner);
      const reap = await reapWithoutOwner(expectedOwner, tasks, early);
      return { stopped: true, reason: "released", reap };
    }
    return { stopped: true, reason: "no-owner", reap: unmeasuredReap("no-owner") };
  }
  if (isSuccessor(expectedOwner, owner)) {
    return { stopped: false, reason: "successor", reap: unmeasuredReap("no-owner") };
  }
  return await stopJudgedOwner(sessionId, owner, tasks, early);
}

/**
 * brick c099bd3d — a close's EARLY look, taken before `close_session` (on which Claude Code ends its
 * background commands itself). Reads only. Undefined when the owner is not provably this pid
 * namespace's or its task set is unknown: the close then knows what its later look finds.
 */
export async function lookAtOwnerTasks(
  sessionId: string,
  owner: QueueOwnerRecord | null,
  tasks: CloserTaskContext,
): Promise<ReapSnapshot | undefined> {
  if (!owner || !tasks.bg) {
    return undefined;
  }
  try {
    const { signalIdentity } = await judgeLease(sessionId, owner);
    return signalIdentity ? snapshotOwnerTasks(owner.pid, signalIdentity, tasks) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The owner went away during the close. What the early look saw is still followed to its end, but only
 * once the owner and its process group (the adapter, claude) are gone; without that look, no census.
 */
async function reapWithoutOwner(
  owner: QueueOwnerRecord,
  tasks: CloserTaskContext | undefined,
  early: ReapSnapshot | undefined,
): Promise<ReapReport> {
  if (!early || !isProcessDefinitelyDead(owner.pid) || hasLiveProcessGroup(owner.pid)) {
    return unmeasuredReap("no-owner");
  }
  const late = snapshotSessionTree({
    bg: tasks?.bg,
    acpSessionId: tasks?.acpSessionId,
    ownerPid: undefined,
    excludeSelfAncestry: true,
  });
  const snapshot = joinSnapshots(early, late);
  return await withholdEndedForLeftovers(await reapSnapshot(snapshot), snapshot);
}

/**
 * brick ad6ba1c2 v3 §5.2 A/C/D — the closer's ADMISSION for a VERIFIED local owner, taken BEFORE it
 * is signalled: only processes proven to be a live background task's (§5.1). The owner's whole
 * session (owner, adapter, claude) is spared; so are this process and its ancestors (§5.3).
 */
function snapshotOwnerTasks(
  pid: number,
  identity: ProcessBirthIdentity,
  context: CloserTaskContext | undefined,
): ReapSnapshot {
  const tasks = context ?? NO_TASK_CONTEXT;
  return snapshotSessionTree({
    bg: tasks.bg,
    acpSessionId: tasks.acpSessionId,
    ownerPid: pid,
    ownerStartTicks: identity.kind === "linux-proc" ? identity.startTicks : undefined,
    excludeSelfAncestry: true,
  });
}

/** Reap only once the owner is proven gone; a surviving owner still holds its tree. */
async function reapAfterOwnerStop(snapshot: ReapSnapshot, ownerGone: boolean): Promise<ReapReport> {
  return ownerGone ? await reapSnapshot(snapshot) : unmeasuredReap("owner-survived");
}

async function stopJudgedOwner(
  sessionId: string,
  owner: QueueOwnerRecord,
  tasks: CloserTaskContext | undefined,
  early: ReapSnapshot | undefined,
): Promise<QueueOwnerStopOutcome> {
  const judgement = await judgeLease(sessionId, owner);
  if (judgement.liveness.recoverable) {
    await reapJudgedLease(sessionId, owner, judgement.liveness);
    const reap = await reapWithoutOwner(owner, tasks, early);
    return { stopped: true, reason: "already-gone", reap };
  }
  if (!judgement.signalIdentity) {
    const reason = judgement.skipReason ?? "identity-unverified";
    return { stopped: false, reason, reap: unmeasuredReap(reason) };
  }
  const snapshot = joinSnapshots(
    early,
    snapshotOwnerTasks(owner.pid, judgement.signalIdentity, tasks),
  );
  const { gone } = await stopVerifiedOwner(sessionId, owner, judgement.signalIdentity);
  if (!gone) {
    return { stopped: false, reason: "survived", reap: unmeasuredReap("owner-survived") };
  }
  const reaped = await reapAfterOwnerStop(snapshot, true);
  const reap = early ? await withholdEndedForLeftovers(reaped, snapshot) : reaped;
  // Cleanup only on proven death, and only of the generation we stopped.
  await reapJudgedLease(sessionId, owner);
  return { stopped: true, reason: "stopped", reap };
}

// True when the process GROUP led by `pid` still has at least one live member. The queue owner is
// spawned `detached: true`, so it is a process-group leader and its pgid equals its pid.
export function hasLiveProcessGroup(pid: number): boolean {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Best-effort signal to the whole process group led by `pid` (negative pid).
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // best-effort: process group cleanup races with members exiting on their own
  }
}

/**
 * The group sweep after a VERIFIED leader kill (CONCEPT §8.3). Leader still alive ⇒ it must still be
 * the recorded process. Leader ESRCH ⇒ the sweep is safe: Linux keeps a pid number allocated while
 * any task still uses it as a pgid, so no new process can lead a group with that number while
 * members of the old group live.
 */
async function sweepVerifiedOwnerGroup(pid: number, identity: ProcessBirthIdentity): Promise<void> {
  const leaderOk =
    isProcessDefinitelyDead(pid) || observeProcessIncarnation(pid, identity) === "matching";
  if (leaderOk && hasLiveProcessGroup(pid)) {
    signalProcessGroup(pid, "SIGKILL");
    await waitMs(Math.min(200, PROCESS_EXIT_GRACE_MS));
  }
}

function skippedRecovery(
  sessionId: string,
  owner: QueueOwnerRecord,
  judgement: LeaseJudgement,
): QueueOwnerRecoveryResult {
  const { liveness } = judgement;
  return {
    sessionId,
    ownerFound: true,
    pid: owner.pid,
    wasAlive: liveness.alive !== false,
    killed: false,
    alive: liveness.alive,
    state: liveness.state,
    pidAlive: liveness.pidAlive,
    processIdentityMatched: liveness.processIdentityMatched,
    killSkipped: true,
    skipReason: judgement.skipReason ?? "identity-unverified",
    ownerHost: liveness.host,
    ownerScope: liveness.scope,
    reap: unmeasuredReap(judgement.skipReason ?? "identity-unverified"),
  };
}

// Force-restart primitive (the un-wedge): kill the session's queue-owner process GROUP and clear its
// lease so the next submit_prompt cold-spawns a fresh owner — ONLY for an owner provably in this
// reader's scope and provably the recorded process (§8.2). A foreign or unverifiable owner is NOT
// signalled and its lease is NOT touched: `killSkipped`, exit 1. The old code reported a foreign
// owner as "already gone; cleared stale lease" with exit 0, and acpx-ui then re-drove into it.
export async function recoverQueueOwnerForSession(
  sessionId: string,
  tasks?: CloserTaskContext,
): Promise<QueueOwnerRecoveryResult> {
  const owner = await readQueueOwnerRecord(sessionId);
  if (!owner) {
    // Idempotent: no lease means there is no owner to kill. "Already gone" is success.
    return noQueueOwnerRecoveryResult(sessionId);
  }
  const judgement = await judgeLease(sessionId, owner);
  const { liveness } = judgement;
  if (liveness.recoverable) {
    await reapJudgedLease(sessionId, owner, liveness);
    return deadOwnerRecovery(sessionId, owner, liveness);
  }
  if (!judgement.signalIdentity) {
    return skippedRecovery(sessionId, owner, judgement);
  }
  const identity = judgement.signalIdentity;
  const snapshot = snapshotOwnerTasks(owner.pid, identity, tasks);
  const { gone, signalled } = await stopVerifiedOwner(sessionId, owner, identity);
  if (signalled) {
    await sweepVerifiedOwnerGroup(owner.pid, identity);
  }
  const alive = observeProcessIncarnation(owner.pid, identity) === "matching";
  const reap = await reapAfterOwnerStop(snapshot, !alive);
  if (gone || !alive) {
    await reapJudgedLease(sessionId, owner);
  }
  return {
    sessionId,
    ownerFound: true,
    pid: owner.pid,
    wasAlive: true,
    killed: signalled && !alive,
    alive,
    state: liveness.state,
    pidAlive: liveness.pidAlive,
    processIdentityMatched: liveness.processIdentityMatched,
    killSkipped: false,
    ownerHost: liveness.host,
    ownerScope: liveness.scope,
    reap,
  };
}

function deadOwnerRecovery(
  sessionId: string,
  owner: QueueOwnerRecord,
  liveness: QueueOwnerLiveness,
): QueueOwnerRecoveryResult {
  return {
    sessionId,
    ownerFound: true,
    pid: owner.pid,
    // The pid NUMBER may be alive (pid_reused) — the owner is not.
    wasAlive: liveness.pidAlive,
    killed: false,
    alive: false,
    state: liveness.state,
    pidAlive: liveness.pidAlive,
    processIdentityMatched: liveness.processIdentityMatched,
    killSkipped: false,
    ownerHost: liveness.host,
    ownerScope: liveness.scope,
    reap: unmeasuredReap("no-owner"),
  };
}

function noQueueOwnerRecoveryResult(sessionId: string): QueueOwnerRecoveryResult {
  return {
    sessionId,
    ownerFound: false,
    pid: undefined,
    wasAlive: false,
    killed: false,
    alive: false,
    state: "no_owner",
    pidAlive: false,
    processIdentityMatched: null,
    killSkipped: false,
    reap: unmeasuredReap("no-owner"),
  };
}

/**
 * The startup grace a not-yet-accepting lease still has (S-33): a LOCAL lease must belong to the
 * recorded live process; a FOREIGN one is alive while its heartbeat is fresh. Then it must be
 * younger than the budget.
 */
export async function leaseIsAliveForStartup(owner: QueueOwnerRecord): Promise<boolean> {
  const { liveness } = await judgeLease(owner.sessionId, owner);
  return liveness.alive !== false && !liveness.recoverable;
}

export async function waitMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}
