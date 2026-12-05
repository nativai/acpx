import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  PI_ROUTING_EXTENSION_CODE,
  PI_ROUTING_EXTENSION_FILENAME,
} from "../config/pi-routing-extension-code.js";
import { resolveOpenRouterBaseUrl } from "../config/providers.js";
import { PiForkSourceShortReadError, PiSessionStoreUnwritableError } from "../errors.js";
import { deriveBilling } from "../models/catalogue.js";
import {
  defaultCatalogueCachePath,
  readOpenRouterCacheSync,
} from "../models/openrouter-catalogue.js";
import type { ModelBilling } from "../models/types.js";
import {
  type LivePidScan,
  pidObservedLive,
  pidScanIsMeasured,
  scanLivePids,
} from "../process-population.js";
import type { SessionRecord } from "../types.js";
import { harnessIdForAgentCommand, HARNESS_FACTS, type HarnessId } from "./harness-capabilities.js";
import { resolveHarnessConfigDirRoot } from "./harness-config-dir-root.js";
import {
  loadBoxRoutingPolicyRead,
  type OpenRouterProviderObject,
  type OpenRouterRoutingPolicy,
  reportRoutingPolicyWarning,
  resolveProviderObject,
} from "./openrouter-provider-policy.js";
import { writePiAuthFile } from "./pi-auth-file.js";
import { readPiAdvertisedModelIds, readPiKeptOpenRouterModels } from "./pi-model-knowledge.js";

/**
 * ONE per-session harness config dir, serving THREE purposes (CONCEPTION §5.3).
 *
 * ## Why one mechanism and not three
 *
 * Both new harnesses resolve a model against **their own model catalogue** and
 * reject an unknown slug **locally, without ever putting the request on the wire
 * to the provider** (I1 R6, I2 R5).
 *
 * ⚠️ **PI'S CATALOGUE IS BUNDLED — do not generalise that to the next harness.**
 * pi's ships with the package (`@earendil-works/pi-agent-core`), so it is on
 * disk before the first request. A harness that instead fetches its catalogue
 * live at runtime carries a network dependency, a cache, and a row count that
 * moves between runs; nothing here may assume otherwise on its behalf.
 *
 * So "any
 * OpenRouter model" is not free: it requires generating a catalogue fragment
 * into the harness's own config — and that is the same directory the primer
 * already needs, and the same one the model pin goes in. Three requirements,
 * one directory. That is the strongest argument for the config dir being a
 * single mechanism rather than three bolted together.
 *
 *   1. the **primer** — `agents.md` + the brick block
 *   2. the **model pin**
 *   3. a generated **catalogue fragment** for an arbitrary slug
 *
 * ## The precedent this reuses
 *
 * acpx already creates a per-session config dir and points the child at it by
 * env: the OpenRouter shim does exactly this (`src/acp/auth-env.ts` —
 * `join(tmpdir(), \`or-${sessionId}\`)` + `CLAUDE_CONFIG_DIR`). This is that
 * pattern, for the two harnesses whose only working primer path it is.
 *
 * ## ⚠️ IT IS GATED PER HARNESS, OFF THE DESCRIPTOR — never applied unconditionally
 *
 * This writes environment variables into the ADAPTER spawn. Applied to every
 * agent, claude / codex would each silently gain env entries they
 * have no use for — a real behaviour change to two harnesses the program
 * requires to be untouched. The gate is `primerChannel === "config-file"`, which
 * only pi declares, so a harness that carries its primer on an ACP `_meta`
 * channel is never given a config dir it would ignore.
 *
 * ⚠️ **RS-01 CANNOT SEE THIS, IN EITHER DIRECTION**, so it is not the evidence
 * that the gate works. There are two spawn boundaries one level apart:
 *
 * ```
 * acpx-ui ──spawn('acpx')──▶ acpx CLI ──spawn(adapter)──▶ the harness adapter
 *              ▲                              ▲
 *              └── the rig shim captures HERE  └── THIS module writes HERE
 *                  (that is RS-01)
 * ```
 *
 * RS-01 would report an empty delta for a working gate and an equally empty
 * delta for one that never ran. The evidence is RS-13: the adapter-boundary
 * differential, population printed in both arms.
 */

/** The prefix every per-session harness config dir carries. One definition, used
 *  by the writer, the remover and the orphan sweep, so they cannot disagree. */
const CONFIG_DIR_PREFIX = "acpx-";

/** `acpx-<harness>-<id>` — the only place this name is composed. */
function configDirName(harness: HarnessId, sessionId: string): string {
  return `${CONFIG_DIR_PREFIX}${harness}-${sessionId}`;
}

/**
 * Where a config dir records WHO is currently using it (brick 4a6fdda0).
 *
 * ⚠️ INSIDE the config dir, not beside it — deliberately. A sibling directory
 * would need its own cleanup and would either collide with the sweep's `acpx-`
 * prefix or escape the sweep entirely, and a holders root no reaper can see is a
 * leak with no reaper. Inside, it disappears with the directory it describes.
 *
 * ## ⚠️ THE RISK THAT BUYS, AND THE FROZEN MEASUREMENT THAT BOUNDS IT
 *
 * Putting acpx's bookkeeping inside a directory a HARNESS reads is only safe if
 * the harness does not enumerate it. That was checked at source rather than
 * assumed:
 *
 *   **pi-acp 0.0.33** — its ONLY recursive enumeration is `loadCommandsFromDir`,
 *   over `~/.pi/agent/prompts` and `<cwd>/.pi/prompts`, reading `.md` files. It
 *   never enumerates `PI_CODING_AGENT_DIR` itself.
 *
 * ⚠️ **THAT IS A VERSION-PINNED MEASUREMENT, NOT A PROPERTY.** It is the same
 * shape of fact as the `pi-acp` `session/set_model` capability cell, which was
 * TRUE and WENT STALE between 0.0.26 and 0.0.33 with nothing failing to announce
 * it — and as `piWireDepthValue`'s ladder, which carries the same warning. **A
 * future pi-acp that enumerates its own agent dir turns this safe placement into
 * a harness-visible artifact, silently.**
 *
 * **RE-MEASURE TRIGGER: when the pinned `pi-acp` version in `agent-registry.ts`
 * moves.** Re-run the check — grep the adapter's dist for `readdirSync` and
 * confirm no enumeration roots at `PI_CODING_AGENT_DIR` — and update the version
 * named above. The `pi does NOT get a generated models-store.json` row pins pi's
 * exact directory listing, acpx bookkeeping and harness-visible entries as two
 * separate lists, so it fails on any NEW entry; it cannot, however, notice the
 * harness starting to read an entry that was already there.
 */
const HOLDERS_DIR = ".acpx-holders";

/** The environment variable that names the BOX's pi agent dir explicitly. */
const PI_BOX_AGENT_DIR_ENV = "ACPX_PI_BOX_AGENT_DIR";

/**
 * Is this path one of acpx's own PER-SESSION config dirs (brick://cb214e48)?
 *
 * ## Why this predicate has to exist at all
 *
 * `PI_CODING_AGENT_DIR` is the only name acpx had for "the box's pi agent dir",
 * and it is not a reliable one: acpx RE-POINTS it at a per-session throwaway dir
 * for every pi spawn, and pi exports its whole environment into every tool
 * subprocess. So when the spawner is itself a pi session, the value acpx reads is
 * **the parent's throwaway directory** — and it was then treated as the box.
 * Measured on devbox 2026-09-09: eight pi transcripts, four of them grandchildren,
 * written into an ancestor's `/tmp/acpx-pi-<id>/sessions/`, a directory removed at
 * that ancestor's close.
 *
 * ## ⚠️ DELIBERATELY AN `OR`, AND DELIBERATELY NOT ROOT-ANCHORED
 *
 * The tempting stricter form is `basename startsWith CONFIG_DIR_PREFIX` **AND**
 * `dirname === resolveHarnessConfigDirRoot(...)`. Reject it: the parent's dir was
 * created under the PARENT's resolved root, and the child process may resolve a
 * different one (`TMPDIR` differs, or `ACPX_HARNESS_CONFIG_DIR_ROOT` was set for
 * one and not the other — `harness-config-dir-root.ts`). An `AND` that mismatches
 * **fails open, straight back into this bug**.
 *
 * The asymmetry that settles it: **a wrongly-REFUSED box dir costs a fallback to
 * `~/.pi/agent` — degraded, visible, and escape-hatched by
 * `ACPX_PI_BOX_AGENT_DIR`. A wrongly-ACCEPTED one costs a transcript.**
 *
 * Both legs read this module's own constants, so a rename of the directory scheme
 * cannot leave the detector behind — and there is exactly ONE spelling of the
 * rule, shared with the spawn-env scrub in `auth-env.ts`, because two spellings
 * is how the writer and the scrubber come to disagree.
 */
export function isAcpxPerSessionConfigDir(candidate: string | undefined): boolean {
  const trimmed = candidate?.trim();
  if (!trimmed) {
    return false;
  }
  return basename(trimmed).startsWith(CONFIG_DIR_PREFIX) || existsSync(join(trimmed, HOLDERS_DIR));
}

/**
 * The BOX's pi agent dir — never a per-session one, however we were spawned
 * (brick://cb214e48, which is also the RULING on brick://195f1637).
 *
 * ## ⚠️ THIS IS WHY THE "READ BEFORE THE RE-POINT" ORDERING QUESTION IS GONE
 *
 * 195f1637 asked whether reading `resolvePiSessionDir(input.env, …)` *before*
 * `input.env.PI_CODING_AGENT_DIR = dir` was deliberate. It was, and the instinct
 * was sound — but the premise underneath it was false. **The ordering was right;
 * the SOURCE it read was wrong.** Once the box dir no longer comes from the
 * variable that is about to be overwritten, "before or after the re-point" stops
 * being a correctness question at all, which is strictly better than getting the
 * ordering right and leaving a landmine for whoever moves a line.
 *
 * Precedence, stated rather than inferred:
 *
 *   1. `ACPX_PI_BOX_AGENT_DIR` — the explicit, unambiguous escape hatch. Present
 *      for exactly one shape of box: one whose pi agent dir genuinely lives
 *      somewhere else *and* whose name happens to trip the refusal below. It
 *      costs one `env` read and removes the only case in which the refusal could
 *      take something away from an operator.
 *   2. `PI_CODING_AGENT_DIR`, **unless** it names an acpx per-session dir
 *      ({@link isAcpxPerSessionConfigDir}) — a box that legitimately relocates
 *      pi's agent dir must keep working.
 *   3. `~/.pi/agent` — pi's own documented default, read from its `getAgentDir()`.
 *
 * ⚠️ No `rootDir` parameter, on purpose: the refusal is name-based precisely so it
 * cannot depend on which root THIS process resolves (see the predicate).
 */
function resolveBoxPiAgentDir(env: NodeJS.ProcessEnv): string {
  const explicit = env[PI_BOX_AGENT_DIR_ENV]?.trim();
  if (explicit) {
    return explicit;
  }
  const inherited = env.PI_CODING_AGENT_DIR?.trim();
  if (inherited && !isAcpxPerSessionConfigDir(inherited)) {
    return inherited;
  }
  return join(env.HOME?.trim() || homedir(), ".pi", "agent");
}

/** What a release decided, so "nothing happened" is never silent. */
export interface HarnessConfigDirReleaseResult {
  /** True when this was the TERMINAL close and the directory was removed. */
  removed: boolean;
  /** Holders still registered after this one let go. */
  remainingHolders: number;
  /** True when the holder set could not be read, so no removal was attempted. */
  notMeasured: boolean;
  /** Holders dropped because their owning process is gone (brick c9b2520f). */
  droppedStaleHolders: number;
  /**
   * Whether the STALE check ran at all. ⚠️ `false` means `/proc` was not
   * enumerable, so no holder was judged — distinct from "every holder was live",
   * which produces the same `droppedStaleHolders: 0`.
   */
  staleCheckMeasured?: boolean;
}

/**
 * Claim a config dir for one client, returning the holder id it must release.
 *
 * The id carries the PID so a stale holder is diagnosable rather than anonymous,
 * plus a random suffix because ONE process can hold the same directory twice —
 * which is exactly the two-client case this brick is about.
 */
