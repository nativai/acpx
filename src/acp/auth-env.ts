import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hasKnownDeadAccounts,
  hasKnownDeadSubs,
  isAccountKnownDead,
  isSubscriptionKnownDead,
} from "../config/known-dead-subscriptions.js";
import {
  ensureProfileOsHarnessProvisioning,
  registryMayConfigureProvisioning,
  type ProvisioningWarningHandler,
} from "../config/os-harness-provisioning.js";
import {
  findProfile,
  getValidEffortsForProfile,
  isSubscriptionProfileLocked,
  loadProfileRegistry,
  type ChatGptProfileEntry,
  type ProfileEntry,
  type ProfileRegistry,
  type SubscriptionProfileEntry,
} from "../config/profiles.js";
import { resolveOpenRouterBaseUrl } from "../config/providers.js";
import type { SubscriptionLookupOptions } from "../config/subscriptions.js";
import {
  chooseSubscriptionConfigDir,
  findSubscription,
  isSubscriptionLocked,
  loadSubscriptionRegistry,
  subscriptionConfigDirExists,
  subscriptionsDir,
} from "../config/subscriptions.js";
import type {
  ConfigDirChoice,
  SubscriptionEntry,
  SubscriptionRegistry,
} from "../config/subscriptions.js";
import { SubscriptionLockedError } from "../errors.js";
import { isPersonId } from "../session/persistence/person.js";
import type { AcpClientOptions } from "../types.js";
import { commandCarriesAdapterToken } from "./adapter-token.js";
import { isClaudeFamilyAgent } from "./agent-command.js";
import { stripAgentInheritedEnv } from "./agent-credential-env.js";
import { type AtriumOsOutcome, applyAtriumOsEnvironment } from "./atrium-os.js";
import { splitCommandLine } from "./client-process.js";
import { isCodexAcpCommand } from "./codex-compat.js";
import { harnessIdForAgentCommand } from "./harness-capabilities.js";
import { isAcpxPerSessionConfigDir } from "./harness-config-dir.js";
import { ATTRIBUTION_LOG_FILENAME } from "./openrouter-attribution.js";
import { reportRoutingPolicyWarning, resolveBoxRouting } from "./openrouter-provider-policy.js";
import type { ShimHandle } from "./openrouter-shim.js";
import { spawnOpenRouterShim } from "./openrouter-shim.js";
import { ensureSessionSharedTmpDir } from "./session-shared-tmp-dir.js";
import { ensureSessionTmpDir } from "./session-tmp-dir.js";
import { applyFuncnestLimit } from "./shell-recursion-limit.js";

const AUTH_ENV_PREFIX = "ACPX_AUTH_";
export const ACPX_EFFECTIVE_PROFILE_ENV = "ACPX_EFFECTIVE_PROFILE";
export const ACPX_EFFECTIVE_ACCOUNT_ENV = "ACPX_EFFECTIVE_ACCOUNT";
export const ACPX_EFFECTIVE_ADAPTER_ENV = "ACPX_EFFECTIVE_ADAPTER";
export const ACPX_EFFECTIVE_AUTH_MODE_ENV = "ACPX_EFFECTIVE_AUTH_MODE";
export const ACPX_EFFECTIVE_ANCHOR_ENV = "ACPX_EFFECTIVE_ANCHOR";
// The bricks-realm credential family and its strip live in ONE place for this repo — and they have
// to, because this file is only LAYER 2 of three. The two sites that spawn the brick CLI itself
// never reach this file at all. See src/bricks-credential.ts.
export { ACPX_BRICKS_CREDENTIAL_ENV_PREFIX } from "../bricks-credential.js";

export type EffectiveAccountMetadata = {
  effectiveAccount: string;
  effectiveProfile?: string;
  effectiveAdapter?: string;
  effectiveAuthMode?: string;
  effectiveAnchor?: string;
  effectiveResolutionMethod?: "path" | "selection";
};

function toEnvToken(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function nonEmptyEnvString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function effectiveResolutionMethod(authMode: string | undefined): "path" | "selection" | undefined {
  return authMode === undefined ? undefined : "path";
}

export function effectiveAccountMetadataFromEnv(
  env: NodeJS.ProcessEnv,
): EffectiveAccountMetadata | undefined {
  const effectiveAccount = nonEmptyEnvString(env[ACPX_EFFECTIVE_ACCOUNT_ENV]);
  if (effectiveAccount === undefined) {
    return undefined;
  }
  const effectiveAuthMode = nonEmptyEnvString(env[ACPX_EFFECTIVE_AUTH_MODE_ENV]);
  return {
    effectiveAccount,
    ...(nonEmptyEnvString(env[ACPX_EFFECTIVE_PROFILE_ENV]) !== undefined
      ? { effectiveProfile: nonEmptyEnvString(env[ACPX_EFFECTIVE_PROFILE_ENV]) }
      : {}),
    ...(nonEmptyEnvString(env[ACPX_EFFECTIVE_ADAPTER_ENV]) !== undefined
      ? { effectiveAdapter: nonEmptyEnvString(env[ACPX_EFFECTIVE_ADAPTER_ENV]) }
      : {}),
    ...(effectiveAuthMode !== undefined ? { effectiveAuthMode } : {}),
    ...(nonEmptyEnvString(env[ACPX_EFFECTIVE_ANCHOR_ENV]) !== undefined
      ? { effectiveAnchor: nonEmptyEnvString(env[ACPX_EFFECTIVE_ANCHOR_ENV]) }
      : {}),
    ...(effectiveResolutionMethod(effectiveAuthMode) !== undefined
      ? { effectiveResolutionMethod: effectiveResolutionMethod(effectiveAuthMode) }
      : {}),
  };
}

function buildAuthEnvKey(methodId: string): string | undefined {
  const token = toEnvToken(methodId);
  return token.length > 0 ? `${AUTH_ENV_PREFIX}${token}` : undefined;
}

const authEnvKeyCache = new Map<string, string | undefined>();

function authEnvKey(methodId: string): string | undefined {
  const cached = authEnvKeyCache.get(methodId);
  if (cached !== undefined) {
    return cached;
  }
  const key = buildAuthEnvKey(methodId);
  authEnvKeyCache.set(methodId, key);
  return key;
}

export function readEnvCredential(methodId: string): string | undefined {
  const key = authEnvKey(methodId);
  if (!key) {
    return undefined;
  }
  const value = process.env[key];
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function promotePrefixedAuthEnvironment(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(AUTH_ENV_PREFIX)) {
      continue;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      continue;
    }

    const normalized = key.slice(AUTH_ENV_PREFIX.length);
    if (!normalized || env[normalized] != null) {
      continue;
    }

    env[normalized] = value;
  }
}

/** PID 1's environment — NUL-separated `KEY=value`. */
export const PID1_ENVIRON_FILE = "/proc/1/environ";
/** The in-pod authoritative namespace (`dev-<box>`). */
export const SERVICE_ACCOUNT_NAMESPACE_FILE =
  "/var/run/secrets/kubernetes.io/serviceaccount/namespace";
const RESOLV_CONF_FILE = "/etc/resolv.conf";

/** `search dev-<box>.svc.cluster.local …` → the `<box>` token. */
function boxTokenFromResolvConf(resolvConf: string): string | undefined {
  const match = resolvConf.match(/^search\s+(\S+)/m);
  if (!match) {
    return undefined;
  }
  return match[1].match(/^dev-([a-z0-9-]+)\.svc\.cluster\.local$/i)?.[1];
}

/** `search dev-konsiq.svc.cluster.local …` → `dev-konsiq`. Pure. */
export function parseNamespaceFromResolvConf(resolvConf: string): string | undefined {
  const box = boxTokenFromResolvConf(resolvConf);
  return box ? `dev-${box}` : undefined;
}

