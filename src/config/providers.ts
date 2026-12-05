import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Box-scoped provider credentials — `~/.acpx/providers.json`, mode 0600.
//
// WHAT THIS FILE IS: the answer to "what can THIS BOX talk to", one entry per
// provider credential the box holds. Written by an infra agent on the box it
// belongs to (never copied between boxes); read by acpx itself — the Claude
// OpenRouter shim's key (`resolveOpenRouterBoxCredential`), generation lookups,
// and pi's per-session `auth.json`, which points at this file by command instead
// of holding the key (`writePiAuthFile`).
//
// ⚠️ NO ENTRY IS EVER PUT INTO AN AGENT'S ENVIRONMENT (brick 1dc24c1c, Daniel
// 2026-10-24). This file used to be delivered as `OPENROUTER_API_KEY` into every
// adapter spawn, so every agent's shell, every `workbench-exec` command and every
// dev server it started carried the box key — and a project's own `.env` value
// for the same name lost to it, because `dotenv` / `@next/env` never override a
// set variable. The variable is now stripped from every agent env
// (`AGENT_STRIPPED_CREDENTIAL_ENV`); do not reintroduce env delivery for any
// harness. `env` on an entry is kept as the provider's conventional variable
// name (a redaction input, `boxProviderEnvNames`), not as a delivery target.
//
// ⚠️ IT IS DELIBERATELY *NOT* `registry.json`. That file is a FIXED cross-repo
// contract whose every entry is a PER-SESSION SELECTABLE PROFILE — acpx-ui
// serves it from `GET /api/profiles` into a picker. A box-level credential is a
// category error there: it must never be selectable, and there is no
// `--provider` flag. A box either can reach a provider or it cannot.
// (C4 CONCEPTION §4.1 option 2, rejected; §4.2 decision.)
//
// ⚠️ THREAT MODEL, STATED RATHER THAN IMPLIED. Mode 0600 does NOT isolate agents
// from each other on these boxes: every agent runs as the same `node` uid, so
// any agent on the box can read this file — and equally can read the ambient
// variant out of /proc/*/environ. THE PER-BOX KEY IS A BOX-LEVEL SECRET, NOT AN
// AGENT-LEVEL ONE. That is acceptable only because of what contains it: the key
// is budget-capped monthly, natively expiring, individually revocable by
// `keyHash`, and attributable to exactly one box. A FLEET-WIDE key would not be
// acceptable, which is what per-box minting avoids. Nothing here should be read
// as a stronger guarantee than that.

/** `providers.<name>` — one provider credential this box holds. */
export type BoxProviderEntry = {
  /** The map key, carried onto the entry so callers can name what they got. */
  name: string;
  /** The provider's conventional variable name (e.g. `OPENROUTER_API_KEY`). Never set on an agent env. */
  env: string;
  /**
   * The literal credential. ⚠️ SECRET — never log it, never render it, never
   * write it anywhere but this file. `describeBoxProviders()` exists precisely
   * so a diagnostic surface cannot reach it.
   */
  apiKey?: string;
  /**
   * Indirection: read the credential from THIS process's environment under the
   * named variable instead of storing a literal. Beats `apiKey` when it resolves
   * — the same precedence the profile schema already uses for
   * `openRouterApiKeyEnv` over `openRouterApiKey` (auth-env.ts
   * `resolveOpenRouterApiKey`). One convention, not two.
   */
  apiKeyEnv?: string;
  /** How the credential was obtained. */
  source?: string;
  /** Cardea grant id — an audit back-reference. NOT a secret. */
  grantId?: string;
  /** Provider-side key hash. NOT a secret: it exists so a key can be revoked without holding it. */
  keyHash?: string;
  budgetUsd?: number;
  limitReset?: string;
  /** Native provider-side `expires_at` — the real deadline. Drives the expiry warning. */
  expiresAt?: string;
  mintedAt?: string;
  /**
   * The OpenRouter-compatible API base, `/api/v1` INCLUDED (M1, brick 9a6b5469).
   * Read only on the `openrouter` entry, and only through
   * {@link resolveOpenRouterBaseUrl} — this raw field is unvalidated.
   */
  baseUrl?: string;
};

export type BoxProviders = {
  version: number;
  /** The box this file was minted for — attribution plus a sanity check on a stray copy. */
  box?: string;
  providers: BoxProviderEntry[];
};

