import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZST_SUFFIX } from "../archive/compressed.js";
import type { HeldLock } from "../persistence/identity-file-lock.js";
import { namesAgentSession } from "../sleeping.js";
import { stampConversationOpened, withConversationLock } from "./conversation-lock.js";
import { askServerAgain } from "./fresh-dir.js";
import { notUnpacked, opensAsFile, packedPathFor, unpackInPlace } from "./packed-file.js";

/**
 * What every start of a harness on an EXISTING conversation does first (brick 234fb6c8): under the
 * conversation's lock, note that it is being opened, and put a packed file back.
 *
 * ⚠️ `AcpClient` calls it before load, resume and fork, whoever the caller is. Do not move it out to the
 * callers: several of them hold no lease and one forgotten caller is an empty conversation.
 * `test/packed-conversations.test.ts` "every start".
 */
export async function openConversation(
  conversationId: string,
  findPlainPaths: () => Promise<string[]> | string[],
): Promise<void> {
  if (namesAgentSession(conversationId)) {
    await withOpenedConversation(conversationId, findPlainPaths, async () => {});
  }
}

/** `openConversation`, then `action`, all in one hold of the lock (the copy between accounts). */
export async function withOpenedConversation<T>(
  conversationId: string,
  findPlainPaths: () => Promise<string[]> | string[],
  action: () => Promise<T>,
): Promise<T> {
  let opened = false;
  try {
    return await withConversationLock(conversationId, async (lock) => {
      await stampConversationOpened(conversationId);
      await unpackAll(await findPlainPaths(), lock);
      opened = true;
      return await action();
    });
  } catch (error) {
    if (opened || !isVolumeNotWritable(error)) {
      throw error;
    }
    await openOnFullDisk(conversationId, await findPlainPaths(), error);
    return await action();
  }
}

function isVolumeNotWritable(error: unknown): error is NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOSPC" || code === "EDQUOT" || code === "EROFS";
}

/**
 * Neither the lock nor the stamp can be written: a conversation that is NOT packed starts all the same
 * (CONTRACT.md 6, Tier-1 2026-12-29); a packed one is refused, there is no room to unpack it. Instead of
 * the stamp the file's own time is set to now, which needs no room and tells the packer the same.
 */
async function openOnFullDisk(
  conversationId: string,
  plainPaths: string[],
  cause: NodeJS.ErrnoException,
): Promise<void> {
  const now = new Date();
  for (const plainPath of plainPaths) {
    if (await opensAsFile(plainPath)) {
      await fs.utimes(plainPath, now, now).catch(() => {});
    } else if (await opensAsFile(packedPathFor(plainPath))) {
      throw notUnpacked(packedPathFor(plainPath), cause);
    }
  }
  process.stderr.write(
    `[acpx] conversation ${conversationId} is started without its lock and stamp: the volume cannot be ` +
      `written (${cause.code})\n`,
  );
}

/** Unpacks what is packed among these paths; returns the plain paths it put back. */
export async function unpackAll(plainPaths: string[], lock: HeldLock): Promise<string[]> {
  const unpacked: string[] = [];
  // Another pod may have packed or unpacked it a moment ago, holding the lock this start waited for.
  await Promise.all([...new Set(plainPaths.map((file) => path.dirname(file)))].map(askServerAgain));
  // Asked side by side: a Claude conversation may lie under any of a dozen accounts, on a network disk.
  const packedOnly = await Promise.all(plainPaths.map(isPackedOnly));
  for (const plainPath of plainPaths.filter((_, index) => packedOnly[index])) {
    if ((await unpackInPlace(plainPath, lock)) === "unpacked") {
      process.stderr.write(`[acpx] unpacked conversation ${plainPath}\n`);
      unpacked.push(plainPath);
    }
  }
  return unpacked;
}

async function isPackedOnly(plainPath: string): Promise<boolean> {
  return !(await opensAsFile(plainPath)) && (await opensAsFile(packedPathFor(plainPath)));
}

/** Where Codex may keep its conversations: the start's own home, and the box's shared store. */
export function codexSessionRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || os.homedir();
  return [
    ...new Set([
      path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions"),
      path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "codex", "sessions"),
    ]),
  ];
}

const DAY_MS = 86_400_000;

/** `YYYY/MM/DD` around a UUIDv7's own time: Codex files a conversation under the local day it began. */
function likelyDayDirs(threadId: string): string[] {
  const hex = threadId.replaceAll("-", "");
  if (!/^[0-9a-f]{12}7[0-9a-f]{19}$/i.test(hex)) {
    return [];
  }
  const born = Number.parseInt(hex.slice(0, 12), 16);
  return [0, -DAY_MS, DAY_MS].map((shift) =>
    new Date(born + shift).toISOString().slice(0, 10).replaceAll("-", "/"),
  );
}

/**
 * The plain path of every file of this Codex conversation, whichever form is on disk. The likely days
 * first; only when they hold nothing, the whole store.
 */
export async function findCodexConversation(threadId: string, roots: string[]): Promise<string[]> {
  for (const root of roots) {
    for (const day of likelyDayDirs(threadId)) {
      const found = rolloutsIn(path.join(root, day), await namesIn(path.join(root, day)), threadId);
      if (found.length > 0) {
        return found;
      }
    }
  }
  const found = new Set<string>();
  for (const root of roots) {
    const files = await fs.readdir(root, { recursive: true }).catch(missingIsEmpty);
    for (const file of rolloutsIn(root, files, threadId)) {
      found.add(file);
    }
  }
  return [...found];
}

function rolloutsIn(dir: string, names: string[], threadId: string): string[] {
  const plain = names
    .filter((name) => path.basename(name).startsWith("rollout-"))
    .map((name) => (name.endsWith(ZST_SUFFIX) ? name.slice(0, -ZST_SUFFIX.length) : name))
    .filter((name) => name.endsWith(`-${threadId}.jsonl`) || name.endsWith(`_${threadId}.jsonl`));
  return [...new Set(plain)].map((name) => path.join(dir, name));
}

async function namesIn(dir: string): Promise<string[]> {
  return await fs.readdir(dir).catch(missingIsEmpty);
}

function missingIsEmpty(error: NodeJS.ErrnoException): string[] {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") {
    return [];
  }
  throw error;
}
