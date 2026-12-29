import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { ConversationNotOpenedError } from "../../errors.js";
import { uniqueTempPath } from "../../temp-name.js";
import {
  ArchivedFileCorrupt,
  assertZstdAvailable,
  decodeArchiveZst,
  FOOTER_BYTES,
  fsyncDir,
  isArchivedFileCorrupt,
  parseFooter,
  permissionBits,
  sha256Hex,
  writeNewFileSynced,
  ZST_SUFFIX,
  zstdFrameLength,
} from "../archive/compressed.js";
import type { HeldLock } from "../persistence/identity-file-lock.js";
import { askServerAgain } from "./fresh-dir.js";

/**
 * A packed conversation file (brick 234fb6c8, CONTRACT.md 1, 2, 5): `<file>.jsonl.zst` beside where
 * `<file>.jsonl` stood, with the same modification time. Claude's is `acpx-archive-zst/v1`; Codex's is
 * the plain zstd frame Codex itself reads. Both forms there: the plain one counts.
 *
 * ⚠️ NEVER REPORT A PACKED FILE THAT DOES NOT CHECK OUT AS "ABSENT". The harness would then start an
 * empty conversation; it is always `ConversationNotOpenedError`, and nothing on disk is changed.
 */

export function packedPathFor(plainPath: string): string {
  return `${plainPath}${ZST_SUFFIX}`;
}

/** Codex's own files, by its file name; every other packed transcript is Claude's. */
export function isCodexRolloutName(name: string): boolean {
  return name.startsWith("rollout-");
}

function damaged(packedPath: string, cause: ArchivedFileCorrupt): ConversationNotOpenedError {
  return new ConversationNotOpenedError(
    "PACKED_CONVERSATION_DAMAGED",
    `The packed conversation ${packedPath} is damaged (${cause.message}). Nothing was started and ` +
      `nothing was changed. To open it again, put a good copy of this file back from a backup of the ` +
      `box's home disk, packed or plain, then check it with: acpx transcripts cat ${packedPath}`,
    cause,
  );
}

export function notUnpacked(packedPath: string, cause: unknown): ConversationNotOpenedError {
  const why = cause instanceof Error ? cause.message : String(cause);
  return new ConversationNotOpenedError(
    "PACKED_CONVERSATION_NOT_UNPACKED",
    `The packed conversation ${packedPath} could not be unpacked (${why}). Nothing was started; the ` +
      `packed file is untouched. Remove the cause (disk space, access rights) and try again`,
    cause,
  );
}

/** Only for a Codex frame that does not state its size. */
const MAX_UNSTATED_BYTES = 2 ** 30;
const WINDOW_LOG_MAX = 27;
const ZSTD_MAGIC = 0xfd2fb528;

/**
 * Codex's form carries no footer. It is valid when it is nothing but complete zstd frames, to the last
 * byte, and each unpacks to the size it states; a frame's own checksum, where it has one, is checked by
 * the decoder.
 *
 * ⚠️ TWO "STRICTER" RULES THAT REFUSE INTACT CONVERSATIONS (6 of 2,236 on devbox, 2026-12-29): "exactly
 * one frame" — Node appends an empty second one when its output ends on a 16 KiB boundary — and "every
 * line is JSON" — some lines were never valid. ⚠️ And decode frame by frame: Node's decoder stops after
 * the first one without an error.
 */
