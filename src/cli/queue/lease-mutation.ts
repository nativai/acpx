import fs from "node:fs/promises";
import path from "node:path";
import { withIdentityFileLock } from "../../session/persistence/identity-file-lock.js";
import { queueBaseDir, queueKeyForSession, queueLockFilePath } from "./paths.js";

/**
 * The per-lease mutation guard (brick ae547131 §7.1). Every lease mutation — acquire, refresh,
 * release, reap, the verify-and-signal step of terminate/recover and the cleanup after a kill — runs
 * inside it, so a judgement ("generation G is dead") and the delete it licenses cannot interleave
 * with a successor's acquire or a live owner's heartbeat. Waiting for a process to EXIT happens
 * outside it.
 *
 * Aligned with openclaw/acpx e1a0795b: upstream's name and guard path (`<lease>.guard`), but built on
 * the fork's own identity lock primitive instead of `@openclaw/fs-safe`, and — deliberately unlike
 * upstream — an UNJUDGEABLE holder (another pid namespace) is broken after 10 s rather than never:
 * a phase-1 seat pod that dies holding the guard must not wedge its lease forever.
 *
 * ACROSS PODS (C3.2, brick 8d85cb47): the guard is one of the three locks two pods can hold. A guard
 * whose body names ANOTHER pod is never broken by that 10 s age, only once the death proof says the
 * pod is gone; the age rule stays for a body without `pod` and a holder in the reader's own pod.
 */

/** The lease guard waiter's budget — ONE named constant (C3.2). */
const GUARD_WAIT_MS = 2_000;
const GUARD_STALE_MS = 10_000;

export class QueueLeaseGuardTimeoutError extends Error {
  readonly code = "queue-lease-guard-timeout";
  constructor(guardPath: string, holder: string) {
    super(`queue lease guard ${guardPath} is held by ${holder}; mutation not performed`);
  }
}

export function isQueueLeaseGuardTimeout(error: unknown): error is QueueLeaseGuardTimeoutError {
  return error instanceof QueueLeaseGuardTimeoutError;
}

export function queueLeaseGuardPath(sessionId: string): string {
  return `${queueLockFilePath(sessionId)}.guard`;
}

/** The guard of the lease whose file stem is `key` — `queueLeaseGuardPath(id)` for the id whose key it is. */
export function queueLeaseGuardPathForKey(key: string): string {
  return path.join(queueBaseDir(), `${key}.lock.guard`);
}

/**
 * TEST SEAM, honoured ONLY under `node --test` (`NODE_TEST_CONTEXT`): hold the file guard this long INSIDE every
 * mutation, before it runs — the shape of an agent pod, where one guarded op on the NFS-backed `~/.acpx/queues`
 * takes longer than the owner's 5 s heartbeat (brick 1fc4cd36). In production nothing moves it.
 */
let testGuardHoldMs: number | undefined;
export function setQueueLeaseGuardHoldMsForTests(ms: number | undefined): void {
  testGuardHoldMs = process.env.NODE_TEST_CONTEXT ? ms : undefined;
}

// In-process serialization per guard path, so two mutations of one owner never contend on the file.
const localTails = new Map<string, Promise<void>>();

export async function withQueueLeaseMutation<T>(
  sessionId: string,
  mutate: () => Promise<T>,
): Promise<T> {
  return await withQueueLeaseMutationAtKey(queueKeyForSession(sessionId), mutate);
}

/**
 * The same guard, named by the lease's KEY (its file stem under `queues/`). A lease that no session
 * record names has no session id to hash (A-71's removal verb), yet it is the same `<key>.lock.guard` that
 * acquire takes for a session whose id hashes to it. `withQueueLeaseMutation` is this with the key
 * derived, so the two cannot drift.
 */
export async function withQueueLeaseMutationAtKey<T>(
  key: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const guardPath = queueLeaseGuardPathForKey(key);
  await fs.mkdir(path.dirname(guardPath), { recursive: true, mode: 0o700 });
  const previous = localTails.get(guardPath) ?? Promise.resolve();
  let releaseLocal!: () => void;
  const mine = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const tail = previous.then(() => mine);
  localTails.set(guardPath, tail);
  await previous;
  try {
    return await withIdentityFileLock(
      guardPath,
      {
        label: "queue lease guard",
        budgetMs: GUARD_WAIT_MS,
        staleMs: GUARD_STALE_MS,
        legacyBody: () => ({ pid: process.pid, acquiredAt: new Date().toISOString() }),
        makeTimeoutError: (lockPath, holder) => new QueueLeaseGuardTimeoutError(lockPath, holder),
      },
      testGuardHoldMs === undefined
        ? mutate
        : async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, testGuardHoldMs));
            return await mutate();
          },
    );
  } finally {
    releaseLocal();
    if (localTails.get(guardPath) === tail) {
      localTails.delete(guardPath);
    }
  }
}
