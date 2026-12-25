import { isDeepStrictEqual } from "node:util";
import type {
  SessionAgentContent,
  SessionAgentMessage,
  SessionMessage,
  SessionToolResult,
  SessionUserMessage,
} from "../types.js";

// Brick f67f8d57 — WHICH INLINE ENTRY IS ALREADY IN THE LOG. Entries stand in the log past the record's pointer
// because a writer died between its append and its record write (the record still holds them inline, often as an
// earlier checkpoint), or because they are somebody else's (then the inline ones stand nowhere else).
//
// ⚠️ DO NOT GO BACK TO DROPPING AS MANY INLINE ENTRIES AS THE LOG HAS EXTRA: two foreign entries erased a whole
// unfinished turn that way, without a word (test/messages-log-keep-turn.test.ts). An entry goes only when a logged one
// is identified as the same AND holds all of it. In doubt it stays: a turn shown twice can be seen, a lost one cannot.

/** `logged` has all of `inline`: equal, a text that goes on, or `inline` had nothing yet. */
function holds(logged: unknown, inline: unknown): boolean {
  if (typeof inline === "string") {
    return inline === "" || (typeof logged === "string" && logged.startsWith(inline));
  }
  const nothing =
    inline == null || (typeof inline === "object" && Object.keys(inline).length === 0);
  return nothing || isDeepStrictEqual(logged, inline);
}

function holdsResult(logged?: SessionToolResult, inline?: SessionToolResult): boolean {
  const content = (result?: SessionToolResult): unknown =>
    result && "Text" in result.content ? result.content.Text : result?.content;
  return holds(logged?.output, inline?.output) && holds(content(logged), content(inline));
}

/** An update REPLACES a call's input and result, so a finished call supersedes an unfinished one. */
function holdsTool(logged: SessionAgentMessage, inline: SessionAgentMessage, at: number): boolean {
  const [before, now] = [inline.content[at], logged.content[at]];
  if (!("ToolUse" in before && "ToolUse" in now) || before.ToolUse.id !== now.ToolUse.id) {
    return false;
  }
  if (now.ToolUse.is_input_complete && !before.ToolUse.is_input_complete) {
    return true;
  }
  const { id, input } = before.ToolUse;
  return (
    holds(now.ToolUse.input, input) && holdsResult(logged.tool_results[id], inline.tool_results[id])
  );
}

function holdsPart(logged: SessionAgentContent, inline: SessionAgentContent): boolean {
  if ("Text" in inline && "Text" in logged) {
    return logged.Text.startsWith(inline.Text);
  }
  if ("Thinking" in inline && "Thinking" in logged) {
    return logged.Thinking.text.startsWith(inline.Thinking.text);
  }
  return isDeepStrictEqual(logged, inline);
}

/** A stream only lets a part's text grow and adds parts behind it; everything else (a notice's marker) is equal. */
function holdsAgent(logged: SessionAgentMessage, inline: SessionAgentMessage): boolean {
  const { content: parts, tool_results: _a, claude_uuid: _b, ...marks } = inline;
  const { content: loggedParts, tool_results: _c, claude_uuid: _d, ...loggedMarks } = logged;
  return (
    parts.length <= loggedParts.length &&
    isDeepStrictEqual(loggedMarks, marks) &&
    parts.every((part, at) =>
      "ToolUse" in part ? holdsTool(logged, inline, at) : holdsPart(loggedParts[at], part),
    )
  );
}

function toolIds(agent: SessionAgentMessage): string[] {
  return agent.content.flatMap((part) => ("ToolUse" in part ? [part.ToolUse.id] : []));
}

type Match = { identified: boolean; held: boolean };
const NO_MATCH: Match = { identified: false, held: false };

function matchAgents(logged: SessionAgentMessage, inline: SessionAgentMessage): Match {
  // A DIFFERENT claude_uuid says nothing: it is stamped last-wins while the entry streams.
  const sameUuid = !!inline.claude_uuid && inline.claude_uuid === logged.claude_uuid;
  const ids = new Set(toolIds(logged));
  const identified = sameUuid || toolIds(inline).some((id) => ids.has(id));
  return { identified, held: holdsAgent(logged, inline) };
}

function matchUsers(logged: SessionUserMessage, inline: SessionUserMessage): Match {
  const same = logged.id === inline.id;
  const held = same && isDeepStrictEqual(logged.content, inline.content);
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

function compare(logged: SessionMessage, inline: SessionMessage, samePlace: boolean) {
  const { identified, held } = matchEntries(logged, inline);
  if (held && (identified || samePlace)) {
    return "same";
  }
  return held || identified ? "doubt" : "different";
}

/**
 * The `inline` entries that are not in `logged` (the log entries past the record's pointer), in order. `doubtful`
 * counts the kept ones that may be there. The same place = first in both lists, or right behind a pair that matched.
 */
export function inlineEntriesNotLogged(
  inline: readonly SessionMessage[],
  logged: readonly SessionMessage[],
): { kept: SessionMessage[]; doubtful: number } {
  const kept: SessionMessage[] = [];
  const used = new Set<number>();
  let doubtful = 0;
  let expected = 0;
  for (const entry of inline) {
    const results = logged.map((candidate, index) =>
      used.has(index) ? "different" : compare(candidate, entry, index === expected),
    );
    const match = results.indexOf("same");
    if (match === -1) {
      kept.push(entry);
      doubtful += results.includes("doubt") ? 1 : 0;
      expected = -1;
    } else {
      used.add(match);
      expected = match + 1;
    }
  }
  return { kept, doubtful };
}
