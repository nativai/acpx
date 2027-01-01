// brick 6f461fe4 — a turn cut before its prompt reached the adapter must not be logged as submitted.
//
// The field case (consol-stack 7781a8ca, creation prompt 60bb9c91): the queue owner switched the
// session sub5 → sub7 at turn start and replaced its adapter client; the replacement connects cold
// (initialize, then session/resume — slow on an account that never held the conversation). A close
// landed in that connect. The model never got the prompt (no `session/prompt` frame, no reply), yet
// `messages.ndjson` held a User row for it and the stream an `acpx/turn active`: the transcript
// claimed a submission that never happened, and the connect's own frames never reached the stream.
//
// ⚠️ WHY REAL PROCESSES. The loss is an owner and its adapter dying inside the connect, so every
// row runs the real CLI, a real queue owner and a real adapter process (the mock, launched from a
// `claude-agent-acp/` path so the Claude-family seam engages as in production). The adapter's
// `initialize` is HELD while a file exists, so the connect is a window a close can land in, as the
// slow cold resume was in the field. A hold, not a delay: under load a fixed delay let the connect
// finish before the close, and the row then measured nothing.
//
// The probe server answers the subscription usage probe: `dflt` (the registry default) is at 95 %
// of its 5h window, `target` at 10 %, so selection moves an auto-subscription session off `dflt`
// before its first turn (the swap); with auto-subscription off there is no swap (the control).
import "./install-owner-reaper.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scopeHarnessConfigDirRootForCli } from "./config-dir-root-isolation.js";
import { removeTempHome } from "./temp-home.js";

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));
const CLOSE_DRAIN_TIMEOUT_MS = "500";
const WAIT_MS = 60_000;

type CliRunResult = { code: number | null; stdout: string; stderr: string };

type Rig = {
  homeDir: string;
  cwd: string;
  /** While this file exists, every adapter's `initialize` waits (the rows that hold the connect). */
  holdFile: string;
  cli: (args: string[]) => Promise<CliRunResult>;
};

function startProbeServer(): Promise<{ server: Server; url: string }> {
  const fiveHour: Record<string, string> = { "token-dflt": "0.95", "token-target": "0.1" };
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      const token = (request.headers.authorization ?? "").replace(/^Bearer\s+/iu, "");
      const utilization = fiveHour[token];
      if (utilization === undefined) {
        response.writeHead(500).end("{}");
        return;
      }
      response
        .writeHead(200, {
          "anthropic-ratelimit-unified-5h-utilization": utilization,
          "anthropic-ratelimit-unified-7d-utilization": "0.1",
          "anthropic-ratelimit-unified-7d-reset": "1893456000",
        })
        .end("{}");
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert(address && typeof address === "object");
      resolve({ server, url: `http://127.0.0.1:${address.port}/v1/messages` });
    });
  });
}

async function runCli(
  rig: { homeDir: string; cwd: string; probeUrl: string },
  args: string[],
): Promise<CliRunResult> {
  return await new Promise<CliRunResult>((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: rig.homeDir,
      ACPX_STATE_HOME: rig.homeDir,
      ACPX_NO_CATALOGUE_WARM: "1",
      CLAUDE_MESSAGES_ENDPOINT: rig.probeUrl,
    };
    for (const key of Object.keys(env)) {
      // The launching agent's own session/subscription identity must not reach the rig.
      if (
        key.startsWith("ACPX_SESSION_") ||
        key.startsWith("ACPX_PARENT_") ||
        key.startsWith("ACPX_EFFECTIVE_") ||
        key.startsWith("ACPX_SEAT") ||
        key.startsWith("ACPX_BRICK") ||
        key === "ACPX_SUBSCRIPTION" ||
        key === "ACPX_SUBSCRIPTION_AUTO_SELECT" ||
        key === "ACPX_OWNER_LOG" ||
        key === "ACPX_TASK_FOLDER" ||
        key === "CLAUDE_CONFIG_DIR"
      ) {
        delete env[key];
      }
    }
    scopeHarnessConfigDirRootForCli(args, env, rig.homeDir);
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      cwd: rig.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.stdin.end();
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "acpx-turn-cut-"));
  const { server, url } = await startProbeServer();
  try {
    const cwd = path.join(homeDir, "workspace");
    await fs.mkdir(cwd, { recursive: true });
    const adapterDir = path.join(homeDir, "claude-agent-acp", "dist");
    await fs.mkdir(adapterDir, { recursive: true });
    const adapterPath = path.join(adapterDir, "index.js");
    await fs.symlink(MOCK_AGENT_PATH, adapterPath);
    const holdFile = path.join(homeDir, "hold-initialize");
    const command = [
      "node",
      adapterPath,
      "--claude-agent-acp",
      "--supports-load-session",
      "--initialize-hold-file",
      holdFile,
    ].join(" ");
    await fs.mkdir(path.join(homeDir, ".acpx"), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, ".acpx", "config.json"),
      `${JSON.stringify({ agents: { claude: { command } } }, null, 2)}\n`,
    );
    const subsDir = path.join(homeDir, ".acpx", "subscriptions");
    for (const id of ["dflt", "target"]) {
      await fs.mkdir(path.join(subsDir, id), { recursive: true });
      await fs.writeFile(
        path.join(subsDir, id, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: `token-${id}` } }),
      );
    }
    await fs.writeFile(
      path.join(subsDir, "registry.json"),
      JSON.stringify({
        version: 3,
        default: "dflt",
        profiles: ["dflt", "target"].map((id) => ({
          id,
          label: id,
          authMode: "subscription",
          adapter: "claude",
          account: `${id}-account`,
          credentialSource: path.join(subsDir, id),
        })),
      }),
      { mode: 0o600 },
    );
    const base = { homeDir, cwd, probeUrl: url };
    await run({ homeDir, cwd, holdFile, cli: async (args) => await runCli(base, args) });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await removeTempHome(homeDir);
  }
}

