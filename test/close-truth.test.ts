import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { applyCloseExitCode } from "../src/cli/command-handlers.js";
import { printClosedSessionByFormat } from "../src/cli/output/render.js";
import { recordReadsClosed } from "../src/cli/session/close-record-state.js";
import { closeSession } from "../src/cli/session/session-control.js";
import { readBackRecordClosedState } from "../src/cli/session/terminal-close.js";
import { getPerfMetricsSnapshot, resetPerfMetrics } from "../src/perf-metrics.js";
import { classifyArgv } from "../src/pod/command-classes.js";
import { podStartingRefusal, RoutedCallError } from "../src/pod/pod-refusal.js";
import {
  failLikeAcpx,
  routedBranchHandlers,
  type BranchDeps,
  type RoutedRecord,
} from "../src/pod/routed-branches.js";
import {
  isoNow,
  writeSessionRecord,
  writeSessionRecordWithLifecycle,
} from "../src/session/persistence.js";
import {
  CLOSED_REGRESSION_BLOCKED_COUNTER,
  writeCloseScalarsOnFreshRecord,
} from "../src/session/persistence/repository.js";
import {
  makeSessionRecord,
  sessionFilePath,
  withTempHome,
  writeSessionRecordFile,
} from "./runtime-test-helpers.js";

// brick b10cf6a3 — `sessions close` exits 0 ONLY when the record reads back `closed: true`, and a close that did
// not run says so. One row per guarantee, each with its own negative; the positive control is a REAL close.

type CloseState = Parameters<typeof recordReadsClosed>[0];
const noDrain = { attempted: true, reachedOwner: false, undelivered: [] };

function exitOf(recordClosedState: CloseState): number | string | undefined {
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    applyCloseExitCode(
      { recordClosedState, drain: noDrain } as unknown as Parameters<typeof applyCloseExitCode>[0],
      { acpxRecordId: "s" } as unknown as Parameters<typeof applyCloseExitCode>[1],
      {} as Parameters<typeof applyCloseExitCode>[2],
      () => undefined,
    );
    return process.exitCode;
  } finally {
    process.exitCode = before;
  }
}

const read = (closed: { present: false } | { present: true; value: unknown }): CloseState => ({
  status: "read",
  closed,
  closedAt: { present: false },
});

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

test("row 1 · a read-back of closed:false, an absent key or a non-boolean exits non-zero (6); only closed:true exits 0", () => {
  assert.equal(exitOf(read({ present: true, value: false })), 6, "closed:false");
  assert.equal(exitOf(read({ present: false })), 6, "closed absent");
  assert.equal(exitOf(read({ present: true, value: "true" })), 6, "a string is not the boolean");
  assert.equal(exitOf({ status: "read_failed", error: "ENOENT" }), 6, "unreadable stays 6");
  assert.equal(exitOf(read({ present: true, value: true })), undefined, "closed:true exits 0");
  assert.equal(recordReadsClosed(read({ present: true, value: true })), true);
});

test("row 1 · the named line: text says `session <id> was NOT closed` and why; json carries closeVerified:false; a closed record says neither", async () => {
  const record = makeSessionRecord({
    acpxRecordId: "named-1",
    acpSessionId: "a",
    agentCommand: "agent",
    cwd: "/tmp",
  });
  const survivor = {
    ownerStopped: false,
    ownerStopSkipped: "survived",
    adapterKill: { signalled: false },
  };

  const text = await capture(() =>
    printClosedSessionByFormat(
      record,
      noDrain,
      read({ present: true, value: false }),
      "text",
      survivor,
    ),
  );
  assert.match(
    text.stderr,
    /\[acpx\] session named-1 was NOT closed: the record reads closed: false after the close/,
  );
  assert.match(text.stderr, /owner was not proven stopped \(survived\)/);
  assert.match(text.stderr, /Exit 6\. Repeat `acpx sessions close --session-id named-1`\./);

  const json = await capture(() =>
    printClosedSessionByFormat(
      record,
      noDrain,
      read({ present: true, value: false }),
      "json",
      survivor,
    ),
  );
  const line = JSON.parse(json.stdout.trim().split("\n")[0]) as Record<string, unknown>;
  assert.equal(line.closeVerified, false);
  assert.equal(line.recordClosed, false);
  assert.match(String(line.notClosedReason), /owner was not proven stopped \(survived\)/);

  const ok = await capture(() =>
    printClosedSessionByFormat(record, noDrain, read({ present: true, value: true }), "text"),
  );
  assert.doesNotMatch(ok.stderr, /NOT closed/);
  const okJson = await capture(() =>
    printClosedSessionByFormat(record, noDrain, read({ present: true, value: true }), "json"),
  );
  assert.equal("closeVerified" in JSON.parse(okJson.stdout.trim().split("\n")[0]), false);

  const failed = await capture(() =>
    printClosedSessionByFormat(record, noDrain, { status: "read_failed", error: "boom" }, "text"),
  );
  assert.doesNotMatch(
    failed.stderr,
    /NOT closed/,
    "an unreadable record is unknown, not 'not closed'",
  );
});

