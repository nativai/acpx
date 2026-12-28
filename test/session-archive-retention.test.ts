import assert from "node:assert/strict";
import test from "node:test";
import { projectArchiveRecord } from "../src/session/archive/record-view.js";
import {
  anchorIdFor,
  buildArchivePlan,
  isRetentionCompanion,
  EMPTY_MANIFEST_VIEW,
  orderForApply,
  resolveBoundaries,
  retentionMtimeAnchorMs,
  staticBlockerFor,
  tierFor,
  type ArchiveCandidate,
  type PlannedArchive,
} from "../src/session/archive/retention.js";
import type { SeatRecord, SeatStore } from "../src/session/persistence/seat-store.js";

/**
 * Cold-archive tier — the retention predicate (BRIEF §6, as corrected by
 * Amendment A3).
 *
 * ⚠️ AMENDMENT A3 IS THE REASON THIS FILE EXISTS. BRIEF §6.4 originally made age
 * an AND over `max(mtime over the WHOLE file set)` and the record field. That was
 * measured wrong off the real manifest: of wave 2's 275 not-closed ids, 170 had a
 * file newer than the cutoff — the young file being the RECORD `<id>.json` in 167
 * cases and a transcript sidecar in ZERO. The leg measured "did acpx-ui rewrite
 * this record", not "was this session used", and since records keep being
 * rewritten those ids would NEVER age out.
 *
 * So: **T1/T2/T3 have NO mtime leg. T4 has one and ONLY T4**, because an orphan
 * has no record field to read instead. The four AC-18 limbs below are the sharpest
 * statement of that split, and (b) is the anti-regression guard — it fails a build
 * that "helpfully" re-adds a transcript-mtime check for record tiers, which is the
 * most plausible way the defect returns.
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-09-16T12:00:00.000Z");
const BOUNDARIES = resolveBoundaries(NOW);

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

type CandidateSpec = {
  id?: string;
  /** Absent ⇒ an ORPHAN (T4) — no record anywhere. */
  record?: Record<string, unknown>;
  /** file basename (without the id prefix) → age in ms. Omit for ordering tests. */
  files?: Record<string, number>;
};

function candidate(spec: CandidateSpec): ArchiveCandidate {
  const id = spec.id ?? "0027b16c-7b7a-4e26-a50f-381299ff59ba";
  const fileMtimes = new Map<string, number>();
  for (const [suffix, ageMs] of Object.entries(spec.files ?? {})) {
    fileMtimes.set(`${id}${suffix}`, NOW - ageMs);
  }
  const view = spec.record
    ? projectArchiveRecord({ acpx_record_id: id, ...spec.record })
    : undefined;
  return {
    id,
    safeId: id,
    files: [...fileMtimes.keys()],
    bytes: 1024,
    fileMtimes,
    // `Math.max()` of nothing is -Infinity, which would read as "touched in 1970"
    // rather than "no files" — 0 is what the scan itself produces for that case.
    newestMtimeMs: fileMtimes.size === 0 ? 0 : Math.max(...fileMtimes.values()),
    record: view,
    recordStatus: view ? "ok" : "absent",
  };
}

function planned(id: string, tier: PlannedArchive["tier"], reason: string): PlannedArchive {
  return { candidate: candidate({ id }), tier, reason };
}

// ── AC-18: the four tier-explicit limbs ─────────────────────────────────────────

test("AC-18(a) T1: the RECORD rewritten yesterday is still archived", () => {
  // The dominant real-world shape: 167 of wave 2's 170 "young" ids were young
  // only because acpx-ui rewrote `<id>.json`.
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 1 * DAY, ".messages.ndjson": 60 * DAY },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES), undefined);
  assert.equal(tierFor(c, BOUNDARIES, false)?.tier, "closed");
});

