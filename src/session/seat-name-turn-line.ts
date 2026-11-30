/**
 * THE ⟦SEAT-UNNAMED⟧ LINE (brick af61569e, goal 3 of fac2128a): while a seat's name is still
 * machine-made, every turn its agent receives opens with one fixed line pointing at
 * *Naming your seat* in the primer — the once-per-primer rule alone was overlooked on production
 * (0/4), the per-turn line was acted on (7/7; CE-NOTE-2-salience.md, brick 408ec26e).
 *
 * This module is the SYNCHRONOUS half: the line, and the per-session flag the `seat-name`
 * turn-context provider reads. 🛑 It imports nothing and does no I/O, on purpose: a provider that
 * overruns the 100 ms turn-context budget drops that turn's WHOLE turn context, ⟦CONTEXT-ALARM⟧
 * included (`resolveTurnContext`). The store read that keeps the flag fresh is
 * `refreshSeatNameTurnFlag` (`seat-display-name.ts`), awaited by the runtime OUTSIDE the budget —
 * `test/seat-name-turn-line.test.ts` asserts this file's import list stays empty.
 */

/**
 * The line, **frozen as measured** (CE-NOTE-2: arm F, 7/7). ⚠️ Do not reword it: the measurement
 * holds for this exact string, and it names the primer heading `## Naming your seat` — rename
 * that heading and this line points at nothing.
 */
export const SEAT_UNNAMED_LINE =
  "⟦SEAT-UNNAMED⟧ Your seat has no name of its own yet. If this message makes the conversation's purpose clear, name the seat first — before you answer — as *Naming your seat* in your primer says. A greeting, a test or small talk is not such a message: leave the name.";

/** The spawn env's snapshot of `seatNameIsGeneric` (`auth-env.ts`: `"1"` or unset). */
const SEAT_NAME_GENERIC_ENV = "ACPX_SEAT_NAME_GENERIC";

/**
 * The live flag by acpx record id, in the process that runs the session's turns. Absent ⇒ no
 * refresh has succeeded yet, so the spawn env's snapshot stands.
 */
const genericByRecordId = new Map<string, boolean>();

/** Store a fresh reading of `seatNameIsGeneric` for a record (the refresh's one write). */
export function setSeatNameGenericFlag(recordId: string, generic: boolean): void {
  genericByRecordId.set(recordId, generic);
}

/** TEST SEAM — the flag is process-scoped, so per-test isolation needs this. */
export function resetSeatNameGenericFlagsForTests(): void {
  genericByRecordId.clear();
}

/**
 * The line for the top of this turn, or `undefined`. One map lookup and one env read — the
 * turn-context provider contract. Keyed by the SESSION's own `ACPX_SESSION_RECORD_ID`; no record
 * id (the transient creation spawn) ⇒ no line.
 */
export function seatUnnamedLineForTurnStart(sessionEnv: NodeJS.ProcessEnv): string | undefined {
  const recordId = sessionEnv.ACPX_SESSION_RECORD_ID?.trim();
  if (!recordId) {
    return undefined;
  }
  const generic = genericByRecordId.get(recordId) ?? sessionEnv[SEAT_NAME_GENERIC_ENV] === "1";
  return generic ? SEAT_UNNAMED_LINE : undefined;
}