const PROVIDERS_FILENAME = "providers.json";

/**
 * Raise the expiry warning at 14 days. Not polish: when the key expires and
 * nothing renews it, EVERY Pi session on the box fails at the
 * provider with a 401 that surfaces as an unhelpful `UnknownError`. This is what
 * turns a silent fleet-wide outage into a two-week warning, and it is the whole
 * reason `expiresAt` is stored rather than inferred.
 */
export const BOX_PROVIDER_EXPIRY_WARNING_DAYS = 14;

export type BoxProviderLookupOptions = {
  /** Root the resolution somewhere else (tests, an isolated HOME). */
  homeDir?: string;
  /** Bypass `homeDir` entirely and read this exact file. */
  providersPath?: string;
  /** Environment consulted for `apiKeyEnv` indirection. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
};

function defaultHomeDir(): string {
  return process.env.ACPX_STATE_HOME || os.homedir();
}

export function boxProvidersPath(homeDir: string = defaultHomeDir()): string {
  return path.join(homeDir, ".acpx", PROVIDERS_FILENAME);
}

function emptyProviders(): BoxProviders {
  return { version: 1, providers: [] };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The optional string fields, as a table rather than a chain of conditional
 * spreads — one place to add a field for PARSING.
 *
 * 🛑 **THIS IS NOT THE ONLY LIST. `STATUS_FIELDS` BELOW DRIVES THE PROJECTION, AND
 * A FIELD MISSING FROM EITHER IS DROPPED SILENTLY** — absent from a parsed entry, or
 * present on the entry and invisible to `acpx providers`, with nothing failing in
 * either direction. `apiKey` / `apiKeyEnv` are in this list and deliberately NOT in
 * that one (they are secret), and so is `baseUrl` — it may carry userinfo, so the
 * status reports the RESOLVED base instead (`describeBaseUrl`, F-1); **every other
 * field belongs in both**, and
 * `test/box-providers.test.ts` round-trips one through parsing AND the projection for
 * exactly this reason.
 */
const OPTIONAL_STRING_FIELDS = [
  "apiKey",
  "apiKeyEnv",
  "source",
  "grantId",
  "keyHash",
  "limitReset",
  "expiresAt",
  "mintedAt",
  "baseUrl",
] as const;

function parseEntry(name: string, raw: unknown): BoxProviderEntry | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const env = nonEmptyString(value.env);
  if (!env) {
    // The schema requires the variable name; drop a malformed entry rather
    // than half-honor it.
    return undefined;
  }
  const entry: BoxProviderEntry = { name, env };
  for (const field of OPTIONAL_STRING_FIELDS) {
    const parsed = nonEmptyString(value[field]);
    if (parsed !== undefined) {
      entry[field] = parsed;
    }
  }
  const budgetUsd = finiteNumber(value.budgetUsd);
  if (budgetUsd !== undefined) {
    entry.budgetUsd = budgetUsd;
  }
  return entry;
}

