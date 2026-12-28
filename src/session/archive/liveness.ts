import fs from "node:fs/promises";
import path from "node:path";
import { atriumDbDirFor } from "../../pod/db-dir.js";
import { podModeVerdictNow } from "../../pod/placement.js";
import { localProofScope } from "../../pod/proof-scope.js";
import { loadSqlite } from "../../pod/sqlite-loader.js";
import { isRecordedPidPossiblyAlive, type RecordPidIdentity } from "../../process-identity.js";
import { readSeatStore, seatFromStore } from "../persistence/seat-store.js";

/**
 * The liveness gate — BRIEF §6.5. A RUN-TIME QUERY, not a static exclude list,
 * re-checked per id immediately before that id's renames.
 *
 * ⚠️ FAILS CLOSED. If a signal cannot be evaluated, the id is LIVE and is skipped
 * — consistent with `record-unparseable`. A guard that cannot run must never
 * read as "nothing to guard against".
 */

export type LivenessVerdict = { live: boolean; signal?: string };

/**
 * `<db dir>/wakeups.db` — the file the archive-liveness gate READS. Never created here: `wakeups.db` is a
 * registered database name, and atrium sets a stray file of that name at the old place aside.
 */
export function wakeupsDbPathFor(hotDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(atriumDbDirFor(hotDir, env), "wakeups.db");
}

export type WakeupLiveness =
  | { status: "absent" }
  | { status: "ok"; ids: ReadonlySet<string> }
  /** Present but unusable — every id is treated as LIVE while this holds. */
  | { status: "unevaluable"; detail: string };

/**
 * One query per RUN, not per id: a non-terminal wakeup row names its target in `callback_url`, in one of
 * two forms.
 *
 * - `/api/sessions/<id>/message` names the SESSION directly.
 * - `/api/seats/<seat>/message` names a SEAT — the canonical self-arm since 2026-10 (brick 068b5ce5; on
 *   2026-12-05 every pending row on all five boxes used it). A fire is delivered to whichever session is the
 *   seat's ACTIVE HOLDER at fire time, so the row is resolved through the seat store
 *   (`readSeatStore` + `seatFromStore`, the access the `favorite` guard uses) and `activeHolderId` is counted
 *   live. ONLY the active holder: a retired holder receives nothing, so archiving it strands no wakeup — this
 *   is acpx-ui's own `wakeupLiveSessionIds` rule. A seat that is unknown or vacant adds nothing.
 *
 * ⚠️ The seat store is read ONLY when at least one seat-addressed row exists, so a box with session-addressed
 * rows alone behaves as it did before. A seat store that cannot be read (malformed file, malformed row for a
 * seat a row names) throws into the catch below and the result is `unevaluable`: every id is live.
 *
 * ⚠️ NON-TERMINAL, NOT "HAS ANY ROW". The rig's `NOTCLOSED-WAKEUP-TERMINAL`
 * fixture is the control for exactly this: its only row is `cancelled`, and an
 * implementation keying on row PRESENCE keeps a session it should archive. The
 * terminal statuses are `completed`, `cancelled`, `dead_letter`.
 */
export async function loadWakeupLiveness(
  hotDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WakeupLiveness> {
  const dbPath = wakeupsDbPathFor(hotDir, env);
  try {
    await fs.access(dbPath);
  } catch {
    // ⚠️ IN POD MODE A MISSING DATABASE IS "CANNOT TELL", NOT "NO WAKE-UPS" (C1.2 rule 5, block A7).
    // The archive job runs on the control pod and finds `wakeups.db` through the directory setting
    // (`atriumDbDirFor`); there the file is moved or not yet mounted far more often than it is truly
    // absent, and "no wake-ups" would archive a session atrium is about to wake. Pod mode is asked as
    // the placement step asks it — `refuse` (a switched host that cannot name its pod) counts as pod
    // mode: fail closed. Outside pod mode a box with no wakeups store has no wakeups, today's
    // evaluated "no" — byte-identical to before.
    if (podModeVerdictNow(env).mode !== "off") {
      return {
        status: "unevaluable",
        detail: `wakeups.db not found at ${dbPath}: in pod mode a missing database is "cannot tell"`,
      };
    }
    return { status: "absent" };
  }
  try {
    const { DatabaseSync: Database } = loadSqlite("wakeups", dbPath);
    const db = new Database(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT callback_url FROM wakeups WHERE status NOT IN ('completed','cancelled','dead_letter')",
        )
        .all() as Array<{ callback_url?: unknown }>;
      return { status: "ok", ids: await liveIdsFromCallbackUrls(hotDir, rows) };
    } finally {
      db.close();
    }
  } catch (error) {
    return { status: "unevaluable", detail: (error as Error).message };
  }
}

/** The first capture of `pattern` in `url`, percent-decoded; `undefined` when the url is not of that form. */
function idInCallbackUrl(pattern: RegExp, url: string): string | undefined {
  const raw = pattern.exec(url)?.[1];
  return raw === undefined ? undefined : decodeURIComponent(raw);
}