test("AC-18(b) T1: a TRANSCRIPT written yesterday is ALSO still archived", () => {
  // ⚠️ THE ANTI-REGRESSION GUARD. This is the case a well-meaning "but surely a
  // recent transcript means it is in use" change would break — and that change
  // reintroduces A3's defect in a narrower, far more plausible-looking form.
  // For T1-T3 there is NO content-mtime test of any kind.
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY, ".messages.ndjson": 1 * DAY },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES), undefined);
  assert.equal(tierFor(c, BOUNDARIES, false)?.tier, "closed");
  assert.equal(
    retentionMtimeAnchorMs(c),
    undefined,
    "a record tier must never consult the mtime anchor at all",
  );
});

test("AC-18(c) T4: an orphan with a young transcript is NOT archived", () => {
  // ⚠️ SAME FILE CLASS, OPPOSITE VERDICT FROM (b) — because the TIER decides which
  // clock runs. (b) and (c) together are the sharpest test of Amendment 3, and a
  // build that gets both right cannot be running one rule for both tiers.
  const c = candidate({ files: { ".messages.ndjson": 1 * DAY, ".stream.ndjson": 60 * DAY } });
  assert.equal(staticBlockerFor(c, BOUNDARIES), undefined);
  assert.equal(tierFor(c, BOUNDARIES, true), undefined, "T4's anchor IS mtime, and it is young");
});

test("AC-18(d) T4: an orphan whose only young file is `.delivery.json` IS archived", () => {
  // The delivery family is excluded from T4's anchor, so it cannot confer youth.
  // Letting it both block and confer youth would double-count one fact through
  // two mechanisms.
  const c = candidate({
    files: { ".delivery.json": 1 * DAY, ".messages.ndjson": 60 * DAY, ".stream.ndjson": 60 * DAY },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES), undefined);
  assert.equal(tierFor(c, BOUNDARIES, true)?.reason, "orphan-sidecars");
});

test("T4's anchor also excludes record-write temps — an allowlist misses these by omission", () => {
  // 49 real orphan ids carry `<id>.json.<pid>.<ts>.tmp`. They are record machinery
  // with record-like mtimes; an exclusion catches them, a transcript allowlist
  // does not.
  const c = candidate({
    files: { ".json.4242.1757000000000.tmp": 1 * DAY, ".messages.ndjson": 60 * DAY },
  });
  assert.equal(tierFor(c, BOUNDARIES, true)?.reason, "orphan-sidecars");
});

// ── the delivery carve-out, at the blocker ──────────────────────────────────────

test("a delivery file nobody read blocks T1-T3 on its presence, regardless of its mtime", () => {
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY, ".delivery.json": 60 * DAY },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES)?.blocker, "active-delivery-sidecar");
});

test("delivery NEVER blocks T4 — 113 real orphans would otherwise be unarchivable forever", () => {
  // ⚠️ An orphan has no record, so nothing can ever deliver to it: a
  // `.delivery.json` there is reseeding something unresumable. Blocking on it —
  // which is what §6.3 originally said AND what the obvious code does — makes
  // those ids permanently unarchivable. This is the case where the spec text and
  // the natural implementation agree with each other and are both wrong.
  const c = candidate({ files: { ".delivery.json": 60 * DAY, ".messages.ndjson": 60 * DAY } });
  assert.equal(staticBlockerFor(c, BOUNDARIES), undefined);
  assert.equal(tierFor(c, BOUNDARIES, true)?.reason, "orphan-sidecars");
});

// ── the tiers themselves ────────────────────────────────────────────────────────

test("T3's boundary is 45 days, and wiring it to T1's 14 is caught only here", () => {
  // The not-closed histogram has a cliff: [30,45) = 47 sessions, then [45,60) =
  // 385. A not-closed session 25 days old must be KEPT.
  const young = candidate({
    record: { closed: false, last_used_at: iso(25 * DAY) },
    files: { ".json": 25 * DAY },
  });
  assert.equal(tierFor(young, BOUNDARIES, false), undefined);

  const old = candidate({
    record: { closed: false, last_used_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY },
  });
  assert.equal(tierFor(old, BOUNDARIES, false)?.tier, "stale");
});