/** The file's parsed root, or undefined for every "no usable file" case. */
function readProvidersFile(providersPath: string): Record<string, unknown> | undefined {
  if (!existsSync(providersPath)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(providersPath, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Load the box's provider credentials.
 *
 * ⚠️ AN ABSENT FILE IS THE NORMAL CASE, NOT AN ERROR. Most boxes will not have
 * one, and this is read on the session-creation path — a missing, unreadable or
 * malformed file degrades to "this box has no provider credential" and MUST
 * NEVER throw into session creation.
 */
export function loadBoxProviders(options?: BoxProviderLookupOptions): BoxProviders {
  const providersPath = options?.providersPath ?? boxProvidersPath(options?.homeDir);
  const root = readProvidersFile(providersPath);
  if (!root) {
    return emptyProviders();
  }
  const loaded: BoxProviders = {
    version: finiteNumber(root.version) ?? 1,
    providers: parseProviderMap(root.providers),
  };
  const box = nonEmptyString(root.box);
  if (box !== undefined) {
    loaded.box = box;
  }
  return loaded;
}

function parseProviderMap(rawProviders: unknown): BoxProviderEntry[] {
  if (typeof rawProviders !== "object" || rawProviders === null) {
    return [];
  }
  const providers: BoxProviderEntry[] = [];
  for (const [name, raw] of Object.entries(rawProviders as Record<string, unknown>)) {
    const entry = parseEntry(name, raw);
    if (entry) {
      providers.push(entry);
    }
  }
  return providers;
}

/**
 * The ONLY variable names `apiKeyEnv` may point at (security finding O2, brick
 * 7fb0db6b). FIXED AND BUILT IN — no env var, no file, nothing a caller can extend.
 *
 * 🛑 WHY: `providers.json` is one box-wide, agent-writable file, and `apiKeyEnv`
 * chooses WHICH environment variable is sent as the `Authorization: Bearer` token.
 * Unrestricted, an agent could name any secret the reading process holds
 * (`GITHUB_TOKEN`, a service token, another credential) and every session on the
 * box would send it upstream. A caller-extensible list would reopen exactly that
 * across sessions — an owner inherits the env of whichever CLI cold-starts it
 * (F-A1) — so there is none.
 *
 * Measured 2026-12-05 on all five boxes (devbox, devbox-staging, tubeyakker,
 * labidio, konsiq): NO `providers.json` sets `apiKeyEnv`; every one uses a literal
 * `apiKey`. This list keeps the provider's conventional name working and nothing
 * else. The same list is embedded in pi's key command (`pi-auth-file.ts`).
 */
export const ALLOWED_API_KEY_ENV_NAMES: readonly string[] = ["OPENROUTER_API_KEY"];

/**
 * Credential names a QUEUE OWNER must never inherit from whichever process spawned it
 * (O2 residual R1, measured by the TE): with `apiKeyEnv: "OPENROUTER_API_KEY"` and no
 * literal — or no `openrouter` entry at all, the ambient fallback — an owner a caller
 * cold-started resolved the CALLER's key, so another session's Claude turns went out
 * on the caller's OpenRouter account. Stripped (plain and `ACPX_AUTH_`-prefixed) in
 * `buildQueueOwnerSpawnOptions` only.
 *
 * ⚠️ NOT PART OF `CALLER_SCOPED_ENV`: that list is also applied to the shim child's env,
 * which receives its key under exactly this name (`spawnOpenRouterShim`). Nothing an
 * owner does needs to inherit it — the shim key comes from the resolver, agents never
 * get it (`AGENT_STRIPPED_CREDENTIAL_ENV`), and every box resolves a literal `apiKey`.
 */
export const OWNER_STRIPPED_KEY_ENV: readonly string[] = ALLOWED_API_KEY_ENV_NAMES;

/** A copy of `env` without {@link OWNER_STRIPPED_KEY_ENV}, under both spellings. */
export function withoutOwnerStrippedKeyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of OWNER_STRIPPED_KEY_ENV) {
    delete copy[name];
    delete copy[`ACPX_AUTH_${name}`];
  }
  return copy;
}

/** `apiKeyEnv` names already warned about in this process — one line each. */
const warnedApiKeyEnv = new Set<string>();

/** Test seam: forget which ignored `apiKeyEnv` names were already announced. */
export function resetApiKeyEnvWarnings(): void {
  warnedApiKeyEnv.clear();
}

/**
 * The credential for one entry. `apiKeyEnv` beats a literal `apiKey`, mirroring
 * the profile schema's existing precedence — ONLY when its name is in
 * {@link ALLOWED_API_KEY_ENV_NAMES}. Any other name is IGNORED: the entry resolves
 * exactly as if `apiKeyEnv` were absent, with one stderr line per process that
 * names neither the variable nor any value.
 *
 * ⚠️ Returns a SECRET. Callers may hand it to the one child that needs it (the
 * OpenRouter shim) and nowhere else — never an AGENT environment, a log line, an
 * error message, a session record or an evidence file.
 */
export function resolveBoxProviderKey(
  entry: BoxProviderEntry,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => process.stderr.write(message),
): string | undefined {
  if (entry.apiKeyEnv && !ALLOWED_API_KEY_ENV_NAMES.includes(entry.apiKeyEnv)) {
    warnIgnoredApiKeyEnv(entry, warn);
    return entry.apiKey;
  }
  if (entry.apiKeyEnv) {
    const indirect = env[entry.apiKeyEnv];
    if (typeof indirect === "string" && indirect.trim().length > 0) {
      return indirect;
    }
  }
  return entry.apiKey;
}

/**
 * The credential a SESSION is served with: the entry's literal `apiKey` ONLY — never
 * `apiKeyEnv`, never an ambient variable (the KEY's two-scope split, O2 residual,
 * brick 7fb0db6b; the same pattern as `resolveOpenRouterBaseUrl` vs
 * `resolveOpenRouterLookupBaseUrl`).
 *
 * 🛑 WHY: an env-sourced key is read from the environment of the process serving the
 * session, and that environment can be a CALLER's — an owner it cold-started (stripped
 * since R1) or the caller's own process serving the session in-process (a flow's
 * direct send, `sessions new`, `exec`). Either way the caller's own key would serve
 * someone else's turns, on the caller's OpenRouter account. A literal in the box file
 * is the box's, whoever runs the process. {@link resolveBoxProviderKey} (with
 * `apiKeyEnv` and, in the routing module, the ambient fallback) is for the CLI's own
 * lookups only.
 *
 * ⚠️ CONSEQUENCE, ACCEPTED: a box whose `openrouter` entry has only an env-sourced key
 * (`apiKeyEnv`, or no entry and an ambient `OPENROUTER_API_KEY`) gets NO session
 * service. None does today — all five boxes hold a literal `apiKey` (measured
 * 2026-12-05).
 */
export function resolveBoxProviderSessionKey(entry: BoxProviderEntry): string | undefined {
  return entry.apiKey;
}

function warnIgnoredApiKeyEnv(entry: BoxProviderEntry, warn: (message: string) => void): void {
  const provider = entry.name;
  const key = `${provider} ${entry.apiKeyEnv}`;
  if (warnedApiKeyEnv.has(key)) {
    return;
  }
  warnedApiKeyEnv.add(key);
  // ⚠️ The configured NAME is not in this line, nor any value: a name can itself
  // say which secret was targeted, and the value is the secret.
  warn(
    `[acpx] WARNING: providers.json providers.${provider}.apiKeyEnv names a variable that is ` +
      `NOT ALLOWED and is IGNORED (allowed: ${ALLOWED_API_KEY_ENV_NAMES.join(", ")}); the ` +
      `credential resolves as if apiKeyEnv were absent\n`,
  );
}

/**
 * The comparison handle for a credential. ⚠️ NEVER A PREFIX OF THE VALUE — a
 * truncated SHA-256 of a high-entropy key is not reversible, whereas the first
 * eight characters of the key itself would be exactly the leak
 * `BoxProviderStatus` is shaped to prevent. 16 hex chars is the same width the
 * programme's own field measurements used (`174e5d29d299b4c2`), so a warning
 * line and a `/proc` census can be compared by eye.
 */
export function fingerprintCredential(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * The declared env variable NAMES, whether or not a credential resolves for
 * them. This is the set an evidence redactor must cover: a name is declared here
 * before anyone remembers to add it to a redaction list, which is exactly when a
 * value leaks.
 */
export function boxProviderEnvNames(options?: BoxProviderLookupOptions): string[] {
  return loadBoxProviders(options).providers.map((entry) => entry.env);
}

/**
 * A provider's status, with NO credential field of any kind.
 *
 * ⚠️ THE ABSENCE OF `apiKey` HERE IS STRUCTURAL, NOT A `delete`. `grantId` and
 * `keyHash` ARE safe to render (`keyHash` exists precisely so a key can be
 * revoked without holding it); `apiKey` is not, and the way to keep it that way
 * is for the diagnostic type to have no slot for it.
 */
export type BoxProviderStatus = {
  name: string;
  env: string;
  source?: string;
  grantId?: string;
  keyHash?: string;
  budgetUsd?: number;
  limitReset?: string;
  expiresAt?: string;
  mintedAt?: string;
  /**
   * The `openrouter` entry only: the base acpx ACTUALLY uses — resolved and
   * normalised, the default when nothing (or nothing valid) is configured.
   * 🛑 NEVER the raw `providers.json` string: a configured value can carry a
   * password (`http://u:pw@…`), and this is the surface `acpx providers` prints.
   */
  baseUrl?: string;
  /** The `openrouter` entry configures a `baseUrl` that is invalid, so the default is used. */
  baseUrlInvalid?: true;
  /**
   * The configured `baseUrl` is well-formed but NOT ALLOWED for sessions (neither
   * the default nor the gateway), so every session on the box uses the default
   * (brick 7fb0db6b). `ACPX_OPENROUTER_BASE_ALLOW` does not change this flag: it
   * never applies to sessions (F-A1). Distinct from `baseUrlInvalid` on purpose:
   * "you typed it wrong" and "you may not point the box there" need different fixes.
   */
  baseUrlNotAllowed?: true;
  /** Whether a credential actually resolves — the boolean, never the value. */
  hasCredential: boolean;
  /** Whole days until `expiresAt`; negative once past. Undefined when unstamped. */
  expiresInDays?: number;
  /** `expiresInDays <= 14` (and not yet expired). */
  expiringSoon: boolean;
  expired: boolean;
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * The acpx-side read behind "this box's OpenRouter credential expires in N
 * days". Renders no credential — see `BoxProviderStatus`.
 *
 * ⚠️ CARRIER: DO NOT ADD THE KEY, OR A PREFIX OF IT, TO THIS RETURN TYPE. It
 * looks like a harmless "which key is this?" affordance and it is the leak: this
 * is the surface a UI mounts and a diagnostic dumps. `keyHash` already answers
 * "which key" without holding one. `test/box-providers.test.ts` asserts the
 * serialized status contains no `sk-`-shaped value and goes red if it does.
 */
export function describeBoxProviders(
  options?: BoxProviderLookupOptions & { now?: Date },
): BoxProviderStatus[] {
  const now = options?.now ?? new Date();
  return loadBoxProviders(options).providers.map((entry) => describeEntry(entry, now));
}

/**
 * ⚠️ THE COPY IS FIELD-BY-FIELD FROM AN EXPLICIT LIST, NOT `{...entry}`. A spread
 * would carry `apiKey` straight into the diagnostic surface the moment anyone
 * refactored this, which is precisely the leak `BoxProviderStatus` is shaped to
 * make impossible. `apiKey` and `apiKeyEnv` are absent from the list on purpose.
 */
const STATUS_FIELDS = [
  "source",
  "grantId",
  "keyHash",
  "limitReset",
  "expiresAt",
  "mintedAt",
] as const;

/**
 * ⚠️ AN UNSTAMPED OR UNPARSEABLE `expiresAt` IS `undefined`, NEVER 0 AND NEVER A
 * WARNING. Both wrong answers are actively harmful: 0 would read as "expires
 * today" and a negative as "already expired", either of which manufactures an
 * outage report for a key that is fine.
 */
function expiryOf(
  expiresAt: string | undefined,
  now: Date,
): { expiresInDays?: number; expiringSoon: boolean; expired: boolean } {
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAtMs)) {
    return { expiringSoon: false, expired: false };
  }
  const expiresInDays = Math.floor((expiresAtMs - now.getTime()) / MS_PER_DAY);
  const expired = expiresInDays < 0;
  return {
    expiresInDays,
    expiringSoon: !expired && expiresInDays <= BOX_PROVIDER_EXPIRY_WARNING_DAYS,
    expired,
  };
}

function describeEntry(entry: BoxProviderEntry, now: Date): BoxProviderStatus {
  const expiry = expiryOf(entry.expiresAt, now);
  // `hasCredential` answers "can a SESSION be served" — the literal only (two-scope split).
  const resolved = resolveBoxProviderSessionKey(entry);
  const status: BoxProviderStatus = {
    name: entry.name,
    env: entry.env,
    hasCredential: resolved !== undefined,
    expiringSoon: expiry.expiringSoon,
    expired: expiry.expired,
  };
  for (const field of STATUS_FIELDS) {
    const value = entry[field];
    if (value !== undefined) {
      status[field] = value;
    }
  }
  if (entry.budgetUsd !== undefined) {
    status.budgetUsd = entry.budgetUsd;
  }
  if (expiry.expiresInDays !== undefined) {
    status.expiresInDays = expiry.expiresInDays;
  }
  if (entry.name === OPENROUTER_ENTRY) {
    describeBaseUrl(entry, status);
  }
  return status;
}

/**
 * 🛑 THE RESOLVED BASE, NEVER `entry.baseUrl` (M1 TE finding F-1). The raw field
 * was once copied here through `STATUS_FIELDS` and `acpx --format json providers
 * list` printed a configured `http://u:<pw>@…` verbatim. Do not move `baseUrl`
 * back into `STATUS_FIELDS`: it looks like the obvious place for a non-key
 * field and it is the leak. `test/openrouter-base-url.test.ts` renders the
 * verb's JSON and text output for userinfo/query/fragment/whitespace values and
 * goes red on any raw echo.
 */
function describeBaseUrl(entry: BoxProviderEntry, status: BoxProviderStatus): void {
  // The SESSION base: what every agent's traffic on this box uses (F-A1).
  const verdict = classifyOpenRouterBaseUrl(entry.baseUrl, "session");
  status.baseUrl = verdict.baseUrl;
  if (verdict.rejected === "invalid") {
    status.baseUrlInvalid = true;
  } else if (verdict.rejected === "not-allowed") {
    status.baseUrlNotAllowed = true;
  }
}

/**
 * The OpenRouter API base acpx talks to when `providers.json` says nothing.
 *
 * ⚠️ THE ONLY `openrouter.ai` URL IN `src/` THAT A CALL MAY BE BUILT FROM. Every
 * OpenRouter call — the catalogue, entitlement, endpoints, generation and refusal
 * lookups, pi's `models.json` and the Claude picker shim — is formed as
 * `<resolveOpenRouterBaseUrl()>/<route>` (M1 contract, brick c4ebbab9).
 * `test/openrouter-base-url.test.ts` scans `src/` and goes red on a second one.
 */
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/** The in-cluster LLM gateway's base (LLM-gateway programme, plan §1) — allowed with no env. */
export const OPENROUTER_GATEWAY_BASE_URL =
  "http://llm-gateway.llm-gateway.svc.cluster.local:8080/api/v1";

/**
 * Comma-separated extra bases for THIS PROCESS's OWN catalogue / entitlement /
 * endpoints LOOKUPS (a test stub). Read from the process environment only, never
 * from `providers.json`.
 *
 * 🛑 IT NEVER MOVES A SESSION'S TRAFFIC (TE finding F-A1, brick 7fb0db6b). A queue
 * owner inherits the env of whichever CLI cold-starts it, so a caller exporting
 * this could redirect ANOTHER session's turns, `/generation` and box key. Two
 * independent layers close that:
 *  1. session-serving resolution ({@link resolveOpenRouterBaseUrl}: pi `models.json`,
 *     the Claude shim, generation, refusal, price reads) never consults it — only
 *     {@link resolveOpenRouterLookupBaseUrl} does — which also covers sessions run
 *     IN the caller's process (a flow's direct send, `sessions new`, `exec`);
 *  2. it is stripped from every environment acpx spawns ({@link CALLER_SCOPED_ENV}):
 *     queue owners, adapters, agent terminals, the shim, the catalogue warm child.
 * ⚠️ Consequence, accepted: there is NO way to point a real session at a stub
 * through this variable. Tests of the session paths use the gateway literal.
 */
export const OPENROUTER_BASE_ALLOW_ENV = "ACPX_OPENROUTER_BASE_ALLOW";

/**
 * Variables that belong to the process that set them and must never reach a
 * process acpx spawns — that process may serve another session (F-A1). Applied at
 * every spawn that runs acpx code or an agent: the queue owner
 * (`buildQueueOwnerSpawnOptions`), the agent env (`auth-env.ts`, beside the
 * credential strip), agent terminals, the OpenRouter shim and the catalogue warm
 * child. `test/openrouter-base-url.test.ts` checks each.
 */
export const CALLER_SCOPED_ENV = [OPENROUTER_BASE_ALLOW_ENV] as const;

/** Remove every {@link CALLER_SCOPED_ENV} name from `env`, in place. */
export function deleteCallerScopedEnv(env: NodeJS.ProcessEnv): void {
  for (const name of CALLER_SCOPED_ENV) {
    delete env[name];
  }
}

/** A copy of `env` without the {@link CALLER_SCOPED_ENV} names. */
export function withoutCallerScopedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  deleteCallerScopedEnv(copy);
  return copy;
}

