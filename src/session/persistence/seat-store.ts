import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { AcpxOperationalError } from "../../errors.js";
import { assertBoxWideWriteAllowed } from "../../pod/foreign-write-guard.js";
import { isContextAlarmLevel } from "../context-alarm.js";
import { withIdentityFileLock } from "./identity-file-lock.js";
import { isSessionIndexLockHeld, withSessionIndexLock } from "./index-lock.js";
import {
  legacySeatStorePath,
  controlDirIsProvisioned,
  SEAT_STORE_CONTROL_DIR_MISSING_TOKEN,
  isSeatStoreTombstone,
  seatStoreStampState,
  seatStoreFileProblem,
  decideSeatStoreLocation,
  legacyIsTombstone,
  controlStateDir,
  legacySeatStoreLockPath,
  seatStoreTombstonePayload,
  warnSeatStoreClosed,
  warnSeatStoreUnstamped,
  type SeatStoreStampState,
  CLOSED_BY_TOMBSTONE,
  SEAT_STORE_FINISH_FAILED_TOKEN,
  type SeatStoreStampPhase,
  seatStorePath,
  seatStoreStampPath,
  sessionDirOfSeatStorePath,
  seatStoreStampPayload,
  type SeatStoreLocation,
} from "./seat-store-location.js";
import { SEAT_STORE_FILE, SESSION_INDEX_FILE } from "./session-dir-files.js";

/**
 * THE SEAT STORE — the authority for who holds each seat.
 *
 * Placement, path and shape are RATIFIED, not chosen here:
 * `Bricks/0d2b83f0-.../conception/SEAT-STORE.md` (programme owner, 2026-09-28),
 * option (a) — a single-file, acpx-owned store keyed by `seat_id`, living INSIDE
 * `SESSIONS_DIR`, written only by read-modify-write under the `index.json` lock
 * through the one exported helper below. B2's activation write is its FIRST writer.
 *
 * ## Why a separate file at all, stated so it is not re-litigated
 *
 * The pointer used to be derived from holder flags projected into `index.json`.
 * Two measured facts killed that: `index.json` is **1.94 MB, parsed at 25-45 ms,
 * UNCACHED on the `resolveSeat` delivery path, up to twice per delivery** — while
 * this store holding the same 389 seats is **113 KB, parsed in 0.83 ms, one key
 * access**; and `index.json` is itself **rewritten from stale in-memory state by
 * long-running `__queue-owner` processes**, so a routing pointer projected into it
 * inherits that hazard (`SEAT-STORE.md` F4, F5, F6).
 *
 * 🛑 **THE IMMUNITY IS A PROPERTY OF THE WRITE DISCIPLINE, NOT OF THE FILE.**
 * F6's hazard is *"a live process holds a copy in memory and rewrites the whole
 * artefact from it."* A file that **no process caches**, written only by
 * read-modify-write under the lock, cannot be clobbered that way. **The moment any
 * process caches this store and flushes its copy, the hazard is back, in the most
 * load-bearing place in the design.** So: **nothing here memoises the store, and
 * nothing outside it may either.** `readSeatStore` goes to disk every time,
 * deliberately — at 0.83 ms that is not a cost worth a cache.
 *
 * ## The lock is on a PATH, which makes this a convention
 *
 * Writing `seats.json` under `seats.json.lock` (brick ae547131 §6.3; it used to ride
 * `index.json.lock`, `SEAT-STORE.md` F2(i)) is **a convention every writer must
 * honour**, enforced by there being exactly ONE writer (`withSeatStoreWrite`) and
 * nothing else opening this file for writing — never by the lock itself. The lock is
 * strict: a writer that cannot get it within its budget throws `SeatLockTimeoutError`
 * and writes nothing. Pre-0a writers know only the index lock, which is why the hold
 * still takes `index.json.lock` inside (the transitional inner hold) — and a pre-0a
 * writer can still take ITS OWN 2 s proceed-unlocked fallback on that inner lock, a
 * residual that ends once every writer is ≥0a (CONCEPT R3).
 *
 * ## The critical section is bounded STRUCTURALLY, not by an adjective
 *
 * 🛑 "Narrow" that is only prose decays the first time someone adds one convenient
 * read. So the hold's body is **one `seats.json` read and at most one
 * `seats.json` write, and nothing else** — and the mechanism keeping it that way is
 * that **`mutate` returns a VALUE, never a Promise**. A synchronous callback cannot
 * `await`, and every form of record I/O, index I/O, network call, drain, signal and
 * process wait in this codebase is async, so none of them is reachable from inside
 * the hold BY TYPE. That is compiler-enforced, not reviewed. `test/seat-store.test.ts`
 * asserts the type; `test/seat-store-hold.test.ts` (AP11) counts the I/O the hold
 * actually performs and carries a control proving the count is not vacuous.
 *
 * ## 🛑 THE READER FAILS OPEN AND THE WRITER FAILS CLOSED — AND THAT ASYMMETRY IS
 * DELIBERATE. DO NOT "FIX" IT INTO SYMMETRY.
 *
 * The reader RETURNS rather than throws for an unhealthy file; `withSeatStoreWrite`
 * REFUSES to write over one (`SeatStoreUnwritableError`). Each leg fails in the
 * direction that is recoverable:
 *
 * - a reader that failed closed would make the whole box **unroutable over one bad
 *   byte** — every delivery on every seat, for a defect in one row;
 * - a writer that failed open would **destroy the authority**.
 *
 * 🛑 **BUT "FAILS OPEN" MEANS *ROUTING CONTINUES VIA THE MIRROR*, NEVER *THE STORE IS
 * SILENTLY EMPTY*** — and an earlier version of this module got that wrong, which is
 * finding F1. It returned a plain empty store for a corrupt file, so a lookup found
 * the seat in neither `seats` nor `malformedSeatIds` and answered **ABSENT** — and the
 * refusal then told an operator whose file was present and corrupt to *"run the
 * backfill"*, which **cannot repair corruption** and refuses to run against a
 * malformed store. A confident instruction to do the wrong thing is worse than an
 * error. The file's own state now travels on `SeatStore.fileState`, so absent,
 * malformed and unreadable stay three distinct answers with three distinct remedies.
 *
 * ⚠️ **THIS STORE IS THE ONE ARTIFACT IN THE DESIGN WITH NO RECOVERY PATH, AND THAT
 * IS WHY.** Everything else here is a projection: `index.json`, the index entries, the
 * `holder_active` mirror, the archive projections — all rebuildable from the records
 * that remain. **These seven fields are rebuildable from nothing.** Two of them
 * specifically cannot be reconstructed even in principle: `active_holder_id`, because
 * a mirror that disagreed with it is by definition not evidence of what it said; and
 * `next_ordinal`, because a re-minted counter RE-ISSUES labels, and "a number is never
 * re-issued" is the one guarantee Daniel stated outright (D4a). A rebuilt index costs a
 * scan; a rebuilt seat store costs the guarantee.
 *
 * ## Scaling — the ceiling is inherited rather than rediscovered
 *
 * Read-modify-write is **O(ALL SEATS) per write**: one JSON object, so every write
 * parses and rewrites every seat. At 389 seats that is 113 KB / 0.83 ms, and seat
 * writes are human/agent-frequency, so it is not a problem — `SEAT-STORE.md` §2(a)
 * rejected per-seat files for reasons that still stand, and names **~10 MB**
 * (~35,000 seats at ~290 bytes each) as the revisit point.
 * ⚠️ **What would break it EARLIER than size is FREQUENCY.** If anything ever
 * activates on a loop, the O(all seats) rewrite becomes a hot path and the
 * per-seat-file option has to be re-argued on new evidence. Neither condition is
 * near today; both are measurable, and neither is a date.
 */

/** The store's filename inside `SESSIONS_DIR`.
 *
 * Re-exported from `session-dir-files.ts` rather than defined here, so there is ONE
 * definition in the repo and every enumerator of `SESSIONS_DIR` consults the same
 * registry. A filename hand-copied per call site is §E72's shape — and worse, a
 * deny-list that spells it breaks again the next time a file joins that directory. */
export { SEAT_STORE_FILE, seatStorePath };

/**
 * A seat. **THE FIELD SET IS CLOSED AND COMPLETE AT SEVEN** — Daniel, 2026-09-28
 * (`Bricks/346ae7cf-.../decision/DECISION.md` §3, Cluster A requirement 1).
 *
 * Struck, with his reasons on the record: `state`, `default_options`,
 * `default_cwd`, `description`, `total_cost`, `holder_count`. His governing
 * principle, verbatim: *"a seat is just something which ties together seat holders
 * and everything else regarding configuration and passing on configurations should
 * be something which we need to take care of doing the handover."*
 *
 * 🛑 **NOTHING BEHAVIOURAL, NOTHING CONFIGURATION-SHAPED, NOTHING DERIVABLE GOES
 * ON A SEAT — AND A PROPOSAL TO ADD A FIELD IS ANSWERED ON BRICK `346ae7cf`, NOT
 * HERE.** Two live consequences a reader will otherwise try to "fix":
 *
 * - **There is no `state` field, and that is not an omission.** The seat's state IS
 *   its current holder's state; `activeHolderId === null` is the whole vacancy rule.
 *   `closedAt` is a different fact (the seat abolished) and does not reintroduce
 *   one.
 * - **There is no divergence counter.** A per-seat `mirror_divergences` field was
 *   ruled in and then WITHDRAWN on 2026-09-28T13:30Z — an eighth field for a
 *   diagnostic whose whole lifetime is the write-both window, structurally the same
 *   shape as the `holder_count` Daniel struck as derivable. The visible metric is
 *   **derived, never stored**: one structured line at the flip, and a
 *   count-of-currently-divergent-seats computed on demand.
 */
/**
 * The seat's canonical brick link, carrying HOW IT WAS OBTAINED — brick
 * `9984c510`. Before this type existed, `brickId` was a bare `string`, which
 * could only say ABSENT or A REF, so the only honest option under a degraded
 * `brick show` was to withhold the ref — recreating the very defect (F1)
 * writing it fixed. This gives the field a third thing to say: the ref is
 * present AND we know whether `brick show` actually resolved it.
 *
 * ⚠️ **A TYPE CHANGE ON THE EXISTING SLOT, DELIBERATELY NOT A SECOND
 * INDEPENDENT FIELD.** Two independent fields (`brickId` + a new
 * `brickValidated`) would leave every existing read site compiling while
 * silently ignoring the new flag — this repo's own documented, already-paid-
 * for failure (`persisted-seat-contract.ts`: "writes are total, reads are
 * allowlists" lost four `acpx.*` fields exactly that way). A type change
 * makes every read site fail `pnpm run typecheck` BY NAME until repaired, so
 * invariant (i) — an unvalidated ref is never presented as validated
 * anywhere it is copied — is enforced by the compiler, not by diligence.
 *
 * 🔑 **A REAL BOOLEAN HERE, A STATE WORD ON THE HOLDER
 * (`session-management.ts`'s `metadata.brick_validation`) — DELIBERATE, NOT
 * AN INCONSISTENCY TO HARMONISE.** The asymmetry is forced by each field's
 * CARRIER, not by sloppiness: `metadata` is `Record<string,string>`, where
 * `"false"` is a non-empty, TRUTHY string — a boolean-string there would let
 * `if (md.brick_validation)` read the one value meaning "do not trust this"
 * as true. A typed JSON field has no such trap, PROVIDED two things hold —
 * both true here and both load-bearing: every read is an EQUALITY
 * (`row.brick_id_validated === true`, never a bare `if (row.brick_id_validated)`
 * truthiness check), and a malformed value is REJECTED by `isOmittableBoolean`
 * rather than coerced. Collapsing THIS side to a word would be harmless;
 * collapsing the holder side to a boolean-string reintroduces the truthy
 * trap. Rewriting this field's read as truthiness would ALSO break something
 * real — invariant (ii): `undefined` (not-yet-known) and `false`
 * (known-unvalidated) are different facts, and truthiness collapses them.
 */
export type SeatBrickLink = {
  readonly ref: string;
  /** TRUE only where `brick show` RESOLVED the ref. A timeout is not a
   * validation, and absence of this flag ON DISK is UNVALIDATED, never
   * validated-by-assumption (invariant (ii)). */
  readonly validated: boolean;
};

/** Build a {@link SeatBrickLink} from a possibly-empty ref, trimming it the
 * same way every other `brickId`-adjacent site in this codebase does.
 * `undefined`/empty ⇒ `undefined` — "absent", never an empty-string ref. */
export function seatBrickLinkFromRef(
  ref: string | undefined,
  validated: boolean,
): SeatBrickLink | undefined {
  const trimmed = ref?.trim();
  return trimmed ? { ref: trimmed, validated } : undefined;
}

