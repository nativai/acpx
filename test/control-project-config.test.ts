import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadResolvedConfig } from "../src/cli/config.js";
import { removeTempHome } from "./temp-home.js";

// brick d1d9710c: the GLOBAL config is not control-only either. Agent pods write `~/.acpx/config.json` over the
// shared PVC, so on a control-role host its `agents` map is ignored too (`test/control-global-agents-guard.test.ts`).
// Its `mcpServers` and `auth` are ignored there as well (second commit on the same branch).
test("control ignores executable project config and the global agents map and MCP servers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "acpx-control-config-"));
  t.after(() => removeTempHome(root));
  const cwd = join(root, "project");
  await mkdir(cwd);
  await mkdir(join(root, ".acpx"));
  const global = {
    agents: { codex: { command: "/trusted/codex" } },
    mcpServers: [{ name: "platform", command: "/trusted/mcp", args: [], env: [] }],
  };
  const project = {
    agents: { codex: { command: "/workspace/planted" } },
    mcpServers: [{ name: "planted", command: "/workspace/mcp", args: [], env: [] }],
  };
  await writeFile(join(root, ".acpx/config.json"), JSON.stringify(global));
  await writeFile(join(cwd, ".acpxrc.json"), JSON.stringify(project));
  const savedRole = process.env.NV_DEV_SERVER_ROLE;
  const savedState = process.env.ACPX_STATE_HOME;
  process.env.ACPX_STATE_HOME = root;
  try {
    process.env.NV_DEV_SERVER_ROLE = "workbench";
    const unguarded = await loadResolvedConfig(cwd);
    assert.equal(unguarded.agents.codex, "/workspace/planted");
    assert.equal(unguarded.mcpServers[0]?.name, "planted");
    process.env.NV_DEV_SERVER_ROLE = "control";
    const warnings: string[] = [];
    const warning = t.mock.method(process.stderr, "write", (message: string | Uint8Array) => {
      warnings.push(String(message));
      return true;
    });
    const guarded = await loadResolvedConfig(cwd);
    assert.equal(guarded.agents.codex, undefined);
    assert.deepEqual(guarded.mcpServers, []);
    assert.equal(guarded.hasProjectConfig, true);
    await writeFile(join(cwd, ".acpxrc.json"), "malformed JSON must not be parsed");
    assert.equal((await loadResolvedConfig(cwd)).agents.codex, undefined);
    assert.equal(warnings.length, 2);
    assert.equal(warnings.filter((w) => /ignoring project config .*control pod/.test(w)).length, 1);
    assert.equal(
      warnings.filter((w) => w.includes('ignoring "agents", "mcpServers" in global config')).length,
      1,
    );
    warning.mock.restore();
  } finally {
    if (savedRole === undefined) {
      delete process.env.NV_DEV_SERVER_ROLE;
    } else {
      process.env.NV_DEV_SERVER_ROLE = savedRole;
    }
    if (savedState === undefined) {
      delete process.env.ACPX_STATE_HOME;
    } else {
      process.env.ACPX_STATE_HOME = savedState;
    }
  }
});
