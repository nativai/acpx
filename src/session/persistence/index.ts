import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  harnessIdForAgentCommand,
  resolveHarnessCapabilities,
} from "../../acp/harness-capabilities.js";
import {
  resolvedModelLabelForRecord,
  servedModelOf,
} from "../../models/claude-advertised-label.js";
import {
  assertBoxWideWriteAllowed,
  isBoxWideFileInAgentPod,
} from "../../pod/foreign-write-guard.js";
import { rebuildNoteAllowed } from "../../pod/target-verdict.js";
import type { RecordPersistFailure, SessionRecord } from "../../types.js";
import { modelSetMethodKnownUnsupported } from "../mode-preference.js";
import { isIndexLockTimeoutError, withSessionIndexLock } from "./index-lock.js";
import { parseSessionRecord } from "./parse.js";
import { parseRecordPersistFailure } from "./persist-failure.js";
import { atriumOsFrom, PRINCIPAL_METADATA_PREFIX, stringEntriesWithPrefix } from "./principal.js";
import {
  brickFieldsToIndexEntry,
  parseBrickFieldsFromIndexEntry,
  parseSeatFieldsFromIndexEntry,
  seatFieldsToIndexEntry,
} from "./seat-fields.js";
import { readSeatStore } from "./seat-store.js";
import { isSessionRecordFileName } from "./session-dir-files.js";

const SESSION_INDEX_SCHEMA = "acpx.session-index.v1";

export type SessionIndexSubscriptionSwitch = {
  from?: string;
  to: string;
  reason: "manual" | "failover" | "locked" | "selection";
  at: string;
};

export type SessionIndexAccountSwitch = {
  fromProfile?: string;
  toProfile: string;
  fromAccount?: string;
  toAccount: string;
  effectiveAccount?: string;
  effectiveProfile?: string;
  effectiveAuthMode?: string;
  effectiveAnchor?: string;
  effectiveResolutionMethod?: "path" | "selection";
  reason: "manual" | "failover" | "locked" | "selection";
  at: string;
};

