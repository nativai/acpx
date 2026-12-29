import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inOwnFolder, openToAppend, readOwnFile, undefinedForForeign } from "./own-files.js";

/**
 * `~/.acpx/conversations-packed/` (brick 234fb6c8): the nightly packer's limit and its lists.
 *
 * `limit.json` is written by a person, after reading the first night's list. Two different switches:
 * - `{"maxGiB": 5, "maxMinutes": 20}`: the limit. `{"maxGiB": 0}`: nothing new is packed, but what earlier
 *   nights began is cleaned up.
 * - `{"off": true}`: nothing at all is touched, for the day somebody does not trust the packer itself.
 *
 * Without the file the small first-night limit holds, every night.
 */
export type PackLimit = { maxBytes: number; maxMinutes: number };

const FIRST_NIGHT: PackLimit = { maxBytes: 500 * 2 ** 20, maxMinutes: 10 };

export function packStateDir(): string {
  return path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "conversations-packed");
}

export function packLockPath(): string {
  return path.join(packStateDir(), "pack.json.lock");
}

/** ⚠️ A limit that cannot be understood throws — the night then packs nothing — and never falls back. */
export async function readPackLimit(): Promise<PackLimit | "off"> {
  const file = path.join(packStateDir(), "limit.json");
  const raw = await readOwnFile(file); // a link: the night fails, and says so
  if (raw === undefined) {
    return FIRST_NIGHT;
  }
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  const limit = isObject(parsed) ? parseLimit(parsed) : undefined;
  if (!limit) {
    throw new Error(
      `${file} needs {"maxGiB": <number>, "maxMinutes": <number>} or {"off": true}; nothing is packed`,
    );
  }
  return limit;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseLimit(limit: Record<string, unknown>): PackLimit | "off" | undefined {
  if (limit.off === true) {
    return "off";
  }
  const { off = false, maxGiB, maxMinutes = FIRST_NIGHT.maxMinutes } = limit;
  const clear = off === false && isAmount(maxGiB) && isAmount(maxMinutes);
  return clear ? { maxBytes: maxGiB * 2 ** 30, maxMinutes } : undefined;
}

function isAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** What a row says happened to one file. Every row is on disk before anything is removed. */
export type PackAction =
  /** Packed form proven and in place; the plain one is set aside. */
  | "packed"
  /** The same, for a file an earlier night was killed over between its two last steps. */
  | "finished"
  /** An old packed form whose every byte the newer plain file still begins with: it goes. */
  | "old-packed-removed"
  /** Both forms, and neither contains the other (or the packed one is damaged): both stay. */
  | "both-kept"
  /** The night after: the conversation holds every byte of the original set aside, so that one goes. */
  | "original-removed"
  /** The original set aside is the plain file again: somebody wrote to it later, or the packed form is damaged. */
  | "put-back"
  /** Somebody wrote by path beside the packed form: both together are the plain file again. */
  | "joined"
  /** The original set aside holds lines nothing else has, and it cannot go back: it stays, a person looks. */
  | "aside-kept"
  | "failed"
  /** A packed Codex file met for the first time: what it builds on, so no night reads it twice. */
  | "seen";

export type PackRow = {
  action: PackAction;
  id: string;
  path: string;
  size?: number;
  sha256?: string;
  packedSize?: number;
  mtimeMs?: number;
  /** Codex only: the conversations this one builds on, and the one that started it. */
  base?: string;
  parent?: string;
  detail?: string;
};

function listsDir(): string {
  return path.join(packStateDir(), "lists");
}

/** The night's list. The file appears with its first row; each row is synced before `add` returns. */
export class PackList {
  readonly file: string;
  private handle: fs.FileHandle | undefined;

  constructor(at: string) {
    this.file = path.join(listsDir(), `${at.replaceAll(":", "-")}.jsonl`);
  }

  async add(row: PackRow): Promise<void> {
    if (!this.handle) {
      await fs.mkdir(listsDir(), { recursive: true, mode: 0o700 });
      const name = path.basename(this.file);
      this.handle = await inOwnFolder(listsDir(), async (at) => await openToAppend(at(name)));
    }
    await this.handle.appendFile(`${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);
    await this.handle.sync();
  }

  async close(): Promise<string | undefined> {
    await this.handle?.close();
    return this.handle ? this.file : undefined;
  }
}

export type CodexOrigin = { base?: string; parent?: string };

/** The newest row that says how this file was when it was packed. Read only when a packed form is damaged. */
export async function findPackedRow(plainPath: string): Promise<PackRow | undefined> {
  const names = await fs.readdir(listsDir()).catch((): string[] => []);
  for (const name of names.toSorted().toReversed()) {
    const row = (await readList(name)).findLast(
      (entry) => entry.path === plainPath && entry.sha256 !== undefined,
    );
    if (row) {
      return row;
    }
  }
  return undefined;
}

/** These rows are written by somebody who read the file's first line: "no base" is then an answer. */
const READ_THE_FILE: ReadonlySet<PackAction> = new Set(["packed", "finished", "seen"]);

/**
 * What earlier nights noted about Codex files, by their plain path. A torn last line is skipped.
 *
 * ⚠️ A ROW THAT DOES NOT NAME A BASE NEVER ERASES ONE. What a conversation builds on never changes, and a
 * forgotten base is packed from under its fork (it was, from the third night on: the row of the removed
 * original did not name it).
 */
export async function readKnownOrigins(): Promise<Map<string, CodexOrigin>> {
  const known = new Map<string, CodexOrigin>();
  const names = await fs.readdir(listsDir()).catch((): string[] => []);
  for (const name of names.toSorted()) {
    for (const row of await readList(name)) {
      if (path.basename(row.path).startsWith("rollout-")) {
        learnOrigin(row, known);
      }
    }
  }
  return known;
}

function learnOrigin(row: PackRow, known: Map<string, CodexOrigin>): void {
  const before = known.get(row.path) ?? {};
  const base = row.base ?? before.base;
  const parent = row.parent ?? before.parent;
  if (base || parent || READ_THE_FILE.has(row.action)) {
    known.set(row.path, { base, parent });
  }
}

/**
 * ⚠️ Every agent can write here: a list that is a link is not read, and a row that is none (no `path`, a
 * base that is no text) is skipped. Neither may end the night.
 */
async function readList(name: string): Promise<PackRow[]> {
  const text = await readOwnFile(path.join(listsDir(), name)).catch(undefinedForForeign);
  return (text?.toString("utf8") ?? "").split("\n").flatMap(parseRow);
}

function parseRow(line: string): PackRow[] {
  try {
    const row: unknown = JSON.parse(line);
    if (!isObject(row) || typeof row.path !== "string") {
      return [];
    }
    const text = (value: unknown): string | undefined =>
      typeof value === "string" ? value : undefined;
    const [base, parent, sha256] = [text(row.base), text(row.parent), text(row.sha256)];
    const size = typeof row.size === "number" ? row.size : undefined;
    return [{ ...(row as PackRow), base, parent, sha256, size }];
  } catch {
    return [];
  }
}