function sessionFile(rig: Rig, id: string, suffix: string): string {
  return path.join(rig.homeDir, ".acpx", "sessions", `${encodeURIComponent(id)}${suffix}`);
}

async function readText(file: string): Promise<string> {
  return await fs.readFile(file, "utf8").catch(() => "");
}

function frames(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function promptFrameFor(stream: string, messageId: string): boolean {
  return frames(stream).some(
    (frame) =>
      frame.method === "session/prompt" &&
      (frame.params as { messageId?: unknown } | undefined)?.messageId === messageId,
  );
}

function userRowFor(messagesLog: string, messageId: string): boolean {
  return frames(messagesLog).some(
    (row) => (row.User as { id?: unknown } | undefined)?.id === messageId,
  );
}

function deliveryPhases(stream: string, messageId: string): string[] {
  return frames(stream).flatMap((frame) => {
    const params = frame.params as { messageId?: unknown; phase?: unknown } | undefined;
    return frame.method === "acpx/delivery" && params?.messageId === messageId
      ? [String(params.phase)]
      : [];
  });
}

async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function newSession(rig: Rig, options: { autoSubscription: boolean }): Promise<string> {
  const created = await rig.cli(["--format", "json", "claude", "sessions", "new"]);
  assert.equal(created.code, 0, created.stderr);
  const id = String((JSON.parse(created.stdout.trim()) as { acpxRecordId?: string }).acpxRecordId);
  if (!options.autoSubscription) {
    const off = await rig.cli(["claude", "set", "auto-subscription", "off", "--session-id", id]);
    assert.equal(off.code, 0, off.stderr);
  }
  return id;
}

function sendPrompt(rig: Rig, id: string, messageId: string, text: string) {
  return rig.cli([
    "--approve-all",
    "claude",
    "prompt",
    "--session-id",
    id,
    "--message-id",
    messageId,
    text,
  ]);
}

async function diagnose(rig: Rig, id: string): Promise<string> {
  return (
    `owner.log:\n${await readText(sessionFile(rig, id, ".owner.log"))}\n` +
    `stream:\n${await readText(sessionFile(rig, id, ".stream.ndjson"))}\n` +
    `messages:\n${await readText(sessionFile(rig, id, ".messages.ndjson"))}`
  );
}

// Cut the turn while its client is still connecting: the turn is active (its `acpx/turn` frame is
// written) and, for the swap rows, the owner has replaced its client; the adapter is still held
// inside its `initialize`, so no `session/prompt` can have gone out.
async function closeMidConnect(rig: Rig, id: string, opts: { swap: boolean }): Promise<void> {
  await waitFor(async () => {
    const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
    const log = await readText(sessionFile(rig, id, ".owner.log"));
    return (
      stream.includes('"phase":"active"') &&
      (!opts.swap || /replaced its adapter client/u.test(log))
    );
  }, "the turn to start connecting");
  const closed = await rig.cli([
    "claude",
    "sessions",
    "close",
    "--session-id",
    id,
    "--drain-timeout",
    CLOSE_DRAIN_TIMEOUT_MS,
  ]);
  assert.equal(closed.code, 0, `${closed.stdout}\n${closed.stderr}`);
}

// Release the hold: an owner or adapter that outlived the close must not now deliver the prompt
// into the closed session. A short settle, then the negative assertions.
async function releaseHoldAndSettle(rig: Rig): Promise<void> {
  await fs.rm(rig.holdFile, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
}

async function assertNotLoggedAsSubmitted(rig: Rig, id: string, messageId: string): Promise<void> {
  const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
  const messagesLog = await readText(sessionFile(rig, id, ".messages.ndjson"));
  assert.equal(
    promptFrameFor(stream, messageId),
    false,
    `precondition: the prompt never reached the adapter\n${await diagnose(rig, id)}`,
  );
  assert.equal(
    userRowFor(messagesLog, messageId),
    false,
    `a prompt the adapter never received must not be logged as submitted (User row in messages.ndjson)\n${await diagnose(rig, id)}`,
  );
  assert.deepEqual(
    deliveryPhases(stream, messageId).filter((phase) => phase === "accepted" || phase === "done"),
    [],
    `no acceptance for a prompt that never reached the adapter\n${await diagnose(rig, id)}`,
  );
}

test("swap at turn start, close inside the replacement client's connect: the prompt is not logged as submitted", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: true });
    const messageId = randomUUID();
    await fs.writeFile(rig.holdFile, "");
    const sent = sendPrompt(rig, id, messageId, "echo creation prompt");
    await closeMidConnect(rig, id, { swap: true });
    await sent;
    await releaseHoldAndSettle(rig);
    const log = await readText(sessionFile(rig, id, ".owner.log"));
    assert.match(log, /switched session \S+ to target before the turn \(by selection\)/u);
    await assertNotLoggedAsSubmitted(rig, id, messageId);
  });
});

