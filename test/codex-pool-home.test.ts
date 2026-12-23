// Codex in a pool pod (brick c216661f, contract §4b-c). NO REAL LOGIN: every token here is made up at run time and
// every home is a temp folder. The rows of this file run a stand-in adapter; the rows with the real Codex program
// are in `codex-pool-home-real.test.ts`.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { prepareCodexPoolHome } from "../src/acp/codex-pool-home.js";
import { QUEUE_TURN_START_FAILED_DETAIL_CODE } from "../src/cli/queue/delivery-terminals.js";
import {
  releaseQueueOwnerLease,
  SessionQueueOwner,
  tryAcquireQueueOwnerLease,
} from "../src/cli/queue/ipc.js";
import { runQueuedTask } from "../src/cli/session/runtime.js";
import { CodexStartRefusedError } from "../src/errors.js";
import type { DepthProjection } from "../src/session/depth-projection.js";
import { listSessionEvents } from "../src/session/events.js";
import { resolveSessionRecord, writeSessionRecord } from "../src/session/persistence.js";
import {
  linkedHome,
  loginText,
  makeCodexPod,
  snapshot,
  standInAdapter,
  type CodexPod,
} from "./codex-pool-helpers.js";
import { withEnv } from "./pod-owner-helpers.js";
import { connectSocket, nextJsonLine } from "./queue-test-helpers.js";
import { makeSessionRecord, withTempHome } from "./runtime-test-helpers.js";
import { removeTempHomeSync } from "./temp-home.js";

type Start = Parameters<typeof prepareCodexPoolHome>[0];

async function prepare(pod: CodexPod, over: Partial<Start> = {}): Promise<void> {
  await withEnv(pod.env, async () => {
    await prepareCodexPoolHome({
      command: process.execPath,
      args: [pod.adapter],
      env: { ...process.env },
      ...over,
    });
  });
}

async function refusal(pod: CodexPod, code: string, over: Partial<Start> = {}): Promise<string> {
  let message = "";
  await assert.rejects(prepare(pod, over), (error: unknown) => {
    assert.ok(error instanceof CodexStartRefusedError, String(error));
    assert.equal(error.detailCode, code);
    assert.ok(error.message.startsWith(`${code}: `), error.message);
    message = error.message;
    return true;
  });
  return message;
}

function row(
  name: string,
  run: (pod: CodexPod) => Promise<void>,
  options: Parameters<typeof makeCodexPod>[0] = {},
): void {
  test(name, async () => {
    const pod = makeCodexPod(options);
    try {
      await run(pod);
    } finally {
      removeTempHomeSync(pod.root);
    }
  });
}

// ─── the preparation ─────────────────────────────────────────────────────────────────────────────────────────

row(
  "pool pod: links to the shared conversations and the published login, a copy of the config, databases made over an EMPTY folder, once",
  async (pod) => {
    fs.writeFileSync(path.join(pod.shared, "sessions", "old.jsonl"), "old\n");
    await prepare(pod);
    assert.deepEqual(linkedHome(pod), {
      sessions: path.join(pod.shared, "sessions"),
      generated_images: path.join(pod.shared, "generated_images"),
      "auth.json": path.join(pod.published, "auth.json"),
    });
    const config = path.join(pod.codexHome, "config.toml");
    assert.equal(fs.readFileSync(config, "utf8"), 'model = "made-up"\n');
    assert.equal(fs.statSync(config).mode & 0o777, 0o600);
    assert.deepEqual(pod.runs(), [
      { sessionsSeen: 0, sessionsLinked: false, home: pod.codexHome, scripts: [] },
    ]);
    await prepare(pod);
    assert.equal(pod.runs().length, 1, "prepared again although done");
    assert.equal(fs.readFileSync(path.join(pod.shared, "sessions", "old.jsonl"), "utf8"), "old\n");
    assert.deepEqual(
      fs.readdirSync(pod.home).filter((name) => name.includes("lock")),
      [],
      "the lock was left behind",
    );
  },
);

row(
  "pool pod: starts that race prepare it once, and all of them get a finished home",
  async (pod) => {
    const start = { command: process.execPath, args: [pod.adapter] };
    await withEnv(pod.env, async () => {
      await Promise.all(
        [1, 2, 3, 4].map(async () => {
          await prepareCodexPoolHome({ ...start, env: { ...process.env } });
          assert.equal(Object.keys(linkedHome(pod)).length, 3);
        }),
      );
    });
    assert.equal(pod.runs().length, 1);
  },
);

