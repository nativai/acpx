import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp/client.js";
import { piBoxSessionDirFor } from "../src/acp/harness-config-dir.js";
import { effectiveCreateCwd } from "../src/config/session-root.js";
import { transcriptCwdHash } from "../src/config/subscription-transcript.js";
import {
  SESSION_A,
  conversation,
  jsonl,
  writeFileAt,
  writeRegistry,
} from "./transcript-fixture-test-helpers.js";

// brick e96a9fd5 (part of 06902894). THE COUPLING THIS ROW GUARDS: the agent pods' idle loop
// (`workbench-idle` `ag_stage_dirs`, brick e17f0de0 DESIGN.md §3) looks for a dead holder's
// `.acpx-stage.lock` ONLY under the session root's key dirs —
//   ~/.acpx/subscriptions/*/projects/<transcriptCwdHash(root)>
//   $ACPX_PI_BOX_AGENT_DIR/sessions/<jsonlSessionDirectoryName(root)>   (`--workspace--` for /workspace)
// — instead of walking every folder. That is right only while acpx creates a stage lock nowhere
// else. A stage lock sits beside its staged file, so the staged file's key dir IS the lock's dir.
//
// Three groups, none of them a mutation probe:
//   1. INVENTORY (static, discovering): every place in `src/` that can create or reach the lock,
//      and every place that decides a staged path, is on a known list. A new one fails here until
//      its author has decided about the coupling and told the infra lane.
//   2. LOCATION (behavioural): the REAL stage-plan code runs with sessionCwd = the session root and
//      the source in a legacy cwd; the lock file that actually appears on disk is found by walking
//      the whole rig, and its directory must be exactly the root's key dir.
//   3. NEGATIVE CASES (committed): the same checkers fed a lock/line that violates the property
//      must report it, so the checkers themselves are proven able to fail.

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC_DIR = path.join(REPO_ROOT, "src");
const LOCK_SUFFIX = ".acpx-stage.lock";

// ---------------------------------------------------------------------------------------------
// 1. Inventory
// ---------------------------------------------------------------------------------------------

type Site = { file: string; text: string };

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return walk(full);
    }
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

function isCommentLine(line: string): boolean {
  return line.startsWith("//") || line.startsWith("*") || line.startsWith("/*");
}

/** Every non-comment line of `source` matching `pattern` (definitions excluded when `skip` matches). */
function findSites(file: string, source: string, pattern: RegExp, skip?: RegExp): Site[] {
  const sites: Site[] = [];
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (isCommentLine(line) || (skip && skip.test(line))) {
      continue;
    }
    if (pattern.test(line)) {
      sites.push({ file, text: line });
    }
  }
  return sites;
}

function census(pattern: RegExp, skip?: RegExp): Site[] {
  return walk(SRC_DIR).flatMap((full) =>
    findSites(path.relative(SRC_DIR, full), readFileSync(full, "utf8"), pattern, skip),
  );
}

function unlisted(sites: Site[], known: Site[]): Site[] {
  const remaining = [...known];
  const extra: Site[] = [];
  for (const site of sites) {
    const index = remaining.findIndex((k) => k.file === site.file && k.text === site.text);
    if (index === -1) {
      extra.push(site);
    } else {
      remaining.splice(index, 1);
    }
  }
  return extra;
}

/** Fails with the full diff both ways: a new site, or a known one that vanished. */
function assertCensus(actual: Site[], known: Site[], what: string): void {
  assert.deepEqual(unlisted(actual, known), [], `${what}: a NEW site — decide about the coupling`);
  assert.deepEqual(unlisted(known, actual), [], `${what}: a known site vanished — update the list`);
}

const STAGE_LOCK_FILE = "acp/fork-source-staging.ts";
const CLIENT_FILE = "acp/client.ts";

test("inventory: the literal `.acpx-stage.lock` appears only in the lock's creator and the sweeper's suffix table", () => {
  assertCensus(
    census(/acpx-stage\.lock/),
    [
      // THE creator of the lock file name: `<stagedPath>.acpx-stage.lock`, beside the staged file.
      { file: STAGE_LOCK_FILE, text: "return `${stagedPath}.acpx-stage.lock`;" },
      // The sweeper only RECOGNISES the suffix (removes dead holders' locks); it creates nothing.
      {
        file: "session/persistence/identity-file-lock.ts",
        text: '{ suffix: ".acpx-stage.lock", staleMs: 120_000 }, // fork-source stage lock',
      },
    ],
    "stage-lock file name",
  );
});

