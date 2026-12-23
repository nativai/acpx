import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { findProcessTableReaders } from "./pod-source-scan.js";

// Block A11 / A-67 row 67.5 (the process-table check): every file of `src/` that reads this host's
// process table — `/proc`, `kill(pid, 0)`, or one of the census / liveness helpers — either asks
// `localProofScope` (a session verdict) or is on the REVIEWED list below with the reason it needs no
// scope. The scan finds its subjects; nothing is registered. ⚠️ A NEW READER IS RED UNTIL IT IS EITHER
// SCOPED OR REVIEWED HERE — adding it to the list is a judgement a reviewer must be able to read.

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

const OWN_PROCESS =
  "reads this process's or its container's own facts, not a verdict about a session";
const CAPACITY =
  "accounts for THIS machine's memory and processes (capacity, governor); acts on this host's own processes and passes no verdict about a session's record";
const PRIMITIVE =
  "primitive: answers for the reader's own pid namespace; its callers are scoped or listed";
const C3 = "lock-holder or lease judgement: C3.2 / C3.3 rules, not the A-67 bullet";

export const REVIEWED: Record<string, string> = {
  "acp/auth-env.ts": `PID 1's environ for pod facts: ${OWN_PROCESS}`,
  "acp/client-process.ts": `WSL detection: ${OWN_PROCESS}`,
  "acp/codex-pool-home.ts": `/proc/self/mountinfo, is ~/.codex a mount: ${OWN_PROCESS}`,
  "acp/terminal-manager.ts": "probes the terminals THIS process started (its own children)",
  "capacity/build.ts": CAPACITY,
  "capacity/cgroup.ts": CAPACITY,
  "capacity/governor/classify.ts": CAPACITY,
  "capacity/governor/main.ts": CAPACITY,
  "capacity/governor/notify.ts": CAPACITY,
  "capacity/governor/run.ts": CAPACITY,
  "capacity/governor/scan.ts": CAPACITY,
  "capacity/governor/status.ts": CAPACITY,
  "capacity/leases.ts": CAPACITY,
  "capacity/ledger.ts": `boot identity from /proc/1/stat: ${OWN_PROCESS}`,
  "capacity/owners.ts": CAPACITY,
  "capacity/reading.ts": CAPACITY,
  "capacity/run-build.ts": CAPACITY,
  "cli/governor-command.ts": CAPACITY,
  "cli/lease-removal-command.ts":
    'A-71 `sessions unparsable-leases`: reads /proc/stat btime and the /proc/1/stat and /proc/self/stat starttimes only to date the CONTROL pod\'s start for its age rule, and passes no verdict about any process\'s liveness or ownership. ⚠️ Inside an agent pod /proc/1/stat dates the AGENT pod\'s start, so the verb must never run there: it is CONTROL-POD ONLY — command-classes entry `sessions unparsable-leases` is class control-store + controlPodOnly, so an agent pod refuses it `control_pod_only` before it runs (pinned by `test/pod-command-classes.test.ts` "A-71: `sessions unparsable-leases` is control-store and controlPodOnly" and the A-7 row of `test/pod-placement.test.ts`), and readControlPodStart itself answers "not the control pod" on any other place (`test/lease-removal.test.ts`) — an unknown start removes nothing',
  "cli/prompt-routing.ts":
    "capacity admission's owner-tree check: a lease scan and this host's own tree (R12)",
  "cli/queue/ipc.ts": C3,
  "cli/queue/lease-store.ts": C3,
  "cli/session/owner-task-reap.ts":
    "createOwnerTaskReaper runs inside the owner (its own pid, its own pod); the close-side export clearBackgroundTaskChipAfterReap reads no table",
  "acp/harness-config-dir.ts":
    "releases a per-session config dir under THIS host's tmpdir when no holder pid is live; the dir and the holder pids are on the same host by construction (root = tmpdir())",
  "process-signal.ts":
    "signals a recorded pid only on a full birth-identity match in the reader's own pid namespace; another pod's pid reads unknown and is never signalled",
  "session/persistence/identity-file-lock.ts": C3,
  "cli/session/queue-owner-runtime.ts": `/proc/self/stat: ${OWN_PROCESS}`,
  "cli/session/session-control.ts": `walks this process's own parent chain: ${OWN_PROCESS}`,
  "cli/session/session-jobs-script.ts":
    'the text of a script. In the workbench it reads that pod\'s table. In this one it takes only processes with exactly its own session\'s record id in their environ, without the agent\'s tree, another queue owner, ssh and the browser; it ends only ids it was given, whose own seat is this one, by pid and start ticks (`test/session-jobs-script.test.ts`, rows "own shell", "no proof" and "a detached job")',
  "cli/session/workbench-clients.ts":
    "runs in the owner, in the session's own pod, or in `acpx jobs end` where there is no owner: it takes only `workbench-exec` clients with exactly its own record id in their environ, and their ssh by pid and start ticks (`test/workbench-stop-clients.test.ts`); it signals none of them",
  "cli/session/workbench-end-script.ts":
    "the text of a script, in two parts. The ending step runs in the WORKBENCH only and reads that pod's table: it ends a process only with exactly the stopped session's record id in its environ, an sshd as its parent and its caller's pipe closed (`test/workbench-end-script.test.ts` rows 3 to 5 and 21 to 24). The shared part reads the table for `session-jobs-script.ts` too, there also this host's: it picks nothing itself, and checks pid and start ticks before every signal",
  "pod/placement.ts": `PID 1's environ for pod facts (A-26): ${OWN_PROCESS}`,
  "process-identity.ts": PRIMITIVE,
  "process-liveness.ts": PRIMITIVE,
  "process-population.ts": `${PRIMITIVE}; its only caller, the seat backfill, hands it to a scoped sweep`,
  "process-tree-reap.ts":
    "reaps the calling owner's own process group and descendants by birth identity",
  "runtime/engine/reconnect.ts":
    "the public runtime library reconnects an adapter THIS process started; home-only",
  "session/persistence/record-file-lock.ts": C3,
  "session/seat-backfill.ts":
    "passes the census to sweepAbandonedSessionRecords, which scopes every record before a verdict",
  "session/session.ts": "re-export of isProcessAlive only",
  "spawn-ledger.ts":
    "control-pod-only ledger of spawns on this host (A7); pid proofs about its own spawns",
};

