import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConversationNotOpenedError } from "../../errors.js";
import { sha256Hex } from "../archive/compressed.js";
import { compressionStagingDir, sessionArchiveDirFor } from "../archive/paths.js";

/**
 * THE ONE PLACE WHERE THIS FOLDER OPENS FILES (brick 234fb6c8).
 *
 * Every agent of the box can write where conversations, notes and lists lie, and `unpack` and the nightly
 * packer run on the CONTROL POD, which sees files no agent sees. A link put in the place of a file would
 * make the control pod read such a file into an agent's folder, or write over it. So: no link is followed,
 * only a regular file is opened, never one that a linked folder leads to, and never one with a second name
 * that is not acpx's own doing (a hard link).
 *
 * What changes something in a folder goes through `inOwnFolder`: the folder is opened once, checked, and
 * then used by its open handle, so that exchanging it for a link in the middle changes nothing.
 *
 * ⚠️ DO NOT CALL `fs.open`, `readFile`, `writeFile`, `appendFile`, `stat`, `chmod`, `utimes` or
 * `createReadStream` ON A PATH ANYWHERE ELSE IN HERE. `lstat` and `readdir` give no
 * content away; `link`, `rename` and `rm` belong into `inOwnFolder`. `test/packed-links.test.ts` reads the source and names a new one.
 */
export class NotOwnFileError extends ConversationNotOpenedError {
  constructor(
    readonly file: string,
    readonly what: string,
  ) {
    super(
      "PACKED_CONVERSATION_NOT_UNPACKED",
      `${file} ${what}. acpx follows no link here: nothing was read and nothing was changed. Put the ` +
        `file itself in its place`,
    );
  }
}

const {
  O_RDONLY,
  O_WRONLY,
  O_RDWR,
  O_CREAT,
  O_EXCL,
  O_APPEND,
  O_DIRECTORY,
  O_NOFOLLOW,
  O_NONBLOCK,
} = constants;

/** This machine may remember a file's number of names for a second (NFS, `acregmax=1`). */
const REMEMBERED_NAMES_MS = 1_200;

/** Undefined when nothing is there; a link, a folder, a pipe, a file in a linked folder: `NotOwnFileError`. */
async function openOwn(
  file: string,
  flags: number,
  mode?: number,
): Promise<fs.FileHandle | undefined> {
  const opened = await openOnce(file, flags, mode);
  if (opened !== "second name") {
    return opened;
  }
  // acpx itself gives a file two names for a moment, and another machine may just have removed one.
  await new Promise((resolve) => setTimeout(resolve, REMEMBERED_NAMES_MS));
  const again = await openOnce(file, flags, mode);
  if (again === "second name") {
    throw new NotOwnFileError(file, "has a second name elsewhere (a hard link)");
  }
  return again;
}

async function openOnce(
  file: string,
  flags: number,
  mode?: number,
): Promise<fs.FileHandle | "second name" | undefined> {
  let handle: fs.FileHandle;
  try {
    // O_NONBLOCK: a pipe in the place of a file must not hold the control pod for ever.
    handle = await fs.open(file, flags | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") {
      return undefined;
    }
    if (code === "ELOOP" || code === "ENXIO" || code === "EISDIR") {
      throw new NotOwnFileError(file, "is a link or no regular file");
    }
    throw error;
  }
  let own = false;
  try {
    own = await isOwn(handle, file);
    return own ? handle : "second name";
  } finally {
    if (!own) {
      await handle.close();
    }
  }
}

/** False for a file with a second name that is not acpx's own doing. */
async function isOwn(handle: fs.FileHandle, file: string): Promise<boolean> {
  const info = await handle.stat({ bigint: true });
  if (!info.isFile()) {
    throw new NotOwnFileError(file, "is a link or no regular file");
  }
  await assertOwnFolder(handle, path.dirname(file), file);
  return info.nlink <= 1n || (await hasOnlyOwnNames(file, info));
}