/** The `providers.json` entry whose `baseUrl` this reads — also the key's entry. */
const OPENROUTER_ENTRY = "openrouter";

/** Bad values already warned about in this process — one line per value, not per call. */
const warnedBaseUrls = new Set<string>();

/** Test seam: forget which bad values were already announced. */
export function resetOpenRouterBaseUrlWarnings(): void {
  warnedBaseUrls.clear();
}

/**
 * A configured base, normalised — or `undefined` when it is not an absolute
 * `http:`/`https:` URL. Trailing `/` are stripped so `<base>/<route>` never
 * doubles a slash. The `/api/v1` path is the caller's to include; nothing here
 * appends it.
 *
 * 🛑 USERINFO, A QUERY AND A FRAGMENT ARE ALL INVALID (M1 contract amendment,
 * 2026-12-05). `user:pass@` puts a password into every URL built from the base,
 * and every error message that names that URL — the acpx-ui test engineer found it
 * echoed into an error body. A `?…` or `#…` turns `<base>/<route>` into a
 * malformed URL. Each is matched on the RAW text as well as the parse, because
 * `URL` normalises an EMPTY one away (`http://h/api/v1?` has `search === ""`).
 * Each case has a negative row in `test/openrouter-base-url.test.ts`.
 *
 * Whitespace (amendment 2): surrounding whitespace is trimmed first; whitespace
 * left inside is invalid. Callers only ever see the returned, normalised value.
 */