test("inventory: the stage lock is reached from exactly the known call sites (name + call, imports aliasing included)", () => {
  // Calls: definitions excluded. The `lockPath` derivation inside `withStageLock` and the one
  // production caller in the staging scope are the only ones.
  assertCensus(
    census(
      /\b(?:withStageLock|stageLockPath)\s*[(<]/,
      /\bfunction (?:withStageLock|stageLockPath)\b/,
    ),
    [
      { file: STAGE_LOCK_FILE, text: "const lockPath = stageLockPath(stagedPath);" },
      {
        file: CLIENT_FILE,
        text: "return await withStageLock(plan.stagedPath, async (lock) => {",
      },
    ],
    "stage-lock call",
  );
  // Files that mention either name at all, an import included: an aliased import
  // (`import { withStageLock as x }`) hides its calls from the pattern above but not from this.
  const files = new Set(census(/\b(?:withStageLock|stageLockPath)\b/).map((site) => site.file));
  assert.deepEqual([...files].toSorted(), [CLIENT_FILE, STAGE_LOCK_FILE].toSorted());
});

test("inventory: the stage plan has one funnel with two callers, and only two `stagedPath` constructions, both keyed by the DESTINATION cwd", () => {
  const clientSource = readFileSync(path.join(SRC_DIR, CLIENT_FILE), "utf8");

  // The funnel's callers, named by their enclosing class method.
  const callers = methodsCalling(clientSource, /\bthis\.withCrossCwdForkSource\(/);
  assert.deepEqual(callers, ["forkSession", "materializeClaudeCutFork"]);

  // Each caller hands the funnel `sessionCwd` — the resolved DESTINATION cwd — never `sourceCwd`.
  for (const method of callers) {
    const body = methodBody(clientSource, method);
    assert.match(
      body,
      /const sessionCwd = await resolveAgentSessionCwd\(cwd, this\.options\.agentCommand\);/,
      `${method}: sessionCwd derives from the destination cwd argument`,
    );
    assert.match(
      body,
      /this\.withCrossCwdForkSource\(\s*forkContext,\s*sourceAcpSessionId,\s*sessionCwd,/,
      `${method}: the funnel gets sessionCwd as the destination`,
    );
  }

  // The funnel itself is called by nothing but those two (also a raw census, no method parsing).
  assertCensus(
    census(/\bwithCrossCwdForkSource\s*[(<]/, /private async withCrossCwdForkSource\b/).filter(
      (site) => site.file === CLIENT_FILE,
    ),
    [
      { file: CLIENT_FILE, text: "return await this.withCrossCwdForkSource(" },
      { file: CLIENT_FILE, text: "return await this.withCrossCwdForkSource(" },
    ],
    "stage-plan funnel call",
  );

  // Every place a staged path is decided: two, each from the destination (`sessionCwd`) key.
  assertCensus(
    census(/\bstagedPath\s*=(?!=)/).filter((site) => site.file === CLIENT_FILE),
    [
      {
        file: CLIENT_FILE,
        text: "const stagedPath = transcriptJsonlPath(configDir, sessionCwd, sourceAcpSessionId);",
      },
      {
        file: CLIENT_FILE,
        text: "const stagedPath = path.join(piBoxSessionDirFor(sessionCwd, env), located.name);",
      },
    ],
    "staged-path construction",
  );
  // …and `stagedPath` is decided nowhere else in src/ (a second file building one is a new creator).
  assert.deepEqual(
    census(/\bstagedPath\s*=(?!=)/).filter((site) => site.file !== CLIENT_FILE),
    [],
  );
});

/** Names of the 2-space-indented class methods of `source` whose body matches `pattern`. */
function methodsCalling(source: string, pattern: RegExp): string[] {
  const names = new Set<string>();
  for (const [name, body] of methodBodies(source)) {
    if (pattern.test(body)) {
      names.add(name);
    }
  }
  return [...names];
}

function methodBody(source: string, name: string): string {
  const found = methodBodies(source).find(([candidate]) => candidate === name);
  assert.ok(found, `method ${name} not found`);
  return found[1];
}

/** `[name, body]` per class method header at 2-space indent, body up to the next such header. */
function methodBodies(source: string): Array<[string, string]> {
  const header =
    /^ {2}(?:private |public |protected )?(?:async )?([A-Za-z_]\w*)\s*(?:<[^>]*>)?\(/gm;
  const heads = [...source.matchAll(header)].map((m) => ({ name: m[1] ?? "", at: m.index ?? 0 }));
  return heads.map((head, i) => [head.name, source.slice(head.at, heads[i + 1]?.at)]);
}

// ---------------------------------------------------------------------------------------------
// 2. Location — the REAL stage plan on a real temp config dir and a real pi box dir
// ---------------------------------------------------------------------------------------------

type Rig = {
  dir: string;
  home: string;
  claudeConfigDir: string;
  piBoxDir: string;
  /** The session root, resolved the way every create seam does (`effectiveCreateCwd`). */
  root: string;
  legacyCwd: string;
};

const RIG_ENV_KEYS = [
  "HOME",
  "ACPX_STATE_HOME",
  "ACPX_PI_BOX_AGENT_DIR",
  "CLAUDE_CONFIG_DIR",
] as const;

async function withRig<T>(root: string, run: (rig: Rig) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-stage-root-key-"));
  const saved = RIG_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  try {
    const home = path.join(dir, "home");
    await writeRegistry(home, ["sub1"], "sub1");
    process.env.HOME = home;
    process.env.ACPX_STATE_HOME = home;
    process.env.ACPX_PI_BOX_AGENT_DIR = path.join(dir, "pi-box");
    delete process.env.CLAUDE_CONFIG_DIR;
    const legacyCwd = "/legacy/some.project/dir";
    return await run({
      dir,
      home,
      claudeConfigDir: path.join(home, ".acpx", "subscriptions", "sub1"),
      piBoxDir: path.join(dir, "pi-box"),
      root: effectiveCreateCwd(legacyCwd, { ACPX_SESSION_ROOT: root }),
      legacyCwd,
    });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
}

type StageScope = <T>(
  forkContext: { claudeFork: boolean; sourceCwd: string },
  sourceAcpSessionId: string,
  sessionCwd: string,
  run: (sourceStaged: boolean) => Promise<T>,
) => Promise<T>;

/**
 * The least invasive seam: `withCrossCwdForkSource` is private, but it is the ONE funnel both public
 * fork entry points go through (the inventory test pins that), and driving a public fork instead
 * would need a real adapter child process. The cast reaches the real method on a real client; no
 * path helper is replaced.
 */
function stageScopeOf(client: AcpClient): StageScope {
  const method = (client as unknown as { withCrossCwdForkSource: StageScope })
    .withCrossCwdForkSource;
  return method.bind(client);
}

/** Every `*.acpx-stage.lock` under `dir`, recursively — what an unscoped walk would find. */
async function stageLocksUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(LOCK_SUFFIX)) {
      found.push(path.join(entry.parentPath, entry.name));
    }
  }
  return found.toSorted();
}

/**
 * The checker: exactly ONE stage lock exists in the whole rig, and its directory is `expectedDir`.
 * Exported-by-closure so the negative cases below drive the same code the real rows use.
 */
function assertOnlyLockIn(locks: string[], expectedDir: string): void {
  assert.equal(locks.length, 1, `expected exactly one stage lock, found: ${JSON.stringify(locks)}`);
  assert.equal(path.dirname(locks[0] ?? ""), expectedDir);
}

const SOURCE_ID = SESSION_A;

for (const root of ["/workspace", "/srv/session.root"]) {
  test(`location (claude, root ${root}): the stage lock sits in <configDir>/projects/<transcriptCwdHash(root)>, never in the legacy key`, async () => {
    await withRig(root, async (rig) => {
      assert.equal(rig.root, root, "the rig's root is what effectiveCreateCwd decides");
      const sourcePath = path.join(
        rig.claudeConfigDir,
        "projects",
        transcriptCwdHash(rig.legacyCwd),
        `${SOURCE_ID}.jsonl`,
      );
      await writeFileAt(sourcePath, jsonl(conversation(SOURCE_ID, { pairs: 16 }).lines));

      const client = new AcpClient({
        agentCommand: "node /x/claude-agent-acp/dist/index.js",
        cwd: rig.root,
        permissionMode: "approve-reads",
      });
      let duringRun: string[] = [];
      const stagedSeen = await stageScopeOf(client)(
        { claudeFork: true, sourceCwd: rig.legacyCwd },
        SOURCE_ID,
        rig.root,
        async (sourceStaged) => {
          duringRun = await stageLocksUnder(rig.dir);
          return sourceStaged;
        },
      );

      assert.equal(stagedSeen, true, "the run really was inside a staging scope");
      const rootKeyDir = path.join(rig.claudeConfigDir, "projects", transcriptCwdHash(rig.root));
      assertOnlyLockIn(duringRun, rootKeyDir);
      // Literal pin of what the idle scan reads for the control-image root (infra DESIGN.md §3).
      if (root === "/workspace") {
        assert.equal(path.basename(path.dirname(duringRun[0] ?? "")), "-workspace");
      }
      assert.deepEqual(await stageLocksUnder(rig.dir), [], "the lock is released afterwards");
    });
  });

  test(`location (pi, root ${root}): the stage lock sits in <pi box dir>/sessions/--<root>--, never in the legacy key`, async () => {
    await withRig(root, async (rig) => {
      assert.equal(rig.root, root);
      const env = { ...process.env, ACPX_PI_BOX_AGENT_DIR: rig.piBoxDir };
      const sourceName = `2026-12-10T10-00-00-000Z_${SOURCE_ID}.jsonl`;
      const header = {
        type: "session",
        version: 3,
        id: SOURCE_ID,
        timestamp: "2026-12-10T10:00:00.000Z",
        cwd: rig.legacyCwd,
      };
      await writeFileAt(
        path.join(piBoxSessionDirFor(rig.legacyCwd, env), sourceName),
        `${JSON.stringify(header)}\n{"type":"message","id":"m1"}\n`,
      );

      const client = new AcpClient({
        agentCommand: "npx pi-acp@0.0.33",
        cwd: rig.root,
        permissionMode: "approve-reads",
      });
      let duringRun: string[] = [];
      const stagedSeen = await stageScopeOf(client)(
        { claudeFork: false, sourceCwd: rig.legacyCwd },
        SOURCE_ID,
        rig.root,
        async (sourceStaged) => {
          duringRun = await stageLocksUnder(rig.dir);
          return sourceStaged;
        },
      );

      assert.equal(stagedSeen, true, "the run really was inside a staging scope");
      // pi's own directory name for a cwd (pi-agent-core jsonl/repo.js): `--<cwd minus leading "/", "/"→"-">--`.
      const piKey = `--${root.replace(/^\//, "").replace(/\//g, "-")}--`;
      assertOnlyLockIn(duringRun, path.join(rig.piBoxDir, "sessions", piKey));
      assert.equal(path.dirname(duringRun[0] ?? ""), piBoxSessionDirFor(rig.root, env));
      assert.deepEqual(await stageLocksUnder(rig.dir), [], "the lock is released afterwards");
    });
  });
}

// ---------------------------------------------------------------------------------------------
// 3. Negative cases — the checkers above fail on a violation (no product mutation)
// ---------------------------------------------------------------------------------------------

test("negative (location): a lock in the LEGACY cwd's key dir, or a second lock anywhere, is refused by the checker", () => {
  const rootKeyDir = "/cfg/projects/-workspace";
  const legacyKeyDir = "/cfg/projects/-legacy-some-project-dir";
  // Planted positive: the root-key lock passes…
  assertOnlyLockIn([`${rootKeyDir}/id.jsonl${LOCK_SUFFIX}`], rootKeyDir);
  // …a lock that left the root key does not…
  assert.throws(() => assertOnlyLockIn([`${legacyKeyDir}/id.jsonl${LOCK_SUFFIX}`], rootKeyDir));
  // …nor one beside the staged file of a different harness store…
  assert.throws(() =>
    assertOnlyLockIn(["/pi-box/sessions/--legacy--/x.jsonl" + LOCK_SUFFIX], rootKeyDir),
  );
  // …nor an extra lock next to a correct one, nor none at all.
  assert.throws(() =>
    assertOnlyLockIn(
      [`${rootKeyDir}/a.jsonl${LOCK_SUFFIX}`, `${legacyKeyDir}/a.jsonl${LOCK_SUFFIX}`],
      rootKeyDir,
    ),
  );
  assert.throws(() => assertOnlyLockIn([], rootKeyDir));
});

test("negative (inventory): a fresh creator, a fresh call and a fresh staged-path construction are each reported", () => {
  const known: Site[] = [];
  const freshCreator = findSites(
    "acp/other.ts",
    "const lock = `${somewhere}.acpx-stage.lock`;",
    /acpx-stage\.lock/,
  );
  assert.deepEqual(unlisted(freshCreator, known), freshCreator);
  assert.equal(freshCreator.length, 1);

  const freshCall = findSites(
    "acp/other.ts",
    "await withStageLock(elsewhere, async () => {});\nexport async function withStageLock<T>(",
    /\b(?:withStageLock|stageLockPath)\s*[(<]/,
    /\bfunction (?:withStageLock|stageLockPath)\b/,
  );
  assert.equal(freshCall.length, 1, "the definition is skipped, the call is not");
  assert.deepEqual(unlisted(freshCall, known), freshCall);

  const freshStaged = findSites(
    "acp/client.ts",
    "const stagedPath = path.join(sourceDir, name);",
    /\bstagedPath\s*=(?!=)/,
  );
  assert.deepEqual(unlisted(freshStaged, known), freshStaged);

  // Comments never count (a comment cannot create a lock), and a vanished known site is reported too.
  assert.deepEqual(
    findSites("acp/other.ts", "// withStageLock(x)\n * stageLockPath(x)", /\bwithStageLock\s*\(/),
    [],
  );
  assert.throws(() => assertCensus([], [{ file: "acp/x.ts", text: "gone" }], "vanished"));
});
