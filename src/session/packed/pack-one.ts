import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { uniqueTempPath } from "../../temp-name.js";
import {
  encodeArchiveZst,
  fsyncDir,
  MAX_COMPRESS_INPUT_BYTES,
  MAX_COMPRESSED_RATIO,
  sha256Hex,
  writeNewFileSynced,
} from "../archive/compressed.js";
import type { HeldLock } from "../persistence/identity-file-lock.js";
import { asidePathFor, compareWithList, putBack } from "./aside.js";
import { removeOpenedStamp, withConversationLock } from "./conversation-lock.js";
import { askServerAgain } from "./fresh-dir.js";
import type { Candidate } from "./pack-select.js";
import type { CodexOrigin, PackAction, PackList } from "./pack-state.js";
import {
  decodePacked,
  joinForms,
  openAndRead,
  opensAsFile,
  packedPathFor,
  readConversationFile,
  setTimeNotLater,
  unpackInPlace,
  type OpenedFile,
} from "./packed-file.js";

/**
 * One conversation, plain → packed (brick 234fb6c8). Killed at any moment, at least one whole form is
 * there, and the next night finishes the work (`settleBoth`).
 */
export type PackOutcome =
  | { status: "packed"; size: number; packedSize: number }
  /** `warning`: a person should look; said every night, and no failure of the packing. */
  | { status: "left"; why: string; warning?: string };

export type PackDeps = {
  list: PackList;
  /** Asked holding the lock; a reason leaves the conversation alone. */
  whyNot: (candidate: Candidate, mtimeMs: number) => Promise<string | undefined>;
};

const msOf = ({ mtimeNs }: OpenedFile): number => Number(mtimeNs) / 1e6;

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
      const dropped = await dropPlain(candidate, plain, packed.length, "packed", locks, deps);
      return dropped
        ? { status: "packed", size: plain.bytes.length, packedSize: packed.length }
        : { status: "left", why: "changed meanwhile" };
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
  await setTimeNotLater(temp, plain.mtimeNs);
}

/** The second comparison, in the lock: the file is still the one that was packed, byte for byte. */
async function whyNotPack(
  candidate: Candidate,
  packedFrom: OpenedFile,
  deps: PackDeps,
): Promise<string | undefined> {
  const now = await openAndRead(candidate.plainPath);
  if (!now || now.mtimeNs !== packedFrom.mtimeNs || !now.bytes.equals(packedFrom.bytes)) {
    return "changed meanwhile";
  }
  if (await opensAsFile(packedPathFor(candidate.plainPath))) {
    return "both forms"; // settled by the next night
  }
  return await deps.whyNot(candidate, msOf(now));
}

/**
 * ⚠️ THE ORIGINAL IS SET ASIDE HERE, NOT REMOVED. `closed` and the lease are files any agent can write, so
 * a wrong one must never cost a line: somebody may still be writing, by path or through an open file,
 * without lock or stamp. What reached the file before the move is seen by the comparison right after it;
 * what comes later through an open file, by `settleAside` the next night; what comes later by path, by
 * `joinForms`. Never "simplify" this into an `unlink`. The row is on disk before the move.
 */
async function dropPlain(
  candidate: Candidate,
  plain: OpenedFile,
  packedSize: number,
  action: PackAction,
  locks: HeldLock[],
  deps: PackDeps,
): Promise<boolean> {
  await deps.list.add({
    action,
    id: candidate.id,
    path: candidate.plainPath,
    size: plain.bytes.length,
    sha256: sha256Hex(plain.bytes),
    packedSize,
    mtimeMs: msOf(plain),
    ...candidate.origin,
  });
  for (const lock of locks) {
    await lock.assertHeld();
  }
  const aside = asidePathFor(candidate.plainPath);
  await fs.rename(candidate.plainPath, aside);
  await fsyncDir(path.dirname(candidate.plainPath));
  if (!(await fs.readFile(aside)).equals(plain.bytes)) {
    await putBack(aside, candidate.plainPath);
    return false;
  }
  await removeOpenedStamp(candidate.id);
  return true;
}

export type AsideOutcome = { status: "removed"; size: number } | { status: "left"; why: string };

/** A file of an earlier run and the conversation it belongs to. */
export type OwnFile = {
  file: string;
  plainPath: string;
  id: string;
  origin: CodexOrigin;
};

export type SettleDeps = {
  places: () => Promise<string[]>;
  list: PackList;
  /** `transcripts unpack`: only a conversation that is plain again lets its original go. */
  plainOnly?: boolean;
};