export function normalizeOpenRouterBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  // 🛑 Amendment 2: whitespace left INSIDE the value is invalid. `URL` would accept
  // it and percent-encode it (`…/api/v1%20/chat/completions`, every call failing
  // with no warning), and stripping a trailing `/` can re-expose a space
  // (`…/api/v1 /` → `…/api/v1 `). Leading/trailing whitespace was trimmed above;
  // what is returned is always this normalised value, never `raw`.
  if (/\s/.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (carriesUserinfoQueryOrFragment(trimmed, parsed)) {
    return undefined;
  }
  return trimmed;
}

/** Userinfo, a query or a fragment — present, or present-but-empty in the raw text. */
function carriesUserinfoQueryOrFragment(trimmed: string, parsed: URL): boolean {
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return true;
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return true;
  }
  // The authority is everything between `//` and the next `/`; an `@` there is userinfo.
  const authority = trimmed.slice(trimmed.indexOf("//") + 2).split("/")[0];
  return authority.includes("@");
}

/**
 * Who is asking: `session` — anything that serves a session's turn (pi config,
 * shim, generation, refusal, price reads); `lookup` — this process's own catalogue
 * / entitlement / endpoints requests. Only `lookup` honours the allow env.
 */
export type OpenRouterBaseScope = "session" | "lookup";

