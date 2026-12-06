import fs from "node:fs/promises";
import type { SessionRecord } from "../types.js";
import { sessionBaseDir } from "./persistence.js";
import { locateSeatStore } from "./persistence/seat-store-location.js";
import {
  parseSeatStore,
  readSeatStore,
  seatFromStore,
  type SeatRecord,
  type SeatStore,
} from "./persistence/seat-store.js";
import { decideBrick } from "./seat-brick.js";
import { setSeatNameGenericFlag } from "./seat-name-turn-line.js";

/** The seat's trimmed, non-empty name from an already-read store; `undefined` otherwise. */
export function seatNameFromStore(
  store: SeatStore,
  seatId: string | undefined,
): string | undefined {
  if (seatId === undefined) {
    return undefined;
  }
  const trimmed = seatFromStore(store, seatId)?.name?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The holder-metadata key that marks a MACHINE-MADE seat name (brick fac2128a §4.2): its value is the
 * exact name the seat was created with by acpx (a copy's `<source> (fork)` default) or by a caller that
 * passed a generated `--name` (atrium's Telegram fallback, a voice seat, a kept fork default).
 *
 * It lives on the HOLDER, never the seat row — the seat's field set is closed (Daniel, 2026-09-28,
 * `seat-store.ts`), and a seat-row key would be stripped by every field-by-field rewrite. A handover
 * successor carries it (`withJoinSeatAutoName`); a copy never inherits the source's, and `sessions set-metadata`
 * refuses the key (`validateSessionMetadataValue`).
 */
export const SEAT_AUTO_NAME_KEY = "seat_auto_name";

/**
 * THE generic-name predicate (brick fac2128a §4.2) — the one place acpx decides whether a seat's agent
 * should name the seat: **generic ⇔ the seat has no name, OR the holder's `metadata.seat_auto_name`
 * equals the seat's current name.**
 *
 * "Cleared on any rename" needs no write: the predicate reads the CURRENT name, so any rename — atrium,
 * an agent, a sync, a hand edit — makes the two differ. ⚠️ Do not "harden" this by also matching name
 * PATTERNS (`(fork)`, `tg-…`, ` · voice`): live seats carry those strings as names agents and people
 * chose, so a pattern would report a person's name generic and get it overwritten
 * (`test/seat-name-generic.test.ts` → "a person-chosen name that looks machine-made is not generic").
 *
 * Fails safe: a missing marker (older acpx, a caller that forgot it) reads NOT generic for a named seat.
 * acpx-ui mirrors this function (`server/seatNameGeneric.ts`); change both together.
 */
export function seatNameIsGeneric(
  seat: Pick<SeatRecord, "name">,
  holder: Pick<SessionRecord, "metadata"> | undefined,
): boolean {
  const name = seat.name?.trim();
  if (!name) {
    return true;
  }
  return holder?.metadata?.[SEAT_AUTO_NAME_KEY] === name;
}

/**
 * Brick fac2128a §4.2 — a create keeps a `seat_auto_name` only when it equals the name the seat will
 * actually carry (`storedName`: the trimmed `-s` of a fresh mint, the joined seat's current name on a
 * join/handover); otherwise the key is DROPPED. So a caller mistake — or a handover marker gone stale
 * because the seat was renamed — can never mark a name the seat does not carry. Both sides are compared
 * after the SAME trim `-s` gets, and a kept marker is stored trimmed (TE finding F3): a caller that sends
 * `"  tg-ws  "` for both the name and the marker keeps its marker. Pure, no IO.
 */
export function withVerifiedSeatAutoName(
  metadata: Record<string, string> | undefined,
  storedName: string | undefined,
): Record<string, string> | undefined {
  const marker = metadata?.[SEAT_AUTO_NAME_KEY];
  if (marker === undefined) {
    return metadata;
  }
  const trimmedMarker = marker.trim();
  if (trimmedMarker.length > 0 && trimmedMarker === storedName?.trim()) {
    return trimmedMarker === marker
      ? metadata
      : { ...metadata, [SEAT_AUTO_NAME_KEY]: trimmedMarker };
  }
  return withoutSeatAutoName(metadata);
}

/** `metadata` without a `seat_auto_name` key; `undefined` when nothing else is left. Pure, no IO. */
export function withoutSeatAutoName(
  metadata: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (metadata?.[SEAT_AUTO_NAME_KEY] === undefined) {
    return metadata;
  }
  const { [SEAT_AUTO_NAME_KEY]: _dropped, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * The DISPLAY label for a session: its SEAT's name (D-IDENTITY, brick 61dc1302 —
 * a session has no name; the seat does, and the name identifies nothing). Feeds
 * only `ACPX_SESSION_NAME`, the git author name and the agent-folder slug.
 *
 * Best-effort by contract: a label must never fail a spawn, so a missing,
 * unhealthy or malformed seat store, a seat-less record and a nameless seat all
 * yield `undefined` — there is no record-side name to fall back to
 * (D-NAME-HARD-MIGRATION: the name lives on the seat only; callers show the uuid8).
 */
export async function seatDisplayName(
  record: Pick<SessionRecord, "seatId">,
): Promise<string | undefined> {
  return (await seatNamingForRecord(record)).seatName;
}

/**
 * The seat's display name AND whether it is still generic ({@link seatNameIsGeneric}) for a holder
 * record, from ONE store read — what a record-backed spawn exports as `ACPX_SESSION_NAME` and
 * `ACPX_SEAT_NAME_GENERIC`. Best-effort like {@link seatDisplayName}: a seat-less record, a missing
 * row and an unreadable store all answer `generic: false` (fail safe — no automatic rename).
 */
export async function seatNamingForRecord(
  record: Pick<SessionRecord, "seatId" | "metadata">,
): Promise<{ seatName: string | undefined; generic: boolean }> {
  try {
    return await readSeatNaming(record);
  } catch {
    // display-only: a label never fails a spawn
    return { seatName: undefined, generic: false };
  }
}

/**
 * {@link seatNamingForRecord} without the fail-safe: a seat-less record and an absent row answer
 * `generic: false`, but a store that cannot be read (unreadable, malformed, a malformed row) THROWS —
 * so a caller that must tell "not generic" from "could not tell" can.
 */
async function readSeatNaming(
  record: Pick<SessionRecord, "seatId" | "metadata">,
): Promise<{ seatName: string | undefined; generic: boolean }> {
  if (record.seatId !== undefined) {
    const seat = seatFromStore(await readSeatStore(sessionBaseDir()), record.seatId);
    if (seat) {
      const trimmed = seat.name?.trim();
      return {
        seatName: trimmed ? trimmed : undefined,
        generic: seatNameIsGeneric(seat, record),
      };
    }
  }
  return { seatName: undefined, generic: false };
}

/**
 * Brick af61569e — re-read whether the seat's name is still generic, for the ⟦SEAT-UNNAMED⟧ line
 * (`seat-name-turn-line.ts`). The runtime awaits it at every turn start and after every turn ends,
 * OUTSIDE the turn-context budget; the provider then reads the result synchronously.
 *
 * A failed read KEEPS THE LAST VALUE (the previous refresh's, else the spawn env's snapshot) and never
 * throws into the turn. ⚠️ Do not swap {@link seatNamingForRecord} in here: its fail-safe answers
 * `generic: false` on a failed read, which would silently end the line on one bad store read
 * (`test/seat-name-turn-line.test.ts` → "a failed refresh keeps the last value").
 */
export async function refreshSeatNameTurnFlag(
  record: Pick<SessionRecord, "acpxRecordId" | "seatId" | "metadata">,
): Promise<void> {
  let generic: boolean;
  try {
    ({ generic } = await readSeatNaming(record));
  } catch {
    return;
  }
  setSeatNameGenericFlag(record.acpxRecordId, generic);
}

/**
 * The seat store's bytes, read so that a FIFO (or any special file) nobody writes cannot block the read: opened
 * `O_NONBLOCK`, it opens at once and the read answers `EAGAIN`, which the caller turns into "no labels". A
 * plain `fs.readFile` of it parks a libuv thread in `open(2)` for good, and that thread keeps the process from
 * ever exiting (measured with a FIFO on `dist/cli.js`, brick 8dc8170f; a worker thread in the same state keeps it
 * alive too). A regular file is unaffected by the flag. Throws on any failure, ENOENT included.
 */
async function readSeatStorePayload(file: string): Promise<string> {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** The file a label read may open. A CLOSED location (a refused store) reads nothing: it throws, the caller's catch means "no labels". */
async function readableSeatStoreFile(sessionDir: string): Promise<string> {
  const location = await locateSeatStore(sessionDir);
  if (location.kind === "closed") {
    throw new Error("seat store closed");
  }
  return location.file;
}

/**
 * The session's display name and brick for the broker's agent-pod request (brick 8dc8170f), from ONE
 * parse of the seat store — the name is the seat's ({@link seatDisplayName}), the brick the seat's link with
 * `metadata.brick` as the cache (`decideBrick`, the one place that decides it). A field with nothing to say is
 * ABSENT. Best-effort like both of them: an absent, unreadable or malformed store yields the cache's brick and
 * no name. The caller bounds the time (`routed-call.ts` `LABELS_BOUND_MS`); this function only never blocks on a
 * file that has no data.
 */
export async function seatLabelsForRecord(
  record: Pick<SessionRecord, "seatId" | "metadata">,
): Promise<{ sessionName?: string; brick?: string }> {
  let seat: SeatRecord | undefined;
  if (record.seatId !== undefined) {
    try {
      const file = await readableSeatStoreFile(sessionBaseDir());
      seat = seatFromStore(parseSeatStore(await readSeatStorePayload(file), file), record.seatId);
    } catch {
      seat = undefined;
    }
  }
  const sessionName = seat?.name?.trim();
  const brick = decideBrick(seat, record.metadata)?.ref;
  return {
    ...(sessionName ? { sessionName } : {}),
    ...(brick ? { brick } : {}),
  };
}
