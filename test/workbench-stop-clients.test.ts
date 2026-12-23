// brick be6af6a4 — which local processes a Stop takes for the session's `workbench-exec` clients. REAL processes in
// one process table, as two sessions share one on a box without pods: only the session's own client may be found.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { findWorkbenchClients } from "../src/cli/session/workbench-clients.js";
import { readEntry, waitFor } from "./reap-rig.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acpx-stop-clients-"));
const children: ChildProcess[] = [];

after(() => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A waiting bash whose argv[1] is `name`; `record` is the session it says it belongs to. */
async function client(name: string, record: string | undefined): Promise<number> {
  const script = path.join(dir, name);
  fs.writeFileSync(script, "echo up\nwhile :; do read -r -t 60 _ || exit; done\n");
  const { ACPX_SESSION_RECORD_ID: _own, ...env } = process.env;
  const child = spawn("bash", [script], {
    env: record === undefined ? env : { ...env, ACPX_SESSION_RECORD_ID: record },
    stdio: ["pipe", "pipe", "ignore"],
  });
  children.push(child);
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  await waitFor(() => (out.includes("up") ? true : undefined), `the client ${name}`);
  assert.equal(readEntry(child.pid ?? 0)?.comm, "bash");
  return child.pid ?? 0;
}

test("a Stop finds its own session's client, and never another session's, a longer id's or one without an id", async () => {
  const record = randomUUID();
  const other = randomUUID();
  const own = await client("workbench-exec", record);
  const theirs = await client("workbench-exec", other);
  await client("workbench-exec", `${record}-2`);
  await client("workbench-exec", undefined);
  await client("some-tool", record); // ours, but no client
  const found = (id: string) => findWorkbenchClients(id, 0).map((entry) => entry.pid);
  assert.deepEqual(found(record), [own]);
  assert.deepEqual(
    found(other),
    [theirs],
    "each session finds its own: the others were really there",
  );
  assert.deepEqual(found(randomUUID()), []);
});