test("no swap (auto-subscription off), close inside the cold connect: the prompt is not logged as submitted", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const messageId = randomUUID();
    await fs.writeFile(rig.holdFile, "");
    const sent = sendPrompt(rig, id, messageId, "echo creation prompt");
    await closeMidConnect(rig, id, { swap: false });
    await sent;
    await releaseHoldAndSettle(rig);
    const log = await readText(sessionFile(rig, id, ".owner.log"));
    assert.doesNotMatch(log, /replaced its adapter client/u, "the control row has no swap");
    await assertNotLoggedAsSubmitted(rig, id, messageId);
  });
});

test("swap at turn start, no close: the prompt is delivered on the replacement client and logged once", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: true });
    try {
      const messageId = randomUUID();
      const sent = await sendPrompt(rig, id, messageId, "echo swapped turn");
      assert.equal(sent.code, 0, `${sent.stdout}\n${sent.stderr}\n${await diagnose(rig, id)}`);
      assert.match(sent.stdout, /swapped turn/u, "the agent answered");
      const log = await readText(sessionFile(rig, id, ".owner.log"));
      assert.match(log, /switched session \S+ to target before the turn \(by selection\)/u);
      const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
      assert.equal(promptFrameFor(stream, messageId), true, await diagnose(rig, id));
      const rows = frames(await readText(sessionFile(rig, id, ".messages.ndjson"))).filter(
        (row) => (row.User as { id?: unknown } | undefined)?.id === messageId,
      );
      assert.equal(rows.length, 1, "exactly one User row for the delivered prompt");
    } finally {
      await rig.cli(["claude", "sessions", "close", "--session-id", id]);
    }
  });
});

test("no swap, no close: a normal turn is delivered and logged once (unchanged)", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    try {
      const messageId = randomUUID();
      const sent = await sendPrompt(rig, id, messageId, "echo plain turn");
      assert.equal(sent.code, 0, `${sent.stdout}\n${sent.stderr}\n${await diagnose(rig, id)}`);
      assert.match(sent.stdout, /plain turn/u);
      const log = await readText(sessionFile(rig, id, ".owner.log"));
      assert.doesNotMatch(log, /replaced its adapter client/u);
      const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
      assert.equal(promptFrameFor(stream, messageId), true, await diagnose(rig, id));
      const rows = frames(await readText(sessionFile(rig, id, ".messages.ndjson"))).filter(
        (row) => (row.User as { id?: unknown } | undefined)?.id === messageId,
      );
      assert.equal(rows.length, 1);
    } finally {
      await rig.cli(["claude", "sessions", "close", "--session-id", id]);
    }
  });
});