/**
 * Asked about what IS open, so nobody can change the answer between the question and the use. `handle` is
 * the folder itself or a file in it.
 */
async function assertOwnFolder(handle: fs.FileHandle, dir: string, name: string): Promise<void> {
  if (dir.startsWith(OPEN_FOLDERS)) {
    return; // `inOwnFolder` has checked it
  }
  const isFolder = (await handle.stat()).isDirectory();
  const real = await fs.readlink(`${OPEN_FOLDERS}${handle.fd}`).catch(() => undefined);
  const realDir = real === undefined || isFolder ? real : path.dirname(real);
  if (realDir !== undefined && !(await ownFolders(dir)).includes(realDir)) {
    throw new NotOwnFileError(name, `lies behind a linked folder (${realDir})`);
  }
}

const OPEN_FOLDERS = "/proc/self/fd/";
/** A folder that `inOwnFolder` holds open, as its `at(".")` names it. */
const HELD_FOLDER = /^\/proc\/self\/fd\/\d+$/;

const stateDir = (): string => path.resolve(process.env.ACPX_STATE_HOME || os.homedir(), ".acpx");

const realOf = async (file: string): Promise<string | undefined> =>
  await fs.realpath(file).catch(() => undefined);

/** `target` under its own name, in the real folder above it. */
const inRealParent = async (target: string): Promise<string> =>
  path.join((await realOf(path.dirname(target))) ?? "", path.basename(target));

/**
 * Where this folder may really lie: in its account's real folder, under exactly the names it is asked by.
 *
 * ⚠️ NOT "THE REAL PATH ENDS WITH THE SAME NAMES": `/elsewhere/projects/-workspace` does, too.
 *
 * One link below an account is by design: a pool pod's `~/.codex/sessions` leads to the box's shared store
 * (`codex-pool-home.ts`; so on four of five boxes). Refusing it would end every reopening of Codex there.
 */
async function ownFolders(dir: string): Promise<string[]> {
  const given = path.resolve(dir);
  const parts = given.split(path.sep);
  // The archive of sessions, and every folder in it: itself, in the real folder beside the hot one.
  const archive = archiveOf(given);
  if (archive !== undefined) {
    return [path.join(await inRealParent(archive), path.relative(archive, given))];
  }
  const top = Math.max(
    ...["projects", "sessions", "conversations-packed"].map((name) => parts.lastIndexOf(name)),
  );
  if (top === -1) {
    return [await inRealParent(given)];
  }
  const below = parts.slice(top);
  const account = await accountFolder(parts.slice(0, top).join(path.sep) || path.sep);
  const folders = account === undefined ? [] : [path.join(account, ...below)];
  const state = await realOf(stateDir());
  if (below[0] === "sessions" && state !== undefined) {
    folders.push(path.join(state, "codex", ...below));
  }
  return folders;
}

/** The archive folder `dir` is or lies in, by name; undefined for every other folder. */
function archiveOf(dir: string): string | undefined {
  const set = process.env.ACPX_SESSIONS_ARCHIVE_DIR?.trim();
  const override = set ? path.resolve(set) : undefined;
  if (override !== undefined && (dir === override || dir.startsWith(override + path.sep))) {
    return override;
  }
  const parts = dir.split(path.sep);
  const at = parts.lastIndexOf("sessions-archive");
  return at === -1 ? undefined : parts.slice(0, at + 1).join(path.sep);
}

/**
 * The account's real folder. A link is an account only when it leads into the box's own place for accounts;
 * anywhere else (`~/.claude`, a folder of its own in the registry) the folder must be itself.
 */
async function accountFolder(account: string): Promise<string | undefined> {
  const [real, state] = [await realOf(account), await realOf(stateDir())];
  if (real === undefined || account === stateDir()) {
    return real;
  }
  if (state !== undefined && real.startsWith(path.join(state, "subscriptions") + path.sep)) {
    return real;
  }
  const itself = path.join((await realOf(path.dirname(account))) ?? "", path.basename(account));
  const leadsOut = account.startsWith(path.join(stateDir(), "subscriptions") + path.sep);
  return real === itself && !leadsOut ? real : undefined;
}