test("age comes from the RECORD's closed_at, not from an index-style lastUsedAt", () => {
  // ⚠️ `index.json` does NOT project `closed_at` — it is null even on closed:true
  // rows — so an implementation ageing off the index silently ages by
  // `lastUsedAt`. Here the two sit on OPPOSITE sides of the boundary, so the
  // substitution flips the verdict rather than merely shifting it.
  const coldCloseHotUse = candidate({
    record: { closed: true, closed_at: iso(60 * DAY), last_used_at: iso(1 * DAY) },
    files: { ".json": 60 * DAY },
  });
  assert.equal(tierFor(coldCloseHotUse, BOUNDARIES, false)?.tier, "closed");

  const hotCloseColdUse = candidate({
    record: { closed: true, closed_at: iso(1 * DAY), last_used_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY },
  });
  assert.equal(tierFor(hotCloseColdUse, BOUNDARIES, false), undefined);
});

test("a record with no usable timestamp is NOT old — unknown age is not old age", () => {
  const c = candidate({ record: { closed: true }, files: { ".json": 60 * DAY } });
  assert.equal(tierFor(c, BOUNDARIES, false), undefined);
});

test("the quiet window counts EVERY file including the record — a different question from age", () => {
  // Deliberately NOT folded into the mtime anchor: "has anything touched this id
  // in the last hour" is a claim about the process, while the age anchor is a
  // claim about the user. Safe at 60 minutes where it was not at 45 days:
  // contamination costs a deferral re-evaluated next run, never a permanent one.
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY, ".stream.ndjson": 5 * 60 * 1000 },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES)?.blocker, "touched-recently");
});

test("protected classes are blocked at any age", () => {
  const base = { closed: true, closed_at: iso(60 * DAY) };
  const files = { ".json": 60 * DAY };
  const blocker = (record: Record<string, unknown>): string | undefined =>
    staticBlockerFor(candidate({ record, files }), BOUNDARIES)?.blocker;

  assert.equal(blocker({ ...base, template: { enabled: true } }), "template");
  // Soft-retracted: still `!= null`, so testing `.enabled` truthiness archives it.
  assert.equal(blocker({ ...base, template: { enabled: false } }), "template");
});

// ── D-STAR: the `favorite` blocker is SEAT-AWARE, WITH A LEGACY FALLBACK ────────
//
// 🛑 A FIRST CUT DROPPED THE LEGACY FALLBACK ENTIRELY — CAUGHT BY THE L0,
// 2026-09-30T23:39Z, brick `6adabe72`. Reading the seat alone and coercing an
// unmigrated seat's `favorite` to `false` silently unprotects every currently
// starred record for two real windows: any box between deploying this code and
// running the favorite migration (a seat row EXISTS but hasn't been corrected),
// and any record with NO seat at all — which is ALL of production until the seat
// backfill runs, not a hypothetical. Rows 1 and 2 below are exactly those two
// windows, RED at `23909b70` (the coercing version) and GREEN after the fix.
// Row 4 is the flip side: ONCE migrated, the seat's explicit value — including an
// explicit `false` — OVERRIDES a stale legacy `true` on the record.

const SEAT_STARRED = "eeeeeeee-1111-4111-8111-111111111111";

function seatRowFixture(overrides: Partial<SeatRecord> = {}): SeatRecord {
  return {
    seatId: SEAT_STARRED,
    createdAt: "2026-01-01T00:00:00.000Z",
    activeHolderId: "some-holder",
    nextOrdinal: 2,
    closedAt: null,
    name: undefined,
    brickId: undefined,
    favorite: undefined,
    ...overrides,
  };
}

