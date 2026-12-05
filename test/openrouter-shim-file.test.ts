import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { shimFileFor, spawnOpenRouterShim } from "../src/acp/openrouter-shim.js";
import { OPENROUTER_SHIM_CODE } from "../src/config/openrouter-shim-code.js";
import { removeTempHomeSync } from "./temp-home.js";

// M1 TE finding F-2: every acpx build used to write its shim to ONE fixed path,
// `/tmp/acpx-or-shim/shim.mjs`, so during a box refresh a new process could
// execute the old build's shim (sending a gateway box's Claude turn and key to
// openrouter.ai) and an old process the new one (refusing to start). The file is
// now content-addressed; these rows prove each code only ever executes itself.

const CODE_A = 'process.stdout.write("shim-A")\n';
const CODE_B = 'process.stdout.write("shim-B")\n';

function run(file: string): string {
  const result = spawnSync(process.execPath, [file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("F-2 · two shim codes get two files, named by their content digest", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "acpx-shim-file-"));
  try {
    const a = shimFileFor(CODE_A, dir);
    const b = shimFileFor(CODE_B, dir);
    assert.notEqual(a, b);
    const digest = (code: string) => createHash("sha256").update(code).digest("hex").slice(0, 16);
    assert.equal(path.basename(a), `shim-${digest(CODE_A)}.mjs`);
    assert.equal(path.basename(b), `shim-${digest(CODE_B)}.mjs`);
    assert.equal(readFileSync(a, "utf8"), CODE_A);
    assert.equal(readFileSync(b, "utf8"), CODE_B);
    // Atomic write: nothing but the two published files is left behind.
    assert.deepEqual(readdirSync(dir).toSorted(), [path.basename(a), path.basename(b)].toSorted());
  } finally {
    removeTempHomeSync(dir);
  }
});

test("F-2 · the refresh interleaving: A written, B written, A's spawn still executes A", () => {
  // The exact sequence that broke on the fixed path: an old process resolves its
  // file, a new build writes its own, the old process then spawns.
  const dir = mkdtempSync(path.join(os.tmpdir(), "acpx-shim-file-"));
  try {
    const a = shimFileFor(CODE_A, dir);
    const b = shimFileFor(CODE_B, dir);
    assert.equal(run(a), "shim-A");
    assert.equal(run(b), "shim-B");
    // …and resolving A again after B changes nothing for either.
    assert.equal(run(shimFileFor(CODE_A, dir)), "shim-A");
    assert.equal(run(b), "shim-B");
  } finally {
    removeTempHomeSync(dir);
  }
});

test("F-2 · a file at the digest path that does not hold the code (torn, tampered) is rewritten", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "acpx-shim-file-"));
  try {
    const a = shimFileFor(CODE_A, dir);
    writeFileSync(a, CODE_B.slice(0, 10));
    assert.equal(shimFileFor(CODE_A, dir), a);
    assert.equal(readFileSync(a, "utf8"), CODE_A);
    assert.equal(run(a), "shim-A");
  } finally {
    removeTempHomeSync(dir);
  }
});

test("F-2 · a real shim spawn executes the file named after THIS build's shim code", async () => {
  const shim = await spawnOpenRouterShim("sk-or-v1-TESTONLY-0", "z-ai/glm-5.3-flash", {
    upstreamBase: "http://127.0.0.1:9/api/v1",
  });
  try {
    const expected = shimFileFor(OPENROUTER_SHIM_CODE);
    const digest = createHash("sha256").update(OPENROUTER_SHIM_CODE).digest("hex").slice(0, 16);
    assert.equal(path.basename(expected), `shim-${digest}.mjs`);
    assert.equal(readFileSync(expected, "utf8"), OPENROUTER_SHIM_CODE);
    // The spawned child runs that file: its executable path is the digest name.
    const target = readFileSync(`/proc/${shim.pid}/cmdline`, "utf8").split("\0")[1];
    assert.equal(target, expected);
  } finally {
    shim.stop();
  }
});
