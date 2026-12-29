import fs from "node:fs/promises";
import path from "node:path";
import { acpAdapterKind } from "../acp/agent-command.js";
import { knownTranscriptConfigDirs } from "../config/subscription-transcript.js";
import { freeBytesAt } from "../session/archive/compress-sweep.js";
import { ZST_SUFFIX } from "../session/archive/compressed.js";
import { sessionArchiveDirFor } from "../session/archive/paths.js";
import { parseAside } from "../session/packed/aside.js";
import {
  stampConversationOpened,
  withConversationLock,
} from "../session/packed/conversation-lock.js";
import { codexSessionRoots } from "../session/packed/open-conversation.js";
import { settleAside, type OwnFile } from "../session/packed/pack-one.js";
import { PackList } from "../session/packed/pack-state.js";
import {
  isCodexRolloutName,
  packedSizes,
  unpackInPlace,
  type UnpackOutcome,
} from "../session/packed/packed-file.js";
import {
  claudeDirsAStartKnows,
  placesOfConversation,
  readRecordNames,
} from "../session/packed/session-state.js";
import { resolveSessionRecord, sessionBaseDir } from "../session/persistence.js";
import { EXIT_CODES } from "../types.js";

/**
 * `acpx transcripts unpack` (brick 234fb6c8, CONTRACT.md 3): the way back from packing, for one session
 * or for the whole box. Its sibling that only reads is `transcripts-cat.ts`.
 */

const PACKED_SUFFIX = `.jsonl${ZST_SUFFIX}`;

function fail(code: number, message: string): number {
  process.stderr.write(`acpx transcripts unpack: ${message}\n`);
  return code;
}

type PackedFile = { id: string; plainPath: string; packedPath: string };
type Work = { packed: PackedFile[]; asides: OwnFile[] };
type UnpackRow = {
  path: string;
  /** `gone`: the packed file went away meanwhile — somebody opened that session. No failure. */
  status:
    | "unpacked"
    | "already-plain"
    | "gone"
    | "failed"
    /** The original a night had set aside: gone, because the plain file holds every line — or kept, why. */
    | "original-removed"
    | "original-kept";
  error?: string;
};

export async function unpackConversations(params: {
  sessionId: string | undefined;
  all: boolean;
  json: boolean;
  /** A SEAM, NOT API: the free bytes of the volume a path lies on. */
  freeBytes?: (dir: string) => Promise<number>;
  /** A SEAM, NOT API: where the rows go. */
  print?: (text: string) => void;
}): Promise<number> {
  const print = params.print ?? ((text: string) => void process.stdout.write(text));
  const printRow = (row: UnpackRow) =>
    print(params.json ? `${JSON.stringify(row)}\n` : rowText(row));
  if (params.all === (params.sessionId !== undefined)) {
    return fail(EXIT_CODES.USAGE, "name one session id, or pass --all");
  }
  const everything = await listPacked();
  const ids =
    params.sessionId === undefined ? undefined : await conversationIdsOf(params.sessionId);
  const mine = ({ id }: { id: string }): boolean => ids?.has(id) ?? true;
  const work = { packed: everything.packed.filter(mine), asides: everything.asides.filter(mine) };
  if (ids && work.packed.length + work.asides.length === 0) {
    return fail(
      EXIT_CODES.NO_SESSION,
      `no packed conversation of ${params.sessionId} on this box (already plain, or unknown)`,
    );
  }
  return (
    (await noRoomFor(work, params.freeBytes)) ??
    (await unpackEach(work, ids !== undefined, printRow))
  );
}

/** What must still be free afterwards; it also covers the moment when one file lies there in both forms. */
const RESERVE_BYTES = 2 ** 30;

/**
 * Before the first file: do all of them fit? Judged by the sizes the packed files state themselves. A
 * damaged one counts as nothing here; unpacking it fails by name. An original of the last night, still set
 * aside, takes the room its plain file will need and goes right after it: it counts against the growth.
 */
async function noRoomFor(
  { packed, asides }: Work,
  freeBytes: (dir: string) => Promise<number> = freeBytesAt,
): Promise<number | undefined> {
  if (packed.length === 0) {
    return undefined;
  }
  let growth = 0;
  for (const file of packed) {
    // An entry that cannot be read (gone meanwhile, a dangling link, a folder) must not stop the others:
    // it counts as nothing here, and its own row says what it was.
    const sizes = await packedSizes(file.packedPath).catch(() => ({ packed: 0, plain: 0 }));
    const original = await sizeOfOriginal(file.plainPath, sizes.plain, asides);
    growth += Math.max(0, sizes.plain - sizes.packed) - original;
  }
  const missing = growth + RESERVE_BYTES - (await freeBytes(path.dirname(packed[0].packedPath)));
  if (missing <= 0) {
    return undefined;
  }
  return fail(
    EXIT_CODES.ERROR,
    `not enough room: ${packed.length} file(s) need ${gib(growth)} more, and ${gib(RESERVE_BYTES)} must stay ` +
      `free; ${gib(missing)} are missing. Nothing was changed`,
  );
}

