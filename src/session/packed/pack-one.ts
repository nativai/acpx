import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { uniqueTempPath } from "../../temp-name.js";
import {
  encodeArchiveZst,
  fsyncDir,
  MAX_COMPRESS_INPUT_BYTES,
  MAX_COMPRESSED_RATIO,
  setMtime,
  sha256Hex,
  writeNewFileSynced,
} from "../archive/compressed.js";
import type { HeldLock } from "../persistence/identity-file-lock.js";
import { removeOpenedStamp, withConversationLock } from "./conversation-lock.js";
import type { Candidate } from "./pack-select.js";
import type { PackAction, PackList } from "./pack-state.js";
import {
  decodePacked,
  openAndRead,
  opensAsFile,
  packedPathFor,
  type OpenedFile,
} from "./packed-file.js";

/**
 * One conversation, plain → packed (brick 234fb6c8). Killed at any moment, at least one whole form is
 * there, and the next night finishes the work (`settleBoth`).
 */
export type PackOutcome =
  | { status: "packed"; size: number; packedSize: number }
  | { status: "left"; why: string };

export type PackDeps = {
  list: PackList;
  /** Asked holding the lock; a reason leaves the conversation alone. */
  whyNot: (candidate: Candidate, mtimeMs: number) => Promise<string | undefined>;
};

/** The packed form did not give back the very same bytes: something is wrong with this machine; stop. */
export class PackProofError extends Error {}