function registerConfigDirHolder(dir: string): string {
  const holderId = `${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    mkdirSync(join(dir, HOLDERS_DIR), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, HOLDERS_DIR, holderId), `${new Date().toISOString()}\n`, {
      mode: 0o600,
    });
  } catch {
    // A directory we cannot mark is one we must never remove on close; the
    // release below reports `notMeasured` and leaves it to the orphan sweep.
  }
  return holderId;
}

/**
 * Release ONE client's claim, and remove the directory only if it was the LAST.
 *
 * ## ⚠️ THE DEFECT THIS FIXES: CLOSE WAS NOT THE OWNER'S TO PERFORM
 *
 * Two `AcpClient`s of one session compute the SAME directory —
 * `resolveConfigDirId()` returns the record id when it is present, by design, so
 * repeated spawns reuse one directory instead of accumulating one per resume.
 * But `close()` on EITHER client did an unconditional recursive `rmSync`. A
 * transient client closing therefore deleted the primer and model pin out from
 * under the client still serving a turn. **Removal belongs to the session's
 * TERMINAL close, not to whichever client happens to finish first.**
 *
 * ## Why a filesystem refcount and not an in-process one
 *
 * The two clients are not necessarily in one process — a queue owner and a CLI
 * invocation are separate processes reaching the same session. An in-memory
 * counter would be blind to exactly the case that matters.
 *
 * ⚠️ AND IT IS HONEST ABOUT ITS RACE. Between the last holder's removal and the
 * `rmSync`, a new client could claim the directory and lose it. The window is
 * two syscalls wide and the loser re-creates on its next spawn; the alternative
 * — a lock — buys less than it costs here. What is NOT left to chance is the
 * unreadable case: a holder set that cannot be read removes NOTHING and says so.
 */
export function releaseHarnessConfigDir(
  dir: string | undefined,
  holderId: string | undefined,
  /** The pid census. Injectable so a test can supply an UNMEASURABLE one; the
   *  default is a real `/proc` enumeration, with no environ reads. */
  pidScan: LivePidScan | undefined = scanLivePids(),
): HarnessConfigDirReleaseResult {
  if (!dir || !basename(dir).startsWith(CONFIG_DIR_PREFIX)) {
    return { removed: false, remainingHolders: 0, notMeasured: true, droppedStaleHolders: 0 };
  }
  const holders = join(dir, HOLDERS_DIR);
  if (holderId) {
    try {
      rmSync(join(holders, holderId), { force: true });
    } catch {
      // Already gone; the count below is what decides, not this.
    }
  }
  let remaining: string[];
  try {
    remaining = readdirSync(holders);
  } catch {
    // ⚠️ NOT "zero holders". An unreadable holder set is a NON-MEASUREMENT, and
    // treating it as empty would restore precisely the unconditional delete this
    // function exists to end. The orphan sweep collects it later.
    return { removed: false, remainingHolders: 0, notMeasured: true, droppedStaleHolders: 0 };
  }

  const stale = dropStaleHolders(holders, remaining, pidScan);
  if (stale.remaining.length > 0) {
    return {
      removed: false,
      remainingHolders: stale.remaining.length,
      notMeasured: false,
      droppedStaleHolders: stale.dropped,
      staleCheckMeasured: stale.measured,
    };
  }
  removeHarnessConfigDir(dir);
  return {
    removed: true,
    remainingHolders: 0,
    notMeasured: false,
    droppedStaleHolders: stale.dropped,
    staleCheckMeasured: stale.measured,
  };
}

/**
 * Drop holders whose OWNING PROCESS IS GONE, so one abandoned claim cannot pin a
 * directory forever (brick c9b2520f).
 *
 * ## The defect
 *
 * A clean drained close left holder `346359-953c2e22` behind with `/proc/346359`
 * gone. `releaseHarnessConfigDir` only ever removed the CALLER's own marker and
 * then counted, so the set could never empty and the close path could never
 * remove that directory. Nothing else collects it either: the orphan sweep is
 * **holder-blind by design** and, measured, nothing on staging invokes it — so
 * the leak is monotonic in sessions.
 *
 * ## ⚠️ WHY PID REUSE CANNOT HURT HERE — THE ARGUMENT, NOT THE CONCLUSION
 *
 * A pid can be recycled by an unrelated process, so this check can be wrong. It
 * can only be wrong in ONE direction, and it is the safe one:
 *
 *   - a recycled pid makes a DEAD holder look ALIVE ⇒ the directory is
 *     **RETAINED**. That is a leak — today's failure, made rarer.
 *   - the reverse would require a LIVE holder's pid to be absent from `/proc`,
 *     which cannot happen, **because each client registers its OWN holder**
 *     (`registerConfigDirHolder` writes `${process.pid}-${uuid8}`). A holder's
 *     pid being gone therefore means the client that made that claim is gone,
 *     and a gone client holds nothing.
 *
 * **So do not "fix" the race.** Tightening it can only trade a rare leak for a
 * deletion, which is the wrong direction on this path.
 *
 * ## ⚠️ AND IT IS GATED ON THE PID POPULATION, NOT THE FULL ONE
 *
 * `pidScanIsMeasured` — not `scanIsMeasured`. The question here is "is pid N
 * alive?", which `/proc` enumeration answers; `scanIsMeasured` additionally
 * requires readable ENVIRONMENTS, which govern a different question. Gating on
 * the wider control would make this inert on any box where environments are
 * unreadable: the fix would ship, drop nothing, and say nothing.
 *
 * An unmeasurable scan drops NOTHING and the directory is RETAINED — never the
 * other way round, because "this pid does not exist" and "I cannot tell" are the
 * same observation, and acting on the second is how an unconditional delete
 * returns.
 */
function dropStaleHolders(
  holdersDir: string,
  holderIds: readonly string[],
  pidScan: LivePidScan | undefined,
): { remaining: string[]; dropped: number; measured: boolean } {
  if (!pidScanIsMeasured(pidScan)) {
    return { remaining: [...holderIds], dropped: 0, measured: false };
  }
  const remaining: string[] = [];
  let dropped = 0;
  for (const holderId of holderIds) {
    const pid = holderPid(holderId);
    // An id whose pid cannot be parsed is NOT ours to judge — retained, for the
    // same reason the sweep retains an id it does not recognise.
    if (pid === undefined || pidObservedLive(pidScan, pid)) {
      remaining.push(holderId);
      continue;
    }
    try {
      rmSync(join(holdersDir, holderId), { force: true });
      dropped += 1;
    } catch {
      remaining.push(holderId); // could not drop it, so it still counts
    }
  }
  return { remaining, dropped, measured: true };
}

/** The pid a holder id carries. `${pid}-${uuid8}`, written by
 *  {@link registerConfigDirHolder} — the reason that id shape is not cosmetic. */
function holderPid(holderId: string): number | undefined {
  const match = /^(\d+)-/.exec(holderId);
  if (!match) {
    return undefined;
  }
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Remove a config dir UNCONDITIONALLY, ignoring holders.
 *
 * Called from {@link releaseHarnessConfigDir} once the holder set has emptied —
 * i.e. this is the terminal step of the close path, not a standalone one.
 */
export function removeHarnessConfigDir(dir: string | undefined): void {
  if (!dir) {
    return;
  }
  // Only ever remove a directory this module could have created. A caller that
  // passed something else would otherwise get an arbitrary recursive delete.
  if (!basename(dir).startsWith(CONFIG_DIR_PREFIX)) {
    return;
  }
  if (!rescueStrandedPiTranscripts(dir)) {
    return; // refused — a transcript here has no copy anywhere else. Never silent.
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A failure here just leaves the directory in place — there is no later
    // sweep to catch it (removed 2026-09-30, brick d1e12500; see the
    // anti-rebuild comment on `handlePrompt` in `cli/command-handlers.ts`).
  }
}

/**
 * Get a stranded pi transcript OUT of a config dir before that dir is destroyed
 * (brick://cb214e48 §5.3) — the step that turns "cannot resume" back into "lost".
 *
 * ## The hazard, and why the holder refcount does not cover it
 *
 * Before R1, a pi child of a pi parent wrote its ONLY JSONL into the PARENT's
 * per-session dir. At the parent's terminal close, `releaseHarnessConfigDir` →
 * {@link removeHarnessConfigDir} removes that directory recursively — so the
 * parent's close was an unguarded `rm -rf` over four other sessions' transcripts.
 *
 * ⚠️ **THE REFCOUNT CANNOT SEE THE CLAIM.** A child registers as a holder of its
 * OWN dir, never of the parent's; and the `/proc` ownership scan cannot see it
 * either, because the child's reference travels on `PI_CODING_AGENT_SESSION_DIR`,
 * which is deliberately NOT an ownership marker (`process-population.ts`, which
 * argues in advance against widening it). Adding the variable there would be inert
 * anyway — it names a `sessions/--<cwd>--/` SUBdirectory, which can never equal a
 * config-dir candidate.
 *
 * ## What it does, and the two rules that keep it safe
 *
 *  - **COPY into the box store, never move**, at the exact slug the file already
 *    sits under — `<boxAgentDir>/sessions/<same slug>/<same filename>`. No header
 *    parsing, no heuristics, no re-derivation of the cwd.
 *  - **⚠️ NEVER OVERWRITE. THE DESTINATION IS AUTHORITATIVE, full stop.** Both
 *    manually-recovered Wave 8 children have a LIVE, LARGER file at the destination
 *    and a STALE, FROZEN one in `/tmp` — two divergent files carrying the same pi
 *    session id. Overwriting would roll the session back in time, which is exactly
 *    the failure `subscription-transcript.ts` was rewritten to prevent. Do NOT port
 *    that module's freshest-wins logic here.
 *
 * Returns `false` — and the caller then REFUSES to remove — only when a transcript
 * exists here, has no copy at the destination, and could not be copied. A leaked
 * directory loses nothing; a silent removal loses a session's only history.
 *
 * ⚠️ **THIS IS A MIGRATION SHIM WITH A NATURAL END OF LIFE.** After R1 + R2 no
 * newly-created config dir can ever contain a `sessions/**` JSONL, so this walks an
 * empty path forever and can be deleted once no legacy `acpx-pi-*` dirs remain on
 * any box. It is written to be cheap in that case: one `readdirSync` that throws
 * ENOENT and returns immediately.
 */
function rescueStrandedPiTranscripts(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const stranded = findStrandedPiTranscripts(dir);
  if (stranded.length === 0) {
    return true; // the overwhelmingly common case, and the only one after R1+R2
  }
  const boxAgentDir = resolveBoxPiAgentDir(env);
  const rescued: string[] = [];
  const unrescuable: string[] = [];
  const kept: string[] = [];
  for (const file of stranded) {
    const destination = join(boxAgentDir, "sessions", file.slug, file.name);
    if (existsSync(destination)) {
      // The destination is authoritative — see the header. Not a failure, but NOT
      // SILENT either: the conception's rule is "do nothing AND SAY SO". A skip that
      // logged nothing is indistinguishable from a rescue that never ran, and this
      // branch is exactly where a divergent pair lives (a LIVE file here, a STALE
      // one in the dir about to be deleted), so the reader needs to be told which
      // copy was kept and which one is going.
      kept.push(`${destination} (kept; discarding ${file.path})`);
      continue;
    }
    try {
      mkdirSync(join(boxAgentDir, "sessions", file.slug), { recursive: true });
      copyFileSync(file.path, destination, constants.COPYFILE_EXCL);
      rescued.push(destination);
    } catch {
      unrescuable.push(file.path);
    }
  }
  reportRescueOutcome(dir, join(boxAgentDir, "sessions"), { rescued, kept, unrescuable });
  return unrescuable.length === 0;
}

/**
 * Say what the rescue did — for ALL THREE outcomes, including the SKIP.
 *
 * ⚠️ THE SKIP LINE IS NOT COSMETIC (brick://cb214e48 F1). "Do nothing" performed
 * silently is indistinguishable from a rescue that never ran, and the skip branch is
 * exactly where a DIVERGENT PAIR lives: a live file at the destination and a stale
 * one in the directory about to be deleted. A reader who is not told which copy was
 * kept cannot tell a correct skip from a lost transcript. The conception's rule for
 * this branch is "do nothing AND SAY SO", and acceptance §6.5 requires one stderr
 * line naming which.
 */
function reportRescueOutcome(
  dir: string,
  boxSessionsDir: string,
  outcome: { rescued: string[]; kept: string[]; unrescuable: string[] },
): void {
  if (outcome.rescued.length > 0) {
    process.stderr.write(
      `[acpx] rescued ${outcome.rescued.length} stranded pi transcript(s) from ${dir} into ` +
        `${boxSessionsDir} before removing it (brick cb214e48): ${outcome.rescued.join(", ")}\n`,
    );
  }
  if (outcome.kept.length > 0) {
    process.stderr.write(
      `[acpx] kept ${outcome.kept.length} existing pi transcript(s) in the box store rather than ` +
        `overwriting from ${dir} — the destination is authoritative (brick cb214e48): ` +
        `${outcome.kept.join(", ")}\n`,
    );
  }
  if (outcome.unrescuable.length > 0) {
    process.stderr.write(
      `[acpx] REFUSING to remove ${dir}: it holds pi transcript(s) that could not be copied to ` +
        `${boxSessionsDir} and exist nowhere else: ${outcome.unrescuable.join(", ")}\n`,
    );
  }
}

/** What a resume-time rescue actually did, so the caller can log a fact rather
 *  than a hope. */
export interface StrandedPiTranscriptRescue {
  copiedFrom: string;
  copiedTo: string;
}

/**
 * ONE bounded look for a pi transcript stranded in an ancestor's config dir, run
 * only on an already-failing pi resume (brick://cb214e48 §5.2).
 *
 * ## ⚠️ WHY IT SCANS BY SHAPE AND NOT FROM THE RECORD
 *
 * The obvious fix — "look in the record's own `harness_config_dir` too" — CANNOT
 * WORK, and measuring that is what produced this design. On the wedged child,
 * `acpx.harness_config_dir` reads `/tmp/acpx-pi-01a0875c-b724-…`: the child's OWN
 * dir. The transcript is under the **parent's** dir, and NOTHING on the child's
 * record names the parent's config dir at all.
 *
 * ## What makes it safe rather than a sweep
 *
 *  - **One glob, one exact subdirectory, one exact filename suffix.** pi puts the
 *    session id in the filename (`<ISO>_<pi-session-id>.jsonl`), so the match is
 *    `*_<acpSessionId>.jsonl` — no header parsing and no heuristics. Both the slug
 *    and the root come from the SAME two functions that put the file there
 *    ({@link jsonlSessionDirectoryName}, `resolveHarnessConfigDirRoot`).
 *  - **It runs only when the box store holds nothing for this session.** A live
 *    destination file short-circuits before any scan.
 *  - **Copy, never move.** A move would destroy the only copy if the retry fails.
 *  - **Never overwrite.** Same rule and same reason as
 *    {@link rescueStrandedPiTranscripts}: the destination is authoritative. Enforced
 *    by `COPYFILE_EXCL` — the syscall, not a check that could race.
 *
 * It reads other sessions' directories and it races the orphan sweep. Both are
 * benign — it is a read plus a copy, and a file the sweep removed first simply
 * is not found.
 *
 * `undefined` means "nothing to retry with", which includes the ordinary case of a
 * session that genuinely has no transcript anywhere.
 */
export function rescueStrandedPiTranscriptForResume(params: {
  cwd: string | undefined;
  acpSessionId: string;
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
}): StrandedPiTranscriptRescue | undefined {
  const target = resolveRescueTarget(params.cwd, params.acpSessionId);
  if (!target) {
    return undefined;
  }
  const { slug, suffix } = target;
  const env = params.env ?? process.env;
  const destinationDir = join(resolveBoxPiAgentDir(env), "sessions", slug);
  if (findFileWithSuffix(destinationDir, suffix)) {
    return undefined; // the box store already has it — nothing was ever stranded
  }
  const root = resolveHarnessConfigDirRoot(params.rootDir, env);
  for (const candidate of piConfigDirsUnder(root)) {
    const sourceDir = join(root, candidate, "sessions", slug);
    const name = findFileWithSuffix(sourceDir, suffix);
    if (!name) {
      continue;
    }
    if (!copyIntoBoxStore(join(sourceDir, name), destinationDir, name)) {
      return undefined; // could not place it; the caller reports the truthful miss
    }
    return { copiedFrom: join(sourceDir, name), copiedTo: join(destinationDir, name) };
  }
  return undefined;
}

/**
 * The box store directory pi uses for sessions started in `cwd`
 * (`<boxAgentDir>/sessions/--<cwd>--/`) — the same placement `resolvePiSessionDir` points a spawn at.
 */
export function piBoxSessionDirFor(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveBoxPiAgentDir(env), "sessions", jsonlSessionDirectoryName(cwd.trim()));
}

/**
 * Where the JSONL of pi session `acpSessionId`, started in `cwd`, is on this box: the box store
 * first, then the stranded per-session dirs — the same search `rescueStrandedPiTranscriptForResume`
 * makes (brick 45917618 §5.5 D7: a cross-cwd copy stages it beside the copy). `undefined` = nowhere.
 */
export function locatePiSessionTranscript(params: {
  cwd: string;
  acpSessionId: string;
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
}): { path: string; name: string } | undefined {
  const target = resolveRescueTarget(params.cwd, params.acpSessionId);
  if (!target) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const boxDir = join(resolveBoxPiAgentDir(env), "sessions", target.slug);
  const inBox = findFileWithSuffix(boxDir, target.suffix);
  if (inBox) {
    return { path: join(boxDir, inBox), name: inBox };
  }
  const root = resolveHarnessConfigDirRoot(params.rootDir, env);
  for (const candidate of piConfigDirsUnder(root)) {
    const sourceDir = join(root, candidate, "sessions", target.slug);
    const name = findFileWithSuffix(sourceDir, target.suffix);
    if (name) {
      return { path: join(sourceDir, name), name };
    }
  }
  return undefined;
}