test("positive control · a REAL close of an open record exits 0 with closed:true read back", async () => {
  await withTempHome("acpx-test-home-", async (homeDir) => {
    const id = "close-truth-positive";
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: id,
        acpSessionId: `${id}-acp`,
        agentCommand: "agent",
        cwd: homeDir,
      }),
    );
    const closed = await closeSession(id);
    assert.equal(closed.recordClosedState.status, "read");
    assert.equal(recordReadsClosed(closed.recordClosedState), true);
    const before = process.exitCode;
    process.exitCode = undefined;
    try {
      applyCloseExitCode(closed, closed.record, {}, () => undefined);
      assert.equal(process.exitCode, undefined, "exit 0");
    } finally {
      process.exitCode = before;
    }
    const onDisk = JSON.parse(await fs.readFile(sessionFilePath(homeDir, id), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(onDisk.closed, true);
  });
});

test("row 5 · suspect 2: a surviving owner's checkpoint AFTER the close does not reopen the record, and the read-back still says closed:true", async () => {
  await withTempHome("acpx-test-home-", async (homeDir) => {
    resetPerfMetrics();
    const id = "close-truth-survivor";
    const open = makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: `${id}-acp`,
      agentCommand: "agent",
      cwd: homeDir,
      lastSeq: 1,
    });
    await writeSessionRecordFile(homeDir, open);
    // The owner's in-memory copy, taken before the close: closed:false, a newer lastSeq to deliver.
    const survivorCopy = makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: `${id}-acp`,
      agentCommand: "agent",
      cwd: homeDir,
      lastSeq: 9,
    });
    // The close that could not prove the owner stopped: scalars only, onto a fresh read.
    await writeCloseScalarsOnFreshRecord(id, isoNow());
    assert.equal(
      recordReadsClosed(await readBackRecordClosedState(id)),
      true,
      "closed right after the close",
    );

    // The owner's ordinary checkpoint read-preserves `closed` from disk: nothing to refuse, nothing reopened.
    await writeSessionRecord(survivorCopy);
    assert.equal(
      recordReadsClosed(await readBackRecordClosedState(id)),
      true,
      "an ordinary checkpoint after the close leaves closed:true",
    );
    // And the privileged path a misbehaving owner could take — the stale copy without a warrant — is REFUSED and counted.
    const blockedBefore = getPerfMetricsSnapshot().counters[CLOSED_REGRESSION_BLOCKED_COUNTER] ?? 0;
    // (a FRESH stale copy: the ordinary write above merged `closed:true` into the first one, in memory)
    const staleAgain = makeSessionRecord({
      acpxRecordId: id,
      acpSessionId: `${id}-acp`,
      agentCommand: "agent",
      cwd: homeDir,
      lastSeq: 9,
    });
    const { stderr } = await capture(() => writeSessionRecordWithLifecycle(staleAgain));
    assert.match(stderr, /refused a closed:true->false write/);
    assert.equal(
      getPerfMetricsSnapshot().counters[CLOSED_REGRESSION_BLOCKED_COUNTER] ?? 0,
      blockedBefore + 1,
      "the guard counted the survivor's privileged write",
    );
    const after = await readBackRecordClosedState(id);
    assert.equal(
      recordReadsClosed(after),
      true,
      "the record still reads closed:true after the survivor's checkpoint",
    );
    assert.equal(exitOf(after), undefined, "so a re-read exits 0");
  });
});

// ---- rows 2 and 3: the routed refusals of a close -------------------------------------------------------------

const SESSION = "11111111-1111-4111-8111-111111111111";
const RECORD: RoutedRecord = {
  acpxRecordId: SESSION,
  agentCommand: "node /opt/claude-agent-acp/dist/index.js",
};

function routedRig(options: {
  error: Error;
  deleteKind?: "deleted" | "refused" | "unavailable";
  argv?: string[];
}) {
  const deletes: string[] = [];
  const deps: BranchDeps = {
    argv: () => options.argv ?? ["sessions", "close", SESSION],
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
      throw options.error;
    },
    fail: failLikeAcpx,
    stderr: () => undefined,
    deleteAgent: async (key: string) => {
      deletes.push(key);
      return { kind: options.deleteKind ?? "refused" };
    },
  };
  return { deps, deletes };
}