export type SeatRecord = {
  /** Identity. A UUID (C1) — validated at the ORIGIN and nowhere else (D8). */
  seatId: string;
  createdAt: string;
  /** THE AUTHORITY for who holds this seat. A holder that has CLOSED still holds
   * it until a successor is activated (D-SEAT-HOLD). **`null` = vacant** — a
   * non-error state, which no product path writes any more (a close keeps the
   * pointer); it survives on a row the backfill has not yet filled. */
  activeHolderId: string | null;
  /** Monotonic counter. **Only ever increases**; read-incremented inside the write
   * hold so two concurrent activations cannot take the same number. Gaps are
   * LEGAL, repeats are DEFECTS (D4a): the guarantee is that a number is never
   * re-issued, not that none is ever skipped. */
  nextOrdinal: number;
  /** A deliberate SEAT closure — the seat abolished. `null` when open. Distinct
   * from a holder's `closed`, and distinct from vacancy. */
  closedAt: string | null;
  name: string | undefined;
  /**
   * THE SEAT'S CANONICAL BRICK LINK, QUALIFIED BY HOW IT WAS OBTAINED —
   * brick `9984c510`. The field set stays closed at EIGHT (below); this is a
   * TYPE change on the existing `brickId` slot, not a ninth field. See
   * {@link SeatBrickLink} for why a type change was chosen over a second,
   * independent field.
   */
  brickId: SeatBrickLink | undefined;
  /**
   * THE STAR, MOVED HERE FROM THE SESSION RECORD — Daniel's ruling D-STAR
   * (2026-09-30, relayed `Bricks/693ed2a9-.../` 22:09:40Z): *"the star actually
   * belongs to the seat and not to the session."* Cluster A's closed seven-field
   * set is reopened for this ONE additive field only — his decision, not a
   * precedent for an eighth-field proposal to point at.
   *
   * 🛑 TRI-STATE, DELIBERATELY — `undefined` IS A THIRD ANSWER, NOT A COERCED
   * `false`. It means "this row has not been through the favorite migration yet",
   * which is a DIFFERENT fact from "explicitly un-starred". A reader that collapses
   * the two (a first cut of this field did exactly that, caught by the L0
   * 2026-09-30T23:39Z on brick `6adabe72`) makes every currently-starred seat read
   * as unstarred for every box between deploying this field and running
   * `seats backfill`'s migration leg — a real, scheduled-sweep-facing window, not a
   * hypothetical one. `mintSeatRow` and `migrateSeatFavorite` always write an
   * explicit boolean, so `undefined` is reachable only on a row that predates this
   * field or has not yet been migrated — see `parseSeatFromPersisted` and the
   * archiver's `recordBlockerFor` (`retention.ts`) for what a caller must do with
   * that third state: fall back to the record's own legacy `favorite`, never treat
   * it as `false`.
   */
  favorite: boolean | undefined;
  /**
   * THE CONTEXT-ALARM LEVEL, IN PERCENT — Daniel, 2026-10-07 (brick 7f61daf9
   * `decision/DECISION.md` item A, 18:43:18Z: *"Yes, the alarm level should be set per
   * seat."*). He amended his 2026-09-28 closure for this ONE field, by name; the comment
   * below on the plan count still stands for any other proposal.
   *
   * `undefined` = the default (`resolveContextAlarm`); `0` = off; otherwise an integer 1-100. A successor
   * shares it because it shares the seat — that is the whole reason it lives here and not
   * on a holder. `acpx context --alarm` is its writer; `default` writes `undefined`.
   */
  contextAlarm?: number | undefined;
};

type SeatFieldPlan = { readonly persisted: true };

/**
 * ⚠️ COMPILER-FORCED EXHAUSTIVE OVER `SeatRecord` — requirement 1's closed field
 * set expressed as a build failure rather than a comment. Add an eighth field to
 * `SeatRecord` and this object fails `pnpm run typecheck` BY NAME until it is
 * registered, at which point the reader meets the closure rule above. Same
 * mechanism as `full-record-contract.ts`'s `RECORD_FIELD_PLAN`, at seat scope.
 *
 * The COUNT is asserted separately in `test/seat-store.test.ts`, because the
 * compiler can force exhaustiveness but cannot object to the set GROWING — and
 * growing is the thing Daniel closed. Two eighth-field proposals have already been
 * made and withdrawn, so that is a live pressure, not a hypothetical.
 */
export const SEAT_RECORD_FIELD_PLAN = {
  seatId: { persisted: true },
  createdAt: { persisted: true },
  activeHolderId: { persisted: true },
  nextOrdinal: { persisted: true },
  closedAt: { persisted: true },
  name: { persisted: true },
  brickId: { persisted: true },
  favorite: { persisted: true },
  contextAlarm: { persisted: true },
} as const satisfies { [K in keyof Required<SeatRecord>]: SeatFieldPlan };

/**
 * Raised by `seatFromStore` for a seat whose row is PRESENT and unreadable.
 *
 * 🛑 THE WHOLE POINT IS THAT MALFORMED NEVER READS AS ABSENT. D8's shape is that
 * *absent*, *malformed* and *present* are three states collapsed into one value by
 * layers that each pick a different one — and the expensive collapse here is
 * malformed→absent, because a caller told "no such seat" will happily create a
 * seat on top of a row that is still there.
 */
export class MalformedSeatRowError extends Error {
  constructor(
    readonly seatId: string,
    readonly storePath: string,
  ) {
    super(
      `seat ${JSON.stringify(seatId)} is PRESENT in the seat store ${storePath} but its row is malformed. ` +
        `This is not an absent seat and must not be treated as one: the row is still on disk. ` +
        `Repair or remove it deliberately — the store is the authority for this seat's active ` +
        `holder and next ordinal, and nothing else holds either.`,
    );
    this.name = "MalformedSeatRowError";
  }
}

/**
 * The parsed store.
 *
 * `seats` holds every row that parsed. `malformedSeatIds` names every row that did
 * not — **carried and visible, never repaired**, which is D8(4) applied to the
 * store itself. That list is also the derived, non-stored metric: a count of
 * unreadable rows, computed on demand, with nothing accumulating anywhere.
 */
export type SeatStore = {
  readonly seats: ReadonlyMap<string, SeatRecord>;
  readonly malformedSeatIds: readonly string[];
  /**
   * The rows that did not parse, kept EXACTLY AS READ.
   *
   * 🛑 THIS IS A DATA-LOSS DEFENCE, NOT BOOKKEEPING. A write re-emits these
   * verbatim. Without it, one malformed row would be silently DELETED by the next
   * write performed for any other seat — because a mutator naturally builds its
   * next state from `seats`, which by definition excludes them. "Carried, never
   * repaired" has to mean carried across a write, or it means nothing.
   */
  readonly unparsedRows: ReadonlyMap<string, unknown>;
  /**
   * THE STATE OF THE FILE ITSELF, which is a different question from the state of any
   * row in it.
   *
   * - `absent` — no `seats.json`. **NOT an error**: the first `withSeatStoreWrite`
   *   creates it, which on a fresh box is the first `sessions new` after deploy (or
   *   B10's backfill, if it runs first — same helper, same lock).
   * - `ok` — read and parsed. Individual rows may still be malformed; that is
   *   `malformedSeatIds`.
   * - `malformed` — the file exists and its top level does not parse.
   * - `unreadable` — the read itself failed for something other than "not there"
   *   (EACCES, EIO, …).
   *
   * 🛑 THIS EXISTS BECAUSE "MALFORMED NEVER READS AS ABSENT" HELD AT ROW SCOPE AND
   * INVERTED AT FILE SCOPE (F1, found by the test-engineer). A corrupt store used to
   * yield an empty store with zero malformed ids, so a lookup found the seat in
   * neither collection and answered ABSENT — and the refusal then prescribed *"this
   * seat predates the store; run the backfill"* to an operator whose file was present
   * and corrupt. **The backfill mints rows for records that lack them; it cannot
   * repair a malformed file** — so that was not merely an unhelpful message, it was a
   * confident instruction to do the wrong thing.
   *
   * ⚠️ AND THIS IS WHAT "READER FAILS OPEN" ACTUALLY MEANS: routing CONTINUES via the
   * `holder_active` mirror, never *the store is silently empty*. The reader keeps
   * working; it just stops lying about why.
   */
  readonly fileState: "absent" | "ok" | "malformed" | "unreadable";
  /**
   * The store's ABSOLUTE path, carried on the value so that every refusal built from a
   * store can name the file an operator must open (brick `6391b51b`). On a box with
   * more than one session directory a bare `seats.json` — or a UUID — is no address.
   */
  readonly storePath: string;
};

/** A seat id is a UUID (C1). Deliberately anchored and case-sensitive-lowercase:
 * every seat id in existence is a `crypto.randomUUID()`, which is lowercase. */
const SEAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validate a seat reference AT THE ORIGIN — **D8**, and this is the only place it
 * happens (brick b64dfbb3; `ACTIVATION-PROTOCOL.md` §7).
 *
 * 🛑 **REJECTED, NOT REPAIRED. NOT TRIMMED, NOT LOWERCASED, NOT COERCED.** The value
 * that gets written is byte-identical to the value accepted, and an accepted value is
 * a UUID, which by definition has no surrounding whitespace.
 *
 * **A REPAIR AT THE ORIGIN IS WHAT CREATES THE COLLAPSE THIS EXISTS TO PREVENT.**
 * Normalising makes the stored value differ from the submitted one, so the layers
 * downstream end up disagreeing about which of the two they are looking at — and that
 * disagreement is the measured defect: *absent*, *malformed* and *valid* are three
 * states collapsed into one value, with each layer already picking a different one.
 * Measured at `db49b08b` on a whitespace-only seat id: `auth-env.ts:856-861` trims
 * then length-gates it, so it is ABSENT and no `ACPX_SEAT_URL` is emitted, silently;
 * `parseSeatFieldsFromPersistedRecord` type-checks only, so a whitespace string is
 * PRESENT AND VALID and rides onto the record; the index projection carries it
 * verbatim; acpx-ui's PUT boundary rejects it as MALFORMED; and B6's
 * `COALESCE(excluded.seat_id, seat_id)` coerces the absence away. Every layer is
 * individually consistent; jointly they contradict, which is why no single-site review
 * finds it.
 *
 * ⇒ If a malformed value can never ENTER, what each layer would do with one stops
 * mattering. That is why this closes the ORIGIN only, and why it costs nothing: the
 * invariant already held by construction — the sole minter is `crypto.randomUUID()` —
 * so this makes an incidental invariant a stated one rather than constraining anything
 * that works today.
 *
 * ⚠️ `auth-env.ts`'s `.trim()` is RECLASSIFIED, NOT REMOVED: it is a PRESENCE GUARD
 * for the transient creation spawn (where `seatId` is `""`/unset), and it is correct
 * as one because a valid UUID is unaffected by it. It is not the validator.
 */
export function parseSeatRefOrThrow(label: string, value: string): string {
  if (SEAT_ID_RE.test(value)) {
    return value;
  }
  throw new Error(
    `${label} must be a seat id in lowercase UUID form, got ${JSON.stringify(value)}. ` +
      `It is rejected rather than repaired: a seat id is never trimmed, lowercased or ` +
      `otherwise normalised, because a value that is stored differently from how it was ` +
      `submitted is exactly what makes the layers downstream disagree about whether it ` +
      `is absent, malformed or valid. Pass the seat id exactly as the seat store holds it.`,
  );
}

/**
 * Look a seat up. `undefined` means ABSENT; a malformed row THROWS.
 *
 * The signature is the enforcement: a caller cannot accidentally treat "present but
 * unreadable" as "not there", because the two do not share a return value.
 */
export function seatFromStore(store: SeatStore, seatId: string): SeatRecord | undefined {
  if (store.malformedSeatIds.includes(seatId)) {
    throw new MalformedSeatRowError(seatId, store.storePath);
  }
  // 🛑 AN UNHEALTHY FILE MUST NEVER ANSWER "ABSENT" (F1). The row may well be in there;
  // we cannot read it. Returning `undefined` here would send the caller down the
  // "predates the store, run the backfill" path — and the backfill cannot repair a
  // corrupt file, so that is a confident instruction to do the wrong thing.
  if (store.fileState === "malformed" || store.fileState === "unreadable") {
    throw new SeatStoreUnhealthyError(store.fileState, store.storePath);
  }
  return store.seats.get(seatId);
}

/**
 * The store's FILE could not be read, so nothing can be said about any row in it.
 *
 * Distinct from `MalformedSeatRowError` (one bad row in a readable file) and from a
 * genuinely absent seat, because the three demand different actions — which is the
 * whole of F1.
 */
export class SeatStoreUnhealthyError extends Error {
  constructor(
    readonly fileState: "malformed" | "unreadable",
    readonly storePath: string,
  ) {
    super(seatStoreUnhealthyMessage(fileState, storePath));
    this.name = "SeatStoreUnhealthyError";
  }
}

// ─── The C2 carrier: one helper, both legs, never re-derived per call site ────
//
// On-disk spelling is snake_case, following the RECORD leg (`SEAT-STORE.md`
// ratification item 4), so the two functions below are the only place that knows
// how a seat is spelled on disk — exactly as `seat-fields.ts` is for the four
// holder fields on a session record.