type PiSourceIdentity = Pick<SessionRecord, "agentCommand" | "cwd" | "acpSessionId">;

/** A pi session's JSONL in the BOX STORE and its size as THIS process sees it; `undefined` when absent. */
function piTranscriptSize(
  record: PiSourceIdentity,
  env: NodeJS.ProcessEnv,
): { path: string; size: number } | undefined {
  const path = boxPiTranscriptPath(record, env);
  if (!path) {
    return undefined;
  }
  try {
    return { path, size: statSync(path).size };
  } catch {
    return undefined;
  }
}

/**
 * ⚠️ THE BOX STORE ONLY (F-W1-1), never `locatePiSessionTranscript`'s stranded `/tmp/acpx-pi-*` fallback: the
 * fork's pi-acp reads `PI_CODING_AGENT_SESSION_DIR`, which is the box store, so a full stranded copy must not
 * vouch for a short box file. Row: `test/pi-fork-source-watermark.test.ts` "F-W1-1".
 */
function boxPiTranscriptPath(record: PiSourceIdentity, env: NodeJS.ProcessEnv): string | undefined {
  if (harnessIdForAgentCommand(record.agentCommand) !== "pi") {
    return undefined;
  }
  const target = resolveRescueTarget(record.cwd, record.acpSessionId ?? "");
  if (!target) {
    return undefined;
  }
  const dir = join(resolveBoxPiAgentDir(env), "sessions", target.slug);
  const name = findFileWithSuffix(dir, target.suffix);
  return name ? join(dir, name) : undefined;
}

/**
 * P1 (brick e9f71106, ruling row (c)) — at the end of a COMPLETED turn, record how long this Pi session's JSONL
 * is (`acpx.pi_transcript_bytes`), as the owner that just wrote it sees it. Best-effort: a transcript acpx
 * cannot find stamps nothing, and a fork of the session then runs with no floor, as before P1.
 */
export function stampPiTranscriptWatermark(
  record: SessionRecord,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const found = piTranscriptSize(record, env);
  if (found !== undefined) {
    (record.acpx ??= {}).pi_transcript_bytes = found.size;
  }
}

/**
 * P1 (brick e9f71106, ruling row (c)) — refuse a fork whose Pi source reads SHORTER here than its owner
 * recorded (`PiForkSourceShortReadError`, `PI_FORK_SOURCE_SHORT_READ`). Called in the fork's own process just
 * before `session/fork`: pi-acp is spawned in this same pod and reads the same file through the same NFS
 * client, so what passes here is at least what pi-acp will read.
 *
 * ⚠️ NO WATERMARK ⇒ NO CHECK, BY DESIGN. Every record written before this acpx has none, and such a fork must
 * run exactly as it did (the sub-HoD's condition; row in `test/pi-fork-source-watermark.test.ts`). Do not
 * "harden" this into refusing a source without a watermark: that would refuse every older Pi session's fork.
 */
export function assertPiForkSourceComplete(
  source: PiSourceIdentity & Pick<SessionRecord, "acpxRecordId" | "acpx">,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const recordedBytes = source.acpx?.pi_transcript_bytes;
  if (harnessIdForAgentCommand(source.agentCommand) !== "pi" || recordedBytes === undefined) {
    return;
  }
  const found = piTranscriptSize(source, env) ?? { path: undefined, size: 0 };
  if (found.size < recordedBytes) {
    throw new PiForkSourceShortReadError({
      sessionId: source.acpxRecordId,
      path: found.path,
      recordedBytes,
      fileBytes: found.size,
    });
  }
}

/**
 * Copy one transcript into the box store, REFUSING to overwrite.
 *
 * ⚠️ `COPYFILE_EXCL` IS THE GUARANTEE, NOT AN `existsSync` CHECK. The two Wave 8
 * children each have a LIVE file at the destination and a STALE one in `/tmp`; a
 * check-then-copy could lose that race and roll a session back in time, so the
 * refusal is the syscall's.
 */
function copyIntoBoxStore(source: string, destinationDir: string, name: string): boolean {
  try {
    mkdirSync(destinationDir, { recursive: true });
    copyFileSync(source, join(destinationDir, name), constants.COPYFILE_EXCL);
    return true;
  } catch {
    return false;
  }
}

/** Every `acpx-pi-*` directory directly under `root` — the only shape that can hold
 *  a stranded pi transcript, named from this module's own prefix constant. */
