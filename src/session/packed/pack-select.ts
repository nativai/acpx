import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { knownTranscriptConfigDirs } from "../../config/subscription-transcript.js";
import { MIN_COMPRESS_BYTES, ZST_SUFFIX } from "../archive/compressed.js";
import { parseAside } from "./aside.js";
import { codexSessionRoots } from "./open-conversation.js";
import { openToRead } from "./own-files.js";
import type { OwnFile } from "./pack-one.js";
import type { CodexOrigin } from "./pack-state.js";

/** Which files the nightly packer may look at (brick 234fb6c8). Reads only. */

const DAY_MS = 86_400_000;
/** Counted from the last change of the file or the last opening, whichever is newer. */
export const IDLE_MS = { claude: 7 * DAY_MS, codex: DAY_MS } as const;

/**
 * Packing holds a conversation in memory several times over: 1.1 GB for one of 250 MB (measured), beside
 * atrium in a pod that has 4 GiB on the smallest box.
 */
const MAX_PACK_BYTES = 128 * 2 ** 20;

export type Harness = keyof typeof IDLE_MS;

export type Candidate = {
  harness: Harness;
  id: string;
  plainPath: string;
  size: number;
  mtimeMs: number;
  origin: CodexOrigin;
  /** The conversations whose session must be closed and idle: its own, and for a Codex sub-agent every
   *  one above it. The last one is what a start locks, because Codex opens sub-agent files by itself. */
  chain: string[];
};

export type Selection = {
  candidates: Candidate[];
  /** Both forms are there: an interrupted packing, or an unpacking that was killed. */
  both: Candidate[];
  /** Temporary files a killed packing or unpacking left behind. */
  leftovers: OwnFile[];
  /** Originals an earlier night set aside, old enough to be compared once more and removed. */
  asides: OwnFile[];
  leftOut: Record<string, number>;
  /** Packed Codex files no list knows yet. */
  newlySeen: Array<{ id: string; path: string; origin: CodexOrigin }>;
};

/** Links, hard links and what lies in a linked folder: never followed (`own-files.ts`). */
export const LINK = "a link, not followed";

type Found = { plain?: Stats; packed: boolean };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CLAUDE_RE = new RegExp(`^(${UUID})\\.jsonl(\\.zst)?$`);
const CLAUDE_ASIDE_RE = new RegExp(`^(${UUID})\\.superseded-.+\\.jsonl$`);
const CODEX_RE = new RegExp(`^rollout-[0-9T-]{19}-(?:(${UUID})_)?(${UUID})\\.jsonl(\\.zst)?$`);
/** Only the packer's and the unpacking's own names (`uniqueTempPath`). */
const LEFTOVER_RE = new RegExp(`^(.+\\.jsonl)(?:\\.zst)?\\.\\d+\\.${UUID}\\.tmp$`);
/** No packing or unpacking of one file takes nearly as long. */
const LEFTOVER_AGE_MS = 60 * 60 * 1000;
/** The next night, also when that one begins a little earlier. */
export const ASIDE_AGE_MS = 20 * 60 * 60 * 1000;

export async function selectConversations(
  now: number,
  known: ReadonlyMap<string, CodexOrigin>,
): Promise<Selection> {
  const selection: Selection = {
    candidates: [],
    both: [],
    leftovers: [],
    asides: [],
    leftOut: {},
    newlySeen: [],
  };
  await selectClaude(now, selection);
  await selectCodex(now, known, selection);
  for (const own of [...selection.asides, ...selection.leftovers]) {
    own.origin = known.get(own.plainPath) ?? {};
  }
  return selection;
}

function leaveOut(selection: Selection, why: string): void {
  selection.leftOut[why] = (selection.leftOut[why] ?? 0) + 1;
}

function sort(candidate: Candidate, found: Found, now: number, selection: Selection): void {
  if (!found.plain?.isFile()) {
    leaveOut(selection, LINK);
  } else if (found.packed) {
    selection.both.push(candidate);
  } else if (candidate.size < MIN_COMPRESS_BYTES) {
    leaveOut(selection, "small");
  } else if (candidate.size > MAX_PACK_BYTES) {
    leaveOut(selection, "too big");
  } else if (now - candidate.mtimeMs < IDLE_MS[candidate.harness]) {
    leaveOut(selection, "young");
  } else {
    selection.candidates.push(candidate);
  }
}

