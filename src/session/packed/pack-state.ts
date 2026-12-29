import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * `~/.acpx/conversations-packed/` (brick 234fb6c8): the nightly packer's limit and its lists.
 *
 * `limit.json` is written by a person, after reading the first night's list:
 * `{"maxGiB": 5, "maxMinutes": 20}`; `{"maxGiB": 0}` switches the packer off. Without the file the small
 * first-night limit holds, every night.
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
export async function readPackLimit(): Promise<PackLimit> {
  const file = path.join(packStateDir(), "limit.json");
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return FIRST_NIGHT;
    }
    throw error;
  }
  const { maxGiB, maxMinutes = FIRST_NIGHT.maxMinutes } = JSON.parse(raw) as {
    maxGiB?: unknown;
    maxMinutes?: unknown;
  };
  if (!isAmount(maxGiB) || !isAmount(maxMinutes)) {
    throw new Error(
      `${file} needs {"maxGiB": <number>, "maxMinutes": <number>}; nothing is packed`,
    );
  }
  return { maxBytes: maxGiB * 2 ** 30, maxMinutes };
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
  /** Somebody wrote to the original after it was set aside: it is the plain file again. */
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
      this.handle = await fs.open(this.file, "a", 0o600);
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
    for (const line of (await fs.readFile(path.join(listsDir(), name), "utf8")).split("\n")) {
      const row = parseRow(line);
      if (row && path.basename(row.path).startsWith("rollout-")) {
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

function parseRow(line: string): PackRow | undefined {
  try {
    return JSON.parse(line) as PackRow;
  } catch {
    return undefined;
  }
}