function seatStoreOf(row: SeatRecord, malformed: readonly string[] = []): SeatStore {
  return {
    seats: malformed.includes(row.seatId) ? new Map() : new Map([[row.seatId, row]]),
    malformedSeatIds: [...malformed],
    unparsedRows: new Map(malformed.map((id) => [id, { seat_id: id }])),
    fileState: "ok",
    storePath: "/rig/sessions/seats.json",
  };
}

function favoriteBlocker(
  record: Record<string, unknown>,
  seatStore: SeatStore = {
    seats: new Map(),
    malformedSeatIds: [],
    unparsedRows: new Map(),
    fileState: "ok",
    storePath: "/rig/sessions/seats.json",
  },
): string | undefined {
  const files = { ".json": 60 * DAY };
  const base = { closed: true, closed_at: iso(60 * DAY) };
  return staticBlockerFor(
    candidate({ record: { ...base, ...record }, files }),
    BOUNDARIES,
    EMPTY_MANIFEST_VIEW,
    seatStore,
  )?.blocker;
}

test("favorite ROW 1: a seat row WITHOUT the field yet — legacy record.favorite:true on the ACTIVE holder still PROTECTS", () => {
  // The migration window: the seat row exists (real pre-migration shape — every
  // OTHER field present, `favorite` simply never written) but has not been
  // corrected. This must fall back to the record's own star, not read as unstarred.
  const unmigrated = seatRowFixture(); // favorite: undefined, by the fixture's default
  assert.equal(
    favoriteBlocker(
      { seat_id: SEAT_STARRED, holder_active: true, favorite: true },
      seatStoreOf(unmigrated),
    ),
    "favorite",
  );
});

test("favorite ROW 2: a SEAT-LESS record with legacy record.favorite:true still PROTECTS — production's steady state pre-backfill", () => {
  // No seat_id at all: `seatFromStore` is never even consulted. This is not an
  // edge case — it is every record in production until the seat backfill runs.
  assert.equal(favoriteBlocker({ favorite: true }), "favorite");
});

test("favorite ROW 3a: a MIGRATED starred seat's ACTIVE holder is refused archival", () => {
  const migrated = seatRowFixture({ favorite: true });
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY), seat_id: SEAT_STARRED, holder_active: true },
    files: { ".json": 60 * DAY },
  });
  assert.equal(
    staticBlockerFor(c, BOUNDARIES, EMPTY_MANIFEST_VIEW, seatStoreOf(migrated))?.blocker,
    "favorite",
  );
});

test("favorite ROW 3b: a RETIRED holder of the same migrated starred seat IS archivable", () => {
  const migrated = seatRowFixture({ favorite: true });
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY), seat_id: SEAT_STARRED, holder_active: false },
    files: { ".json": 60 * DAY },
  });
  assert.equal(
    staticBlockerFor(c, BOUNDARIES, EMPTY_MANIFEST_VIEW, seatStoreOf(migrated))?.blocker,
    undefined,
    "a retired holder of a starred seat must not be blocked on the seat's behalf",
  );
  assert.equal(tierFor(c, BOUNDARIES, false)?.tier, "closed", "and it archives normally");
});

test("favorite ROW 4: a MIGRATED un-starred seat (favorite:false) archives its active holder EVEN WITH a stale legacy record.favorite:true", () => {
  // The explicit seat value WINS once migrated — a stale per-record `true` left
  // over from before the migration must not resurrect protection the seat itself
  // has explicitly retracted.
  const unstarred = seatRowFixture({ favorite: false });
  assert.equal(
    favoriteBlocker(
      { seat_id: SEAT_STARRED, holder_active: true, favorite: true },
      seatStoreOf(unstarred),
    ),
    undefined,
    "the migrated seat's explicit false must override the record's stale legacy true",
  );
});