type PersistedSeat = {
  seat_id: string;
  created_at: string;
  active_holder_id: string | null;
  next_ordinal: number;
  closed_at: string | null;
  name?: string;
  brick_id?: string;
  /**
   * Brick `9984c510` — OMITTED when `brick_id` is absent. Absent WHILE
   * `brick_id` is present ⇒ the row reads as `{ref, validated:false}` on the
   * way back in (invariant (ii)) — a legacy row that predates this field, not
   * a malformed one; see {@link SeatBrickLink}.
   */
  brick_id_validated?: boolean;
  favorite?: boolean;
  /** Brick 4f3fa88c — OMITTED when the seat uses the default level. */
  context_alarm?: number;
};

/**
 * The ONE place that knows the persisted spelling of a seat.
 *
 * ⚠️ THE ABSENT/NULL DISTINCTION IS DELIBERATE AND LOAD-BEARING. `active_holder_id`
 * and `closed_at` are always WRITTEN, `null` included, because `null` is a value
 * there — "vacant" and "not closed" are facts, and a reader must be able to
 * tell them from a field nobody wrote. `name` and `brick_id` are OMITTED when
 * unset, because for them absence is the fact. `JSON.stringify` drops
 * undefined-valued keys, which is what makes the second half work — so do NOT
 * "tidy" this by building the object with an assign-only-defined helper, which
 * would silently turn the two meaningful nulls into omissions.
 */
export function seatToPersisted(seat: SeatRecord): PersistedSeat {
  return {
    seat_id: seat.seatId,
    created_at: seat.createdAt,
    active_holder_id: seat.activeHolderId,
    next_ordinal: seat.nextOrdinal,
    closed_at: seat.closedAt,
    name: seat.name,
    brick_id: seat.brickId?.ref,
    // Travels WITH the ref, never independently of it — `seat.brickId?.validated`
    // is `undefined` exactly when `seat.brickId` itself is, so the two keys are
    // always omitted or present TOGETHER (brick `9984c510`).
    brick_id_validated: seat.brickId?.validated,
    // OMITTED WHEN UNDEFINED — same shape as `name`/`brick_id` above, not the two
    // meaningful nulls: `undefined` here means "not yet migrated", a fact whose
    // absence IS the fact, not a value nobody wrote. Once `mintSeatRow` or
    // `migrateSeatFavorite` has touched a row it carries an explicit `true`/`false`
    // forever after — this line is what lets that explicit value keep surviving
    // every subsequent whole-store rewrite, exactly as an explicit `name` does.
    favorite: seat.favorite,
    // OMITTED WHEN UNDEFINED, like `name`: absence IS "the default level".
    context_alarm: seat.contextAlarm,
  };
}

/**
 * The parse leg for one row. `undefined` means the row is malformed.
 *
 * ⚠️ STRICT ON EVERY FIELD, and that is the D8 choice rather than laziness: a
 * wrong-typed value anywhere in a routing authority's row makes the row
 * untrustworthy as a whole, and the caller's contract is that malformed is a third
 * state it must handle — so there is nothing to gain by half-admitting a row.
 * `closed_at` must be PRESENT (as `null` or a string), which additionally catches a
 * truncated or partially-written row that happens to still parse as JSON.
 */
/** A field whose `null` is a VALUE, not an absence: present, string or explicit null. */
function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** An OMITTABLE field: absent, or a string. `null` is rejected — it would be a third
 * state for a field whose meaning has only two, and `seatToPersisted` omits rather
 * than nulls precisely so that third state never reaches disk. */
function isOmittableString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

/** An OMITTABLE boolean — absent, or a boolean. A PRESENT wrong-typed value still
 * rejects the row (D8), exactly as a wrong-typed `brick_id` already does — no new
 * failure mode, same discipline one field over. */
function isOmittableBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

/** The ordinal counter. Starts at 1 and only ever increases, so 0 and negatives are
 * not "unset" — they are unreadable, and a store that handed one out would re-issue
 * a label that must never repeat. */
function isOrdinalCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** The five fields a seat cannot mean anything without. Split from the omittable half
 * only to keep each predicate readable at a glance (and under the complexity bound). */
function hasValidRequiredSeatFields(row: Record<string, unknown>): boolean {
  return (
    typeof row.seat_id === "string" &&
    row.seat_id.length > 0 &&
    typeof row.created_at === "string" &&
    isNullableString(row.active_holder_id) &&
    isOrdinalCounter(row.next_ordinal) &&
    isNullableString(row.closed_at)
  );
}

function hasValidOmittableSeatFields(row: Record<string, unknown>): boolean {
  return (
    isOmittableString(row.name) &&
    isOmittableString(row.brick_id) &&
    isOmittableBoolean(row.brick_id_validated) &&
    hasValidContextAlarmField(row)
  );
}

/**
 * `favorite` is PRESENT-AND-BOOLEAN on every row this store has ever written, and
 * ABSENT on every row written before D-STAR — which, on a box that has not yet run
 * `seats backfill`'s migration leg, is every existing seat. Rejecting that absence
 * as malformed would turn every seat on the fleet into `MalformedSeatRowError` the
 * instant this code deploys, before the migration that is supposed to fix it has
 * had a chance to run — `withSeatStoreWrite`'s own read path included, which is
 * what the migration itself calls. So absence is tolerated here — and, per the
 * field's own doc comment, PRESERVED AS `undefined` rather than coerced to `false`:
 * "not yet migrated" and "explicitly un-starred" are different facts, and a caller
 * that cannot tell them apart (the archiver's guard, first built to coerce this to
 * `false` and corrected 2026-09-30T23:39Z) silently unprotects every currently
 * starred seat for as long as the box has not migrated. A PRESENT wrong-typed value
 * still rejects the row, per the same D8 strictness every other field on it gets.
 */
function hasValidFavoriteField(row: Record<string, unknown>): boolean {
  return row.favorite === undefined || typeof row.favorite === "boolean";
}

/** Brick 4f3fa88c — absent (the default), or an integer 0-100. A PRESENT wrong value
 *  rejects the row, the same D8 strictness every other field gets. */
function hasValidContextAlarmField(row: Record<string, unknown>): boolean {
  return row.context_alarm === undefined || isContextAlarmLevel(row.context_alarm);
}

export function parseSeatFromPersisted(raw: unknown): SeatRecord | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const row = raw as Record<string, unknown>;
  if (
    !hasValidRequiredSeatFields(row) ||
    !hasValidOmittableSeatFields(row) ||
    !hasValidFavoriteField(row)
  ) {
    return undefined;
  }
  // The two predicates above have validated every field; the assertions here carry
  // that knowledge across the boolean return, which is the cost of splitting the
  // checks out of this function. Each cast mirrors exactly one check above — change
  // one and change the other.
  return {
    seatId: row.seat_id as string,
    createdAt: row.created_at as string,
    activeHolderId: row.active_holder_id as string | null,
    nextOrdinal: row.next_ordinal as number,
    closedAt: row.closed_at as string | null,
    name: row.name as string | undefined,
    // Invariant (ii), brick `9984c510`: ABSENT `brick_id_validated` reads as
    // UNVALIDATED, never validated-by-assumption — the `=== true` test turns a
    // missing/legacy sibling into `false` rather than `undefined`, so a row
    // written before this field existed is never silently trusted.
    //
    // TE Gap C: routed through `seatBrickLinkFromRef` rather than built
    // inline, so an empty-string `brick_id` — unreachable from any writer
    // here (`seatToPersisted` only ever writes a trimmed, non-empty ref) but
    // reachable from a hand-written store — collapses to `undefined` instead
    // of becoming a truthy link with nothing in it. Without this, `show`
    // rendered `⚠ UNVALIDATED` with no ref, `list` rendered a bare `⚠`, and
    // (d′) could never fill the row at all (`brickId !== undefined` already
    // reads as "has a link").
    brickId: seatBrickLinkFromRef(
      row.brick_id as string | undefined,
      row.brick_id_validated === true,
    ),
    // ABSENT reads as `undefined`, NOT `false` — D8's absent/malformed/valid split
    // does not apply here (absence is a KNOWN, pre-migration state, never an
    // unreadable one), but coercing it to `false` collapses "not yet migrated" and
    // "explicitly un-starred" into one value, which is the defect the L0 caught.
    favorite: row.favorite as boolean | undefined,
    ...contextAlarmFromRow(row),
  };
}

/** PRESENT ONLY WHEN SET: absence is "the default level", and a row read back must
 *  compare equal to the row written — an undefined-valued key would not. */
function contextAlarmFromRow(row: Record<string, unknown>): Pick<SeatRecord, "contextAlarm"> {
  return row.context_alarm === undefined ? {} : { contextAlarm: row.context_alarm as number };
}

function emptyStore(fileState: SeatStore["fileState"], storePath: string): SeatStore {
  return {
    seats: new Map(),
    malformedSeatIds: [],
    unparsedRows: new Map(),
    fileState,
    storePath,
  };
}

/**
 * Parse a store payload. Pure, so every row-level policy above is testable without
 * touching a filesystem.
 *
 * 🛑 A FILE WHOSE TOP LEVEL DOES NOT PARSE RETURNS `fileState: "malformed"`, NOT AN
 * INDISTINGUISHABLE EMPTY STORE. There are no rows to attribute, so
 * `malformedSeatIds` is legitimately empty — which is exactly why the FILE's state
 * has to be carried separately (F1). An empty store and a corrupt one demand
 * different actions, and the earlier shape made them the same value.
 *
 * **That is a READ policy only.** Writing over such a file would destroy every seat
 * in it, so `withSeatStoreWrite` refuses instead; see `SeatStoreUnwritableError`. The
 * split matters: a reader that fails closed makes the whole box unroutable over one
 * bad byte, while a writer that fails open destroys the authority. Each leg fails in
 * the direction that is recoverable.
 */
export function parseSeatStore(payload: string, storePath: string): SeatStore {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return emptyStore("malformed", storePath);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return emptyStore("malformed", storePath);
  }
  const seats = new Map<string, SeatRecord>();
  const malformedSeatIds: string[] = [];
  const unparsedRows = new Map<string, unknown>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const seat = parseSeatFromPersisted(value);
    // The key IS the identity, so a row whose `seat_id` disagrees with its key is
    // malformed however well-formed it looks on its own: one of the two is wrong and
    // nothing here can tell which.
    if (!seat || seat.seatId !== key) {
      malformedSeatIds.push(key);
      unparsedRows.set(key, value);
      continue;
    }
    seats.set(key, seat);
  }
  return { seats, malformedSeatIds, unparsedRows, fileState: "ok", storePath };
}

/**
 * Read the store from disk. **No cache, by design** — see the header.
 *
 * A MISSING FILE IS AN EMPTY STORE. That is not the same as an unreadable one; see
 * `parseSeatStore` for the read/write asymmetry.
 */
export async function readSeatStore(sessionDir: string): Promise<SeatStore> {
  return (await readSeatStoreResolved(sessionDir)).store;
}

type ResolvedSeatStore = {
  readonly store: SeatStore;
  readonly location: SeatStoreLocation;
  /** The bytes of the file that was read, when one was (for the migration — no second read of the legacy file). */
  readonly payload: string | undefined;
  /** The stamp's state as read; a write that finds it `migrating` (or absent) owes the migration's closing steps. */
  readonly stamp: SeatStoreStampState;
};

/** `readFile`, with the ENOENT / other split every reader needs. */
async function readStoreFile(
  file: string,
  absentPath: string,
): Promise<{ store?: SeatStore; payload?: string }> {
  try {
    const payload = await fs.readFile(file, "utf8");
    return { payload, store: parseSeatStore(payload, file) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // (a) STORE ABSENT — not an error. The first write creates the file.
      return { store: emptyStore("absent", absentPath) };
    }
    // (c) UNREADABLE (EACCES, EIO, …) — THE READER DOES NOT THROW, and that is what
    // "reader fails open" means: routing continues via the `holder_active` mirror
    // rather than the whole box becoming unroutable over one bad permission bit. What
    // it must NOT do is pretend the store is empty, so the state travels with the
    // result and every caller can tell the two apart.
    return { store: emptyStore("unreadable", file) };
  }
}

/** Rule 3 of `seat-store-location.ts`: nothing is trusted. The answer is `unreadable`, loudly — never an empty store. */
function failClosed(
  sessionDir: string,
  reason: string,
  stamp: SeatStoreStampState,
): ResolvedSeatStore {
  warnSeatStoreClosed(sessionDir, reason);
  const file = seatStorePath(sessionDir);
  return {
    store: emptyStore("unreadable", file),
    location: { kind: "closed", file },
    payload: undefined,
    stamp,
  };
}

/** Read the legacy file for the pre-init world / the refused-file degraded mode; a tombstone there is closed. */
async function readViaLegacy(
  sessionDir: string,
  kind: "legacy-fallback" | "legacy-refused",
  stamp: SeatStoreStampState,
): Promise<ResolvedSeatStore> {
  const legacy = legacySeatStorePath(sessionDir);
  const read = await readStoreFile(
    legacy,
    kind === "legacy-fallback" ? seatStorePath(sessionDir) : legacy,
  );
  if (read.payload !== undefined && isSeatStoreTombstone(read.payload)) {
    return failClosed(sessionDir, CLOSED_BY_TOMBSTONE, stamp);
  }
  return { store: read.store!, location: { kind, file: legacy }, payload: read.payload, stamp };
}