row(
  "pool pod: after a logout took auth.json away the next start links it again, without another preparation",
  async (pod) => {
    await prepare(pod);
    fs.rmSync(path.join(pod.codexHome, "auth.json"));
    await prepare(pod);
    assert.equal(linkedHome(pod)["auth.json"], path.join(pod.published, "auth.json"));
    assert.equal(pod.runs().length, 1);
  },
);

row(
  "pool pod: every file of the published files/ is in ~/.codex under its own name before Codex first starts; a box without files/ gets none",
  async (pod) => {
    const helpers = path.join(pod.published, "files");
    fs.mkdirSync(helpers);
    fs.writeFileSync(path.join(helpers, "read-file-mcp.mjs"), "export const one = 1;\n");
    fs.writeFileSync(path.join(helpers, "second.js"), "two\n");
    await prepare(pod);
    const copy = path.join(pod.codexHome, "read-file-mcp.mjs");
    assert.equal(fs.readFileSync(copy, "utf8"), "export const one = 1;\n");
    assert.equal(fs.readFileSync(path.join(pod.codexHome, "second.js"), "utf8"), "two\n");
    assert.ok(fs.lstatSync(copy).isFile(), "a copy, not a link");
    assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    assert.deepEqual(pod.runs()[0]?.scripts, ["read-file-mcp.mjs", "second.js"]);

    fs.rmSync(helpers, { recursive: true });
    fs.rmSync(pod.codexHome, { recursive: true }); // a new pod
    await prepare(pod);
    assert.equal(Object.keys(linkedHome(pod)).length, 3);
    assert.deepEqual(pod.runs()[1]?.scripts, []);
  },
);

row("pool pod: a box that publishes no config.toml is prepared without one", async (pod) => {
  fs.rmSync(path.join(pod.published, "config.toml"));
  await prepare(pod);
  assert.equal(fs.existsSync(path.join(pod.codexHome, "config.toml")), false);
  assert.equal(Object.keys(linkedHome(pod)).length, 3);
});

for (const state of ["running", "none"]) {
  row(
    `databases that do not read complete (${state}): refused, \`sessions\` is NOT linked, and a later start does it`,
    async (pod) => {
      fs.writeFileSync(pod.stateFile, state);
      const message = await refusal(pod, "CODEX_HOME_UNPREPARED");
      assert.match(message, state === "none" ? /none made/ : /running/);
      assert.deepEqual(linkedHome(pod), {});
      fs.writeFileSync(pod.stateFile, "complete");
      await prepare(pod);
      assert.equal(Object.keys(linkedHome(pod)).length, 3);
    },
  );
}

row(
  "a preparing Codex that never ends is killed with its child at the limit, and the start is refused",
  async (pod) => {
    fs.writeFileSync(pod.stateFile, "hang");
    await refusal(pod, "CODEX_HOME_UNPREPARED", { limitMs: 1_500 });
    const pids = fs.readFileSync(pod.pidsFile, "utf8").trim().split("\n").map(Number);
    assert.equal(pids.length, 2, "the stand-in and its child");
    for (const pid of pids) {
      // A killed orphan stays a zombie where PID 1 does not reap: dead either way.
      const status = fs.existsSync(`/proc/${pid}/stat`)
        ? fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0]
        : "gone";
      assert.ok(status === "gone" || status === "Z", `pid ${pid} is still ${status}`);
    }
  },
);

row(
  "no shared conversations folder: refused, and no empty one is made in its place",
  async (pod) => {
    fs.rmdirSync(path.join(pod.shared, "sessions"));
    await refusal(pod, "CODEX_HOME_UNPREPARED");
    assert.deepEqual(fs.readdirSync(pod.shared), []);
    assert.equal(pod.runs().length, 0);
  },
);

// ─── what is never touched ───────────────────────────────────────────────────────────────────────────────────