/**
 * An original set aside by an earlier night: it goes when the conversation holds every line of it, wherever
 * a start would find that conversation now. `places` names its old place first, and the others only when
 * asked: nearly always the old one is enough.
 */
export async function settleAside(
  own: OwnFile,
  { places, list, plainOnly = false }: SettleDeps,
): Promise<AsideOutcome> {
  return await ifFree(own.id, async () => {
    const original = await openAndRead(own.file);
    if (!original) {
      return { status: "left", why: "settled meanwhile" };
    }
    const size = original.bytes.length;
    const row = { id: own.id, path: own.plainPath, size, ...own.origin };
    const found = await findHolder(original.bytes, own.plainPath, places, plainOnly);
    if (found.damaged !== undefined) {
      return await replaceDamaged(own, original.bytes, found, list);
    }
    if (found.holder !== undefined) {
      await list.add({ action: "original-removed", ...row, detail: `held by ${found.holder}` });
      await fs.unlink(own.file);
      return { status: "removed", size };
    }
    return plainOnly && found.seen.some(({ form }) => form === "packed")
      ? { status: "left", why: "still packed" }
      : await keepOriginal(own, original.bytes, found.seen, list);
  });
}

/** No place holds every line of it. */
async function keepOriginal(
  own: OwnFile,
  original: Buffer,
  seen: Seen[],
  list: PackList,
): Promise<AsideOutcome> {
  if (seen.length === 0) {
    // Its conversation was deleted. ⚠️ This may be the last copy, so it stays; that is no failure.
    return { status: "left", why: "set aside, and its conversation is gone" };
  }
  const row = { id: own.id, path: own.plainPath, size: original.length, ...own.origin };
  if (isGrownOriginal(original, seen, own) && (await putBack(own.file, own.plainPath))) {
    await list.add({ action: "put-back", ...row, detail: "written to later" });
    return { status: "left", why: "written to after it was packed: plain again" };
  }
  // ⚠️ Not appended by a machine: an old line at the end could make the harness go on from there.
  const detail = `${own.file} holds lines the conversation does not have`;
  await list.add({ action: "aside-kept", ...row, detail });
  throw new Error(detail);
}

/**
 * The packed form in the original's own place is damaged. The original goes back, proven whole by the list.
 * ⚠️ One that grew since goes back only when no other account has the conversation: see `isGrownOriginal`.
 */
async function replaceDamaged(
  own: OwnFile,
  original: Buffer,
  { seen, damaged }: Found,
  list: PackList,
): Promise<AsideOutcome> {
  const state = await compareWithList(original, own.plainPath);
  const mayGoBack = state === "same" || (state === "grown" && seen.length === 0);
  if (!mayGoBack || !(await putBack(own.file, own.plainPath))) {
    throw damaged;
  }
  const row = { id: own.id, path: own.plainPath, size: original.length, ...own.origin };
  await list.add({ action: "put-back", ...row, detail: "the packed form was damaged" });
  return { status: "left", why: "the packed form was damaged: plain again" };
}

/** `damaged`: why the packed form in the ORIGINAL's own place cannot be read. */
type Found = { holder?: string; seen: Seen[]; damaged?: unknown };

type Seen = { place: string; form: "plain" | "packed"; bytes: Buffer };

/** The first place whose conversation holds every line; else everything that was seen on the way. */
async function findHolder(
  original: Buffer,
  oldPlace: string,
  places: () => Promise<string[]>,
  plainOnly: boolean,
): Promise<Found> {
  const seen: Seen[] = [];
  let damaged: unknown;
  const look = async (place: string): Promise<boolean> => {
    const found = await readConversationFile(place).catch((error: unknown) => {
      if (place !== oldPlace) {
        throw error;
      }
      damaged = error;
      return undefined;
    });
    if (found) {
      seen.push({ place, ...found });
    }
    return (
      found !== undefined &&
      (found.form === "plain" || !plainOnly) &&
      holdsEveryLine(found.bytes, original)
    );
  };
  if (await look(oldPlace)) {
    return { holder: oldPlace, seen };
  }
  for (const place of (await places()).filter((other) => other !== oldPlace)) {
    if (await look(place)) {
      return { holder: place, seen, damaged };
    }
  }
  return { seen, damaged };
}

/**
 * Written to through an open file after it was set aside, and nobody has touched the packed form since.
 * ⚠️ Only when no other account has the conversation: the late line would make this older state the newest.
 */