/**
 * Read the store by the rules of `seat-store-location.ts` (`decideSeatStoreLocation`, shared with the locators), READ FIRST: the
 * store file's own read tells whether it exists, so the common case is ONE read of the store file (AP11's bound) plus the stamp
 * and a peek at the legacy file's head.
 */
function storeFileUnreadable(read: { store?: SeatStore; payload?: string }): boolean {
  return read.payload === undefined && read.store?.fileState !== "absent";
}

/** Once a stamp says acpx owns the control directory: what is wrong with the directory or the store file themselves. */
async function problemOnceOwned(
  sessionDir: string,
  stamp: SeatStoreStampState,
): Promise<string | undefined> {
  const owned = stamp === "migrated" || stamp === "migrating";
  return owned ? await seatStoreFileProblem(sessionDir) : undefined;
}

async function readSeatStoreResolved(sessionDir: string): Promise<ResolvedSeatStore> {
  const file = seatStorePath(sessionDir);
  const first = await readStoreFile(file, file);
  const stamp = await seatStoreStampState(sessionDir);
  if (storeFileUnreadable(first)) {
    // The store file itself could not be read (not ENOENT): it is the store and it is broken — never a fallback.
    return { store: first.store!, location: { kind: "store", file }, payload: undefined, stamp };
  }
  const decision = decideSeatStoreLocation({
    storeExists: first.payload !== undefined,
    stamp,
    tombstoned: await legacyIsTombstone(sessionDir),
    strict: controlDirIsProvisioned(),
    problem: await problemOnceOwned(sessionDir, stamp),
  });
  if (decision.kind === "closed") {
    return failClosed(sessionDir, decision.reason, stamp);
  }
  if (decision.kind === "store") {
    return {
      store: first.store!,
      location: { kind: "store", file },
      payload: first.payload,
      stamp,
    };
  }
  if (decision.kind === "legacy-refused") {
    warnSeatStoreUnstamped(sessionDir);
  }
  return await readViaLegacy(sessionDir, decision.kind, stamp);
}

/**
 * D-NAME-HARD-MIGRATION — a seat's NAME is projected onto its holders' index entries, so a
 * seat-store write that changes a name (rename, mint, backfill fill) re-projects the entries of
 * exactly those seats, here, inside the same hold as the write. A RAW edit of `index.json`
 * (every other field of every entry is left byte-for-byte as it stands), temp + rename like the
 * index's own writer. Best-effort: the seat write has already landed, an absent or unparseable
 * index has nothing to patch, and the next index write projects every name from the store
 * regardless — so a failure here is a stale label until then, never a lost seat.
 */
async function reprojectChangedSeatNames(
  sessionDir: string,
  before: ReadonlyMap<string, SeatRecord>,
  after: ReadonlyMap<string, SeatRecord>,
): Promise<void> {
  const changed = changedSeatNames(before, after);
  if (changed.size === 0) {
    return;
  }
  const indexPath = path.join(sessionDir, SESSION_INDEX_FILE);
  try {
    const index = JSON.parse(await fs.readFile(indexPath, "utf8")) as {
      entries?: unknown;
    };
    if (!Array.isArray(index.entries) || !patchEntryNames(index.entries, changed)) {
      return;
    }
    assertBoxWideWriteAllowed("index", indexPath);
    const tempFile = `${indexPath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    await fs.writeFile(tempFile, `${JSON.stringify(index)}\n`, "utf8");
    await fs.rename(tempFile, indexPath);
  } catch {
    // see the doc comment: the next index write projects every name from the store.
  }
}

function trimmedSeatName(row: SeatRecord | undefined): string | undefined {
  return row?.name?.trim() || undefined;
}

/** seat id → its new trimmed name (`undefined` = now nameless), for the seats whose name changed. */
function changedSeatNames(
  before: ReadonlyMap<string, SeatRecord>,
  after: ReadonlyMap<string, SeatRecord>,
): Map<string, string | undefined> {
  const changed = new Map<string, string | undefined>();
  for (const [seatId, row] of after) {
    if (trimmedSeatName(before.get(seatId)) !== trimmedSeatName(row)) {
      changed.set(seatId, trimmedSeatName(row));
    }
  }
  return changed;
}

/** Set or drop `name` on one raw entry; true when the entry moved. */
function setEntryName(entry: Record<string, unknown>, name: string | undefined): boolean {
  if (name === undefined) {
    return Object.hasOwn(entry, "name") && delete entry.name;
  }
  if (entry.name === name) {
    return false;
  }
  entry.name = name;
  return true;
}

/** Patch the raw entries of the changed seats; true when anything moved. */
function patchEntryNames(
  entries: Record<string, unknown>[],
  changed: ReadonlyMap<string, string | undefined>,
): boolean {
  let touched = false;
  for (const entry of entries) {
    const seatId = entry.seatId;
    if (typeof seatId === "string" && changed.has(seatId)) {
      touched = setEntryName(entry, changed.get(seatId)) || touched;
    }
  }
  return touched;
}

/**
 * Raised when a write would destroy a store that exists but could not be read.
 *
 * `AcpxOperationalError`, not a plain `Error` (1dd9ae9a) — this is the WRITE SEAM
 * refusing, and it is thrown from three call sites (`withSeatStoreWrite`,
 * `refuseUnwritableStore` in `seats-command.ts`, and the backfill's own preflight),
 * only one of which previously wrapped it with a code. `SEAT_STORE_UNWRITABLE` is
 * REUSED verbatim from `seats-command.ts`'s established `SeatMutationRefusalCode` —
 * the code names WHICH SEAM refused, not which verb called it, so every raise site
 * carries the same code and the message text is unchanged either way.
 */
export class SeatStoreUnwritableError extends AcpxOperationalError {
  constructor(
    readonly filePath: string,
    readonly fileState: "malformed" | "unreadable",
  ) {
    super(
      `refusing to write the seat store at ${filePath}: writing would DESTROY every seat ` +
        `in it. This store is the authority for each seat's active holder and next ordinal — ` +
        `nothing else holds them, so unlike index.json it cannot be rebuilt from a ` +
        `projection, and restarting ordinals would re-issue labels that must never repeat. ` +
        `Do not delete it to clear this error. ${seatStoreUnhealthyMessage(fileState, filePath)}`,
      { outputCode: "RUNTIME", detailCode: "SEAT_STORE_UNWRITABLE", origin: "runtime" },
    );
  }
}

const SEAT_LOCK_BUDGET_MS = 20_000;
const SEAT_LOCK_STALE_MS = 15_000;

export function seatStoreLockPath(sessionDir: string): string {
  return `${seatStorePath(sessionDir)}.lock`;
}

/**
 * `seats.json.lock` could not be acquired within its budget (brick ae547131 §6.3). Fails CLOSED like
 * `SeatStoreUnwritableError`: the seat store's compare-and-swap is never run unlocked.
 */
export class SeatLockTimeoutError extends AcpxOperationalError {
  readonly code = "seat-lock-timeout";
  constructor(lockPath: string, holder: string) {
    super(
      `seat store lock ${lockPath} is held by ${holder} for over ${SEAT_LOCK_BUDGET_MS} ms; ` +
        `refusing to write the seat store unlocked`,
      {
        outputCode: "RUNTIME",
        detailCode: "SEAT_LOCK_TIMEOUT",
        origin: "runtime",
        retryable: true,
      },
    );
  }
}

/**
 * The lock order is seats.json.lock → index.json.lock, always (brick ae547131 §6.3). Taking the seat
 * lock while an index lock is held in this async context is a deadlock-in-waiting against a writer
 * taking them in the documented order, so it throws instead of waiting.
 */
export class LockOrderError extends Error {
  readonly code = "lock-order";
  constructor() {
    super("seats.json.lock must be taken before index.json.lock, never inside an index-lock hold");
  }
}

/** A no-op mutation: the hold is taken, the store is read, and NOTHING is written.
 * Distinct from writing an unchanged store — an O(all seats) rewrite that changes
 * nothing is pure cost, and on a missing store it would also create the file. */
export const SEAT_STORE_NO_CHANGE = { kind: "no-change" } as const;

export type SeatStoreMutation =
  | typeof SEAT_STORE_NO_CHANGE
  | { readonly kind: "write"; readonly seats: ReadonlyMap<string, SeatRecord> };

async function writeSeatStoreAtomically(
  filePath: string,
  seats: ReadonlyMap<string, SeatRecord>,
  unparsedRows: ReadonlyMap<string, unknown>,
): Promise<void> {
  assertBoxWideWriteAllowed("seat-store", filePath);
  // Per-call randomUUID for the reason `writeSessionIndex` documents:
  // `${pid}.${Date.now()}` alone is NOT unique, so two writes from this process in
  // the same millisecond build the identical temp path, the first rename wins and
  // the second hits ENOENT — turning a concurrent write into a thrown error.
  const tempFile = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const payload: Record<string, unknown> = {};
  // Malformed rows first, then parsed ones — so a parsed row always wins a key
  // collision, and a row the caller has legitimately repaired replaces its own
  // unparsed predecessor instead of being shadowed by it.
  for (const [seatId, raw] of unparsedRows) {
    payload[seatId] = raw;
  }
  for (const [seatId, seat] of seats) {
    payload[seatId] = seatToPersisted(seat);
  }
  const ordered: Record<string, unknown> = {};
  for (const seatId of Object.keys(payload).toSorted()) {
    ordered[seatId] = payload[seatId];
  }
  await fs.writeFile(tempFile, `${JSON.stringify(ordered)}\n`, "utf8");
  // temp + rename, the shape `writeSessionIndex` already uses: no reader ever
  // observes a partially-written store, so no individual artefact is ever torn. The
  // torn states this design must survive are BETWEEN artefacts, never inside one (D4).
  await fs.rename(tempFile, filePath);
}

/**
 * THE ONE WRITER OF THE SEAT STORE. Every mutation goes through here.
 *
 * Takes the `index.json` lock, reads the store **fresh from disk inside the hold**,
 * hands it to `mutate`, and writes back whatever `mutate` asks for — one read, at
 * most one write, one hold.
 *
 * 🛑 **`mutate` RETURNS A VALUE, NEVER A PROMISE, AND THAT IS THE BOUND.** It cannot
 * `await`, so it cannot perform record I/O, index I/O, a network call, a drain, a
 * signal, a process wait or notice composition inside the hold — all of those are
 * async here. Making this signature `async` would delete a compiler-enforced
 * guarantee and replace it with a comment asking people to be careful. **If you want
 * to await inside `mutate`, the work belongs OUTSIDE the hold** — which is exactly
 * where the activation protocol puts its record writes and its index projection
 * (§2.7: the record writes fall between two holds; only the seat row is inside one).
 *
 * 🛑 **NEVER DECIDE FROM A VALUE CAPTURED BEFORE THE LOCK.** The store is read late,
 * inside the hold, and the whole guarantee lives in reading late — the rule
 * `index-overlay.ts`'s contract states for its own group. `mutate` is handed the
 * fresh store for precisely this reason; a mutator that consults an earlier snapshot
 * is a lost update waiting for a second writer.
 *
 * **To ABORT without writing, throw from `mutate`** — nothing is written and the lock
 * is released, which is how the activation's compare-and-swap refuses when a
 * concurrent activation won. To finish cleanly without writing, return
 * `SEAT_STORE_NO_CHANGE`.
 *
 * `result` comes back to the caller, so a decision taken against the fresh store —
 * the allocated ordinal, say — leaves the hold with it.
 */
export async function withSeatStoreWrite<T>(
  sessionDir: string,
  mutate: (store: SeatStore) => { mutation: SeatStoreMutation; result: T },
): Promise<T> {
  // A-8: before ANY byte — the lock file below is a write too.
  assertBoxWideWriteAllowed("seat-store", seatStorePath(sessionDir));
  if (isSessionIndexLockHeld()) {
    throw new LockOrderError();
  }
  return await underSeatLock(sessionDir, async () => await writeSeatStoreHold(sessionDir, mutate));
}

/** The lock follows the INIT STATE (brick 201a9307). Pod placement before `acpx seats control-init`: the legacy lock beside
 * the legacy file, and `control/` is not touched at all. Once a stamp exists, or off pod placement: `control/seats.json.lock`.
 * The state is re-read after the lock is won (init may have run while we waited) and the hold retried under the right lock. */
async function underSeatLock<R>(
  sessionDir: string,
  body: (lockPath: string) => Promise<R>,
): Promise<R> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lockPath = await seatLockPathNow(sessionDir);
    const outcome = await withSeatLock(sessionDir, lockPath, async () => {
      if ((await seatLockPathNow(sessionDir)) !== lockPath) {
        return RETRY_HOLD;
      }
      return { value: await body(lockPath) };
    });
    if (outcome !== RETRY_HOLD) {
      return outcome.value;
    }
  }
  throw new SeatLockTimeoutError(
    seatStoreLockPath(sessionDir),
    "the seat store init state kept changing",
  );
}

