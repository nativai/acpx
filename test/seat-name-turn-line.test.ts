/**
 * THE ⟦SEAT-UNNAMED⟧ LINE — brick af61569e (goal 3 of fac2128a; spec: brick 408ec26e
 * `verification/CE-NOTE-2-salience.md`).
 *
 * While a seat's name is still machine-made (`seatNameIsGeneric`), every turn opens with the frozen
 * line through the `seat-name` turn-context provider; from the turn after a rename, nothing. The flag
 * the provider reads synchronously is refreshed by the runtime at every turn start and after every
 * turn end, and a failed refresh keeps the last value.
 *
 * Rows:
 *  - S1 a generic seat gets the line on every turn until renamed (real runtime);
 *  - S2 an agent's own rename mid-turn (`acpx seats rename`, compiled CLI) ⇒ no line from the next turn;
 *  - S3 a person's rename between turns ⇒ no line on the next turn;
 *  - S4 a named seat never gets it — and its prompt stays byte-identical;
 *  - S5 a failed refresh keeps the last value, in BOTH directions;
 *  - S6 the budget: resolve is synchronous and the flag module does no I/O;
 *  - S7 the wire: a real `AcpClient` spawn env seeds it (generic ⇒ line, named ⇒ none).
 * Every presence row carries its absence control and vice versa.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpClient, buildPromptRequest } from "../src/acp/client.js";
import {
  TURN_CONTEXT_ENVELOPE_ID,
  TURN_CONTEXT_OPEN_TAG,
  buildTurnContextRequest,
  resolveTurnContext,
  turnContextProviders,
} from "../src/acp/turn-context.js";
import type { QueueTask } from "../src/cli/queue/ipc.js";
import { runQueuedTask } from "../src/cli/session/runtime.js";
import { type PromptInput, textPrompt } from "../src/prompt-content.js";
import {
  ContextAlarmDetector,
  registerContextAlarmDetector,
} from "../src/session/context-alarm-detector.js";
import { sessionBaseDir } from "../src/session/persistence/repository.js";
import { mintSeatRow, seatStorePath } from "../src/session/persistence/seat-store.js";
import { SEAT_AUTO_NAME_KEY, refreshSeatNameTurnFlag } from "../src/session/seat-display-name.js";
import {
  SEAT_UNNAMED_LINE,
  resetSeatNameGenericFlagsForTests,
  seatUnnamedLineForTurnStart,
  setSeatNameGenericFlag,
} from "../src/session/seat-name-turn-line.js";
import type { SessionRecord } from "../src/types.js";
import {
  makeSessionRecord,
  sessionFilePath,
  withTempHome,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";
import { stampedSeatStoreFileIn } from "./seat-store-fixture.js";

const SEAT = "5eae5eae-5eae-4eae-8eae-5eae5eae5eae";
const HOLDER = "seat-name-line-holder";
const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test.beforeEach(() => {
  resetSeatNameGenericFlagsForTests();
});

// ─── The frozen line and the provider declaration ────────────────────────────

test("the line is CE-NOTE-2's frozen string, byte for byte, and names the primer heading", () => {
  assert.equal(
    SEAT_UNNAMED_LINE,
    "⟦SEAT-UNNAMED⟧ Your seat has no name of its own yet. If this message makes the conversation's purpose clear, name the seat first — before you answer — as *Naming your seat* in your primer says. A greeting, a test or small talk is not such a message: leave the name.",
  );
  assert.ok(SEAT_UNNAMED_LINE.includes("*Naming your seat*"), "coupled to `## Naming your seat`");
});

test("the shipped registry carries `seat-name`, requires-mitigation, evidence M1e/ENVELOPE-V1", () => {
  const entry = turnContextProviders().find((provider) => provider.id === "seat-name");
  assert.ok(entry, "no `seat-name` provider in the shipped registry");
  assert.deepEqual(entry.attribution, {
    kind: "requires-mitigation",
    evidence: `M1e/${TURN_CONTEXT_ENVELOPE_ID}`,
  });
  assert.equal(TURN_CONTEXT_ENVELOPE_ID, "ENVELOPE-V1");
});

// ─── S6 — the budget: synchronous, no I/O ────────────────────────────────────

/** The repo root, found by walking up from the compiled test to the directory holding `src/`. */
function repoRoot(): string {
  let dir = import.meta.dirname;
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(dir, "src/session/seat-name-turn-line.ts"))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`could not locate the repo root from ${import.meta.dirname}`);
}

