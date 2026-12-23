import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { CodexStartRefusedError } from "../errors.js";
import { ownPodPlacement } from "../pod/owner-pod.js";
import { canonicalHome } from "../pod/placement.js";
import { loadSqlite } from "../pod/sqlite-loader.js";
import { withIdentityFileLock } from "../session/persistence/identity-file-lock.js";
import { isCodexAcpCommand } from "./codex-compat.js";

/**
 * CODEX IN A POOL POD (brick c216661f, contract §4b-c). The box's `~/.codex` is mounted in home-placed pods only.
 * A pool pod has an empty `~/.codex` of its own, and before a Codex starts there this module makes it usable:
 *
 *   auth.json         → link to atrium's published copy, `~/.acpx/control/codex/auth.json` (no renewal key in it)
 *   sessions/         → link to the box's shared conversations, `~/.acpx/codex/sessions`
 *   generated_images/ → link to `~/.acpx/codex/generated_images`
 *   config.toml       a copy of the box's, with the helper files it names; state_*.sqlite this pod's own databases
 *
 * ⚠️ THE DATABASES ARE MADE BEFORE `sessions` IS LINKED, NEVER AFTER. A Codex without databases reads every stored
 * conversation before it answers (8 GB on devbox). Started once over an EMPTY folder it marks them `complete`,
 * and from then on finds an old conversation by its file name. So a linked `sessions` also says "the databases are
 * done", which is what lets an interrupted preparation be repeated.
 *
 * The links are checked at every start, not only once: a logout removes `auth.json`, and a utility pod serves
 * many one-shots after it.
 *
 * Outside a pool pod nothing here runs, and ONLY the pod's own `/home/node/.codex` is ever prepared. The home the
 * adapter will use is `CODEX_HOME`, else `$HOME/.codex`; when that is another one it is left alone — a profile's own
 * home holds another account, and a shell whose HOME is a folder under `~/.acpx` would have the links and the
 * databases made on the disk every pod shares. Rows: `test/codex-pool-home.test.ts`.
 */

const MIN_PASS_LEFT_MS = 10 * 60_000;
/** The last resort for the one preparing Codex run; it takes about half a second. */
const PREPARE_LIMIT_MS = 60_000;

type CodexStart = {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Tests only: a mount table with a mount no test can make, and a shorter last resort. */
  mountTable?: string;
  limitMs?: number;
};

export async function prepareCodexPoolHome(start: CodexStart): Promise<void> {
  if (!isCodexAcpCommand(start.command, start.args) || ownPodPlacement() !== "pool") {
    return;
  }
  const podHome = canonicalHome();
  const home = path.join(podHome, ".codex");
  if (codexHomeOf(start.env) !== home) {
    return;
  }
  const boxState = path.join(podHome, ".acpx");
  await assertPublishedLogin(path.join(boxState, "control", "codex", "auth.json"));
  try {
    await prepareHome(home, boxState, start);
  } catch (error) {
    throw error instanceof CodexStartRefusedError ? error : unprepared(home, error);
  }
}

/** The Codex home the adapter will use: Codex's own rule. */
function codexHomeOf(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.CODEX_HOME || path.join(env.HOME || os.homedir(), ".codex"));
}

function unprepared(home: string, cause: unknown): CodexStartRefusedError {
  const why = cause instanceof Error ? cause.message : String(cause);
  return new CodexStartRefusedError(
    "CODEX_HOME_UNPREPARED",
    `this pod's Codex home ${home} could not be prepared (${why})`,
  );
}

// ─── the login ───────────────────────────────────────────────────────────────────────────────────────────────