/** `KEY=value\0KEY2=value2\0` → the value of `name`. Pure. */
export function envValueFromEnviron(environ: string, name: string): string | undefined {
  for (const pair of environ.split("\0")) {
    const eq = pair.indexOf("=");
    if (eq <= 0 || pair.slice(0, eq) !== name) {
      continue;
    }
    const value = pair.slice(eq + 1).trim();
    if (value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * The box's CANONICAL public base URL from acpx-ui's hostmap cache — the entry
 * matching this namespace whose `source` is not `"alias"`. Mirrors acpx-ui's
 * `canonicalPublicBaseForNamespace` (`packages/hostmap/core/map.ts`), including
 * its `source !== "alias"` test, so a sourceless entry still counts as canonical.
 * acpx cannot import that package (different repo, no dependency on it), so the
 * ~15 lines are duplicated here rather than shared. Pure; any malformed or
 * unexpected shape is a miss, never a throw.
 */
function canonicalHostFromCacheEntry(entry: unknown, namespace: string): string | undefined {
  if (typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const { host, namespace: entryNamespace, source } = entry as Record<string, unknown>;
  if (entryNamespace !== namespace || source === "alias" || typeof host !== "string") {
    return undefined;
  }
  return nonEmptyEnvString(host);
}

export function canonicalBaseUrlFromHostmapCache(
  cacheJson: string,
  namespace: string,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cacheJson);
  } catch {
    return undefined;
  }
  const entries = (parsed as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) {
    return undefined;
  }
  for (const entry of entries) {
    const host = canonicalHostFromCacheEntry(entry, namespace);
    if (host) {
      return `https://${host}`;
    }
  }
  return undefined;
}

/** The file contents each derivation rung consumes. Absent = that rung misses. */
export type BoxBaseUrlSources = {
  pid1Environ?: string;
  namespaceFile?: string;
  resolvConf?: string;
  hostmapCache?: string;
};

/** This box's namespace: the service-account file if present, else resolv.conf. */
function namespaceFromSources(sources: BoxBaseUrlSources): string | undefined {
  return (
    nonEmptyEnvString(sources.namespaceFile) ??
    (sources.resolvConf ? parseNamespaceFromResolvConf(sources.resolvConf) : undefined)
  );
}

/**
 * Rungs 2–3 of the ladder on `resolveAcpxUiBaseUrl`, as a pure function of the
 * file contents — so the ordering is testable without a filesystem or a box.
 * Undefined when both miss; the caller then throws rather than inventing a host.
 *
 * ⚠️ DO NOT ADD A RUNG THAT BUILDS A HOSTNAME OUT OF THE NAMESPACE. It reads as a
 * free safety net and it is the bug this function was cut back to remove. A rule
 * of the shape `https://acpx.${box}.nativai.de` hardcodes two things that are
 * CONFIGURATION, not structure: the service label (`acpx.`) and the order
 * (`nativai.de`). It is already the WRONG host on konsiq, labidio and tubeyakker,
 * which are canonically served at `acpx.devbox.konsiq.de` / `.labidio.de` /
 * `.tubeyakker.com` — a third TLD no hostname rule can reach — and it mints a DEAD
 * host on every box the moment the service label moves (brick f29ba473). resolv.conf
 * still feeds this ladder, but only the NAMESPACE, which is a key into the map of
 * hosts the fleet actually published — never a hostname of our own invention.
 * Red on reintroduction: "ladder: resolv.conf alone yields NOTHING — it supplies a
 * namespace, not a hostname" in `test/canonical-box-base-url.test.ts`.
 */
export function deriveBoxBaseUrlFrom(sources: BoxBaseUrlSources): string | undefined {
  const fromPid1 = sources.pid1Environ
    ? envValueFromEnviron(sources.pid1Environ, "ACPX_UI_BASE_URL")
    : undefined;
  if (fromPid1) {
    return fromPid1;
  }
  const namespace = namespaceFromSources(sources);
  return namespace && sources.hostmapCache
    ? canonicalBaseUrlFromHostmapCache(sources.hostmapCache, namespace)
    : undefined;
}

/** Read a file as UTF-8, or undefined when missing / unreadable. Never throws. */
function readFileOrUndefined(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * acpx-ui's hostmap cache. `ACPX_HOSTMAP_CACHE_FILE` overrides the default, matching
 * the knob acpx-ui's own `resolveHostmapCacheFile` honours when it WRITES the file —
 * if the two disagreed on the path we would read a cache nobody writes.
 */
function hostmapCacheFile(env: NodeJS.ProcessEnv): string {
  const explicit = nonEmptyEnvString(env.ACPX_HOSTMAP_CACHE_FILE);
  return explicit ? resolvePath(explicit) : join(homedir(), ".acpx", "hostmap-cache.json");
}

// Cache the box's files: none of them changes within a process, and this resolver
// runs on every spawn. Undefined = not yet read.
let cachedBoxBaseUrlSources: BoxBaseUrlSources | undefined;

function boxBaseUrlSources(env: NodeJS.ProcessEnv): BoxBaseUrlSources {
  cachedBoxBaseUrlSources ??= {
    pid1Environ: readFileOrUndefined(PID1_ENVIRON_FILE),
    namespaceFile: readFileOrUndefined(SERVICE_ACCOUNT_NAMESPACE_FILE),
    resolvConf: readFileOrUndefined(RESOLV_CONF_FILE),
    hostmapCache: readFileOrUndefined(hostmapCacheFile(env)),
  };
  return cachedBoxBaseUrlSources;
}

/**
 * What the warning below says. Every rung missed, so the ONE thing that can fix it
 * is configuration — name it, name the paths that were tried, and say plainly that
 * acpx declines to guess, so the reader does not "helpfully" add the guess back.
 * Carries NO example hostname on purpose: a "did you mean" here would be the
 * fabrication coming back in through the diagnostic.
 */
export function unresolvedBaseUrlMessage(hostmapCachePath: string): string {
  return [
    "[acpx] cannot determine this box's acpx-ui base URL —",
    "ACPX_SESSION_URL and ACPX_UI_BASE_URL will be left UNSET for spawned agents.",
    `Tried, in order: $ACPX_UI_BASE_URL; ACPX_UI_BASE_URL in ${PID1_ENVIRON_FILE};`,
    `the canonical host for this box's namespace in acpx-ui's hostmap cache (${hostmapCachePath}).`,
    "Fix: set ACPX_UI_BASE_URL to this box's acpx-ui URL (the box's own pod env is where it belongs).",
    "acpx will not build a hostname out of the Kubernetes namespace: the service label and the",
    "domain are configuration, not structure, so a constructed host is already wrong on the",
    "product boxes and dead on every box once the service label moves.",
  ].join(" ");
}

/**
 * Rung 1 plus `deriveBoxBaseUrlFrom`, as a pure function of an env and the box's
 * file contents — so the whole ladder, including its miss, is testable without a
 * filesystem or a box. Undefined when every rung misses; PURE, so the warning is
 * the impure caller's job.
 */
export function acpxUiBaseUrlFrom(
  env: NodeJS.ProcessEnv,
  sources: BoxBaseUrlSources,
): string | undefined {
  const raw = env.ACPX_UI_BASE_URL?.trim();
  const base = raw && raw.length > 0 ? raw : deriveBoxBaseUrlFrom(sources);
  return base ? base.replace(/\/+$/, "") : undefined;
}

// One warning per process: the resolver runs on every spawn, and a per-spawn repeat
// would bury the line it is trying to make visible.
let warnedUnresolvedBaseUrl = false;

/**
 * The acpx-ui base URL for THIS box. Every session URL acpx composes funnels
 * through here, so this is the single point that decides the host agents see.
 * Precedence, first hit wins:
 *   1. explicit ACPX_UI_BASE_URL env (operator override / test seam)
 *   2. ACPX_UI_BASE_URL out of /proc/1/environ — the box's OWN answer. `ssh` does
 *      not carry the container env, so a shell reached as `ssh-remote <box> -- …`
 *      sees an empty $ACPX_UI_BASE_URL while PID 1 still holds the real one.
 *   3. the CANONICAL host for this namespace from acpx-ui's hostmap cache
 *   4. there is no rung 4 — it returns UNDEFINED and warns once.
 *
 * ⚠️ UNDEFINED IS AN ANSWER; DO NOT GIVE IT A FALLBACK. Two used to sit below
 * rung 3 — a structural guess `https://acpx.<box>.nativai.de` built from the
 * namespace, and a literal `https://acpx.devbox.nativai.de` default — and both
 * mint a host that is merely PLAUSIBLE. The literal names another box outright;
 * the guess is already wrong for konsiq, labidio and tubeyakker, canonically
 * served at `acpx.devbox.konsiq.de` / `.labidio.de` / `.tubeyakker.com` (a third
 * TLD, which is why no hostname rule can cover the fleet), and BOTH name a service
 * label that stops existing when it moves. A fabricated URL is worse than a missing
 * one: it is well-formed, it is stored forever in session records, commit trailers
 * and `GIT_AUTHOR_EMAIL`, and nothing downstream can tell it from a real one.
 * brick f29ba473.
 *
 * ⚠️ AND IT MUST NOT THROW EITHER — a throw here would block EVERY spawn on a host
 * where no rung resolves, and the rung-5 literal's own comment ("non-cluster /
 * unknown namespace") records that its authors expected exactly such a host to
 * exist. The `string | undefined` return is deliberate: it makes every caller
 * decide, under the typechecker, between omitting the URL and inventing one. This
 * is the same rule the OS states for agents — with no session URL, SKIP the URL
 * rather than guess — and the callers already had the shape for it
 * (`applyGitCommitAttribution` has always returned early on an unusable host).
 * Rungs 1–3 cover all five boxes today (measured 2026-09-11: rung 1 or 2 hits on
 * every one), so the degraded path is unreachable in the deployed configuration.
 *
 * ⚠️ Kept SYNCHRONOUS deliberately: every rung is a `readFileSync`, and the call
 * sites are synchronous. acpx-ui's equivalent ladder has a further
 * `GET 127.0.0.1:3456/api/config` rung — do NOT port it here, it would force an
 * async refactor of every caller for a case rungs 2–3 already cover on all five
 * boxes.
 */
export function resolveAcpxUiBaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const base = acpxUiBaseUrlFrom(env, boxBaseUrlSources(env));
  if (!base && !warnedUnresolvedBaseUrl) {
    warnedUnresolvedBaseUrl = true;
    process.stderr.write(`${unresolvedBaseUrlMessage(hostmapCacheFile(env))}\n`);
  }
  return base;
}

/**
 * Absolute path to the acpx-shipped git hooks directory (repo-root `git-hooks/`),
 * resolved relative to the bundled dist entry (dist/cli.js → ../git-hooks). The
 * deployed acpx is a full git checkout, so the committed hook is present on disk.
 * Returns undefined if resolution somehow yields a non-absolute path (guarded so
 * we never activate core.hooksPath with a half-formed value).
 */
export function resolveAcpxHooksDir(): string | undefined {
  try {
    const dir = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "git-hooks");
    return isAbsolute(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Append one git config override via the additive GIT_CONFIG_COUNT/KEY_n/VALUE_n
 * env protocol (git ≥ 2.31), never clobbering a pre-existing count. This is the
 * `-c key=value`-style path — unlike GIT_CONFIG_GLOBAL it preserves the user's
 * global config (e.g. the `url.insteadOf` GitHub-token rewrite).
 */
function appendGitConfigEnv(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  const count = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  env.GIT_CONFIG_COUNT = String(count + 1);
}

/**
 * Automatic commit attribution (brick fc36b374): make every git commit an
 * acpx-spawned agent authors carry the agent identity as the git author/committer,
 * and activate the shipped prepare-commit-msg hook (which appends `Session:` /
 * `Message:` trailers) via env-scoped core.hooksPath. Gated on a resolvable acpx
 * record id; no-op-safe — if any input is missing we skip that piece rather than
 * emit a half-formed value. Scope is exactly "processes acpx spawned": humans and
 * non-agent git are untouched (no global config, no repo .git/hooks change).
 */
function applyGitCommitAttribution(
  env: NodeJS.ProcessEnv,
  sessionContext: AgentSessionContext,
  baseUrl: string,
): void {
  const recordId = sessionContext.acpxRecordId?.trim();
  if (!recordId) {
    return;
  }
  let host: string;
  try {
    host = new URL(baseUrl).host;
  } catch {
    return;
  }
  if (!host) {
    return;
  }
  const email = `${recordId}@${host}`;
  const name =
    nonEmptyEnvString(sessionContext.sessionName ?? undefined) ?? `acpx:${recordId.slice(0, 8)}`;
  env.GIT_AUTHOR_NAME = name;
  env.GIT_AUTHOR_EMAIL = email;
  env.GIT_COMMITTER_NAME = name;
  env.GIT_COMMITTER_EMAIL = email;
  const hooksDir = resolveAcpxHooksDir();
  if (hooksDir) {
    appendGitConfigEnv(env, "core.hooksPath", hooksDir);
  }
  appendGitConfigEnv(env, "core.fsmonitor", "false");
}

export type AgentSessionContext = {
  acpxRecordId: string;
  sessionName?: string | null;
  parentSessionId?: string | null;
  /**
   * The parent session's FULL acpx-ui URL (host + id), used for cross-machine
   * lineage. When the parent lives on another box, its bare id cannot identify
   * it locally — only the URL carries the host. Set from `--parent-session-url`
   * or the spawning agent's ACPX_SESSION_URL at creation. When absent, the
   * parent URL is derived from parentSessionId against the LOCAL base URL
   * (correct same-box). Carried into the bridge's session/new `_meta`. (FW-19)
   */
  parentSessionUrl?: string | null;
  brick?: string | null;
  brickPath?: string | null;
  agentFolder?: string | null;
  /** C7 (brick 09197f03) — `<brick>/agents/<seat8>/`, exported as $ACPX_SEAT_FOLDER; null when seat-less. */
  seatFolder?: string | null;
  /**
   * Selected Claude subscription id (from ~/.acpx/subscriptions/registry.json).
   * When set and resolvable, buildAgentEnvironment points the adapter at that
   * subscription's CLAUDE_CONFIG_DIR. Unset means raw global ~/.claude; registry
   * defaults are resolved earlier by the session binding layer, not here.
   * Mirrors how per-session `model` flows from the session record.
   */
  subscriptionId?: string | null;
  /**
   * Profile id from session_options.profile — takes priority over subscriptionId
   * when set. The profile-based auth is applied asynchronously after the
   * synchronous env build (see applyProfileAuth in client.ts usage).
   */
  profileId?: string | null;
  /**
   * Per-session reasoning effort override. Overrides profile.reasoningEffort when
   * set. For openrouter profiles only — passed to spawnOpenRouterShim via the
   * shim's OR_REASONING_EFFORT env var. Must be in the profile's valid effort set.
   */
  reasoningEffort?: string | null;
  /**
   * SEATS (C3/D-B1-9, brick 5ad22d5d). This session's OWN seat id — composed
   * into ACPX_SEAT_URL exactly as acpxRecordId is composed into
   * ACPX_SESSION_URL. Absent on the transient creation spawn (mirrors
   * acpxRecordId's own "" on that spawn — see creationSessionContext in
   * session-management.ts), present on every subsequent spawn once the
   * record carries it.
   */
  seatId?: string | null;
  /**
   * P1 (brick e9f71106, F-W1-2) — the pi session this spawn will RESUME (the record's `acpSessionId`), so the
   * config-dir writer can check that ITS transcript in the box store is writable before pi starts. `null` for
   * a spawn that creates a new session. Never reaches the adapter's environment.
   */
  piResumeSessionId?: string | null;
  /**
   * The PARENT's seat id — composed into ACPX_PARENT_SEAT_URL exactly as
   * parentSessionId/parentSessionUrl are composed into
   * ACPX_PARENT_SESSION_URL. Unlike parentSessionUrl there is no separate
   * "explicit URL" form here: a seat is box-scoped by design (C1), so this
   * is only ever populated from a SAME-BOX parent's own record.
   */
  parentSeatId?: string | null;
  /**
   * The holder's OWN display ordinal in its seat (`record.holderOrdinal`) — exported as
   * `ACPX_SEAT_ORDINAL`. `ACPX_SESSION_NAME` is the SEAT's name (D-IDENTITY), the same for every
   * holder, so this is the only fact in the environment that says WHICH holder an agent is: the
   * brick CLI composes its default journal author from it (`<seat> #<ordinal> (session:<id8>)`).
   */
  seatOrdinal?: number | null;
  /**
   * Whom this session works for (PERSON-CONTRACT C8.6, brick b0968426): the record's `principal_id` /
   * `principal_name`, exported as `ACPX_PRINCIPAL_ID` / `ACPX_PRINCIPAL_NAME`. Both are absent for a session
   * with no principal — the variables are then UNSET, never empty — and `principalEnvOf` is the one place a
   * record's metadata becomes these two fields.
   */
  principalId?: string | null;
  principalName?: string | null;
  /**
   * P3a §1.5 — the session's stored OS choice, the raw `metadata.atrium_os` (absent / `default` = the
   * box default). `applyAtriumOsEnvironment` resolves it to the spawn's `$ATRIUM_OS` and PATH.
   */
  osChoice?: string | null;
  /**
   * P3a §4.2 (codex carry) — the record's `metadata.atrium_os_primer_error`: a primer failure stored by
   * an earlier spawn. A spawn that renders no primer of its own re-arms the OS notice from it.
   */
  osPrimerError?: string | null;
  /**
   * Brick fac2128a §4.2 — the seat's name is still GENERIC at this spawn (`seatNameIsGeneric`: unnamed,
   * or equal to the holder's `metadata.seat_auto_name`), exported as `ACPX_SEAT_NAME_GENERIC=1`; `false`
   * leaves the variable UNSET. ⚠️ NON-OPTIONAL ON PURPOSE: every context builder must decide it, so a new
   * builder cannot silently omit it — and the creation spawn of a JOIN must read the joined seat, never
   * treat its absent `seatName` as "unnamed" (`creationSessionContext`).
   */
  seatNameGeneric: boolean;
};

/**
 * `ACPX_AGENT_TYPE` — the harness the session's agent process is, named at the
 * acpx layer for the agent itself (brick://aa74cb34).
 *
 * WHY this exists: acpx injected nine session facts and never the one an agent
 * needs to reason about its own spawns. Measured on the deployed build, the
 * environment of a live pi session named its box, its session, its parent and
 * its brick, but nothing named its harness — so the only cross-harness
 * self-identification an agent had was inference.
 *
 * `ACPX_EFFECTIVE_ADAPTER` is NOT that signal and must not be mistaken for it.
 * It is stamped by `stampEffectiveAccount` on the Claude-credential path and
 * names the AUTH adapter, not the harness. Measured against live pi adapters'
 * /proc environs it fails in BOTH directions: **absent** in a pi session
 * spawned from the UI, and **present, reading `claude`**, in a pi session
 * spawned by a claude parent — it is not cleared below, so it survives the
 * `{...process.env}` copy. A variable that looks authoritative, is right for
 * one harness, and is either missing or confidently wrong for the rest. (That
 * leak is a separate defect and is deliberately NOT fixed here.)
 *
 * The value is the {@link HarnessId} for `agentCommand`, resolved through the
 * single adapter classifier. This is deliberately NOT a second classifier and
 * must not become one — `harnessIdForAgentCommand` delegates to
 * `acpAdapterKind`, and re-deriving the answer here is exactly the duplication
 * that module's own contract forbids.
 *
 * ⚠️ UNSET IS THE HONEST ANSWER for an adapter the descriptor does not
 * classify — never a default, never a guess. `harnessIdForAgentCommand` returns
 * `undefined` meaning *"acpx cannot say"*, and an agent that reads a confidently
 * WRONG harness is worse off than one that reads nothing: absence is legible as
 * "I must find out another way", while a wrong value is acted upon. That is the
 * same failure this variable exists to end, so it must not be reintroduced here.
 */
function applyAgentTypeEnvironment(env: NodeJS.ProcessEnv, agentCommand: string | undefined): void {
  const harnessId = harnessIdForAgentCommand(agentCommand);
  if (harnessId !== undefined) {
    env.ACPX_AGENT_TYPE = harnessId;
  }
}

/**
 * Claude Code's automatic memory is OFF for every agent acpx spawns (brick 7de83919, CONCEPTION
 * c53cbd97 §7). With every new session at the shared session root, the memory folder is
 * `projects/-workspace/memory/` for EVERY session of a subscription, so one agent's memory would be
 * loaded into every other agent's prompt; the Operating System bans harness memory outright.
 *
 * ⚠️ AN OVERWRITE, NEVER A DEFAULT: Claude Code reads an inherited defined-falsy value (`"0"`,
 * `"false"`) as FORCED ON, over any setting — so `??=` would let a parent's `=0` switch it back on.
 * Unconditional (not gated on the harness): inert for Codex and Pi, and it also reaches a `claude`
 * CLI an agent runs from its own shell. `test/auto-memory-env.test.ts` pins both.
 */
export const AUTO_MEMORY_OFF_ENV = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";

function applyAutoMemoryOff(env: NodeJS.ProcessEnv): void {
  env[AUTO_MEMORY_OFF_ENV] = "1";
}

/**
 * The ceiling, in tokens, on how much of one tool call's output a Codex agent can
 * read back (`tool_output_token_limit`). Codex's per-call `max_output_tokens` is
 * clamped to it, and the OS include renders reach ~217 KB (≥ ~60k tokens), so a
 * lower ceiling silently truncates a role/skill load mid-file.
 *
 * Daniel's decision (brick://ab9e9ebe): every box gets 200000, and a new box must
 * get it without anyone remembering to set it. It is therefore delivered HERE, per
 * adapter spawn, through the `CODEX_CONFIG` env var codex-acp already merges into
 * every thread it starts, resumes or forks (`createSessionConfig`) — and
 * `~/.codex/config.toml` no longer carries it. Do not move it back into a per-box
 * file: that is the arrangement that left four boxes without it.
 */
export const CODEX_TOOL_OUTPUT_TOKEN_LIMIT = 200_000;

const CODEX_TOOL_OUTPUT_TOKEN_LIMIT_KEY = "tool_output_token_limit";

/**
 * Put {@link CODEX_TOOL_OUTPUT_TOKEN_LIMIT} into a codex adapter's `CODEX_CONFIG`.
 *
 *  - absent / blank        → `{"tool_output_token_limit":200000}`
 *  - JSON object, no key   → the key is added; every other key is kept
 *  - JSON object, has key  → untouched: an operator's explicit value wins
 *  - anything else         → untouched, with one stderr warning. codex-acp
 *    `JSON.parse`s the variable itself, so rewriting it would not make that
 *    failure any better, only harder to attribute.
 *
 * Non-codex adapters are never touched. The gate is the single codex classifier
 * (`isCodexAcpCommand`), keyed on the REAL production command shape
 * `node /opt/codex-acp/dist/index.js`.
 */
function applyCodexToolOutputLimit(env: NodeJS.ProcessEnv, agentCommand: string | undefined): void {
  if (agentCommand === undefined) {
    return;
  }
  const split = splitCommandLine(agentCommand);
  if (!isCodexAcpCommand(split.command, split.args)) {
    return;
  }
  const config = parseCodexConfigEnv(env.CODEX_CONFIG);
  if (config === undefined) {
    process.stderr.write(
      `[acpx] CODEX_CONFIG is not a JSON object; leaving it untouched, so ` +
        `${CODEX_TOOL_OUTPUT_TOKEN_LIMIT_KEY} is not set for this codex session.\n`,
    );
    return;
  }
  if (Object.prototype.hasOwnProperty.call(config, CODEX_TOOL_OUTPUT_TOKEN_LIMIT_KEY)) {
    return;
  }
  env.CODEX_CONFIG = JSON.stringify({
    ...config,
    [CODEX_TOOL_OUTPUT_TOKEN_LIMIT_KEY]: CODEX_TOOL_OUTPUT_TOKEN_LIMIT,
  });
}

/** `{}` for an absent/blank value, the parsed object, or `undefined` when it is not a JSON object. */
function parseCodexConfigEnv(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw.trim() === "") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

const WORKBENCH_SEAT_PLACEHOLDER = "{seat}";
const WORKBENCH_SEAT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `ACPX_WORKBENCH_HOST` — this seat's own workbench address (per-seat workbench plan I1/K2, brick
 * 79f7a34f): `ACPX_WORKBENCH_HOST_TEMPLATE` from acpx's own env with its one `{seat}` replaced by the
 * lowercase seat UUID. Its presence is what switches a process to per-seat workbenches (K14), so every
 * case that is not a clean template plus a seat UUID exports NOTHING:
 *
 *  - template unset / blank, or no seat (the transient creation spawn) → absent, silently
 *  - template without `{seat}`, or with it more than once              → absent, one stderr warning
 *  - seat that is not a UUID (contract C0 refuses anything else)       → absent, one stderr warning
 *
 * No `baseUrl` gate, unlike ACPX_SEAT_URL: the seat id alone composes the address. The caller has
 * already deleted any inherited value (the FW-07 block), so absent here really is absent.
 */
function applyWorkbenchHostEnvironment(
  env: NodeJS.ProcessEnv,
  seatId: string | null | undefined,
): void {
  const template = env.ACPX_WORKBENCH_HOST_TEMPLATE?.trim();
  const seat = seatId?.trim().toLowerCase();
  if (!template || !seat) {
    return;
  }
  if (template.split(WORKBENCH_SEAT_PLACEHOLDER).length !== 2) {
    process.stderr.write(
      `[acpx] ACPX_WORKBENCH_HOST_TEMPLATE must contain ${WORKBENCH_SEAT_PLACEHOLDER} exactly once; ` +
        `ACPX_WORKBENCH_HOST is not set for this session.\n`,
    );
    return;
  }
  if (!WORKBENCH_SEAT_KEY.test(seat)) {
    process.stderr.write(
      `[acpx] seat id ${JSON.stringify(seat)} is not a UUID; ACPX_WORKBENCH_HOST is not set for this session.\n`,
    );
    return;
  }
  env.ACPX_WORKBENCH_HOST = template.replace(WORKBENCH_SEAT_PLACEHOLDER, seat);
}

function preservesInheritedClaudeEffort(agentCommand: string | undefined): boolean {
  if (isClaudeFamilyAgent(agentCommand)) {
    return true;
  }
  if (!agentCommand?.trim()) {
    return false;
  }
  const { command, args } = splitCommandLine(agentCommand);
  // Legacy PTY preservation is local to this metadata rule; it is not an SDK/account family.
  return commandCarriesAdapterToken(command, args, "claude-pty-acp");
}

// eslint-disable-next-line complexity -- fork integration function; intentionally over budget, refactor would risk verified merge semantics
function buildAgentEnvironment(
  authCredentials: Record<string, string> | undefined,
  sessionContext?: AgentSessionContext,
  lookupOptions?: SubscriptionLookupOptions,
  agentCommand?: string,
  onProvisioningWarning?: ProvisioningWarningHandler,
  onAtriumOs?: (outcome: AtriumOsOutcome) => void,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  promotePrefixedAuthEnvironment(env);
  // FW-07: never inherit stale acpx process context from {...process.env}
  // (e.g. a long-lived queue-owner that served a different session). Clear these,
  // then set only from THIS spawn context below so a bridge session can never
  // carry another session identity.
  delete env.ACPX_SESSION_URL;
  // SEATS (C3/D-B1-8, brick 5ad22d5d). SAME reasoning as ACPX_SESSION_URL
  // immediately above, and the two MUST move together: adding these only to
  // the write block below would reintroduce FW-07 for seat identity — a
  // long-lived queue owner that served a different session would leak a
  // STALE ACPX_SEAT_URL into a child whenever the write path's guards don't
  // fire, and the symptom is a child reporting into someone else's seat, the
  // exact failure this delete block exists to prevent, wearing the costume
  // of the feature working.
  delete env.ACPX_SEAT_URL;
  delete env.ACPX_PARENT_SEAT_URL;
  // Per-seat workbench (brick 79f7a34f) — the workbench address is seat identity like ACPX_SEAT_URL: a
  // long-lived owner that served another seat must never hand that seat's workbench to this child. Re-set
  // below from THIS spawn's seat by applyWorkbenchHostEnvironment, or stays absent.
  delete env.ACPX_WORKBENCH_HOST;
  // eb8b1fa3 — the holder's own ordinal is session identity like the two above: an inherited value would
  // label a child's journal lines with its PARENT's holder number. Re-set below from THIS spawn's context.
  delete env.ACPX_SEAT_ORDINAL;
  // brick b0968426 (C8.6) — whom the session works for is session identity like every variable above: a
  // child of a long-lived owner, or of a person's session when this session has NO principal, must not carry
  // the caller's person. Re-set below from THIS spawn's record, or stays absent (never empty).
  delete env.ACPX_PRINCIPAL_ID;
  delete env.ACPX_PRINCIPAL_NAME;
  // brick c2df657e — the OpenRouter sticky-routing key the seeded pi extension
  // reads (PI_ROUTING_EXTENSION_CODE). Session identity, same reasoning as
  // ACPX_SESSION_URL: a stale value would pin another session's provider cache
  // key onto this adapter's requests.
  delete env.ACPX_SESSION_RECORD_ID;
  // brick ceca191f — same reasoning as ACPX_SESSION_RECORD_ID immediately
  // above: a scratch directory path is session identity, and an inherited
  // value would point a child at ITS PARENT's `/tmp/acpx-<uuid>` rather
  // than its own. Re-set below, keyed off THIS spawn's own acpxRecordId.
  delete env.ACPX_SESSION_TMP;
  // brick f61391ac — TIER 2, and the strip matters MORE here than for tier 1
  // above. Both are session identity, so an inherited value points a child at
  // its parent's directory either way — but tier 1's root is per-pod `/tmp`,
  // wiped on restart, whereas this one is on the shared PVC and survives. An
  // un-stripped value would therefore have a child writing into a LIVE
  // PARENT's shared scratch, where both pods and a still-running parent can
  // see it. Re-set below, keyed off THIS spawn's own acpxRecordId.
  delete env.ACPX_SESSION_SHARED_TMP;
  delete env.ACPX_PARENT_SESSION_URL;
  delete env.ACPX_SESSION_NAME;
  // Brick fac2128a — "your seat's name is still generic" is seat identity like ACPX_SESSION_NAME: a child of a
  // long-lived owner or of a generic seat must never inherit it, or its agent would rename a seat a person
  // named. Re-set below only when THIS spawn's context says so.
  delete env.ACPX_SEAT_NAME_GENERIC;
  // ── TOMBSTONE STRIP (brick b11f98fb, 2026-09-19) — HAS A RETIREMENT CONDITION ──
  //
  // WHAT: the legacy task-folder mechanism is removed. NOTHING in this codebase sets
  // ACPX_TASK_FOLDER any more — this line only ERASES it, it never populates it.
  //
  // WHY IT STILL EXISTS: an agent process started BEFORE the removal still carries the
  // variable in its live environment, and a live process's env cannot be mutated in
  // place. The list above is ALLOW-BY-OMISSION (see the prefix-rule note below), so
  // without this line that dead value would be inherited into every session such a
  // process spawns — and long-lived sessions here routinely outlive a deploy.
  //
  // WHEN TO DELETE IT: once no agent process predating 2026-09-19 can still be running
  // on any box — i.e. after every box has been re-rolled since then, which a pod
  // restart guarantees. At that point there is no source for the variable and this line
  // is pure dead code: delete it and the paired test below.
  //   test/spawn-options.test.ts → "buildAgentSpawnOptions clears a stale inherited
  //   ACPX_TASK_FOLDER" is the ONLY thing holding this line. They retire together.
  //
  // Do NOT preserve this out of caution once that condition is met, and do NOT delete
  // it before: both failure modes are why this paragraph names the condition instead of
  // leaving a bare `delete` for the next sweep to guess at.
  delete env.ACPX_TASK_FOLDER;
  delete env.ACPX_BRICK;
  delete env.ACPX_BRICK_PATH;
  // C7 (brick 09197f03) — the agent's workspace folders are session identity like every variable above, and
  // were MISSING from this list: ACPX_AGENT_FOLDER was only ever written, never cleared, so a brick-less or
  // seat-less child of a long-lived queue owner inherited its parent's folder. ACPX_SEAT_FOLDER is the new
  // sibling and must move with it — a seat-less child must never inherit a stale seat folder. Both are
  // re-set below from THIS spawn's own context, or stay absent.
  delete env.ACPX_AGENT_FOLDER;
  delete env.ACPX_SEAT_FOLDER;
  // ── THE BRICKS-REALM CREDENTIAL — STRIPPED BY PREFIX, NOT BY NAME ────────────────────────────
  //
  // ⚠️ A NEW NAME ADDED TO THE LIST ABOVE WOULD NOT BE GOOD ENOUGH, AND THIS FILE IS ITS OWN
  // EVIDENCE. The list is ALLOW-BY-OMISSION: a variable nobody names is inherited. Three separate
  // bricks have now fixed variables it missed — brick://6530d3b4 (the account stamp),
  // brick://1820be37 (CLAUDE_CONFIG_DIR) and brick://cb214e48 — each one a name someone had to
  // think of first. A prefix rule cannot be defeated by a SECOND credential variable added later,
  // which a name list can, and historically does.
  //
  // 🛑 THE `S` IS WHAT MAKES THIS SAFE, AND WIDENING IT TO `ACPX_BRICK` IS A FLEET-WIDE OUTAGE.
  // `ACPX_BRICKS_*` (with the S) is the credential family — `ACPX_BRICKS_CREDENTIAL_FILE` today.
  // `ACPX_BRICK_*` (no S) is ordinary, legitimately-inherited configuration: ACPX_BRICK_POOL_DIR,
  // ACPX_BRICK_DB_PATH, ACPX_BRICK_DB_EXPORT_DIR, ACPX_BRICK_REALM. Stripping on `ACPX_BRICK`
  // would take the pool dir out of every agent on every box and break `brick context` everywhere.
  // The two families were named apart deliberately so that this rule could be a prefix.
  //
  // Stated boundary, kept honest: this guarantees NO AGENT'S ENVIRONMENT CARRIES THE TOKEN. It does
  // NOT guarantee no agent can obtain it — every agent runs as the same uid and the credential is a
  // mounted file, so a same-uid process can read it. That is an accidental-cross-realm tripwire, not
  // adversarial isolation, and claiming the stronger property would be false.
  // The bricks prefix strip and `ACPX_OWNER_LOG` run in `stripAgentInheritedEnv`, the LAST write
  // below — the one strip shared with the terminal and flow-shell spawn paths (brick f705e77a).
  delete env.ACPX_AGENT_TYPE;
  // brick d7324406 — `PORT` is acpx-ui's OWN listener port (it is launched with PORT=3456)
  // and reached every agent through the queue owner. A `$PORT`-honouring dev server an agent
  // starts (Next.js, Vite, Express…) then binds acpx-ui's port instead of a dev slot.
  // `delete`, not overwrite: an agent that wants a port names one itself.
  // ⚠️ `HOST` IS KEPT ON PURPOSE — HOST=0.0.0.0 is the container default (image ENV + every
  // box overlay), and dev servers that bind `$HOST` must listen on all interfaces to be
  // reachable through the dev-slot Service.
  delete env.PORT;
  // brick://6530d3b4 — the ACCOUNT stamp is spawn context too, and was missing
  // from the list above. Measured on devbox: a pi child of a claude parent
  // inherited ACPX_SUBSCRIPTION=sub7, ACPX_EFFECTIVE_ACCOUNT=sub7,
  // ACPX_EFFECTIVE_ADAPTER=claude, ACPX_EFFECTIVE_PROFILE=sub7 and
  // ACPX_EFFECTIVE_ANCHOR=…/subscriptions/sub7 — a full Claude credential
  // identity, for a session authenticated by an OpenRouter box key that never
  // touched that account. Worse than useless: ACPX_EFFECTIVE_ADAPTER then reads
  // `claude` INSIDE a pi session, so an agent using it to identify its own
  // harness is told the wrong answer with no way to tell (brick://aa74cb34).
  //
  // The rule already exists elsewhere and simply never reached here:
  // applyChatGptProfileAuth drops
  // ACPX_SUBSCRIPTION for the same reason, and the non-Claude branch below
  // warns that a subscription is inert for a non-Claude agent — but that guard
  // only fires for an explicitly STORED selection, so a leak through the env
  // passes underneath it silently.
  //
  // Safe to clear unconditionally because every legitimate value is written
  // AFTER this point, by whichever path applies a selection:
  // applySubscriptionConfigDir → verifyAppliedSubscription →
  // verifySubscriptionEffectiveAccount → stampEffectiveAccount (sync,
  // subscription sessions), or applyProfileAuth → stampProfileEffectiveAccount
  // (async, profile sessions — client.ts calls it before the adapter spawns).
  // The one in-file READER, ensureProvisioningForResolvedSubscription, consumes
  // ACPX_EFFECTIVE_PROFILE two lines after applySubscriptionConfigDir writes it,
  // never the inherited value. A session with neither selection legitimately has
  // no account identity, and absent is the truthful answer for it.
  delete env.ACPX_SUBSCRIPTION;
  delete env[ACPX_EFFECTIVE_PROFILE_ENV];
  delete env[ACPX_EFFECTIVE_ACCOUNT_ENV];
  delete env[ACPX_EFFECTIVE_ADAPTER_ENV];
  delete env[ACPX_EFFECTIVE_AUTH_MODE_ENV];
  delete env[ACPX_EFFECTIVE_ANCHOR_ENV];
  // brick://1820be37 — and CLAUDE_CONFIG_DIR with them, which is the OPERATIVE
  // one. The six above are descriptive: they mislead a reader about which
  // account a session used. This one POINTS AT THE CREDENTIALS — measured on
  // devbox, a pi child of a claude parent inherited
  // `CLAUDE_CONFIG_DIR=/home/node/.acpx/subscriptions/sub7`, a directory holding
  // that subscription's `.credentials.json`, for a session authenticated by an
  // OpenRouter box key that never touched the account.
  //
  // ⚠️ NOT a privilege escalation, and it should not be described as one: every
  // agent on a box runs as the same uid and the path is conventional, so the
  // variable grants no access the process did not already have. It is a SCOPING
  // defect — and it is one acpx already legislated against elsewhere and never
  // generalised here: `applyChatGptProfileAuth` deletes exactly this variable,
  // its comment reading *"the bridge strips leaked SDK env defensively, but acpx
  // must not emit it"*.
  //
  // Safe to clear for the same reason as the six above — every legitimate value
  // is written after this point, `applySubscriptionConfigDir` (sync) or
  // `applyProfileAuth` (async, before the adapter spawns). Measured before
  // changing it: 1456 of 1458 claude sessions on devbox carry a profile or
  // subscription, so default-account-binding really does bind before spawn as
  // the branch below claims; the 2 unbound are closed OpenRouter-model sessions
  // that never used a Claude account at all.
  //
  // The `CLAUDE_CODE_*` family (CLAUDECODE, CLAUDE_CODE_MESSAGING_SOCKET/TOKEN,
  // CLAUDE_CODE_EXECPATH …) leaks the same way and is DELIBERATELY LEFT ALONE:
  // acpx does not emit those — it inherits them from a parent Claude Code SDK
  // process — and some are plausibly load-bearing for a claude child. Stripping
  // them is a separate, larger question than this one.
  delete env.CLAUDE_CONFIG_DIR;
  // brick://cb214e48 — pi's DATA dir is spawn context too, and it is OPERATIVE in
  // the same way CLAUDE_CONFIG_DIR above is. Measured on devbox 2026-09-09: a pi
  // child of a pi parent inherited `PI_CODING_AGENT_DIR=/tmp/acpx-pi-<parent>`
  // (pi exports its whole environment into every tool subprocess, and this
  // function starts from `{...process.env}`), and acpx then treated it as the BOX
  // agent dir — writing the child's ONLY transcript into a directory removed at
  // the parent's close. Eight JSONLs, three ancestor dirs, four of them
  // grandchildren.
  //
  // `PI_CODING_AGENT_SESSION_DIR` goes UNCONDITIONALLY: `writePiConfigDir` is its
  // only writer in this system and its value is inherently cwd-specific, so a
  // box-level one would force every session of every cwd into one folder. Deleting
  // it also cleans a claude/codex child of a pi parent, which carries it today for
  // no reason at all.
  //
  // `PI_CODING_AGENT_DIR` goes CONDITIONALLY — an unconditional delete would break
  // a box that legitimately relocates pi's agent dir. Same predicate as the writer
  // ({@link isAcpxPerSessionConfigDir}), ONE implementation: two spellings of one
  // rule is how the writer and the scrubber come to disagree.
  delete env.PI_CODING_AGENT_SESSION_DIR;
  if (isAcpxPerSessionConfigDir(env.PI_CODING_AGENT_DIR)) {
    delete env.PI_CODING_AGENT_DIR;
  }
  // brick://27894f40 — pi's five DESCRIPTIVE session variables, for the same
  // stated reason as every delete above: never inherit stale acpx process
  // context. They are not operative — the cb214e48 conception deferred them on
  // exactly that ground — but they MIS-ATTRIBUTE A CHILD TO ITS PARENT in
  // /proc-based forensics, the same class as the ACPX_EFFECTIVE_* family.
  //
  // Measured on devbox 2026-09-09 (cb214e48 EVIDENCE §1b): the pi-acp adapter of
  // the child session `w8-depth-gate` reported PI_SESSION_ID and PI_SESSION_FILE
  // naming the Wave 8 HoD's pi session and JSONL — so a debugger reading
  // /proc/<child-adapter>/environ is told to open the PARENT's transcript, with
  // nothing in the dump to reveal the mistake.
  //
  // Safe to clear UNCONDITIONALLY, and the reason is stronger than for the two
  // above: nothing in this system READS them. Re-measured 2026-09-10 against pi
  // 0.84.4's shipped bundle, pi-acp `70ee6c7` and this repo — each name occurs
  // exactly twice in pi, both inside one function, `resolveSpawnContext`:
  //
  //   let env2={...getShellEnv()};
  //   delete env2.PI_SESSION_ID, delete env2.PI_SESSION_FILE, delete env2.PI_PROVIDER,
  //   delete env2.PI_MODEL, delete env2.PI_REASONING_LEVEL,
  //   exposeSessionEnvironment&&ctx && (… env2.PI_SESSION_ID=ctx.sessionManager.getSessionId() …
  //    ctx.thinkingLevel&&(env2.PI_REASONING_LEVEL=ctx.thinkingLevel))
  //
  // i.e. write-only: pi drops all five and re-derives them from the LIVE session
  // for every tool subprocess. So deleting them here cannot starve pi — a pi
  // session still publishes its own five to its own tools, which is the only
  // place they were ever meant to be read. Zero occurrences in pi-acp's src or
  // dist, and zero readers here (the only other mention in this repo is a
  // docstring in cli/session/inherited-metadata.ts).
  //
  // ⚠️ NOT a config seam, so there is no box-level value to preserve and no
  // conditional to write: unlike PI_CODING_AGENT_DIR, whose box-level form is
  // legitimate and is why THAT delete is gated, these five are per-session
  // outputs of a running pi. A value present at spawn is always some other
  // session's. Deleting them for EVERY harness is deliberate — a claude or codex
  // child of a pi parent inherits the same five today, for no reason at all.
  //
  // pi's grep trap does NOT apply here (cb214e48 EVIDENCE §2): pi assembles
  // `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` at runtime from its
  // rebrandable `APP_NAME`, but these five are literal in the bundle, and a
  // suffix search (`toUpperCase()}_SESSION_ID` etc.) returns zero — so the
  // literal-name census above is complete, not a false negative.
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_MODEL;
  delete env.PI_PROVIDER;
  delete env.PI_REASONING_LEVEL;
  // 7395a3c8: caller Claude metadata is foreign to other targets. Keep the active
  // CLAUDE_CODE_EFFORT_LEVEL input independent; spawn-options.test.ts covers both.
  if (!preservesInheritedClaudeEffort(agentCommand)) {
    delete env.CLAUDE_EFFORT;
  }
  applyAgentTypeEnvironment(env, agentCommand);
  applyAutoMemoryOff(env);
  applyFuncnestLimit(env);
  applyCodexToolOutputLimit(env, agentCommand);
  const baseUrl = resolveAcpxUiBaseUrl(env);
  // ⚠️ HAND THE RESOLVED VALUE DOWN — this line is why the adapters do not each own
  // a copy of the ladder above. Adapters used to carry a byte-for-byte port of it
  // purely because acpx resolved the host and then did not tell the child what it
  // had decided: with ACPX_UI_BASE_URL unset in the pod env, acpx would answer from
  // /proc/1/environ while the adapter answered from its own guess, and the child's
  // OWN session URL could name a different host from its parent's. The two are now
  // one answer by construction. Writing it here also NORMALIZES a trailing-slash or padded value,
  // so the child sees exactly the string acpx used.
  // ⚠️ And when nothing resolved, DELETE rather than leave the inherited value: the
  // only way to reach this branch with the key still present is a blank/whitespace
  // one (a usable value is rung 1 and cannot miss), and a blank ACPX_UI_BASE_URL is
  // worse than an absent one — an adapter's own guard reads "unset" as fatal-and-
  // legible but would have to special-case "set to nothing".
  if (baseUrl) {
    env.ACPX_UI_BASE_URL = baseUrl;
  } else {
    delete env.ACPX_UI_BASE_URL;
  }
  if (baseUrl && sessionContext && typeof sessionContext.acpxRecordId === "string") {
    const trimmed = sessionContext.acpxRecordId.trim();
    if (trimmed.length > 0) {
      env.ACPX_SESSION_URL = `${baseUrl}/?session=${trimmed}`;
    }
  }
  // SEATS (C3/D-B1-9, brick 5ad22d5d). Composed EXACTLY like ACPX_SESSION_URL
  // immediately above, substituting ?seat= for ?session= — same trim guard,
  // same "absent on the transient creation spawn" behaviour (seatId is "" /
  // unset there; see creationSessionContext).
  if (baseUrl && sessionContext && typeof sessionContext.seatId === "string") {
    const trimmedSeat = sessionContext.seatId.trim();
    if (trimmedSeat.length > 0) {
      env.ACPX_SEAT_URL = `${baseUrl}/?seat=${trimmedSeat}`;
    }
  }
  applyWorkbenchHostEnvironment(env, sessionContext?.seatId);
  // eb8b1fa3 (S4.5/AC5) — the holder's OWN ordinal, beside ACPX_SESSION_NAME (the SEAT's name, the same for
  // every holder). Together with the session id they let the brick CLI attribute a journal line to
  // `<seat> #<ordinal> (session:<id8>)` with no schema change. No base URL needed: it composes nothing.
  // Ordinal 0 is a valid value, so test the number, not its truthiness.
  if (
    sessionContext &&
    typeof sessionContext.seatOrdinal === "number" &&
    Number.isInteger(sessionContext.seatOrdinal) &&
    sessionContext.seatOrdinal >= 0
  ) {
    env.ACPX_SEAT_ORDINAL = String(sessionContext.seatOrdinal);
  }
  // brick c2df657e — hand the RECORD id to the adapter on its own, WITHOUT the
  // ACPX_SESSION_URL gate: the pi sticky-routing extension needs the stable key
  // even where no UI base URL resolves (the URL is a nicety here; the record id
  // is the payload). The record id is stable across queue-owner respawns while
  // the ACP session id is per-spawn, so turn-serving spawns (runtime.ts /
  // connected-session.ts / queue-owner-runtime.ts all pass record.acpxRecordId)
  // yield one cache key per conversation; the transient creation spawn (serves
  // no turn) carries "" and is skipped by the trim guard.
  if (sessionContext && typeof sessionContext.acpxRecordId === "string") {
    const trimmedRecordId = sessionContext.acpxRecordId.trim();
    if (trimmedRecordId.length > 0) {
      env.ACPX_SESSION_RECORD_ID = trimmedRecordId;
      // brick ceca191f (SPEC.md v2) — `/tmp/acpx-<uuid>`, created mode 0700.
      // Keyed off the SAME id as ACPX_SESSION_RECORD_ID, for the same reason:
      // stable across queue-owner respawns, absent on the transient creation
      // spawn that carries "" and is skipped by the trim guard above.
      env.ACPX_SESSION_TMP = ensureSessionTmpDir(trimmedRecordId);
      // brick f61391ac (SPEC.md §3) — TIER 2:
      // `/workspace/.session-scratch/acpx-<uuid>`, created mode 0700. Same id,
      // same guard, same transient-creation-spawn exclusion as the two lines
      // above; what differs is the ROOT — on `/workspace`, so both pods see it
      // and it survives a pod restart, which is the entire reason this second
      // variable exists alongside `ACPX_SESSION_TMP`.
      env.ACPX_SESSION_SHARED_TMP = ensureSessionSharedTmpDir(trimmedRecordId);
    }
  }
  if (sessionContext && typeof sessionContext.sessionName === "string") {
    const trimmedName = sessionContext.sessionName.trim();
    if (trimmedName.length > 0) {
      env.ACPX_SESSION_NAME = trimmedName;
    }
  }
  if (sessionContext?.seatNameGeneric === true) {
    env.ACPX_SEAT_NAME_GENERIC = "1";
  }
  // brick://c6e3618b — prefer the explicit parentSessionUrl: always recomposing
  // `${baseUrl}/?session=${parentId}` against the LOCAL base silently re-hosts a
  // cross-box parent onto this box — a well-formed URL for a session that does not
  // exist here, which a child then reports back into.
  const parentSessionUrl = resolveParentSessionUrl(sessionContext, baseUrl);
  if (parentSessionUrl) {
    env.ACPX_PARENT_SESSION_URL = parentSessionUrl;
  }
  // SEATS (C3/D-B1-9, brick 5ad22d5d). No "explicit URL" preference here,
  // unlike resolveParentSessionUrl above — a seat is box-scoped by design
  // (C1: "seats inherit box-scoping"), so parentSeatId is only ever known
  // for a SAME-BOX parent (ResolvedParentSession.seatId in
  // command-handlers.ts never resolves it for a cross-box parent), and
  // composing it against this box's own baseUrl is therefore always correct
  // when present — never the c6e3618b re-hosting hazard resolveParentSessionUrl
  // exists to avoid.
  if (baseUrl && sessionContext && typeof sessionContext.parentSeatId === "string") {
    const trimmedParentSeat = sessionContext.parentSeatId.trim();
    if (trimmedParentSeat.length > 0) {
      env.ACPX_PARENT_SEAT_URL = `${baseUrl}/?seat=${trimmedParentSeat}`;
    }
  }
  // C8.6: only a well-formed person id is exported, and the name only beside it.
  const principalId = sessionContext?.principalId;
  if (isPersonId(principalId)) {
    env.ACPX_PRINCIPAL_ID = principalId;
    const principalName = sessionContext?.principalName?.trim();
    if (principalName) {
      env.ACPX_PRINCIPAL_NAME = principalName;
    }
  }
  if (sessionContext && typeof sessionContext.brick === "string") {
    const trimmedBrick = sessionContext.brick.trim();
    if (trimmedBrick.length > 0) {
      env.ACPX_BRICK = trimmedBrick;
      if (typeof sessionContext.brickPath === "string") {
        const trimmedBrickPath = sessionContext.brickPath.trim();
        if (trimmedBrickPath.length > 0) {
          env.ACPX_BRICK_PATH = trimmedBrickPath;
        }
      }
    }
  }
  if (sessionContext && typeof sessionContext.agentFolder === "string") {
    const trimmedAgentFolder = sessionContext.agentFolder.trim();
    if (trimmedAgentFolder.length > 0) {
      env.ACPX_AGENT_FOLDER = trimmedAgentFolder;
    }
  }
  // C7 — additive beside ACPX_AGENT_FOLDER (C3's dual-write rule): the seat-level folder that holds
  // seat-level artifacts beside `holders/`. Unlike ACPX_SEAT_URL it composes no URL, so it does NOT depend
  // on a resolvable base URL.
  if (sessionContext && typeof sessionContext.seatFolder === "string") {
    const trimmedSeatFolder = sessionContext.seatFolder.trim();
    if (trimmedSeatFolder.length > 0) {
      env.ACPX_SEAT_FOLDER = trimmedSeatFolder;
    }
  }
  // No base URL means no host for `<recordId>@<host>` — the function's own
  // unusable-host guard already skips in that case; the `baseUrl &&` is what makes
  // that visible to the typechecker rather than relying on the guard.
  if (baseUrl && sessionContext) {
    applyGitCommitAttribution(env, sessionContext, baseUrl);
  }
  // When a profileId is set the async applyProfileAuth path (called from
  // client.ts after this synchronous env build) handles all auth env setup.
  // Skip subscription resolution here to avoid clobbering what applyProfileAuth
  // will write. Subscription-only sessions (no profileId) continue to use this
  // synchronous path, but ONLY when the record carries a concrete subscription.
  // An unbound record deliberately stays raw here: registry defaults are
  // snapshotted onto sessions by default-account-binding before spawn, not
  // late-resolved inside the env builder.
  if (!sessionContext?.profileId?.trim()) {
    const subscriptionId = sessionContext?.subscriptionId?.trim();
    if (agentCommand !== undefined && subscriptionId && !isClaudeFamilyAgent(agentCommand)) {
      // CONCEPTION §5.5 / §9.1, I3 §2.4: `subscription` is a Claude-family
      // field. `CLAUDE_CONFIG_DIR` means nothing to a harness that does not read
      // it, and setting it SILENTLY is the half of this defect that is easy to
      // miss — nothing fails, so nothing says the selection was inert.
      //
      // Skipped when the caller cannot supply the agent command, matching
      // `validateProfileAgentCompatibility`'s convention in this file: an absent
      // command is "not told", not "not Claude". Every production spawn path
      // passes it.
      warnSubscriptionIgnoredForNonClaudeAgent(subscriptionId, agentCommand);
    } else if (subscriptionId) {
      applySubscriptionConfigDir(env, subscriptionId, lookupOptions);
      ensureProvisioningForResolvedSubscription(env, lookupOptions, onProvisioningWarning);
    }
  }
  for (const [methodId, credential] of Object.entries(authCredentials ?? {})) {
    assignAuthCredentialEnv(env, methodId, credential);
  }
  // brick 1dc24c1c — box API credentials never reach an agent, whatever their source: inherited
  // under the plain name (a parent spawned before this rule still carries the old snapshot),
  // inherited as `ACPX_AUTH_<NAME>` (promoted above), or a config `authCredentials` entry naming
  // one (assigned just above). ⚠️ IT MUST STAY THE LAST WRITE: moved above the loop, a config
  // `authCredentials` entry would put the name straight back. No box config sets one today
  // (checked 2026-10-24, key names only); the strip applies to them by decision anyway — agent
  // API access goes through Cardea, never an ambient variable.
  //
  // `stripAgentInheritedEnv` is the shared agent-env strip (agent-credential-env.ts): the box
  // credentials above, plus — F-A1 — the caller-scoped names (CALLER_SCOPED_ENV in
  // config/providers.ts), the bricks-realm credential prefix (see the block at ACPX_AGENT_FOLDER
  // above), `ACPX_OWNER_LOG`, and brick 21f9228d's `ACPX_QUEUE_OWNER_PAYLOAD`: the queue owner's
  // spawn payload, its full options JSON INCLUDING `authCredentials`. The owner is its only reader;
  // inherited from the owner's env it reached every adapter, and through it every agent shell.
  stripAgentInheritedEnv(env);
  // P3a §3.3 — the session's OS root: `ATRIUM_OS` always written, PATH stripped of every other OS bin
  // and `<root>/bin` prepended. ⚠️ STAYS THE LAST STEP, after the credential strip (which only deletes
  // names, so the order between the two is free; PATH and ATRIUM_OS are never credentials).
  const osOutcome = applyAtriumOsEnvironment(env, sessionContext?.osChoice);
  onAtriumOs?.(osOutcome);
  return env;
}

function ensureProvisioningForResolvedSubscription(
  env: NodeJS.ProcessEnv,
  lookupOptions?: SubscriptionLookupOptions,
  onProvisioningWarning?: ProvisioningWarningHandler,
): void {
  if (!env[ACPX_EFFECTIVE_PROFILE_ENV] || !registryMayConfigureProvisioning(lookupOptions)) {
    return;
  }
  const registry = loadProfileRegistry(lookupOptions);
  const profile = findProfile(env[ACPX_EFFECTIVE_PROFILE_ENV], registry);
  if (!profile) {
    return;
  }
  ensureProfileOsHarnessProvisioning({
    registry,
    profile,
    env,
    onWarning: onProvisioningWarning,
  });
}

type ResolvedSubscription = {
  registry: SubscriptionRegistry;
  choice: ConfigDirChoice;
  defaultId: string | undefined;
};

type EffectiveAccountStamp = {
  profileId: string;
  account: string;
  adapter: string;
  authMode: string;
  anchor: string;
};

function normalizedFsPath(value: string): string {
  return resolvePath(value);
}

function findSubscriptionByConfigDir(
  configDir: string,
  registry: SubscriptionRegistry,
): SubscriptionEntry | undefined {
  const normalized = normalizedFsPath(configDir);
  return registry.subscriptions.find((entry) => normalizedFsPath(entry.configDir) === normalized);
}

function findSubscriptionProfileByConfigDir(
  configDir: string,
  registry: ProfileRegistry,
): ProfileEntry | undefined {
  const normalized = normalizedFsPath(configDir);
  return registry.profiles.find(
    (entry) =>
      entry.authMode === "subscription" && normalizedFsPath(entry.credentialSource) === normalized,
  );
}

function findChatGptProfileByCodexHome(
  codexHome: string,
  registry: ProfileRegistry,
): ProfileEntry | undefined {
  const normalized = normalizedFsPath(codexHome);
  return registry.profiles.find(
    (entry) => entry.authMode === "chatgpt" && normalizedFsPath(entry.codexHome) === normalized,
  );
}

function stampEffectiveAccount(env: NodeJS.ProcessEnv, stamp: EffectiveAccountStamp): void {
  env.ACPX_SUBSCRIPTION = stamp.profileId;
  env[ACPX_EFFECTIVE_PROFILE_ENV] = stamp.profileId;
  env[ACPX_EFFECTIVE_ACCOUNT_ENV] = stamp.account;
  env[ACPX_EFFECTIVE_ADAPTER_ENV] = stamp.adapter;
  env[ACPX_EFFECTIVE_AUTH_MODE_ENV] = stamp.authMode;
  env[ACPX_EFFECTIVE_ANCHOR_ENV] = stamp.anchor;
}

function throwAccountMismatch(params: {
  expectedAccount: string;
  selectionKind: "subscription" | "profile";
  selectionId: string;
  physicalAccount: string;
  anchor: string;
}): never {
  throw new Error(
    `[acpx] recorded account "${params.expectedAccount}" for ${params.selectionKind} "${params.selectionId}" ` +
      `does not match the physically resolved account "${params.physicalAccount}" at ${params.anchor}; ` +
      `refusing to spawn on the wrong account`,
  );
}

function assertPhysicalAccount(params: {
  expectedAccount: string;
  selectionKind: "subscription" | "profile";
  selectionId: string;
  physicalAccount: string;
  anchor: string;
}): void {
  if (params.physicalAccount !== params.expectedAccount) {
    throwAccountMismatch(params);
  }
}

function verifySubscriptionEffectiveAccount(
  env: NodeJS.ProcessEnv,
  expectedEntry: SubscriptionEntry,
  registry: SubscriptionRegistry,
  configDir: string,
): void {
  const physicalEntry = findSubscriptionByConfigDir(configDir, registry) ?? expectedEntry;
  assertPhysicalAccount({
    expectedAccount: expectedEntry.account,
    selectionKind: "subscription",
    selectionId: expectedEntry.id,
    physicalAccount: physicalEntry.account,
    anchor: configDir,
  });
  stampEffectiveAccount(env, {
    profileId: expectedEntry.id,
    account: expectedEntry.account,
    adapter: "claude",
    authMode: "subscription",
    anchor: configDir,
  });
}

function stampProfileEffectiveAccount(
  env: NodeJS.ProcessEnv,
  profile: ProfileEntry,
  anchor: string,
): void {
  stampEffectiveAccount(env, {
    profileId: profile.id,
    account: profile.account,
    adapter: profile.adapter,
    authMode: profile.authMode,
    anchor,
  });
}

function verifySubscriptionProfileEffectiveAccount(
  env: NodeJS.ProcessEnv,
  expectedProfile: SubscriptionProfileEntry,
  registry: ProfileRegistry,
): void {
  const configDir = env.CLAUDE_CONFIG_DIR;
  if (!configDir) {
    throw new Error(
      `[acpx] profile "${expectedProfile.id}" resolved as subscription but no CLAUDE_CONFIG_DIR was applied`,
    );
  }
  const physicalProfile =
    findSubscriptionProfileByConfigDir(configDir, registry) ?? expectedProfile;
  assertPhysicalAccount({
    expectedAccount: expectedProfile.account,
    selectionKind: "profile",
    selectionId: expectedProfile.id,
    physicalAccount: physicalProfile.account,
    anchor: configDir,
  });
  stampProfileEffectiveAccount(env, expectedProfile, configDir);
}

function verifyChatGptProfileEffectiveAccount(
  env: NodeJS.ProcessEnv,
  expectedProfile: ChatGptProfileEntry,
  registry: ProfileRegistry,
): void {
  const codexHome = env.CODEX_HOME ?? expectedProfile.codexHome;
  const physicalProfile = findChatGptProfileByCodexHome(codexHome, registry) ?? expectedProfile;
  assertPhysicalAccount({
    expectedAccount: expectedProfile.account,
    selectionKind: "profile",
    selectionId: expectedProfile.id,
    physicalAccount: physicalProfile.account,
    anchor: codexHome,
  });
  stampProfileEffectiveAccount(env, expectedProfile, codexHome);
}

function verifyProfileEffectiveAccount(
  env: NodeJS.ProcessEnv,
  expectedProfile: ProfileEntry,
  registry: ProfileRegistry,
): void {
  switch (expectedProfile.authMode) {
    case "subscription":
      return verifySubscriptionProfileEffectiveAccount(env, expectedProfile, registry);
    case "chatgpt":
      return verifyChatGptProfileEffectiveAccount(env, expectedProfile, registry);
  }
}

// Load the registry and resolve the choice, emitting the legacy log lines. Returns
// undefined when there is no configDir to apply (no registry / unusable default /
// registry read failure) — i.e. the caller leaves CLAUDE_CONFIG_DIR unset.
function resolveSubscriptionChoice(
  explicitId: string | null | undefined,
  lookupOptions: SubscriptionLookupOptions | undefined,
): ResolvedSubscription | undefined {
  let resolved: ResolvedSubscription;
  try {
    const registry = loadSubscriptionRegistry(lookupOptions);
    resolved = {
      registry,
      defaultId: registry.default,
      choice: chooseSubscriptionConfigDir(explicitId, registry, subscriptionConfigDirExists),
    };
  } catch (error) {
    emitRegistryReadFailure(explicitId, error);
    return undefined;
  }
  if (resolved.choice.explicitRejection) {
    if (resolved.choice.explicitRejection.kind === "locked") {
      throw new SubscriptionLockedError(resolved.choice.explicitRejection.id);
    }
    throw new Error(formatExplicitRejection(resolved.choice.explicitRejection));
  }
  return resolved.choice.configDir === undefined ? undefined : resolved;
}

type AppliedSubscriptionChoice = {
  resolvedId: string | undefined;
  configDir: string;
  substituted: boolean;
};

function applySubscriptionChoiceAvoidance(
  explicitId: string | null | undefined,
  resolved: ResolvedSubscription,
): AppliedSubscriptionChoice {
  const baseResolvedId =
    resolved.choice.resolvedId ??
    (resolved.choice.source === "explicit" ? explicitId?.trim() : resolved.defaultId);
  return applyPreSpawnAvoidance(
    resolved.registry,
    baseResolvedId,
    resolved.choice.configDir as string,
    resolved.choice.source !== "explicit",
  );
}

function maybeEmitDefaultApplied(
  resolved: ResolvedSubscription,
  applied: AppliedSubscriptionChoice,
): void {
  if (resolved.choice.source !== "default" || !resolved.defaultId || applied.substituted) {
    return;
  }
  if (resolved.choice.resolvedId && resolved.choice.resolvedId !== resolved.defaultId) {
    process.stderr.write(
      `[acpx] registry default "${resolved.defaultId}" is locked; using unlocked subscription "${resolved.choice.resolvedId}" instead (CLAUDE_CONFIG_DIR=${resolved.choice.configDir})\n`,
    );
    return;
  }
  emitDefaultApplied(
    resolved.defaultId,
    resolved.choice.configDir as string,
    resolved.choice.explicitRejection !== undefined,
  );
}

function verifyAppliedSubscription(
  env: NodeJS.ProcessEnv,
  resolved: ResolvedSubscription,
  applied: AppliedSubscriptionChoice,
): void {
  const expectedEntry = applied.resolvedId
    ? findSubscription(applied.resolvedId, resolved.registry)
    : undefined;
  if (expectedEntry) {
    verifySubscriptionEffectiveAccount(env, expectedEntry, resolved.registry, applied.configDir);
  }
}

// Resolve which CLAUDE_CONFIG_DIR a concrete subscription selection should use
// and set it on the env. Normal spawn paths call this only with a stored
// subscription id; unbound sessions are bound earlier by
// default-account-binding. Also sets ACPX_SUBSCRIPTION to the resolved id (E.2)
// and applies process-local known-dead avoidance (§4.1.4) before committing the
// dir.
//
// BACKWARD SAFETY: the legacy rejection lines for an explicit id are emitted
// verbatim. The default-applied note remains only for legacy direct callers that
// still pass a null selection; buildAgentEnvironment no longer does that for an
// unbound session.
function applySubscriptionConfigDir(
  env: NodeJS.ProcessEnv,
  explicitId: string | null | undefined,
  lookupOptions?: SubscriptionLookupOptions,
): void {
  const resolved = resolveSubscriptionChoice(explicitId, lookupOptions);
  if (!resolved) {
    return;
  }
  const applied = applySubscriptionChoiceAvoidance(explicitId, resolved);

  env.CLAUDE_CONFIG_DIR = applied.configDir;
  // Export the RESOLVED subscription id so the agent (and its children) can read
  // its own sub and inherit it (ACPX_SUBSCRIPTION, beside ACPX_BRICK).
  if (applied.resolvedId) {
    env.ACPX_SUBSCRIPTION = applied.resolvedId;
  }
  // Only emit the "default applied" note when we used the default verbatim (no
  // failover substitution kicked in), to keep the existing message accurate.
  maybeEmitDefaultApplied(resolved, applied);
  verifyAppliedSubscription(env, resolved, applied);
}

// Pre-spawn avoidance (§4.1.4): if the resolved sub failed over earlier in this
// process, substitute the first registered, dir-present sub that is NOT
// known-dead — a cheap registry walk, no probe. Best-effort; the durable signal
// is the persisted record (which failover already updated). When nothing is
// known-dead this is a no-op that returns the inputs unchanged (backward safety).
function applyPreSpawnAvoidance(
  registry: SubscriptionRegistry,
  resolvedId: string | undefined,
  configDir: string,
  allowSubstitution = true,
): { resolvedId: string | undefined; configDir: string; substituted: boolean } {
  const target = avoidanceTarget(registry, resolvedId, allowSubstitution);
  if (!target) {
    return { resolvedId, configDir, substituted: false };
  }
  const healthy = firstHealthySubscription(registry, target.id, target.account);
  if (!healthy) {
    return { resolvedId, configDir, substituted: false };
  }
  process.stderr.write(
    `[acpx] subscription "${target.id}" recently failed over; using "${healthy.id}" for this spawn (CLAUDE_CONFIG_DIR=${healthy.configDir})\n`,
  );
  return { resolvedId: healthy.id, configDir: healthy.configDir, substituted: true };
}

function avoidanceTarget(
  registry: SubscriptionRegistry,
  resolvedId: string | undefined,
  allowSubstitution: boolean,
): { id: string; account?: string } | undefined {
  if (!allowSubstitution || !resolvedId || !hasKnownDeadCredentialState()) {
    return undefined;
  }
  const failedEntry = findSubscription(resolvedId, registry);
  if (!isResolvedSubscriptionDead(resolvedId, failedEntry)) {
    return undefined;
  }
  return { id: resolvedId, ...(failedEntry !== undefined ? { account: failedEntry.account } : {}) };
}

function hasKnownDeadCredentialState(): boolean {
  return hasKnownDeadSubs() || hasKnownDeadAccounts();
}

function isResolvedSubscriptionDead(
  resolvedId: string,
  entry: SubscriptionEntry | undefined,
): boolean {
  return (
    isSubscriptionKnownDead(resolvedId) ||
    (entry !== undefined && isAccountKnownDead(entry.account))
  );
}

// First registered subscription whose dir exists and is not known-dead, skipping
// `avoidId`. Pure registry walk (no probe) for pre-spawn avoidance (§4.1.4).
function firstHealthySubscription(
  registry: SubscriptionRegistry,
  avoidId: string,
  avoidAccount?: string,
): { id: string; configDir: string } | undefined {
  for (const entry of registry.subscriptions) {
    if (
      entry.id === avoidId ||
      entry.account === avoidAccount ||
      isSubscriptionLocked(entry, registry) ||
      isSubscriptionKnownDead(entry.id) ||
      isAccountKnownDead(entry.account)
    ) {
      continue;
    }
    if (subscriptionConfigDirExists(entry.configDir)) {
      return { id: entry.id, configDir: entry.configDir };
    }
  }
  return undefined;
}

// loadSubscriptionRegistry never throws; this defends the explicit-id path
// against a surprising fs error from the existence check, matching the legacy
// behavior (and staying silent for unselected spawns, which never logged here).
function emitRegistryReadFailure(explicitId: string | null | undefined, error: unknown): void {
  const trimmed = explicitId?.trim();
  if (!trimmed) {
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `[acpx] failed to read subscription registry for "${trimmed}" (${message}); using default Claude config\n`,
  );
}

// Explicit selections are apply-or-loud. Falling through to a default would make
// the session record lie about the account that physically ran the agent.
function formatExplicitRejection(
  rejection: NonNullable<ConfigDirChoice["explicitRejection"]>,
): string {
  if (rejection.kind === "unknown") {
    return `[acpx] subscription "${rejection.id}" not found in registry; refusing to spawn on a different account`;
  }
  if (rejection.kind === "locked") {
    return `[acpx] subscription "${rejection.id}" is locked; refusing to spawn on a locked account`;
  }
  return `[acpx] subscription "${rejection.id}" configDir not found at ${rejection.configDir}; refusing to spawn on a different account`;
}

// NEW note — only reachable when a usable default produced the configDir, i.e.
// never on a no-default box.
function emitDefaultApplied(defaultId: string, configDir: string, viaRejection: boolean): void {
  const lead = viaRejection
    ? `using registry default "${defaultId}" instead`
    : `no subscription selected; using registry default "${defaultId}"`;
  process.stderr.write(`[acpx] ${lead} (CLAUDE_CONFIG_DIR=${configDir})\n`);
}

function assignAuthCredentialEnv(
  env: NodeJS.ProcessEnv,
  methodId: string,
  credential: string,
): void {
  if (typeof credential !== "string" || credential.trim().length === 0) {
    return;
  }

  if (!methodId.includes("=") && !methodId.includes("\u0000") && env[methodId] == null) {
    env[methodId] = credential;
  }

  const normalized = toEnvToken(methodId);
  if (normalized) {
    assignIfMissing(env, `${AUTH_ENV_PREFIX}${normalized}`, credential);
    assignIfMissing(env, normalized, credential);
  }
}

function assignIfMissing(env: NodeJS.ProcessEnv, key: string, value: string): void {
  if (env[key] == null) {
    env[key] = value;
  }
}

export function resolveConfiguredAuthCredential(
  methodId: string,
  authCredentials: AcpClientOptions["authCredentials"],
): string | undefined {
  const configCredentials = authCredentials ?? {};
  return configCredentials[methodId] ?? configCredentials[toEnvToken(methodId)];
}

/**
 * Apply profile-based authentication to the env dict. Always returns null —
 * every remaining profile kind (subscription, chatgpt) authenticates
 * by config-dir/env wiring, not a shim. (The OpenRouter picker route starts its
 * own shim separately, via `startOpenRouterShimForSession` — untouched by this
 * function.)
 *
 * reasoningEffortOverride: per-session effort from --reasoning-effort; validated
 * against the profile's valid effort set — throws on mismatch so the caller
 * gets a clear error rather than a silently wrong effort level.
 */
// Validate that an explicit effort override is in the selected profile's valid
// set; throws with a clear, user-facing error listing the valid levels.
function normalizedReasoningEffortOverride(
  effortOverride: string | null | undefined,
): string | undefined {
  const trimmedEffort = effortOverride?.trim();
  // Persisted/UI state may use the literal "default" to mean "no override".
  // Profile auth validation must not treat that sentinel as an effort level.
  return trimmedEffort && trimmedEffort !== "default" ? trimmedEffort : undefined;
}

function validateProfileReasoningEffort(
  profileId: string,
  profile: ProfileEntry,
  effortOverride: string | null | undefined,
): void {
  const trimmedEffort = normalizedReasoningEffortOverride(effortOverride);
  if (!trimmedEffort) {
    return;
  }
  const validEfforts = getValidEffortsForProfile(profile);
  if (!validEfforts) {
    throw new Error(
      `[acpx] profile "${profileId}" does not support --reasoning-effort. ` +
        `Remove --reasoning-effort to use this profile without a reasoning override.`,
    );
  }
  if (!validEfforts.includes(trimmedEffort)) {
    throw new Error(
      `[acpx] --reasoning-effort "${trimmedEffort}" is not valid for profile "${profileId}" ` +
        `(${profile.authMode}). Valid levels: ${validEfforts.join(", ")}`,
    );
  }
}

// The loud half of the `--subscription` family gate: say once, on stderr, that
// the selection is not being applied. Never an error — a subscription id on a
// non-Claude session is a no-op, not a configuration failure, and a throw would
// break sessions that carry a leftover id from before this gate existed.
function warnSubscriptionIgnoredForNonClaudeAgent(
  subscriptionId: string,
  agentCommand: string,
): void {
  process.stderr.write(
    `[acpx] subscription "${subscriptionId}" is not applied for agent command "${agentCommand}": ` +
      `subscriptions select a Claude account (CLAUDE_CONFIG_DIR), which this harness does not read.\n`,
  );
}

function assertCodexProfileCompatibility(params: {
  profileId: string;
  profile: ProfileEntry;
  agentCommand: string;
  codex: boolean;
}): void {
  if (params.profile.authMode === "chatgpt" && !params.codex) {
    throw new Error(
      `[acpx] profile "${params.profileId}" (authMode "chatgpt") requires the codex adapter; ` +
        `this session's agent command is "${params.agentCommand}". Create the session with the codex agent.`,
    );
  }
  if (params.profile.authMode !== "chatgpt" && params.codex) {
    throw new Error(
      `[acpx] profile "${params.profileId}" (authMode "${params.profile.authMode}") cannot be used with the ` +
        `codex adapter. Use a chatgpt profile for codex auth.`,
    );
  }
}

// Both-directions profile↔agent compatibility gate, evaluated on EVERY spawn
// (create / recover / keepwarm — applyProfileAuth is on the single resolution
// path). A chatgpt profile only works on the codex adapter, and no other authMode
// may drive it. Skipped when the caller cannot supply the agent command (no
// silent false negatives — every production spawn path passes it).
function validateProfileAgentCompatibility(
  profileId: string,
  profile: ProfileEntry,
  agentCommand: string | undefined,
): void {
  if (agentCommand === undefined) {
    return;
  }
  const split = splitCommandLine(agentCommand);
  const codex = isCodexAcpCommand(split.command, split.args);
  assertCodexProfileCompatibility({ profileId, profile, agentCommand, codex });
}

function applyChatGptProfileAuth(env: NodeJS.ProcessEnv, profile: ProfileEntry): void {
  if (profile.authMode !== "chatgpt") {
    return;
  }
  env.CODEX_HOME = profile.codexHome;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.ACPX_SUBSCRIPTION;
}

/**
 * FW-18/FW-19: the parent session's acpx-ui URL for a spawn. Prefers the explicit
 * full `parentSessionUrl`, which carries the REAL host for a cross-box parent;
 * otherwise derives `${baseUrl}/?session=${parentSessionId}` against the local base
 * URL, which is correct for a same-box parent and only for one.
 *
 * ⚠️ DO NOT "simplify" this back to always composing from `parentSessionId`. The id
 * is a bare uuid and sessions never resolve cross-box, so recomposing it locally
 * produces a well-formed URL for a session that does not exist on this box — and
 * the child handed it sends its whole report-back contract into a 404 while
 * believing it reported upward. That was brick://c6e3618b. `test/parent-session-url
 * .test.ts` goes red if the preference is removed.
 *
 * The SDK claude adapter inherits its parent from the process env
 * (ACPX_PARENT_SESSION_URL via buildAgentEnvironment).
 */
function resolveParentSessionUrl(
  sessionContext: AgentSessionContext | undefined,
  baseUrl: string | undefined,
): string | undefined {
  const explicitUrl = sessionContext?.parentSessionUrl?.trim();
  if (explicitUrl) {
    return explicitUrl;
  }
  const parentId = sessionContext?.parentSessionId?.trim();
  // An id with no base is not composable into a URL, and a parent id alone is not
  // a URL — so there is nothing to report. The explicit URL above still works: it
  // arrived whole and never needed this box's host.
  if (!parentId || !baseUrl) {
    return undefined;
  }
  return `${baseUrl}/?session=${parentId}`;
}

/**
 * The prefix every OpenRouter-routed Claude session's harness home carries.
 *
 * ⚠️ IT IS WHAT KEEPS THE NAME OUT OF THE REGISTRY'S NAMESPACE. The directory
 * lives beside real subscription config dirs (see `openRouterHarnessHomeDir`),
 * so a name that could also be a registry id would point a Claude adapter at a
 * REAL CREDENTIAL DIRECTORY. `sessionId` is the acpx record id — a uuid — and
 * this prefix makes the two namespaces disjoint by construction rather than by
 * the accident of today's ids all being `subN`.
 */
export const OPENROUTER_HARNESS_HOME_PREFIX = "or-";

/**
 * Where an OpenRouter-routed Claude session's isolated harness home lives.
 *
 * ## Two requirements that look like they conflict, and do not
 *
 * **ISOLATION** — why this directory exists at all (brick 007eaac8). The adapter
 * must not inherit the box's real Claude OAuth, so `CLAUDE_CONFIG_DIR` must name
 * a FRESH, EMPTY, per-session directory that is not one of the registry's
 * subscription config dirs. That property is about the directory's contents and
 * distinctness — **never about its parent**. `tmpdir()` was never what isolated
 * it; `mkdirSync` of a fresh per-session name was, and still is.
 *
 * **INGESTIBILITY** — the defect this closes (brick e30b3f6a). Claude Code writes
 * its transcript to `<CLAUDE_CONFIG_DIR>/projects/<cwd-slug>/<acp-session-id>.jsonl`,
 * and acpx-ui's usage ingester only ever looks under the subscriptions root: it
 * enumerates every child of that root having a `projects/` subdir
 * (`acpx-ui/server/claudeJsonlUsage.ts`, `subscriptionDirs`). Under `tmpdir()`
 * the transcript was therefore both unreachable and ephemeral — every
 * OpenRouter-routed Claude session spent real money on the box's OpenRouter key
 * and reported **$0**, with no signal anywhere, and the evidence vanished at the
 * next pod restart. Six of the seven such sessions are already unrecoverable.
 *
 * ## ⚠️ A DIRECTORY UNDER THIS ROOT IS NOT A CREDENTIAL — MEASURED, NOT ASSUMED
 *
 * Every credential / account / picker / failover / purge path in acpx *and*
 * acpx-ui resolves its subscription set from `registry.json`. Nothing enumerates
 * this root to discover subscriptions: of 20 `readdir` sites in acpx's `src/`,
 * zero root here; of 30 in acpx-ui's `server/` + `brick/`, exactly one does and
 * it is the transcript reader above. The two paths most likely to object both
 * take registry-sourced input — `resolvePurgeDir`
 * (`src/cli/subscriptions-command.ts`) guards a `configDir` that came from a
 * registry entry, and `findSubscriptionByConfigDir` / `findSubscriptionProfileByConfigDir`
 * below are `.find()`s over `registry.subscriptions` / `registry.profiles`.
 *
 * And devbox has been running this design by accident for months: `sub4` and
 * `sub6` sit here unregistered with 330 and 511 transcripts, ingested by the
 * reader and absent from `acpx subscriptions list`, `/api/subscriptions/usage`
 * and `/api/profiles` alike. Verified 2026-09-29 against acpx@ae4b91d0 and
 * acpx-ui@b12b346b; full evidence in brick e30b3f6a,
 * `agents/9ac01585…/CREDENTIAL-SEMANTICS.md`.
 *
 * ## ⚠️ STATED LIMITATION — this makes the transcript INGESTIBLE, not RESUMABLE
 *
 * `src/config/subscription-transcript.ts` searches only registry-listed config
 * dirs, so acpx's own transcript recovery still cannot find this one. That is
 * unchanged from the `tmpdir()` behaviour and deliberately out of scope; it is
 * recorded here so a future reader does not mistake ingestion for resumption.
 *
 * ## 🛑 TWO "IMPROVEMENTS" THAT ARE THE BUG
 *
 * 1. **Moving this back under `tmpdir()`** — it reads as tidier and it re-opens
 *    the silent-$0 hole in full.
 * 2. **Dropping the prefix, or naming the dir after anything an operator picks** —
 *    it reads as cleaner and it can shadow a registry id.
 *
 * `test/openrouter-transcript-ingestible.test.ts` goes red for either, and
 * carries the `tmpdir()` layout as a committed negative case so the rule is
 * exercised in both directions forever.
 */
export function openRouterHarnessHomeDir(sessionId: string): string {
  return join(subscriptionsDir(), `${OPENROUTER_HARNESS_HOME_PREFIX}${sessionId}`);
}

/**
 * Start the OpenRouter shim for a session and shape the spawn env around it.
 *
 * ⚠️ EXTRACTED SO THE TWO ROUTES CANNOT DRIFT (brick 007eaac8). The legacy
 * PROFILE route and the picker route differ in exactly two inputs — which
 * credential, and which model — and in nothing else: both need the same isolated
 * `CLAUDE_CONFIG_DIR`, the same `ANTHROPIC_BASE_URL`, the same `ANTHROPIC_AUTH_TOKEN`
 * placeholder and the same `ANTHROPIC_CUSTOM_HEADERS` removal. Duplicating this
 * body would have made a future fix to one route silently miss the other; the
 * `CLAUDE_CONFIG_DIR` isolation especially, whose absence would let the adapter
 * inherit the box's real Claude OAuth while talking to OpenRouter.
 *
 * ⚠️ `apiKey` IS A SECRET AND STAYS A PARAMETER. It goes into the SHIM CHILD's
 * environment (`spawnOpenRouterShim`) and nowhere else — never the agent env,
 * never a log line, never the session record.
 */
export async function startOpenRouterShimForSession(
  env: NodeJS.ProcessEnv,
  sessionId: string,
  apiKey: string,
  model: string,
  reasoningEffort: string | undefined,
): Promise<ShimHandle> {
  // Isolate Claude config in a fresh per-session dir (no OAuth inheritance),
  // sited where the usage ingester can read the transcript it will hold and
  // where the PVC will keep it — `openRouterHarnessHomeDir` carries both reasons.
  const configDir = openRouterHarnessHomeDir(sessionId);
  mkdirSync(configDir, { recursive: true });
  env.CLAUDE_CONFIG_DIR = configDir;

  // The box's provider-routing policy, resolved ONCE HERE — synchronously, from
  // the env this spawn was asked about, with no network hop (brick 4c272cab).
  //
  // ⚠️ THIS IS THE SINGLE POINT FOR BOTH CLAUDE ROUTES, for the same reason the
  // function itself was extracted (brick 007eaac8): the legacy PROFILE route and
  // the picker route both arrive here, so a policy applied further up would
  // silently cover one and not the other.
  //
  // ⚠️ AND IT IS RESOLVED AGAINST THE MODEL THE SHIM WILL ACTUALLY SEND, not the
  // alias Claude Code thinks it is using — `perModel` is keyed by the OpenRouter
  // slug, which is exactly what `model` is here.
  //
  // ⚠️ AND THE WARNING IS CARRIED OUT, NOT SWALLOWED (TE finding F-1). A settings
  // file this validator rejects is dropped WHOLE — the right call, a partial
  // policy being a shape nobody authored — but measured end-to-end the gear then
  // showed a policy in force while the box applied nothing, with no error on
  // either side. The stderr line is said here; the record breadcrumb rides the
  // handle to the client, which puts it on the lifecycle snapshot.
  const routing = resolveBoxRouting(env, model);
  reportRoutingPolicyWarning(routing.warning);
  const shim = await spawnOpenRouterShim(apiKey, model, {
    // M1: the same providers.json the key was resolved from
    // (`resolveOpenRouterBoxCredential()`, default lookup).
    upstreamBase: resolveOpenRouterBaseUrl(),
    reasoningEffort,
    providerObject: routing.provider,
    attributionLogPath: join(configDir, ATTRIBUTION_LOG_FILENAME),
  });

  pointAdapterAtShim(env, shim.port);

  return routing.warning ? { ...shim, routingPolicyWarning: routing.warning } : shim;
}

/**
 * The token handed to Claude Code so it considers itself authenticated against a
 * custom `ANTHROPIC_BASE_URL`. **It is a PLACEHOLDER, never a credential.**
 *
 * ⚠️ IT IS NON-BLANK, AND THAT IS THE WHOLE FIX. This was `" "` — a single space —
 * with the comment *"bypass the Bun availability / key check"*. That was TRUE when
 * written and became FALSE when `claude-agent-acp 0d5ab3ab` (2026-09-01) bumped
 * the SDK to Claude Code 2.1.257: **the code kept doing something that no longer
 * worked while the comment still explained why it should.**
 *
 * MEASURED (hp-pi-secondturn, two-arm probe, one variable, dummy loopback server,
 * no real credential): arm A `" "` → `Not logged in · Please run /login` and
 * **ZERO `POST /v1/messages` ever reaches the server**; arm B any non-blank
 * literal → proceeds and calls the API. Confirmed on disk across five sessions on
 * today's build — every one `authentication_failed`, `input_tokens: 0`, model
 * `<synthetic>`: **Claude Code generated the refusal itself and sent nothing.**
 *
 * ⚠️ WHY A PLACEHOLDER IS THE RIGHT VALUE AND NOT A COMPROMISE — SOURCE, not
 * inference: the shim **overwrites** the header unconditionally
 * (`fwdHeaders['authorization'] = 'Bearer ' + API_KEY`, `openrouter-shim-code.ts`),
 * so whatever the adapter sends is **discarded before anything leaves the box**.
 * The real OpenRouter key lives only in the shim child's own environment. A value
 * here therefore has exactly one job — be non-blank — and must be **obviously
 * synthetic**, so it can never be mistaken for, or mistakenly replaced by, a
 * credential.
 *
 * ⚠️ WHAT IS *NOT* ESTABLISHED, so nobody builds on it: the SDK's exact predicate
 * (trim-then-empty? a format check?) was **not** read out of the binary. The two
 * measured arms and the discard above are what license this value — *"past the
 * local login check"* is also **not** *"the route serves"*: only a real turn
 * against the real shim can show that.
 *
 * ## 🛑 THE REASON, WRITTEN SO IT CANNOT EXPIRE THE WAY THE LAST ONE DID
 *
 * The comment this replaces named a **mechanism** — *"bypass the Bun availability
 * / key check"* — and a mechanism is exactly the kind of claim a vendor bump
 * silently falsifies. It did, on 2026-09-01, and the line kept executing while its
 * justification had quietly become fiction. So the reason below is written as a
 * REQUIREMENT and a CONSEQUENCE, neither of which depends on how any SDK version
 * happens to implement its check:
 *
 *   **REQUIREMENT.** Claude Code will not talk to a custom `ANTHROPIC_BASE_URL`
 *   until it considers itself authenticated. Something must satisfy that local
 *   precondition. The real credential MUST NOT be that something, because the
 *   shim — not the adapter — is what authenticates to the provider.
 *   ⇒ a synthetic value belongs here, in every SDK version, whatever the check is.
 *
 *   **CONSEQUENCE, and this is the part that shortens the next diagnosis.** If a
 *   future SDK stops accepting this value, the failure is a LOCAL REFUSAL WITH NO
 *   HTTP AT ALL: an `authentication_failed` turn, `input_tokens: 0`, a
 *   `<synthetic>` model, and **nothing in the shim's or the provider's logs**. That
 *   signature means *"the local login precondition rejected our placeholder"* — it
 *   does **not** mean a bad key, a broken shim, or an OpenRouter outage. Re-measure
 *   what the SDK accepts and change ONLY this constant.
 *
 * ⇒ **If you are reading this because OpenRouter sessions stopped working: check
 * whether any request left the box before you touch anything downstream.** That
 * one question is what took a day to ask last time.
 */
export const OPENROUTER_SHIM_AUTH_PLACEHOLDER = "acpx-openrouter-shim-placeholder";

/**
 * Claude Code capabilities switched OFF for every adapter that talks to the
 * OpenRouter shim. Each one makes the CLI emit an Anthropic-API-only wire
 * construct: `per_turn_effort` (an `output_config` on a mid-conversation
 * message), `per_turn_timing`, `mid_conv_system` (a `role:"system"` message
 * inside `messages`), `mid_conv_tool_change`, `context_management` (the
 * top-level `context_management` edits).
 *
 * ## 🛑 THE REASON, AS REQUIREMENT + CONSEQUENCE
 *
 *   **REQUIREMENT.** The CLI enables these from its OWN model catalogue for the
 *   Claude model it believes it is running — not from anything the provider
 *   advertises. Behind the shim that belief is always wrong: the alias resolves
 *   to a Claude model (Opus 5.5 on CLI 2.1.287) while OpenRouter serves a
 *   non-Anthropic one. OpenRouter rejects at least the per-turn effort for every
 *   non-Anthropic provider (measured: GLM and DeepSeek both 400
 *   `Mid-conversation reasoning effort (configuration_update) is not
 *   supported`), and the CLI's own "resend without per-turn statements" retry
 *   recognises only Anthropic's error wording — so the turn DIES rather than
 *   degrades. Disabling all five restores the wire shape CLI 2.1.257 sent, which
 *   served both models for weeks. Conversation-level effort (top-level
 *   `output_config.effort`) is NOT among them and still reaches the provider.
 *
 *   **CONSEQUENCE, for the next diagnosis.** If a future CLI renames one of
 *   these, the env knob silently stops covering it: the symptom is that same
 *   400 (or another provider-side rejection of a per-message field) on the
 *   FIRST turn of an OpenRouter session right after a claude-agent-acp bump.
 *   Re-read the CLI's capability list (the array that starts `"effort",
 *   "max_effort", …` in the bundled `claude` binary) and update THIS list. The
 *   shim also strips per-message `output_config` as a safety net
 *   (`openrouter-shim-code.ts`), so per-turn effort specifically stays covered.
 *
 * Evidence: brick 92121ff9, `evidence/FINDINGS.md` (captured request bodies
 * with and without each capability, plus real turns on both models).
 *
 * ⚠️ NOT FOR NON-SHIM SESSIONS. Anthropic-served Opus/Sonnet 5.5 need these;
 * only {@link pointAdapterAtShim} applies them.
 */
export const OPENROUTER_DISABLED_CLAUDE_CAPABILITIES = [
  "per_turn_effort",
  "per_turn_timing",
  "mid_conv_system",
  "mid_conv_tool_change",
  "context_management",
] as const;

const OPENROUTER_CAPABILITY_CLAUSE = OPENROUTER_DISABLED_CLAUDE_CAPABILITIES.map(
  (capability) => `-${capability}`,
).join(",");

/**
 * Add the shim's capability clause to a `CLAUDE_CODE_MODEL_CAPABILITIES` value.
 *
 * The CLI reads `;`-separated clauses `[<model-pattern>=]cap,-cap,…` IN ORDER
 * and the LAST setting of a capability wins (read from CLI 2.1.287's parser).
 * So the clause is APPENDED: an operator's other settings survive, and ours —
 * a model-less clause, applying to whatever alias the CLI resolves — is the one
 * that holds for these five. Already present ⇒ value returned unchanged, so a
 * reconnect re-applying it never stacks copies.
 */
export function withOpenRouterCapabilityClause(existing: string | undefined): string {
  const clauses = (existing ?? "")
    .split(";")
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
  if (!clauses.includes(OPENROUTER_CAPABILITY_CLAUSE)) {
    clauses.push(OPENROUTER_CAPABILITY_CLAUSE);
  }
  return clauses.join(";");
}

/**
 * Point a claude adapter's spawn env at an already-running shim.
 *
 * ⚠️ ONE FUNCTION BECAUSE THERE ARE TWO CALLERS AND FIXING ONE IS THE BUG. This
 * shaping was duplicated: here for the FIRST spawn, and in
 * `AcpClient.reinjectRunningShim` for the RECONNECT. Both carried their own
 * `" "`, so repairing only the spawn copy would have left **every resumed
 * OpenRouter session** — legacy profile and picker route alike — still refusing
 * locally, with the create path looking fixed. That is the same
 * shipped-in-one-of-two-places failure that produced the turn-path outage this
 * branch also fixes; it is not repeated a third time.
 */
export function pointAdapterAtShim(env: NodeJS.ProcessEnv, port: number): void {
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  env.ANTHROPIC_AUTH_TOKEN = OPENROUTER_SHIM_AUTH_PLACEHOLDER;
  // Remove any custom headers set by the subscription path —
  // the shim injects Authorization itself.
  delete env.ANTHROPIC_CUSTOM_HEADERS;
  // Anthropic-only wire constructs off — see OPENROUTER_DISABLED_CLAUDE_CAPABILITIES.
  env.CLAUDE_CODE_MODEL_CAPABILITIES = withOpenRouterCapabilityClause(
    env.CLAUDE_CODE_MODEL_CAPABILITIES,
  );
}

export async function applyProfileAuth(
  env: NodeJS.ProcessEnv,
  profileId: string,
  sessionId: string,
  reasoningEffortOverride?: string | null,
  lookupOptions?: SubscriptionLookupOptions,
  agentCommand?: string,
  onProvisioningWarning?: ProvisioningWarningHandler,
): Promise<ShimHandle | null> {
  const trimmedId = profileId.trim();
  if (!trimmedId) {
    return null;
  }
  const registry = loadProfileRegistry(lookupOptions);
  const profile = findProfile(trimmedId, registry);
  if (!profile) {
    throw new Error(
      `[acpx] profile "${trimmedId}" not found in registry; refusing to spawn under a different account. ` +
        `Restore the profile in ~/.acpx/subscriptions/registry.json or recreate the session.`,
    );
  }

  validateProfileAgentCompatibility(trimmedId, profile, agentCommand);
  validateProfileReasoningEffort(trimmedId, profile, reasoningEffortOverride);
  if (isSubscriptionProfileLocked(profile, registry)) {
    throw new SubscriptionLockedError(trimmedId);
  }

  if (profile.authMode === "subscription") {
    // Behave exactly like applySubscriptionConfigDir for subscription profiles.
    applySubscriptionConfigDir(env, trimmedId, lookupOptions);
    verifyProfileEffectiveAccount(env, profile, registry);
    ensureProfileOsHarnessProvisioning({
      registry,
      profile,
      env,
      onWarning: onProvisioningWarning,
    });
    return null;
  }

  if (profile.authMode === "chatgpt") {
    applyChatGptProfileAuth(env, profile);
    verifyProfileEffectiveAccount(env, profile, registry);
    ensureProfileOsHarnessProvisioning({
      registry,
      profile,
      env,
      onWarning: onProvisioningWarning,
    });
    return null;
  }

  return null;
}

export function buildAgentSpawnOptions(
  cwd: string,
  authCredentials: Record<string, string> | undefined,
  sessionContext?: AgentSessionContext,
  lookupOptions?: SubscriptionLookupOptions,
  agentCommand?: string,
  onProvisioningWarning?: ProvisioningWarningHandler,
  onAtriumOs?: (outcome: AtriumOsOutcome) => void,
): {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: ["pipe", "pipe", "pipe"];
  windowsHide: true;
} {
  return {
    cwd,
    env: buildAgentEnvironment(
      authCredentials,
      sessionContext,
      lookupOptions,
      agentCommand,
      onProvisioningWarning,
      onAtriumOs,
    ),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  };
}