const gib = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(2)} GiB`;

/** Only one of exactly the plain size is sure to go: a longer one holds late lines and may stay. */
async function sizeOfOriginal(
  plainPath: string,
  plain: number,
  asides: OwnFile[],
): Promise<number> {
  let bytes = 0;
  for (const own of asides.filter((aside) => aside.plainPath === plainPath)) {
    const info = await fs.stat(own.file).catch(() => undefined);
    bytes += info?.size === plain ? plain : 0;
  }
  return bytes;
}

async function unpackEach(
  { packed, asides }: Work,
  stamp: boolean,
  printRow: (row: UnpackRow) => void,
): Promise<number> {
  let failed = 0;
  let done = 0;
  const count = (row: UnpackRow): void => {
    done += 1;
    failed += row.status === "failed" ? 1 : 0;
    printRow(row);
  };
  for (const file of packed) {
    count(await unpackOne(file, stamp));
    for (const own of asides.filter((aside) => aside.plainPath === file.plainPath)) {
      count(await settleOriginal(own));
    }
  }
  const beside = new Set(packed.map(({ plainPath }) => plainPath));
  for (const own of asides.filter((aside) => !beside.has(aside.plainPath))) {
    count(await settleOriginal(own)); // reopened since the night: plain already
  }
  process.stderr.write(`acpx transcripts unpack: ${done - failed} done, ${failed} failed\n`);
  return failed > 0 ? EXIT_CODES.ERROR : EXIT_CODES.SUCCESS;
}

/** The way back leaves no conversation on the disk twice: its original goes when the plain file holds it. */
async function settleOriginal(own: OwnFile): Promise<UnpackRow> {
  const list = new PackList(new Date().toISOString());
  try {
    const places = async (): Promise<string[]> => {
      const hotDir = sessionBaseDir();
      const folders = { hotDir, archiveDir: sessionArchiveDirFor(hotDir) };
      const records = await readRecordNames(folders, new Set([own.id]));
      const claudeDirs = await claudeDirsAStartKnows();
      return await placesOfConversation(own.id, own.plainPath, { folders, records, claudeDirs });
    };
    const outcome = await settleAside(own, { places, list, plainOnly: true });
    if (outcome.status === "removed") {
      return { path: own.file, status: "original-removed" };
    }
    return outcome.why === "settled meanwhile"
      ? { path: own.file, status: "gone" } // it was put back in place of a damaged packed form
      : { path: own.file, status: "original-kept", error: outcome.why };
  } catch (error) {
    return { path: own.file, status: "failed", error: (error as Error).message };
  } finally {
    await list.close();
  }
}

function rowText(row: UnpackRow): string {
  return `${row.status} ${row.path}${row.error ? `: ${row.error}` : ""}\n`;
}

/** One failure does not stop the rest: each file stands alone, and its packed form is untouched. */
async function unpackOne(file: PackedFile, stamp: boolean): Promise<UnpackRow> {
  try {
    const outcome = await withConversationLock(file.id, async (lock) => {
      if (stamp) {
        await stampConversationOpened(file.id); // else the next night packs it again
      }
      return await unpackInPlace(file.plainPath, lock);
    });
    return { path: file.plainPath, ...(await rowFor(outcome, file)) };
  } catch (error) {
    return { path: file.plainPath, status: "failed", error: (error as Error).message };
  }
}

async function rowFor(outcome: UnpackOutcome, file: PackedFile): Promise<Omit<UnpackRow, "path">> {
  if (outcome !== "plain" && outcome !== "absent") {
    return { status: "unpacked" };
  }
  const entry = await fs.lstat(file.packedPath).catch(() => undefined);
  if (!entry) {
    return { status: "gone" };
  }
  return outcome === "plain"
    ? { status: "already-plain" }
    : { status: "failed", error: `${file.packedPath} is a link to nothing` };
}

/** The id as given, and the harness's own id when acpx has a record of that session. */
async function conversationIdsOf(sessionId: string): Promise<Set<string>> {
  const id = /[?&]session=([^&#]+)/.exec(sessionId)?.[1] ?? sessionId;
  const ids = new Set([id]);
  try {
    const record = await resolveSessionRecord(id);
    if (acpAdapterKind(record.agentCommand) !== undefined && record.acpSessionId) {
      ids.add(record.acpSessionId);
    }
  } catch {
    // no record here (archived, or a bare conversation id): the id itself is looked for
  }
  return ids;
}

async function listPacked(): Promise<Work> {
  const work: Work = { packed: [], asides: [] };
  for (const configDir of knownTranscriptConfigDirs()) {
    const projects = path.join(configDir, "projects");
    for (const slug of await readdirOrEmpty(projects)) {
      const dir = path.join(projects, slug);
      for (const name of await readdirOrEmpty(dir)) {
        note(path.join(dir, name), work);
      }
    }
  }
  for (const root of codexSessionRoots()) {
    for (const name of await readdirOrEmpty(root, true)) {
      if (isCodexRolloutName(path.basename(name))) {
        note(path.join(root, name), work);
      }
    }
  }
  return work;
}

function note(file: string, work: Work): void {
  const aside = parseAside(file);
  if (aside) {
    const { plainPath } = aside;
    work.asides.push({ file, plainPath, id: idOf(plainPath), origin: {} });
  } else if (file.endsWith(PACKED_SUFFIX)) {
    const plainPath = file.slice(0, -ZST_SUFFIX.length);
    work.packed.push({ id: idOf(plainPath), plainPath, packedPath: file });
  }
}

/** Claude: `<id>.jsonl`; Codex: `rollout-<time>-[<id>_]<id>.jsonl`. */
function idOf(plainPath: string): string {
  const name = path.basename(plainPath, ".jsonl");
  return isCodexRolloutName(name) ? name.slice(-36) : name;
}

async function readdirOrEmpty(dir: string, recursive = false): Promise<string[]> {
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