export function decodeCodexZst(data: Buffer, file: string): Buffer {
  const parts: Buffer[] = [];
  let rest = data;
  do {
    const length = zstdFrameLength(rest);
    if (length === undefined) {
      const at = data.length - rest.length;
      throw new ArchivedFileCorrupt(file, "frame", `no complete zstd frame at byte ${at}`);
    }
    parts.push(decodeFrame(rest.subarray(0, length), file));
    rest = rest.subarray(length);
  } while (rest.length > 0);
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function decodeFrame(frame: Buffer, file: string): Buffer {
  const stated = statedContentSize(frame);
  let decoded: Buffer;
  try {
    decoded = zlib.zstdDecompressSync(frame, {
      params: { [zlib.constants.ZSTD_d_windowLogMax]: WINDOW_LOG_MAX },
      maxOutputLength: Math.max(1, stated ?? MAX_UNSTATED_BYTES),
    });
  } catch (error) {
    throw new ArchivedFileCorrupt(file, "frame", (error as Error).message);
  }
  if (stated !== undefined && decoded.length !== stated) {
    throw new ArchivedFileCorrupt(
      file,
      "size",
      `decoded ${decoded.length}, frame states ${stated}`,
    );
  }
  return decoded;
}

/** The frame header's content size (RFC 8878 §3.1.1.1.4); undefined when the frame does not state it. */
function statedContentSize(data: Buffer): number | undefined {
  const descriptor = data[4];
  const flag = descriptor >> 6;
  const single = (descriptor >> 5) & 1;
  const offset = 5 + (1 - single) + [0, 1, 2, 4][descriptor & 3];
  if (flag === 0) {
    return single ? data[offset] : undefined;
  }
  if (flag === 1) {
    return data.readUInt16LE(offset) + 256;
  }
  return flag === 2 ? data.readUInt32LE(offset) : Number(data.readBigUInt64LE(offset));
}

/** How many bytes more the plain form takes, by what the packed file states; 0 when it states nothing. */
export async function packedGrowth(packedPath: string): Promise<number> {
  const handle = await fs.open(packedPath, "r");
  try {
    const { size } = await handle.stat();
    const codex = isCodexRolloutName(path.basename(packedPath));
    const bytes = Buffer.alloc(FOOTER_BYTES);
    await handle.read(bytes, 0, FOOTER_BYTES, codex ? 0 : Math.max(0, size - FOOTER_BYTES));
    return Math.max(0, (codex ? headerSize(bytes) : footerSize(bytes, packedPath)) - size);
  } finally {
    await handle.close();
  }
}

function footerSize(footer: Buffer, packedPath: string): number {
  try {
    return parseFooter(footer, packedPath).logicalBytes;
  } catch {
    return 0;
  }
}

function headerSize(header: Buffer): number {
  return header.readUInt32LE(0) === ZSTD_MAGIC ? (statedContentSize(header) ?? 0) : 0;
}

function decodePacked(data: Buffer, packedPath: string): Buffer {
  assertZstdAvailable();
  try {
    return isCodexRolloutName(path.basename(packedPath))
      ? decodeCodexZst(data, packedPath)
      : decodeArchiveZst(data, packedPath);
  } catch (error) {
    throw isArchivedFileCorrupt(error) ? damaged(packedPath, error) : error;
  }
}

type OpenedFile = { bytes: Buffer; mtimeNs: bigint; mode: number };

/**
 * Undefined only when the file is not there. Opened, never `stat`ed first: on NFS an open sees the newest
 * content of a file that exists. ⚠️ "Not there" can still be a second old: see `askServerAgain`.
 */
async function openAndRead(file: string): Promise<OpenedFile | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    return {
      bytes: await handle.readFile(),
      mtimeNs: stat.mtimeNs,
      mode: permissionBits(Number(stat.mode)),
    };
  } finally {
    await handle.close();
  }
}

export async function opensAsFile(file: string): Promise<boolean> {
  try {
    await (await fs.open(file, "r")).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/**
 * The conversation's bytes, from whichever form is there, every byte of a packed one checked. Undefined
 * when neither is. Changes nothing and takes no lock: a swap in between always leaves one form, so a
 * second look finds it.
 */
export async function readConversationFile(
  plainPath: string,
): Promise<{ bytes: Buffer; form: "plain" | "packed" } | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      await askServerAgain(path.dirname(plainPath)); // "neither form" is not an answer yet
    }
    const plain = await openAndRead(plainPath);
    if (plain) {
      return { bytes: plain.bytes, form: "plain" };
    }
    const packedPath = packedPathFor(plainPath);
    const packed = await openAndRead(packedPath);
    if (packed) {
      return { bytes: decodePacked(packed.bytes, packedPath), form: "packed" };
    }
  }
  return undefined;
}

export type UnpackOutcome = "plain" | "unpacked" | "absent";

/**
 * Puts the plain file back in place of its packed form: decode and check, write beside it, read back and
 * compare, link (never overwrites), then remove the packed one. Call it holding the conversation's lock.
 */
export async function unpackInPlace(plainPath: string, lock: HeldLock): Promise<UnpackOutcome> {
  if (await opensAsFile(plainPath)) {
    return "plain";
  }
  const packedPath = packedPathFor(plainPath);
  const packed = await openAndRead(packedPath);
  if (!packed) {
    return "absent";
  }
  const logical = decodePacked(packed.bytes, packedPath);
  try {
    await publishPlain(plainPath, logical, packed, lock);
    await fs.rm(packedPath, { force: true });
    return "unpacked";
  } catch (error) {
    throw notUnpacked(packedPath, error);
  }
}

/**
 * The original's modification time, or up to 2 µs EARLIER, never later: node sets a time only to about a
 * microsecond, and atrium's cost recording opens every file again whose time moved forward.
 */
export async function setTimeNotLater(file: string, mtimeNs: bigint): Promise<void> {
  for (let earlier = 0n; earlier < 4n; earlier += 1n) {
    // Half a µs up: a double this large is off by up to 0.24 µs, and node cuts off what is below 1 µs.
    const seconds = (Number(mtimeNs / 1000n - earlier) + 0.5) / 1e6;
    await fs.utimes(file, seconds, seconds);
    if ((await fs.stat(file, { bigint: true })).mtimeNs <= mtimeNs) {
      return;
    }
  }
  throw new Error(`the modification time of ${file} cannot be set`);
}

async function publishPlain(
  plainPath: string,
  logical: Buffer,
  packed: OpenedFile,
  lock: HeldLock,
): Promise<void> {
  const temp = uniqueTempPath(plainPath);
  try {
    await writeNewFileSynced(temp, logical);
    if (sha256Hex(await fs.readFile(temp)) !== sha256Hex(logical)) {
      throw new Error("the unpacked file reads back differently");
    }
    await fs.chmod(temp, packed.mode | 0o600);
    await setTimeNotLater(temp, packed.mtimeNs);
    await lock.assertHeld();
    await fs.link(temp, plainPath);
  } finally {
    await fs.rm(temp, { force: true });
  }
  await fsyncDir(path.dirname(plainPath));
}
