import assert from "node:assert/strict";
import test from "node:test";
import {
  exitCodeForOutputErrorCode,
  normalizeOutputError,
} from "../src/acp/error-normalization.js";
import { applyCloseExitCode } from "../src/cli/command-handlers.js";
import { printClosedSessionByFormat } from "../src/cli/output/render.js";
import { recordReadsClosed } from "../src/cli/session/close-record-state.js";
import { CapacityRefusedError } from "../src/errors.js";
import { classifyArgv } from "../src/pod/command-classes.js";
import {
  agentCapRefusal,
  closeNotClosedNote,
  podStartingRefusal,
  refusalForCaller,
  RoutedCallError,
} from "../src/pod/pod-refusal.js";
import {
  failLikeAcpx,
  routedBranchHandlers,
  type BranchDeps,
  type RoutedRecord,
} from "../src/pod/routed-branches.js";
import { makeSessionRecord } from "./runtime-test-helpers.js";

// brick b10cf6a3 — INDEPENDENT TE rows (seat b21d4a4c): cases the implementer's close-truth.test.ts does not hold.
// Each row carries its own negative or positive control in the same test; no product code is altered to make one fire.

const SESSION = "22222222-2222-4222-8222-222222222222";
const RECORD: RoutedRecord = {
  acpxRecordId: SESSION,
  agentCommand: "node /opt/claude-agent-acp/dist/index.js",
};
const NOTE = `acpx: session ${SESSION} was NOT closed and its record is unchanged; repeat \`acpx sessions close --session-id ${SESSION}\`.`;

// atrium's own readers (acpx-ui server/podOutcome.ts:28-29, server/capacityRefusalToken.ts:9), copied verbatim.
const ATRIUM_ROUTED_RE = /^acpx: ROUTED (.*)$/m;
const ATRIUM_REFUSED_RE = /^acpx: REFUSED (.*)$/m;

async function capture<T>(run: () => Promise<T> | T): Promise<{ stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return { stdout, stderr };
}

function rig(error: Error, deleteKind: "deleted" | "refused" | "unavailable" = "refused") {
  const deletes: string[] = [];
  const deps: BranchDeps = {
    argv: () => ["sessions", "close", SESSION],
    env: { PATH: "/usr/bin" },
    cwd: () => "/workspace",
    isTty: () => false,
    readStdin: async () => "",
    resolveTarget: async () => SESSION,
    loadRecord: async () => RECORD,
    harnessOf: () => "claude",
    lookup: async () => ({ state: "exists", uid: "u", ready: true }),
    leasePodUid: async () => "33333333-3333-4333-8333-333333333333",
    releases: () => ({ ok: true, releases: { acpx: "r1" } }),
    admissionClass: () => "delivery",
    run: async () => {
      throw error;
    },
    fail: failLikeAcpx,
    stderr: () => undefined,
    deleteAgent: async (key: string) => {
      deletes.push(key);
      return { kind: deleteKind };
    },
  };
  return { deps, deletes };
}

async function runRouted(deps: BranchDeps, argv: string[]) {
  deps.argv = () => argv;
  const classification = classifyArgv(argv, { builtInAgents: ["claude", "pi", "codex"] });
  assert.equal(classification.kind, "classified");
  const decision = {
    kind: "branch" as const,
    branch: "routed-if-pod" as const,
    classification,
    place: "control" as const,
    output: classification.output,
  };
  let code: number | "proceed" | undefined;
  const out = await capture(async () => {
    code = await routedBranchHandlers(deps)["routed-if-pod"](decision, {
      argv: [],
      write: () => undefined,
      writeStdout: () => undefined,
    });
  });
  return { code, ...out };
}

test("TE-1 · json mode, ROUTED not_run agent_unreachable (delete refused): stderr is EXACTLY the token line, stdout's error carries the note, exit 1", async () => {
  const error = new RoutedCallError({
    outcome: "not_run",
    reason: "agent_unreachable",
    callId: "c9",
  });
  const r = rig(error, "refused");
  const { code, stdout, stderr } = await runRouted(r.deps, [
    "--format",
    "json",
    "sessions",
    "close",
    SESSION,
  ]);
  assert.equal(code, 1);
  assert.equal(stderr, "acpx: ROUTED outcome=not_run reason=agent_unreachable call_id=c9\n");
  assert.doesNotMatch(stderr, /NOT closed/, "the note never reaches a stderr-only json reader");
  assert.match(
    stdout,
    /was NOT closed and its record is unchanged/,
    "the json error message names it",
  );
  assert.equal(r.deletes.length, 1);
});

