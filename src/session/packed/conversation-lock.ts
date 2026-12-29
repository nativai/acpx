import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { queueBaseDir, queueKeyForSession } from "../../cli/queue/paths.js";
import { AcpxOperationalError } from "../../errors.js";
import {
  withIdentityFileLock,
  type HeldLock,
  type IdentityLockPolicy,
} from "../persistence/identity-file-lock.js";

/**
 * One small lock per CONVERSATION (brick 234fb6c8, CONTRACT.md point 6): the nightly packer swaps a
 * transcript for its packed form under it, and every start of Claude or Codex on an existing
 * conversation unpacks under it.
 *
 * ⚠️ DO NOT USE THE OWNER'S LEASE INSTEAD. A lease held by a non-owner reads as a live owner
 * everywhere (owner-exit-transcript-reap.ts), and several starts hold no lease at all: `set` without
 * an owner, `sessions new --resume-session`, a flow's direct send, and a fork (which holds its own
 * session's lease, never the source's).
 *
 * For those starts the opener leaves an OPENED stamp under the lock; the packer reads it under the
 * lock and treats it as use of the conversation. So "opened, not written to yet, no lease" is never
 * mistaken for idle.
 *
 * ⚠️ THE LOCK LIVES IN `queues/` AND ENDS IN `.lock.guard` ON PURPOSE: atrium's janitor sweeps exactly
 * that folder and that suffix every 5 s (`sweepOwnPodLocks`), and only the control pod may break the
 * lock of a dead process of the control pod. Elsewhere, a packer killed while it holds the lock would
 * block a reopening in an agent pod until the next control-pod process touched this very lock.
 */
export function conversationLockPath(conversationId: string): string {
  return path.join(queueBaseDir(), `pack-${queueKeyForSession(conversationId)}.lock.guard`);
}

/** How long a start waits for the packer; the lock is held for one file swap (seconds). */
export const CONVERSATION_LOCK_BUDGET_MS = 120_000;
/** Only for a holder that cannot be judged and names no pod; same bound as the sweep's for this suffix. */
const CONVERSATION_LOCK_STALE_MS = 10_000;

function conversationLockPolicy(conversationId: string, budgetMs: number): IdentityLockPolicy {
  return {
    label: "conversation lock",
    budgetMs,
    staleMs: CONVERSATION_LOCK_STALE_MS,
    pollMaxMs: 100,
    legacyBody: () => ({ pid: process.pid, conversation: conversationId }),
    makeTimeoutError: (lockPath, holder) =>
      new AcpxOperationalError(
        `Conversation ${conversationId} is being packed or unpacked by another process and did not ` +
          `come free within ${Math.round(budgetMs / 1000)} s; nothing was started and nothing is ` +
          `lost. Try again (lock ${lockPath}; holder ${holder})`,
        {
          outputCode: "RUNTIME",
          detailCode: "CONVERSATION_LOCKED",
          origin: "runtime",
          retryable: true,
        },
      ),
  };
}

export async function withConversationLock<T>(
  conversationId: string,
  action: (lock: HeldLock) => Promise<T>,
  budgetMs = CONVERSATION_LOCK_BUDGET_MS,
): Promise<T> {
  await fs.mkdir(queueBaseDir(), { recursive: true });
  return await withIdentityFileLock(
    conversationLockPath(conversationId),
    conversationLockPolicy(conversationId, budgetMs),
    action,
  );
}

export function openedStampDir(): string {
  return path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "conversations-opened");
}

function openedStampPath(conversationId: string): string {
  return path.join(openedStampDir(), queueKeyForSession(conversationId));
}

/** Call it holding the conversation's lock, before the harness starts. */
export async function stampConversationOpened(conversationId: string): Promise<void> {
  await fs.mkdir(openedStampDir(), { recursive: true, mode: 0o700 });
  await fs.writeFile(openedStampPath(conversationId), `${conversationId}\n`, { mode: 0o600 });
}

/** When the conversation was last opened; undefined when no start of this build opened it. */
export async function conversationOpenedAtMs(conversationId: string): Promise<number | undefined> {
  try {
    // Opened, not stat'ed: an open asks the NFS server, a stat may answer from the client's cache.
    const handle = await fs.open(openedStampPath(conversationId), "r");
    try {
      return (await handle.stat()).mtimeMs;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** The packer's: the conversation is packed, its last opening no longer matters. Holding the lock. */
export async function removeOpenedStamp(conversationId: string): Promise<void> {
  await fs.rm(openedStampPath(conversationId), { force: true });
}

/**
 * A stamp older than the longest idle time says nothing any more. ⚠️ Each goes under its conversation's
 * lock and only if it is still old there: a start may renew it at this very moment.
 */
export async function removeStampsOlderThan(ageMs: number, nowMs: number): Promise<void> {
  const dir = openedStampDir();
  for (const name of await fs.readdir(dir).catch((): string[] => [])) {
    const file = path.join(dir, name);
    const info = await fs.stat(file).catch(() => undefined);
    if (!info || nowMs - info.mtimeMs <= ageMs) {
      continue;
    }
    const conversationId = (await fs.readFile(file, "utf8")).trim();
    try {
      await withConversationLock(
        conversationId,
        async () => {
          const openedAt = await conversationOpenedAtMs(conversationId);
          if (openedAt !== undefined && nowMs - openedAt > ageMs) {
            await removeOpenedStamp(conversationId);
          }
        },
        0,
      );
    } catch {
      // in use right now: the next night looks again
    }
  }
}