/** Thrown by a write when pod placement has no provisioned `control/` (infra step 1 not done on this box). */
class SeatStoreControlDirMissingError extends AcpxOperationalError {
  constructor(dir: string) {
    super(
      `${SEAT_STORE_CONTROL_DIR_MISSING_TOKEN}: ${dir} is not a directory here. In pod placement infra provisions it ` +
        `(created empty on the control pod, a read-only bind in agent pods) and acpx never creates it, so it cannot silently ` +
        `become a directory a pod can write. Refusing to write the seat store.`,
      { outputCode: "RUNTIME", detailCode: "SEAT_STORE_CONTROL_DIR_MISSING", origin: "runtime" },
    );
  }
}

/** Before a write's first byte: pod placement requires the provisioned directory; elsewhere it is created. */
async function ensureControlStateDir(sessionDir: string): Promise<void> {
  const dir = controlStateDir(sessionDir);
  if (!controlDirIsProvisioned()) {
    await fs.mkdir(dir, { recursive: true });
    return;
  }
  let isDirectory = false;
  try {
    isDirectory = (await fs.stat(dir)).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new SeatStoreControlDirMissingError(dir);
  }
}

const RETRY_HOLD = Symbol("retry-hold");

/** Which lock a seat write takes right now (see `withSeatStoreWrite`). Creates the directory the lock lives in, when allowed. */
async function seatLockPathNow(sessionDir: string): Promise<string> {
  const stamp = await seatStoreStampState(sessionDir);
  const stamped = stamp === "migrating" || stamp === "migrated" || stamp === "error";
  // OUTSIDE the hold, deliberately: directory creation is I/O, and the hold's body is operations on one file and nothing else.
  // The sessions dir always (the index lock lives there); `control/` only where acpx may create it.
  await fs.mkdir(sessionDir, { recursive: true });
  if (!controlDirIsProvisioned() || stamped) {
    await ensureControlStateDir(sessionDir);
    return seatStoreLockPath(sessionDir);
  }
  return legacySeatStoreLockPath(sessionDir);
}

/** brick ae547131 §6.3 — the seat store has its OWN lock. TRANSITIONAL INNER HOLD: the index lock is still taken inside, because
 * pre-0a seat writers (CLIs, and long-lived pre-0a owners via mintSeatRowBestEffort) know only the index lock, and
 * `reprojectChangedSeatNames` rewrites index.json. Kept until every writer is ≥0a (Q3). */
async function withSeatLock<R>(
  sessionDir: string,
  lockPath: string,
  body: () => Promise<R>,
): Promise<R> {
  return await withIdentityFileLock(
    lockPath,
    {
      label: "seat store lock",
      budgetMs: SEAT_LOCK_BUDGET_MS,
      staleMs: SEAT_LOCK_STALE_MS,
      legacyBody: () => ({
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      }),
      makeTimeoutError: (lock, holder) => new SeatLockTimeoutError(lock, holder),
    },
    async () => await withSessionIndexLock(sessionDir, body),
  );
}

/** Pod placement, init under way: the stamp is `migrating` and the store file is not there yet. Writers wait, loudly. */
export class SeatStoreInitInProgressError extends AcpxOperationalError {
  constructor(file: string) {
    super(
      `SEAT_STORE_INIT_IN_PROGRESS: the control store ${file} is not there yet and the stamp says its init is under way ` +
        `(or crashed). Re-run \`acpx seats control-init --pods-recycled\` on the control pod; seat writes resume after it.`,
      {
        outputCode: "RUNTIME",
        detailCode: "SEAT_STORE_INIT_IN_PROGRESS",
        origin: "runtime",
        retryable: true,
      },
    );
  }
}

/**
 * Inside the seat lock: read the store and decide which file this write goes to.
 *
 * - `store`            the store file in `control/`. Write there.
 * - `closed`           the read is `unreadable`, so the write refuses (`SeatStoreUnwritableError`).
 * - `legacy-refused`   an unstamped file sits at the store path: DEGRADED — read and write the legacy file, never the
 *                      planted one (the refusal is already on stderr).
 * - `legacy-fallback`  the box is not initialised. **Pod placement: NO auto-migration** — the write keeps using the LEGACY file,
 *                      exactly as before the deploy, and `control/` is not touched. Why: pods may have planted `control/`
 *                      before the read-only bind landed; only the explicit `acpx seats control-init` (which wipes it, refuses a
 *                      symlinked directory, and runs after the last pod without the bind is gone) may bring `control/` into use.
 *                      With the stamp `migrating` and no store file the write REFUSES (init under way or crashed).
 *                      **Elsewhere (a dev box or a test, no pod can plant)** the first write initialises it inline: the legacy
 *                      bytes are COPIED into `control/seats.json` (temp + fsync + rename, never a hard link), the closing steps
 *                      follow the write; a legacy file that does not parse is not migrated and the write fails closed on it.
 */
async function readForWrite(sessionDir: string): Promise<ResolvedSeatStore> {
  const resolved = await readSeatStoreResolved(sessionDir);
  if (resolved.location.kind !== "legacy-fallback") {
    return resolved;
  }
  if (controlDirIsProvisioned()) {
    if (resolved.stamp === "migrating") {
      throw new SeatStoreInitInProgressError(seatStorePath(sessionDir));
    }
    return resolved;
  }
  if (resolved.payload === undefined || resolved.store.fileState !== "ok") {
    return resolved;
  }
  await copyIntoControl(sessionDir, resolved.payload, "migrating");
  return {
    ...resolved,
    store: { ...resolved.store, storePath: seatStorePath(sessionDir) },
    location: { kind: "store", file: seatStorePath(sessionDir) },
    stamp: "migrating",
  };
}

/** Stamp (`migrating`) first, then the legacy bytes COPIED into the control directory: a temp file created INSIDE `control/`
 * (a new inode, never shared with any other name), fsync'd, renamed into place. NEVER `link()`: a link would import the legacy
 * inode with every other name an agent can give it. "A file appeared meanwhile" cannot happen: the caller holds the control
 * lock and the directory is control-owned. A crash in between leaves a `migrating` stamp and no store file: readers still
 * serve the legacy file, and the next init completes it — idempotent. */
async function copyIntoControl(
  sessionDir: string,
  payload: string,
  phase: SeatStoreStampPhase,
): Promise<void> {
  const target = seatStorePath(sessionDir);
  assertBoxWideWriteAllowed("seat-store", target);
  await writeSeatStoreStamp(sessionDir, phase);
  const tempFile = `${target}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const handle = await fs.open(tempFile, "wx");
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tempFile, target);
  } catch (error) {
    await fs.rm(tempFile, { force: true });
    throw error;
  }
}

async function writeSeatStoreStamp(sessionDir: string, phase: SeatStoreStampPhase): Promise<void> {
  const stampFile = seatStoreStampPath(sessionDir);
  const tempFile = `${stampFile}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tempFile, seatStoreStampPayload(phase), "utf8");
  try {
    await fs.rename(tempFile, stampFile);
  } catch (error) {
    await fs.rm(tempFile, { force: true });
    throw error;
  }
}

function compactStamp(): string {
  return new Date().toISOString().replaceAll(/[-:.]/g, "");
}

/**
 * Migration step (b): the LEGACY file becomes a refusing TOMBSTONE, so even a missing stamp cannot resurrect it.
 *  - absent (a fresh box)       ⇒ the tombstone is created, so nothing is ever read there.
 *  - already a tombstone        ⇒ nothing.
 *  - anything else (the migrated store; or content an agent planted since)  ⇒ its bytes are kept as
 *    `sessions/seats.json.pre-control-<ts>-<hex>` — a name no reader reads, the ROLLBACK COPY — and the tombstone
 *    replaces it (temp + rename; the temp name does not start with `seats.json.`, so no seat-store observer counts it).
 */
