import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fsyncDir, sha256Hex, ZST_SUFFIX } from "../archive/compressed.js";
import { inOwnFolder, linkOwnFile, readOwnFile, undefinedForForeign } from "./own-files.js";
import { findPackedRow } from "./pack-state.js";

/** Originals on their way out (brick 234fb6c8): `<conversation>.jsonl.<ms>.<uuid>.aside`, for one night. */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ASIDE_RE = new RegExp(`^(.+\\.jsonl)\\.(\\d+)\\.${UUID}\\.aside$`);

export function asidePathFor(plainPath: string): string {
  return `${plainPath}.${Date.now()}.${randomUUID()}.aside`;
}

export function parseAside(file: string): { plainPath: string; sinceMs: number } | undefined {
  const match = ASIDE_RE.exec(file);
  return match ? { plainPath: match[1], sinceMs: Number(match[2]) } : undefined;
}

/**
 * The original becomes the plain file again; the packed form, which it holds in full (or which is
 * damaged), goes. Link, never rename: if a writer made a new file at that path meanwhile, false, and
 * nothing is changed. An aside that was exchanged for a link is refused (`NotOwnFileError`): the packed
 * form may be the last one, and stays.
 */
export async function putBack(aside: string, plainPath: string): Promise<boolean> {
  const name = path.basename(plainPath);
  const asideName = path.basename(aside);
  return await inOwnFolder(path.dirname(plainPath), async (at) => {
    try {
      await linkOwnFile(at(asideName), at(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw error;
    }
    await fs.unlink(at(asideName));
    await fs.rm(at(`${name}${ZST_SUFFIX}`), { force: true });
    await fsyncDir(at("."));
    return true;
  });
}

/**
 * Is this the file that was packed, by the size and sha256 on the night's list? `grown`: that file, and
 * more written to it since.
 */
export async function compareWithList(
  original: Buffer,
  plainPath: string,
): Promise<"same" | "grown" | "unknown"> {
  const row = await findPackedRow(plainPath);
  if (
    row?.size === undefined ||
    original.length < row.size ||
    sha256Hex(original.subarray(0, row.size)) !== row.sha256
  ) {
    return "unknown";
  }
  return original.length === row.size ? "same" : "grown";
}

/**
 * The packed form is damaged and nothing else is there: put the original back, if it is still set aside
 * and proven whole. Call it holding the conversation's lock.
 */
export async function restoreOriginal(plainPath: string): Promise<boolean> {
  const dir = path.dirname(plainPath);
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    if (parseAside(file)?.plainPath !== plainPath) {
      continue;
    }
    const original = await readOwnFile(file).catch(undefinedForForeign);
    if (original && (await compareWithList(original, plainPath)) !== "unknown") {
      return await putBack(file, plainPath);
    }
  }
  return false;
}