export type SessionIndexEntry = {
  file: string;
  acpxRecordId: string;
  acpSessionId: string;
  agentName?: string;
  agentCommand: string;
  cwd: string;
  closed: boolean;
  lastUsedAt: string;
  kind?: "session" | "subagent";
  /**
   * The SEAT's display name, PROJECTED onto the entry (D-NAME-HARD-MIGRATION, spec §1):
   * the session record has no name, so nothing the record carries ever sets this. It is
   * written by `writeSessionIndex` from the seat store on every index write, and by the
   * seat store on every seat-name change. Absent for a seat-less entry, for a seat with
   * no row, and for a seat with no name — the consumer shows the uuid8.
   */
  name?: string;
  // ── Hot-path enrichment (perf/index-entry-enrichment) ───────────────────────
  // Scalar fields acpx-ui's ~2 Hz session-list rebuild needs per session,
  // projected into this sidecar so the hot path reads index.json (already
  // stat-gated + cached) instead of decoding + JSON.parsing each multi-MB
  // session record. All optional + additive — NO schema bump: an old index, or
  // an acpx-ui-written partial entry, simply lacks them and acpx-ui falls back
  // to the per-record read for those fields, self-healing on the next daemon
  // rewrite. Kept as fresh as the record itself (written in the same atomic
  // index rewrite as the record write — see repository.ts).
  lastWriteAt?: string;
  activePath?: string;
  lastPromptAt?: string;
  favorite?: boolean;
  title?: string | null;
  createdAt?: string;
  parentSessionId?: string;
  /**
   * Full parent acpx-ui URL (host+id) for a cross-box parent; absent for same-box
   * parents. acpx-ui's own SessionIndexEntry already declares this field and its
   * comment says it is "projected by acpx into index.json" — it reads it here to
   * link a remote parent in the relations tree, so the LIST path needs it just as
   * much as the record does. (brick://c6e3618b)
   */
  parentSessionUrl?: string;
  /**
   * Marker for "this parent was set after creation" (see SessionRecord.parentSetAt).
   *
   * ⚠️ Projected onto the INDEX ENTRY, not only the record, and that is the whole
   * point of the field: acpx-ui's hot path never opens `<id>.json` — `buildOneSession`
   * synthesises its view from this entry — so a marker that stops at the record leaves
   * the board's lineage derivation unable to see it while typecheck, build and the unit
   * suite all stay green. (brick c99f9994)
   */
  parentSetAt?: string;
  /** Write-once spawn provenance (see SessionRecord.spawnedBySessionId). */
  spawnedBySessionId?: string;
  forkedFromSessionId?: string;
  /** The EFFECTIVE fork boundary (see SessionRecord.forkedAtMessageIndex). */
  forkedAtMessageIndex?: number;
  /**
   * The REQUESTED fork boundary, present only when it differs from the
   * effective one. Projected onto the index entry — NOT only into the detail
   * view — because the chat header reads its view from the entry on the enriched
   * hot path (acpx-ui `projectEntryToRawView`, where `sessionData` is null), so a
   * field that stops here fails only at RUNTIME while typecheck and build stay
   * green. CONCEPTION 9.3 leg 4.
   */
  forkedAtMessageIndexRequested?: number;
  /** The holder's CACHE of its session's brick (brick fb1a7a9c) — the seat's `brick_id` is the
   * authority. Both brick fields travel through `seat-fields.ts`'s brick carrier. */
  metadataBrick?: string;
  /** The cache's validation state, PRESENT WHENEVER `metadataBrick` is (9d0fb37c): `validated`
   * only where `brick show` resolved the ref; a holder that carries no state word reads
   * `unvalidated`, never validated-by-assumption. Absent exactly when there is no brick. */
  metadataBrickValidation?: "validated" | "unvalidated";
  metadataSpawnState?: string;
  // Infra-label (brick 2ac729a4): metadata.infra projected as hot-path scalars so
  // acpx-ui's fleet-list ⚙ infra badge renders without a per-record read. Additive,
  // no schema bump — mirrors metadataBrick. Preserved across reconcile by
  // parseIndexEntry below so an acpx-ui-written entry survives the daemon rewrite.
  metadataInfra?: boolean;
  metadataInfraPurpose?: string;
  metadataInfraWakeupId?: string;
  /**
   * `metadata.byway_view_at` — the TRANSCRIPT row a fork was cut at, written by acpx-ui
   * on every fork (brick bd806cad). The chat header's fork-origin chip jumps there, and a
   * plain fork's header is built from this entry alone, so a record-only key would leave
   * the chip on `forkedAtMessageIndex` — a RECORD count, not a row. BOTH index legs.
   */
  metadataBywayViewAt?: string;
  // A byway is stored as a normal kind:"session" fork flagged metadata.byway==="1"
  // (acpx-ui convention). Projected so acpx-ui's kind resolution can run from the
  // entry without reading the record. Byway *lineage* (byway_parent/byway_at)
  // stays on acpx-ui's record-fallback for the rare byway case.
  byway?: boolean;
  currentModelId?: string;
  sessionModel?: string;
  // Agent's advertised image-prompt capability (record agentCapabilities
  // .promptCapabilities.image), projected so acpx-ui drives the chat image-attach
  // affordance from this entry instead of reading the multi-MB record on every
  // ~2 Hz session-list rebuild. undefined = the agent never advertised a boolean
  // (older record / capability not captured) → acpx-ui treats absent as off.
  promptImageSupported?: boolean;
  desiredEffort?: string;
  /**
   * What the depth request ACTUALLY produced — the outcome kind, and the value
   * served when one was (B3, CONCEPTION §6.2).
   *
   * ⚠️ Projected onto the INDEX ENTRY, not only into the detail view, and the
   * reason is the same one `forkedAtMessageIndexRequested` documents above: the
   * chat header reads its view from the entry on the enriched hot path (acpx-ui
   * `projectEntryToRawView`, where `sessionData` is null), so a field that stops
   * at the record fails only at RUNTIME while typecheck and build stay green.
   *
   * ⚠️ `desiredEffort` above is the REQUEST. Without these two the header can
   * show a request that was never honoured with nothing to say so — which is the
   * silent drop this block exists to end, relocated one layer up.
   */
  depthOutcome?: string;
  depthServed?: string;
  /**
   * Which OpenRouter provider SERVED this session's most recent message, and
   * when (brick 4c272cab §8). Stored VERBATIM as OpenRouter returns it —
   * `"BaseTen"`, `"Z.AI"` — a display name, not a slug; a consumer comparing it
   * against a bare-slug `order` normalises at read time.
   *
   * ⚠️ Projected onto the INDEX ENTRY for the same reason `depthOutcome` above
   * is: the chat header reads its view from the entry on the enriched hot path,
   * so a field that stopped at the record would fail only at RUNTIME with
   * typecheck and build green.
   *
   * 🛑 ABSENT MEANS NOT RECORDED — never "the provider the box preferred", and
   * never a value carried over from an older turn. Most sessions have none: only
   * the Claude/OpenRouter shim path can observe it.
   */
  lastTurnProvider?: string;
  lastTurnNativeFinishReason?: string;
  lastTurnProviderAt?: string;
  /**
   * Who started this session: exactly the record's `metadata` entries whose key
   * starts with {@link STARTED_BY_METADATA_PREFIX}, keys and string values copied
   * VERBATIM — nothing renamed, nothing parsed. Absent when the record has none.
   *
   * ⚠️ Projected onto the INDEX ENTRY, not only the record: atrium's session list
   * row and chat header read the entry on their hot path and never open `<id>.json`,
   * so a record-only field fails at RUNTIME with typecheck and build green. BOTH
   * index legs carry it (`toSessionIndexEntry` + `parseIndexEntry`); no compiler
   * check covers index fields — `test/session-index-started-by.test.ts` does.
   */
  startedBy?: Record<string, string>;
  /**
   * Whose session this is (PERSON-CONTRACT C8.3): exactly the record's `metadata` entries whose key starts
   * with {@link PRINCIPAL_METADATA_PREFIX} (`principal_via`, `principal_id`, `principal_name`,
   * `principal_from`), keys and string values copied VERBATIM. Absent when the record has none.
   *
   * ⚠️ BOTH index legs carry it (`toSessionIndexEntry` + `parseIndexEntry`), exactly as `startedBy` does: a
   * field missing from the parse leg is stripped from EVERY untouched entry on the next rewrite of any other
   * session, with typecheck and build green. `test/session-index-principal.test.ts` is the guard.
   */
  principal?: Record<string, string>;
  /**
   * P3a §1.7 — the session's OS choice and its observations: exactly the record's `metadata` entries
   * whose key starts with `atrium_os` (`atrium_os`, `atrium_os_revision`, `atrium_os_fallback`,
   * `atrium_os_primer_error`), keys and string values VERBATIM. Absent for a default session with no
   * observation. Atrium's chat header reads it on the hot path.
   *
   * ⚠️ BOTH index legs carry it, exactly as `principal` does: missing from the parse leg, it is stripped
   * from every untouched entry on the next rewrite of any other session. `test/session-index-atrium-os.test.ts`.
   */
  atriumOs?: Record<string, string>;
  /**
   * UMQ K7 (CONCEPTION §6.3) — `true` while `record.acpx.sleeping` is set: the session exists but no
   * agent has run, `acpSessionId` is `""`. Absent = not sleeping. ⚠️ BOTH index legs carry it
   * (`toSessionIndexEntry` + `parseIndexEntry`), exactly as `startedBy` does.
   */
  sleeping?: true;
  /**
   * UMQ K7 / P1 — which automated job created the session, from the three metadata keys atrium's
   * create writes (`created_by_kind|label|ref`). Absent when any is missing or `kind` is unknown.
   * ⚠️ BOTH index legs, as above.
   */
  createdBy?: SessionCreatedBy;
  /**
   * CONTRACTS A-5 — the template a sleeping COPY will fork: `{id: metadata.template_source, name:
   * metadata.fork_template_name}` (atrium's sleeping copy writes the name). Absent unless both are set.
   * ⚠️ BOTH index legs, as above.
   */
  forkTemplate?: { id: string; name: string };
  /**
   * The git worktree this session was told to work in (brick 45917618 §5.8): the record's flat
   * `worktree_path` / `worktree_branch` / `worktree_repo` metadata, present only when all three are.
   * The session itself runs at the session root; atrium's list row and chat header read this.
   *
   * ⚠️ BOTH index legs carry it (`toSessionIndexEntry` + `parseIndexEntry`), exactly as `startedBy`
   * does. `test/session-index-worktree.test.ts` is the guard.
   */
  worktree?: SessionWorktree;
  /**
   * The DESCRIPTOR's `canSetModelLive`, REFINED by this session's own
   * advertisement (F-12). The UI's live-model control reads this, not the static
   * table — see {@link canSetModelLiveFromRecord}.
   *
   * `undefined` means acpx cannot classify the adapter and makes no claim.
   */
  canSetModelLive?: boolean;
  /**
   * The Claude binary's own short label for this session's effective model
   * ("Opus 5.5", "Opus 5 (1M)") — brick ebfe4c3c. Header-displayed, so projected
   * onto the INDEX ENTRY for the reason `depthOutcome` above gives: acpx-ui's
   * enriched hot path reads its view from the entry, never the record.
   *
   * ⚠️ DERIVED AT PROJECTION ({@link resolvedModelLabelForRecord}), NOT PERSISTED
   * on the record — the `canSetModelLive` precedent — so the turn path's
   * allowlist clone has nothing new to destroy. Absent when it cannot be derived
   * (non-claude, no stored advertisement, a custom pin): never a guess.
   */
  resolvedModelLabel?: string;
  /**
   * What the API actually SERVED on the last turn — verbatim
   * `record.acpx.served.model` (e.g. `claude-opus-5-5`). Absent until the first
   * served turn. The truth a label is checked against, never the other way round.
   */
  servedModel?: string;
  // brick://874fee67 — projected so acpx-ui's hot-path (record-skipping) session
  // rebuild shows the real style in the chat header instead of a UI default
  // (the brick://4d517be2 failure class: passes typecheck+build, fails only at
  // runtime). `outputStyle` is the DURABLE session_options value, not the live
  // desired_config_options one — the durable field is what a respawn re-applies.
  outputStyleDesired?: string;
  // Whether this session's agent advertises the `outputStyle` config option.
  // THREE-VALUED ON PURPOSE: true / false / undefined = UNKNOWN (the record never
  // captured config_options — an old session, or an adapter that predates the
  // feature). Collapsing unknown into either neighbour produces either a control
  // that silently does nothing or a hidden working feature (design §6).
  outputStyleSupported?: boolean;
  // APPLIED: the style the session's CURRENT LIVE QUERY was built with
  // (acpx-level `applied_output_style`). Projected alongside `outputStyleDesired` because the two together are what the header renders: equal =
  // installed, differing = a change is pending until the owner recycles. Without
  // this on the hot path the chip cannot distinguish those states without a
  // per-record read on every ~2 Hz list rebuild.
  // ⚠️ This is OUR action record, never the harness `output_style` readback —
  // keep the two names distinct all the way to the client (spec §7).
  outputStyleApplied?: string;
  // REFUSED: a style the agent DECLINED because it does not exist under the
  // subscription this session moved to (`refused_output_style`). We stamp
  // `applied = "default"` and RETIRE THE RETRY, so `desired !== applied` stays true
  // forever — which means a consumer that sees only that pair on the hot path
  // renders the refusal as a pending install and promises it on every message,
  // permanently. Projected for exactly that reason: it is the term that turns the
  // promise off and lets the UI say "unavailable on this subscription" instead
  // (brick://874fee67 TESTER-PLAN §R5; found live in acpx-ui as brick://31af5eaf
  // F-2, where the field stopped dead at this boundary).
  outputStyleRefused?: string;
  autoFailover?: boolean;
  // brick://4d517be2 — projected so acpx-ui's hot-path (record-skipping) session
  // rebuild surfaces the two new policy toggles + the degrade marker in the chat
  // header without a per-record read (mirrors autoFailover). `degradedFrom` is the
  // pre-degrade Fable id, projected only while model_source==='explicit-degrade'.
  autoSubscription?: boolean;
  fableDegradeOk?: boolean;
  modelSource?: string;
  degradedFrom?: string;
  subscription?: string;
  profile?: string;
  subscriptionSwitch?: SessionIndexSubscriptionSwitch;
  accountSwitch?: SessionIndexAccountSwitch;
  templateEnabled?: boolean;
  templateCreatedAt?: string;
  templateAutoPrompt?: string;
  // Slug + version (W13-01). Projected so the latest-per-slug collapse + slug
  // resolution run off the index with no per-record read. effectiveSlug =
  // templateSlug ?? slugify(name); the comparator (template-slug.ts Appendix B)
  // uses templateVersion/templateCreatedAt to pick the latest.
  templateSlug?: string;
  templateVersion?: number;
  /**
   * SEATS (brick 5ad22d5d, C2). Mirrors `SessionRecord.seatId` — see its
   * doc comment in `types.ts`. MANDATORY on this leg, not merely additive
   * enrichment: `holderActive` (below) routes delivery, and
   * `SessionRecord.parentSetAt`'s own comment above documents the exact
   * hazard a routing field stopping at the record creates — acpx-ui's hot
   * path never opens `<id>.json`, it synthesises its view from THIS entry.
   */
  seatId?: string;
  /** Mirrors `SessionRecord.holderOrdinal`. */
  holderOrdinal?: number;
  /** Mirrors `SessionRecord.holderActive`. See `seatId` above: this is the
   * field the hazard is about. */
  holderActive?: boolean;
  /**
   * Mirrors `SessionRecord.parentSeatId`. Projected here for the SAME reason
   * `parentSessionId`/`parentSessionUrl` are (above): `session-reparent.ts`'s
   * F4 divergence-healing compares the record's `parentSessionId` against
   * this entry's, so a `parentSeatId` that stopped at the record would be
   * invisible to that same torn-write hazard class.
   */
  parentSeatId?: string;
  /**
   * Brick dce67687 D2 — the record's `persist_failure` mark, VERBATIM: present while the record on disk
   * says its writes are failing. atrium's row chip and parent notice read it here, because the hot path
   * never opens `<id>.json`.
   *
   * ⚠️ BOTH index legs carry it (`toSessionIndexEntry` + `parseIndexEntry`): missing from the parse leg,
   * the mark is stripped from the entry on the next rewrite caused by ANY other session, with typecheck
   * and build green. `test/record-persist-failure.test.ts` G3 is the guard.
   */
  persistFailure?: RecordPersistFailure;
};