test("favorite ROW 5: a MALFORMED seat row throws rather than silently reading 'not starred'", () => {
  const store = seatStoreOf(seatRowFixture(), [SEAT_STARRED]);
  assert.throws(
    () => favoriteBlocker({ seat_id: SEAT_STARRED, holder_active: true, favorite: true }, store),
    /is PRESENT in the seat store \/rig\/sessions\/seats\.json but its row is malformed/,
    "a destruction guard must fail loud, never silently treat 'cannot tell' as 'not starred'",
  );
});

test("favorite: no seat_id and no legacy favorite — not blocked (control for ROW 2)", () => {
  assert.equal(favoriteBlocker({}), undefined);
});

test("favorite: a seat with no row at all (dangling seat_id) falls back to the legacy record value", () => {
  const emptyStore: SeatStore = {
    seats: new Map(),
    malformedSeatIds: [],
    unparsedRows: new Map(),
    fileState: "ok",
    storePath: "/rig/sessions/seats.json",
  };
  assert.equal(
    favoriteBlocker({ seat_id: SEAT_STARRED, holder_active: true, favorite: true }, emptyStore),
    "favorite",
  );
  assert.equal(
    favoriteBlocker({ seat_id: SEAT_STARRED, holder_active: true, favorite: false }, emptyStore),
    undefined,
  );
});

test("an unreadable record blocks — the error path IS the guard", () => {
  // Fail closed toward preservation, inheriting acpx's prune doctrine verbatim. A
  // transient EIO must read as "possibly protected, skip", never "safe to move".
  const c: ArchiveCandidate = {
    ...candidate({ files: { ".json": 60 * DAY } }),
    recordStatus: "unreadable",
  };
  assert.equal(staticBlockerFor(c, BOUNDARIES)?.blocker, "record-unparseable");
});

test("a hostile filename blocks the whole id — refused, never escaped", () => {
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 60 * DAY, ".mess\tages.ndjson": 60 * DAY },
  });
  assert.equal(staticBlockerFor(c, BOUNDARIES)?.blocker, "hostile-filename");
});

test("a recently-restored id is protected — without this a restore is undone in 60 minutes", () => {
  // A restored session is still closed:true and its end-of-life anchor is the
  // manifest's immutable original, so the moment its files leave the quiet window
  // it qualifies for T1 again.
  const c = candidate({
    record: { closed: true, closed_at: iso(60 * DAY) },
    files: { ".json": 2 * DAY },
  });
  const manifest = {
    endOfLifeById: new Map(),
    lastRestoredAtById: new Map([[c.id, iso(2 * DAY)]]),
  };
  assert.equal(staticBlockerFor(c, BOUNDARIES, manifest)?.blocker, "recently-restored");
  // Outside the 7-day grace it becomes eligible again.
  const old = { endOfLifeById: new Map(), lastRestoredAtById: new Map([[c.id, iso(30 * DAY)]]) };
  assert.equal(staticBlockerFor(c, BOUNDARIES, old), undefined);
});

// ── companions ──────────────────────────────────────────────────────────────────

test("a byway's anchor resolves via `byway_parent` FIRST, then `forked_from_session_id`", () => {
  // ⚠️ In every live specimen the two fields AGREE, so production cannot
  // discriminate the order at all. Only a disagreeing pair can — and getting it
  // backwards points companion closure at the wrong parent.
  const disagreeing = projectArchiveRecord({
    acpx_record_id: "byway-1",
    kind: "byway",
    forked_from_session_id: "hot-parent",
    metadata: { byway_parent: "cold-parent" },
  });
  assert.ok(disagreeing);
  assert.equal(anchorIdFor(disagreeing), "cold-parent");

  const forkedOnly = projectArchiveRecord({
    acpx_record_id: "byway-2",
    kind: "byway",
    forked_from_session_id: "hot-parent",
  });
  assert.ok(forkedOnly);
  assert.equal(anchorIdFor(forkedOnly), "hot-parent");

  // A subagent anchors on its parent, not on a fork pointer.
  const subagent = projectArchiveRecord({
    acpx_record_id: "sub-1",
    kind: "subagent",
    parent_session_id: "parent-1",
    forked_from_session_id: "somewhere-else",
  });
  assert.ok(subagent);
  assert.equal(anchorIdFor(subagent), "parent-1");
});