test("S6 the provider resolves SYNCHRONOUSLY — a string or undefined, never a promise", () => {
  const entry = turnContextProviders().find((provider) => provider.id === "seat-name");
  assert.ok(entry);
  const request = (env: NodeJS.ProcessEnv) =>
    buildTurnContextRequest({ sessionId: "acp-s6", agentCommand: "claude", sessionEnv: env });
  const generic = entry.resolve(
    request({ ACPX_SESSION_RECORD_ID: "r-s6", ACPX_SEAT_NAME_GENERIC: "1" }),
  );
  assert.equal(generic, SEAT_UNNAMED_LINE, "a plain string, returned in the same tick");
  // CONTROL: the named case is also synchronous — `undefined`, not a promise of it.
  const named = entry.resolve(request({ ACPX_SESSION_RECORD_ID: "r-s6" }));
  assert.equal(named, undefined);
});

test("S6 the flag module imports nothing and contains no I/O or await — structural, with its subject check", async () => {
  const source = await fs.readFile(
    path.join(repoRoot(), "src/session/seat-name-turn-line.ts"),
    "utf8",
  );
  // SUBJECT CHECK: a sweep over the wrong file (or an empty one) would pass for the wrong reason.
  assert.ok(source.includes("export function seatUnnamedLineForTurnStart"), "wrong file swept");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const forbidden of [/^\s*import\s/m, /\brequire\(/, /\bawait\b/, /\bfs\b/, /\bSync\(/]) {
    assert.equal(
      forbidden.test(code),
      false,
      `seat-name-turn-line.ts must not contain ${forbidden}`,
    );
  }
  // CONTROL: the same sweep flags the module that DOES the read — so it can fail at all.
  const reader = await fs.readFile(
    path.join(repoRoot(), "src/session/seat-display-name.ts"),
    "utf8",
  );
  assert.equal(/^\s*import\s/m.test(reader) && /\bawait\b/.test(reader), true);
});

test("S6 the whole shipped turn context resolves far inside the 100 ms budget with the line in it", async () => {
  const request = buildTurnContextRequest({
    sessionId: "acp-s6-budget",
    agentCommand: "claude",
    sessionEnv: { ACPX_SESSION_RECORD_ID: "r-s6-budget", ACPX_SEAT_NAME_GENERIC: "1" },
  });
  const started = performance.now();
  const composed = await resolveTurnContext(request);
  const elapsed = performance.now() - started;
  assert.ok(composed?.startsWith(TURN_CONTEXT_OPEN_TAG), "the line arrives inside the envelope");
  assert.ok(composed?.includes(SEAT_UNNAMED_LINE));
  assert.ok(elapsed < 50, `resolve took ${elapsed.toFixed(1)} ms`);
});

test("coexistence: past the context alarm on a generic seat, ONE envelope carries the alarm, then the line", async () => {
  const detector = new ContextAlarmDetector(async () => undefined, {
    used: 905_000,
    window: 1_000_000,
    compactAt: 967_000,
  });
  const unregister = registerContextAlarmDetector("acp-coexist", detector);
  try {
    const composed = await resolveTurnContext(
      buildTurnContextRequest({
        sessionId: "acp-coexist",
        agentCommand: "claude",
        sessionEnv: { ACPX_SESSION_RECORD_ID: "r-coexist", ACPX_SEAT_NAME_GENERIC: "1" },
      }),
    );
    assert.ok(composed?.startsWith(TURN_CONTEXT_OPEN_TAG));
    assert.equal(composed?.split(TURN_CONTEXT_OPEN_TAG).length, 2, "exactly one envelope");
    const alarmAt = composed?.indexOf("⟦CONTEXT-ALARM⟧") ?? -1;
    const lineAt = composed?.indexOf(SEAT_UNNAMED_LINE) ?? -1;
    assert.ok(alarmAt >= 0, "the alarm is still there");
    assert.ok(lineAt > alarmAt, "the line follows the alarm (registration order)");
    // CONTROL: the same session on a named seat keeps the alarm and loses only the line.
    const named = await resolveTurnContext(
      buildTurnContextRequest({
        sessionId: "acp-coexist",
        agentCommand: "claude",
        sessionEnv: { ACPX_SESSION_RECORD_ID: "r-coexist" },
      }),
    );
    assert.ok(named?.includes("⟦CONTEXT-ALARM⟧"));
    assert.equal(named?.includes(SEAT_UNNAMED_LINE), false);
  } finally {
    unregister();
  }
});

// ─── The sync reader: seed from the spawn env, then the refreshed flag wins ──

test("seed: the spawn env decides until a refresh lands; then the refreshed flag wins either way", () => {
  const generic = { ACPX_SESSION_RECORD_ID: "r-seed", ACPX_SEAT_NAME_GENERIC: "1" };
  const named = { ACPX_SESSION_RECORD_ID: "r-seed" };
  assert.equal(seatUnnamedLineForTurnStart(generic), SEAT_UNNAMED_LINE);
  assert.equal(seatUnnamedLineForTurnStart(named), undefined);
  setSeatNameGenericFlag("r-seed", false);
  assert.equal(seatUnnamedLineForTurnStart(generic), undefined, "a stale generic snapshot loses");
  setSeatNameGenericFlag("r-seed", true);
  assert.equal(seatUnnamedLineForTurnStart(named), SEAT_UNNAMED_LINE, "a named snapshot loses");
  // Another record's flag never leaks.
  assert.equal(seatUnnamedLineForTurnStart({ ACPX_SESSION_RECORD_ID: "r-other" }), undefined);
  // No record id (the transient creation spawn) ⇒ no line, whatever the env says.
  assert.equal(seatUnnamedLineForTurnStart({ ACPX_SEAT_NAME_GENERIC: "1" }), undefined);
});

// ─── The real runtime ────────────────────────────────────────────────────────

type CliResult = { code: number | null; stdout: string; stderr: string };

function runCli(args: string[], homeDir: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
    delete env.ACPX_STATE_HOME;
    for (const key of Object.keys(env)) {
      if (
        key.startsWith("ACPX_SESSION_") ||
        key.startsWith("ACPX_SEAT_") ||
        key === "ACPX_UI_BASE_URL"
      ) {
        delete env[key];
      }
    }
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      cwd: homeDir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.stdin.end();
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function renameSeat(homeDir: string, name: string): Promise<void> {
  const result = await runCli(["seats", "rename", SEAT, name], homeDir);
  assert.equal(result.code, 0, `seats rename failed: ${result.stderr}`);
}

function promptText(input: PromptInput | string): string {
  return typeof input === "string"
    ? input
    : input.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/**
 * A shared-client rig: each main turn records what the turn-context channel would put at its top,
 * computed against the session's OWN spawn env (`spawnEnv`), then runs `during[turnIndex]` — what the
 * agent does mid-turn.
 */
function rig(spawnEnv: NodeJS.ProcessEnv, during: Array<(() => Promise<void>) | undefined>) {
  const turnTops: (string | undefined)[] = [];
  const client = {
    hasReusableSession: () => true,
    supportsLoadSession: () => false,
    supportsResumeSession: () => false,
    start: async () => {},
    markAdvertisement: () => 0,
    advertisedConfigOptionsSince: () => undefined,
    getAgentLifecycleSnapshot: () => ({ running: true }),
    getPermissionStats: () => ({ requested: 0, approved: 0, denied: 0, cancelled: 0 }),
    initializeResult: undefined,
    updateRuntimeOptions: () => {},
    setEventHandlers: () => {},
    clearEventHandlers: () => {},
    hasActivePrompt: () => false,
    requestCancelActivePrompt: async () => false,
    cancelActivePrompt: async () => {},
    setSessionMode: async () => {},
    setSessionModel: async () => {},
    setSessionConfigOption: async () => ({ configOptions: [] }),
    close: async () => {},
    waitForSessionUpdatesIdle: async () => {},
    getEffectiveAccountMetadata: () => undefined,
    prompt: async (sessionId: string, input: PromptInput | string) => {
      void promptText(input);
      const index = turnTops.length;
      turnTops.push(
        await resolveTurnContext(
          buildTurnContextRequest({ sessionId, agentCommand: "claude", sessionEnv: spawnEnv }),
        ),
      );
      await during[index]?.();
      return { stopReason: "end_turn" };
    },
  };
  return { client: client as unknown as AcpClient, turnTops };
}

/**
 * A turn whose agent runs a COLD child CLI mid-turn (`acpx seats rename`) needs this much: under box load
 * that cold start measured 28–64 s (TE, brick af61569e), and a 10 s turn timeout then failed rows whose
 * product behaviour was right. Turns that spawn nothing keep the 10 s default.
 */
const MID_TURN_CLI_TIMEOUT_MS = 120_000;

function task(requestId: string, text: string, timeoutMs = 10_000): QueueTask {
  return {
    requestId,
    message: text,
    prompt: textPrompt(text),
    permissionMode: "approve-all",
    timeoutMs,
    waitForCompletion: true,
    enqueuedAt: Date.now(),
    send: () => {},
    close: () => {},
  };
}

type Scenario = {
  /** The seat's name at mint; `undefined` = unnamed (generic). */
  seatName?: string;
  /** The holder's `seat_auto_name` marker (a machine-made name). */
  autoName?: string;
  /** What the spawn env says — the snapshot `auth-env.ts` exports. */
  spawnGeneric: boolean;
  turns: number;
  /** Mid-turn actions, by turn index (the agent's own tool calls). */
  during?: (homeDir: string) => Array<(() => Promise<void>) | undefined>;
  /** Between turn i and i+1 (a person in atrium), by the index of the turn it follows. */
  between?: (homeDir: string) => Array<(() => Promise<void>) | undefined>;
  /** Per-turn timeout; set {@link MID_TURN_CLI_TIMEOUT_MS} when `during` spawns a CLI. */
  turnTimeoutMs?: number;
  /** Runs after the last turn, inside the temp home (read the store and records back). */
  inspect?: (homeDir: string) => Promise<void>;
};

async function runTurns(scenario: Scenario): Promise<(string | undefined)[]> {
  return await withTempHome("acpx-seat-name-line-", async (homeDir) => {
    const record: SessionRecord = {
      ...makeSessionRecord({
        acpxRecordId: HOLDER,
        acpSessionId: "seat-name-line-acp-session",
        agentCommand: "claude",
        cwd: homeDir,
      }),
      seatId: SEAT,
      ...(scenario.autoName !== undefined
        ? { metadata: { [SEAT_AUTO_NAME_KEY]: scenario.autoName } }
        : {}),
    };
    await writeSessionRecordFile(homeDir, record);
    await mintSeatRow(sessionBaseDir(), {
      seatId: SEAT,
      holderId: record.acpxRecordId,
      name: scenario.seatName,
      createdAt: "2026-11-30T00:00:00.000Z",
      brickId: undefined,
    });
    const spawnEnv: NodeJS.ProcessEnv = {
      ACPX_SESSION_RECORD_ID: HOLDER,
      ...(scenario.spawnGeneric ? { ACPX_SEAT_NAME_GENERIC: "1" } : {}),
    };
    const { client, turnTops } = rig(spawnEnv, scenario.during?.(homeDir) ?? []);
    const between = scenario.between?.(homeDir) ?? [];
    const options = {
      sharedClient: client,
      setMidTurnHandler: () => {},
      suppressSdkConsoleErrors: true,
    };
    for (let index = 0; index < scenario.turns; index += 1) {
      await runQueuedTask(
        HOLDER,
        [task(`turn-${index + 1}`, `message ${index + 1}`, scenario.turnTimeoutMs)],
        options,
      );
      await between[index]?.();
    }
    await scenario.inspect?.(homeDir);
    return turnTops;
  });
}

const hasLine = (top: string | undefined): boolean => top?.includes(SEAT_UNNAMED_LINE) === true;

test("S1 an unnamed seat gets the line on EVERY turn while nobody renames it", async () => {
  const tops = await runTurns({ spawnGeneric: true, turns: 3 });
  assert.deepEqual(tops.map(hasLine), [true, true, true]);
  // Inside the envelope, as its own provider's contribution.
  assert.ok(tops[0]?.startsWith(TURN_CONTEXT_OPEN_TAG));
});

test("S1 a machine-named seat (holder marker == name) is generic too: the line every turn", async () => {
  const tops = await runTurns({
    seatName: "tg-4711",
    autoName: "tg-4711",
    spawnGeneric: true,
    turns: 2,
  });
  assert.deepEqual(tops.map(hasLine), [true, true]);
});

test("S2 the agent renames its OWN seat mid-turn 1 (acpx seats rename) ⇒ no line from turn 2 on", async () => {
  const tops = await runTurns({
    spawnGeneric: true,
    turns: 3,
    turnTimeoutMs: MID_TURN_CLI_TIMEOUT_MS,
    during: (homeDir) => [async () => await renameSeat(homeDir, "Steuererklärung 2026")],
  });
  assert.deepEqual(tops.map(hasLine), [true, false, false]);
});

test("S2 a machine-named seat renamed mid-turn by its agent ⇒ no line from the next turn", async () => {
  const tops = await runTurns({
    seatName: "alpha (fork)",
    autoName: "alpha (fork)",
    spawnGeneric: true,
    turns: 2,
    turnTimeoutMs: MID_TURN_CLI_TIMEOUT_MS,
    during: (homeDir) => [async () => await renameSeat(homeDir, "Quarterly report")],
  });
  assert.deepEqual(tops.map(hasLine), [true, false]);
});

test("S3 a person renames the seat BETWEEN turns 1 and 2 ⇒ turn 2 has no line (the turn-start read)", async () => {
  const tops = await runTurns({
    spawnGeneric: true,
    turns: 3,
    between: (homeDir) => [async () => await renameSeat(homeDir, "Website relaunch")],
  });
  assert.deepEqual(tops.map(hasLine), [true, false, false]);
});

/** The holder record's `seat_auto_name` as stored on disk now (`undefined` = absent). */
async function storedMarker(homeDir: string): Promise<string | undefined> {
  const stored = JSON.parse(await fs.readFile(sessionFilePath(homeDir, HOLDER), "utf8")) as {
    metadata?: Record<string, string>;
  };
  return stored.metadata?.[SEAT_AUTO_NAME_KEY];
}

async function shownNameGeneric(homeDir: string): Promise<boolean> {
  const shown = await runCli(["--format", "json", "seats", "show", SEAT], homeDir);
  assert.equal(shown.code, 0, shown.stderr);
  return (JSON.parse(shown.stdout) as { nameGeneric: boolean }).nameGeneric;
}

test("F1 the agent's OWN mid-turn rename clears the marker, and the owner's turn-end write does not bring it back", async () => {
  const observed: Record<string, unknown> = {};
  const tops = await runTurns({
    seatName: "tg-4711",
    autoName: "tg-4711",
    spawnGeneric: true,
    turns: 2,
    turnTimeoutMs: MID_TURN_CLI_TIMEOUT_MS,
    during: (homeDir) => [
      async () => {
        observed.markerBeforeRename = await storedMarker(homeDir);
        await renameSeat(homeDir, "Quarterly report");
        observed.markerAfterRename = await storedMarker(homeDir);
      },
    ],
    inspect: async (homeDir) => {
      // Two turns of the owner writing its in-memory record (which still held the marker) later:
      observed.markerAfterTurns = await storedMarker(homeDir);
    },
  });
  assert.deepEqual(tops.map(hasLine), [true, false]);
  // CONTROL: the marker really was there before the rename — otherwise "absent" proves nothing.
  assert.equal(observed.markerBeforeRename, "tg-4711");
  assert.equal(observed.markerAfterRename, undefined, "the rename dropped it");
  assert.equal(observed.markerAfterTurns, undefined, "the owner's write-back did not restore it");
});

test("F1 a person renames the seat BACK to the exact machine string ⇒ still not generic, no line", async () => {
  const observed: Record<string, unknown> = {};
  const tops = await runTurns({
    seatName: "tg-4711",
    autoName: "tg-4711",
    spawnGeneric: true,
    turns: 3,
    between: (homeDir) => [
      async () => await renameSeat(homeDir, "Website relaunch"),
      async () => await renameSeat(homeDir, "tg-4711"),
    ],
    inspect: async (homeDir) => {
      observed.nameGeneric = await shownNameGeneric(homeDir);
      observed.marker = await storedMarker(homeDir);
    },
  });
  assert.deepEqual(tops.map(hasLine), [true, false, false], "turn 3 follows the rename-back");
  assert.equal(observed.nameGeneric, false, "`seats show` agrees: the name is the person's now");
  assert.equal(observed.marker, undefined);
});

test("S4 a named seat NEVER gets the line — env says not generic, and the store agrees", async () => {
  const tops = await runTurns({ seatName: "Website relaunch", spawnGeneric: false, turns: 3 });
  assert.deepEqual(tops.map(hasLine), [false, false, false]);
  // Nothing else is armed in this rig, so the whole turn context is absent: the prompt is unchanged.
  assert.deepEqual(tops, [undefined, undefined, undefined]);
});

test("S4 a person-named seat that LOOKS machine-made (no marker) never gets the line", async () => {
  const tops = await runTurns({ seatName: "alpha (fork)", spawnGeneric: false, turns: 2 });
  assert.deepEqual(tops, [undefined, undefined]);
});

test("S4 a stale generic spawn snapshot on a seat that is named in the store: the first turn's read ends it", async () => {
  // The owner was spawned while the seat was generic; a rename landed before its first turn.
  const tops = await runTurns({ seatName: "Website relaunch", spawnGeneric: true, turns: 2 });
  assert.deepEqual(tops, [undefined, undefined]);
});

test("S4 a named seat's prompt is BYTE-IDENTICAL to the undecorated request", async () => {
  const prompt = [{ type: "text" as const, text: "the user's words" }];
  const inert = JSON.stringify(buildPromptRequest("s1", prompt, undefined));
  const named = await resolveTurnContext(
    buildTurnContextRequest({
      sessionId: "acp-s4-bytes",
      agentCommand: "claude",
      sessionEnv: { ACPX_SESSION_RECORD_ID: "r-s4-bytes" },
    }),
  );
  assert.equal(named, undefined);
  assert.equal(JSON.stringify(buildPromptRequest("s1", prompt, undefined, named)), inert);
  // CONTROL: the same request on a generic seat differs.
  const generic = await resolveTurnContext(
    buildTurnContextRequest({
      sessionId: "acp-s4-bytes",
      agentCommand: "claude",
      sessionEnv: { ACPX_SESSION_RECORD_ID: "r-s4-bytes", ACPX_SEAT_NAME_GENERIC: "1" },
    }),
  );
  assert.notEqual(JSON.stringify(buildPromptRequest("s1", prompt, undefined, generic)), inert);
});

test("S5 a failed refresh KEEPS the last value — generic stays generic through an unreadable store", async () => {
  const tops = await runTurns({
    spawnGeneric: true,
    turns: 3,
    // The store goes corrupt after turn 1. A read that answered `generic: false` on failure
    // (`seatNamingForRecord`'s fail-safe) would end the line at turn 2.
    between: () => [
      async () => await fs.writeFile(stampedSeatStoreFileIn(sessionBaseDir()), "{not json"),
    ],
  });
  assert.deepEqual(tops.map(hasLine), [true, true, true]);
});

test("S5 a failed refresh KEEPS the last value — a refreshed `named` beats a stale generic spawn env", async () => {
  // Turn 1 reads the store: renamed mid-turn ⇒ false. Then the store goes corrupt: turn 2's reads
  // fail, and the spawn env still says generic. The LAST VALUE (false) must stand.
  const tops = await runTurns({
    spawnGeneric: true,
    turns: 2,
    turnTimeoutMs: MID_TURN_CLI_TIMEOUT_MS,
    during: (homeDir) => [
      async () => {
        await renameSeat(homeDir, "Named mid-turn");
      },
    ],
    between: () => [
      async () => await fs.writeFile(stampedSeatStoreFileIn(sessionBaseDir()), "{not json"),
    ],
  });
  assert.deepEqual(tops.map(hasLine), [true, false]);
});

test("S5 refreshSeatNameTurnFlag itself: a failed read leaves the flag, a good read replaces it, it never throws", async () => {
  await withTempHome("acpx-seat-name-refresh-", async () => {
    const record = { acpxRecordId: "r-s5", seatId: SEAT };
    const env = { ACPX_SESSION_RECORD_ID: "r-s5" };
    setSeatNameGenericFlag("r-s5", true);
    await fs.mkdir(sessionBaseDir(), { recursive: true });
    await fs.writeFile(stampedSeatStoreFileIn(sessionBaseDir()), "{not json");
    await refreshSeatNameTurnFlag(record);
    assert.equal(seatUnnamedLineForTurnStart(env), SEAT_UNNAMED_LINE, "kept through a failed read");
    // CONTROL: a readable store with the seat named replaces it.
    await fs.rm(seatStorePath(sessionBaseDir()));
    await mintSeatRow(sessionBaseDir(), {
      seatId: SEAT,
      holderId: "r-s5",
      name: "Named",
      createdAt: "2026-11-30T00:00:00.000Z",
      brickId: undefined,
    });
    await refreshSeatNameTurnFlag(record);
    assert.equal(seatUnnamedLineForTurnStart(env), undefined, "a good read replaced it");
  });
});

// ─── S7 — the wire: a real AcpClient, a real spawn env, the mock agent's log ─

const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

async function promptThroughRealClient(seatNameGeneric: boolean): Promise<
  {
    turnContext?: string;
    text?: string;
  }[]
> {
  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "seat-name-line-wire-"));
  const linkDir = path.join(scratchDir, "claude-agent-acp");
  await fs.mkdir(linkDir, { recursive: true });
  const mockLink = path.join(linkDir, "mock-agent.js");
  await fs.symlink(MOCK_AGENT_PATH, mockLink);
  const operationLog = path.join(scratchDir, "ops.jsonl");
  const client = new AcpClient({
    agentCommand: `node ${JSON.stringify(mockLink)} --operation-log ${JSON.stringify(operationLog)}`,
    cwd: scratchDir,
    permissionMode: "approve-reads",
    sessionContext: { seatNameGeneric, acpxRecordId: `wire-${String(seatNameGeneric)}` },
  });
  try {
    await client.start();
    const created = await client.createSession();
    await client.prompt(created.sessionId, "first", { turnContext: true });
    await client.prompt(created.sessionId, "second", { turnContext: true });
    const raw = await fs.readFile(operationLog, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { method?: string; turnContext?: string; text?: string })
      .filter((operation) => operation.method === "session/prompt");
  } finally {
    await client.close().catch(() => {});
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
}

test("S7 the wire: a generic spawn's every turn carries the line as the agent's first block; the user's text follows unmodified", async () => {
  const operations = await promptThroughRealClient(true);
  assert.equal(operations.length, 2);
  for (const [index, operation] of operations.entries()) {
    assert.ok(
      operation.turnContext?.startsWith(TURN_CONTEXT_OPEN_TAG),
      `turn ${index + 1}: envelope first`,
    );
    assert.ok(operation.turnContext?.includes(SEAT_UNNAMED_LINE), `turn ${index + 1}: the line`);
  }
  assert.deepEqual(
    operations.map((operation) => operation.text),
    ["first", "second"],
  );
});

test("S7 the wire (negative): a named spawn's turns carry NO turn context at all", async () => {
  const operations = await promptThroughRealClient(false);
  assert.equal(operations.length, 2);
  assert.deepEqual(
    operations.map((operation) => operation.turnContext),
    [undefined, undefined],
  );
  assert.deepEqual(
    operations.map((operation) => operation.text),
    ["first", "second"],
  );
});