function isGrownOriginal(original: Buffer, seen: Seen[], { plainPath }: OwnFile): boolean {
  const [only] = seen;
  return (
    seen.length === 1 &&
    only.place === plainPath &&
    only.form === "packed" &&
    original.subarray(0, only.bytes.length).equals(only.bytes)
  );
}

/**
 * A temporary file that a killed packing or unpacking left, as large as its conversation. It goes only
 * while a real form of that conversation is there, in any place: never the last form of anything.
 */
export async function removeLeftover(
  own: OwnFile,
  places: () => Promise<string[]>,
): Promise<{ status: "removed" } | { status: "left"; why: string }> {
  return await ifFree(own.id, async () => {
    for (const place of await places()) {
      await askServerAgain(path.dirname(place));
      if ((await opensAsFile(place)) || (await opensAsFile(packedPathFor(place)))) {
        await fs.rm(own.file, { force: true });
        return { status: "removed" };
      }
    }
    return { status: "left", why: "a leftover, and its conversation is gone" };
  });
}

/** In one piece as a rule; line by line when a joining moved a late line behind a later one. */
function holdsEveryLine(conversation: Buffer, original: Buffer): boolean {
  if (conversation.includes(original)) {
    return true;
  }
  const held = new Set(conversation.toString("latin1").split("\n"));
  return original
    .toString("latin1")
    .split("\n")
    .every((line) => held.has(line));
}

/** Never waits: held means somebody is at work on this conversation right now. */
async function ifFree<T>(
  id: string,
  action: (lock: HeldLock) => Promise<T>,
): Promise<T | { status: "left"; why: string }> {
  try {
    return await withConversationLock(id, action, 0);
  } catch (error) {
    if ((error as { detailCode?: string }).detailCode === "CONVERSATION_LOCKED") {
      return { status: "left", why: "in use right now" };
    }
    throw error;
  }
}

/**
 * Both forms are there: a night was killed between its last two steps, or an unpacking was. The plain one
 * counts, always; the packed one goes only when the plain one holds every byte of it.
 */
export async function settleBoth(candidate: Candidate, deps: PackDeps): Promise<PackOutcome> {
  return await underLocks(candidate, async (locks) => {
    const plain = await openAndRead(candidate.plainPath);
    const packed = await openAndRead(packedPathFor(candidate.plainPath));
    if (!plain || !packed) {
      return { status: "left", why: "settled meanwhile" };
    }
    const why = await deps.whyNot(candidate, msOf(plain));
    return why === undefined
      ? await settleForms(candidate, plain, packed.bytes, locks, deps)
      : { status: "left", why };
  });
}

async function settleForms(
  candidate: Candidate,
  plain: OpenedFile,
  packed: Buffer,
  locks: HeldLock[],
  deps: PackDeps,
): Promise<PackOutcome> {
  const packedPath = packedPathFor(candidate.plainPath);
  const row = { id: candidate.id, path: candidate.plainPath, ...candidate.origin };
  const keep = async (detail: string): Promise<PackOutcome> => {
    await deps.list.add({ action: "both-kept", ...row, detail });
    return {
      status: "left",
      why: "both forms, unclear",
      warning: `both forms are there: ${detail}`,
    };
  };
  let old: Buffer;
  try {
    old = decodePacked(packed, packedPath);
  } catch (error) {
    return await keep((error as Error).message);
  }
  if (old.equals(plain.bytes)) {
    const dropped = await dropPlain(candidate, plain, packed.length, "finished", locks, deps);
    return dropped
      ? { status: "packed", size: plain.bytes.length, packedSize: packed.length }
      : { status: "left", why: "changed meanwhile" };
  }
  const joined = joinForms(plain.bytes, old);
  if (joined === "different") {
    return await keep("neither form contains the other");
  }
  if (joined === "plain") {
    await deps.list.add({ action: "old-packed-removed", ...row, size: old.length });
    await fs.unlink(packedPath);
    return { status: "left", why: "old packed form removed" };
  }
  await deps.list.add({ action: "joined", ...row, size: joined.length });
  await unpackInPlace(candidate.plainPath, locks[0]);
  return { status: "left", why: "written to after it was packed: plain again" };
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
  return await ifFree(candidate.id, async (own) =>
    main === candidate.id
      ? await action([own])
      : await ifFree(main, async (its) => await action([own, its])),
  );
}