test("🛑 companions are ordered BEFORE their anchor — the primary defence, not --repair", () => {
  // The anchor's DEPARTURE is what arms acpx-ui's 5-minute `sweepOrphanByways`
  // hard-delete, so it must be the last event in the group. Reverse the order and
  // a crash between the two leaves a byway hot with a vanished anchor, which is
  // destroyed within five minutes. `--repair` widens the window; only the ordering
  // closes it.
  const group = [
    planned("anchor", "closed", "closed-before-x"),
    planned("byway", "companion", "byway-of-anchor"),
  ];

  const ordered = orderForApply(group, new Map([["anchor", ["byway"]]]));
  assert.deepEqual(
    ordered.map((entry) => entry.candidate.id),
    ["byway", "anchor"],
    "the companion must be emitted first even though the anchor was listed first",
  );
});

test("companion ordering terminates on a cycle rather than recursing forever", () => {
  const group = ["a", "b"].map((id) => planned(id, "companion", `byway-of-${id}`));
  const ordered = orderForApply(
    group,
    new Map([
      ["a", ["b"]],
      ["b", ["a"]],
    ]),
  );
  assert.equal(ordered.length, 2);
  assert.deepEqual(ordered.map((entry) => entry.candidate.id).toSorted(), ["a", "b"]);
});

// ── brick 16732ad6: a by-the-way thread is NOT a retention companion ─────────────
//
// It belongs to its parent SEAT and is listed there whatever became of the holder it was
// copied from; acpx-ui no longer deletes a thread whose source is gone. So archiving a
// retired holder must leave its threads hot, and a thread that cannot move must not hold
// the holder back. Subagents keep both rules — the controls below prove the machinery runs.

const HOLDER = "11111111-0000-4000-8000-000000000001";
const THREAD = "11111111-0000-4000-8000-000000000002";
const SUBAGENT = "11111111-0000-4000-8000-000000000003";
const OLD = { ".json": 60 * DAY, ".messages.ndjson": 60 * DAY };

function retiredHolder() {
  return candidate({ id: HOLDER, record: { closed: true, closed_at: iso(30 * DAY) }, files: OLD });
}
function thread(files: Record<string, number>) {
  return candidate({
    id: THREAD,
    record: {
      kind: "session",
      closed: false,
      last_used_at: iso(1 * DAY),
      metadata: { byway: "1", byway_parent: HOLDER },
      forked_from_session_id: HOLDER,
      parent_session_id: HOLDER,
    },
    files,
  });
}
function subagent(files: Record<string, number>) {
  return candidate({
    id: SUBAGENT,
    record: { kind: "subagent", closed: true, closed_at: iso(1 * DAY), parent_session_id: HOLDER },
    files,
  });
}
async function plan(candidates: ArchiveCandidate[]) {
  return await buildArchivePlan({
    candidates,
    orphans: [],
    ignoredFiles: [],
    boundaries: BOUNDARIES,
    includeOrphans: false,
    liveness: { primary: undefined, wakeups: { status: "absent" } },
  });
}
const ids = (p: Awaited<ReturnType<typeof plan>>) =>
  p.selected.map((x) => x.candidate.id).toSorted();

test("16732ad6: only a subagent is a retention companion — a by-the-way thread is not", () => {
  assert.equal(isRetentionCompanion(thread(OLD).record!), false);
  assert.equal(isRetentionCompanion(subagent(OLD).record!), true);
});