export type SessionIndex = {
  schema: typeof SESSION_INDEX_SCHEMA;
  files: string[];
  entries: SessionIndexEntry[];
};

/**
 * Every key `SessionIndexEntry` declares — the keys `parseIndexEntry` validates itself. Typed as a
 * `Record` over `keyof SessionIndexEntry`, so the compiler checks BOTH directions: a field added to
 * the type and missing here is a missing-property error, a key here the type does not declare is an
 * excess-property error. Helper-parsed groups (`seat-fields.ts`) are listed like any other key.
 *
 * ⚠️ A KEY MISSING FROM THIS TABLE WOULD BE PASSED THROUGH VERBATIM INSTEAD OF VALIDATED — a
 * wrong-typed value the parser drops would come back through the pass-through. That is why the
 * table is exhaustive by construction rather than "the keys the parsed result happens to carry".
 */
const SESSION_INDEX_ENTRY_KEY_TABLE: Record<keyof SessionIndexEntry, true> = {
  file: true,
  acpxRecordId: true,
  acpSessionId: true,
  agentName: true,
  agentCommand: true,
  cwd: true,
  closed: true,
  lastUsedAt: true,
  kind: true,
  name: true,
  lastWriteAt: true,
  activePath: true,
  lastPromptAt: true,
  favorite: true,
  title: true,
  createdAt: true,
  parentSessionId: true,
  parentSessionUrl: true,
  parentSetAt: true,
  spawnedBySessionId: true,
  forkedFromSessionId: true,
  forkedAtMessageIndex: true,
  forkedAtMessageIndexRequested: true,
  metadataBrick: true,
  metadataBrickValidation: true,
  metadataSpawnState: true,
  metadataInfra: true,
  metadataInfraPurpose: true,
  metadataInfraWakeupId: true,
  metadataBywayViewAt: true,
  byway: true,
  currentModelId: true,
  sessionModel: true,
  promptImageSupported: true,
  desiredEffort: true,
  depthOutcome: true,
  depthServed: true,
  lastTurnProvider: true,
  lastTurnNativeFinishReason: true,
  lastTurnProviderAt: true,
  startedBy: true,
  principal: true,
  atriumOs: true,
  sleeping: true,
  createdBy: true,
  forkTemplate: true,
  worktree: true,
  canSetModelLive: true,
  resolvedModelLabel: true,
  servedModel: true,
  outputStyleDesired: true,
  outputStyleSupported: true,
  outputStyleApplied: true,
  outputStyleRefused: true,
  autoFailover: true,
  autoSubscription: true,
  fableDegradeOk: true,
  modelSource: true,
  degradedFrom: true,
  subscription: true,
  profile: true,
  subscriptionSwitch: true,
  accountSwitch: true,
  templateEnabled: true,
  templateCreatedAt: true,
  templateAutoPrompt: true,
  templateSlug: true,
  templateVersion: true,
  seatId: true,
  holderOrdinal: true,
  holderActive: true,
  parentSeatId: true,
  persistFailure: true,
};

/** The KNOWN index keys (see {@link SESSION_INDEX_ENTRY_KEY_TABLE}, which the compiler holds exhaustive). */
export const SESSION_INDEX_ENTRY_KEYS: readonly (keyof SessionIndexEntry)[] = Object.keys(
  SESSION_INDEX_ENTRY_KEY_TABLE,
) as (keyof SessionIndexEntry)[];

const KNOWN_SESSION_INDEX_KEYS: ReadonlySet<string> = new Set(SESSION_INDEX_ENTRY_KEYS);

/**
 * Index keys a past build wrote and a later build RETIRED. `parseIndexEntry` strips them, so a
 * retired key leaves every entry on the next whole-index rewrite — the pass-through below would
 * otherwise keep it forever on entries whose record is never rewritten (closed sessions).
 *
 * ⚠️ RETIRING AN INDEX KEY MEANS ADDING IT HERE, in the commit that removes it from
 * `SessionIndexEntry`. And a retired key must NEVER be reused with a new meaning: an owner on a
 * build from before the reuse would strip it again. The `satisfies` clause makes declaring one of
 * these on `SessionIndexEntry` a type error.
 *
 * Seeded from history: `metadataTaskFolder` (478dab60, the legacy task_folder mechanism),
 * `outputStyle` / `appliedOutputStyle` (861dbc0d, renamed to `outputStyleDesired` /
 * `outputStyleApplied`).
 *
 * 🛑 ROLLOUT RULE — WHAT THE PASS-THROUGH DOES NOT COVER (brick 38e495f3, TE finding F-1): only a NEW
 * OPTIONAL key is forward-compatible. A new `kind` value, a new REQUIRED field, or a type change of a
 * required field makes the entry fail `parseIndexEntry` on an older build, and `readSessionIndex` then
 * rejects the WHOLE index: the next write rebuilds it from records and strips every forward-compat
 * key from every entry. Such a change must ship the READER's acceptance one release before any
 * writer emits it.
 */