// brick 492f77e6 — a person's Stop before the agent has begun. atrium writes it into its delivery file; acpx looks
// there when the turn starts and once more right before the prompt is sent.
async function writeStop(rig: Rig, id: string, messageIds: string[]): Promise<void> {
  const items = messageIds.map((messageId) => ({
    id: messageId,
    wireMessageId: messageId,
    state: "cancelled",
    attempt: { generation: 1, error: "stopped before the agent started" },
  }));
  const file = sessionFile(rig, id, ".delivery.json");
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ items, paused: false }));
  await fs.rename(`${file}.tmp`, file);
}

async function turnIsConnecting(rig: Rig, id: string): Promise<void> {
  await waitFor(
    async () =>
      (await readText(sessionFile(rig, id, ".stream.ndjson"))).includes('"phase":"active"'),
    "the turn to start connecting",
  );
}

function promptFrames(stream: string): string[] {
  return frames(stream).flatMap((frame) =>
    frame.method === "session/prompt" ? [JSON.stringify(frame.params)] : [],
  );
}

async function assertStoppedAndUsable(rig: Rig, id: string, messageId: string): Promise<void> {
  await assertNotLoggedAsSubmitted(rig, id, messageId);
  const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
  assert.deepEqual(deliveryPhases(stream, messageId), ["cancelled"], await diagnose(rig, id));
  const nextId = randomUUID();
  const next = await sendPrompt(rig, id, nextId, "echo the next message");
  assert.equal(next.code, 0, next.stderr);
  const after = await readText(sessionFile(rig, id, ".stream.ndjson"));
  assert.deepEqual(deliveryPhases(after, nextId), ["accepted", "done"], await diagnose(rig, id));
  assert.equal(promptFrames(after).length, 1, "only the next message reached the agent");
}

test("492f77e6: a Stop while the harness starts: the prompt is never sent, the next message runs", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const messageId = randomUUID();
    await fs.writeFile(rig.holdFile, "");
    const sent = sendPrompt(rig, id, messageId, "echo stopped");
    await turnIsConnecting(rig, id);
    await writeStop(rig, id, [messageId]);
    await releaseHoldAndSettle(rig);
    await sent;
    await assertStoppedAndUsable(rig, id, messageId);
  });
});

test("492f77e6: a Stop before the owner has the message: no turn starts at all", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const messageId = randomUUID();
    await writeStop(rig, id, [messageId]);
    await sendPrompt(rig, id, messageId, "echo stopped");
    const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
    assert.equal(stream.includes('"phase":"active"'), false, stream);
    await assertStoppedAndUsable(rig, id, messageId);
  });
});

test("492f77e6: a Stop the owner takes while the harness starts sends no prompt either", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const messageId = randomUUID();
    await fs.writeFile(rig.holdFile, "");
    const sent = sendPrompt(rig, id, messageId, "echo stopped");
    await turnIsConnecting(rig, id);
    const cancel = await rig.cli(["--format", "json", "claude", "cancel", "--session-id", id]);
    assert.match(cancel.stdout, /"cancelled":true/u, cancel.stderr);
    await releaseHoldAndSettle(rig);
    await sent;
    await assertStoppedAndUsable(rig, id, messageId);
  });
});

test("492f77e6: two messages, one Stop: neither starts a turn; a message that was not stopped does", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const [first, second, other] = [randomUUID(), randomUUID(), randomUUID()];
    await fs.writeFile(rig.holdFile, "");
    const sent = [sendPrompt(rig, id, first, "echo first")];
    await turnIsConnecting(rig, id);
    sent.push(sendPrompt(rig, id, second, "echo second"), sendPrompt(rig, id, other, "echo mail"));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await writeStop(rig, id, [first, second]);
    await releaseHoldAndSettle(rig);
    await Promise.all(sent);
    const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
    const sentText = promptFrames(stream).join("\n");
    assert.doesNotMatch(sentText, /echo first|echo second/u, await diagnose(rig, id));
    assert.match(sentText, /echo mail/u, await diagnose(rig, id));
    assert.deepEqual(deliveryPhases(stream, other).at(-1), "done");
  });
});