test("16732ad6: archiving a retired holder leaves its by-the-way thread hot; its subagent still moves with it", async () => {
  const p = await plan([retiredHolder(), thread(OLD), subagent(OLD)]);
  assert.deepEqual(
    ids(p),
    [HOLDER, SUBAGENT].toSorted(),
    "the thread was pulled into the archive with its holder",
  );
  assert.equal(
    p.selected.find((x) => x.candidate.id === SUBAGENT)?.tier,
    "companion",
    "control: the subagent rides as a companion",
  );
});

test("16732ad6: a thread that cannot move no longer holds its holder back", async () => {
  // touched within the quiet window ⇒ `touched-recently`; before, the reverse guard dropped the holder for it.
  const p = await plan([retiredHolder(), thread({ ".json": 0, ".messages.ndjson": 0 })]);
  assert.deepEqual(ids(p), [HOLDER]);
  assert.deepEqual(p.droppedAnchors, []);
});

test("16732ad6 control: a SUBAGENT that cannot move still drops its anchor (the reverse guard is intact)", async () => {
  const p = await plan([retiredHolder(), subagent({ ".json": 0 })]);
  assert.deepEqual(ids(p), []);
  assert.equal(p.droppedAnchors.length, 1);
  assert.equal(p.droppedAnchors[0].companionId, SUBAGENT);
});

// ── 42ee6cb4 — the SEAT names the holder; a stale record mirror must not unprotect it ──
//
// Brick `42ee6cb4`. The plan-time guard read only the record's `holder_active` mirror,
// never the seat's own `active_holder_id`, so a record the starred seat NAMES as its
// holder was archivable whenever its mirror was absent or stale-false (bricks
// `73c568cf`, `6cb4f4dc`). P1 and P2 are RED on `origin/dev` 24fcded7 and GREEN after
// the fix; P3–P6 pin today's behaviour. The apply-time twins are S1–S6 in
// `session-archive-move-favorite.test.ts`.

const HOLDER_R_42EE = "42ee0000-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RETIRED_Q_42EE = "42ee0000-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function seatBlocker42ee(
  id: string,
  mirror: Record<string, unknown>,
  favorite: boolean,
): string | undefined {
  const seat = seatRowFixture({ favorite, activeHolderId: HOLDER_R_42EE });
  return staticBlockerFor(
    candidate({
      id,
      record: { closed: true, closed_at: iso(60 * DAY), seat_id: SEAT_STARRED, ...mirror },
      files: { ".json": 60 * DAY },
    }),
    BOUNDARIES,
    EMPTY_MANIFEST_VIEW,
    seatStoreOf(seat),
  )?.blocker;
}

test("favorite 42ee P1: the starred seat NAMES R, R's holder_active ABSENT — blocked 'favorite'", () => {
  assert.equal(seatBlocker42ee(HOLDER_R_42EE, {}, true), "favorite");
});

test("favorite 42ee P2: the starred seat NAMES R, R's holder_active STALE false — blocked 'favorite'", () => {
  assert.equal(seatBlocker42ee(HOLDER_R_42EE, { holder_active: false }, true), "favorite");
});

test("favorite 42ee P3: the starred seat NAMES R, R's mirror consistent (true) — blocked, as before", () => {
  assert.equal(seatBlocker42ee(HOLDER_R_42EE, { holder_active: true }, true), "favorite");
});

test("favorite 42ee P4: a RETIRED holder Q of the same starred seat (seat names R) is archivable", () => {
  assert.equal(seatBlocker42ee(RETIRED_Q_42EE, { holder_active: false }, true), undefined);
});

test("favorite 42ee P5: an UN-starred migrated seat (favorite:false) naming R, mirror false — archivable", () => {
  assert.equal(seatBlocker42ee(HOLDER_R_42EE, { holder_active: false }, false), undefined);
});

test("favorite 42ee P6: mirror says ACTIVE while the starred seat names a DIFFERENT holder — still blocked", () => {
  assert.equal(seatBlocker42ee(RETIRED_Q_42EE, { holder_active: true }, true), "favorite");
});