const RETIRED_SESSION_INDEX_KEY_TABLE = {
  metadataTaskFolder: true,
  outputStyle: true,
  appliedOutputStyle: true,
} as const satisfies Record<string, true> & Partial<Record<keyof SessionIndexEntry, never>>;

export const RETIRED_SESSION_INDEX_KEYS: ReadonlySet<string> = new Set(
  Object.keys(RETIRED_SESSION_INDEX_KEY_TABLE),
);

/**
 * Copy every key of `raw` that is neither KNOWN nor RETIRED onto `entry`, VERBATIM, whatever its
 * JSON type (brick 38e495f3). This is the forward-compat half of the index: an owner on build N
 * rewrites the whole index every few seconds, and before this it rebuilt every untouched entry from
 * its own field list — stripping every key build N+1 had added, from every session, on every write.
 * Build N never reads an unknown key, so its shape cannot hurt it; build N+1 validates it through
 * its own parser.
 *
 * `defineProperty`, not assignment: a JSON `__proto__` key is an own data property, and assigning
 * it would set the entry's prototype instead of carrying the key.
 *
 * ⚠️ DO NOT CARRY THESE ONTO A TOUCHED ENTRY. `toSessionIndexEntry` stays a pure projection of the
 * record: carrying the previous entry's unknown keys forward would let an old build preserve a value
 * the new build has since changed in the record. `test/session-index-unknown-keys.test.ts` pins both.
 */