const FOREIGN_HOMES: Array<[string, (pod: CodexPod) => Partial<Start>]> = [
  [
    "a mount",
    (pod) => {
      const table = path.join(pod.root, "mountinfo");
      const line = `99 1 0:99 /codex ${pod.codexHome} rw,relatime - nfs4 server:/codex rw\n`;
      fs.writeFileSync(table, fs.readFileSync("/proc/self/mountinfo", "utf8") + line);
      return { mountTable: table };
    },
  ],
  [
    "a folder with a mounted login file in it",
    (pod) => {
      const table = path.join(pod.root, "mountinfo");
      fs.writeFileSync(table, `99 1 0:99 / ${pod.codexHome}/auth.json rw - ext4 /dev/x rw\n`);
      return { mountTable: table };
    },
  ],
  [
    "a folder with a login of its own",
    (pod) => {
      fs.writeFileSync(path.join(pod.codexHome, "auth.json"), loginText(864_000), { mode: 0o600 });
      return {};
    },
  ],
  [
    "a folder whose auth.json links to another login",
    (pod) => {
      const other = path.join(pod.root, "other-login.json");
      fs.writeFileSync(other, loginText(864_000));
      fs.symlinkSync(other, path.join(pod.codexHome, "auth.json"));
      return {};
    },
  ],
  [
    "a link to another folder",
    (pod) => {
      const other = path.join(pod.root, "box-codex");
      fs.renameSync(pod.codexHome, other);
      fs.symlinkSync(other, pod.codexHome);
      return {};
    },
  ],
];
for (const [label, arrange] of FOREIGN_HOMES) {
  row(
    `never touched: ~/.codex is ${label} — refused, and every byte of the pod's home is as before`,
    async (pod) => {
      fs.mkdirSync(path.join(pod.codexHome, "sessions"), { recursive: true });
      const over = arrange(pod);
      const before = snapshot(pod.root);
      assert.match(await refusal(pod, "CODEX_HOME_UNPREPARED", over), /nothing was changed in it/);
      assert.deepEqual(snapshot(pod.root), before);
      assert.equal(pod.runs().length, 0);
    },
  );
}

row(
  "never deleted: conversations already in the pod's own sessions/ — refused, and they are still there",
  async (pod) => {
    const own = path.join(pod.codexHome, "sessions", "own.jsonl");
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, "own\n");
    await refusal(pod, "CODEX_HOME_UNPREPARED");
    assert.equal(fs.readFileSync(own, "utf8"), "own\n");
  },
);

row("never deleted: a login somebody made in the pod while it was being prepared", async (pod) => {
  fs.writeFileSync(pod.stateFile, "login");
  await refusal(pod, "CODEX_HOME_UNPREPARED");
  const login = path.join(pod.codexHome, "auth.json");
  assert.equal(fs.readFileSync(login, "utf8"), "a login made meanwhile");
});

row(
  "another Codex home is left alone: HOME in a subscription folder under ~/.acpx, or a CODEX_HOME of its own; the pod's home named outright is prepared",
  async (pod) => {
    const subscription = path.join(pod.home, ".acpx", "subscriptions", "sub1");
    fs.mkdirSync(subscription, { recursive: true });
    const before = snapshot(pod.root);
    const others = [
      { HOME: subscription },
      { HOME: subscription, CODEX_HOME: "" },
      { HOME: pod.home, CODEX_HOME: path.join(pod.home, ".acpx", "codex-two") },
    ];
    for (const env of others) {
      await prepare(pod, { env });
      // The process itself in such a shell, not only the adapter's env.
      await withEnv({ ...pod.env, ...env }, async () => {
        await prepareCodexPoolHome({
          command: process.execPath,
          args: [pod.adapter],
          env: { ...process.env },
        });
      });
      assert.deepEqual(snapshot(pod.root), before, JSON.stringify(Object.keys(env)));
    }
    await prepare(pod, { env: { ...process.env, HOME: subscription, CODEX_HOME: pod.codexHome } });
    assert.equal(Object.keys(linkedHome(pod)).length, 3, "the positive control");
    assert.deepEqual(fs.readdirSync(subscription), []);
  },
);

for (const where of ["home pod", "control pod", "elsewhere"] as const) {
  row(
    `${where}: nothing changes — same env, same files, and no login is asked for`,
    async (pod) => {
      fs.rmSync(path.join(pod.published, "auth.json"));
      const env = { HOME: pod.home, PATH: "/usr/bin", CODEX_HOME: pod.codexHome };
      const files = snapshot(pod.root);
      await prepare(pod, { env });
      assert.deepEqual(env, { HOME: pod.home, PATH: "/usr/bin", CODEX_HOME: pod.codexHome });
      assert.deepEqual(snapshot(pod.root), files);
    },
    { where },
  );
}