/** Split the pending rows' `callback_url`s into the sessions they name and the seats they name, and resolve the seats. */
async function liveIdsFromCallbackUrls(
  hotDir: string,
  rows: ReadonlyArray<{ callback_url?: unknown }>,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  const seatIds = new Set<string>();
  for (const row of rows) {
    const url = typeof row.callback_url === "string" ? row.callback_url : "";
    const sessionId = idInCallbackUrl(/\/api\/sessions\/([^/?#]+)\//, url);
    const seatId = idInCallbackUrl(/\/api\/seats\/([^/?#]+)\//, url);
    if (sessionId !== undefined) {
      ids.add(sessionId);
    }
    if (seatId !== undefined) {
      seatIds.add(seatId);
    }
  }
  if (seatIds.size > 0) {
    await addActiveHolders(hotDir, seatIds, ids);
  }
  return ids;
}

/** One seat-store read for the whole run; a throw (unhealthy file, malformed named row) reaches the caller's catch. */
async function addActiveHolders(
  hotDir: string,
  seatIds: ReadonlySet<string>,
  ids: Set<string>,
): Promise<void> {
  const store = await readSeatStore(hotDir);
  for (const seatId of seatIds) {
    const holder = seatFromStore(store, seatId)?.activeHolderId;
    if (holder) {
      ids.add(holder);
    }
  }
}

/**
 * A liveness test ONLY — never a kill.
 *
 * `EPERM` counts as alive: the process exists and belongs to someone else.
 *
 * ⚠️ A bare pid match is NOT ownership, and this function makes no ownership
 * claim. It is safe here precisely because the consequence of a false "alive" is
 * that a session is KEPT — the conservative direction. Do not lift this helper
 * into any path that signals a pid: acpx signals a recorded pid ONLY through
 * `signalVerifiedProcess` (process-signal.ts), which requires a full birth-identity
 * match in the reader's own pid namespace (brick ae547131).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type PrimaryLivenessProbe = (id: string) => Promise<LivenessVerdict | "unavailable">;

/** `state` values acpx-ui uses for a session that is mid-turn or wedged mid-turn. */
const LIVE_STATES: ReadonlySet<string> = new Set(["working", "red", "interrupted"]);

export function verdictFromStatusBody(body: {
  ownerAlive?: unknown;
  state?: unknown;
}): LivenessVerdict {
  if (body.ownerAlive === true) {
    return { live: true, signal: "owner-alive" };
  }
  if (typeof body.state === "string" && LIVE_STATES.has(body.state)) {
    return { live: true, signal: `state:${body.state}` };
  }
  return { live: false };
}

/**
 * The PRIMARY signal (BRIEF §6.5): `GET <base>/api/sessions/<id>/status` must not
 * report `ownerAlive: true`, nor a `state` of `working` / `red` / `interrupted`.
 *
 * ⚠️ PREFER THIS OVER RE-DERIVING LIVENESS. It is the same judgement acpx-ui itself
 * makes, so the retention job cannot drift from what the UI shows a human.
 *
 * It is ONE of two channels for live state the CLI cannot see for itself; the other
 * is `--exclude-ids <file>` (`LivenessGateOptions.excludedIds`), which the acpx-ui
 * scheduler uses to pass the same knowledge when it invokes the mechanism directly.
 * This probe covers the case where acpx-ui is merely REACHABLE rather than the
 * caller; `--exclude-ids` covers the case where it IS the caller. Neither replaces
 * the on-disk blockers, which run either way.
 */
export function createHttpLivenessProbe(baseUrl: string, timeoutMs = 2_000): PrimaryLivenessProbe {
  return async (id: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/$/, "")}/api/sessions/${encodeURIComponent(id)}/status`,
        { signal: controller.signal },
      );
      if (!response.ok) {
        // 404 means acpx-ui does not know this id — which for a session that is
        // about to be archived is the expected answer, not an outage. Any other
        // non-2xx is an outage and must fall through to the fallbacks, not be
        // read as "not live".
        return response.status === 404 ? { live: false } : "unavailable";
      }
      return verdictFromStatusBody(
        (await response.json()) as { ownerAlive?: unknown; state?: unknown },
      );
    } catch {
      // ⚠️ A CONNECTION FAILURE IS NOT A 404. acpx-ui is restarted routinely (the
      // supervisor relaunches it in 2-5 minutes), and during that window every
      // probe throws. "unavailable" routes to the filesystem fallbacks, which
      // themselves fail closed — so a restart degrades the gate's precision, never
      // its safety.
      return "unavailable";
    } finally {
      clearTimeout(timer);
    }
  };
}

export type LivenessGateOptions = {
  primary?: PrimaryLivenessProbe;
  wakeups: WakeupLiveness;
  /**
   * Live-state exclusions supplied by the CALLER — `--exclude-ids <file>`, one id
   * per line. The acpx-ui scheduler's channel into this gate.
   *
   * 🛑 THE DIVISION OF LABOUR IS THE LOAD-BEARING HALF, because this is exactly the
   * seam where each side would assume the other handled it:
   *
   * - **acpx-ui owns ONLY what needs a LIVE PROCESS** — owner liveness, the
   *   executor lease, non-terminal `wakeups.db` rows, `GET /api/sessions/:id/status`.
   *   Those are unavailable to a CLI invocation, which is the entire reason this
   *   flag exists.
   * - **The CLI owns everything derivable from ON-DISK state** — the manifest fold,
   *   `effectiveEndedAt`, the `recently-restored` grace period, templates,
   *   favorites, the delivery family for T1-T3, the 60-minute quiet window,
   *   `record-unparseable`. NONE of that may be taken from the caller: two sources
   *   of truth for one on-disk fact is how they drift.
   *
   * ⚠️ AN ABSENT FLAG MEANS "NO LIVE-STATE EXCLUSIONS KNOWN", NOT "NO EXCLUSIONS
   * APPLY". Every on-disk blocker above still runs — which is what makes
   * `acpx sessions archive` fully usable standalone with no scheduler behind it,
   * as D1 requires.
   */
  excludedIds?: ReadonlySet<string>;
};

/**
 * Evaluate liveness for one id, at APPLY time.
 *
 * ⚠️ RE-VALIDATE AGAINST THE LIVE RECORD, NOT AGAINST THE PLAN. `deliveryBlock` and `pid`
 * must be read immediately before the renames; that is the difference between a
 * safe run and one acting on a snapshot minutes old — and it is what makes a
 * just-restored session (whose files were renamed seconds ago) safe against a
 * retention run that planned to archive it.
 */
export async function evaluateLiveness(
  id: string,
  /** Why the id's delivery files block it (`undeliveredWork`, `retention.ts`); `undefined` when nothing does. */
  deliveryBlock: string | undefined,
  pid: number | undefined,
  options: LivenessGateOptions,
  /**
   * ⚠️ GATES THE ACTIVE-SIDECAR SIGNAL, AND IT IS NOT OPTIONAL POLISH. An ORPHAN
   * has no record, so nothing can ever deliver to it — a `.delivery.json` beside an
   * orphan is reseeding something unresumable. Counting it as liveness makes those
   * ids permanently unarchivable (measured: 113 orphans carry one), which is the
   * same carve-out `staticBlockerFor` makes for the `active-delivery-sidecar`
   * blocker. FIXING ONLY ONE OF THE TWO SITES LEAVES THE IDS BLOCKED BY THE OTHER,
   * which is exactly how this would survive a partial fix.
   */
  hasRecord = true,
  /** brick ae547131 §5.3 — with it, `pid` is judged by identity; `unknown` still KEEPS. */
  pidIdentity?: RecordPidIdentity,
): Promise<LivenessVerdict> {
  const reported = await reportedLiveness(id, options);
  if (reported) {
    return reported;
  }
  // ⚠️ A pid compare answers only for THIS host's processes (A-67). A session whose owner may live in a
  // pod this host cannot see is kept — "live" is the conservative side of an archive.
  if (!(await localProofScope(id)).local) {
    return { live: true, signal: "not-local-proof" };
  }
  if (isRecordedPidPossiblyAlive(pid, pidIdentity)) {
    return { live: true, signal: "pid-alive" };
  }
  if (hasRecord && deliveryBlock !== undefined) {
    return { live: true, signal: "active-sidecar" };
  }
  return wakeupVerdict(id, options.wakeups);
}

/** The two signals that come from OUTSIDE this process: the caller's exclusion
 *  list and acpx-ui's status endpoint. */
async function reportedLiveness(
  id: string,
  options: LivenessGateOptions,
): Promise<LivenessVerdict | undefined> {
  // The caller's live-state exclusions win outright: acpx-ui knows things about a
  // running process that no filesystem read can recover.
  if (options.excludedIds?.has(id) === true) {
    return { live: true, signal: "excluded-by-caller" };
  }
  // A reachable acpx-ui that says "live" ends it. One that says "not live" is
  // authoritative only for the two signals only it can see (executor lease, live
  // hub set); the filesystem fallbacks still run afterwards, because they are cheap
  // and they cover the window between acpx-ui's view and disk.
  const primary = await options.primary?.(id);
  return primary != null && primary !== "unavailable" && primary.live ? primary : undefined;
}

function wakeupVerdict(id: string, wakeups: WakeupLiveness): LivenessVerdict {
  // ⚠️ FAILS CLOSED, AND THE BLAST RADIUS IS THE WHOLE RUN ON PURPOSE. A wakeups
  // store that exists and cannot be read makes every id LIVE, so the run archives
  // nothing and says why. That is the doctrine (`record-unparseable`: the error
  // path IS the guard) applied to a signal whose failure is store-wide. An ABSENT
  // store is a different thing entirely — a box with no wakeups genuinely has no
  // pending wakeups, which is an evaluated "no", not an unevaluable signal.
  if (wakeups.status === "unevaluable") {
    return { live: true, signal: "wakeups-unevaluable" };
  }
  if (wakeups.status === "ok" && wakeups.ids.has(id)) {
    return { live: true, signal: "wakeup-pending" };
  }
  return { live: false };
}
