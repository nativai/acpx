/**
 * THE CONTEXT ALARM — brick 4f3fa88c, decided by Daniel 2026-10-07 (brick 7f61daf9
 * `decision/DECISION.md`, items A–D). The default's 600,000-token limit: brick 726c6705,
 * Daniel 2026-12-28.
 *
 * An agent whose context fills is told so early enough to hand its work to a successor in
 * its seat, instead of being silently squeezed by its harness's auto-compaction.
 *
 * - **The level is a SEAT field** (`SeatRecord.contextAlarm`): no level = the default,
 *   `0` = off. A successor shares it by construction; children and forks have their own seats.
 * - **The default fires at the lowest of three points:** 90 % of the window, the compaction
 *   point minus a runway of 40,000 tokens (at most 10 % of the window), and 600,000 tokens.
 *   An EXPLICIT level is honoured as given — 90 on a 1,000,000 window is 900,000 — with a
 *   warning when it sits at or past the compaction point.
 * - **The compaction point is read at runtime from each harness** — every adapter names it
 *   in `usage_update._meta.contextCompaction.atTokens`. No static table.
 * - **Unknown window ⇒ window 0, usage 0 %, no alarm** — and no "unconfirmed" wording.
 * - **Once per crossing**: speaks once when the fill crosses; re-arms only when the fill
 *   drops below half the alarm point (a compaction), never on an estimate's correction.
 * - **Cleared, once**: that same drop, after the alarm has spoken in this holder, is the
 *   moment the alarm no longer applies — the agent is told so once (brick bbe2bc47), because
 *   a harness that compacts between the alarm and the handover (Codex, 10 of 16 production
 *   alarms) otherwise leaves the agent handing over from a nearly empty context.
 *
 * Pure: no I/O here. The detector lives in the turn runtime, the delivery in the
 * mid-turn injector and the turn-context channel.
 */

export const DEFAULT_CONTEXT_ALARM_PCT = 90;
/** The DEFAULT speaks at this fill at the latest, whatever the window. A seat's own level does not. */
export const DEFAULT_CONTEXT_ALARM_MAX_TOKENS = 600_000;
export const CONTEXT_ALARM_RUNWAY_TOKENS = 40_000;
export const CONTEXT_ALARM_RUNWAY_MAX_FRACTION = 0.1;
/** The fixed marker the agent (and acpx-ui's chat) recognises the notice by. */
export const CONTEXT_ALARM_MARKER = "⟦CONTEXT-ALARM⟧";

/** What the harness last reported. `window: 0` is UNKNOWN, never a guess. */
export type ContextFill = {
  readonly used: number;
  readonly window: number;
  /** Where the harness auto-compacts, in tokens, when it said so. */
  readonly compactAt: number | undefined;
};

export type ContextAlarm = {
  /** The seat's level in percent, or the default's 90; `0` = off. Where it speaks is `atTokens`. */
  readonly levelPct: number;
  /** The seat carries its own level (vs. the default). */
  readonly explicit: boolean;
  /** The fill, in tokens, at which the alarm speaks — `undefined` = never (off, or window unknown). */
  readonly atTokens: number | undefined;
  /** The default was moved earlier to keep the runway before compaction. */
  readonly movedForRunway: boolean;
  /** The default stands at 600,000 tokens, earlier than 90 % of the window. */
  readonly heldAtMax: boolean;
  /** An explicit level at or past the compaction point — honoured, with a warning. */
  readonly pastCompaction: boolean;
};