row(
  "pool pod: another adapter is not touched, and the env of a Codex start is unchanged",
  async (pod) => {
    const files = snapshot(pod.root);
    await prepare(pod, { args: ["/opt/claude-agent-acp/dist/index.js"] });
    assert.deepEqual(snapshot(pod.root), files);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: pod.home };
    const before = { ...env };
    await prepare(pod, { env });
    assert.deepEqual(env, before);
  },
);

// ─── the login ───────────────────────────────────────────────────────────────────────────────────────────────

row(
  "no usable published login: CODEX_LOGIN_UNAVAILABLE before anything is prepared, with the remedy and never a byte of the file",
  async (pod) => {
    const file = path.join(pod.published, "auth.json");
    const noExpiry = loginText(undefined);
    for (const text of [
      undefined,
      "",
      "SECRETMARK",
      '{"tokens":{"access_token":"SECRETMARK"}}',
      "null",
      noExpiry,
    ]) {
      fs.rmSync(file, { force: true });
      if (text !== undefined) {
        fs.writeFileSync(file, text);
      }
      const message = await refusal(pod, "CODEX_LOGIN_UNAVAILABLE");
      assert.match(message, /codex login --device-auth/);
      assert.match(message, /was not started and got nothing/);
      assert.ok(!message.includes("SECRET"), "the refusal quotes the login file");
    }
    assert.equal(pod.runs().length, 0);
    assert.deepEqual(linkedHome(pod), {});
  },
);

row(
  "a pass with less than 10 minutes left: CODEX_LOGIN_EXPIRED, also in a home prepared before; with more it starts",
  async (pod) => {
    const file = path.join(pod.published, "auth.json");
    fs.writeFileSync(file, loginText(11 * 60));
    await prepare(pod);
    for (const seconds of [9 * 60, -5]) {
      const login = loginText(seconds);
      fs.writeFileSync(file, login);
      const message = await refusal(pod, "CODEX_LOGIN_EXPIRED");
      assert.match(message, /codex login --device-auth/);
      const token = (JSON.parse(login) as { tokens: { access_token: string } }).tokens.access_token;
      assert.ok(!message.includes(token.slice(0, 12)), "the refusal quotes the pass");
    }
  },
);

// ─── the real owner path: the refusal ends the turn, nothing reaches the model, the message can be sent again ──

const MESSAGE_ID = "c216661f-0000-4000-8000-00000000000a";

type Delivery = {
  messageId: string;
  phase: string;
  error?: { message: string; detailCode: string };
};

async function deliveries(sessionId: string): Promise<Delivery[]> {
  return (await listSessionEvents(sessionId))
    .filter((event) => (event as { method?: unknown }).method === "acpx/delivery")
    .map((event) => (event as { params: Delivery }).params)
    .filter((params) => params.messageId === MESSAGE_ID);
}

/** One queued no-wait prompt (acpx-ui's shape) through a real owner and a real AcpClient in `pod`. */
async function sendOnce(sessionId: string, pod: CodexPod, requestId: string): Promise<void> {
  const lease = await tryAcquireQueueOwnerLease(sessionId);
  assert(lease);
  const owner = await SessionQueueOwner.start(lease, {
    cancelPrompt: async () => false,
    closeSession: async () => true,
    setSessionMode: async () => {},
    setSessionModel: async () => {},
    setSessionConfigOption: async () => ({ configOptions: [] }),
    setDepth: async (requested: string): Promise<DepthProjection> => ({
      kind: "send-nothing",
      requested,
    }),
    queryActiveTurn: () => false,
  });
  const socket = await connectSocket(lease.socketPath);
  const lines = readline.createInterface({ input: socket });
  try {
    const request = {
      type: "submit_prompt",
      requestId,
      ownerGeneration: lease.ownerGeneration,
      messageId: MESSAGE_ID,
      message: "hello codex",
      permissionMode: "approve-all",
      waitForCompletion: false,
    };
    socket.write(`${JSON.stringify(request)}\n`);
    const accepted = (await nextJsonLine(lines[Symbol.asyncIterator]())) as { type: string };
    assert.equal(accepted.type, "accepted");
    const task = await owner.nextBatch().then((batch) => batch?.[0]);
    assert(task);
    // The pod's facts, with the session store of the test's own temp home.
    const stateHome = process.env.ACPX_STATE_HOME;
    await withEnv({ ...pod.env, ACPX_STATE_HOME: stateHome }, async () => {
      await runQueuedTask(sessionId, [task], { suppressSdkConsoleErrors: true }).catch(
        () => undefined,
      );
    });
  } finally {
    lines.close();
    socket.destroy();
    await owner.close();
    await releaseQueueOwnerLease(lease);
  }
}

