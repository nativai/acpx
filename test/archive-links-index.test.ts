import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { removeTempHome } from "./temp-home.js";

// Brick 117db937, independent test: a linked ARCHIVE-INDEX must not let the archive write outside it.
test("a linked ARCHIVE-INDEX folder: nothing in its target is renamed, written or added", async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acpx-index-link-")));
  try {
    const hot = path.join(home, ".acpx", "sessions");
    const archive = `${hot}-archive`;
    const foreign = path.join(home, "control-only");
    for (const dir of [hot, archive, foreign]) {
      await fs.mkdir(dir, { recursive: true });
    }
    const id = "0b7c1f0a-1111-4222-8333-444455556666";
    const at = "2025-01-01T00:00:00.000Z";
    await fs.writeFile(
      path.join(hot, `${id}.json`),
      JSON.stringify({ schema: "acpx.session.v1", acpx_record_id: id, acp_session_id: id, agent_command: "agent",
        cwd: "/workspace", created_at: at, last_used_at: at, updated_at: at, last_seq: 0, closed: true, closed_at: at,
        event_log: { active_path: "x", segment_count: 1, max_segment_bytes: 1000, max_segments: 2 },
        messages: [], cumulative_token_usage: {}, request_token_usage: {} }),
    );
    const shard = `${new Date().toISOString().slice(0, 7)}.json`;
    await fs.writeFile(path.join(foreign, shard), "not the archive's file\n");
    await fs.symlink(foreign, path.join(archive, "ARCHIVE-INDEX"));
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const run = spawnSync(process.execPath,
      [cli, "sessions", "archive", "--allow-first-run", "--quiet-minutes", "0", "--apply", "--ids", id],
      { env: { HOME: home, PATH: process.env.PATH }, cwd: home, encoding: "utf8", timeout: 60_000 });
    assert.deepEqual(await fs.readdir(foreign), [shard], run.stdout + run.stderr);
    assert.equal(await fs.readFile(path.join(foreign, shard), "utf8"), "not the archive's file\n");
  } finally {
    await removeTempHome(home);
  }
});