function decisionFor(argv: string[]) {
  const classification = classifyArgv(argv, { builtInAgents: ["claude", "pi", "codex"] });
  assert.equal(classification.kind, "classified");
  return {
    kind: "branch" as const,
    branch: "routed-if-pod" as const,
    classification,
    place: "control" as const,
    output: classification.output,
  };
}

const context = { argv: [] as string[], write: () => undefined, writeStdout: () => undefined };

async function runClose(rig: ReturnType<typeof routedRig>, argv = ["sessions", "close", SESSION]) {
  rig.deps.argv = () => argv;
  let code: number | "proceed" | undefined;
  const { stderr } = await capture(async () => {
    code = await routedBranchHandlers(rig.deps)["routed-if-pod"](decisionFor(argv), context);
  });
  return { code, lines: stderr.trimEnd().split("\n") };
}

test("row 2 · a close during pod turnover exits 75, the token line is BYTE-IDENTICAL, the second sentence says NOT closed, the record is unchanged", async () => {
  await withTempHome("acpx-test-home-", async (homeDir) => {
    await writeSessionRecordFile(
      homeDir,
      makeSessionRecord({
        acpxRecordId: SESSION,
        acpSessionId: "a",
        agentCommand: "agent",
        cwd: homeDir,
      }),
    );
    const file = sessionFilePath(homeDir, SESSION);
    const recordBefore = await fs.readFile(file, "utf8");

    const refusal = podStartingRefusal({ phase: "turnover", wake: SESSION });
    const { code, lines } = await runClose(routedRig({ error: refusal }));

    assert.equal(code, 75);
    assert.equal(lines[0], refusal.stderrLine, "the token line, byte for byte");
    assert.equal(
      lines[0],
      `acpx: REFUSED reason=pod_starting nothing_started=true protocol=1 retry_after_s=3 phase=turnover wake=${SESSION}`,
    );
    assert.match(
      lines.slice(1).join(" "),
      /the session's agent pod is being replaced by a newer one\. Nothing was run;/,
    );
    assert.match(
      lines.slice(1).join(" "),
      new RegExp(
        `session ${SESSION} was NOT closed and its record is unchanged; repeat \`acpx sessions close --session-id ${SESSION}\``,
      ),
    );
    assert.equal(
      await fs.readFile(file, "utf8"),
      recordBefore,
      "the record is byte-for-byte unchanged",
    );
  });
});

test("row 3 · a close on an unreachable pod that is NOT deleted exits 1 with the token line unchanged and `NOT closed` named", async () => {
  for (const deleteKind of ["refused", "unavailable"] as const) {
    const error = new RoutedCallError({
      outcome: "not_run",
      reason: "agent_unreachable",
      callId: "c1",
    });
    const rig = routedRig({ error, deleteKind });
    const { code, lines } = await runClose(rig);
    assert.equal(code, 1, deleteKind);
    assert.equal(lines[0], error.stderrLine, "the token line, byte for byte");
    assert.equal(lines[0], "acpx: ROUTED outcome=not_run reason=agent_unreachable call_id=c1");
    assert.match(
      lines[1] ?? "",
      new RegExp(`^acpx: session ${SESSION} was NOT closed and its record is unchanged; repeat`),
    );
    assert.equal(rig.deletes.length, 1, "the delete was asked once and not confirmed");
  }
});

test("rows 2/3 · JSON mode keeps the token on stderr byte-identical and puts the sentence in the error message", async () => {
  const refusal = podStartingRefusal({ phase: "turnover", wake: SESSION });
  const { code, lines } = await runClose(routedRig({ error: refusal }), [
    "--format",
    "json",
    "sessions",
    "close",
    SESSION,
  ]);
  assert.equal(code, 75);
  assert.deepEqual(lines, [refusal.stderrLine], "json keeps line 1 for a stderr-only reader");
});

test("negative · the sentence is for `sessions close` only, and an unknown outcome (it may have run) is never called NOT closed", async () => {
  const refusal = podStartingRefusal({ phase: "turnover", wake: SESSION });
  const cancel = await runClose(routedRig({ error: refusal }), ["cancel", "--session-id", SESSION]);
  assert.doesNotMatch(cancel.lines.join("\n"), /NOT closed/, "cancel is not a close");

  for (const reason of ["deadline", "connection"]) {
    const unknown = new RoutedCallError({ outcome: "unknown", reason, callId: "c2" });
    const { code, lines } = await runClose(routedRig({ error: unknown }));
    assert.equal(code, 1);
    assert.deepEqual(lines, [unknown.stderrLine], `${reason}: the bare token line, as before`);
  }
});