/**
 * acpx publishes by `link` and then removes the first name; killed in between, a conversation keeps two:
 * its own, and a temporary one or an `.aside` beside it. Every other second name is somebody else's.
 */
async function hasOnlyOwnNames(file: string, info: BigIntStats): Promise<boolean> {
  const conversation = /^(.+?\.jsonl)/.exec(path.basename(file))?.[1];
  const names =
    conversation === undefined
      ? await sessionNames(file)
      : await namesStartingWith(path.dirname(file), conversation);
  let own = 0n;
  for (const name of names) {
    const other = await fs.lstat(name, { bigint: true }).catch(() => undefined);
    own += other?.ino === info.ino && other.dev === info.dev ? 1n : 0n;
  }
  return own >= info.nlink;
}

async function namesStartingWith(dir: string, start: string): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => []);
  return names.filter((name) => name.startsWith(start)).map((name) => path.join(dir, name));
}

/**
 * The names acpx itself gives a file of a session: the same name in the hot folder and in the archive (a
 * put-back killed between `link` and `unlink`), and a staging file of the archive (a compression or
 * decompression killed there). None for a file elsewhere.
 */
async function sessionNames(file: string): Promise<string[]> {
  const dir = (await realOf(path.dirname(file))) ?? path.dirname(file);
  const archive =
    archiveOf(dir) ?? (path.basename(dir) === "sessions" ? sessionArchiveDirFor(dir) : "");
  if (archive === "") {
    return [];
  }
  const hot = archive === dir ? archive.replace(/-archive$/, "") : dir;
  const name = path.basename(file);
  const staged = `${name.replace(/\.zst$/, "")}.`;
  return [
    ...new Set([path.join(hot, name), path.join(archive, name)]),
    ...(await namesStartingWith(compressionStagingDir(archive), staged)),
  ];
}

/**
 * Runs `action` in a folder that is open, real and checked. `at(name)` is a path through the open folder:
 * whoever exchanges the folder meanwhile exchanges nothing for us.
 */
export async function inOwnFolder<T>(
  dir: string,
  action: (at: (name: string) => string) => Promise<T>,
): Promise<T> {
  // Held and checked by a call around this one (`commitStagedPlain` gets paths through it): opened again, the
  // handle's own link would be refused.
  return HELD_FOLDER.test(dir)
    ? await action((name) => path.join(dir, name))
    : await inOpenedFolder(dir, action);
}

async function inOpenedFolder<T>(
  dir: string,
  action: (at: (name: string) => string) => Promise<T>,
): Promise<T> {
  let folder: fs.FileHandle;
  try {
    folder = await fs.open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw code === "ELOOP" || code === "ENOTDIR"
      ? new NotOwnFileError(dir, "is a link or no folder")
      : error;
  }
  const open = `${OPEN_FOLDERS}${folder.fd}`;
  try {
    await assertOwnFolder(folder, dir, dir);
    const base = (await fs.lstat(open).catch(() => undefined)) ? open : dir; // no /proc off Linux
    return await action((name) => path.join(base, name));
  } catch (error) {
    // Named by the folder the caller knows, not by the open handle.
    throw error instanceof NotOwnFileError && error.file.startsWith(open + path.sep)
      ? new NotOwnFileError(path.join(dir, path.relative(open, error.file)), error.what)
      : error;
  } finally {
    await folder.close();
  }
}

/** Throws for the first folder that is there and is not itself. */
export async function assertOwnFolders(dirs: readonly string[]): Promise<void> {
  for (const dir of dirs) {
    await inOwnFolder(dir, async () => {}).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }
}