const REFUSALS: Array<[string, (pod: CodexPod) => void, (pod: CodexPod) => void]> = [
  [
    "CODEX_LOGIN_UNAVAILABLE",
    (pod) => fs.rmSync(path.join(pod.published, "auth.json")),
    (pod) => fs.writeFileSync(path.join(pod.published, "auth.json"), loginText(864_000)),
  ],
  [
    "CODEX_LOGIN_EXPIRED",
    (pod) => fs.writeFileSync(path.join(pod.published, "auth.json"), loginText(60)),
    (pod) => fs.writeFileSync(path.join(pod.published, "auth.json"), loginText(864_000)),
  ],
  [
    "CODEX_HOME_UNPREPARED",
    (pod) => fs.writeFileSync(pod.stateFile, "running"),
    (pod) => fs.writeFileSync(pod.stateFile, "complete"),
  ],
];
for (const [code, breakIt, mendIt] of REFUSALS) {
  for (const sleeping of [false, true]) {
    test(`real owner path, ${code}${sleeping ? ", first wake of a sleeping session" : ""}: Codex does not start, the delivery ends not delivered with the code in its text, and the same message sent again reaches Codex`, async () => {
      await withTempHome("acpx-codex-refusal-", async (home) => {
        const pod = makeCodexPod();
        try {
          const cwd = path.join(home, "work");
          fs.mkdirSync(cwd);
          const sessionId = `codex-refusal-${code.toLowerCase()}-${sleeping}`;
          await writeSessionRecord(
            makeSessionRecord({
              acpxRecordId: sessionId,
              acpSessionId: sleeping ? "" : `acp-${sessionId}`,
              agentCommand: `node ${pod.adapter}`,
              cwd,
              ...(sleeping ? { acpx: { sleeping: { since: "2026-12-22T12:00:00.000Z" } } } : {}),
            }),
          );
          breakIt(pod);
          await sendOnce(sessionId, pod, `${sessionId}-1`);
          assert.equal(fs.existsSync(pod.startedFile), false, "the adapter was started");
          const ended = await deliveries(sessionId);
          assert.deepEqual(
            ended.map((delivery) => delivery.phase),
            ["failed"],
          );
          assert.equal(ended[0]?.error?.detailCode, QUEUE_TURN_START_FAILED_DETAIL_CODE);
          assert.ok(ended[0]?.error?.message.includes(`CodexStartRefusedError: ${code}: `));
          const contract = JSON.parse(
            fs.readFileSync(
              path.join("test", "fixtures", "delivery-contract.fixture.json"),
              "utf8",
            ),
          ) as { turnStartTerminals: Array<Record<string, unknown>> };
          const terminal = contract.turnStartTerminals.find(
            (entry) => entry.detailCode === ended[0]?.error?.detailCode,
          );
          assert.deepEqual(
            [terminal?.reachedModel, terminal?.resendSafe, terminal?.notifiesSender],
            ["no", true, true],
          );
          const after = await resolveSessionRecord(sessionId);
          assert.equal(after.messages.length, 0, "a turn was recorded");
          assert.equal(after.acpSessionId, sleeping ? "" : `acp-${sessionId}`);
          assert.equal(Boolean(after.acpx?.sleeping), sleeping);

          mendIt(pod);
          await sendOnce(sessionId, pod, `${sessionId}-2`);
          assert.equal(
            fs.existsSync(pod.startedFile),
            true,
            "the message sent again never got there",
          );
        } finally {
          removeTempHomeSync(pod.root);
        }
      });
    });
  }
}

test("the stand-in is a Codex adapter to acpx (else every refusal row above would pass on nothing)", () => {
  assert.match(standInAdapter("/x"), /codex-acp/);
});