function carryUnknownIndexKeys(
  entry: SessionIndexEntry,
  raw: Record<string, unknown>,
): SessionIndexEntry {
  for (const [key, value] of Object.entries(raw)) {
    if (KNOWN_SESSION_INDEX_KEYS.has(key) || RETIRED_SESSION_INDEX_KEYS.has(key)) {
      continue;
    }
    Object.defineProperty(entry, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return entry;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const INDEX_SUBSCRIPTION_SWITCH_REASONS = new Set<string>([
  "manual",
  "failover",
  "locked",
  "selection",
]);

function isIndexSubscriptionSwitchReason(
  value: unknown,
): value is SessionIndexSubscriptionSwitch["reason"] {
  return typeof value === "string" && INDEX_SUBSCRIPTION_SWITCH_REASONS.has(value);
}

function parseIndexSubscriptionSwitch(value: unknown): SessionIndexSubscriptionSwitch | undefined {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.to !== "string" ||
    !isIndexSubscriptionSwitchReason(record.reason) ||
    typeof record.at !== "string"
  ) {
    return undefined;
  }
  return {
    ...(typeof record.from === "string" ? { from: record.from } : {}),
    to: record.to,
    reason: record.reason,
    at: record.at,
  };
}

function isValidIndexAccountSwitch(record: Record<string, unknown>): record is {
  fromProfile?: string;
  toProfile: string;
  fromAccount?: string;
  toAccount: string;
  effectiveAccount?: string;
  effectiveProfile?: string;
  effectiveAuthMode?: string;
  effectiveAnchor?: string;
  effectiveResolutionMethod?: "path" | "selection";
  reason: "manual" | "failover" | "locked" | "selection";
  at: string;
} {
  return (
    typeof record.toProfile === "string" &&
    typeof record.toAccount === "string" &&
    (record.reason === "manual" ||
      record.reason === "failover" ||
      record.reason === "locked" ||
      record.reason === "selection") &&
    typeof record.at === "string"
  );
}

type IndexAccountSwitchStringKey = Exclude<
  keyof Omit<SessionIndexAccountSwitch, "reason" | "at">,
  "effectiveResolutionMethod"
>;

function assignOptionalAccountSwitchString(
  target: Partial<SessionIndexAccountSwitch>,
  key: IndexAccountSwitchStringKey,
  value: unknown,
): void {
  if (typeof value === "string") {
    target[key] = value;
  }
}

function accountSwitchMetadata(
  record: Record<string, unknown>,
): Partial<SessionIndexAccountSwitch> {
  const metadata: Partial<SessionIndexAccountSwitch> = {};
  assignOptionalAccountSwitchString(metadata, "fromProfile", record.fromProfile);
  assignOptionalAccountSwitchString(metadata, "fromAccount", record.fromAccount);
  assignOptionalAccountSwitchString(metadata, "effectiveAccount", record.effectiveAccount);
  assignOptionalAccountSwitchString(metadata, "effectiveProfile", record.effectiveProfile);
  assignOptionalAccountSwitchString(metadata, "effectiveAuthMode", record.effectiveAuthMode);
  assignOptionalAccountSwitchString(metadata, "effectiveAnchor", record.effectiveAnchor);
  if (
    record.effectiveResolutionMethod === "path" ||
    record.effectiveResolutionMethod === "selection"
  ) {
    metadata.effectiveResolutionMethod = record.effectiveResolutionMethod;
  }
  return metadata;
}

function parseIndexAccountSwitch(value: unknown): SessionIndexAccountSwitch | undefined {
  const record = asRecord(value);
  if (!record || !isValidIndexAccountSwitch(record)) {
    return undefined;
  }
  return {
    toProfile: record.toProfile,
    toAccount: record.toAccount,
    ...accountSwitchMetadata(record),
    reason: record.reason,
    at: record.at,
  };
}

export type SessionCreatedBy = {
  kind: "wakeup" | "trigger-run" | "auto-session" | "mail";
  label: string;
  ref: string;
};

const CREATED_BY_KINDS: ReadonlySet<string> = new Set([
  "wakeup",
  "trigger-run",
  "auto-session",
  "mail",
]);

function createdByOf(kind: unknown, label: unknown, ref: unknown): SessionCreatedBy | undefined {
  return typeof kind === "string" &&
    CREATED_BY_KINDS.has(kind) &&
    typeof label === "string" &&
    typeof ref === "string"
    ? { kind: kind as SessionCreatedBy["kind"], label, ref }
    : undefined;
}

/** Parse leg: an index entry's `createdBy` object (hand-/acpx-ui-writable, so validated). */
function createdByFromIndexEntry(raw: unknown): SessionCreatedBy | undefined {
  const value = asRecord(raw);
  return value ? createdByOf(value.kind, value.label, value.ref) : undefined;
}

function forkTemplateOf(id: unknown, name: unknown): { id: string; name: string } | undefined {
  return typeof id === "string" && id.length > 0 && typeof name === "string"
    ? { id, name }
    : undefined;
}

/** Parse leg: an index entry's `forkTemplate` object (hand-/acpx-ui-writable, so validated). */
function forkTemplateFromIndexEntry(raw: unknown): { id: string; name: string } | undefined {
  const value = asRecord(raw);
  return value ? forkTemplateOf(value.id, value.name) : undefined;
}

/** Key prefix of the human-identity metadata atrium records on a session it starts. */
export const STARTED_BY_METADATA_PREFIX = "started_by_";

/**
 * The `started_by_*` entries of `source`, verbatim, or undefined when there are none.
 * Non-string values are dropped (the record's metadata is `Record<string,string>`; the
 * index file is hand-/acpx-ui-writable, so the parse leg cannot assume it).
 */
function startedByFrom(source: unknown): Record<string, string> | undefined {
  return stringEntriesWithPrefix(source, STARTED_BY_METADATA_PREFIX);
}

/** The `principal_*` entries of `source`, verbatim, strings only — the same rule as {@link startedByFrom}. */
function principalFrom(source: unknown): Record<string, string> | undefined {
  return stringEntriesWithPrefix(source, PRINCIPAL_METADATA_PREFIX);
}

export type SessionWorktree = { path: string; branch: string; repo: string };

function worktreeOf(
  worktreePath: unknown,
  branch: unknown,
  repo: unknown,
): SessionWorktree | undefined {
  return typeof worktreePath === "string" && typeof branch === "string" && typeof repo === "string"
    ? { path: worktreePath, branch, repo }
    : undefined;
}

/** Projection leg: the record's three flat `worktree_*` metadata strings. */
function worktreeFromMetadata(
  metadata: Record<string, string> | undefined,
): SessionWorktree | undefined {
  return worktreeOf(metadata?.worktree_path, metadata?.worktree_branch, metadata?.worktree_repo);
}

/** Parse leg: an index entry's `worktree` object (hand-/acpx-ui-writable, so validated). */
function worktreeFromIndexEntry(raw: unknown): SessionWorktree | undefined {
  const value = asRecord(raw);
  return value ? worktreeOf(value.path, value.branch, value.repo) : undefined;
}

function parseIndexEntry(raw: unknown): SessionIndexEntry | undefined {
  const record = asRecord(raw);
  if (!record) {
    return undefined;
  }
  // 🛑 NOT FORWARD-COMPATIBLE (brick 38e495f3, TE F-1): a rejection here rejects the WHOLE index
  // (`readSessionIndex`), and the rebuild that follows strips every unknown key. A new `kind` value, a
  // new required field or a required field's type change ships the reader's acceptance one release
  // before any writer emits it — see the rollout rule at `RETIRED_SESSION_INDEX_KEY_TABLE`.
  if (!hasRequiredIndexEntryFields(record)) {
    return undefined;
  }
  if (record.kind !== undefined && record.kind !== "session" && record.kind !== "subagent") {
    return undefined;
  }
  // Preserve the optional hot-path enrichment fields untouched. This is
  // load-bearing: writeSessionRecordInternal rebuilds only the touched entry via
  // toSessionIndexEntry and writes back every OTHER entry exactly as parsed here
  // — so dropping these on parse would strip enrichment off all untouched
  // sessions on every record write. Lenient: a wrong-typed optional field is
  // dropped, never rejects the entry. Keys this build does not know are carried
  // verbatim (carryUnknownIndexKeys), so a NEWER build's fields survive too.
  return carryUnknownIndexKeys(parseKnownIndexEntryFields(record, record.kind), record);
}

// eslint-disable-next-line complexity -- flat field-by-field projection of the optional hot-path enrichment scalars; linear, not branchy logic
function parseKnownIndexEntryFields(
  record: Record<string, unknown> & {
    file: string;
    acpxRecordId: string;
    acpSessionId: string;
    agentCommand: string;
    cwd: string;
    lastUsedAt: string;
    closed: boolean;
  },
  kind: "session" | "subagent" | undefined,
): SessionIndexEntry {
  return {
    file: record.file,
    acpxRecordId: record.acpxRecordId,
    acpSessionId: record.acpSessionId,
    agentName: optionalString(record.agentName),
    agentCommand: record.agentCommand,
    cwd: record.cwd,
    closed: record.closed,
    lastUsedAt: record.lastUsedAt,
    kind,
    lastWriteAt: optionalString(record.lastWriteAt),
    activePath: optionalString(record.activePath),
    lastPromptAt: optionalString(record.lastPromptAt),
    favorite: optionalBoolean(record.favorite),
    title: typeof record.title === "string" ? record.title : undefined,
    ...(typeof record.name === "string" && record.name.length > 0 ? { name: record.name } : {}),
    createdAt: optionalString(record.createdAt),
    parentSessionId: optionalString(record.parentSessionId),
    parentSessionUrl: optionalString(record.parentSessionUrl),
    // BOTH index legs (brick://874fee67, brick c99f9994): this parser reconstructs
    // an entry from index.json on reconcile, so a field missing HERE is stripped on
    // the next daemon rewrite even though the projection below is correct.
    parentSetAt: optionalString(record.parentSetAt),
    spawnedBySessionId: optionalString(record.spawnedBySessionId),
    forkedFromSessionId: optionalString(record.forkedFromSessionId),
    forkedAtMessageIndex: optionalFiniteNumber(record.forkedAtMessageIndex),
    forkedAtMessageIndexRequested: optionalFiniteNumber(record.forkedAtMessageIndexRequested),
    ...parseBrickFieldsFromIndexEntry(record),
    metadataSpawnState: optionalString(record.metadataSpawnState),
    metadataInfra: optionalBoolean(record.metadataInfra),
    metadataInfraPurpose: optionalString(record.metadataInfraPurpose),
    metadataInfraWakeupId: optionalString(record.metadataInfraWakeupId),
    metadataBywayViewAt: optionalString(record.metadataBywayViewAt),
    byway: optionalBoolean(record.byway),
    currentModelId: optionalString(record.currentModelId),
    sessionModel: optionalString(record.sessionModel),
    promptImageSupported: optionalBoolean(record.promptImageSupported),
    desiredEffort: optionalString(record.desiredEffort),
    depthOutcome: optionalString(record.depthOutcome),
    depthServed: optionalString(record.depthServed),
    // BOTH index legs, like brick://874fee67: this parser reconstructs an entry
    // from index.json on reconcile, so a field missing HERE is stripped on the
    // next daemon rewrite even though the projection below is correct.
    lastTurnProvider: optionalString(record.lastTurnProvider),
    lastTurnNativeFinishReason: optionalString(record.lastTurnNativeFinishReason),
    lastTurnProviderAt: optionalString(record.lastTurnProviderAt),
    startedBy: startedByFrom(record.startedBy),
    // BOTH index legs: the projection leg is `toSessionIndexEntry`'s `principalFrom(metadata)`.
    principal: principalFrom(record.principal),
    // BOTH index legs (P3a §1.7): the projection leg is `toSessionIndexEntry`'s `atriumOsFrom(metadata)`.
    atriumOs: atriumOsFrom(record.atriumOs),
    // BOTH index legs (UMQ K7): the projection leg is `toSessionIndexEntry`'s `sleeping` / `createdBy`.
    sleeping: record.sleeping === true ? true : undefined,
    createdBy: createdByFromIndexEntry(record.createdBy),
    forkTemplate: forkTemplateFromIndexEntry(record.forkTemplate),
    // BOTH index legs: the projection leg is `toSessionIndexEntry`'s `worktreeFromMetadata`.
    worktree: worktreeFromIndexEntry(record.worktree),
    canSetModelLive:
      typeof record.canSetModelLive === "boolean" ? record.canSetModelLive : undefined,
    // brick ebfe4c3c: BOTH index legs. Miss these and the next rewrite of ANY
    // session strips them from every untouched entry.
    resolvedModelLabel: optionalString(record.resolvedModelLabel),
    servedModel: optionalString(record.servedModel),
    // brick://874fee67: BOTH index legs. This parser reconstructs an entry from
    // index.json on reconcile — miss it and an acpx-ui-written entry is stripped
    // on the next daemon rewrite, exactly as autoSubscription is parsed above.
    outputStyleDesired: optionalString(record.outputStyleDesired),
    outputStyleSupported: optionalBoolean(record.outputStyleSupported),
    outputStyleApplied: optionalString(record.outputStyleApplied),
    outputStyleRefused: optionalString(record.outputStyleRefused),
    autoFailover: optionalBoolean(record.autoFailover),
    autoSubscription: optionalBoolean(record.autoSubscription),
    fableDegradeOk: optionalBoolean(record.fableDegradeOk),
    modelSource: optionalString(record.modelSource),
    degradedFrom: optionalString(record.degradedFrom),
    subscription: optionalString(record.subscription),
    profile: optionalString(record.profile),
    subscriptionSwitch: parseIndexSubscriptionSwitch(record.subscriptionSwitch),
    accountSwitch: parseIndexAccountSwitch(record.accountSwitch),
    templateEnabled: optionalBoolean(record.templateEnabled),
    templateCreatedAt: optionalString(record.templateCreatedAt),
    templateAutoPrompt: optionalString(record.templateAutoPrompt),
    templateSlug: optionalString(record.templateSlug),
    templateVersion: optionalFiniteNumber(record.templateVersion),
    ...parseSeatFieldsFromIndexEntry(record),
    // BOTH index legs (brick dce67687): the projection leg is `toSessionIndexEntry`'s `persistFailure`.
    persistFailure: parseRecordPersistFailure(record.persistFailure),
  };
}

/**
 * 🛑 Adding a field here, or changing one's type, is NOT forward-compatible (brick 38e495f3, TE F-1):
 * an older build rejects the entry, hence the whole index. Ship the reader's acceptance one release
 * before any writer emits it — the rollout rule at `RETIRED_SESSION_INDEX_KEY_TABLE`.
 */
function hasRequiredIndexEntryFields(record: Record<string, unknown>): record is Record<
  string,
  unknown
> & {
  file: string;
  acpxRecordId: string;
  acpSessionId: string;
  agentName?: string;
  agentCommand: string;
  cwd: string;
  lastUsedAt: string;
  closed: boolean;
} {
  return (
    ["file", "acpxRecordId", "acpSessionId", "agentCommand", "cwd", "lastUsedAt"].every(
      (key) => typeof record[key] === "string",
    ) && typeof record.closed === "boolean"
  );
}

export function sessionIndexPath(sessionDir: string): string {
  return path.join(sessionDir, "index.json");
}

// Agent's advertised image-prompt capability, derived from the record's
// agentCapabilities.promptCapabilities.image. Mirrors acpx-ui's
// extractPromptImageSupported EXACTLY (`typeof boolean ? value : undefined`) so the
// projected index field and acpx-ui's record-read derivation agree byte-for-byte —
// this is one half of the cross-repo W13-18 contract (the other half: acpx-ui reads
// `entry.promptImageSupported` and drops its per-record fallback). undefined = the
// agent never advertised a boolean (older record / capability never captured).
function promptImageSupportedFromRecord(record: SessionRecord): boolean | undefined {
  const image = record.agentCapabilities?.promptCapabilities?.image;
  return typeof image === "boolean" ? image : undefined;
}

// brick://874fee67: support is derived from what the ADAPTER ADVERTISES, never
// from the agent name — during a rollout an updated acpx-ui talks to sessions on
// a not-yet-updated adapter, where agent-type sniffing would say "claude →
// supported" and show a control that does nothing (design §6). Absent
// config_options is UNKNOWN (undefined), not "unsupported".
function outputStyleSupportedFromRecord(acpx: SessionRecord["acpx"]): boolean | undefined {
  const advertised = acpx?.config_options;
  if (!Array.isArray(advertised)) {
    return undefined;
  }
  return advertised.some((option) => option?.id === "outputStyle");
}

/**
 * Whether THIS SESSION can actually have its model changed live (F-12, brick
 * 2dc93747) — the STATIC descriptor REFINED by what this session's adapter
 * actually advertised.
 *
 * ⚠️ THE STATIC FLAG OVER-CLAIMS AND THE UI READS IT. Staging served a harness
 * with `canSetModelLive: true` while its adapter had advertised NO selectable
 * `model` option, so the live-model control would be offered on a session where
 * it can only ever refuse. Daniel's requirement is "declared in acpx, REFINED by
 * what the adapter advertises at runtime"; only the first half was reaching a
 * consumer.
 *
 * ⚠️ IT IS PROJECTED ONTO THE INDEX ENTRY, not only into the detail view, for the
 * same reason `forkedAtMessageIndexRequested` and `depthOutcome` are: the chat
 * header reads its view from the entry on the enriched hot path (acpx-ui
 * `projectEntryToRawView`, where `sessionData` is null), so a value that stops at
 * the record fails only at RUNTIME while typecheck and build stay green.
 *
 * ⚠️ DERIVED AT PROJECTION, NOT PERSISTED. It is a function of the record's own
 * `agent_command` + `config_options`, so it cannot go stale against them and it
 * needs no round-trip, clone or parse leg — the three legs a new persisted field
 * would have needed, one of which has already been missed once in this block.
 *
 * `undefined` when the descriptor cannot classify the agent: acpx has no claim to
 * make about an adapter it has never seen, and answering `false` would hide a
 * control that may work perfectly.
 */
function canSetModelLiveFromRecord(record: SessionRecord): boolean | undefined {
  const harness = harnessIdForAgentCommand(record.agentCommand);
  if (harness === undefined) {
    return undefined;
  }
  // ⚠️ A LEARNED REFUSAL BEATS ANY ADVERTISEMENT. pi ADVERTISES models (371 of
  // them) and still answers `-32601 Method not found` for `session/set_model` on
  // the pinned adapter, so no advertisement-based check can catch it. Once the
  // adapter has proven the method absent, the control must not be offered again.
  if (modelSetMethodKnownUnsupported(record)) {
    return false;
  }
  const advertised = record.acpx?.config_options;
  return resolveHarnessCapabilities(harness, advertised ? { configOptions: advertised } : undefined)
    .canSetModelLive;
}

// eslint-disable-next-line complexity -- flat field-by-field projection of the optional hot-path enrichment scalars; linear, not branchy logic
export function toSessionIndexEntry(record: SessionRecord, fileName: string): SessionIndexEntry {
  const acpx = record.acpx;
  const sessionOptions = acpx?.session_options;
  const metadata = record.metadata;
  // undefined-valued fields are dropped by JSON.stringify in writeSessionIndex,
  // so the index stays lean — only fields the record actually carries are
  // persisted. Every field below is a small scalar (or the tiny subscription
  // switch breadcrumb); the bulky `messages` array is never projected.
  return {
    file: fileName,
    acpxRecordId: record.acpxRecordId,
    acpSessionId: record.acpSessionId,
    agentName: record.agentName,
    agentCommand: record.agentCommand,
    cwd: record.cwd,
    closed: record.closed === true,
    lastUsedAt: record.lastUsedAt,
    kind: record.kind,
    lastWriteAt: record.eventLog?.last_write_at,
    activePath: record.eventLog?.active_path,
    lastPromptAt: record.lastPromptAt,
    favorite: record.favorite,
    title: record.title ?? undefined,
    createdAt: record.createdAt,
    parentSessionId: record.parentSessionId,
    parentSessionUrl: record.parentSessionUrl,
    parentSetAt: record.parentSetAt,
    spawnedBySessionId: record.spawnedBySessionId,
    forkedFromSessionId: record.forkedFromSessionId,
    forkedAtMessageIndex: record.forkedAtMessageIndex,
    forkedAtMessageIndexRequested: record.forkedAtMessageIndexRequested,
    ...brickFieldsToIndexEntry(record),
    metadataSpawnState: metadata?.spawn_state,
    // Infra label (brick 2ac729a4): flat string keys → hot-path index scalars.
    metadataInfra: metadata?.infra === "1" ? true : undefined,
    metadataInfraPurpose: metadata?.infra_purpose,
    metadataInfraWakeupId: metadata?.infra_wakeup_id,
    metadataBywayViewAt: metadata?.byway_view_at,
    byway: metadata?.byway === "1" ? true : undefined,
    currentModelId: acpx?.current_model_id,
    sessionModel: sessionOptions?.model,
    promptImageSupported: promptImageSupportedFromRecord(record),
    desiredEffort: acpx?.desired_config_options?.effort,
    depthOutcome: acpx?.depth_projection?.outcome,
    depthServed: acpx?.depth_projection?.served,
    // `?? undefined`: the record stores `null` for "observed, but the response
    // named none", and an index scalar carries absence as absence.
    lastTurnProvider: acpx?.last_turn_provider?.provider_name ?? undefined,
    lastTurnNativeFinishReason: acpx?.last_turn_provider?.native_finish_reason ?? undefined,
    lastTurnProviderAt: acpx?.last_turn_provider?.at,
    // BOTH index legs: the parse leg is `parseIndexEntry`'s `startedBy`.
    startedBy: startedByFrom(metadata),
    // BOTH index legs: the parse leg is `parseIndexEntry`'s `principal`.
    principal: principalFrom(metadata),
    // BOTH index legs (P3a §1.7): the parse leg is `parseIndexEntry`'s `atriumOs`.
    atriumOs: atriumOsFrom(metadata),
    // BOTH index legs (UMQ K7): the parse leg is `parseIndexEntry`'s `sleeping` / `createdBy`.
    sleeping: acpx?.sleeping ? true : undefined,
    createdBy: createdByOf(
      metadata?.created_by_kind,
      metadata?.created_by_label,
      metadata?.created_by_ref,
    ),
    // CONTRACTS A-5 (settled by U2): `template_source` IS the template record id on a copy, so atrium
    // writes only `fork_template_name`; the clause shows when the name is set.
    forkTemplate: forkTemplateOf(metadata?.template_source, metadata?.fork_template_name),
    // BOTH index legs: the parse leg is `parseIndexEntry`'s `worktreeFromIndexEntry`.
    worktree: worktreeFromMetadata(metadata),
    outputStyleDesired: sessionOptions?.output_style,
    canSetModelLive: canSetModelLiveFromRecord(record),
    resolvedModelLabel: resolvedModelLabelForRecord(record),
    // `servedModelOf` omits `<synthetic>`: records stamped by an acpx that predates
    // the producer fix still carry it, and the header would print "served <synthetic>".
    servedModel: servedModelOf(record),
    outputStyleSupported: outputStyleSupportedFromRecord(acpx),
    outputStyleApplied: acpx?.applied_output_style,
    outputStyleRefused: acpx?.refused_output_style,
    autoFailover: sessionOptions?.auto_failover,
    autoSubscription: sessionOptions?.auto_subscription,
    fableDegradeOk: sessionOptions?.fable_degrade_ok,
    modelSource: sessionOptions?.model_source,
    degradedFrom:
      sessionOptions?.model_source === "explicit-degrade"
        ? sessionOptions?.fable_degrade?.from
        : undefined,
    subscription: sessionOptions?.subscription,
    profile: sessionOptions?.profile,
    subscriptionSwitch: sessionOptions?.subscription_switch,
    accountSwitch: sessionOptions?.account_switch,
    templateEnabled: record.template?.enabled,
    templateCreatedAt: record.template?.created_at,
    templateAutoPrompt: record.template?.auto_prompt,
    templateSlug: record.template?.slug,
    templateVersion: record.template?.version,
    ...seatFieldsToIndexEntry(record),
    // BOTH index legs (brick dce67687): the parse leg is `parseIndexEntry`'s `persistFailure`.
    persistFailure: record.persistFailure,
  };
}

export async function readSessionIndex(sessionDir: string): Promise<SessionIndex | undefined> {
  const filePath = sessionIndexPath(sessionDir);
  try {
    const payload = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(payload) as unknown;
    const record = asRecord(parsed);
    if (!record || record.schema !== SESSION_INDEX_SCHEMA || !Array.isArray(record.files)) {
      return undefined;
    }
    const files = record.files.filter((entry): entry is string => typeof entry === "string");
    if (files.length !== record.files.length || !Array.isArray(record.entries)) {
      return undefined;
    }
    const entries = record.entries
      .map((entry) => parseIndexEntry(entry))
      .filter((entry): entry is SessionIndexEntry => Boolean(entry));
    if (entries.length !== record.entries.length) {
      return undefined;
    }
    return {
      schema: SESSION_INDEX_SCHEMA,
      files,
      entries,
    };
  } catch {
    return undefined;
  }
}

/**
 * The entry's `name`, PROJECTED from the seat (D-NAME-HARD-MIGRATION): the seat's trimmed name
 * on an entry whose seat has one, no `name` key on every other entry (seat-less, no row, or a
 * nameless seat). One `seats.json` read per index write. An UNHEALTHY store, and a seat whose
 * row is malformed, are not evidence of "no name" — those entries keep what they carry.
 */
async function projectSeatNames(
  sessionDir: string,
  entries: readonly SessionIndexEntry[],
): Promise<SessionIndexEntry[]> {
  const store = await readSeatStore(sessionDir);
  if (store.fileState === "malformed" || store.fileState === "unreadable") {
    return [...entries];
  }
  return entries.map((entry) => {
    if (entry.seatId === undefined) {
      return withProjectedName(entry, undefined);
    }
    return store.malformedSeatIds.includes(entry.seatId)
      ? entry
      : withProjectedName(entry, store.seats.get(entry.seatId)?.name);
  });
}

/** The entry carrying `seatName` (trimmed) as its `name`, or none when the seat has none. */
function withProjectedName(
  entry: SessionIndexEntry,
  seatName: string | undefined,
): SessionIndexEntry {
  const name = seatName?.trim() || undefined;
  if (entry.name === name) {
    return entry;
  }
  const projected = { ...entry };
  delete projected.name;
  return name === undefined ? projected : { ...projected, name };
}

// `new Intl.Collator().compare` IS `String.prototype.localeCompare` with the default locale and options, bound
// once: same order, without a collator lookup per comparison (a rewrite of a ~4 MB index sorts ~10^4 rows).
const lastUsedCollator = new Intl.Collator();

/**
 * The entries newest-first by `lastUsedAt`. An already-ordered list — the usual case, a rewrite after a few
 * rows changed — is returned as it is (a stable sort of an ordered list is that list), so the O(n log n)
 * sort is paid only when something moved (brick 5e64449b: the index rewrite is inside the index lock).
 */
function sortedByLastUsed(entries: readonly SessionIndexEntry[]): SessionIndexEntry[] {
  const compare = (a: SessionIndexEntry, b: SessionIndexEntry): number =>
    lastUsedCollator.compare(b.lastUsedAt, a.lastUsedAt);
  for (let i = 1; i < entries.length; i += 1) {
    const previous = entries[i - 1];
    const current = entries[i];
    if (previous !== undefined && current !== undefined && compare(previous, current) > 0) {
      return entries.toSorted(compare);
    }
  }
  return [...entries];
}

export async function writeSessionIndex(
  sessionDir: string,
  index: {
    files: string[];
    entries: SessionIndexEntry[];
  },
): Promise<void> {
  const filePath = sessionIndexPath(sessionDir);
  assertBoxWideWriteAllowed("index", filePath);
  const entries = await projectSeatNames(sessionDir, index.entries);
  // Per-call randomUUID: `${pid}.${Date.now()}` alone is NOT unique. Two writes
  // from this process in the same millisecond build the identical temp path, so
  // the first rename wins and the second hits ENOENT — turning a concurrent
  // index write into a thrown error. Broader exposure than the per-session
  // record (repository.ts): the temp path derives only from `sessionDir`, so
  // EVERY concurrent index write in the store collides, not just same-record
  // ones — and there are two independent async writers (reconcileSessionIndex
  // below, and the index-update-queue flush). Uniqueness, not serialization:
  // this is a filename collision, and ordering here is deliberately free.
  const tempFile = `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  // Compact JSON (no pretty-print): parses identically for every consumer,
  // saves ~30-40% of bytes and stringify CPU per rewrite.
  const payload = JSON.stringify({
    schema: SESSION_INDEX_SCHEMA,
    files: [...index.files].toSorted(),
    entries: sortedByLastUsed(entries),
  });
  await fs.writeFile(tempFile, `${payload}\n`, "utf8");
  await fs.rename(tempFile, filePath);
}

/**
 * The session-record files in `sessionDir`, as the index itself enumerates them.
 *
 * ⚠️ EXPORTED SO B10's BACKFILL SHARES THIS ENUMERATION RATHER THAN RE-DERIVING IT.
 * A second `readdir` filter would be a second answer to "which files are records",
 * and the registry comment below is precisely the story of what happens when two
 * such filters disagree. The backfill must see exactly the population the index
 * sees, or a record it seats is one the index will never enrich.
 */
export async function listSessionRecordFiles(sessionDir: string): Promise<string[]> {
  return (await fs.readdir(sessionDir, { withFileTypes: true }))
    .filter(
      (entry) =>
        entry.isFile() &&
        // 🛑 THROUGH THE ONE PREDICATE, NOT A SUFFIX (`session-dir-files.ts`). This filter used to spell
        // `endsWith(".json")` and `index.json`, then the registry of store names; a `<id>.delivery.json`
        // sidecar (acpx-ui's delivery store) still passed and became a phantom member of `files` —
        // "drift" and a whole-index rewrite each time one appeared or went (brick 99bf1c0d). A deny-list
        // over a directory breaks every time a file is added, so what a record file IS is stated once,
        // as a shape, beside the store names.
        isSessionRecordFileName(entry.name),
    )
    .map((entry) => entry.name)
    .toSorted();
}

export async function readIndexEntryFromDisk(
  sessionDir: string,
  file: string,
): Promise<SessionIndexEntry | undefined> {
  try {
    const payload = await fs.readFile(path.join(sessionDir, file), "utf8");
    const parsed = parseSessionRecord(JSON.parse(payload));
    if (!parsed) {
      return undefined;
    }
    return toSessionIndexEntry(parsed, file);
  } catch {
    // corrupt, or vanished between readdir and read — treated the same as the
    // full-rebuild path: the file keeps its file-list row but gets no entry
    return undefined;
  }
}

// --json-strict guarantees machine-clean stderr; the CLI entrypoint suppresses
// the rebuild notice for those invocations (same class as session banners).
let rebuildLogSuppressed = false;

export function setSessionIndexRebuildLogSuppressed(suppressed: boolean): void {
  rebuildLogSuppressed = suppressed;
}

export async function rebuildSessionIndex(
  sessionDir: string,
  reason: string,
): Promise<SessionIndex> {
  // Full-store re-parse — the prod observable for the "zero full-store
  // rebuilds on new-file creation" target (VERIFICATION-ANNEX S4 greps for it).
  if (!rebuildLogSuppressed && rebuildNoteAllowed()) {
    process.stderr.write(`[acpx] full session-index rebuild (reason: ${reason})\n`);
  }
  // C10 / A8: in an agent pod the index is the control pod's file — a read there builds the answer
  // in memory and persists nothing (never the guard's throw on a plain read).
  if (isBoxWideFileInAgentPod(sessionIndexPath(sessionDir))) {
    return await buildSessionIndexFromDisk(sessionDir);
  }
  // Lock (re-entrant under a caller already holding it). The rebuild only PROJECTS durable
  // record files, so a lock timeout (brick ae547131 §6.2: the lock never proceeds unlocked) is not
  // fatal: the caller still gets the rebuilt index, it is just not persisted this time.
  try {
    return await withSessionIndexLock(sessionDir, async () => {
      const index = await buildSessionIndexFromDisk(sessionDir);
      await writeSessionIndex(sessionDir, index);
      return index;
    });
  } catch (error) {
    if (!isIndexLockTimeoutError(error)) {
      throw error;
    }
    process.stderr.write(
      `[acpx] WARNING: session index rebuilt but not persisted: ${error.message}\n`,
    );
    return await buildSessionIndexFromDisk(sessionDir);
  }
}

async function buildSessionIndexFromDisk(sessionDir: string): Promise<SessionIndex> {
  const files = await listSessionRecordFiles(sessionDir);
  const indexEntries: SessionIndexEntry[] = [];
  for (const file of files) {
    const entry = await readIndexEntryFromDisk(sessionDir, file);
    if (entry) {
      indexEntries.push(entry);
    }
  }
  return { schema: SESSION_INDEX_SCHEMA, files, entries: indexEntries };
}

export type ReconciledSessionIndex = {
  index: SessionIndex;
  /** True when the on-disk file list and index.files disagreed (the returned
   * index reflects disk but has NOT been written back — membership changes
   * persist via the caller's index write). */
  drift: boolean;
};

/**
 * Load the session index, reconciling file-list drift incrementally: records
 * absent from the index are read and parsed individually; index rows whose
 * files vanished are dropped without any read. The full-store re-parse
 * (`rebuildSessionIndex`) is reserved for a missing or unparseable index.json.
 *
 * `providedEntries` lets a caller that already holds a fresh entry for a file
 * (e.g. the record writer that just created it) supply it directly, so the
 * reconcile does not re-read the multi-MB record it was derived from.
 */
export async function reconcileSessionIndex(
  sessionDir: string,
  providedEntries?: ReadonlyMap<string, SessionIndexEntry>,
): Promise<ReconciledSessionIndex> {
  const files = await listSessionRecordFiles(sessionDir);
  const existing = await readSessionIndex(sessionDir);
  if (!existing) {
    return {
      index: await rebuildSessionIndex(sessionDir, "index.json missing or unparseable"),
      drift: true,
    };
  }
  if (existing.files.length === files.length && existing.files.every((f, i) => f === files[i])) {
    return { index: existing, drift: false };
  }

  return {
    index: {
      schema: SESSION_INDEX_SCHEMA,
      files,
      entries: await reconcileDriftedEntries(sessionDir, existing, files, providedEntries),
    },
    drift: true,
  };
}

async function reconcileDriftedEntries(
  sessionDir: string,
  existing: SessionIndex,
  files: string[],
  providedEntries: ReadonlyMap<string, SessionIndexEntry> | undefined,
): Promise<SessionIndexEntry[]> {
  const diskFiles = new Set(files);
  const indexedFiles = new Set(existing.files);
  // Vanished files: drop their entries; no reads.
  const entries = existing.entries.filter((entry) => diskFiles.has(entry.file));
  // New files: parse only those records (last-wins on duplicate entries,
  // matching the existing filter+push replace behaviour).
  for (const file of files) {
    if (indexedFiles.has(file)) {
      continue;
    }
    const entry = providedEntries?.get(file) ?? (await readIndexEntryFromDisk(sessionDir, file));
    if (entry) {
      entries.push(entry);
    }
  }
  return entries;
}

export async function loadOrRebuildSessionIndex(sessionDir: string): Promise<SessionIndex> {
  return (await reconcileSessionIndex(sessionDir)).index;
}