async function tombstoneLegacyStore(
  sessionDir: string,
  copyKind: "pre-control" | "overwritten" = "pre-control",
): Promise<string | null> {
  const legacy = legacySeatStorePath(sessionDir);
  assertBoxWideWriteAllowed("seat-store", legacy);
  let existing: string | undefined;
  try {
    existing = await fs.readFile(legacy, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  if (existing !== undefined && isSeatStoreTombstone(existing)) {
    return null;
  }
  let rollbackCopy: string | null = null;
  if (existing !== undefined) {
    rollbackCopy = `${SEAT_STORE_FILE}.${copyKind}-${compactStamp()}-${randomUUID().slice(0, 8)}`;
    await fs.writeFile(path.join(sessionDir, rollbackCopy), existing, {
      encoding: "utf8",
      flag: "wx",
    });
  }
  const tempFile = path.join(sessionDir, `.seats-tombstone.${process.pid}.${randomUUID()}.tmp`);
  await fs.writeFile(tempFile, seatStoreTombstonePayload(rollbackCopy), "utf8");
  try {
    await fs.rename(tempFile, legacy);
  } catch (error) {
    await fs.rm(tempFile, { force: true });
    throw error;
  }
  return rollbackCopy;
}

/** The migration's closing steps, after the store file exists: tombstone the legacy file, THEN upgrade the stamp to `migrated`.
 * The order matters: `migrated` is what makes a missing store file fail closed, and a crash before it leaves `migrating`. */
async function finishMigrationOrThrow(sessionDir: string): Promise<void> {
  await tombstoneLegacyStore(sessionDir);
  await writeSeatStoreStamp(sessionDir, "migrated");
}

/** A writer's version: a failure here is loud and never undoes or fails the write that already landed (retried by the next write). */
async function finishMigration(sessionDir: string): Promise<void> {
  try {
    await finishMigrationOrThrow(sessionDir);
  } catch (error) {
    process.stderr.write(
      `[acpx] ERROR ${SEAT_STORE_FINISH_FAILED_TOKEN}: the seat store moved to ${seatStorePath(sessionDir)} but its closing steps ` +
        `(tombstone of the legacy file, stamp upgrade) failed: ${error instanceof Error ? error.message : String(error)}. ` +
        `They are retried by the next seat write.\n`,
    );
  }
}

/** The writer's own target: the store file, or the legacy file (pod placement before init; the refused-file degraded mode). */
function writeTargetOf(sessionDir: string, location: SeatStoreLocation): string {
  const legacyTarget =
    location.kind === "legacy-refused" ||
    (location.kind === "legacy-fallback" && controlDirIsProvisioned());
  return legacyTarget ? legacySeatStorePath(sessionDir) : seatStorePath(sessionDir);
}

function assertWritable(store: SeatStore): void {
  // 🛑 THE WRITER FAILS CLOSED ON AN UNHEALTHY FILE, and this is the asymmetry's other
  // half: writing over a store whose contents could not be read would DESTROY every
  // seat in it — and unlike `index.json` this file is rebuildable from nothing, since
  // it holds each seat's active holder and next ordinal and nothing else holds either.
  // `absent` is NOT unhealthy: creating the file is exactly what the first write on a
  // fresh box is for.
  //
  // ⚠️ THIS USED TO BE A SECOND `readFile` INSIDE THE HOLD (to tell an absent file
  // from an unparseable one), which quietly broke AP11's "exactly one read and one
  // write" bound on the create path — where the store IS empty, so the extra read
  // always fired. F1's typed `fileState` makes the distinction available from the read
  // already taken, so the bound now holds UNCONDITIONALLY rather than only when the
  // store happens to be non-empty.
  if (store.fileState === "malformed" || store.fileState === "unreadable") {
    throw new SeatStoreUnwritableError(store.storePath, store.fileState);
  }
}

async function writeSeatStoreHold<T>(
  sessionDir: string,
  mutate: (store: SeatStore) => { mutation: SeatStoreMutation; result: T },
): Promise<T> {
  const { store, location, stamp } = await readForWrite(sessionDir);
  // The closing steps are owed whenever the stamp is not `migrated` and the store is (or is about to be) the control one; a
  // box that is not initialised and not in pod placement creates the store file with this write (`fresh`: the stamp goes first).
  const owesFinish = location.kind === "store" && stamp !== "migrated" && store.fileState === "ok";
  const fresh = location.kind === "legacy-fallback" && !controlDirIsProvisioned();
  const { mutation, result } = mutate(store);
  if (mutation.kind === "no-change") {
    await finishIf(sessionDir, owesFinish);
    return result;
  }
  assertWritable(store);
  if (fresh) {
    await writeSeatStoreStamp(sessionDir, "migrating");
  }
  await writeSeatStoreAtomically(
    writeTargetOf(sessionDir, location),
    mutation.seats,
    store.unparsedRows,
  );
  await finishIf(sessionDir, fresh || owesFinish);
  await reprojectChangedSeatNames(sessionDir, store.seats, mutation.seats);
  return result;
}

async function finishIf(sessionDir: string, owed: boolean): Promise<void> {
  if (owed) {
    await finishMigration(sessionDir);
  }
}

// ─── `acpx seats control-init` (brick 201a9307) ─────────────────────────────────────────────────────────────────────

/** `control-init` refused: nothing was changed. */
export class SeatStoreControlInitRefusedError extends AcpxOperationalError {
  constructor(message: string) {
    super(`SEAT_STORE_CONTROL_INIT_REFUSED: ${message}`, {
      outputCode: "RUNTIME",
      detailCode: "SEAT_STORE_CONTROL_INIT_REFUSED",
      origin: "runtime",
    });
  }
}

export type ControlInitResult = {
  readonly action: "initialized" | "already-initialized" | "completed" | "tombstone-restored";
  readonly controlDir: string;
  /** Entries removed from `control/` (names only): whatever was there before init is not trusted. */
  readonly wiped: readonly string[];
  readonly seats: number;
  /** `tombstone-restored` only: the file (in `sessions/`) holding the bytes found where the tombstone should be. EVIDENCE, never read. */
  readonly evidence?: string;
};

async function lstatOrUndefinedAsync(file: string): Promise<import("node:fs").Stats | undefined> {
  try {
    return await fs.lstat(file);
  } catch {
    return undefined;
  }
}

async function readOrUndefined(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Remove the CONTENTS of `dir` — every name: files, hard links, symlinks, subdirectories — and NEVER the directory itself
 * (it may be a bind mount that pods pinned at start; replacing it would leave them an old inode). `keep` spares the lock we hold. */
async function wipeControlContents(dir: string, keep: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await fs.readdir(dir)) {
    if (!keep.includes(name)) {
      await fs.rm(path.join(dir, name), { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed.toSorted();
}

/**
 * THE EXPLICIT CONTROL-SIDE INIT. Control's first use of `control/` trusts nothing that exists there: any pool agent could have
 * created `~/.acpx/control` (a directory with a forged `seats.json`, or a symlink) before the read-only bind landed.
 *
 *  1. `lstat` `control/` must be a REAL directory — a symlink, a file, anything else STOPS (nothing changed). Missing: a STOP in
 *     pod placement (infra creates it, empty, on the control pod); created elsewhere.
 *  2. Its CONTENTS are wiped (never the directory itself), including planted hard links. The command cannot know that the last
 *     pod WITHOUT the bind is gone; the operator says so with `podsRecycled` (ROLL-ORDER makes it a step).
 *  3. The legacy store is COPIED in (temp + fsync + rename inside `control/`, never a hard link), the stamp written, the legacy
 *     file tombstoned (its bytes kept as the rollback copy), the stamp upgraded. No legacy file: an empty store is created.
 *
 * Idempotent and crash-safe: re-running after a crash completes it; on an initialised box it is a no-op and NEVER wipes the
 * live store. After init the code never removes, renames or recreates `control/` itself, only the files inside it.
 */
export async function controlInitSeatStore(
  sessionDir: string,
  options: { podsRecycled: boolean },
): Promise<ControlInitResult> {
  if (!options.podsRecycled) {
    throw new SeatStoreControlInitRefusedError(
      "pass --pods-recycled to confirm that every pod that could write the acpx volume now carries the read-only bind on " +
        "control/ (init wipes whatever a pod without it may have planted there; acpx cannot see that from here)",
    );
  }
  return await underSeatLock(
    sessionDir,
    async (lockPath) => await controlInitHold(sessionDir, lockPath),
  );
}

const refuseInit = (message: string): SeatStoreControlInitRefusedError =>
  new SeatStoreControlInitRefusedError(message);

/** Step 1: `control/` must be a REAL directory. Missing is a STOP in pod placement and created elsewhere. */
async function requireRealControlDir(dir: string): Promise<void> {
  const st = await lstatOrUndefinedAsync(dir);
  if (st === undefined) {
    if (controlDirIsProvisioned()) {
      throw refuseInit(
        `${dir} does not exist: infra creates it, empty, on the control pod before init`,
      );
    }
    await fs.mkdir(dir, { recursive: true });
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const what = st.isSymbolicLink() ? "a symbolic link" : "not a directory";
    throw refuseInit(`${dir} is ${what}; it must be a real directory`);
  }
}

async function initResult(
  action: ControlInitResult["action"],
  sessionDir: string,
  wiped: readonly string[],
  evidence?: string | null,
): Promise<ControlInitResult> {
  const file = seatStorePath(sessionDir);
  return {
    action,
    controlDir: controlStateDir(sessionDir),
    wiped,
    seats: seatCount(await readStoreFile(file, file)),
    ...(typeof evidence === "string" ? { evidence } : {}),
  };
}

/** What init would copy in: the legacy store, or an empty one on a box with none. A tombstone or a store that does not parse STOPS it. */
function payloadForInit(legacyBytes: string | undefined): string {
  if (legacyBytes === undefined) {
    return "{}\n";
  }
  if (isSeatStoreTombstone(legacyBytes)) {
    throw refuseInit(
      "the legacy seats.json is a tombstone but there is no initialised store: copy the rollback copy it names over it first",
    );
  }
  if (parseSeatStore(legacyBytes, "legacy").fileState !== "ok") {
    throw refuseInit(
      "the legacy seats.json does not parse: repair it where it is first (it is not migrated)",
    );
  }
  return legacyBytes;
}

/**
 * WHEN INIT MAY WIPE (ruling of 2026-12-06, round 2): ONLY when NO stamp exists — a first init, after the roll's step 2b. After
 * 2b a valid stamp in `control/` can only have been written by `control-init`, so a stamped `control/` is genuine and its store is
 * NEVER wiped, copied over or rebuilt by init, whatever `sessions/seats.json` says (a pod can overwrite that file at will).
 *  - an unreadable stamp, or a file at the stamp's path that is not a stamp ⇒ STOP, nothing changed;
 *  - a valid stamp but the store file missing or refused (nlink, symlink, not regular) ⇒ STOP (`alreadyInitialized`'s refusal);
 *  - a valid stamp, a sound store, and the TOMBSTONE in place ⇒ `already-initialized`, or `completed` when the stamp is still `migrating`;
 *  - a valid stamp, a sound store, and anything else where the tombstone belongs ⇒ `tombstone-restored`: those bytes move aside
 *    as evidence (`sessions/seats.json.overwritten-<ts>-<hex>`), the tombstone is written again, the stamp becomes `migrated`.
 *    The live store is byte-identical before and after.
 * Returns `undefined` only for "no stamp": the caller then wipes and initialises.
 */
/** STOP (nothing changed) on a stamp init cannot judge, and on a stamped control/ whose store is missing or refused. */
async function refuseUnjudgeableOrBroken(
  sessionDir: string,
  stamp: SeatStoreStampState,
): Promise<void> {
  if (stamp === "invalid" || stamp === "error") {
    throw refuseInit(
      `${seatStoreStampPath(sessionDir)} ${stamp === "invalid" ? "exists but is not a stamp" : "could not be read"}. Init does not ` +
        `wipe or rewrite anything around a stamp it cannot judge: nothing was changed. Investigate it (a pod without the bind may ` +
        `have written it), then remove it by hand on the control pod and re-run`,
    );
  }
  const problem = await seatStoreFileProblem(sessionDir);
  const missing = (await lstatOrUndefinedAsync(seatStorePath(sessionDir))) === undefined;
  if (missing || problem !== undefined) {
    throw refuseInit(
      `the stamp says ${controlStateDir(sessionDir)} is initialised but its store ${problem ?? "is missing"}. Init never rebuilds over ` +
        `a stamped control directory and does not wipe it; restore the store from the rollback copy named by the tombstone ` +
        `(see the roll order). If this is a crash between the stamp and the store, remove ${seatStoreStampPath(sessionDir)} by hand ` +
        `and re-run`,
    );
  }
}

async function settleStampedInit(
  sessionDir: string,
  legacyBytes: string | undefined,
): Promise<ControlInitResult | undefined> {
  const stamp = await seatStoreStampState(sessionDir);
  if (stamp === "absent") {
    return undefined;
  }
  await refuseUnjudgeableOrBroken(sessionDir, stamp);
  if (legacyBytes !== undefined && isSeatStoreTombstone(legacyBytes)) {
    if (stamp === "migrated") {
      return await initResult("already-initialized", sessionDir, []);
    }
    await finishMigrationOrThrow(sessionDir);
    return await initResult("completed", sessionDir, []);
  }
  const evidence = await tombstoneLegacyStore(sessionDir, "overwritten");
  await writeSeatStoreStamp(sessionDir, "migrated");
  process.stderr.write(
    `[acpx] ERROR SEAT_STORE_TOMBSTONE_RESTORED: ${legacySeatStorePath(sessionDir)} was not the tombstone (a pod overwrote it). ` +
      `Its bytes are kept as ${evidence === null ? "(there was no file)" : path.join(sessionDir, evidence)}, never read; the tombstone is ` +
      `back and the live store ${seatStorePath(sessionDir)} was not touched. Report this to the security coordinator.\n`,
  );
  return await initResult("tombstone-restored", sessionDir, [], evidence);
}

async function controlInitHold(sessionDir: string, lockPath: string): Promise<ControlInitResult> {
  const dir = controlStateDir(sessionDir);
  await requireRealControlDir(dir);
  const legacyBytes = await readOrUndefined(legacySeatStorePath(sessionDir));
  const settled = await settleStampedInit(sessionDir, legacyBytes);
  if (settled !== undefined) {
    return settled;
  }
  const payload = payloadForInit(legacyBytes);
  // Step 2: wipe the CONTENTS (the lock we hold, when it is the control lock, is spared).
  const holdingControlLock = lockPath === seatStoreLockPath(sessionDir);
  const wiped = await wipeControlContents(dir, holdingControlLock ? [path.basename(lockPath)] : []);
  // Step 3: copy in, stamp, tombstone, upgrade — under the control lock.
  const migrate = async (): Promise<void> => {
    await copyIntoControl(sessionDir, payload, "migrating");
    const after = await seatStoreFileProblem(sessionDir);
    if (after !== undefined) {
      throw refuseInit(`the new store file is refused after the copy: ${after}`);
    }
    await finishMigrationOrThrow(sessionDir);
  };
  if (holdingControlLock) {
    await migrate();
  } else {
    await withSeatLock(sessionDir, seatStoreLockPath(sessionDir), migrate);
  }
  return await initResult("initialized", sessionDir, wiped);
}

function seatCount(read: { store?: SeatStore }): number {
  return read.store?.seats.size ?? 0;
}

/**
 * Mint the seat ROW for a freshly-minted seat — **D13 (§14), brick b64dfbb3**.
 *
 * Called on the **fresh-mint** create paths only. `--seat` (D11) mints nothing: it
 * JOINS an existing row, and joining must never mint one.
 *
 * 🛑 **THE CALLER MUST WRITE THIS BEFORE THE SESSION RECORD (D13a), AND THE ORDER IS
 * THE WHOLE DESIGN.** The two writes can tear, and they are NOT symmetric:
 *
 * - **record first** ⇒ a session carrying a `seatId` with **no row** — a fully working
 *   session that can **never be succeeded**. Every other operation behaves normally and
 *   the damage surfaces only when someone first tries to hand over. **Silent, permanent,
 *   and it is exactly the gap §14 exists to delete, reproduced by a crash.**
 * - **row first** ⇒ an orphan row nobody references. Creation failed, the caller holds
 *   no seat id, no session claims it: ~290 bytes, inert, and **enumerable from the
 *   store**. ⚠️ NOT yet visible in any verb: `acpx seats list` is D12's and IS NOT BUILT
 *   (measured at the CLI: rc 4, "No acpx session found" — the token is not a registered
 *   verb, so it is absorbed as an agent name). Said as not-yet-built rather than reworded,
 *   so nobody reads this as a capability that exists
 *   as a seat with an unresolvable holder.
 *
 * ⇒ Row-first makes the SILENT state structurally unreachable and leaves only the loud
 * one. Same argument as D3's retire-before-point, same standard: every torn state reads
 * correct or loud, never silently unusable. The record id is available before either
 * write, so the row can name its holder before that holder exists on disk.
 *
 * ⚠️ Its own hold (D13b): one `seats.json` read, one write, **no record I/O inside** —
 * the record write happens outside it. The index lock is re-entrant and would permit
 * nesting the record write here; **do not.** §2.6.1's structural bound governs the
 * phase-2 activation hold, and this hold inherits the same discipline rather than being
 * exempted from it.
 */
export async function mintSeatRow(
  sessionDir: string,
  params: {
    readonly seatId: string;
    readonly holderId: string;
    readonly name: string | undefined;
    readonly createdAt: string;
    // F1 fix (brick 3dff714d) — the resolved `--brick` (explicit or
    // parent-inherited) for the founding holder, written onto the SEAT at mint
    // time. `undefined` when the holder itself carries none, matching the
    // "absent, not an empty string" discipline the field has always had.
    // Brick `9984c510` widened the TYPE: the caller must say HOW it was
    // obtained (validated vs unvalidated), never leave it to be re-guessed here.
    readonly brickId: SeatBrickLink | undefined;
    /** `sessions new --favorite` (brick b40a9a5d) — the row is born starred. Absent ⇒ `false`. */
    readonly favorite?: boolean;
  },
): Promise<void> {
  await withSeatStoreWrite(sessionDir, (store) => {
    // A freshly-minted `crypto.randomUUID()` cannot already be in the store. If it is,
    // something is badly wrong — a double-mint, or a caller passing a seat id it did not
    // mint — and silently overwriting would destroy a live seat's pointer and counter.
    if (store.seats.has(params.seatId) || store.malformedSeatIds.includes(params.seatId)) {
      throw new Error(
        `refusing to mint seat ${JSON.stringify(params.seatId)}: a row for it already ` +
          `exists. A freshly minted seat id cannot collide, so this is a double-mint or a ` +
          `caller minting an id it did not generate. Overwriting would discard that seat's ` +
          `active holder and next ordinal, neither of which can be reconstructed.`,
      );
    }
    const seats = new Map(store.seats);
    seats.set(params.seatId, {
      seatId: params.seatId,
      createdAt: params.createdAt,
      // B1 ships the founding holder as `holderActive: true, holderOrdinal: 1`, so it IS
      // the active holder from the first instant; a null here would make a brand-new
      // seat read as vacant.
      activeHolderId: params.holderId,
      // 🔑 TWO, NOT ONE — AND THIS IS THE ONE VALUE SOMEONE WILL "FIX" TO 1.
      // `next_ordinal` means THE NEXT ORDINAL TO HAND OUT, not how many holders exist.
      // Ordinal 1 is ALREADY TAKEN by the founding holder, which consumed it at creation
      // without ever passing through the activation hold. A row created with 1 therefore
      // makes the FIRST SUCCESSION ALLOCATE 1 A SECOND TIME — and D4a is explicit that a
      // gap is legal while a REPEAT IS A DEFECT. `1` looks right to anyone reading this
      // field as a count, which is exactly why it carries this comment.
      nextOrdinal: 2,
      closedAt: null,
      // D-IDENTITY (brick 61dc1302): the name lives on the SEAT alone — the session record
      // carries none (an old record's legacy name is read only by the backfill).
      name: params.name,
      // F1 fix (brick 3dff714d) — the founding holder's resolved brick, so a
      // fresh `sessions new --brick <uuid>` writes the SEAT's `brick_id` rather
      // than leaving it for `brick attach` to set later (C4 / Cluster A
      // requirement 5 is still true for a seat minted with NO `--brick`:
      // `params.brickId` is `undefined` there, same as before this fix).
      brickId: params.brickId,
      // A freshly-minted seat has no holder history to derive a star from —
      // `false`, not absent (D-STAR moves the field onto the seat; there is no
      // legacy per-record value to carry forward for a seat that did not exist a
      // moment ago). `true` only when the creator asked for the star (`--favorite`).
      favorite: params.favorite === true,
      // A new seat starts at the default level (brick 4f3fa88c) — children and forks
      // included: they have their own seats.
      contextAlarm: undefined,
    });
    return { mutation: { kind: "write", seats }, result: undefined };
  });
}

/**
 * Mint the row for a seat that ALREADY EXISTS ON RECORDS — **B10's backfill leg**
 * (`acpx seats backfill`), and the second operation on the single-writer helper's
 * list (`SEAT-STORE.md` ratification item 2).
 *
 * 🛑 **IT LIVES HERE, BESIDE `mintSeatRow`, BECAUSE THE SINGLE-WRITER RULE IS ABOUT
 * THE WRITE PATH AND THE ROW SHAPE TOGETHER.** A bulk writer that touches every row
 * is the case item 2 exists for, and the conception ruling of 2026-09-29 is explicit
 * that the backfill uses *the same row code the box's own sessions use* — D8
 * strictness, `null` as a value, `closed_at` present — *"so there is no second
 * implementation of the row shape to drift"*. Putting this in the backfill module
 * would have created exactly that second implementation.
 *
 * ## How it differs from `mintSeatRow`, and why each difference is required
 *
 * - **It takes a whole computed row instead of minting one.** `mintSeatRow` knows
 *   its seat has exactly one holder, so it can hard-code `nextOrdinal: 2`. A
 *   backfilled seat may have SEVERAL holders already on disk, and AC11 (f) requires
 *   `next_ordinal = max(holder_ordinal) + 1` over that seat's records — **never a
 *   constant**. On a box where every existing seat happens to have one holder a
 *   hard-coded `2` passes against live data, which is exactly why the rule is
 *   stated as a rule and tested against a synthetic multi-holder rig.
 * - **An existing row is LEFT ALONE rather than a refusal.** `mintSeatRow` throws on
 *   a collision because a freshly minted `randomUUID()` cannot collide, so a
 *   collision there means a double-mint. Here a present row is the NORMAL case on
 *   every run after the first: it is what makes a second `--apply` report `0` and
 *   leave the store byte-identical. `SEAT_STORE_NO_CHANGE`, not a rewrite of an
 *   unchanged store — an O(all seats) rewrite that changes nothing is pure cost and
 *   would break the byte-identical row outright.
 * - **A MALFORMED row still throws.** "Carried, never repaired" (D8(4)) does not stop
 *   at the file: a seat whose row is present and unreadable is not a seat lacking a
 *   row, and minting over it would discard an active holder and an ordinal that
 *   nothing else holds.
 *
 * ⚠️ **THE ROW IS COMPUTED OUTSIDE THE HOLD AND THAT IS NOT OPTIONAL** — the
 * derivation reads session records, which is async, and `mutate` returns a VALUE.
 * The ruling's *"computes inside the critical section (or re-reads under the lock)"*
 * is satisfied by its second limb: the store is re-read under the lock on every
 * single call, and the PRESENT/MINT decision is taken inside the hold against that
 * fresh store. Nothing is cached across records and nothing is flushed at the end.
 */
export async function backfillSeatRow(
  sessionDir: string,
  row: SeatRecord,
): Promise<"minted" | "present"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(row.seatId)) {
      throw new MalformedSeatRowError(row.seatId, store.storePath);
    }
    if (store.seats.has(row.seatId)) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "present" as const };
    }
    const seats = new Map(store.seats);
    seats.set(row.seatId, row);
    return { mutation: { kind: "write", seats } as const, result: "minted" as const };
  });
}