test("492f77e6: a stopped message is not put into a running turn; one that was not stopped is", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const [running, stopped, other] = [randomUUID(), randomUUID(), randomUUID()];
    const sent = [sendPrompt(rig, id, running, "sleep 30000")];
    // ⚠️ Wait for `accepted`, not for the prompt's frame: a quiet turn's frames reach the stream only when it ends.
    await waitFor(
      async () =>
        deliveryPhases(await readText(sessionFile(rig, id, ".stream.ndjson")), running).includes(
          "accepted",
        ),
      "the running turn",
    );
    await writeStop(rig, id, [stopped]);
    // As atrium sends: `--no-wait`. A caller that waits for its answer never joins a running turn.
    for (const [messageId, text] of [
      [stopped, "echo stopped"],
      [other, "echo mail"],
    ]) {
      const queued = await rig.cli(
        `--approve-all claude prompt --no-wait --session-id ${id} --message-id ${messageId}`
          .split(" ")
          .concat(text),
      );
      assert.equal(queued.code, 0, queued.stderr);
    }
    await Promise.all(sent);
    const stream = await readText(sessionFile(rig, id, ".stream.ndjson"));
    assert.deepEqual(deliveryPhases(stream, stopped), ["cancelled"], await diagnose(rig, id));
    assert.equal(
      userRowFor(await readText(sessionFile(rig, id, ".messages.ndjson")), stopped),
      false,
    );
    assert.doesNotMatch(promptFrames(stream).join("\n"), /echo stopped/u);
    assert.equal(deliveryPhases(stream, other).at(-1), "done", await diagnose(rig, id));
    const turns = frames(stream).filter(
      (frame) =>
        frame.method === "acpx/turn" && (frame.params as { phase?: unknown }).phase === "active",
    );
    assert.equal(turns.length, 1, `control: both met the running turn\n${await diagnose(rig, id)}`);
  });
});

// brick 492f77e6, the tester's 6f75de38 — a Stop written while a message is already being prepared. The record write can take
// seconds on a loaded box, atrium's cancel too. So the delivery file is a pipe here: each look of acpx's blocks until this
// side answers it, and `stopped()` decides the answer at that very moment. No timing, and every look is seen.
async function answerLooks(
  rig: Rig,
  id: string,
  target: string,
  stopped: (answerNoMore: () => void) => Promise<boolean>,
): Promise<() => Promise<void>> {
  const file = sessionFile(rig, id, ".delivery.json");
  const newPipe = async (): Promise<void> => {
    execFileSync("mkfifo", [`${file}.pipe`]);
    await fs.rename(`${file}.pipe`, file);
  };
  const asking = new AbortController();
  await newPipe();
  const loop = (async () => {
    while (!asking.signal.aborted) {
      const look = await fs.open(file, "w"); // returns once acpx reads
      await newPipe(); // the next look gets a pipe of its own
      const items = (await stopped(() => asking.abort()))
        ? [
            {
              wireMessageId: target,
              state: "cancelled",
              attempt: { error: "stopped before the agent started" },
            },
          ]
        : [];
      await look.writeFile(JSON.stringify({ items, paused: false }));
      await look.close();
    }
  })();
  return async () => {
    asking.abort();
    const both = await fs.open(file, "r+"); // lets the waiting open go
    await loop;
    await both.close();
    await fs.rm(file, { force: true });
  };
}

async function startRunningTurn(
  rig: Rig,
  id: string,
  messageId: string,
): Promise<Promise<unknown>> {
  const sent = sendPrompt(rig, id, messageId, "sleep 20000");
  await waitFor(async () => (await phasesOf(rig, id, messageId)).includes("accepted"), "the turn");
  return sent;
}

async function phasesOf(rig: Rig, id: string, messageId: string): Promise<string[]> {
  return deliveryPhases(await readText(sessionFile(rig, id, ".stream.ndjson")), messageId);
}

/** As atrium sends: one message, or several as one batch. */
async function queueAsAtrium(
  rig: Rig,
  id: string,
  messages: Array<[string, string]>,
): Promise<void> {
  const args = `--approve-all claude prompt --no-wait --session-id ${id}`.split(" ");
  if (messages.length === 1) {
    args.push("--message-id", messages[0][0], messages[0][1]);
  } else {
    const batch = path.join(rig.homeDir, `batch-${messages[0][0]}.json`);
    await fs.writeFile(
      batch,
      JSON.stringify({
        v: 1,
        messages: messages.map(([messageId, text]) => ({
          messageId,
          prompt: [{ type: "text", text }],
        })),
      }),
    );
    args.push("--batch-file", batch);
  }
  const queued = await rig.cli(args);
  assert.equal(queued.code, 0, queued.stderr);
}