/**
 * The bases a configured `baseUrl` may name, all normalised: the default and the
 * gateway — and, for `lookup` only, this process's {@link OPENROUTER_BASE_ALLOW_ENV}
 * entries (an entry that does not normalise is ignored).
 */
export function openRouterBaseAllowlist(
  scope: OpenRouterBaseScope,
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const allowed = new Set([DEFAULT_OPENROUTER_BASE_URL, OPENROUTER_GATEWAY_BASE_URL]);
  if (scope === "session") {
    return allowed;
  }
  for (const item of (env[OPENROUTER_BASE_ALLOW_ENV] ?? "").split(",")) {
    const normalized = item.trim() === "" ? undefined : normalizeOpenRouterBaseUrl(item);
    if (normalized !== undefined) {
      allowed.add(normalized);
    }
  }
  return allowed;
}

/** What a configured value resolves to, and why it was refused when it was. */
export type OpenRouterBaseUrlVerdict = {
  baseUrl: string;
  rejected?: "invalid" | "not-allowed";
};

/**
 * 🛑 AN EXACT ALLOWLIST, NOT "ANY VALID URL" (brick 7fb0db6b). `providers.json`
 * is ONE file per box, writable by every agent on it: a value accepted merely
 * for being a well-formed URL lets one agent redirect EVERY other agent's
 * OpenRouter traffic — prompts, context, the replies they act on — to an
 * endpoint of its choosing. So a configured base is used only when, normalised,
 * it equals an allowlisted base; anything else is the default.
 * ⚠️ Do not widen this to a host or prefix match: `…/api/v1.evil` and
 * `…@evil` are exactly what a prefix lets through.
 */
