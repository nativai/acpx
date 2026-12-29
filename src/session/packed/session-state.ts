import fs from "node:fs/promises";
import path from "node:path";
import { queueLockFilePath } from "../../cli/queue/paths.js";
import {
  knownTranscriptConfigDirs,
  legacyTranscriptCwdHash,
  transcriptCwdHash,
} from "../../config/subscription-transcript.js";
import { deliveryBlockIn } from "../archive/delivery-file.js";
import { isSessionRecordFileName } from "../persistence/session-dir-files.js";
import { conversationOpenedAtMs } from "./conversation-lock.js";
import { IDLE_MS, type Candidate } from "./pack-select.js";
import { opensAsFile } from "./packed-file.js";

/** May a conversation be packed now (brick 234fb6c8, CONTRACT.md 6)? */

export type SessionFolders = { hotDir: string; archiveDir: string };

/** Conversation id → the names of the record files that carry it, in the hot folder or the archive. */
export type RecordNames = ReadonlyMap<string, readonly string[]>;

const RECORD_HEAD_BYTES = 16 * 1024;
const READERS = 8;
const ACP_SESSION_ID_RE = /"acp_session_id"\s*:\s*"([^"]+)"/;

/** One pass over the heads of all records: the archive's index does not hold the harness's id. */
export async function readRecordNames(
  folders: SessionFolders,
  wanted: ReadonlySet<string>,
): Promise<RecordNames> {
  const found = new Map<string, string[]>();
  for (const dir of [folders.hotDir, folders.archiveDir]) {
    const files = (await fs.readdir(dir).catch((): string[] => [])).filter(isSessionRecordFileName);
    const read = async (): Promise<void> => {
      for (let name = files.pop(); name !== undefined; name = files.pop()) {
        const id = await conversationIdOf(path.join(dir, name));
        if (id !== undefined && wanted.has(id)) {
          found.set(id, [...new Set([...(found.get(id) ?? []), name])]);
        }
      }
    };
    await Promise.all(Array.from({ length: READERS }, read));
  }
  return found;
}

async function conversationIdOf(file: string): Promise<string | undefined> {
  try {
    const handle = await fs.open(file, "r");
    try {
      const head = Buffer.alloc(RECORD_HEAD_BYTES);
      const { bytesRead } = await handle.read(head, 0, RECORD_HEAD_BYTES, 0);
      const inHead = ACP_SESSION_ID_RE.exec(head.toString("utf8", 0, bytesRead))?.[1];
      return inHead ?? ACP_SESSION_ID_RE.exec(await handle.readFile("utf8"))?.[1];
    } finally {
      await handle.close();
    }
  } catch {
    return undefined; // moved meanwhile: this conversation then counts as one without a session
  }
}

export type StateDeps = {
  folders: SessionFolders;
  records: RecordNames;
  /** Real paths of the accounts' folders in which a start looks for a Claude conversation. */
  claudeDirs: ReadonlySet<string>;
  now: () => number;
  /** When this run last asked about a conversation (`performance.now()`); see `askAfresh`. */
  asked: Map<string, number>;
};

const NFS_ABSENCE_CACHE_MS = 1_500;

/**
 * ⚠️ On the shared NFS volume "no such file" is remembered by this machine for up to a second (`acdirmin=1`).
 * Asked twice in a row about one session — a Codex session with several sub-agents — the second answer could
 * miss the lease or stamp of a start in between. So the second question waits the first one out.
 */
async function askAfresh(id: string, deps: StateDeps): Promise<void> {
  const last = deps.asked.get(id);
  if (last !== undefined) {
    const wait = last + NFS_ABSENCE_CACHE_MS - performance.now();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, wait)));
  }
  deps.asked.set(id, performance.now());
}

export async function claudeDirsAStartKnows(): Promise<ReadonlySet<string>> {
  const dirs = knownTranscriptConfigDirs();
  return new Set(
    await Promise.all(dirs.map(async (dir) => await fs.realpath(dir).catch(() => dir))),
  );
}

/**
 * Why this conversation must be left alone now; undefined when it may be packed. ⚠️ Every answer is read
 * fresh, HOLDING THE CONVERSATION'S LOCK: a start takes its lease or leaves its stamp before it asks for
 * that lock, so whichever comes first, the other one sees it.
 */
export async function whyNotNow(
  candidate: Candidate,
  mtimeMs: number,
  deps: StateDeps,
): Promise<string | undefined> {
  let lastUsed = mtimeMs;
  let sessions: SessionNow[] = [];
  for (const id of candidate.chain) {
    await askAfresh(id, deps);
    const names = deps.records.get(id) ?? [];
    sessions = await Promise.all(names.map(async (name) => await readSession(name, deps.folders)));
    const blocked = sessions.find((session) => session.blocked !== undefined);
    if (blocked) {
      return blocked.blocked;
    }
    lastUsed = Math.max(lastUsed, (await conversationOpenedAtMs(id)) ?? 0);
  }
  if (sessions.length === 0) {
    return "no session known"; // of the conversation itself, or of the one that started it
  }
  if (deps.now() - lastUsed < IDLE_MS[candidate.harness]) {
    return "opened lately";
  }
  return startFinds(candidate, sessions, deps.claudeDirs)
    ? undefined
    : "in a folder no start looks in";
}

type SessionNow = { blocked?: string; cwd: string };

async function readSession(name: string, folders: SessionFolders): Promise<SessionNow> {
  const hot = await readRecord(path.join(folders.hotDir, name));
  const record = hot ?? (await readRecord(path.join(folders.archiveDir, name)));
  const cwd = typeof record?.cwd === "string" ? record.cwd : "";
  if (!record) {
    return { blocked: "record gone", cwd };
  }
  return { blocked: await whyInUse(name.slice(0, -".json".length), hot, folders), cwd };
}

/** An archived session has no hot record: it is closed, and no message can wait for it. */
async function whyInUse(
  safeId: string,
  hot: RecordNow | undefined,
  folders: SessionFolders,
): Promise<string | undefined> {
  if (hot && hot.closed !== true) {
    return "session open";
  }
  if (await opensAsFile(queueLockFilePath(decodeURIComponent(safeId)))) {
    return "lease";
  }
  return hot && (await deliveryBlockIn(folders.hotDir, safeId)) !== undefined
    ? "waiting message"
    : undefined;
}

type RecordNow = { closed?: unknown; cwd?: unknown };

/** Undefined only when the file is not there; one that cannot be understood reads as an open session. */
async function readRecord(file: string): Promise<RecordNow | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(raw) as RecordNow;
  } catch {
    return { closed: false };
  }
}

/**
 * Claude only: `<account>/projects/<folder of the session>/<id>.jsonl`. Anywhere else no start would find
 * the packed file and put it back.
 */
function startFinds(
  { harness, plainPath }: Candidate,
  sessions: SessionNow[],
  claudeDirs: ReadonlySet<string>,
): boolean {
  if (harness !== "claude") {
    return true;
  }
  const slugDir = path.dirname(plainPath);
  const slug = path.basename(slugDir);
  return (
    claudeDirs.has(path.dirname(path.dirname(slugDir))) &&
    sessions.some(
      ({ cwd }) => slug === transcriptCwdHash(cwd) || slug === legacyTranscriptCwdHash(cwd),
    )
  );
}
