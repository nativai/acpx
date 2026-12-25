import { isDeepStrictEqual } from "node:util";
import type {
  SessionAgentContent,
  SessionAgentMessage,
  SessionMessage,
  SessionToolResult,
  SessionToolUse,
  SessionUserMessage,
} from "../types.js";

// Brick f67f8d57 — WHICH INLINE ENTRY IS ALREADY IN THE LOG. Entries stand in the log past the record's pointer
// because a writer died between its append and its record write (the record still holds them inline, often as an
// earlier checkpoint), or because they are somebody else's (then the inline ones stand nowhere else).
//
// ⚠️ DO NOT GO BACK TO DROPPING AS MANY INLINE ENTRIES AS THE LOG HAS EXTRA: two foreign entries erased a whole
// unfinished turn that way, without a word (test/messages-log-keep-turn.test.ts). An entry goes only when a logged one
// is identified as the same AND holds all of it. In doubt it stays: a turn shown twice can be seen, a lost one cannot.

function isNothing(value: unknown): boolean {
  const empty = typeof value === "object" && value !== null && Object.keys(value).length === 0;
  return value == null || value === "" || empty;
}

/**
 * `logged` has all of `inline`: equal, a text that goes on, or `inline` had nothing yet. `replaced`: an update REPLACES
 * a call's input and result, so those of a finished call supersede an unfinished one's, but only if there are any.
 */
function holds(logged: unknown, inline: unknown, replaced = false): boolean {
  if (isNothing(inline) || (replaced && !isNothing(logged))) {
    return true;
  }
  return typeof inline === "string" && typeof logged === "string"
    ? logged.startsWith(inline)
    : isDeepStrictEqual(logged, inline);
}

function holdsResult(
  logged: SessionToolResult | undefined,
  inline: SessionToolResult,
  replaced: boolean,
): boolean {
  const content = (result: SessionToolResult): unknown =>
    "Text" in result.content ? result.content.Text : result.content;
  return (
    logged !== undefined &&
    (replaced || logged.is_error || !inline.is_error) &&
    holds(logged.output, inline.output, replaced) &&
    holds(content(logged), content(inline), replaced)
  );
}

function isFinishedSince(logged?: SessionToolUse, inline?: SessionToolUse): boolean {
  return logged?.is_input_complete === true && inline?.is_input_complete === false;
}

/** A call's name is not compared: it is a title that updates replace. */
function holdsCall(logged: SessionToolUse, inline: SessionToolUse): boolean {
  const replaced = isFinishedSince(logged, inline);
  const rawInput = inline.raw_input === "{}" ? "" : inline.raw_input; // "{}" = none yet
  return (
    logged.id === inline.id &&
    (logged.is_input_complete || !inline.is_input_complete) &&
    holds(logged.input, inline.input, replaced) &&
    holds(logged.raw_input, rawInput, replaced) &&
    holds(logged.thought_signature, inline.thought_signature)
  );
}

function holdsPart(logged: SessionAgentContent, inline: SessionAgentContent): boolean {
  if ("Text" in inline && "Text" in logged) {
    return holds(logged.Text, inline.Text);
  }
  if ("Thinking" in inline && "Thinking" in logged) {
    const [now, before] = [logged.Thinking, inline.Thinking];
    return holds(now.text, before.text) && holds(now.signature, before.signature);
  }
  return "ToolUse" in inline && "ToolUse" in logged
    ? holdsCall(logged.ToolUse, inline.ToolUse)
    : isDeepStrictEqual(logged, inline);
}

function callOf(agent: SessionAgentMessage, id: string): SessionToolUse | undefined {
  const part = agent.content.find((entry) => "ToolUse" in entry && entry.ToolUse.id === id);
  return part && "ToolUse" in part ? part.ToolUse : undefined;
}

/**
 * A stream only lets a part's text grow and adds parts behind it. ⚠️ The results are compared by themselves, not through
 * their calls: a sub-agent's batch can hold results only. A claude_uuid may differ (last-wins), but not be missing.
 */
function holdsAgent(logged: SessionAgentMessage, inline: SessionAgentMessage): boolean {
  const { content: parts, tool_results: results, claude_uuid: uuid, ...marks } = inline;
  const { content: loggedParts, tool_results: now, claude_uuid: loggedUuid, ...rest } = logged;
  return (
    isDeepStrictEqual(rest, marks) &&
    (!uuid || !!loggedUuid) &&
    parts.every((part, at) => holdsPart(loggedParts[at], part)) &&
    Object.entries(results).every(([id, result]) =>
      holdsResult(now[id], result, isFinishedSince(callOf(logged, id), callOf(inline, id))),
    )
  );
}