/** True for a file of the packer's own: a temporary one, or an original set aside. */
async function noteOwn(file: string, now: number, selection: Selection): Promise<boolean> {
  const aside = parseAside(file);
  const leftover = LEFTOVER_RE.exec(file);
  if (aside && now - aside.sinceMs >= ASIDE_AGE_MS) {
    const { plainPath } = aside;
    selection.asides.push({ file, plainPath, id: conversationOf(plainPath), origin: {} });
  }
  if (leftover) {
    // ⚠️ `ctime`: these files carry the conversation's own old modification time.
    const info = await fs.lstat(file).catch(() => undefined);
    if (info && now - info.ctimeMs > LEFTOVER_AGE_MS) {
      const plainPath = leftover[1];
      selection.leftovers.push({ file, plainPath, id: conversationOf(plainPath), origin: {} });
    }
  }
  return aside !== undefined || leftover !== null;
}

function conversationOf(plainPath: string): string {
  return codexIds(plainPath).id || path.basename(plainPath, ".jsonl");
}

// ─── Claude ────────────────────────────────────────────────────────────────────────────────────────

/** Every account's folder on the box, registered or not: a copy in any of them is a copy. */
async function claudeConfigDirs(): Promise<string[]> {
  const home = path.join(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx", "subscriptions");
  const dirs = [
    ...knownTranscriptConfigDirs(),
    ...(await names(home)).map((name) => path.join(home, name)),
  ];
  const real = await Promise.all(dirs.map(async (dir) => await fs.realpath(dir).catch(() => dir)));
  return [...new Set(real)];
}

async function selectClaude(now: number, selection: Selection): Promise<void> {
  const copies = new Map<string, Map<string, Found>>();
  for (const configDir of await claudeConfigDirs()) {
    await scanAccount(path.join(configDir, "projects"), copies, now, selection);
  }
  for (const [id, places] of copies) {
    if (places.size > 1) {
      leaveOut(selection, "several copies");
      continue;
    }
    for (const [plainPath, found] of places) {
      if (found.plain) {
        const { size, mtimeMs } = found.plain;
        const file = { plainPath, size, mtimeMs, origin: {}, chain: [id] };
        sort({ harness: "claude", id, ...file }, found, now, selection);
      }
    }
  }
}

async function scanAccount(
  projects: string,
  copies: Map<string, Map<string, Found>>,
  now: number,
  selection: Selection,
): Promise<void> {
  for (const slug of (await isLink(projects)) ? [] : await names(projects)) {
    const dir = path.join(projects, slug);
    if (await isLink(dir)) {
      leaveOut(selection, LINK);
    } else {
      await scanClaudeDir(dir, copies, now, selection);
    }
  }
}

async function isLink(dir: string): Promise<boolean> {
  return (await fs.lstat(dir).catch(() => undefined))?.isSymbolicLink() ?? false;
}

async function scanClaudeDir(
  dir: string,
  copies: Map<string, Map<string, Found>>,
  now: number,
  selection: Selection,
): Promise<void> {
  for (const name of await names(dir)) {
    const file = path.join(dir, name);
    const aside = CLAUDE_ASIDE_RE.exec(name);
    const match = CLAUDE_RE.exec(name);
    if (await noteOwn(file, now, selection)) {
      continue;
    }
    if (aside) {
      placesOf(copies, aside[1]).set(file, { packed: false }); // an older branch of it: a copy too
    } else if (match) {
      await note(placesOf(copies, match[1]), file, match[2] !== undefined);
    }
  }
}

function placesOf(copies: Map<string, Map<string, Found>>, id: string): Map<string, Found> {
  let places = copies.get(id);
  if (!places) {
    places = new Map();
    copies.set(id, places);
  }
  return places;
}

async function note(places: Map<string, Found>, file: string, packed: boolean): Promise<void> {
  const plainPath = packed ? file.slice(0, -ZST_SUFFIX.length) : file;
  const found = places.get(plainPath) ?? { packed: false };
  places.set(plainPath, found);
  if (packed) {
    found.packed = true;
  } else {
    found.plain = await fs.lstat(file).catch(() => undefined);
  }
}

// ─── Codex ─────────────────────────────────────────────────────────────────────────────────────────

async function selectCodex(
  now: number,
  known: ReadonlyMap<string, CodexOrigin>,
  selection: Selection,
): Promise<void> {
  const files = await scanCodex(now, selection);
  const origins = await readOrigins(files, known, selection);
  const builtOn = new Set([...origins.values()].flatMap(({ base }) => (base ? [base] : [])));
  const parents = new Map(
    [...origins].map(([plainPath, { parent }]) => [codexIds(plainPath).id, parent] as const),
  );
  for (const [plainPath, found] of files) {
    const { id, prefix } = codexIds(plainPath);
    const origin = origins.get(plainPath);
    if (!found.plain || !origin) {
      continue;
    }
    if (builtOn.has(id) || builtOn.has(prefix ?? id)) {
      leaveOut(selection, "a fork builds on it");
      continue;
    }
    const { size, mtimeMs } = found.plain;
    const file = { plainPath, size, mtimeMs, origin, chain: chainOf(id, parents) };
    sort({ harness: "codex", id, ...file }, found, now, selection);
  }
}

async function readOrigins(
  files: ReadonlyMap<string, Found>,
  known: ReadonlyMap<string, CodexOrigin>,
  selection: Selection,
): Promise<Map<string, CodexOrigin>> {
  const origins = new Map<string, CodexOrigin>();
  for (const [plainPath, found] of files) {
    const origin = await originOf(plainPath, found, known, selection).catch(() => undefined);
    if (origin) {
      origins.set(plainPath, origin);
    } else {
      leaveOut(selection, "first line unreadable");
    }
  }
  return origins;
}

async function scanCodex(now: number, selection: Selection): Promise<Map<string, Found>> {
  const files = new Map<string, Found>();
  const roots = await Promise.all(
    codexSessionRoots().map(async (root) => await fs.realpath(root).catch(() => root)),
  );
  for (const root of new Set(roots)) {
    for (const name of await names(root, true)) {
      const file = path.join(root, name);
      if (!(await noteOwn(file, now, selection)) && CODEX_RE.test(path.basename(name))) {
        await note(files, file, name.endsWith(ZST_SUFFIX));
      }
    }
  }
  return files;
}

function codexIds(plainPath: string): { id: string; prefix: string | undefined } {
  const match = CODEX_RE.exec(path.basename(plainPath));
  return { id: match?.[2] ?? "", prefix: match?.[1] };
}

function chainOf(id: string, parents: ReadonlyMap<string, string | undefined>): string[] {
  const chain = [id];
  for (let up = parents.get(id); up && !chain.includes(up); up = parents.get(up)) {
    chain.push(up);
  }
  return chain;
}

async function originOf(
  plainPath: string,
  found: Found,
  known: ReadonlyMap<string, CodexOrigin>,
  selection: Selection,
): Promise<CodexOrigin> {
  const noted = known.get(plainPath);
  if (noted) {
    return noted;
  }
  const file = found.plain ? plainPath : `${plainPath}${ZST_SUFFIX}`;
  const origin = parseOrigin(await firstLine(file, !found.plain));
  if (!found.plain) {
    selection.newlySeen.push({ id: codexIds(plainPath).id, path: plainPath, origin });
  }
  return origin;
}

/** Codex's first line: what the conversation continues, and which one started it as a sub-agent. */
function parseOrigin(line: string): CodexOrigin {
  const meta = (JSON.parse(line) as { payload?: Record<string, unknown> }).payload ?? {};
  const history = meta.history_base as { rollout_id?: string; thread_id?: string } | undefined;
  const source = meta.source as
    | { subagent?: { thread_spawn?: { parent_thread_id?: string } } }
    | undefined;
  return {
    base: history?.rollout_id ?? history?.thread_id,
    parent: source?.subagent?.thread_spawn?.parent_thread_id,
  };
}

const MAX_FIRST_LINE_BYTES = 16 * 2 ** 20;

/** Only as much of the file as the first line needs, also of a packed one. */
async function firstLine(file: string, packed: boolean): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let done = false;
  const take = async (source: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of source) {
      const newline = chunk.indexOf(0x0a);
      chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
      bytes += chunk.length;
      done = newline !== -1;
      if (done || bytes > MAX_FIRST_LINE_BYTES) {
        return;
      }
    }
  };
  const input = (await openToRead(file))?.createReadStream();
  if (!input) {
    throw new Error(`${file} is gone`);
  }
  try {
    await (packed ? pipeline(input, zlib.createZstdDecompress(), take) : pipeline(input, take));
  } catch (error) {
    if (!done) {
      throw error;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function names(dir: string, recursive = false): Promise<string[]> {
  try {
    return await fs.readdir(dir, { recursive });
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
}