/**
 * THE ONE-TIME `favorite` MIGRATION — D-STAR, `Bricks/6adabe72-.../CONTENT.md`
 * item 3. Called by `seat-backfill.ts` for every seat that ALREADY HAS a row (a
 * fresh mint gets its `favorite` baked into the whole row by `planSeatRow`
 * instead, via `backfillSeatRow` above — this function is the other half, for
 * rows that predate the field entirely).
 *
 * 🛑 **TOUCHES `favorite` AND NOTHING ELSE.** Every other field on an existing row
 * is left exactly as it stands — this is a migration of one field, not a
 * reconciliation of the whole row, and spreading the fresh row (never rebuilding
 * it) is what keeps `closed_at`'s "always present, `null` included" guarantee
 * intact across the write.
 *
 * IDEMPOTENT AND CHEAP TO CALL REPEATEDLY: `SEAT_STORE_NO_CHANGE` the moment the
 * on-disk value already matches, which is every seat's steady state after its
 * first migrating run — the property AC4 measures as "re-run touches zero rows".
 *
 * A MALFORMED row still throws (D8(4), same as `backfillSeatRow`): a row that is
 * present and unreadable is not a row lacking a migration, and writing over it
 * would discard whatever is still recoverable from it.
 */
export async function migrateSeatFavorite(
  sessionDir: string,
  seatId: string,
  desiredFavorite: boolean,
): Promise<"migrated" | "unchanged" | "no-row"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(seatId)) {
      throw new MalformedSeatRowError(seatId, store.storePath);
    }
    const row = store.seats.get(seatId);
    if (!row) {
      // No row yet — nothing to migrate. `backfillSeatRow` (run first, in the same
      // pass) is what mints one, already carrying the right `favorite`.
      return { mutation: SEAT_STORE_NO_CHANGE, result: "no-row" as const };
    }
    if (row.favorite === desiredFavorite) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "unchanged" as const };
    }
    const seats = new Map(store.seats);
    seats.set(seatId, { ...row, favorite: desiredFavorite });
    return { mutation: { kind: "write", seats } as const, result: "migrated" as const };
  });
}

/**
 * (d′), brick `9984c510` — FILL an ABSENT seat `brick_id` from the active
 * holder's own derived link, for a seat row that ALREADY EXISTS. Mirrors
 * `migrateSeatFavorite`'s shape one field over (a fresh mint gets its
 * `brickId` baked into the whole row by `planSeatRow` via `backfillSeatRow`
 * instead — this is the other half, for rows that predate the fix).
 *
 * 🛑 **NEVER OVERWRITES A PRESENT LINK (BRK2).** Unlike `favorite`'s
 * "any holder's star wins, even disagreeing with the stored value" rule,
 * there is no reconciliation leg here: an existing VALIDATED or UNVALIDATED
 * link is left EXACTLY as it stands, because this backfill has no way to
 * re-validate it and silently replacing a sibling link would be exactly the
 * laundering invariant (i) forbids. Only ABSENT → present is in scope.
 *
 * Always writes UNVALIDATED (R28 (5), CONTENT.md §4(E)) — this promotes the
 * holder's own derived copy verbatim and validates nothing; the caller
 * passes the already-derived ref, never re-deriving it here.
 *
 * IDEMPOTENT AND CHEAP TO CALL REPEATEDLY, same contract as
 * `migrateSeatFavorite`: `SEAT_STORE_NO_CHANGE` the moment there is nothing
 * left to fill — a seat with a present link, or a derived ref of `undefined`.
 *
 * A MALFORMED row still throws (D8(4), same as `migrateSeatFavorite`).
 */
export async function fillSeatBrickLink(
  sessionDir: string,
  seatId: string,
  derivedRef: string | undefined,
): Promise<"filled" | "unchanged" | "no-row"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(seatId)) {
      throw new MalformedSeatRowError(seatId, store.storePath);
    }
    const row = store.seats.get(seatId);
    if (!row) {
      // No row yet — nothing to fill. `backfillSeatRow` (run first, in the same
      // pass) is what mints one, already carrying the derived link.
      return { mutation: SEAT_STORE_NO_CHANGE, result: "no-row" as const };
    }
    if (row.brickId !== undefined || derivedRef === undefined) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "unchanged" as const };
    }
    const seats = new Map(store.seats);
    seats.set(seatId, { ...row, brickId: { ref: derivedRef, validated: false } });
    return { mutation: { kind: "write", seats } as const, result: "filled" as const };
  });
}

/**
 * D-NAME-HARD-MIGRATION — a seat row that ALREADY EXISTS takes a record's LEGACY
 * name, only when the row has NONE (absent or blank). The strip step of the seat
 * backfill calls this BEFORE it deletes the name from the record, so the name is
 * never on neither side.
 *
 * 🛑 **NEVER OVERWRITES A PRESENT NAME** — the seat's name is the display truth
 * since the identity lane, so a differing record name loses (the backfill counts
 * and lists that case; it does not resolve it here). Same idempotent,
 * malformed-row-throws contract as `fillSeatBrickLink`.
 */
export async function fillSeatName(
  sessionDir: string,
  seatId: string,
  name: string,
): Promise<"filled" | "unchanged" | "no-row"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(seatId)) {
      throw new MalformedSeatRowError(seatId, store.storePath);
    }
    const row = store.seats.get(seatId);
    if (!row) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "no-row" as const };
    }
    if (row.name?.trim()) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "unchanged" as const };
    }
    const seats = new Map(store.seats);
    seats.set(seatId, { ...row, name });
    return { mutation: { kind: "write", seats } as const, result: "filled" as const };
  });
}

/**
 * Brick 4f3fa88c — SET the seat's context-alarm level (`undefined` = back to the default).
 * The one writer of `contextAlarm`, called by `acpx context --alarm`. Touches that field
 * and nothing else; same idempotent, malformed-row-throws contract as `fillSeatName`.
 */
export async function setSeatContextAlarm(
  sessionDir: string,
  seatId: string,
  level: number | undefined,
): Promise<"set" | "unchanged" | "no-row"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(seatId)) {
      throw new MalformedSeatRowError(seatId, store.storePath);
    }
    const row = store.seats.get(seatId);
    if (!row) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "no-row" as const };
    }
    if (row.contextAlarm === level) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "unchanged" as const };
    }
    const seats = new Map(store.seats);
    seats.set(seatId, { ...row, contextAlarm: level });
    return { mutation: { kind: "write", seats } as const, result: "set" as const };
  });
}

/**
 * D-SEAT-HOLD, brick `eca085bb` — POINT a NULL `active_holder_id` at the seat's
 * holder, for a seat row that ALREADY EXISTS and is not itself closed. A closed
 * session keeps holding its seat until a successor is activated, so a null pointer
 * on an open seat is the active-only backfill's leftover (brick `5c4b8c4a`).
 *
 * 🛑 **NEVER OVERWRITES A NON-NULL POINTER** — only activation replaces one — and
 * never touches a seat whose `closed_at` is set (an abolished seat's vacancy is
 * not this backfill's to repair). Writes the pointer and nothing else. Same
 * idempotent, malformed-row-throws contract as `fillSeatBrickLink`.
 */