test("every reader of this host's process table is scoped or reviewed — and the reviewed list is not stale", () => {
  const { scoped, unscoped } = findProcessTableReaders(SRC_ROOT);
  assert.deepEqual(
    unscoped.filter((file) => REVIEWED[file] === undefined),
    [],
    "a new reader of the process table: ask localProofScope, or review it into REVIEWED with a reason",
  );
  assert.deepEqual(
    Object.keys(REVIEWED).filter((file) => !unscoped.includes(file)),
    [],
    "a REVIEWED entry that no longer reads the process table, or that has become scoped: remove it",
  );
  assert.deepEqual(
    scoped,
    [
      "cli/session/owner-exit-transcript-reap.ts",
      "cli/transcripts-dedup.ts",
      "config/transcript-dedup.ts",
      "session/abandoned-record-sweep.ts",
      "session/archive/liveness.ts",
      "session/export.ts",
    ],
    "the scoped sites",
  );
});

test("the scan is RED on a planted /proc walk and a planted kill(pid, 0), clean once scoped; a comment is not a reader", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a11-procscan-"));
  fs.writeFileSync(
    path.join(root, "walk.ts"),
    'import fs from "node:fs";\nfs.readdirSync("/proc");\n',
  );
  fs.writeFileSync(
    path.join(root, "probe.ts"),
    "export const alive = (pid: number) => process.kill(pid, 0);\n",
  );
  fs.writeFileSync(path.join(root, "census.ts"), "const scan = scanLiveProcesses();\n");
  fs.writeFileSync(path.join(root, "nested.ts"), "process.kill(Number(entry.pid), 0);\n");
  fs.writeFileSync(
    path.join(root, "helper.ts"),
    "const state = observeProcessIncarnation(pid, id);\n",
  );
  fs.writeFileSync(
    path.join(root, "scoped.ts"),
    'const scope = await localProofScope(id);\nfs.readdirSync("/proc");\n',
  );
  fs.writeFileSync(
    path.join(root, "comment.ts"),
    "// walks /proc and calls kill(pid, 0)\nexport const x = 1;\n",
  );
  const { scoped, unscoped } = findProcessTableReaders(root);
  assert.deepEqual(unscoped, ["census.ts", "helper.ts", "nested.ts", "probe.ts", "walk.ts"]);
  assert.deepEqual(scoped, ["scoped.ts"]);
});