for (const joins of [false, true]) {
  for (const batch of [false, true]) {
    const where = `${joins ? "joining a running turn" : "its own turn"}, ${batch ? "batch" : "single"}`;
    test(`492f77e6: a Stop written while the record is written: not sent (${where}); an unstopped message is sent once`, async () => {
      await withRig(async (rig) => {
        const id = await newSession(rig, { autoSubscription: false });
        const [running, target, other] = [randomUUID(), randomUUID(), randomUUID()];
        const turn = joins ? await startRunningTurn(rig, id, running) : undefined;
        const end = await answerLooks(rig, id, target, async () =>
          userRowFor(await readText(sessionFile(rig, id, ".messages.ndjson")), target),
        );
        try {
          if (batch) {
            await queueAsAtrium(rig, id, [
              [target, "echo stopped"],
              [other, "echo mail"],
            ]);
          } else {
            await queueAsAtrium(rig, id, [[target, "echo stopped"]]);
            await queueAsAtrium(rig, id, [[other, "echo mail"]]);
          }
          await turn;
          await waitFor(async () => (await phasesOf(rig, id, other)).includes("done"), "the mail");
          assert.deepEqual(await phasesOf(rig, id, target), ["accepted", "cancelled"]);
          const sent = promptFrames(await readText(sessionFile(rig, id, ".stream.ndjson")));
          assert.doesNotMatch(sent.join("\n"), /echo stopped/u, await diagnose(rig, id));
          assert.equal(sent.filter((frame) => frame.includes("echo mail")).length, 1);
        } finally {
          await end();
        }
      });
    });
  }

  for (const late of [false, true]) {
    test(`492f77e6: a Stop written ${late ? "right after" : "between the last look and"} the sending: the owner cancels by itself (${joins ? "joining a running turn" : "its own turn"})`, async () => {
      await withRig(async (rig) => {
        const id = await newSession(rig, { autoSubscription: false });
        const [running, target] = [randomUUID(), randomUUID()];
        const turn = joins ? await startRunningTurn(rig, id, running) : undefined;
        let afterAccepted = 0; // the first such look is the last one before the send
        const end = await answerLooks(rig, id, target, async () => {
          afterAccepted += (await phasesOf(rig, id, target)).includes("accepted") ? 1 : 0;
          return afterAccepted > (late ? 2 : 1);
        });
        try {
          const sent = joins
            ? queueAsAtrium(rig, id, [[target, "sleep 20001"]])
            : sendPrompt(rig, id, target, "sleep 20000");
          await Promise.all([turn, sent]);
          // The stand-in agent ends the running prompt itself when another joins: the joined one is the one to look at.
          await waitFor(async () => (await phasesOf(rig, id, target)).length > 1, "the turn's end");
          assert.deepEqual(await phasesOf(rig, id, target), ["accepted", "cancelled"]);
          assert.equal(
            promptFrameFor(await readText(sessionFile(rig, id, ".stream.ndjson")), target),
            true,
            "control: the prompt had gone out",
          );
        } finally {
          await end();
        }
      });
    });
  }
}

test("492f77e6: a look that is answered only after its turn has ended never cancels the next message's turn", async () => {
  await withRig(async (rig) => {
    const id = await newSession(rig, { autoSubscription: false });
    const [target, next] = [randomUUID(), randomUUID()];
    let afterAccepted = 0;
    let held = false;
    const end = await answerLooks(rig, id, target, async (answerNoMore) => {
      afterAccepted += (await phasesOf(rig, id, target)).includes("accepted") ? 1 : 0;
      if (afterAccepted < 2) {
        return false;
      }
      // The look right after the sending. Hold its answer, and let the next message's own looks read a plain file.
      answerNoMore();
      const file = sessionFile(rig, id, ".delivery.json");
      await fs.writeFile(`${file}.plain`, JSON.stringify({ items: [], paused: false }));
      await fs.rename(`${file}.plain`, file);
      await waitFor(
        async () => (await phasesOf(rig, id, next)).includes("accepted"),
        "the next turn",
      );
      held = true;
      return true;
    });
    try {
      await sendPrompt(rig, id, target, "sleep 1000");
      await sendPrompt(rig, id, next, "sleep 6000"); // only now: it must be a turn of its own
      assert.equal(held, true, "control: the answer came during the next turn");
      assert.deepEqual(await phasesOf(rig, id, target), ["accepted", "done"]);
      assert.deepEqual(
        await phasesOf(rig, id, next),
        ["accepted", "done"],
        await diagnose(rig, id),
      );
    } finally {
      await end();
    }
  });
});