export function classifyOpenRouterBaseUrl(
  raw: string | undefined,
  scope: OpenRouterBaseScope,
  env: NodeJS.ProcessEnv = process.env,
): OpenRouterBaseUrlVerdict {
  if (raw === undefined) {
    return { baseUrl: DEFAULT_OPENROUTER_BASE_URL };
  }
  const normalized = normalizeOpenRouterBaseUrl(raw);
  if (normalized === undefined) {
    return { baseUrl: DEFAULT_OPENROUTER_BASE_URL, rejected: "invalid" };
  }
  if (!openRouterBaseAllowlist(scope, env).has(normalized)) {
    return { baseUrl: DEFAULT_OPENROUTER_BASE_URL, rejected: "not-allowed" };
  }
  return { baseUrl: normalized };
}

const INVALID_WARNING =
  `[acpx] warning: providers.json providers.${OPENROUTER_ENTRY}.baseUrl is not an absolute ` +
  `http(s) URL without userinfo, query or fragment; using the default ` +
  `${DEFAULT_OPENROUTER_BASE_URL}\n`;

const NOT_ALLOWED_WARNINGS: Record<OpenRouterBaseScope, string> = {
  session:
    `[acpx] WARNING: providers.json providers.${OPENROUTER_ENTRY}.baseUrl is NOT ALLOWED for ` +
    `sessions and is IGNORED — only the default or the in-cluster LLM gateway ` +
    `(${OPENROUTER_GATEWAY_BASE_URL}) may carry a session's traffic (${OPENROUTER_BASE_ALLOW_ENV} ` +
    `never applies to sessions); every session's OpenRouter call goes to the default ` +
    `${DEFAULT_OPENROUTER_BASE_URL}\n`,
  lookup:
    `[acpx] WARNING: providers.json providers.${OPENROUTER_ENTRY}.baseUrl is NOT ALLOWED and is ` +
    `IGNORED — only the default, the in-cluster LLM gateway (${OPENROUTER_GATEWAY_BASE_URL}) or a ` +
    `base listed in this process's ${OPENROUTER_BASE_ALLOW_ENV} may be used; this lookup goes to ` +
    `the default ${DEFAULT_OPENROUTER_BASE_URL}\n`,
};

