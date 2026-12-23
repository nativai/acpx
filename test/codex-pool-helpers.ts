import fs from "node:fs";
import path from "node:path";
import { makeWorld, worldEnv } from "./pod-owner-helpers.js";

/** A pod for the Codex rows: its own home, the box's shared `~/.acpx`, and a stand-in codex-acp. */
export type CodexPod = {
  root: string;
  home: string;
  codexHome: string;
  published: string;
  shared: string;
  adapter: string;
  /** What the stand-in Codex leaves in its databases: complete | running | none | hang | login. */
  stateFile: string;
  /** The pids of a stand-in that hangs, and of its child. */
  pidsFile: string;
  /** Written when the adapter is started as an adapter, i.e. a session would reach Codex. */
  startedFile: string;
  env: Record<string, string | undefined>;
  runs: () => Array<{
    sessionsSeen: number;
    sessionsLinked: boolean;
    home: string;
    scripts: string[];
  }>;
};

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A made-up login in the published shape; `seconds` until its pass ends, `undefined` for a pass that names no end. */
export function loginText(seconds: number | undefined, name = "made-up"): string {
  const auth = {
    chatgpt_plan_type: "pro",
    chatgpt_user_id: "user-test",
    chatgpt_account_id: "acc-test",
  };
  const claims = { "https://api.openai.com/auth": auth };
  const exp = seconds === undefined ? undefined : Math.floor(Date.now() / 1000) + seconds;
  const token = (payload: object) => `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.c2ln`;
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: token({ email: "test@example.com", ...claims }),
      access_token: token({ jti: name, ...(exp === undefined ? {} : { exp }), ...claims }),
      refresh_token: "held-by-the-control-pod",
      account_id: "acc-test",
    },
    last_refresh: new Date().toISOString(),
  });
}

export function standInAdapter(root: string): string {
  return path.join(root, "opt", "codex-acp", "dist", "index.cjs");
}

const STAND_IN = `
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const at = (name) => path.join(__dirname, name);
if (process.argv[2] !== "cli" || process.argv[3] !== "app-server") {
  fs.writeFileSync(at("started"), "x");
  process.exit(1);
}
const home = process.env.CODEX_HOME, sessions = path.join(home, "sessions");
fs.appendFileSync(at("runs"), JSON.stringify({
  sessionsSeen: fs.readdirSync(sessions).length,
  sessionsLinked: fs.lstatSync(sessions).isSymbolicLink(), home,
  scripts: fs.readdirSync(home).filter((name) => /\\.m?js$/.test(name)).sort() }) + "\\n");
const state = fs.readFileSync(at("state"), "utf8");
if (state === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(at("pids"), process.pid + "\\n" + child.pid + "\\n");
  setInterval(() => {}, 1000);
} else {
  if (state === "login") fs.writeFileSync(path.join(home, "auth.json"), "a login made meanwhile");
  if (state !== "none") {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS backfill_state (id INTEGER PRIMARY KEY, status TEXT)");
    db.prepare("INSERT OR REPLACE INTO backfill_state VALUES (1, ?)").run(state === "login" ? "complete" : state);
    db.close();
  }
  process.stdin.once("data", () => process.stdout.write('{"id":1,"result":{}}\\n'));
  process.stdin.once("end", () => process.exit(0));
}
`;

export function makeCodexPod(
  options: { where?: "pool pod" | "home pod" | "control pod" | "elsewhere" } = {},
): CodexPod {
  const where = options.where ?? "pool pod";
  const world = makeWorld("codex", { podName: "ag-c0dec0dec0dec0dec0dec0de" });
  const adapter = standInAdapter(world.root);
  const codexHome = path.join(world.home, ".codex");
  const published = path.join(world.home, ".acpx", "control", "codex");
  const shared = path.join(world.home, ".acpx", "codex");
  for (const folder of [
    path.dirname(adapter),
    codexHome,
    published,
    path.join(shared, "sessions"),
  ]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const beside = (name: string) => path.join(path.dirname(adapter), name);
  fs.writeFileSync(adapter, STAND_IN);
  fs.writeFileSync(beside("state"), "complete");
  fs.writeFileSync(path.join(published, "auth.json"), loginText(864_000), { mode: 0o600 });
  fs.writeFileSync(path.join(published, "config.toml"), 'model = "made-up"\n');
  const env = worldEnv(world, {
    place: where === "pool pod" || where === "home pod" ? "agent-pod" : "control",
    extra: {
      HOME: world.home,
      NV_AGENT_PLACEMENT: where === "home pod" ? "home" : "pool",
      ...(where === "elsewhere" ? { ACPX_POD_TEST_HOME: undefined } : {}),
    },
  });
  return {
    root: world.root,
    home: world.home,
    codexHome,
    published,
    shared,
    adapter,
    stateFile: beside("state"),
    pidsFile: beside("pids"),
    startedFile: beside("started"),
    env,
    runs: () =>
      fs.existsSync(beside("runs"))
        ? fs
            .readFileSync(beside("runs"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as ReturnType<CodexPod["runs"]>[number])
        : [],
  };
}

/** The links in the pod's Codex home, name to target. */
export function linkedHome(pod: CodexPod): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(pod.codexHome, { withFileTypes: true })
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => [entry.name, fs.readlinkSync(path.join(pod.codexHome, entry.name))]),
  );
}

/** Every path under `root` with its kind, mode and bytes (or link target). */
export function snapshot(root: string): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const stat = fs.lstatSync(file);
    const body = entry.isSymbolicLink()
      ? fs.readlinkSync(file)
      : entry.isFile()
        ? fs.readFileSync(file, "utf8")
        : "";
    seen[path.relative(root, file)] = `${stat.mode.toString(8)} ${stat.mtimeMs} ${body}`;
  }
  return seen;
}
