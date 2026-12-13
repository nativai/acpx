import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseQueueOwnerPayload, runQueueOwnerFromEnv } from "../src/cli/queue/owner-env.js";

describe("parseQueueOwnerPayload", () => {
  it("parses valid payload", () => {
    const parsed = parseQueueOwnerPayload(
      JSON.stringify({
        sessionId: "session-1",
        permissionMode: "approve-reads",
        mcpServers: [
          {
            name: "linear-http",
            type: "http",
            url: "https://example.com/mcp",
          },
          {
            name: "local-stdio",
            type: "stdio",
            command: "./bin/mcp-local",
            args: ["--serve"],
          },
        ],
        ttlMs: 1234,
        maxQueueDepth: 7,
        terminal: false,
        sessionOptions: {
          model: "fast-model",
          allowedTools: ["Read"],
          disallowedTools: ["Skill", "ScheduleWakeup"],
          skills: [],
          maxTurns: 3,
          systemPrompt: "stay concise",
        },
      }),
    );
    assert.equal(parsed.sessionId, "session-1");
    assert.equal(parsed.permissionMode, "approve-reads");
    assert.equal(parsed.ttlMs, 1234);
    assert.equal(parsed.maxQueueDepth, 7);
    assert.equal(parsed.terminal, false);
    assert.deepEqual(parsed.mcpServers, [
      {
        name: "linear-http",
        type: "http",
        url: "https://example.com/mcp",
        headers: [],
        _meta: undefined,
      },
      {
        name: "local-stdio",
        command: "./bin/mcp-local",
        args: ["--serve"],
        env: [],
        _meta: undefined,
      },
    ]);
    assert.equal(parsed.maxQueueDepth, 7);
    assert.deepEqual(parsed.sessionOptions, {
      model: "fast-model",
      allowedTools: ["Read"],
      disallowedTools: ["Skill", "ScheduleWakeup"],
      skills: [],
      maxTurns: 3,
      systemPrompt: "stay concise",
    });
  });

  it("rejects invalid payloads", () => {
    assert.throws(() => parseQueueOwnerPayload("{}"), {
      message: "queue owner payload missing sessionId",
    });
    assert.throws(
      () =>
        parseQueueOwnerPayload(
          JSON.stringify({
            sessionId: "session-1",
            permissionMode: "invalid",
          }),
        ),
      {
        message: "queue owner payload has invalid permissionMode",
      },
    );
    assert.throws(
      () =>
        parseQueueOwnerPayload(
          JSON.stringify({
            sessionId: "session-1",
            permissionMode: "approve-all",
            mcpServers: [{ name: "broken", type: "http", url: 123 }],
          }),
        ),
      {
        message: /Invalid mcpServers\[0\] in queue owner payload\.url: expected non-empty string/,
      },
    );
  });
});

describe("runQueueOwnerFromEnv", () => {
  it("fails when payload env is missing", async () => {
    await assert.rejects(async () => await runQueueOwnerFromEnv({}), {
      message: "missing ACPX_QUEUE_OWNER_PAYLOAD",
    });
  });

  it("removes the payload from the env it was read from (brick 21f9228d)", async () => {
    // A payload that cannot parse makes the run reject before any owner work; the read already
    // happened, so the variable must be gone — and the unrelated control must still be there.
    const env: NodeJS.ProcessEnv = { ACPX_QUEUE_OWNER_PAYLOAD: "not-json", KEEP_ME: "yes" };
    await assert.rejects(async () => await runQueueOwnerFromEnv(env));
    assert.equal("ACPX_QUEUE_OWNER_PAYLOAD" in env, false);
    assert.equal(env.KEEP_ME, "yes");
  });
});
