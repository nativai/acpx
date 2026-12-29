import fs from "node:fs/promises";
import path from "node:path";
import { acpAdapterKind } from "../acp/agent-command.js";
import { knownTranscriptConfigDirs } from "../config/subscription-transcript.js";
import { freeBytesAt } from "../session/archive/compress-sweep.js";
import { ZST_SUFFIX } from "../session/archive/compressed.js";
import {
  stampConversationOpened,
  withConversationLock,
} from "../session/packed/conversation-lock.js";
import { codexSessionRoots } from "../session/packed/open-conversation.js";
import {
  isCodexRolloutName,
  packedGrowth,
  unpackInPlace,
  type UnpackOutcome,
} from "../session/packed/packed-file.js";
import { resolveSessionRecord } from "../session/persistence.js";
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

type PackedFile = { conversationId: string; plainPath: string; packedPath: string };
type UnpackRow = {
  path: string;
  /** `gone`: the packed file went away meanwhile — somebody opened that session. No failure. */
  status: "unpacked" | "already-plain" | "gone" | "failed";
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
  const packed = await listPacked();
  if (params.sessionId === undefined) {
    return (
      (await noRoomFor(packed, params.freeBytes)) ?? (await unpackEach(packed, false, printRow))
    );
  }
  const ids = await conversationIdsOf(params.sessionId);
  const own = packed.filter((file) => ids.has(file.conversationId));
  if (own.length === 0) {
    return fail(
      EXIT_CODES.NO_SESSION,
      `no packed conversation of ${params.sessionId} on this box (already plain, or unknown)`,
    );
  }
  return (await noRoomFor(own, params.freeBytes)) ?? (await unpackEach(own, true, printRow));
}

/** What must still be free afterwards; it also covers the moment when one file lies there in both forms. */
const RESERVE_BYTES = 2 ** 30;

/**
 * Before the first file: do all of them fit? Judged by the sizes the packed files state themselves. A
 * damaged one counts as nothing here; unpacking it fails by name.
 */
async function noRoomFor(
  files: PackedFile[],
  freeBytes: (dir: string) => Promise<number> = freeBytesAt,
): Promise<number | undefined> {
  if (files.length === 0) {
    return undefined;
  }
  let growth = 0;
  for (const file of files) {
    // An entry that cannot be read (gone meanwhile, a dangling link, a folder) must not stop the others:
    // it counts as nothing here, and its own row says what it was.
    growth += await packedGrowth(file.packedPath).catch(() => 0);
  }
  const missing = growth + RESERVE_BYTES - (await freeBytes(path.dirname(files[0].packedPath)));
  if (missing <= 0) {
    return undefined;
  }
  return fail(
    EXIT_CODES.ERROR,
    `not enough room: ${files.length} file(s) need ${gib(growth)} more, and ${gib(RESERVE_BYTES)} must stay ` +
      `free; ${gib(missing)} are missing. Nothing was changed`,
  );
}

const gib = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(2)} GiB`;

async function unpackEach(
  files: PackedFile[],
  stamp: boolean,
  printRow: (row: UnpackRow) => void,
): Promise<number> {
  let failed = 0;
  for (const file of files) {
    const row = await unpackOne(file, stamp);
    failed += row.status === "failed" ? 1 : 0;
    printRow(row);
  }
  process.stderr.write(
    `acpx transcripts unpack: ${files.length - failed} done, ${failed} failed\n`,
  );
  return failed > 0 ? EXIT_CODES.ERROR : EXIT_CODES.SUCCESS;
}

function rowText(row: UnpackRow): string {
  return `${row.status} ${row.path}${row.error ? `: ${row.error}` : ""}\n`;
}

/** One failure does not stop the rest: each file stands alone, and its packed form is untouched. */
async function unpackOne(file: PackedFile, stamp: boolean): Promise<UnpackRow> {
  try {
    const outcome = await withConversationLock(file.conversationId, async (lock) => {
      if (stamp) {
        await stampConversationOpened(file.conversationId); // else the next night packs it again
      }
      return await unpackInPlace(file.plainPath, lock);
    });
    return { path: file.plainPath, ...(await rowFor(outcome, file)) };
  } catch (error) {
    return { path: file.plainPath, status: "failed", error: (error as Error).message };
  }
}

async function rowFor(outcome: UnpackOutcome, file: PackedFile): Promise<Omit<UnpackRow, "path">> {
  if (outcome === "unpacked" || outcome === "joined") {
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

async function listPacked(): Promise<PackedFile[]> {
  return [...(await listPackedClaude()), ...(await listPackedCodex())];
}

async function listPackedClaude(): Promise<PackedFile[]> {
  const found: PackedFile[] = [];
  for (const configDir of knownTranscriptConfigDirs()) {
    const projects = path.join(configDir, "projects");
    for (const slug of await readdirOrEmpty(projects)) {
      const dir = path.join(projects, slug);
      for (const name of (await readdirOrEmpty(dir)).filter((n) => n.endsWith(PACKED_SUFFIX))) {
        found.push(packedFile(name.slice(0, -PACKED_SUFFIX.length), path.join(dir, name)));
      }
    }
  }
  return found;
}

async function listPackedCodex(): Promise<PackedFile[]> {
  const found: PackedFile[] = [];
  for (const root of codexSessionRoots()) {
    for (const name of await readdirOrEmpty(root, true)) {
      const base = path.basename(name);
      if (isCodexRolloutName(base) && base.endsWith(PACKED_SUFFIX)) {
        const id = base.slice(0, -PACKED_SUFFIX.length).slice(-36); // `rollout-<time>-[<id>_]<id>`
        found.push(packedFile(id, path.join(root, name)));
      }
    }
  }
  return found;
}

function packedFile(conversationId: string, packedPath: string): PackedFile {
  return { conversationId, packedPath, plainPath: packedPath.slice(0, -ZST_SUFFIX.length) };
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