async function assertPublishedLogin(file: string): Promise<void> {
  const expiresAt = passExpiry(await fs.readFile(file, "utf8").catch(() => ""));
  if (expiresAt === undefined) {
    throw new CodexStartRefusedError(
      "CODEX_LOGIN_UNAVAILABLE",
      `this box has published no usable copy of its Codex login (${file})`,
    );
  }
  if (expiresAt - Date.now() < MIN_PASS_LEFT_MS) {
    throw new CodexStartRefusedError(
      "CODEX_LOGIN_EXPIRED",
      `the published copy of this box's Codex login is valid until ${new Date(expiresAt).toISOString()} only, ` +
        `and a start needs 10 minutes`,
    );
  }
}

/** The `exp` of the access token in ms. ⚠️ Every failure is `undefined`, never an error: it would quote the login. */
function passExpiry(text: string): number | undefined {
  try {
    const login = JSON.parse(text) as { tokens: { access_token: string } };
    const payload = login.tokens.access_token.split(".")[1] ?? "";
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      exp: unknown;
    };
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

// ─── the home ────────────────────────────────────────────────────────────────────────────────────────────────

async function prepareHome(home: string, boxState: string, start: CodexStart): Promise<void> {
  const shared = path.join(boxState, "codex");
  const published = path.join(boxState, "control", "codex");
  const links = {
    sessions: path.join(shared, "sessions"),
    images: path.join(shared, "generated_images"),
    login: path.join(published, "auth.json"),
  };
  const linked = async () =>
    (await isLinkTo(path.join(home, "sessions"), links.sessions)) &&
    (await isLinkTo(path.join(home, "generated_images"), links.images)) &&
    (await isLinkTo(path.join(home, "auth.json"), links.login));
  if (await linked()) {
    return;
  }
  const assertOwn = async () =>
    await assertOwnEmptyLogin(home, links.login, start.mountTable ?? "/proc/self/mountinfo");
  await assertOwn();
  // Beside the home, not in it: nothing is written into a `~/.codex` before it has passed the check above.
  await withIdentityFileLock(`${home}.acpx-prepare.lock`, LOCK_POLICY, async () => {
    if (await linked()) {
      return;
    }
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    if (!(await isLinkTo(path.join(home, "sessions"), links.sessions))) {
      await fs.access(links.sessions); // atrium makes it; a new empty one would hide the box's conversations
      await copyConfig(published, home);
      await fs.mkdir(path.join(home, "sessions"), { recursive: true });
      await runCodexOnce(home, start);
      await assertDatabasesComplete(home);
      await linkFolder(path.join(home, "sessions"), links.sessions);
    }
    await fs.mkdir(links.images, { recursive: true });
    await linkFolder(path.join(home, "generated_images"), links.images);
    await assertOwn(); // again: somebody may have logged in here since, and the next line removes the file
    await fs.rm(path.join(home, "auth.json"), { force: true });
    await fs.symlink(links.login, path.join(home, "auth.json"));
  });
}

const LOCK_POLICY = {
  label: "Codex home preparation lock",
  budgetMs: 2 * PREPARE_LIMIT_MS,
  staleMs: PREPARE_LIMIT_MS + 30_000,
  legacyBody: () => ({ pid: process.pid, at: new Date().toISOString() }),
  makeTimeoutError: (lockPath: string) =>
    new Error(`another start has been preparing it for too long; lock ${lockPath}`),
};

/** Refuse a `~/.codex` that is not this pod's own: mounted, a link, or with a login in it. Reads names only. */
async function assertOwnEmptyLogin(
  home: string,
  publishedLogin: string,
  mountTable: string,
): Promise<void> {
  const folder = await lstatOrUndefined(home);
  if (folder && !folder.isDirectory()) {
    throw new Error("it is not a folder of this pod; nothing was changed in it");
  }
  if (await holdsMount(home, mountTable)) {
    throw new Error("it is mounted from the box; nothing was changed in it");
  }
  const file = path.join(home, "auth.json");
  const login = await lstatOrUndefined(file);
  const free = !login || (login.isFile() && login.size === 0);
  if (!free && !(await isLinkTo(file, publishedLogin))) {
    throw new Error("it holds a login of its own; nothing was changed in it");
  }
}

/** Is `folder`, or anything in it, a mount point? */
async function holdsMount(folder: string, mountTable: string): Promise<boolean> {
  const mounts = await fs.readFile(mountTable, "utf8");
  const real = await fs.realpath(folder).catch(() => folder);
  return mounts.split("\n").some((line) => {
    const point = (line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    return point === real || point.startsWith(`${real}/`);
  });
}

async function lstatOrUndefined(file: string) {
  return await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
}

async function isLinkTo(link: string, target: string): Promise<boolean> {
  return (await fs.readlink(link).catch(() => undefined)) === target;
}

/** ⚠️ `rmdir`, never a recursive delete: a folder with something in it fails here, and the start is refused. */
async function linkFolder(folder: string, target: string): Promise<void> {
  if (await isLinkTo(folder, target)) {
    return;
  }
  if (await lstatOrUndefined(folder)) {
    await fs.rmdir(folder);
  }
  await fs.symlink(target, folder);
}

/**
 * The box's `config.toml`, and beside it the helper files it names (`files/`): devbox's config starts one from
 * `~/.codex`, and without that file Codex loses the helper without a word. A box without either publishes none.
 */
async function copyConfig(published: string, home: string): Promise<void> {
  const helpers = path.join(published, "files");
  const names = await orIfMissing(fs.readdir(helpers), []);
  const copies = [
    [path.join(published, "config.toml"), path.join(home, "config.toml")],
    ...names.map((name) => [path.join(helpers, name), path.join(home, name)]),
  ] as Array<[string, string]>;
  for (const [source, target] of copies) {
    await orIfMissing(
      fs.copyFile(source, target).then(() => fs.chmod(target, 0o600)),
      undefined,
    );
  }
}

async function orIfMissing<T>(work: Promise<T>, otherwise: T): Promise<T> {
  return await work.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return otherwise;
    }
    throw error;
  });
}

