import { admissionDir } from "../capacity/ledger.js";
import { readWaiting, type WaitingQueue } from "../capacity/waiting.js";
import type { CapacityRefusedError } from "../errors.js";
import { readAgentsFigures, WAITING_LINE_FACTOR } from "./pod-capacity.js";
import { agentCapRefusal } from "./pod-refusal.js";

/**
 * ⚠️ A MODULE OF ITS OWN, NOT PART OF `create-plan.ts`: that file is imported by the session record
 * parser, very low in the module graph, and these imports (`capacity/…`, the broker client) reach the
 * session store again — a cycle that surfaced as `Cannot access 'DURABLE_OVERLAY_FIELDS' before
 * initialization` in 37 unrelated test files (A9's first full suite). Keep `create-plan.ts` light.
 */

/**
 * C1.3: a record-only create is never refused for room. The one refusal is the box's waiting line
 * (`acpx: REFUSED reason=agent_cap … why=waiting-line`, C7.2): more sessions waiting for a pod than
 * {@link WAITING_LINE_FACTOR} × the cap. What waits is the waiting dir atrium publishes (a held message,
 * one item per session that needs a pod — the same queue `acpx capacity` lists); the cap is the
 * broker's (`GET /v1/agents`, block A9).
 *
 * ⚠️ IT FAILS OPEN, ON PURPOSE: a broker that does not answer cannot make a create refuse — "never
 * refused for capacity" is the rule and the line is its single exception, so only a line SEEN to be full
 * refuses. An empty queue never asks the broker at all (`test/pod-capacity.test.ts` holds both).
 */
export type WaitingLineRefusal = { live: number; cap: number; box: string };

export async function waitingLineRefusal(
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; waiting?: WaitingQueue } = {},
): Promise<WaitingLineRefusal | undefined> {
  const env = options.env ?? process.env;
  const waiting = options.waiting ?? readWaiting(admissionDir(env));
  if (waiting.count === 0) {
    return undefined;
  }
  const figures = await readAgentsFigures(env, options.fetchImpl);
  if (!figures.ok || waiting.count <= WAITING_LINE_FACTOR * figures.agents.cap) {
    return undefined;
  }
  return { live: figures.agents.live, cap: figures.agents.cap, box: figures.box };
}

/**
 * The C7.2 line for that one refusal — exit 75 (`CAPACITY`), line 1 the machine token, line 2 one
 * sentence; nothing was created. A `CapacityRefusedError`, so the token also reaches STDERR in
 * `--format json` mode, where atrium reads it (a plain operational error prints it only inside the JSON).
 */
export function waitingLineRefusalError(refusal: WaitingLineRefusal): CapacityRefusedError {
  return agentCapRefusal({ ...refusal, why: "waiting-line" });
}

/**
 * A SUCCESSION is never refused (brick cd28a5d5): `sessions new --from <id>` — the `sessions handover`
 * successor included — takes no ticket in the non-pod gate while `<id>` has a LIVE owner
 * (`capacity/admission.ts` `notGatedReason`: `successorOf` is in the live-owner census). The waiting line
 * is the pod-mode gate, so it must stand aside under the same rule, or a handover at the overload moment
 * it exists for would leave the outgoing agent at its context alarm with no successor.
 *
 * "Live owner" in pod mode is the lease store's own read-only judgement of the predecessor's lease
 * (`readQueueOwnerLiveness` — a fresh pod heartbeat, or the control pod's death proof answering
 * `exists`), never the non-pod `/proc` census: an owner in another pod has no pid here.
 *
 * ⚠️ THIS RULE IS DELIBERATELY LOOSER THAN THE CENSUS, AND FAILS OPEN. The census counts only an owner
 * it VERIFIED live. Here `alive: null` ("cannot be told": a stale heartbeat while the control pod's death
 * proof cannot answer — a degraded platform) also stands the line aside, because the contract is that a
 * successor is never refused: refusing then would strand the outgoing agent at its context alarm exactly
 * when the platform is least able to help, and letting one record-only create past the line costs a
 * record, no room. Only `alive === false` — no lease, or an owner PROVEN gone — leaves the create gated.
 * A lookup that throws reads as no owner (gated). The lease store is imported inside the branch, so a
 * create without `--from` loads nothing new.
 */
export async function predecessorOwnerIsLive(successorOf: string | undefined): Promise<boolean> {
  if (successorOf === undefined) {
    return false;
  }
  try {
    const { readQueueOwnerLiveness } = await import("../cli/queue/lease-store.js");
    return (await readQueueOwnerLiveness(successorOf)).alive !== false;
  } catch {
    return false;
  }
}

/**
 * C1.3 — the create gate in pod mode: never "no room", only the waiting line — which a succession
 * (a `--from` predecessor whose owner is not proven absent, {@link predecessorOwnerIsLive}) is exempt from.
 * ⚠️ `successorOf` is `--from`'s record id and NOTHING else: copy, fork, by-the-way and `--from-template`
 * are not successions and call this without it (`admitCopyCreate`).
 */
export async function admitRecordOnlyCreate(options: { successorOf?: string } = {}): Promise<void> {
  if (await predecessorOwnerIsLive(options.successorOf)) {
    return;
  }
  const refusal = await waitingLineRefusal();
  if (refusal) {
    throw waitingLineRefusalError(refusal);
  }
}
