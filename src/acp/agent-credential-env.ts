import { deleteBricksCredentialEnv } from "../bricks-credential.js";
import { deleteCallerScopedEnv } from "../config/providers.js";

// Box API credentials that never reach an agent (brick 1dc24c1c, Daniel 2026-10-24).
//
// WHY: an agent's environment is inherited by everything it runs — its shell, every
// `workbench-exec` command, every dev server it starts. `dotenv` and `@next/env` never
// override a variable that is already set, so a box credential in the agent env silently
// REPLACES the project's own `.env` value (labidio 2026-10-23: the box OpenRouter key
// overrode the project key and a guardrail 404 read as a broken staging chat).
//
// THE RULE: agent API access goes through Cardea, never an ambient variable. These names are
// either delivered some other way (`OPENROUTER_API_KEY` → pi's per-session `auth.json` file
// reference, see `writePiAuthFile`; the Claude OpenRouter shim takes the key as a parameter),
// replaced by a Cardea grant (`FAL_KEY` → Cardea `fal`), or read only by the acpx-ui SERVER,
// which keeps them in its own environment (`QDRANT_API_KEY`, `ACPX_EMBED_API_KEY`,
// `CLICKHOUSE_PASSWORD`).
//
// The three `*_PG_PASSWORD` names are wisdom-pg's (brick 51753638, wisdom search moving from
// Qdrant to Postgres): `TRANSCRIPTS_PG_PASSWORD` sits in the box control container for the
// acpx-ui SERVER, beside `QDRANT_API_KEY`; `BRICK_NOTES_PG_PASSWORD` and `QMD_PG_PASSWORD`
// belong to bricks-service and wisdom-services pods and are listed so a box that ever carries
// one cannot hand it on. The rest of the wiring (`*_PG_HOST`, `*_PG_USER`, …) is not secret
// and is kept.
//
// ⚠️ THIS IS A NAME LIST ON PURPOSE, NOT A `*_KEY` PATTERN. Non-secret environment stays
// generous, and `GITHUB_TOKEN` / `BROWSERLESS_TOKEN` are kept by decision (read-only PAT; a
// cluster-internal service token every browser test needs). A pattern would take both.
export const AGENT_STRIPPED_CREDENTIAL_ENV = [
  "OPENROUTER_API_KEY",
  "FAL_KEY",
  "QDRANT_API_KEY",
  "ACPX_EMBED_API_KEY",
  "CLICKHOUSE_PASSWORD",
  "TRANSCRIPTS_PG_PASSWORD",
  "BRICK_NOTES_PG_PASSWORD",
  "QMD_PG_PASSWORD",
] as const;

/** acpx's own prefixed form (`promotePrefixedAuthEnvironment`, `assignAuthCredentialEnv`). */
const AUTH_ENV_PREFIX = "ACPX_AUTH_";

/**
 * Remove every stripped credential from a child environment, under its plain name AND its
 * `ACPX_AUTH_` prefixed form. The prefixed form must go too: it would survive into the agent
 * and be promoted back to the plain name by the next acpx that agent runs.
 */
export function deleteAgentStrippedCredentialEnv(env: NodeJS.ProcessEnv): void {
  for (const name of AGENT_STRIPPED_CREDENTIAL_ENV) {
    delete env[name];
    delete env[`${AUTH_ENV_PREFIX}${name}`];
  }
}

/**
 * The queue owner's spawn payload (`buildQueueOwnerSpawnOptions`): the owner's FULL runtime
 * options as JSON, `authCredentials` included. Its only reader is the owner itself
 * (`runQueueOwnerFromEnv`, which also deletes it from its own `process.env` once parsed); no
 * adapter reads it (brick 21f9228d: claude-agent-acp, codex-acp, pi-acp, claude-pty-acp — 0 hits).
 */
export const QUEUE_OWNER_PAYLOAD_ENV = "ACPX_QUEUE_OWNER_PAYLOAD";

/**
 * THE ONE STRIP for an environment INHERITED by anything an agent can reach — the adapter
 * (`buildAgentEnvironment`), an ACP terminal command (`terminal-manager.ts`) and a flow shell action
 * (`flows/executors/shell.ts`). Brick f705e77a: the flow shell spawned with a bare `{...process.env}`
 * and skipped every list below, so each spawn path now calls THIS instead of its own copy of the list.
 * In place; removes:
 *  - the box API credentials, plain and `ACPX_AUTH_` form (brick 1dc24c1c);
 *  - the bricks-realm credential family, by prefix (`deleteBricksCredentialEnv`);
 *  - the caller-scoped names (F-A1, `deleteCallerScopedEnv`);
 *  - `ACPX_QUEUE_OWNER_PAYLOAD` (brick 21f9228d — carries `authCredentials`);
 *  - `ACPX_OWNER_LOG` ("your stderr IS the owner log" — true only for the owner, brick 7c06a855).
 *
 * Apply it to the INHERITED base, then let a caller's explicitly requested names win where that
 * call site's rule says so. `PORT` is NOT here: each call site decides it (see the call sites).
 * Hygiene, not isolation — every agent runs as the same uid.
 * Tests: `test/agent-env-strip.test.ts` (one real-spawn case per call site).
 */
export function stripAgentInheritedEnv(env: NodeJS.ProcessEnv): void {
  deleteAgentStrippedCredentialEnv(env);
  deleteBricksCredentialEnv(env);
  deleteCallerScopedEnv(env);
  delete env[QUEUE_OWNER_PAYLOAD_ENV];
  delete env.ACPX_OWNER_LOG;
}