/** A seat's level, validated: an integer 0–100. */
export function isContextAlarmLevel(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

/**
 * Parse `acpx context --alarm <n|0|default>`. `"default"` ⇒ `undefined` (the seat carries no
 * level of its own). Anything else must be an integer 0–100.
 */
export function parseContextAlarmArgument(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "default") {
    return undefined;
  }
  const value = /^\d{1,3}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!isContextAlarmLevel(value)) {
    throw new Error(
      `--alarm takes a whole percentage 0-100 (0 = off) or "default", not ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/** The runway the default keeps before compaction: 40,000 tokens, at most 10 % of the window. */
export function contextAlarmRunway(window: number): number {
  return Math.min(
    CONTEXT_ALARM_RUNWAY_TOKENS,
    Math.floor(window * CONTEXT_ALARM_RUNWAY_MAX_FRACTION),
  );
}

export function resolveContextAlarm(
  seatLevel: number | undefined,
  fill: Pick<ContextFill, "window" | "compactAt">,
): ContextAlarm {
  const explicit = seatLevel !== undefined;
  const levelPct = seatLevel ?? DEFAULT_CONTEXT_ALARM_PCT;
  const silent = {
    levelPct,
    explicit,
    movedForRunway: false,
    heldAtMax: false,
    pastCompaction: false,
  };
  if (levelPct === 0 || fill.window <= 0) {
    return { ...silent, atTokens: undefined };
  }
  const atLevel = Math.floor((fill.window * levelPct) / 100);
  const compactAt = fill.compactAt !== undefined && fill.compactAt > 0 ? fill.compactAt : undefined;
  if (explicit) {
    const pastCompaction = compactAt !== undefined && atLevel >= compactAt;
    return { ...silent, atTokens: atLevel, pastCompaction };
  }
  return { ...silent, ...defaultAlarmPoint(fill.window, atLevel, compactAt) };
}

/** The lowest of the default's three points, and which of them moved it off 90 %. */
function defaultAlarmPoint(
  window: number,
  atLevel: number,
  compactAt: number | undefined,
): Partial<Pick<ContextAlarm, "movedForRunway" | "heldAtMax">> & { atTokens: number } {
  const atMost = Math.min(atLevel, DEFAULT_CONTEXT_ALARM_MAX_TOKENS);
  const beforeCompaction =
    compactAt === undefined ? atMost : compactAt - contextAlarmRunway(window);
  return beforeCompaction < atMost
    ? { atTokens: Math.max(1, beforeCompaction), movedForRunway: true }
    : { atTokens: atMost, heldAtMax: atMost < atLevel };
}

/** Percent of the window, one decimal; `0` when the window is unknown (Daniel's rule). */
export function contextUsedPct(fill: Pick<ContextFill, "used" | "window">): number {
  return fill.window > 0 ? Math.round((fill.used / fill.window) * 1000) / 10 : 0;
}

/** Fires while the fill is at or past the alarm. */
export function isPastContextAlarm(fill: ContextFill, alarm: ContextAlarm): boolean {
  return alarm.atTokens !== undefined && fill.used >= alarm.atTokens;
}

/** What one observation means for the agent: the alarm speaks, or it no longer applies. */
export type ContextAlarmEvent = "crossed" | "cleared";

/**
 * ONCE PER CROSSING. `observe` returns `"crossed"` exactly on the update that crosses the
 * alarm, then stays quiet while the fill stays past it; and `"cleared"` exactly once, on
 * the update that re-arms a latch that had spoken.
 *
 * 🔑 RE-ARM RULE: only a fill below HALF the alarm point re-arms it (a compaction, a
 * `/compact`, a switch to a bigger window) — or the alarm going off / the window unknown.
 * A dip just below the alarm is an ESTIMATE CORRECTING ITSELF, not the fill dropping back:
 * codex-acp's err-high charge crosses, the next real report lands back below, and a latch
 * that re-armed on any dip spoke five times in one turn for two real crossings (TE D2,
 * brick 4f3fa88c). The same rule decides "cleared": a dip just below the alarm must NOT
 * tell the agent its context was compacted.
 */
export class ContextAlarmLatch {
  private spoken = false;

  observe(fill: ContextFill, alarm: ContextAlarm): ContextAlarmEvent | undefined {
    if (alarm.atTokens === undefined) {
      this.spoken = false;
      return undefined;
    }
    if (fill.used < alarm.atTokens) {
      if (fill.used < alarm.atTokens / 2 && this.spoken) {
        this.spoken = false;
        return "cleared";
      }
      return undefined;
    }
    if (this.spoken) {
      return undefined;
    }
    this.spoken = true;
    return "crossed";
  }

  /** The crossing was announced another way (the top of a turn). */
  markSpoken(): void {
    this.spoken = true;
  }
}

function tokens(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function pct(n: number): string {
  return `${n.toFixed(1)} %`;
}

function alarmClause(fill: ContextFill, alarm: ContextAlarm): string {
  const at = alarm.atTokens ?? 0;
  if (alarm.movedForRunway) {
    return `your alarm (${alarm.levelPct} %, moved to ${tokens(at)} to keep a ${tokens(
      contextAlarmRunway(fill.window),
    )}-token runway before auto-compaction)`;
  }
  if (alarm.heldAtMax) {
    return `your alarm (${heldAtMaxReason(fill)} of your window)`;
  }
  return `your ${alarm.levelPct} % alarm`;
}

/** Why the default stands at 600,000 and not at 90 %; the caller says whose window. */
function heldAtMaxReason(fill: ContextFill): string {
  const share = pct((DEFAULT_CONTEXT_ALARM_MAX_TOKENS / fill.window) * 100);
  return `default: ${tokens(DEFAULT_CONTEXT_ALARM_MAX_TOKENS)} tokens at the latest, here ${share}`;
}

/**
 * The fixed one-line notice (CONCEPTION.md D6, as approved). Numbers filled in; it teaches
 * by itself, so an agent that never read the skill still knows what to do.
 */
export function formatContextAlarmNotice(fill: ContextFill, alarm: ContextAlarm): string {
  const compaction =
    fill.compactAt !== undefined ? `; auto-compaction at ≈ ${tokens(fill.compactAt)}` : "";
  const warning = alarm.pastCompaction
    ? " Your alarm sits at or past auto-compaction, which may come first."
    : "";
  return (
    `${CONTEXT_ALARM_MARKER} Context ${tokens(fill.used)} / ${tokens(fill.window)} tokens ` +
    `(${pct(contextUsedPct(fill))}) is past ${alarmClause(fill, alarm)}${compaction}.${warning} ` +
    `Finish this step, then hand over to a successor (skill: context-succession). ` +
    `Off: acpx context --alarm 0`
  );
}

/**
 * The one-line notice that the alarm no longer applies (brick bbe2bc47). It states what acpx
 * observed — the fill fell far below the alarm — which stays true when the drop is a window
 * that grew rather than a compaction. The `context-succession` skill keys on this wording.
 */
export function formatContextAlarmClearedNotice(fill: ContextFill): string {
  return (
    `${CONTEXT_ALARM_MARKER} cleared — your context is now ${tokens(fill.used)} / ` +
    `${tokens(fill.window)} tokens (${pct(contextUsedPct(fill))}), far below your alarm: it was ` +
    `auto-compacted (or your window grew). If you have not run "acpx sessions handover" yet, ` +
    `do not hand over: continue your task in this session. If your successor already exists, ` +
    `finish the handover.`
  );
}

/** The `acpx context` / `acpx status` line. */
export function formatContextLine(fill: ContextFill, alarm: ContextAlarm): string {
  const used = `${tokens(fill.used)} / ${tokens(fill.window)} tokens (${pct(contextUsedPct(fill))})`;
  let level: string;
  if (alarm.levelPct === 0) {
    level = "alarm off";
  } else if (alarm.heldAtMax) {
    level = `alarm at ${tokens(DEFAULT_CONTEXT_ALARM_MAX_TOKENS)} (${heldAtMaxReason(fill)} of this window)`;
  } else {
    const where = alarm.atTokens !== undefined ? ` at ${tokens(alarm.atTokens)}` : "";
    const how = alarm.explicit ? "" : " (default)";
    level = `alarm ${alarm.levelPct} %${how}${where}`;
  }
  const compaction =
    fill.compactAt !== undefined ? ` · auto-compaction at ${tokens(fill.compactAt)}` : "";
  return `${used} · ${level}${compaction}`;
}

/** The one-line warning for an explicit level at or past the compaction point. */
export function pastCompactionWarning(alarm: ContextAlarm): string | undefined {
  return alarm.pastCompaction
    ? `⚠ alarm ${alarm.levelPct} % sits at or past this session's auto-compaction point — it is honoured, but compaction may come first`
    : undefined;
}