/** `openToRead` for a file that must be there: ENOENT when it is gone. */
export async function openExisting(file: string): Promise<fs.FileHandle> {
  const handle = await openToRead(file);
  if (!handle) {
    throw Object.assign(new Error(`ENOENT: ${file} is gone`), { code: "ENOENT" });
  }
  return handle;
}

export async function readExisting(file: string): Promise<Buffer> {
  const handle = await openExisting(file);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** For reading. The caller closes it. */
export async function openToRead(file: string): Promise<fs.FileHandle | undefined> {
  return await openOwn(file, O_RDONLY);
}

export async function readOwnFile(file: string): Promise<Buffer | undefined> {
  const handle = await openToRead(file);
  try {
    return await handle?.readFile();
  } finally {
    await handle?.close();
  }
}

const COPY_BYTES = 2 ** 20;

/** `source`, itself and no link, into a new file. ENOENT when it is gone, as `copyFile` says it. */
export async function copyOwnFile(source: string, target: string): Promise<void> {
  const from = await openToRead(source);
  if (!from) {
    throw Object.assign(new Error(`ENOENT: ${source} is gone`), { code: "ENOENT" });
  }
  let to: fs.FileHandle | undefined;
  try {
    to = await openOwn(target, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    const chunk = Buffer.alloc(COPY_BYTES);
    for (;;) {
      const { bytesRead } = await from.read(chunk, 0, chunk.length);
      if (bytesRead === 0) {
        break;
      }
      await to?.writeFile(chunk.subarray(0, bytesRead)); // all of it, from where the last one ended
    }
    await to?.chmod((await from.stat()).mode & 0o777);
  } finally {
    await to?.close();
    await from.close();
  }
}

/** True also for a link or a folder of that name: something is there, whatever it is. */
export async function isThere(file: string): Promise<boolean> {
  try {
    const handle = await openToRead(file);
    await handle?.close();
    return handle !== undefined;
  } catch (error) {
    if (error instanceof NotOwnFileError) {
      return true;
    }
    throw error;
  }
}

/** A written file that has no real name yet. The caller closes it, whatever happened. */
export type NewFile = {
  publishAs: (name: string) => Promise<void>;
  assertIs: (name: string) => Promise<void>;
  close: () => Promise<void>;
};

/**
 * A new file with exactly these bytes, read back and compared, with this mode and time — all through the
 * one open file. Fails when anything of that name is there, a link too.
 *
 * `publishAs` gives it its real name, never overwriting, and then asks whether that name IS this file: who
 * exchanges the temporary one in between would make the conversation's name lead elsewhere. ⚠️ The file
 * stays open until then: once closed and removed, its number is given to the next file, and both look alike.
 * When it is another one, the name is taken away again, and the caller must remove nothing. Who publishes
 * by `rename` asks with `assertIs` afterwards.
 */
export async function writeOwnNewFile(
  file: string,
  bytes: Buffer,
  like: { mode: number; mtimeNs: bigint },
): Promise<NewFile> {
  const handle = await openOwn(file, O_RDWR | O_CREAT | O_EXCL, 0o600);
  if (!handle) {
    throw new Error(`the folder of ${file} is gone`);
  }
  try {
    await fill(handle, file, bytes, like);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    publishAs: async (name) => await linkAs(handle, file, name),
    assertIs: async (name) => await assertIsFile(handle, name),
    close: async () => await handle.close(),
  };
}

/** Gives the open file, called `file`, a second name; never overwrites. Another file gets none. */
async function linkAs(handle: fs.FileHandle, file: string, name: string): Promise<void> {
  await fs.link(file, name);
  try {
    await assertIsFile(handle, name);
  } catch (error) {
    await fs.rm(name, { force: true });
    throw error;
  }
}

async function assertIsFile(handle: fs.FileHandle, name: string): Promise<void> {
  const [open, found] = await Promise.all([
    handle.stat({ bigint: true }),
    fs.lstat(name, { bigint: true }).catch(() => undefined),
  ]);
  if (found?.dev !== open.dev || found.ino !== open.ino) {
    throw new NotOwnFileError(name, "is not the file that was written: it was exchanged");
  }
}

/** A second name for a file that is there already, by the same rules; ENOENT when it is gone. */
export async function linkOwnFile(file: string, name: string): Promise<void> {
  const handle = await openToRead(file);
  if (!handle) {
    throw Object.assign(new Error(`ENOENT: ${file} is gone`), { code: "ENOENT" });
  }
  try {
    await linkAs(handle, file, name);
  } finally {
    await handle.close();
  }
}

async function fill(
  handle: fs.FileHandle,
  file: string,
  bytes: Buffer,
  { mode, mtimeNs }: { mode: number; mtimeNs: bigint },
): Promise<void> {
  await handle.writeFile(bytes);
  await handle.sync();
  const back = Buffer.alloc(bytes.length);
  const { bytesRead } = await handle.read(back, 0, bytes.length, 0);
  if (bytesRead !== bytes.length || sha256Hex(back) !== sha256Hex(bytes)) {
    throw new Error(`${file} reads back differently`);
  }
  await handle.chmod(mode);
  await setTimeNotLater(handle, mtimeNs);
}

/**
 * The original's modification time, or up to 2 µs EARLIER, never later: node sets a time only to about a
 * microsecond, and atrium's cost recording opens every file again whose time moved forward.
 */
async function setTimeNotLater(handle: fs.FileHandle, mtimeNs: bigint): Promise<void> {
  for (let earlier = 0n; earlier < 4n; earlier += 1n) {
    // Half a µs up: a double this large is off by up to 0.24 µs, and node cuts off what is below 1 µs.
    const seconds = (Number(mtimeNs / 1000n - earlier) + 0.5) / 1e6;
    await handle.utimes(seconds, seconds);
    if ((await handle.stat({ bigint: true })).mtimeNs <= mtimeNs) {
      return;
    }
  }
  throw new Error("the modification time cannot be set");
}

/** For `.catch`: a link or another foreign file counts as nothing to read. Every other error stays one. */
export function undefinedForForeign(error: unknown): undefined {
  if (!(error instanceof NotOwnFileError)) {
    throw error;
  }
  return undefined;
}

/** For adding lines; made when it is not there. The caller closes it. */
export async function openToAppend(file: string): Promise<fs.FileHandle> {
  const handle = await openOwn(file, O_WRONLY | O_CREAT | O_APPEND, 0o600);
  if (!handle) {
    throw new Error(`the folder of ${file} is gone`);
  }
  return handle;
}

export async function appendToOwnFile(file: string, bytes: Buffer): Promise<void> {
  const handle = await openToAppend(file);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

/** Its time becomes now; for a file that is not ours, nothing happens. */
export async function touchOwnFile(file: string): Promise<void> {
  const handle = await openToRead(file).catch(() => undefined);
  const now = new Date();
  await handle?.utimes(now, now).catch(() => {});
  await handle?.close();
}

/** Writes a small file of acpx's own. A link in its place, or in its folder's place, is replaced. */
export async function writeOwnNote(file: string, text: string): Promise<void> {
  const dir = path.dirname(file);
  if ((await fs.lstat(dir).catch(() => undefined))?.isSymbolicLink()) {
    await fs.rm(dir, { force: true }); // before `mkdir`: a link to nothing makes that fail
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await inOwnFolder(dir, async (at) => {
    const note = at(path.basename(file));
    let handle: fs.FileHandle | undefined;
    try {
      handle = await openOwn(note, O_WRONLY | O_CREAT, 0o600);
    } catch (error) {
      if (!(error instanceof NotOwnFileError)) {
        throw error;
      }
      await fs.rm(note, { force: true });
      handle = await openOwn(note, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    }
    try {
      // Emptied only now, when it is known to be ours: not by O_TRUNC while opening.
      await handle?.truncate(0);
      await handle?.writeFile(text);
    } finally {
      await handle?.close();
    }
  });
}