/**
 * The OpenRouter-compatible API base a SESSION's traffic uses: `providers.json` →
 * `providers.openrouter.baseUrl`, normalised and ALLOWLISTED for the `session`
 * scope (default or gateway; never the allow env), else
 * {@link DEFAULT_OPENROUTER_BASE_URL}. For this process's own catalogue /
 * entitlement / endpoints requests use {@link resolveOpenRouterLookupBaseUrl}.
 *
 * Read from the SAME file, through the same lookup options, as the key
 * (`resolveOpenRouterBoxCredential`, pi's `auth.json` command) — one box, one
 * answer to "where does OpenRouter traffic go", and the same key goes there.
 *
 * ⚠️ NEVER THROWS, like every other read of this file: an absent, unreadable or
 * malformed file is the default base. A value that is present but invalid or not
 * allowlisted is ALSO the default — with one stderr line naming the SETTING, never
 * its value (a mis-pasted key would otherwise reach a log).
 */
export function resolveOpenRouterBaseUrl(
  options?: BoxProviderLookupOptions & { warn?: (message: string) => void },
): string {
  return resolveScoped("session", options);
}

/**
 * The base for THIS process's own catalogue / entitlement / endpoints requests:
 * like {@link resolveOpenRouterBaseUrl}, plus the entries of this process's
 * {@link OPENROUTER_BASE_ALLOW_ENV} (never `options.env`). It never feeds a session.
 */
export function resolveOpenRouterLookupBaseUrl(
  options?: BoxProviderLookupOptions & { warn?: (message: string) => void },
): string {
  return resolveScoped("lookup", options);
}

function resolveScoped(
  scope: OpenRouterBaseScope,
  options: (BoxProviderLookupOptions & { warn?: (message: string) => void }) | undefined,
): string {
  let raw: string | undefined;
  try {
    raw = loadBoxProviders(options).providers.find(
      (entry) => entry.name === OPENROUTER_ENTRY,
    )?.baseUrl;
  } catch {
    raw = undefined;
  }
  const verdict = classifyOpenRouterBaseUrl(raw, scope);
  if (verdict.rejected !== undefined && raw !== undefined) {
    warnOnce(`${scope} ${raw}`, rejectionWarning(verdict.rejected, scope), options?.warn);
  }
  return verdict.baseUrl;
}

function rejectionWarning(
  rejected: NonNullable<OpenRouterBaseUrlVerdict["rejected"]>,
  scope: OpenRouterBaseScope,
): string {
  return rejected === "invalid" ? INVALID_WARNING : NOT_ALLOWED_WARNINGS[scope];
}

/** One line per (scope, value) per process. The key holds the value; the LINE never does. */
function warnOnce(key: string, message: string, warn?: (message: string) => void): void {
  if (warnedBaseUrls.has(key)) {
    return;
  }
  warnedBaseUrls.add(key);
  (warn ?? ((line: string) => process.stderr.write(line)))(message);
}