test("TE-2 · a ROUTED not_run token with `tool=` keeps every field byte-identical and still gets the note; the instance fields survive the rebuild", () => {
  const before = new RoutedCallError({
    outcome: "not_run",
    reason: "release_unresolved",
    callId: "c3",
    tool: "acpx",
  });
  const after = closeNotClosedNote(before, SESSION) as RoutedCallError;
  assert.ok(after instanceof RoutedCallError);
  // the literal as origin/dev b8e21186 builds it (pod-refusal.ts constructor, unchanged template)
  assert.equal(
    after.stderrLine,
    "acpx: ROUTED outcome=not_run reason=release_unresolved tool=acpx call_id=c3",
  );
  assert.equal(after.stderrLine, before.stderrLine);
  assert.deepEqual(
    [after.outcome, after.reason, after.callId, after.tool, after.retryable],
    [before.outcome, before.reason, before.callId, before.tool, before.retryable],
  );
  assert.equal(after.message, `${before.stderrLine}\n${NOTE}`);
  // control: the un-noted error's message is the bare token line, as on origin/dev
  assert.equal(before.message, before.stderrLine);
});

test("TE-3 · a CapacityRefusedError rebuilt for a close: token, exit 75, retryable and EVERY detail field but `message` are identical", () => {
  const chosen = refusalForCaller(podStartingRefusal({ phase: "turnover", wake: SESSION }), [
    "sessions",
    "close",
    SESSION,
  ]);
  const noted = closeNotClosedNote(chosen, SESSION) as CapacityRefusedError;
  assert.ok(noted instanceof CapacityRefusedError);
  assert.equal(noted.stderrLine, chosen.stderrLine);
  assert.equal(
    noted.stderrLine,
    `acpx: REFUSED reason=pod_starting nothing_started=true protocol=1 retry_after_s=3 phase=turnover wake=${SESSION}`,
  );
  const { message: m1, ...restBefore } = chosen.capacityRefusal;
  const { message: m2, ...restAfter } = noted.capacityRefusal;
  assert.deepEqual(restAfter, restBefore, "every detail field but message");
  assert.notEqual(m2, m1);
  assert.ok(String(m2).endsWith(NOTE), "message = the old sentences + the note");
  assert.equal(
    noted.message,
    `${noted.stderrLine}\n${String(m2)}`,
    "message = token \\n sentences",
  );
  const normalized = normalizeOutputError(noted, { origin: "cli" });
  assert.equal(exitCodeForOutputErrorCode(normalized.code), 75);
  assert.equal(noted.retryable, true);
});

test("TE-4 · every nothing-started refusal a close can meet carries the note (phase=starting, unfit, agent_cap), not only turnover", () => {
  const shapes: CapacityRefusedError[] = [
    podStartingRefusal({ phase: "starting", wake: SESSION }),
    podStartingRefusal({ phase: "unfit", wake: SESSION }),
    agentCapRefusal({ live: 4, cap: 4, box: "devbox", why: "cap", wake: SESSION }),
  ];
  for (const shape of shapes) {
    const noted = closeNotClosedNote(shape, SESSION) as CapacityRefusedError;
    assert.equal(noted.stderrLine, shape.stderrLine, shape.stderrLine);
    assert.ok(noted.message.endsWith(NOTE), shape.stderrLine);
  }
  // negative: something that is neither shape is returned as it is (the same object)
  const other = new Error("boom");
  assert.equal(closeNotClosedNote(other, SESSION), other);
});

