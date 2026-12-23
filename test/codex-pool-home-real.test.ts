// Codex in a pool pod with the REAL Codex program (brick c216661f, contract §4b): acpx's own client → the real
// codex-acp → the real Codex → a stand-in for OpenAI's servers. NO REAL LOGIN: the login is made up at run time,
// the home is a temp folder, and HTTPS_PROXY points at a closed port, so nothing here can reach OpenAI.
//
// It needs a codex-acp with its Codex: `/opt/codex-acp` on a box's pods, or `ACPX_TEST_CODEX_ACP=<…/index.js>`.
// A workbench has neither, so the rows skip there and say so.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AcpClient } from "../src/acp/client.js";
import { linkedHome, loginText, makeCodexPod, type CodexPod } from "./codex-pool-helpers.js";
import { withEnv } from "./pod-owner-helpers.js";
import { removeTempHomeSync } from "./temp-home.js";

const CODEX_ACP = process.env.ACPX_TEST_CODEX_ACP || "/opt/codex-acp/dist/index.js";
const skip = fs.existsSync(CODEX_ACP)
  ? false
  : `the real Codex is not here: no ${CODEX_ACP} (set ACPX_TEST_CODEX_ACP)`;

type Turn = { authorized: boolean; saw: string[] };

/** What Codex needs of OpenAI: it answers a turn only to the published pass, and notes which user texts came in. */
async function standInServer(pass: () => string) {
  const turns: Turn[] = [];
  const renewals: string[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const url = (request.url ?? "").split("?")[0] ?? "";
      const authorized = request.headers.authorization === `Bearer ${pass()}`;
      const json = (code: number, value: unknown) => {
        response.writeHead(code, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (url.startsWith("/oauth/")) {
        renewals.push(url);
        json(401, { error: { code: "refresh_token_invalidated", message: "refused" } });
      } else if (url.endsWith("/responses") && request.method === "POST") {
        const input = (JSON.parse(body) as { input?: Array<Record<string, unknown>> }).input ?? [];
        const saw = input
          .filter((item) => item.role === "user")
          .flatMap((item) => (item.content ?? []) as Array<{ text?: string }>)
          .flatMap((part) => /say:(\w+)/u.exec(part.text ?? "")?.[1] ?? []);
        turns.push({ authorized, saw });
        if (!authorized) {
          json(401, { error: { message: "token expired", code: "token_expired" } });
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const id = `resp-${turns.length}`;
        const event = (type: string, value: object) =>
          response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
        event("response.created", { response: { id } });
        event("response.output_item.done", {
          item: {
            type: "message",
            role: "assistant",
            id: `msg-${id}`,
            content: [{ type: "output_text", text: "ok" }],
          },
        });
        event("response.completed", {
          response: {
            id,
            usage: {
              input_tokens: 0,
              input_tokens_details: null,
              output_tokens: 0,
              output_tokens_details: null,
              total_tokens: 0,
            },
          },
        });
        response.end();
      } else if (url.endsWith("/accounts/check")) {
        const account = {
          id: "acc-test",
          plan_type: "pro",
          workspace_backend_origin: "https://stand-in.invalid",
          account_routing_override: "NO_CONSTRAINT",
          structure: "personal",
        };
        json(authorized ? 200 : 401, {
          accounts: [account],
          account_ordering: ["acc-test"],
          default_account_id: "acc-test",
        });
      } else {
        json(url.endsWith("/models") ? 200 : 404, url.endsWith("/models") ? { models: [] } : {});
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, turns, renewals, close: () => server.close() };
}

type World = {
  pod: CodexPod;
  server: Awaited<ReturnType<typeof standInServer>>;
  /** Codex runs through this door for the preparation only; one line per run. */
  preparations: () => number;
  client: () => AcpClient;
};

async function withCodexPod(run: (world: World) => Promise<void>): Promise<void> {
  const pod = makeCodexPod();
  const login = loginText(864_000);
  fs.writeFileSync(path.join(pod.published, "auth.json"), login);
  const pass = (JSON.parse(login) as { tokens: { access_token: string } }).tokens.access_token;
  const server = await standInServer(() => pass);
  const origin = `http://127.0.0.1:${server.port}`;
  fs.writeFileSync(
    path.join(pod.published, "config.toml"),
    `model = "gpt-5.6-sol"
model_provider = "stub"
chatgpt_base_url = "${origin}/backend-api/"
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.stub]
name = "stub"
base_url = "http://localhost:${server.port}/v1"
wire_api = "responses"
requires_openai_auth = true
request_max_retries = 0
stream_max_retries = 0
`,
  );
  // The real adapter behind a door that counts the preparations.
  const count = path.join(pod.root, "preparations");
  const adapter = path.join(path.dirname(pod.adapter), "index.mjs");
  fs.writeFileSync(
    adapter,
    `import fs from "node:fs";
if (process.argv[2] === "cli") fs.appendFileSync(${JSON.stringify(count)}, "x");
await import(${JSON.stringify(CODEX_ACP)});
`,
  );
  const cwd = path.join(pod.root, "work");
  fs.mkdirSync(cwd);
  const closed = "http://127.0.0.1:9";
  const local = "127.0.0.1,localhost";
  const clients: AcpClient[] = [];
  try {
    await withEnv(
      {
        ...pod.env,
        CODEX_HOME: undefined,
        CODEX_PATH: undefined,
        MODEL_PROVIDER: "stub", // codex-acp names `openai` on every resume unless this says otherwise
        HTTPS_PROXY: closed,
        https_proxy: closed,
        NO_PROXY: local,
        no_proxy: local,
        CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${origin}/oauth/token`,
        CODEX_REVOKE_TOKEN_URL_OVERRIDE: `${origin}/oauth/revoke`,
      },
      async () => {
        await run({
          pod,
          server,
          preparations: () => (fs.existsSync(count) ? fs.readFileSync(count, "utf8").length : 0),
          client: () => {
            const client = new AcpClient({
              agentCommand: `node ${adapter}`,
              cwd,
              permissionMode: "approve-all",
            });
            clients.push(client);
            return client;
          },
        });
      },
    );
  } finally {
    await Promise.all(clients.map(async (client) => await client.close().catch(() => {})));
    server.close();
    removeTempHomeSync(pod.root);
  }
}

function databases(pod: CodexPod): { status: unknown; conversations: number } {
  const name = fs.readdirSync(pod.codexHome).find((file) => /^state_\d+\.sqlite$/u.test(file));
  assert.ok(name, "Codex made no state database");
  // The Codex behind a client that just closed may still be closing this file: wait for it, do not fail.
  const file = path.join(pod.codexHome, name);
  const database = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    return {
      status: database.prepare("SELECT status FROM backfill_state").get()?.status,
      conversations: Number(database.prepare("SELECT count(*) AS n FROM threads").get()?.n),
    };
  } finally {
    database.close();
  }
}

function rollouts(pod: CodexPod): string[] {
  return fs
    .readdirSync(path.join(pod.shared, "sessions"), { recursive: true, encoding: "utf8" })
    .filter((file) => /rollout-.*\.jsonl$/u.test(file))
    .map((file) => path.join(pod.shared, "sessions", file));
}

test(
  "real Codex: a prepared pool home starts and works; a new pod resumes a conversation it never saw from a shared folder with 1500 others, without reading them",
  { skip },
  async () => {
    await withCodexPod(async ({ pod, server, preparations, client }) => {
      const first = client();
      await first.start();
      const { sessionId } = await first.createSession();
      await first.prompt(sessionId, "say:one");
      await first.close();
      assert.deepEqual(server.turns, [{ authorized: true, saw: ["one"] }]);
      const [talk, ...more] = rollouts(pod);
      assert.ok(talk && more.length === 0, "the conversation is in the shared folder, once");

      // 1500 other conversations, and one old one among them that no database of this test has ever seen.
      const text = fs.readFileSync(talk, "utf8");
      const idOf = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
      for (let n = 0; n < 1500; n++) {
        const [month, day] = [1 + (n % 12), 1 + (n % 28)].map((part) =>
          String(part).padStart(2, "0"),
        );
        const folder = path.join(pod.shared, "sessions", "2026", month ?? "", day ?? "");
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(
          path.join(folder, `rollout-2026-${month}-${day}T10-00-00-${idOf(n)}.jsonl`),
          text.replaceAll(sessionId, idOf(n)),
        );
      }

      fs.rmSync(pod.codexHome, { recursive: true }); // a new pod: an empty ~/.codex, the same shared folder
      fs.mkdirSync(pod.codexHome);
      const second = client();
      await second.start();
      assert.equal(preparations(), 2, "one per pod");
      assert.equal(Object.keys(linkedHome(pod)).length, 3);
      await second.loadSession(idOf(733));
      await second.prompt(idOf(733), "say:two");
      await second.close();
      assert.deepEqual(server.turns.at(-1), { authorized: true, saw: ["one", "two"] });
      const { status, conversations } = databases(pod);
      assert.equal(status, "complete");
      assert.ok(conversations < 20, `Codex read ${conversations} stored conversations`);
      assert.equal(rollouts(pod).length, 1501, "the resumed conversation went on in its own file");
      assert.deepEqual(server.renewals, [], "somebody asked for a new pass");
    });
  },
);

test(
  "real Codex: three starts that race in a new pod prepare it once, and all three work",
  { skip },
  async () => {
    await withCodexPod(async ({ pod, server, preparations, client }) => {
      await Promise.all(
        ["a", "b", "c"].map(async (word) => {
          const one = client();
          await one.start();
          const { sessionId } = await one.createSession();
          await one.prompt(sessionId, `say:${word}`);
        }),
      );
      assert.equal(preparations(), 1);
      assert.equal(databases(pod).status, "complete");
      assert.deepEqual(server.turns.map((turn) => turn.saw.join(" ")).toSorted(), ["a", "b", "c"]);
      assert.equal(rollouts(pod).length, 3);
    });
  },
);