export async function fillSeatActiveHolder(
  sessionDir: string,
  seatId: string,
  holderId: string,
): Promise<"filled" | "unchanged" | "no-row"> {
  return await withSeatStoreWrite(sessionDir, (store) => {
    if (store.malformedSeatIds.includes(seatId)) {
      throw new MalformedSeatRowError(seatId, store.storePath);
    }
    const row = store.seats.get(seatId);
    if (!row) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "no-row" as const };
    }
    if (row.activeHolderId !== null || row.closedAt !== null) {
      return { mutation: SEAT_STORE_NO_CHANGE, result: "unchanged" as const };
    }
    const seats = new Map(store.seats);
    seats.set(seatId, { ...row, activeHolderId: holderId });
    return { mutation: { kind: "write", seats } as const, result: "filled" as const };
  });
}

/**
 * Mint the row BEST-EFFORT AND LOUD — **ratification item 8, amended 2026-09-28.**
 *
 * 🛑 **SESSION CREATION NEVER DEPENDS ON THE SEAT STORE.** This is the call-site half of
 * the asymmetry: `withSeatStoreWrite` keeps failing CLOSED (it will not corrupt the
 * authority), and the create path decides that its own success does not depend on the
 * store. Two reasons, both permanent:
 *
 * 1. **FAIL-CLOSED IS A BOOTSTRAP TRAP.** Every recovery path on these boxes runs
 *    through creating an agent session. A store that stops `sessions new` stops its own
 *    repair — the remedy requires the thing the failure prevents, and the only actor
 *    left is a human by hand on a box where no agent can start. **A perfectly worded
 *    error does not create the session needed to act on it.**
 * 2. **THE "seat_id WITH NO ROW" STATE IS NEITHER SILENT NOR PERMANENT.** D13a priced it
 *    as both — correctly, when it was written. **AP17 was decided afterwards and makes
 *    it LOUD**, and B10's backfill repairs it. Nobody re-checked D13a's price against
 *    AP17; the ORDERING still stands, only the price on one branch changed.
 *
 * 🛑 **NEVER A BARE `.catch(() => {})`.** A neighbouring write in `runtime.ts` swallows
 * silently; that is the defect in that code, not the model to copy. This returns the
 * failure so the caller emits ONE diagnostic naming the condition and the REAL remedy.
 *
 * ✅ **THE `seat_id` STAYS ON THE RECORD** — the caller must not "tidy it up" because
 * `seatId?` is optional. It is the handle that makes the session repairable (B10 keys on
 * it), and it keeps the children's `parent_seat_id` chain intact: dropping it would not
 * only hide the session from the backfill, it would **orphan its descendants' seat
 * edges**.
 *
 * Returns the condition rather than throwing, so the caller cannot accidentally treat a
 * store failure as a creation failure.
 */
export async function mintSeatRowBestEffort(
  sessionDir: string,
  params: Parameters<typeof mintSeatRow>[1],
): Promise<{ minted: true } | { minted: false; diagnostic: string }> {
  try {
    await mintSeatRow(sessionDir, params);
    return { minted: true };
  } catch (error) {
    return {
      minted: false,
      diagnostic:
        `acpx seat-row-not-minted: seat=${params.seatId} holder=${params.holderId} ` +
        `store=${seatStorePath(sessionDir)} — the session was created and IS USABLE, and it ` +
        `keeps its seat id, but its seat has no row yet, so it cannot be joined or ` +
        `succeeded until one exists. ${brickConsequenceClause(params)}` +
        `${favoriteConsequenceClause(params)}${seatStoreFailureRemedy(error)}`,
    };
  }
}

/**
 * F1 (brick `3dff714d`) widened what a failed mint costs: the SEAT's `brick_id`
 * is now written at mint time too (same row, same write), so a mint that fails
 * loses the canonical link, not only the row — while the holder's OWN
 * `metadata.brick` already landed (it was written before this call, on the
 * record itself, which did not fail). **This is exactly the findings' F4
 * class** ("a confident instruction to do the wrong thing is worse than an
 * error") if the message does not name it: an operator reading only the
 * generic remedy below has no way to know a brick link is even at stake.
 *
 * 🛑 **ONLY `seats backfill` IS A TRUE REMEDY HERE — `seats set-brick` IS NOT,
 * AND NAMING IT WOULD BE A SECOND F4.** `mintSeatRow` is one atomic write of
 * the WHOLE row; a failure means NO row exists for this seat at all, not a
 * row missing one field. `seats set-brick` requires a pre-existing row
 * (`requireSeatRow` refuses `SEAT_ROW_MISSING` otherwise), so it cannot act
 * until something else has minted one — which is exactly `seats backfill`'s
 * job (item (d): it now derives `brick_id` from the active holder, the same
 * holder this diagnostic names). Do not "helpfully" add `set-brick` to this
 * message; it is advice the operator cannot yet follow.
 *
 * Empty string when no brick was being minted at all, so a plain `sessions
 * new` failure keeps its original, unwidened message.
 */
function brickConsequenceClause(params: Parameters<typeof mintSeatRow>[1]): string {
  if (params.brickId === undefined) {
    return "";
  }
  return (
    `The seat's brick_id was NOT written — it is the CANONICAL copy (CONCEPTION C4) — even ` +
    `though the holder's own metadata.brick is already set to ${params.brickId.ref}. `
  );
}

/**
 * `--favorite` rides the same atomic row write (brick b40a9a5d), so a failed mint loses the
 * star too — and the backfill cannot restore it (it derives a star from the holders' legacy
 * record field, which a new session never has). Said here, or the operator believes the seat
 * is starred. Empty when no star was asked for.
 */
function favoriteConsequenceClause(params: Parameters<typeof mintSeatRow>[1]): string {
  if (params.favorite !== true) {
    return "";
  }
  return (
    "The requested star (--favorite) was NOT written either: once the row exists, star it " +
    `with \`acpx seats favorite ${params.seatId} --on\`. `
  );
}

/** The remedy for whatever actually went wrong — (c)'s two sub-cases differ, and a
 * generic "run the backfill" would be wrong for both of them. */
function seatStoreFailureRemedy(error: unknown): string {
  if (error instanceof SeatStoreUnwritableError) {
    return seatStoreUnhealthyMessage(error.fileState, error.filePath);
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "ENOSPC" || code === "EROFS") {
    return (
      `The store could not be written (${code}). Repair the filesystem — permissions or ` +
      `free space — then run \`acpx seats backfill --apply\` for the rows missed while it was unwritable.`
    );
  }
  return (
    `The row write failed: ${error instanceof Error ? error.message : String(error)}. ` +
    `Once the cause is fixed, run \`acpx seats backfill --apply\` to mint the missing rows.`
  );
}

/**
 * Thrown by a lookup that found NO ROW for a seat id — **by a call site that cannot
 * decide the origin itself.**
 *
 * 🛑 WHY THIS IS AN ERROR AND NOT A FINISHED MESSAGE. The advice depends on whether any
 * session record references the id (`seatRowMissingMessage`), and answering that reads
 * session records — async, and forbidden inside `withSeatStoreWrite`'s hold (one
 * `seats.json` read, at most one write, nothing else). So the hold throws this, carrying
 * only what it knows, and the layer OUTSIDE the hold turns it into the refusal.
 */
export class SeatRowMissingError extends Error {
  constructor(
    readonly seatId: string,
    readonly storePath: string,
  ) {
    super(`seat ${JSON.stringify(seatId)} has no row in ${storePath}.`);
    this.name = "SeatRowMissingError";
  }
}

/**
 * The message a "seat has no row" refusal must carry — **AP17**, and **R21**: the advice
 * follows the PROPERTY that makes the case repairable, never an enumeration of origins.
 *
 * 🛑 THE PROPERTY IS "A SESSION RECORD STILL CARRIES THIS SEAT ID". The backfill mints a
 * row for every seat-bearing record that lacks one, so it can heal exactly the seats some
 * record references — whether the seat predates the store or its row write failed — and
 * it cannot mint a seat nobody created. A message that sent every missing row to the
 * backfill was F4 (brick `bf454a2c`): precise, confident, and wrong for a mistyped id.
 * The caller supplies `referencedByRecord`; this function only words the two answers.
 *
 * ⚠️ THE BACKFILL ADVICE IS `acpx seats backfill --apply`, NOT `acpx seats backfill`: the
 * bare verb is a DRY RUN that writes nothing, so advising it would be a remedy that, run
 * as printed, changes nothing. Nor does the backfill establish a seat's brick link
 * (R26) — this message says nothing about migration state beyond the row.
 *
 * Never a bare "seat not found": every seat minted BEFORE D13 landed has a record and
 * **no row**, which makes a session that looks healthy meet a refusal that looks like a
 * bug in our code. Shared by D11's `--seat` refusal, the activation's phase-0.1 refusal
 * and the `seats` verbs so they cannot drift into describing one condition differently.
 */
export function seatRowMissingMessage(
  seatId: string,
  storePath: string,
  referencedByRecord: boolean,
): string {
  const subject = `seat ${JSON.stringify(seatId)} has no row in ${storePath}`;
  if (!referencedByRecord) {
    // 🛑 STATES ONLY WHAT THE SCAN MEASURED. It reads the hot tier through the same
    // enumeration and reader as the backfill, so "no READABLE record carries this id"
    // is true; "this seat was never minted" is NOT — a record that does not parse (or
    // one that only lives in the archive) is invisible to the scan and may well be the
    // seat's holder (L4 verification case C, 2026-10-03).
    return (
      `${subject}, and no readable session record in ${sessionDirOfSeatStorePath(storePath)} carries that ` +
      `seat id. Check the id for a typo (\`acpx seats list\` shows the seats that exist).`
    );
  }
  return (
    `${subject}, but a session record still references it. Two origins, one remedy: either ` +
    `the seat PREDATES the seat store, or its row write failed at creation. Either way, ` +
    `RUN \`acpx seats backfill --apply\` — it mints a row for every seat-bearing record that ` +
    `lacks one, whatever the origin. The session itself is not broken and nothing is lost; ` +
    `until the row exists it simply cannot be joined or succeeded.`
  );
}

/**
 * The message for an UNHEALTHY STORE FILE — condition (c), and it is a **different
 * remedy** from a missing row (AP17 covers both, with their different remedies).
 *
 * 🛑 THE BACKFILL IS NOT THE REMEDY FOR CORRUPTION ON ITS OWN, and saying so is the
 * whole point. The backfill REFUSES to run against a malformed store — it names the
 * file, prints the quarantine step, and never overwrites, because a corrupt file may
 * hold hand-recoverable rows. Telling an operator with a corrupt store to "run the
 * backfill" is a confident instruction to do the wrong thing (F1).
 *
 * The ABSOLUTE path is spelled out everywhere the operator must act on the file —
 * including the quarantine target — so the step can be pasted (brick `6391b51b`).
 *
 * 🛑 THE QUARANTINED COPY MUST STAY BESIDE THE STORE UNDER `<store>.corrupt-*` (brick
 * e938ca7a). Since the name migration a seat's name lives only on its row, so that copy is
 * the one place the names survive; the backfill reads them back from it
 * (`readQuarantinedSeatNames`). Advice that let the copy be moved elsewhere rebuilds every
 * seat nameless — `test/seat-backfill-quarantine-names.test.ts` runs this advice as printed.
 */
export function seatStoreUnhealthyMessage(
  fileState: "malformed" | "unreadable",
  storePath: string,
): string {
  if (fileState === "malformed") {
    return (
      `${storePath} EXISTS but its top level does not parse, so no seat in it can be ` +
      `read — this is NOT an empty store and NOT a missing seat. Repair: QUARANTINE the ` +
      `file (rename ${storePath} to ${storePath}.corrupt-<timestamp>, keeping ` +
      `it BESIDE the store under that name — seat names live only in that file since the ` +
      `name migration, and the backfill reads every seat's NAME back from it; it may also ` +
      `hold hand-recoverable rows), THEN put an ` +
      `EMPTY store in its place ` +
      `(\`echo '{}' > ${storePath}\` — a store that is simply gone after the migration is refused, ` +
      `never replaced from the legacy file), THEN run \`acpx seats backfill --apply\`, ` +
      `which rebuilds every row from the session records and takes each seat's name from ` +
      `the quarantined copy. Do not delete or move the copy, and do not ` +
      `expect the backfill alone to fix this: it refuses to run against a malformed store ` +
      `rather than overwrite one.`
    );
  }
  return (
    `${storePath} could not be read (a permission or I/O failure, not a missing ` +
    `file), so no seat in it can be read — this is NOT an empty store and NOT a missing ` +
    `seat. Repair the filesystem first, then run \`acpx seats backfill --apply\` for any rows ` +
    `missed while it was unreadable.`
  );
}