function piConfigDirsUnder(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${CONFIG_DIR_PREFIX}pi-`))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The cwd slug and the exact filename suffix a rescue must match, or `undefined`
 * when either input is missing.
 *
 * ⚠️ The suffix is `_<pi session id>.jsonl` — pi names its file
 * `<ISO>_<pi-session-id>.jsonl`, so an EXACT suffix is a complete identification
 * with no header parsing. The leading `_` is load-bearing: without it a session id
 * that happens to be a suffix of another would match its neighbour.
 */
function resolveRescueTarget(
  cwd: string | undefined,
  acpSessionId: string,
): { slug: string; suffix: string } | undefined {
  const trimmedCwd = cwd?.trim();
  const sessionId = acpSessionId.trim();
  if (!trimmedCwd || !sessionId) {
    return undefined;
  }
  return { slug: jsonlSessionDirectoryName(trimmedCwd), suffix: `_${sessionId}.jsonl` };
}

/** The one entry in `dir` whose name ends with `suffix`, or `undefined`. */
function findFileWithSuffix(dir: string, suffix: string): string | undefined {
  try {
    return readdirSync(dir).find((name) => name.endsWith(suffix));
  } catch {
    return undefined;
  }
}

/** One stranded JSONL: where it is, and the cwd-slug directory it sits under —
 *  which is also the slug it must be copied to. */
interface StrandedPiTranscript {
  path: string;
  slug: string;
  name: string;
}

/** `<dir>/sessions/<slug>/*.jsonl`. Exactly one level of slug directory, because
 *  that is the only shape `resolvePiSessionDir` can produce — a deeper walk would
 *  be inventing a case and would give the copy nowhere sound to aim. */
function findStrandedPiTranscripts(dir: string): StrandedPiTranscript[] {
  const sessionsRoot = join(dir, "sessions");
  let slugs: string[];
  try {
    slugs = readdirSync(sessionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return []; // no `sessions/` at all — every dir created after R1+R2
  }
  const found: StrandedPiTranscript[] = [];
  for (const slug of slugs) {
    let names: string[];
    try {
      names = readdirSync(join(sessionsRoot, slug));
    } catch {
      continue;
    }
    for (const name of names.filter((entry) => entry.endsWith(".jsonl"))) {
      found.push({ path: join(sessionsRoot, slug, name), slug, name });
    }
  }
  return found;
}

/** Verbose breadcrumb for a written config dir. Never prints a file's CONTENT —
 *  the primer can be long and the dir path is the useful handle for evidence. */
export function reportHarnessConfigDir(
  plan: HarnessConfigDirPlan | undefined,
  verbose: boolean | undefined,
): void {
  if (!plan || !verbose) {
    return;
  }
  process.stderr.write(
    `[acpx] ${plan.harness} config dir ${plan.dir} (${plan.envNames.join(", ")}); ` +
      `wrote ${plan.files.length} file(s)\n`,
  );
}

/** What was written, so a caller can log or evidence it without re-deriving. */
/** One pi extension acpx copied into a session's config dir, and where it came from. */
export interface SeededPiExtension {
  /** The file or directory in the BOX-level pi extensions dir — or, for an
   *  acpx built-in, a non-path description of where the code lives. */
  source: string;
  /** The copy under this spawn's provisioned `extensions/` — what pi actually reads. */
  target: string;
}

export interface HarnessConfigDirPlan {
  harness: HarnessId;
  dir: string;
  /**
   * The BOX-store session directory this spawn handed pi, i.e. the value of
   * `PI_CODING_AGENT_SESSION_DIR` (brick://cb214e48). `undefined` when the spawn
   * declined to set one — no cwd, or the directory could not be created.
   *
   * ⚠️ THE DIRECTORY, NOT THE FILE. acpx never learns the filename: pi mints
   * `<ISO>_<pi-session-id>.jsonl` and only pi's own store ever sees it. A recorded
   * directory is a fact acpx owns; a recorded file path would be a guess that goes
   * stale on every fork.
   */
  sessionDir?: string;
  /** Env var names set on the adapter spawn — the RS-13 subject. */
  envNames: string[];
  /** Absolute paths written, for evidence. Never contains a credential. */
  files: string[];
  /**
   * Every pi extension this spawn COPIED, target ← source (brick 074a1bd9).
   *
   * ⚠️ THE PAIR, NOT THE TARGET ALONE — the source is the entire point. When pi
   * refuses to start on an extension it cannot load, it names the path it read,
   * which is the acpx-provisioned copy under a generated directory: a path the
   * operator has never seen, cannot edit usefully, and which vanishes at close.
   * Only the SOURCE tells them which file in their own box dir to fix. Recording
   * targets alone would let acpx detect the failure and still be unable to say
   * anything actionable about it.
   *
   * Absent for every harness but pi, and empty when the seed is off or the box
   * has no extensions.
   */
  piExtensions?: SeededPiExtension[];
  /** This client's claim on the directory — hand it back to
   *  {@link releaseHarnessConfigDir} at close. */
  holderId?: string;
}

export interface HarnessConfigDirInput {
  /** The adapter spawn env, mutated in place. */
  env: NodeJS.ProcessEnv;
  agentCommand: string | undefined;
  /** Namespaces the directory. Any stable per-session string. */
  sessionId: string;
  /** The rendered OS primer (`agents.md` + the brick block). */
  primer?: string;
  /** The model to pin at creation. */
  model?: string;
  /**
   * An arbitrary OpenRouter slug to PROVISION into the harness's catalogue so it
   * becomes selectable. Without this the harness rejects it locally, before any
   * network call (I1 R6, I2 R5).
   */
  provisionModelId?: string;
  /** Overrides the resolved root (`ACPX_HARNESS_CONFIG_DIR_ROOT`, else `tmpdir()`);
   *  tests use it to keep the directory inside a fixture. */
  rootDir?: string;
  /** The session's working directory — pi namespaces its session store by it
   *  (brick ac86eb34). Absent ⇒ pi's session dir is left alone. */
  cwd?: string;
  /** P1 (F-W1-2): the pi session id this spawn resumes; its existing transcript must be appendable. */
  piResumeSessionId?: string;
  /** Overrides the box `providers.json` that pi's `auth.json` points at (default
   *  `boxProvidersPath()`); tests use it to keep the file inside a fixture. */
  providersPath?: string;
}

/**
 * Create the per-session config dir for a `config-file`-primer harness and point
 * the adapter at it. Returns `undefined` — writing nothing and setting nothing —
 * for every other harness, and for an agent command the descriptor cannot
 * classify.
 *
 * Fail-open, like `resolveSessionPrimer`: a filesystem error warns on stderr and
 * returns `undefined` rather than blocking session creation. A session with no
 * primer is degraded; a session that cannot be created is broken.
 */
export function applyHarnessConfigDir(
  input: HarnessConfigDirInput,
): HarnessConfigDirPlan | undefined {
  const harness = harnessIdForAgentCommand(input.agentCommand);
  if (harness === undefined) {
    return undefined;
  }
  // THE GATE. Only a harness whose primer channel IS a config file gets one.
  if (HARNESS_FACTS[harness].primerChannel !== "config-file") {
    return undefined;
  }
  // ⚠️ REFUSE A BLANK ID — NEVER SUBSTITUTE A CONSTANT FOR IT (F-8, brick 161294ce).
  //
  // This shipped as `sessionId: record?.trim() || "session"` at the call site, and
  // on the real `sessions new` path the record id is EMPTY at adapter-spawn time
  // (`creationSessionContext` sets `acpxRecordId: ""` because the CLI record id IS
  // the adapter's own session/new id, so it cannot exist before the spawn that
  // produces it). The literal therefore fired on EVERY create: two distinct
  // sessions were handed the SAME `/tmp/acpx-<harness>-session`, and the directory
  // written at CREATE was not the one a RESUMED adapter read.
  //
  // A fallback that silently de-isolates is worse than an error, so there is no
  // fallback here at all. The caller mints a unique id; if a future one ever
  // passes blank again, this refuses loudly instead of quietly sharing a dir.
  if (!input.sessionId.trim()) {
    process.stderr.write(
      `[acpx] refusing to create a ${harness} config dir with a blank session id — ` +
        `a shared directory would de-isolate concurrent sessions. No primer/model pin applied.\n`,
    );
    return undefined;
  }
  // ⚠️ FAIL CLOSED ON THE BOX STORE, FIRST, OUTSIDE THE FAIL-OPEN `try` BELOW (P1, brick e9f71106, ruling
  // row (a)). Resolved before the per-session dir exists, so a refusal leaves nothing under
  // `/tmp/acpx-pi-<id>` and the env untouched; it throws `PiSessionStoreUnwritableError` and the spawn
  // never happens. The catch below must NOT swallow it — returning `undefined` there would spawn pi with
  // no session dir at all. Rows: `test/pi-session-store-fail-closed.test.ts`.
  const boxAgentDir = resolveBoxPiAgentDir(input.env);
  const sessionDir = resolvePiSessionDir(boxAgentDir, input.cwd, input.piResumeSessionId);
  try {
    // Same resolver the SWEEP uses, so the writer and its reaper cannot disagree
    // about where the directory is (`harness-config-dir-root.ts`).
    const root = resolveHarnessConfigDirRoot(input.rootDir);
    const dir = join(root, configDirName(harness, input.sessionId.trim()));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // ⚠️ REGISTER THIS HOLDER BEFORE WRITING ANYTHING. Between mkdir and the
    // marker there is a window in which another client's close would see no
    // holders and remove the directory underneath this one. Narrowing it to two
    // syscalls is what makes the refcount worth having.
    const holderId = registerConfigDirHolder(dir);
    const plan = writePiConfigDir(dir, input, boxAgentDir, sessionDir);
    return { ...plan, holderId };
  } catch (error) {
    process.stderr.write(
      `[acpx] could not create the ${harness} config dir; continuing without primer/model pin: ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return undefined;
  }
}

/**
 * Pi (I2 R9).
 *
 * Through acpx/pi-acp only the `PI_CODING_AGENT_DIR` paths survive: pi-acp
 * passes no system-prompt flag and offers no ACP channel for one, so
 * `--append-system-prompt` is unreachable from here however well it works
 * natively.
 *
 * ⚠️ **CORRECTION (brick://cb214e48). THIS COMMENT USED TO SAY THE OPPOSITE, AND
 * IT SENDS THE NEXT READER TO THE WRONG DIRECTORY.** It read: *"KNOWN
 * UN-ISOLATABLE LEAK — `pi-acp` writes its session map to a hardcoded
 * `~/.pi/pi-acp/session-map.json`, ignoring `PI_CODING_AGENT_DIR` entirely."*
 * Measured on the deployed nativai fork (`pi-acp` `73f2e39`,
 * `src/acp/paths.ts:14-22`): the map resolves `PI_ACP_DIR` →
 * `$PI_CODING_AGENT_DIR/pi-acp` → `~/.pi/pi-acp`, and on acpx **the middle branch
 * always wins** — so the map is FULLY isolated, inside the per-session dir.
 *
 * That isolation is not free, and it is half of why a cold respawn misses: the
 * per-session dir is new, so its session map is EMPTY, and pi-acp falls through to
 * scanning `PI_CODING_AGENT_SESSION_DIR` for the JSONL. Which is precisely why
 * that variable must name the BOX store — see {@link resolveBoxPiAgentDir}.
 */
function writePiConfigDir(
  dir: string,
  input: HarnessConfigDirInput,
  boxAgentDir: string,
  sessionDir: string | undefined,
): HarnessConfigDirPlan {
  const files: string[] = [];
  // brick://cb214e48 — ONE derivation, resolved once, threaded into both consumers
  // (the catalogue read and the session store) so the writer and the detector
  // cannot drift. See {@link resolveBoxPiAgentDir} for why this replaced reading
  // `env.PI_CODING_AGENT_DIR` at each site. P1 moved the resolution up into
  // `applyHarnessConfigDir` (the store is probed before this dir exists); it is still
  // resolved ONCE, before the re-point of `PI_CODING_AGENT_DIR` below.
  if (input.primer) {
    // I2 R9 measured this end-to-end: the marker was in turn 1's request body
    // AND survived a SIGKILL of both pi and pi-acp followed by a resume.
    const appendSystemPath = join(dir, "APPEND_SYSTEM.md");
    writeFileSync(appendSystemPath, input.primer, { mode: 0o600 });
    files.push(appendSystemPath);
  }
  // ⚠️ WRITING `models-store.json` HERE IS SAFE, AND THE COMMENT THAT STOOD HERE
  // SAYING OTHERWISE WAS WRONG. It read: *"What is NOT established is whether a
  // file in `PI_CODING_AGENT_DIR` merges with or REPLACES the bundled catalogue…
  // if the semantics are REPLACE, writing one entry here silently removes the
  // other ~370 models from every Pi session."* Measured 2026-09-04 against pi
  // 0.84.4 (brick ef5999ca, B5): **it MERGES, by id.**
  //
  //   `mergeModels(baseline, dynamic)` — `dist/core/remote-catalog-provider.js:7-16`
  //   — walks the stored entry and REPLACES a same-id model or APPENDS a new one.
  //   Planting a one-entry file took the offered catalogue from 333 models to
  //   **334**, with the planted slug offered, a pre-existing slug still offered,
  //   and 333 again after restore.
  //
  // ⚠️ THE REAL HAZARD IS THE OPPOSITE ONE, AND IT IS SILENT: an entry is IGNORED
  // unless the provider block carries a `lastModified` GREATER than the bundled
  // catalogue's generation stamp — `remoteModels()` returns `[]` when it is
  // absent (`remote-catalog-provider.js:31-38`). A well-formed entry without it
  // changes nothing at all, with no error anywhere; measured 333 → 333, slug not
  // offered. That is why the stamp below is `Date.now()` and not optional.
  //
  // ⚠️ THE SECOND TRAP, ALSO MEASURED: pi's own catalogue ships
  // `https://openrouter.ai/api` (NO `/v1`) for all 15 `anthropic-messages`
  // entries, so an Anthropic model's request goes out on the openai-completions
  // route, which appends `/chat/completions` → `POST /api/chat/completions` →
  // 404 (I2 R6, root-caused at the wire). Every entry generated here therefore
  // carries the configured OpenRouter base (`resolveOpenRouterBaseUrl()`, default
  // `https://openrouter.ai/api/v1`; M1), and because the merge is BY ID this also
  // repairs a bundled entry rather than merely adding new ones.
  //
  // ⚠️ BUT `models-store.json` IS PI'S OWN CACHE, AND PI OVERWRITES IT — which is
  // why the durable copy of both facts goes in `models.json`. See
  // {@link writePiModelProvisioning}.
  //
  // ⚠️ AND THIS IS NO LONGER GATED ON `provisionModelId`. The Anthropic repair was
  // never *about* provisioning — it rode along inside the provisioning write
  // because that is where the file happened to be produced. Gating it there left
  // it missing in the default case: a session created without `--model` can still
  // `session/set_model` onto any of pi's 15 broken `anthropic-messages` rows.
  // Measured 2026-09-08 on such a dir (`APPEND_SYSTEM.md` + `settings.json` only):
  // the refresh landed 15 broken rows, `set_model` reported success, and the turn
  // came back with `content: []` — no answer, no usable error.
  writePiModelProvisioning(
    dir,
    boxAgentDir,
    input.env,
    input.provisionModelId ? stripProviderPrefix(input.provisionModelId) : undefined,
    // M1: the SAME providers.json pi's auth.json command reads the key from, so
    // the key and the base it is sent to can never come from two different files.
    resolveOpenRouterBaseUrl(
      input.providersPath !== undefined ? { providersPath: input.providersPath } : undefined,
    ),
    files,
  );
  writePiStallPolicyAndDefaultModel(dir, files);
  writePiAuthFileFailOpen(dir, input, files);
  const piExtensions = seedPiExtensions(dir, boxAgentDir, input.env, files);
  writePiLiveRoutingExtension(dir, input.env, files, piExtensions);
  // KEEP pi's SESSION STORE IN THE BOX STORE (brick ac86eb34, corrected by
  // brick://cb214e48): `sessionDir` is derived from `boxAgentDir`, so it is
  // immune to the re-point on the next line — and to whatever an ancestor pi
  // session left in `PI_CODING_AGENT_DIR`.
  input.env.PI_CODING_AGENT_DIR = dir;
  const envNames = ["PI_CODING_AGENT_DIR"];
  if (sessionDir) {
    input.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    envNames.push("PI_CODING_AGENT_SESSION_DIR");
  } else {
    // ⚠️ ALWAYS DECIDE — NEVER LEAVE AN INHERITED VALUE STANDING (brick://cb214e48).
    // `resolvePiSessionDir` returns `undefined` on ONE leg now: no cwd. (The other,
    // a store it cannot write, THROWS since P1 and never reaches here.) This used
    // to be a bare `if`, so on that leg the
    // value INHERITED from a parent pi session survived — pointing the child at
    // *the parent's directory for the PARENT's cwd*, two sessions' stores
    // colliding in one folder. The existing `with NO cwd …` test cannot see that
    // leg: it builds `env` fresh, with nothing inherited.
    delete input.env.PI_CODING_AGENT_SESSION_DIR;
  }
  return { harness: "pi", dir, sessionDir, envNames, files, piExtensions };
}

/**
 * pi's OpenRouter key, as a command reference in the per-session `auth.json` —
 * see {@link writePiAuthFile} for which file, why a command, and the merge rule.
 *
 * Fail-open like the rest of this dir: an unwritable `auth.json` costs this session
 * its OpenRouter key (pi then says so on the first turn), never the primer and
 * model pin that the surrounding `try` would otherwise discard with it.
 */
function writePiAuthFileFailOpen(dir: string, input: HarnessConfigDirInput, files: string[]): void {
  try {
    const authPath = writePiAuthFile(dir, input.env, input.providersPath);
    if (authPath) {
      files.push(authPath);
    }
  } catch (error) {
    process.stderr.write(
      `[acpx] could not write pi's auth.json in ${dir}; the session has no OpenRouter key: ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/**
 * Seed the session's `extensions/` from the BOX-level pi extensions dir, so an
 * agent's deployed pi extensions reach acpx-spawned pi sessions without any
 * per-session planting (brick af6907f4, w8/pi-full-output).
 *
 * ## Why this channel and not settings.json
 *
 * pi discovers extensions from `<agentDir>/extensions/` BY NAME — no settings
 * entry needed (`discoverAndLoadExtensions`, pi `dist/core/extensions/loader.js`:
 * "Global extensions: agentDir/extensions/"). This dir IS the session's agent
 * dir (`PI_CODING_AGENT_DIR` re-pointed above), so a seeded `<dir>/extensions/`
 * is loaded by pi unconditionally and merges with nothing: it is the same
 * mechanism a direct user gets, applied to the provisioned dir. Writing
 * `extensions: [...]` into the per-session `settings.json` was rejected — that
 * file is {@link writePiStallPolicyAndDefaultModel}'s contract (a partial object naming only
 * what acpx changes), and re-shaping it to carry paths would couple two
 * unrelated concerns and give up the discovery symmetry with the box.
 *
 * ## ⚠️ COPY, NOT SYMLINK — snapshot semantics are the FEATURE
 *
 * A symlink would couple a session's runtime to the live box dir (mid-session
 * extension edits appearing under a running agent) and add sweep interplay
 * (rmSync of the session dir must never traverse a link into the box's own
 * files). A copy is a snapshot AS OF SPAWN — exactly what a fresh direct `pi`
 * run sees — deterministic, and immune to both. Cost is KBs per session.
 *
 * ## Source is the BOX agent dir — handed in, never re-derived (brick://f24f6644)
 *
 * ⚠️ **THE COMMENT THAT STOOD HERE DESCRIBED THE DEFECT AS THE DESIGN.** It read:
 * *"`PI_CODING_AGENT_DIR` **as received, BEFORE the re-point below** — for a
 * nested spawn (an agent spawning a child) that is the PARENT session's dir, so a
 * child inherits what its parent sees (the natural chain)"*. That chain is not
 * natural, it is the bug brick://cb214e48 fixed for the session store: the
 * parent's dir is a **throwaway**, removed at the parent's terminal close and by
 * the orphan sweep, and a snapshot of it is a snapshot of *whatever the parent
 * happened to be seeded with*, not of the box. So the source is
 * {@link resolveBoxPiAgentDir}'s single per-spawn derivation, threaded in from
 * {@link writePiConfigDir} — one derivation per spawn, shared with the catalogue
 * read and the session store, so the three cannot drift.
 *
 * Missing source dir ⇒ return silently: no extensions means no delta and no
 * error, matching pi's own tolerance.
 *
 * ⚠️ **`ACPX_PI_BOX_AGENT_DIR` REACHES THIS CHANNEL BECAUSE OF THAT THREADING, AND
 * THAT IS THE LEG A LIVE PROBE CAN SEE TODAY.** Measured on the pre-fix build
 * (brick f24f6644, isolated rig, real pi child of a real pi parent): the
 * `auth-env.ts` spawn-env scrub already deletes an inherited per-session
 * `PI_CODING_AGENT_DIR`, so the nested-spawn case reached `~/.pi/agent` even
 * before this fix — but with the box override set and a *legitimately relocated*
 * `PI_CODING_AGENT_DIR` beside it, the pre-fix code seeded from the latter and
 * ignored the override that every other pi consumer honours. This is defence in
 * depth for the first leg and a plain correctness fix for the second: the seeding
 * no longer depends on the scrub running first.
 *
 * ## Fidelity to pi's discovery grammar
 *
 * Top-level `*.ts` / `*.js` files, and subdirectories that pi would load (an
 * `index.ts` / `index.js`, or a `package.json` carrying a `pi` field) — copied
 * recursively. Anything else in the source dir is NOT a pi extension and is not
 * seeded. Best-effort per entry: a single unreadable entry warns to stderr and
 * never fails provisioning (same posture as the primer above).
 *
 * ## Opt-out
 *
 * `ACPX_PI_EXTENSIONS_SEED=off` skips the seeding entirely — the box operator's
 * kill-switch for the channel. Anything else (or unset) seeds.
 *
 * ## ⚠️ SEEDING DOES NOT — AND CANNOT — VET WHAT IT COPIES (brick 074a1bd9)
 *
 * pi REFUSES TO START on an extension it cannot load (measured, pi 0.84.4: a
 * module with no default export ⇒ `Failed to load extension …`, exit 1), and its
 * only lever is `-ne`, which disables ALL extensions — there is no "skip this
 * one". Deciding loadability HERE would mean reimplementing pi's jiti loader,
 * virtual modules and factory-shape check inside acpx, where a wrong verdict
 * either silently drops a working extension or fails to stop the crash anyway,
 * and where `acpx pi` would then diverge from what plain `pi` does with the same
 * file. So we copy by pi's DISCOVERY grammar and record the pairs, and the
 * failure is made ACTIONABLE instead of prevented — see
 * {@link describePiExtensionSeedFailure}.
 *
 * @returns every copied source→target pair, for that diagnosis.
 */
function seedPiExtensions(
  dir: string,
  /** Resolved ONCE by {@link resolveBoxPiAgentDir}, never re-derived from `env`
   * — the same value the catalogue read and the session store are given
   * (brick://f24f6644, brick://cb214e48). */
  boxAgentDir: string,
  env: NodeJS.ProcessEnv,
  files: string[],
): SeededPiExtension[] {
  const seeded: SeededPiExtension[] = [];
  if ((env.ACPX_PI_EXTENSIONS_SEED ?? "").trim().toLowerCase() === "off") {
    return seeded;
  }
  const source = join(boxAgentDir, "extensions");
  let names: string[];
  try {
    names = readdirSync(source);
  } catch {
    return seeded; // no box-level extensions dir — a legitimate state, not an error
  }
  const target = join(dir, "extensions");
  try {
    mkdirSync(target, { recursive: true });
  } catch (error) {
    warnPiExtensionsSeed(`could not create ${target}; continuing without box extensions`, error);
    return seeded;
  }
  for (const name of names) {
    seedPiExtensionEntry(source, target, name, files, seeded);
  }
  return seeded;
}

/**
 * Seed the session's `extensions/` with acpx's own OpenRouter LIVE-ROUTING
 * extension (brick 5fee840d), so a provider-routing policy saved while a pi
 * session is running takes effect on its next request instead of waiting for a
 * respawn. See {@link PI_ROUTING_EXTENSION_CODE} for the semantics and the
 * fail-open contract.
 *
 * Honours the SAME kill switch as the box-extension seed
 * (`ACPX_PI_EXTENSIONS_SEED=off`): one switch, one meaning — "do not put
 * extensions into this pi session's config dir". A write failure warns and
 * continues: the session keeps today's spawn-time routing, which is strictly
 * better than a failed session creation.
 */
function writePiLiveRoutingExtension(
  dir: string,
  env: NodeJS.ProcessEnv,
  files: string[],
  seeded: SeededPiExtension[],
): void {
  if ((env.ACPX_PI_EXTENSIONS_SEED ?? "").trim().toLowerCase() === "off") {
    return;
  }
  const target = join(dir, "extensions");
  try {
    mkdirSync(target, { recursive: true });
    const path = join(target, PI_ROUTING_EXTENSION_FILENAME);
    writeFileSync(path, PI_ROUTING_EXTENSION_CODE, { mode: 0o600 });
    files.push(path);
    // In the seeded list with a NON-path source: if pi refuses this file, the
    // failure hint must still say what it is and where it comes from — the
    // target is a generated path an operator has never seen.
    seeded.push({
      source: "acpx built-in (src/config/pi-routing-extension-code.ts)",
      target: path,
    });
  } catch (error) {
    warnPiExtensionsSeed(
      "could not seed the acpx OpenRouter live-routing extension; continuing with spawn-time routing only",
      error,
    );
  }
}

/**
 * Turn "pi would not start" into "this file, from here, and here is the switch".
 *
 * pi names the path it READ — the acpx-provisioned copy under a generated
 * directory that the operator has never seen and that disappears at session
 * close. Left at that, the error is unactionable twice over: they cannot tell
 * where the file came from, and they cannot tell that acpx put it there at all.
 * This maps the named copy back to its box source and states the kill-switch.
 *
 * ⚠️ MATCH ON THE TARGET PATH, NOT ON pi's WORDING. Keying off `"Failed to load
 * extension"` would bind acpx to one harness version's phrasing and go silent the
 * day pi rewords it — while a path acpx itself generated appearing in an error is
 * unambiguous whatever sentence surrounds it.
 *
 * @returns the hint, or `undefined` when the failure names no extension we seeded
 *   (in which case this has nothing to say and must stay quiet).
 */
export function describePiExtensionSeedFailure(
  errorText: string,
  seeded: SeededPiExtension[] | undefined,
): string | undefined {
  const named = seeded?.filter((entry) => errorText.includes(entry.target)) ?? [];
  if (named.length === 0) {
    return undefined;
  }
  const lines = named.map((entry) => `  ${entry.target}\n    seeded from: ${entry.source}`);
  return [
    "pi could not start with a box pi extension acpx seeded into its config dir:",
    ...lines,
    "Fix or remove the source file, or set ACPX_PI_EXTENSIONS_SEED=off to spawn pi without the box's extensions.",
  ].join("\n");
}

function seedPiExtensionEntry(
  source: string,
  target: string,
  name: string,
  files: string[],
  seeded: SeededPiExtension[],
): void {
  const from = join(source, name);
  const to = join(target, name);
  try {
    const st = statSync(from);
    if (st.isFile() && /\.(ts|js)$/.test(name)) {
      copyFileSync(from, to);
      files.push(to);
      seeded.push({ source: from, target: to });
    } else if (st.isDirectory() && piWouldLoadExtensionDir(from)) {
      cpSync(from, to, { recursive: true });
      files.push(to);
      seeded.push({ source: from, target: to });
    }
  } catch (error) {
    warnPiExtensionsSeed(`could not seed pi extension ${name}; skipping it`, error);
  }
}

function warnPiExtensionsSeed(message: string, error: unknown): void {
  process.stderr.write(
    `[acpx] ${message}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

/**
 * Mirror pi's subdirectory discovery test (`resolveExtensionEntries`, pi
 * `dist/core/extensions/loader.js`): a subdirectory is an extension when it
 * carries an `index.ts` / `index.js`, or a `package.json` with a `pi` field.
 */
function piWouldLoadExtensionDir(dir: string): boolean {
  if (existsSync(join(dir, "index.ts")) || existsSync(join(dir, "index.js"))) {
    return true;
  }
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      pi?: unknown;
    };
    return pkg.pi !== undefined;
  } catch {
    return false;
  }
}

/**
 * pi's HTTP idle bound for acpx-PROVISIONED sessions, in ms. See
 * {@link writePiStallPolicyAndDefaultModel}.
 *
 * **20 000 IS A DETECTOR, NOT A WAIT (bricks bb23a7fa, 5aacdba2).** The stall this
 * bound meets is an upstream refusal, not a slow model: `qwen/qwen3.8-flash` has one
 * provider (Alibaba) and acpx is on OpenRouter's shared pool, so a throttled request
 * delivers **zero bytes, forever**. Waiting longer recovers nothing — the previous
 * 120 000 spent two minutes learning what 20 s establishes.
 *
 * ## ⚠️ SIZED AGAINST INTER-CHUNK GAPS, NOT TOTAL COMPLETION — the axis is the trap
 *
 * This is a per-byte INACTIVITY timer, so what it must clear is the largest gap
 * *between* chunks of a healthy stream, **not** the longest healthy turn. Those are
 * different numbers and using the wrong one is how a detector cuts working traffic:
 *
 * ```
 *   healthy TOTAL completions (20 probes)   0.9 – 6.05 s   <- NOT the binding axis
 *   healthy INTER-CHUNK gaps (Daniel's      5.06 / 1.25 / 7.66 / 1.20 s
 *   session 01a0827e, ~85 KB streamed)                     <- the binding axis: 7.66 s
 * ```
 *
 * A 10 s bound looked right against the first row and leaves only 1.3× headroom on
 * the second. **20 000 gives 2.6× over the largest healthy gap actually recorded.**
 * ⇒ Raise this if a longer healthy gap is ever measured; do not lower it to detect
 * faster, because the failure it would cause is invisible until a user reports it.
 */
const PI_HTTP_IDLE_TIMEOUT_MS = 20_000;

/**
 * Backoff base for pi's turn retries, in ms. pi computes
 * `delayMs = baseDelayMs · 2^(attempt−1)` and **DOES NOT CAP IT** — measured:
 * `_prepareRetry` (`agent-session.js:2289`) has no ceiling, and
 * `retry.provider.maxRetryDelayMs` governs a *different* mechanism (the SDK's
 * provider-level retries via `getProviderRetrySettings`), not this path.
 *
 * So the base is the only lever on the tail, and pi's default of 2 000 makes 8
 * attempts unaffordable (2 000 × (2^7 − 1) = 254 s of pure waiting). At 500 the same
 * 8 attempts cost 63.5 s of backoff.
 *
 * **Small is also right on the merits here:** the pool frees and re-fills on a
 * seconds timescale, so the early fast retries (0.5 / 1 / 2 / 4 s) are the ones most
 * likely to catch a free window, and the doubling still backs off before the tail.
 */
const PI_RETRY_BASE_DELAY_MS = 500;

/**
 * pi retries a failed turn `maxRetries` times, so ATTEMPTS = 1 + this.
 *
 * **7 (⇒ 8 attempts) IS DERIVED FROM A MEASURED FAILURE RATE, not tuned by feel
 * (bricks bb23a7fa, 5aacdba2).** The failure being retried is an upstream
 * shared-pool refusal that is INDEPENDENT per attempt — measured
 * `P(dead | previous dead) = 50%` against a base rate of 50%, i.e. no clustering.
 * That is what makes retrying the correct response at all: each attempt is a fresh
 * draw, so the failure probability compounds down.
 *
 * ## The dead rate is SHAPE-dependent, and the count is sized for the worst shape
 *
 * ```
 *   3-word prompt                              21% dead (3/14 sequential)
 *   25k context + medium reasoning              50% dead (7/14 sequential)   <- sized for this
 *   3-word prompt under 20-way concurrency      60% dead
 * ```
 *
 * At 50% per attempt: **2 attempts fail 25% of the time** (that is what shipped, and
 * it is why Daniel saw four consecutive dead turns — 0.5⁴ = 6.25%, entirely
 * ordinary). **8 attempts fail 0.39%.**
 *
 * ```
 *   attempts   P(all fail)   worst case at idle 20 000 / base 500
 *      2          25%          4 m 02 s  (shipped: idle 120 000 × 2)
 *      7         0.78%         2 m 52 s
 *      8         0.39%         3 m 44 s   <- CURRENT, inside the ≤ 5 min target
 *      9         0.20%         over on backoff alone
 * ```
 *
 * ⇒ Strictly better than what shipped on **both** axes: 25% → 0.39% failure and
 * 4 m 02 s → 3 m 44 s worst case.
 *
 * ⚠️ **`maxRetries` still governs EVERY transient failure** (rate limits, 5xx,
 * network blips), so raising it also buys resilience there — this is the direction
 * that spends nothing. The previous value of `1` was explicitly recorded as *"a
 * compensation for a missing deadline, not a considered permanent value"*; the
 * missing piece turned out not to be a deadline but a correct diagnosis.
 *
 * 🛑 **AND RETRY IS NOT THE REAL FIX.** A 50% dead rate is a *provider* condition:
 * we share OpenRouter's rate-limit pool with every other user of this model and hold
 * no key of our own (`is_byok: false`). Retrying converts it to 0.39% at the cost of
 * up to 8 requests per turn. **The actual remedy is BYOK** — the provider's own
 * `remedy_hint` says so — and routing away from single-provider models. Tracked in
 * bb23a7fa; this constant is what keeps turns working until then.
 */
const PI_TURN_MAX_RETRIES = 7;

/**
 * The OpenRouter provider slug pi's saved-default model resolution is armed
 * for. See {@link writePiStallPolicyAndDefaultModel}'s doc comment for the
 * full mechanism and why this default exists at all (brick f2ac29e3).
 */
export const PI_DEFAULT_PROVIDER = "openrouter";

/**
 * The model a pi spawn with no explicit `--model` lands on, once
 * {@link PI_DEFAULT_PROVIDER} is also set. Must stay a member of the set of
 * OpenRouter models approved for use with no explicit sign-off — currently
 * `z-ai/glm-5.3-flash` and `deepseek/deepseek-v4.1-flash` (`model-selection`
 * → Cost traps) — because every OpenRouter-served model is metered per token
 * against this box's own key. See {@link writePiStallPolicyAndDefaultModel}'s
 * doc comment for the full mechanism.
 */
export const PI_DEFAULT_MODEL_ID = "z-ai/glm-5.3-flash";

/**
 * Bound how long an acpx-provisioned pi session sits in dead air when the
 * provider stalls (brick 3437c6b5, from Daniel's *"the second message was not
 * answered"*).
 *
 * ## What actually happened, and why this is a policy choice and not a fix
 *
 * The request was ACCEPTED and delivered **zero bytes**. Nothing here makes it
 * return. What we choose is how long the user waits for the error: pi's defaults
 * are `httpIdleTimeoutMs` 300 000 × 4 attempts with 2/4/8 s backoff —
 * **20 m 14 s**, against the **20 m 15 s** actually observed.
 *
 * ## The arithmetic, so a future change to either number stays honest
 *
 * `agent-session.js:2279-2291` (`_prepareRetry`): `_retryAttempt++`, stop once it
 * exceeds `retry.maxRetries`, `delayMs = baseDelayMs · 2^(n-1)`. So:
 *
 * ```
 * worst case ≈ idleMs × (1 + maxRetries) + baseDelayMs × (2^maxRetries − 1)
 * ```
 *
 * **Confirmed on the wire, not merely restated** (brick 5aacdba2): against a
 * black-hole server that accepts and sends nothing, at `idle` 5 000, attempts were
 * 1 / 2 / 4 for `maxRetries` 0 / 1 / 3, with inter-attempt gaps
 * `idle + base·2^(n−1)` (7 015 / 9 006 / 13 011 ms) — and the 4-attempt arm's final
 * failure landed at ~34 032 ms against the formula's 34 000.
 *
 * At the current 20 000 / 7 / 500 that is **3 m 44 s**, inside the ≤ ~5 min target,
 * with a 0.39% chance of exhausting all 8 attempts at the measured 50% dead rate.
 *
 * ⚠️ **The base delay is the tail, and it is UNCAPPED** — `2 000` (pi's default)
 * would put 254 s of pure backoff into 8 attempts and blow the target on waiting
 * alone. See {@link PI_RETRY_BASE_DELAY_MS}.
 *
 * ⚠️ **The ruling's own wording — "idle ~120 s × 2 retries" — is 3 attempts and
 * 6 m 06 s, i.e. OVER the target it sets.** Kept on the page because it is the
 * ruling's text, not because it was ever implemented.
 *
 * ## 🛑 WHAT THIS DOES NOT BUY — and it is half the failure space
 *
 * **`httpIdleTimeoutMs` is undici's `bodyTimeout`/`headersTimeout`, a per-byte
 * INACTIVITY timer — and an SSE comment keepalive is bytes.** Measured twice
 * against pi 0.84.4's own `configureHttpDispatcher` at a 10 s bound
 * (evidence: brick 3437c6b5 `verification/evidence/keepalive-idle-bound-run2.log`):
 *
 *   - headers then **zero bytes** → fires at **10 506 ms**. ← the incident's shape
 *   - `: OPENROUTER PROCESSING` every 5 s → **NEVER FIRES** (45 s cap, 8 chunks)
 *   - keepalives for 20 s **then silence** → fires at **25 537 ms** = last byte + the bound
 *
 * ⇒ against a stall that keeps emitting keepalives **this bound is inert, at any
 * value**: above the keepalive interval it never fires, and below it the bound
 * also cuts genuinely slow-first-token requests, which is exactly what those
 * keepalives exist to prevent. **A shape mismatch, not a wrong number.**
 *
 * ⚠️ **And there is no second line of defence to fall back on.** pi's other
 * timeout (`sdk.js:187-196` → `openai-completions.js:210` → the OpenAI SDK's
 * `requestOptions.timeout`) is cleared in a `finally` the moment `fetch()`
 * resolves — **which for a stream is when HEADERS arrive, before one body byte is
 * read** (`openai` 6.40.0 `client.js:489-513`). It bounds response
 * ESTABLISHMENT only. **pi 0.84.4 has no total-turn deadline of any kind.**
 *
 * ## ⚠️ AND THE OBSERVED FAILURE IS THE **FIRST** ROW, WHICH THIS BOUND DOES CATCH
 *
 * That table long carried the conclusion *"bounding the keepalive-emitting mode needs
 * a turn deadline in OUR code"*, which overstated the live risk. Measured 2026-09-08
 * (brick bb23a7fa): the throttled request returns **`http=000` with NO response
 * headers at all** — OpenRouter emits nothing until an upstream provider answers. So
 * the real failure is row one (headers-or-nothing then silence), and a 20 s bound
 * meets it in 20 s.
 *
 * 🛑 **The keepalive row remains unbounded at any value, and that is still true —
 * but it has NOT been observed for this failure.** If a stall is ever seen that keeps
 * emitting keepalives, no `httpIdleTimeoutMs` can catch it and it needs a
 * progress-view deadline in acpx (keepalives are HTTP bytes but produce no
 * `session/update`, so acpx can see what pi cannot). Filed rather than built, because
 * building an unmeasured bound risks cutting healthy long work — the exact failure
 * this policy exists to avoid.
 *
 * ## Why a partial settings object is the correct shape
 *
 * This dir IS the session's agent dir (`PI_CODING_AGENT_DIR` is re-pointed
 * below), so `<dir>/settings.json` is the only global settings file the session
 * ever reads — the box's own `~/.pi/agent/settings.json` is already out of scope
 * for the same reason, with or without this file. Every key pi does not find here
 * falls back to its own default (`retry.enabled ?? true`,
 * `retry.baseDelayMs ?? 2000`), so naming only what we are changing is right.
 * **pi's defaults for direct users are untouched: this file exists only inside a
 * per-session dir acpx creates and removes.**
 *
 * ⚠️ `parseTimeoutSetting` THROWS on a value it cannot parse rather than falling
 * back — a malformed number here is a hard startup error, not a silent default.
 * Keep these plain integers.
 *
 * ## THIS FUNCTION ALSO ARMS pi's SAVED-DEFAULT MODEL — read on before you rename it
 *
 * `defaultProvider` / `defaultModel` below are unrelated to the stall policy
 * above; they are bundled into the same write because this is the one place
 * that owns the session's `settings.json`, not because they share a purpose.
 *
 * **Why this exists at all — real-money cost, not a preference.** Every
 * OpenRouter-served model is metered per token against this box's own
 * OpenRouter key, and exactly two are approved for a pi spawn with no
 * explicit `--model`: {@link PI_DEFAULT_MODEL_ID} and
 * `deepseek/deepseek-v4.1-flash`. Measured on devbox 2026-09-24 (brick
 * f2ac29e3): pi's installed package hardcodes a PER-PROVIDER fallback —
 * `defaultModelPerProvider.openrouter === "moonshotai/kimi-k2.6"`
 * (`@earendil-works/pi-coding-agent/dist/core/model-resolver.js:10-43`,
 * confirmed still hardcoded there, not ours to change) — and 13 of 143
 * sampled pi sessions had silently landed on it or another unapproved model.
 *
 * pi's own `findInitialModel()` (`model-resolver.js:~472`) resolves in order:
 * (1) an explicit `--model` on the CLI, (2) the first scoped model unless
 * resuming, (3) **a saved default from settings — gated on BOTH
 * `defaultProvider` AND `defaultModelId` being present**, (4) the
 * hardcoded `defaultModelPerProvider` table above, (5) the first available
 * model. With neither key set, (1)–(3) all miss and (4) is what fires. Setting
 * only one of the two keys is inert — the gate is `&&`, not "prefer whichever
 * is set" — so BOTH lines below are required together; do not "simplify" this
 * to one.
 *
 * ⚠️ **DO NOT gate this write on "no explicit model was requested."** An
 * explicit model already wins regardless, via step (1) above or acpx's own
 * post-creation model application — this default only ever fires when
 * nothing else claimed the slot. A conditional here would add a branch that
 * changes no observable behaviour.
 *
 * **Scope — new sessions only, and this file only.** `findInitialModel` runs
 * at session start; a resuming session instead calls
 * `restoreModelFromSession(savedProvider, savedModelId, ...)`, and acpx
 * separately re-applies the session's persisted pin on reconnect — so this
 * cannot move a live lane. It also changes nothing for a direct (non-acpx)
 * pi user: this `settings.json` lives only inside a per-session dir acpx
 * creates and removes, never `~/.pi/agent/settings.json`. Residual gap, pi-side
 * and out of scope here: `restoreModelFromSession`'s OWN fallback, taken when
 * a saved model can no longer be restored, walks `defaultModelPerProvider`
 * directly rather than this settings default, so a restore failure can still
 * land on `moonshotai/kimi-k2.6`.
 */
function writePiStallPolicyAndDefaultModel(dir: string, files: string[]): void {
  const settingsPath = join(dir, "settings.json");
  writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        httpIdleTimeoutMs: PI_HTTP_IDLE_TIMEOUT_MS,
        retry: { maxRetries: PI_TURN_MAX_RETRIES, baseDelayMs: PI_RETRY_BASE_DELAY_MS },
        defaultProvider: PI_DEFAULT_PROVIDER,
        defaultModel: PI_DEFAULT_MODEL_ID,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  files.push(settingsPath);
}

/**
 * Make an arbitrary OpenRouter slug resolve under pi, and repair pi's broken
 * Anthropic base URLs — in a way a catalogue refresh cannot undo.
 *
 * ## 🛑 TWO FILES, AND THE SECOND ONE IS WHAT MAKES EITHER GUARANTEE HOLD (brick 626f56f5)
 *
 * `models-store.json` is **pi's own cache of its remote catalogue, and pi
 * OVERWRITES IT.** `FileModelsStore.write` (`dist/core/models-store.js:92-102`)
 * assigns `current["openrouter"] = entry`, so a refresh REPLACES the whole
 * provider block — provisioned slug and Anthropic repair with it. The `checkedAt`
 * stamp below suppresses that refresh for 4 h
 * (`REMOTE_CATALOG_REFRESH_INTERVAL_MS`, `remote-catalog-provider.js:6,58-63`)
 * and no longer than 4 h.
 *
 * **Measured live on pi 0.84.4, one process, paired arms, `checkedAt` aged 5 h**
 * (brick 626f56f5 `verification/`). Both arms took a real refresh — the store
 * went 1 → 363 models and gained pi.dev's own etag — and then:
 *
 * ```
 *                             store-only (before)      + models.json (after)
 *   broken anthropic entries          15                        0
 *   provisioned entry            REVERTED to pi.dev's      preserved
 *                                (baseUrl lost /v1,
 *                                 ctx 200k → 1M)
 * ```
 *
 * `models.json` is pi's **user config**, which pi only ever READS
 * (`ModelConfig.load`, `model-config.js:212`) — nothing in pi writes it. And
 * `composeModelProvider().getModels()` re-runs
 * `applyModelsJson(providerId, base.getModels(), config)` **on every call**
 * (`provider-composer.js`), while a refresh only mutates `dynamicModels` inside
 * `withRemoteCatalog`. So this layer is re-applied on top of whatever the refresh
 * produced. **That is why the guarantee is structural and not a race we won.**
 *
 * ⚠️ **THE BRICK'S OWN FRAMING — "mid-session, at the 4 h mark" — IS WRONG, AND
 * THE CORRECTION IS WHERE THE NEXT READER SHOULD LOOK.** In pi's RPC mode (the
 * only mode pi-acp uses) the catalogue refresh is a **one-shot fired at pi
 * PROCESS STARTUP** — `main.js:739-746`, comment *"RPC refreshes catalogs here in
 * the background"*; grepped, there is no periodic timer and no RPC verb that
 * refreshes. So nothing fires 4 h into a running process. What the expiry
 * actually decides is whether the **next pi process** clobbers the block: a stamp
 * older than 4 h at startup, and it does — in seconds, which is how the arms
 * above reproduced it without waiting.
 *
 * ⇒ **NEVER move either fact back into `models-store.json` alone.** It reads like
 * a simplification (one file, one merge) and it is the defect: pi owns that file.
 *
 * ## The measurements the store side is built on (pi 0.84.4, brick ef5999ca)
 *
 * **It MERGES, by id.** `mergeModels(baseline, dynamic)`
 * (`dist/core/remote-catalog-provider.js:7-16`) replaces a same-id model and
 * appends a new one. Measured: a one-entry file took the offered catalogue from
 * 333 models to 334, the planted slug was offered, a pre-existing slug still
 * resolved, and 333 came back after restore. The standing comment that said this
 * might REPLACE the catalogue — and kept the capability switched off — was wrong.
 *
 * **But an entry is IGNORED without a fresh `lastModified`.** `remoteModels()`
 * (`:31-38`) returns `[]` when the provider block's `lastModified` is absent or
 * not newer than the bundled stamp. A well-formed entry without it changes
 * nothing, with no error anywhere: measured 333 → 333, slug not offered.
 *
 * ## ⚠️ WHY THE BOX'S OWN CATALOGUE IS COPIED FORWARD RATHER THAN REPLACED
 *
 * Writing ONLY the requested slug is what a naive "generate a fragment" does, and
 * it costs the session every model pi had cached: measured 374 offered → 334,
 * because the per-session file REPLACES the box's remote-overlay block (the
 * bundled 333 survive; the ~41 overlay-only models do not). Worse, if the slug is
 * one the catalogue ALREADY has, the generated entry replaces a real one with
 * guessed metadata — no `thinkingLevelMap` (so the depth ladder silently becomes
 * wrong), a made-up context window, zero costs.
 *
 * So the box's overlay is read first and the slug is UPSERTED into it. A slug the
 * catalogue already carries keeps its real metadata; only a genuinely new one gets
 * a generic entry.
 *
 * ## The Anthropic repair rides along
 *
 * All 15 `anthropic-messages` entries ship `https://openrouter.ai/api` — no `/v1`
 * — so the request goes out on the openai-completions route, which appends
 * `/chat/completions` → `POST /api/chat/completions` → 404 (I2 R6, at the wire).
 * Re-measured at the source: `GET https://pi.dev/api/models/providers/openrouter`
 * still serves 15 such entries. Because the merge is by id, patching them in the
 * copied overlay repairs them for the session rather than merely adding new ones.
 *
 * ⚠️ **AND ON THIS FLEET THAT COPY REPAIRS NOTHING, WHICH IS THE SECOND REASON
 * THE `models.json` LAYER EXISTS.** The 15 broken entries are **not bundled** —
 * measured 2026-09-08, pi's bundled 333 openrouter models are *all*
 * `openai-completions` on the correct `…/api/v1`, and the broken
 * `anthropic-messages` rows arrive only with the remote refresh. So a repair
 * applied to the box's overlay copy can only fix entries the box already cached,
 * and every dev box's overlay is empty (`~/.pi/agent/models-store.json` is `{}`).
 * The provider-level `baseUrl` in `models.json` repairs rows acpx has never seen,
 * including any future broken one, without touching their other metadata.
 */
/**
 * pi's own catalogue ships `https://openrouter.ai/api` — no `/v1` — for all 15
 * `anthropic-messages` entries, so the request goes out on the openai-completions
 * route and 404s. The merge is BY ID, so patching the copied entry REPAIRS the
 * bundled one rather than adding a second.
 */
function repairAnthropicBaseUrls(models: PiCatalogueModel[], baseUrl: string): void {
  for (const model of models) {
    // M1: repaired ONTO THE CONFIGURED BASE, not onto openrouter.ai — a row
    // patched to the public host would bypass a configured gateway for exactly
    // the 15 Anthropic models. The MATCH stays on pi's own shipped value.
    if (model.api === "anthropic-messages" && model.baseUrl === PI_SHIPPED_OPENROUTER_BASE_NO_V1) {
      model.baseUrl = baseUrl;
    }
  }
}

/**
 * ⚠️ `piKnown === null` means **"could not establish"**, and it must fall through
 * to `false` — "we do not know that pi knows it" — never to `true`. Reading a
 * failure to ask as "pi knows it" would suppress the entry and leave an arbitrary
 * slug unresolvable; reading it as "pi knows nothing" is the safe direction and
 * the one taken here.
 */
function piAlreadyKnows(
  models: PiCatalogueModel[],
  modelId: string,
  piKnown: Set<string> | null,
): boolean {
  if (models.some((model) => model.id === modelId)) {
    return true;
  }
  return piKnown?.has(modelId) ?? false;
}

function writePiModelProvisioning(
  dir: string,
  /** Resolved ONCE by {@link resolveBoxPiAgentDir}, never re-derived from `env`
   *  here — brick://cb214e48: this site had the identical inherited-dir bug as the
   *  session store, and would have read the PARENT's catalogue. */
  boxAgentDir: string,
  /** Still needed for the two things that genuinely ARE env questions: resolving
   *  the `pi` binary on `PATH` and the knowledge cache. */
  env: NodeJS.ProcessEnv,
  /** `undefined` ⇒ the session named no model. There is nothing to provision, but
   *  the repair is still written; see the call site. */
  modelId: string | undefined,
  /** The OpenRouter API base (`resolveOpenRouterBaseUrl`), `/api/v1` included. */
  baseUrl: string,
  files: string[],
): void {
  // The knowledge read comes FIRST when a model is named: a read whose refresh
  // lands keeps pi's own refreshed block, and the overlay below must already see
  // it on the very first spawn (brick d406ec77, D1). `readPiAdvertisedModelIds`
  // returns `null` when pi could not be asked, which must NOT be read as "pi
  // knows nothing".
  const piKnown = modelId === undefined ? null : readPiAdvertisedModelIds(env);

  // The overlay is parsed fresh from disk on every call, so mutating the
  // entries here cannot reach anything else.
  const boxModels = resolvePiOverlayModels(boxAgentDir, env);
  repairAnthropicBaseUrls(boxModels, baseUrl);

  if (modelId === undefined) {
    // Never pays `readPiAdvertisedModelIds` (a ~1-2 s spawn on a cold cache): a
    // session that named no model must not pay it to learn that it has nothing
    // to look up. The overlay above is plain `readFileSync`s, not that spawn.
    //
    // ⚠️ AND THE CAP IS NOT GATED ON `modelId`, for exactly the reason the
    // Anthropic `baseUrl` repair is not (see the call site): a session created
    // without `--model` can still `session/set_model` onto any model pi offers,
    // and would then be the one case this brick's fix did not cover.
    writePiModelsConfig(dir, undefined, boxModels, env, baseUrl, files);
    return;
  }

  // ⚠️ THE GUARD ASKS ABOUT **PI'S** KNOWLEDGE, NOT THE OVERLAY'S (brick 6253611b).
  // The overlay alone was the wrong question: 333 of the 374 models pi advertises
  // are BUNDLED, and on every dev box the overlay file does not exist at all — so
  // the "a slug the catalogue already carries needs nothing" protection below was
  // unreachable for EVERY model, and each session replaced pi's real entry with a
  // fabricated one.
  //
  // ⚠️ `piKnown` is pi's FLOOR (its bundle), never its post-refresh view, so this
  // asks exactly "will the session's pi know this model when it starts?": its
  // bundle, or the overlay we are about to hand it. A post-refresh answer here
  // would provision nothing for a model only a fresh refresh knows while the
  // overlay is an older box store, and pi would refuse the model (D1).
  const alreadyKnown = piAlreadyKnows(boxModels, modelId, piKnown);

  // ⚠️ ONE QUESTION, ASKED ONCE, ANSWERED FOR BOTH FILES — the two writers must
  // not be able to disagree. A slug pi already knows gets NO fabricated entry in
  // EITHER file, and the reason is the same on both sides: pi rebuilds a
  // `models.json` model from the definition alone (`modelFromJson` inherits only
  // `api` and `baseUrl` from the existing row, so `thinkingLevelMap` becomes
  // `undefined`, `cost` becomes zeros and `contextWindow` becomes 128 000), just
  // as a same-id store entry replaces pi's real row. `undefined` here therefore
  // means "pi has a better entry than anything acpx could write".
  const provisioned = alreadyKnown ? undefined : buildPiCatalogueEntry(modelId, env, baseUrl);

  writePiModelsConfig(dir, provisioned, boxModels, env, baseUrl, files);
  writePiModelsStore(dir, boxModels, provisioned, files);
}

/**
 * pi's `models.json` — the layer a catalogue refresh cannot reach. See
 * {@link writePiModelProvisioning} for the measurement and for why it exists.
 *
 * ## Why the Anthropic repair is PROVIDER-level and not per model
 *
 * `models.json` has exactly one lever that can change a `baseUrl`:
 * `providers.<id>.baseUrl`, which `applyModelsJson` maps over **every** model of
 * that provider (`provider-composer.js`: `baseUrl: config.baseUrl ?? model.baseUrl`).
 * The per-model alternative, `modelOverrides`, **cannot express `baseUrl` at all**
 * — `applyModelOverride` copies `name`, `reasoning`, `thinkingLevelMap`, `input`,
 * `cost`, `contextWindow`, `maxTokens`, `samplingParams` and `compat`, and no
 * more. The only other route is a full `models[]` definition per broken id, which
 * would replace those 15 real rows with fabricated ones — trading the routing bug
 * for the metadata bug brick 6253611b just removed.
 *
 * A blanket provider `baseUrl` is therefore both the only metadata-preserving
 * option and the strictly more useful one: it repairs ids acpx has never heard of.
 *
 * ⚠️ **AND IT IS SAFE ONLY BECAUSE EVERY OTHER OPENROUTER ROW ALREADY CARRIES
 * THIS EXACT VALUE. RE-MEASURE WHEN THE PINNED pi VERSION MOVES.** Measured
 * 2026-09-08 against pi 0.84.4's live catalogue: of 379 openrouter models, 364
 * carry `https://openrouter.ai/api/v1` and the 15 `anthropic-messages` rows carry
 * `https://openrouter.ai/api`. There is no third value, so the override is a
 * no-op everywhere it is not a repair — ON THE DEFAULT BASE. With a configured
 * base (M1, `providers.json` `openrouter.baseUrl`) the same line deliberately moves
 * EVERY openrouter row to that base; that is the point of the setting, not a
 * regression. Should pi ever serve an openrouter model
 * on some other base URL, this line would rewrite it — the one axis on which this
 * fix can regress, and the reason `PI_OPENROUTER_BASE_URL_HISTOGRAM` in
 * `test/pi-models-store.test.ts` pins the measured shape rather than a comment.
 *
 * ⚠️ **A SCHEMA MISTAKE HERE FAILS SILENTLY-ISH: `ModelConfig.load` returns an
 * ERROR OBJECT and pi composes with an EMPTY config** — no repair, no slug, and
 * the only surface is pi's `getError()`. So keep this file minimal and keep the
 * shape pinned by tests; do not grow it speculatively.
 */
function writePiModelsConfig(
  dir: string,
  provisioned: PiCatalogueModel | undefined,
  boxModels: PiCatalogueModel[],
  env: NodeJS.ProcessEnv,
  baseUrl: string,
  files: string[],
): void {
  const openrouter: {
    baseUrl: string;
    compat?: { openRouterRouting: OpenRouterProviderObject };
    models?: PiCatalogueModel[];
    modelOverrides?: Record<string, PiModelOverride>;
  } = {
    // M1: the configured base. pi's `applyModelsJson` puts a provider-level
    // `baseUrl` on EVERY openrouter model it composes (bundled and store rows;
    // pi 0.84.4 `dist/core/provider-composer.js:96-99`), and the provider id stays
    // `openrouter`, which is what keeps pi's OpenRouter-only request fields on
    // (`isOpenRouter = provider === "openrouter" || …`).
    baseUrl,
  };
  if (provisioned) {
    openrouter.models = [piModelDefinition(provisioned)];
  }
  // The box's provider-routing policy (brick 4c272cab). Read ONCE for this
  // write, from the env this config dir was asked about — never `process.env`,
  // which on a scoped-env caller reads the machine's file (brick ff298f02).
  //
  // ⚠️ A REJECTED FILE IS ANNOUNCED, NOT SWALLOWED (TE finding F-1): without the
  // line, a pi session on a box whose settings the gear happily displays runs
  // with no routing at all and nothing anywhere says so.
  const read = loadBoxRoutingPolicyRead(env);
  reportRoutingPolicyWarning(read.warning);
  const policy = read.policy;
  const boxWide = resolveProviderObject(policy, undefined);
  if (boxWide) {
    openrouter.compat = { openRouterRouting: boxWide };
  }
  const overrides = mergePiModelOverrides(
    buildPiMaxTokensOverrides(provisioned ? [...boxModels, provisioned] : boxModels),
    buildPiRoutingOverrides(policy),
  );
  if (Object.keys(overrides).length > 0) {
    openrouter.modelOverrides = overrides;
  }
  const configPath = join(dir, "models.json");
  writeFileSync(configPath, `${JSON.stringify({ providers: { openrouter } }, null, 2)}\n`, {
    mode: 0o600,
  });
  files.push(configPath);
}

/**
 * A per-turn output budget, so pi cannot ask a provider for more than it will
 * actually serve (brick 0095b715).
 *
 * ## What goes wrong without it
 *
 * pi requests `min(maxTokens, contextWindow − prompt − 4096)` on EVERY turn
 * (`clampMaxTokensToContext`, pi 0.84.4 `dist/bundle/chunks/chunk-AXIIZGTV.js`)
 * — i.e. it asks for the entire remaining context as *output*, every time. On
 * `moonshotai/kimi-k2-thinking` that is 227 044 tokens, and the turn dies:
 *
 *     400 — "Requested maximum tokens of 227044 exceeds the maximum output
 *            tokens limit: 102400."
 *
 * ## Why the catalogue cannot be repaired instead
 *
 * The obvious fix — write a *correct* `maxTokens` — is not available, and that
 * is the whole finding. **A provider's advertised `max_completion_tokens` is not
 * what it enforces.** OpenRouter clamps the request down to the advertised
 * figure before forwarding (measured: `meta-llama/llama-3.3-70b-instruct` asked
 * for 16 384 pinned to Together, which advertises 2 048 → **HTTP 200**), so
 * over-advertising is harmless — but a provider that advertises MORE than it
 * enforces makes the clamp land above its real limit and the request 400s.
 * Measured 2026-09-08, from the providers' own words: Google advertises 235 929
 * on kimi-k2-thinking and enforces 102 400; Novita advertises 100 352 and
 * enforces 98 304; Google advertises 115 200 on llama-3.3-70b and enforces
 * 8 193. **No catalogue field anywhere predicts this** — a structural pass over
 * OpenRouter's own per-provider `/endpoints` data called 3 of the 5 observed
 * live failures "safe". The enforced ceiling is knowable only by being refused.
 * ⇒ asking for less is the only sound lever.
 *
 * ## Why 32 768
 *
 * The knee of the measured curve. Across pi's 363-entry catalogue, probing every
 * one of the 1 109 (model, provider-endpoint) pairs live at the value pi would
 * send: no cap leaves **7 unusable / 24 flaky**; 65 536 leaves 6/10; **32 768
 * leaves 6/6**; and 16 384 and 8 192 buy nothing further while halving the
 * output headroom again. Both models that were genuinely unusable
 * (`kimi-k2-thinking`, `kimi-k2-0905`) are fixed here, confirmed by a paired
 * live probe — refused at the uncapped value, ACCEPTED at 32 768. The 6 that
 * remain are models whose context window is smaller than pi's own prompt, which
 * no output cap can fix.
 *
 * 32 768 is far above any real coding turn (pi's own largest thinking budget is
 * 16 384, leaving as much again for the answer), so this bounds a request pi
 * never actually needed, not a response a user was going to get.
 *
 * ⚠️ **THE FIVE "LYING" PROVIDERS ARE A FLOOR, NOT A CENSUS.** They are what
 * refused one box's key in one hour on 2026-09-08. **A 400 proves a lie; an
 * acceptance does not prove honesty** — an endpoint was only ever asked for the
 * one value pi computes for it, so every model whose request sits far below the
 * advertised cap was never stressed and could still be lying. Do not quote the
 * number as complete, and do not conclude from "only 5" that the residue is
 * closed: {@link explainPiTurnError} exists precisely because this list cannot
 * be finite or fresh.
 */
const PI_MAX_OUTPUT_TOKENS = 32_768;

/**
 * `models.json` `modelOverrides`, capping each id's `maxTokens`.
 *
 * `modelOverrides` is the right instrument and the only one: it is a MERGE over
 * pi's own resolved model (`applyModelOverride` — `maxTokens: override.maxTokens
 * ?? model.maxTokens`, everything else preserved), it is the topmost layer and
 * applies after custom-model upserts and extension replacement, and it lives in
 * `models.json` — **the layer a catalogue refresh cannot reach**. The same cap
 * written into `models-store.json` would be erased the moment pi refreshes its
 * own cache (brick 626f56f5).
 *
 * ⚠️ **NEVER RAISE — `applyModelOverride` REPLACES, it does not take a minimum.**
 * An override of 32 768 on a model whose real ceiling is 4 096 would make pi ask
 * for eight times what the model can serve, i.e. re-create this very bug in a
 * new place. So the cap is `min(entry's own maxTokens, budget)` and an entry
 * with no usable `maxTokens` gets NO override at all — pi's own value stands.
 * Sourcing from the same entries acpx writes into `models-store.json` is what
 * makes that sound by construction: the value capped here is the value pi will
 * hold.
 */
/**
 * A `models.json` model override. Both fields are optional because the two
 * builders below contribute independently: a model may be capped, routed, or
 * both, and an entry carrying neither is never written.
 */
type PiModelOverride = {
  maxTokens?: number;
  compat?: { openRouterRouting: OpenRouterProviderObject };
};

/**
 * The per-model half of the box's provider-routing policy (brick 4c272cab).
 *
 * ## pi has the field NATIVELY — no extension, and this is the whole mechanism
 *
 * `compat.openRouterRouting` is a member of pi 0.84.4's `ProviderCompatSchema`
 * (`dist/core/model-config.d.ts:57`), reachable at provider level, model level
 * and inside `modelOverrides`; the openai-completions chunk sends it **verbatim**
 * as the request's `provider` object
 * (`model.compat?.openRouterRouting && (params.provider = …)`). The
 * `before_provider_request` extension the original scoping assumed is not needed.
 *
 * ## ⚠️ EACH LEVEL CARRIES A COMPLETE OBJECT, DELIBERATELY
 *
 * pi's `mergeCompat` shallow-merges `openRouterRouting` key by key
 * (provider level → model level), so writing only the per-model DELTA would also
 * work — today. Writing the fully-resolved object at both levels makes the file
 * say what acpx means **without depending on pi's merge semantics**, and makes
 * the model-level block byte-identical to what the shim sends for that same
 * model. Under pi's shallow merge the two forms produce the same result, so this
 * costs nothing and removes an upstream behaviour from the trust chain.
 *
 * An override for an id pi does not carry is inert: `composeModelProvider` maps
 * over the models it HAS and applies an override only where one matches
 * (`provider-composer.js:299`).
 */
function buildPiRoutingOverrides(
  policy: OpenRouterRoutingPolicy | undefined,
): Record<string, PiModelOverride> {
  const overrides: Record<string, PiModelOverride> = {};
  for (const slug of Object.keys(policy?.perModel ?? {})) {
    const resolved = resolveProviderObject(policy, slug);
    if (resolved) {
      overrides[slug] = { compat: { openRouterRouting: resolved } };
    }
  }
  return overrides;
}

/** Union of the two override builders, per id — neither may erase the other. */
function mergePiModelOverrides(
  caps: Record<string, { maxTokens: number }>,
  routing: Record<string, PiModelOverride>,
): Record<string, PiModelOverride> {
  const merged: Record<string, PiModelOverride> = { ...caps };
  for (const [id, override] of Object.entries(routing)) {
    merged[id] = { ...merged[id], ...override };
  }
  return merged;
}

function buildPiMaxTokensOverrides(
  models: PiCatalogueModel[],
): Record<string, { maxTokens: number }> {
  const overrides: Record<string, { maxTokens: number }> = {};
  for (const model of models) {
    const id = model.id;
    const maxTokens = (model as { maxTokens?: unknown }).maxTokens;
    if (typeof id !== "string" || id.length === 0) {
      continue;
    }
    // Not "falsy": a 0 or negative maxTokens is pi's own invalid-value territory
    // (`modelFromJson` throws on it), and we have no basis to invent one here.
    if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      continue;
    }
    overrides[id] = { maxTokens: Math.min(maxTokens, PI_MAX_OUTPUT_TOKENS) };
  }
  return overrides;
}

/**
 * The same entry, as a `models.json` model DEFINITION.
 *
 * `provider` is not a field of pi's `ModelDefinitionSchema` — pi sets it from the
 * provider block's key — so it is dropped rather than passed through. The shape
 * that was measured working live is the one without it; whether pi's typebox
 * object would also tolerate the extra key was not established, and guessing is
 * how a well-formed file becomes an empty config (above).
 */
function piModelDefinition(entry: PiCatalogueModel): PiCatalogueModel {
  const definition = { ...entry };
  delete definition.provider;
  return definition;
}

function writePiModelsStore(
  dir: string,
  boxModels: PiCatalogueModel[],
  provisioned: PiCatalogueModel | undefined,
  files: string[],
): void {
  // Nothing to add AND nothing to repair ⇒ write no file at all. A store we do
  // not write cannot displace pi's block, so the model keeps its real price, its
  // real context window and its `thinkingLevelMap`, and the session keeps the
  // models the overlay would have displaced.
  if (!provisioned && boxModels.length === 0) {
    return;
  }

  const models = provisioned ? [...boxModels, provisioned] : boxModels;
  const now = Date.now();
  const storePath = join(dir, "models-store.json");
  writeFileSync(
    storePath,
    `${JSON.stringify({ openrouter: { lastModified: now, checkedAt: now, models } }, null, 2)}\n`,
    { mode: 0o600 },
  );
  files.push(storePath);
}

/**
 * pi's OWN shipped value on its 15 broken `anthropic-messages` openrouter rows —
 * a value to RECOGNISE, never one to send to. Every base acpx writes comes from
 * `resolveOpenRouterBaseUrl()`.
 */
const PI_SHIPPED_OPENROUTER_BASE_NO_V1 = "https://openrouter.ai/api";

/** pi's fallbacks for a model whose real values acpx does not know. Named so the
 *  two "we are guessing" sites are visible instead of buried in a literal. */
const PI_FALLBACK_CONTEXT_WINDOW = 128_000;
const PI_FALLBACK_MAX_TOKENS = 16_384;

/** pi's per-1M rate block. Required by pi even when unknown — see the note on
 *  {@link buildPiCatalogueEntry}. */
type PiEntryCost = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** pi's rates are USD per 1M tokens — the same unit `ModelBilling` states. A rate
 *  acpx does not know becomes 0 ONLY because pi cannot represent "unknown"; see
 *  the note on {@link buildPiCatalogueEntry}. */
const piRate = (value: number | null | undefined): number => value ?? 0;

function piCostFrom(billing: ModelBilling | undefined): PiEntryCost {
  return {
    input: piRate(billing?.inPerM),
    output: piRate(billing?.outPerM),
    cacheRead: piRate(billing?.cacheReadPerM),
    cacheWrite: piRate(billing?.cacheWritePerM),
  };
}

/**
 * The catalogue entry for a model pi genuinely does not know — built from
 * **acpx's own OpenRouter cache**, keyed by the determining id, never composed
 * (brick 6253611b).
 *
 * ## 🛑 WHY A ZERO `cost` BLOCK IS WRITTEN FOR AN UNPRICEABLE MODEL
 *
 * The honest-looking move — omit `cost` when no price is known — **crashes pi on
 * the first turn.** Measured 2026-09-07 by calling pi's own exported
 * `calculateCost` (pi 0.84.4): with a priced model it returns `0.00123861`; with
 * `cost` absent it throws **`TypeError: Cannot read properties of undefined
 * (reading 'tiers')`**, because the `?? []` there guards a missing `tiers`, not a
 * missing `cost`. pi's schema marks `cost` OPTIONAL, so such an entry **validates
 * in and is then dereferenced** — it would pass every schema-shaped check and
 * fail at runtime, on the rarest path.
 *
 * **pi has no representation for "unknown", so the zero is an internal necessity
 * of pi's data model — NOT a claim.** The fact that the price is unknown is
 * carried in acpx's own provenance field (`src/models/cost-provenance.ts`) and is
 * what any human-facing surface renders. **A zero must never be PRESENTED as a
 * cost; that is the defect this brick removes, and re-introducing it one level up
 * by suppressing the block would trade a wrong number for a broken session.**
 *
 * ## `reasoning` IS READ FROM THE ROW; `thinkingLevelMap` IS DELIBERATELY ABSENT
 *
 * These two look like one decision and are not (brick 98ed1041). pi derives the
 * whole thinking ladder from this entry, so both fields set a user-visible depth
 * control, but they are known to VERY different confidence:
 *
 *  - **`reasoning` was hard-coded `true`, which is not a measurement at all** —
 *    it is the same class of frozen constant as the deleted `PI_WIRE_DEPTH_LADDER`,
 *    one field over. pi's rule is `reasoning === false ⇒ the ladder is `["off"]``,
 *    so a hard `true` advertises five thinking rungs on a model that cannot think.
 *    Measured 2026-09-08: of the **66** acpx slugs pi does not know (426 vs 363),
 *    **44** have no `reasoning` block in acpx's own OpenRouter cache. Checked
 *    against the 360 models BOTH catalogues carry, "acpx has a `reasoning` block"
 *    agrees with pi's own flag **352/360**.
 *    ⚠️ Downgraded ONLY on a row acpx actually has. All four disagreements in the
 *    strip-direction are router pseudo-models (`openrouter/auto`, `auto-beta`,
 *    `free`, `fusion`) — no fixed underlying model, so acpx legitimately carries
 *    no `reasoning` while pi says `true`. Reading a MISSING ROW as "does not
 *    reason" would strip every rung from exactly those.
 *
 *  - **`thinkingLevelMap` is NOT derived, and that is a decision, not an
 *    omission.** It could be: acpx's cache carries `reasoning.supported_efforts`,
 *    and the derivation reproduces pi's own map for `~google/gemini-flash-latest`
 *    exactly. But measured across every model both catalogues carry, it agrees on
 *    only **142 of 151** — and the population it would actually serve is **6
 *    models**, the only slugs among those 66 that carry `supported_efforts` at
 *    all. ⇒ a table that is wrong ~6% of the time where it CAN be checked, applied
 *    to six models where it CANNOT, carrying acpx's confidence. That is the trade
 *    5000f0bb exists to refuse: *a gap is a gap; an invented value is a lie that
 *    reads like a measurement.* Without a map pi applies its own no-map default
 *    (every level but `xhigh`), which is pi's behaviour rather than acpx's guess.
 *
 * ⚠️ **DO NOT "FINISH THE JOB" BY DERIVING THE MAP HERE.** It looks like the
 * obvious completion of the line above it and it is the bug. If it is ever worth
 * doing, the honest form is to carry the derivation's PROVENANCE to the surface
 * that renders the control, not to write a guess into pi's catalogue where it is
 * indistinguishable from the model's own declaration.
 */
function buildPiCatalogueEntry(
  modelId: string,
  env: NodeJS.ProcessEnv,
  baseUrl: string,
): PiCatalogueModel {
  const priced = lookupOpenRouterPricing(modelId, env, baseUrl);
  return {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    // A `models.json` model definition's own `baseUrl` BEATS the provider-level one
    // in pi (`modelFromJson`), so this must be the configured base too.
    baseUrl,
    provider: "openrouter",
    // `priced === null` ⇒ acpx has no row and therefore no opinion; keep pi's
    // optimistic default rather than reading absence as a negative.
    reasoning: priced ? priced.reasons : true,
    input: ["text"],
    cost: piCostFrom(priced?.billing),
    contextWindow: priced?.contextLength ?? PI_FALLBACK_CONTEXT_WINDOW,
    maxTokens: priced?.maxTokens ?? PI_FALLBACK_MAX_TOKENS,
  };
}

/**
 * The model's row in acpx's OpenRouter cache. Synchronous and network-free by
 * construction: this runs on the session-spawn path, where a fetch would put a
 * network hop in front of every session create.
 */
function lookupOpenRouterPricing(
  modelId: string,
  env: NodeJS.ProcessEnv,
  baseUrl: string,
): {
  billing: ModelBilling;
  contextLength: number | null;
  maxTokens: number | null;
  reasons: boolean;
} | null {
  // The SCOPED env, not the process's: see defaultCatalogueCachePath (brick ff298f02).
  // …and a cache filled from another base is cold (M1).
  const snapshot = readOpenRouterCacheSync(defaultCatalogueCachePath(env), baseUrl);
  const row = snapshot?.models.find((model) => model.id === modelId);
  if (!row) {
    return null;
  }
  const billing = deriveBilling(row);
  return {
    billing,
    contextLength: typeof row.context_length === "number" ? row.context_length : null,
    // The OUTPUT cap, which is a different number from the context window — for
    // `qwen/qwen3.8-flash` they are 131,072 and 1,000,000, and pi's own bundled
    // entry agrees exactly. Using `context_length` for both would hand pi a
    // nonsensical completion bound.
    maxTokens:
      typeof row.top_provider?.max_completion_tokens === "number"
        ? row.top_provider.max_completion_tokens
        : null,
    // ⚠️ ONLY MEANINGFUL BECAUSE THE ROW EXISTS. A `null` return above means acpx
    // has no row at all and therefore no opinion — the caller must keep pi's
    // optimistic default, not read absence as "does not reason". See the note on
    // {@link buildPiCatalogueEntry}.
    reasons: (row as { reasoning?: unknown }).reasoning != null,
  };
}

type PiCatalogueModel = {
  id?: string;
  api?: string;
  baseUrl?: string;
  [key: string]: unknown;
};

/**
 * pi's cached OpenRouter catalogue from the BOX agent dir — the dir resolved by
 * {@link resolveBoxPiAgentDir}, handed in rather than re-derived (brick://cb214e48).
 *
 * An empty result is a legitimate state (pi has never run on this box), not an
 * error: the bundled catalogue still resolves, so the session simply gets the
 * provisioned slug on top of it.
 */
/**
 * THE box overlay (brick d406ec77, D1): the box's own `models-store.json`
 * `openrouter` models when there are any, ELSE pi's own refreshed block kept by
 * the last complete knowledge read (an invalid or absent block is `[]`, i.e. no
 * overlay). A non-empty box store always wins, so a box that has one is unchanged;
 * a box with an empty one gets the same shape, from pi's own data.
 */
function resolvePiOverlayModels(boxAgentDir: string, env: NodeJS.ProcessEnv): PiCatalogueModel[] {
  const own = readBoxPiOpenRouterModels(boxAgentDir);
  return own.length > 0 ? own : (readPiKeptOpenRouterModels(env) as PiCatalogueModel[]);
}

function readBoxPiOpenRouterModels(boxAgentDir: string): PiCatalogueModel[] {
  try {
    const parsed = JSON.parse(readFileSync(join(boxAgentDir, "models-store.json"), "utf8")) as {
      openrouter?: { models?: unknown };
    };
    const models = parsed.openrouter?.models;
    return Array.isArray(models) ? (models as PiCatalogueModel[]) : [];
  } catch {
    return [];
  }
}

/**
 * Where pi's session JSONL should go once acpx has moved pi's agent dir
 * (brick ac86eb34).
 *
 * ## The defect
 *
 * `PI_CODING_AGENT_DIR` is pi's **data** dir as well as its config dir, so
 * re-pointing it for the primer took the session store with it. The JSONL was
 * still written — measured, so do NOT record this as "pi stopped writing" — but
 * into the throwaway per-session directory, which is removed at close. **pi's
 * per-message JSONL is IR-3's SECOND authority for pi**, so every pi served-model
 * claim was left resting on one leg.
 *
 * ## ⚠️ WHY THE OBVIOUS FIX IS WRONG, AND IT WOULD HAVE PASSED A PATH CHECK
 *
 * pi honours `PI_CODING_AGENT_SESSION_DIR` (`main.js:530`; precedence
 * `--session-dir` > env > `settings.json.sessionDir`) — but it treats it as the
 * **FINAL directory**, not as a root under which it appends `--<cwd>--`.
 * Measured with real turns: pointed at a store ROOT, pi writes the JSONL **FLAT**
 * into it. IR-3 reads at `<store>/sessions/--<cwd-with-slashes-as-dashes>--/`, so
 * the root form leaves the authority just as dead while making the directory look
 * correct.
 *
 * So the variable is pointed at the **cwd-mangled subdirectory** — the exact path
 * an un-overridden pi would have used.
 *
 * ⚠️ **THE MANGLING IS A VERSION-PINNED MEASUREMENT, NOT A PROPERTY.** It is read
 * from `@earendil-works/pi-agent-core` (bundled with pi-coding-agent **0.84.4**),
 * `dist/harness/session/jsonl/repo.js:13-15`. Same class of fact as the
 * `session/set_model` capability cell that was TRUE and WENT STALE, and as
 * `piWireDepthValue`'s ladder. **RE-MEASURE TRIGGER: when the pinned pi version
 * moves** — re-read `jsonlSessionDirectoryName` and confirm this still matches.
 *
 * ⚠️ **AND THE DIRECTORY MUST EXIST BEFORE pi STARTS.** Measured: with the
 * variable naming a missing directory, pi **HANGS** — rc=124 on a 150 s timeout,
 * **empty stdout AND empty stderr**, no error of any kind. A missing `mkdir` here
 * does not degrade, it wedges the session, and it looks exactly like a slow model.
 */
function resolvePiSessionDir(
  boxAgentDir: string,
  cwd: string | undefined,
  resumeSessionId?: string,
): string | undefined {
  if (!cwd?.trim()) {
    // No cwd, no mangled name. Better to leave pi's default alone than to invent
    // a path: the session still runs, and the JSONL is merely where it is today.
    // ⚠️ The CALLER must still DELETE any inherited value — brick://cb214e48; see
    // `writePiConfigDir`'s `else` branch.
    return undefined;
  }
  const target = join(boxAgentDir, "sessions", jsonlSessionDirectoryName(cwd.trim()));
  try {
    mkdirSync(target, { recursive: true });
    probeWritable(target);
    probeTranscriptAppendable(target, resumeSessionId);
  } catch (error) {
    // ⚠️ REFUSE — DO NOT FALL BACK (P1, brick e9f71106, ruling row (a)). This used to
    // return `undefined`, the caller then deleted `PI_CODING_AGENT_SESSION_DIR`, and pi
    // wrote its JSONL into the per-session temp dir: "degraded but alive" at home, a
    // LOST TRANSCRIPT in a pool pod, whose temp dir dies with the pod. Pointing pi at
    // the unwritable dir is no option either (the hang above). So pi does not start.
    throw new PiSessionStoreUnwritableError({ sessionDir: target, cause: error });
  }
  return target;
}

/**
 * WRITABLE, NOT MERELY PRESENT: a read-only mount (the pool pod's `/data/runtime` view before P1) passes
 * `mkdirSync({recursive:true})` when the directory already exists, so only a real write answers. Create +
 * remove one uniquely named, non-`.jsonl` file — pi-acp's scan of this directory reads `*.jsonl` only.
 */
function probeWritable(dir: string): void {
  const probe = join(dir, `.acpx-write-probe-${process.pid}-${randomUUID()}`);
  writeFileSync(probe, "", { flag: "wx" });
  rmSync(probe, { force: true });
}

/**
 * P1 (F-W1-2): a writable FOLDER does not make the resumed session's own transcript writable — pi appends to
 * that file. When it already exists, open it for append and close it again, writing nothing.
 */
function probeTranscriptAppendable(dir: string, resumeSessionId: string | undefined): void {
  const id = resumeSessionId?.trim();
  if (!id) {
    return;
  }
  const name = findFileWithSuffix(dir, `_${id}.jsonl`);
  if (name) {
    closeSync(openSync(join(dir, name), "a"));
  }
}

/**
 * pi's own session-directory name for a cwd, transcribed from
 * `pi-agent-core` `dist/harness/session/jsonl/repo.js:13-15` (pi 0.84.4):
 *
 * ```js
 * `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`
 * ```
 *
 * Transcribed rather than approximated, because a near-miss produces a directory
 * that exists, is written to, and is not the one IR-3 reads.
 */
function jsonlSessionDirectoryName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * `openrouter/z-ai/glm-5.3-flash` → `z-ai/glm-5.3-flash`.
 *
 * Both harnesses namespace the catalogue by provider, so the ENTRY key is the
 * bare vendor/model while the SELECTOR carries the provider prefix. Writing the
 * prefixed form as the key produces `provider.openrouter.models.openrouter/…`,
 * which the harness never looks up — and the failure is a local "model not
 * found" that reads exactly like the un-provisioned case it was meant to fix.
 *
 * ⚠️ EXPORTED SO THE CREATE-TIME `--model` PRE-FLIGHT CAN ASK THE SAME QUESTION
 * (brick a5eddb8d). `validateSessionModelFlags` must resolve `openrouter/<id>`
 * to the catalogue row `<id>` before looking it up, and that resolution has to be
 * THE SAME RULE the provisioning write applies to the same string a few
 * milliseconds later — otherwise the gate refuses ids the spawn would have
 * provisioned fine, or admits ones it would not. Re-implementing it there is what
 * would let the two drift; importing it is what makes them one fact.
 */
export function stripProviderPrefix(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.startsWith("openrouter/") ? trimmed.slice("openrouter/".length) : trimmed;
}