function toolIds(agent: SessionAgentMessage): string[] {
  return agent.content.flatMap((part) => ("ToolUse" in part ? [part.ToolUse.id] : []));
}

/** `rest`: the inline entry is the logged one plus this. */
type Match = { identified: boolean; held: boolean; rest?: SessionMessage };
const NO_MATCH: Match = { identified: false, held: false };

/** The entry's first `at` parts and the parts behind them, each with its calls' results. */
function splitAgent(agent: SessionAgentMessage, at: number): SessionAgentMessage[] {
  const further = agent.content.slice(at);
  const ids = new Set(toolIds({ ...agent, content: further }));
  const results = (behind: boolean) =>
    Object.fromEntries(Object.entries(agent.tool_results).filter(([id]) => ids.has(id) === behind));
  return [
    { ...agent, content: agent.content.slice(0, at), tool_results: results(false) },
    { ...agent, content: further, tool_results: results(true) },
  ];
}

function matchAgents(logged: SessionAgentMessage, inline: SessionAgentMessage): Match {
  // A DIFFERENT claude_uuid says nothing: it is stamped last-wins while the entry streams.
  const sameUuid = !!inline.claude_uuid && inline.claude_uuid === logged.claude_uuid;
  const ids = new Set(toolIds(logged));
  const identified = sameUuid || toolIds(inline).some((id) => ids.has(id));
  const [head, further] = splitAgent(inline, logged.content.length);
  const held = holdsAgent(logged, head);
  return further.content.length === 0
    ? { identified, held }
    : { identified, held: false, rest: identified && held ? { Agent: further } : undefined };
}

function matchUsers(logged: SessionUserMessage, inline: SessionUserMessage): Match {
  const same = logged.id === inline.id;
  const hasUuid = !inline.claude_uuid || !!logged.claude_uuid;
  const held = same && hasUuid && isDeepStrictEqual(logged.content, inline.content);
  return { identified: same && inline.id !== "", held };
}

function matchEntries(logged: SessionMessage, inline: SessionMessage): Match {
  if (logged === "Resume" || inline === "Resume") {
    return { identified: false, held: logged === inline }; // a bare marker has nothing but its place
  }
  if ("User" in logged) {
    return "User" in inline ? matchUsers(logged.User, inline.User) : NO_MATCH;
  }
  return "Agent" in inline ? matchAgents(logged.Agent, inline.Agent) : NO_MATCH;
}

type Comparison = { same: boolean; doubt: boolean; rest?: SessionMessage };
const NOT_THE_SAME: Comparison = { same: false, doubt: false };

function compare(logged: SessionMessage, inline: SessionMessage, samePlace: boolean): Comparison {
  const { identified, held, rest } = matchEntries(logged, inline);
  return { same: held && (identified || samePlace), doubt: held || identified, rest };
}

function findMatch(results: readonly Comparison[], cut: boolean): number {
  const same = results.findIndex((result) => result.same);
  return same === -1 && cut ? results.findIndex((result) => result.rest) : same;
}

/**
 * The `inline` entries that are not in `logged` (the log entries past the record's pointer), in order. `doubtful`
 * counts the kept ones that may be there. The same place = first in both lists, or right behind a pair that matched.
 * `cut`: of an entry that is a logged one plus more, only the rest is kept. ⚠️ Not against what a write itself just
 * logged: there a longer inline entry is a living writer's, which replaces its own entry whole.
 */
export function inlineEntriesNotLogged(
  inline: readonly SessionMessage[],
  logged: readonly SessionMessage[],
  cut = true,
): { kept: SessionMessage[]; doubtful: number } {
  const kept: SessionMessage[] = [];
  const used = new Set<number>();
  let doubtful = 0;
  let expected = 0;
  for (const entry of inline) {
    const results = logged.map((candidate, index) =>
      used.has(index) ? NOT_THE_SAME : compare(candidate, entry, index === expected),
    );
    const match = findMatch(results, cut);
    if (!results[match]?.same) {
      kept.push(results[match]?.rest ?? entry);
    }
    if (match === -1) {
      doubtful += Number(results.some((result) => result.doubt));
      expected = -1;
    } else {
      used.add(match);
      expected = match + 1;
    }
  }
  return { kept, doubtful };
}