test("TE-5 · text mode: atrium's own line-anchored readers capture EXACTLY the token, and the note line matches neither reader", async () => {
  for (const error of [
    podStartingRefusal({ phase: "turnover", wake: SESSION }),
    new RoutedCallError({ outcome: "not_run", reason: "agent_unreachable", callId: "c4" }),
  ]) {
    const { stderr, code } = await runRouted(rig(error).deps, ["sessions", "close", SESSION]);
    const re = error instanceof RoutedCallError ? ATRIUM_ROUTED_RE : ATRIUM_REFUSED_RE;
    const m = re.exec(stderr);
    assert.ok(m, "atrium finds the token");
    assert.equal(
      `acpx: ${error instanceof RoutedCallError ? "ROUTED" : "REFUSED"} ${m[1]}`,
      error.stderrLine,
    );
    const tokenish = stderr.split("\n").filter((l) => /^acpx: (ROUTED|REFUSED) /.test(l));
    assert.equal(tokenish.length, 1, "exactly one token-shaped line");
    assert.match(stderr, /was NOT closed/);
    assert.equal(code, error instanceof RoutedCallError ? 1 : 75);
  }
});

test("TE-6 · unreachable pod whose delete the broker CONFIRMED proceeds to the local close silently (unchanged path): no token, no note", async () => {
  const error = new RoutedCallError({
    outcome: "not_run",
    reason: "agent_unreachable",
    callId: "c5",
  });
  const r = rig(error, "deleted");
  const { code, stderr, stdout } = await runRouted(r.deps, ["sessions", "close", SESSION]);
  assert.equal(code, "proceed");
  assert.equal(stderr, "");
  assert.equal(stdout, "");
  assert.equal(r.deletes.length, 1);
});

test("TE-7 · --fail-on-undelivered on a close that is NOT closed exits 3 (still non-zero), and 0 never survives either fault", () => {
  const before = process.exitCode;
  const run = (closed: boolean, undelivered: number, failOnUndelivered: boolean) => {
    process.exitCode = undefined;
    applyCloseExitCode(
      {
        recordClosedState: {
          status: "read",
          closed: { present: true, value: closed },
          closedAt: { present: false },
        },
        drain: {
          attempted: true,
          reachedOwner: true,
          undelivered: Array.from({ length: undelivered }, (_, i) => ({ messageId: `m${i}` })),
        },
      } as unknown as Parameters<typeof applyCloseExitCode>[0],
      { acpxRecordId: "s" } as unknown as Parameters<typeof applyCloseExitCode>[1],
      { failOnUndelivered } as Parameters<typeof applyCloseExitCode>[2],
      () => undefined,
    );
    return process.exitCode;
  };
  try {
    assert.equal(
      run(false, 1, true),
      3,
      "not closed + undelivered + flag: 3 (the flag's code wins)",
    );
    assert.equal(run(false, 1, false), 6, "not closed + undelivered, no flag: 6");
    assert.equal(
      run(true, 1, false),
      undefined,
      "closed + undelivered, no flag: 0 (custody default untouched)",
    );
    assert.equal(run(true, 0, true), undefined, "closed, nothing undelivered: 0");
  } finally {
    process.exitCode = before;
  }
});

test("TE-8 · text output of a NOT-closed close with a surviving owner: the NOT-closed line precedes the owner line and names the exit the process really gets", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "te8",
    acpSessionId: "a",
    agentCommand: "agent",
    cwd: "/tmp",
  });
  const state = {
    status: "read" as const,
    closed: { present: true as const, value: false },
    closedAt: { present: false as const },
  };
  assert.equal(recordReadsClosed(state), false);
  const { stdout, stderr } = await capture(() =>
    printClosedSessionByFormat(
      record,
      { attempted: true, reachedOwner: false, undelivered: [] },
      state,
      "text",
      { ownerStopped: false, ownerStopSkipped: "survived", adapterKill: { signalled: false } },
    ),
  );
  assert.equal(stdout, "te8\nclosed: false (read back from record te8)\n");
  const lines = stderr.trimEnd().split("\n");
  assert.match(
    lines[0] ?? "",
    /^\[acpx\] session te8 was NOT closed: .* Exit 6\. Repeat `acpx sessions close --session-id te8`\.$/,
  );
  assert.match(lines[1] ?? "", /^\[acpx\] queue owner of te8 was NOT stopped \(survived\)/);
});