/**
 * Start the session's own Codex once, over the empty `sessions/`, and let it end by itself. It goes through the
 * adapter's `cli` door, so it is the very program the session will run: another version makes other databases.
 */
async function runCodexOnce(home: string, start: CodexStart): Promise<void> {
  const child = spawn(start.command, [...start.args, "cli", "app-server"], {
    cwd: home,
    env: { ...start.env, CODEX_HOME: home },
    stdio: ["pipe", "pipe", "ignore"],
    detached: true, // its own process group: the adapter's `cli` door starts Codex as a child
  });
  const ended = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });
  const limit = setTimeout(() => {
    try {
      process.kill(-(child.pid ?? Number.NaN), "SIGKILL");
    } catch {
      // never started, or just ended by itself
    }
  }, start.limitMs ?? PREPARE_LIMIT_MS);
  child.stdin.on("error", () => {}); // it ended early: the databases below say so
  const request = {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "acpx", title: "acpx", version: "0" } },
  };
  child.stdin.write(`${JSON.stringify(request)}\n`);
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.includes('"id":1')) {
      child.stdin.end();
    }
  });
  await ended.finally(() => clearTimeout(limit));
}

async function assertDatabasesComplete(home: string): Promise<void> {
  const files = (await fs.readdir(home)).filter((name) => /^state_\d+\.sqlite$/u.test(name));
  const states = files.map((name) => backfillState(path.join(home, name)));
  if (states.length === 0 || states.some((state) => state !== "complete")) {
    throw new Error(
      `Codex did not finish its databases: ${states.length === 0 ? "none made" : states.join(", ")}`,
    );
  }
}

function backfillState(file: string): string {
  const { DatabaseSync } = loadSqlite("codex-state", file);
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const row = database.prepare("SELECT status FROM backfill_state").get();
    return typeof row?.status === "string" ? row.status : "unknown";
  } finally {
    database.close();
  }
}