export async function packConversation(candidate: Candidate, deps: PackDeps): Promise<PackOutcome> {
  const plain = await openAndRead(candidate.plainPath);
  if (!plain) {
    return { status: "left", why: "gone" };
  }
  if (plain.bytes.length > MAX_COMPRESS_INPUT_BYTES) {
    return { status: "left", why: "too big" };
  }
  const packed = encode(candidate, plain.bytes);
  if (packed.length > plain.bytes.length * MAX_COMPRESSED_RATIO) {
    return { status: "left", why: "hardly smaller" };
  }
  const packedPath = packedPathFor(candidate.plainPath);
  const temp = uniqueTempPath(packedPath);
  try {
    // The slow part comes before the lock: nobody waits for the packing itself.
    await writeProven(temp, packed, plain, packedPath);
    return await underLocks(candidate, async (locks) => {
      const why = await whyNotPack(candidate, plain, deps);
      if (why !== undefined) {
        return { status: "left", why };
      }
      await fs.link(temp, packedPath);
      await fsyncDir(path.dirname(packedPath));
      await dropPlain(candidate, plain, packed.length, "packed", locks, deps);
      return { status: "packed", size: plain.bytes.length, packedSize: packed.length };
    });
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function encode(candidate: Candidate, bytes: Buffer): Buffer {
  if (candidate.harness === "claude") {
    return encodeArchiveZst(bytes);
  }
  // Codex reads plain zstd: one frame that states its size and carries zstd's own checksum. ⚠️ Without
  // `chunkSize` Node appends an empty second frame on a 16 KiB boundary (see `encodeArchiveZst`).
  return zlib.zstdCompressSync(bytes, {
    chunkSize: bytes.length + Math.ceil(bytes.length / 256) + 128 * 1024,
    params: {
      [zlib.constants.ZSTD_c_compressionLevel]: 3,
      [zlib.constants.ZSTD_c_checksumFlag]: 1,
      [zlib.constants.ZSTD_c_contentSizeFlag]: 1,
    },
  });
}

async function writeProven(
  temp: string,
  packed: Buffer,
  plain: OpenedFile,
  packedPath: string,
): Promise<void> {
  await writeNewFileSynced(temp, packed);
  if (!decodePacked(await fs.readFile(temp), packedPath).equals(plain.bytes)) {
    throw new PackProofError(`${packedPath}: the packed bytes do not unpack to the original`);
  }
  await fs.chmod(temp, plain.mode);
  await setMtime(temp, plain.mtimeMs);
}

/** The second comparison, in the lock: the file is still the one that was packed, byte for byte. */
async function whyNotPack(
  candidate: Candidate,
  packedFrom: OpenedFile,
  deps: PackDeps,
): Promise<string | undefined> {
  const now = await openAndRead(candidate.plainPath);
  if (!now || now.mtimeMs !== packedFrom.mtimeMs || !now.bytes.equals(packedFrom.bytes)) {
    return "changed meanwhile";
  }
  if (await opensAsFile(packedPathFor(candidate.plainPath))) {
    return "both forms"; // settled by the next night
  }
  return await deps.whyNot(candidate, now.mtimeMs);
}

/** ⚠️ The row is on disk before the original goes, and the locks are proven ours right before it. */
async function dropPlain(
  candidate: Candidate,
  plain: OpenedFile,
  packedSize: number,
  action: PackAction,
  locks: HeldLock[],
  deps: PackDeps,
): Promise<void> {
  await deps.list.add({
    action,
    id: candidate.id,
    path: candidate.plainPath,
    size: plain.bytes.length,
    sha256: sha256Hex(plain.bytes),
    packedSize,
    mtimeMs: plain.mtimeMs,
    ...candidate.origin,
  });
  for (const lock of locks) {
    await lock.assertHeld();
  }
  await fs.unlink(candidate.plainPath);
  await fsyncDir(path.dirname(candidate.plainPath));
  await removeOpenedStamp(candidate.id);
}

/**
 * Both forms are there: a night was killed between its last two steps, or an unpacking was. The plain one
 * counts, always; the packed one goes only when the plain one holds every byte of it.
 */
export async function settleBoth(candidate: Candidate, deps: PackDeps): Promise<PackOutcome> {
  return await underLocks(candidate, async (locks) => {
    const packedPath = packedPathFor(candidate.plainPath);
    const plain = await openAndRead(candidate.plainPath);
    const packed = await openAndRead(packedPath);
    if (!plain || !packed) {
      return { status: "left", why: "settled meanwhile" };
    }
    const why = await deps.whyNot(candidate, plain.mtimeMs);
    if (why !== undefined) {
      return { status: "left", why };
    }
    const row = { id: candidate.id, path: candidate.plainPath, ...candidate.origin };
    let old: Buffer;
    try {
      old = decodePacked(packed.bytes, packedPath);
    } catch (error) {
      await deps.list.add({ action: "both-kept", ...row, detail: (error as Error).message });
      return { status: "left", why: "both forms, the packed one damaged" };
    }
    if (old.equals(plain.bytes)) {
      await dropPlain(candidate, plain, packed.bytes.length, "finished", locks, deps);
      return { status: "packed", size: plain.bytes.length, packedSize: packed.bytes.length };
    }
    if (!plain.bytes.subarray(0, old.length).equals(old)) {
      const detail = "neither form contains the other";
      await deps.list.add({ action: "both-kept", ...row, detail });
      return { status: "left", why: "both forms, different" };
    }
    await deps.list.add({ action: "old-packed-removed", ...row, size: old.length });
    await fs.unlink(packedPath);
    return { status: "left", why: "old packed form removed" };
  });
}

/**
 * The conversation's own lock, and for a Codex sub-agent the lock of the session it belongs to: Codex
 * opens sub-agent files by itself, after the start of that session. Never waits: held means in use.
 */
async function underLocks(
  candidate: Candidate,
  action: (locks: HeldLock[]) => Promise<PackOutcome>,
): Promise<PackOutcome> {
  const main = candidate.chain.at(-1) ?? candidate.id;
  try {
    return await withConversationLock(
      candidate.id,
      async (own) =>
        main === candidate.id
          ? await action([own])
          : await withConversationLock(main, async (its) => await action([own, its]), 0),
      0,
    );
  } catch (error) {
    if ((error as { detailCode?: string }).detailCode === "CONVERSATION_LOCKED") {
      return { status: "left", why: "in use right now" };
    }
    throw error;
  }
}
