import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  SessionAgentContent,
  SessionMessage,
  SessionToolResult,
  SessionToolResultContent,
  SessionUserContent,
} from "./types.js";

// ─── Raw JSONL shapes ──────────────────────────────────────────────────────────

interface RawContentBlock {
  type: string;
  // text block
  text?: string;
  // thinking block
  thinking?: string;
  signature?: string;
  // tool_use block
  id?: string;
  name?: string;
  input?: unknown;
  // tool_result block
  tool_use_id?: string;
  content?: string | RawContentBlock[];
  is_error?: boolean;
}

interface RawJsonlEntry {
  type: string;
  uuid?: string;
  timestamp?: string;
  message?: {
    role?: string;
    content?: string | RawContentBlock[];
    stop_reason?: string | null;
  };
}

// ─── Normalisation helpers ─────────────────────────────────────────────────────

function normalizeContentBlocks(raw: string | RawContentBlock[] | undefined): RawContentBlock[] {
  if (raw == null) {
    return [];
  }
  if (typeof raw === "string") {
    return [{ type: "text", text: raw }];
  }
  return raw;
}

function toolResultContentToSessionContent(
  raw: string | RawContentBlock[] | undefined,
): SessionToolResultContent {
  const blocks = normalizeContentBlocks(raw);
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      return { Text: block.text };
    }
  }
  return { Text: typeof raw === "string" ? raw : JSON.stringify(raw ?? "") };
}

// ─── Core conversion ───────────────────────────────────────────────────────────

/**
 * Convert Claude Code's raw JSONL transcript to ACPX SessionMessage[].
 *
 * Each JSONL entry is a tree node linked by uuid/parentUuid. Consecutive
 * assistant entries contribute to the same Agent turn. User entries whose
 * content is entirely tool_result blocks are merged into the preceding Agent
 * turn's tool_results rather than creating a new User message.
 */
export function parseClaudeJsonlToMessages(content: string): SessionMessage[] {
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const entries: RawJsonlEntry[] = [];
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        entries.push(parsed as RawJsonlEntry);
      }
    } catch {
      // skip malformed lines
    }
  }

  return entriesToMessages(entries);
}

// eslint-disable-next-line complexity -- fork integration function; intentionally over budget, refactor would risk verified merge semantics
function entriesToMessages(entries: RawJsonlEntry[]): SessionMessage[] {
  const messages: SessionMessage[] = [];
  let openAgent: {
    content: SessionAgentContent[];
    tool_results: Record<string, SessionToolResult>;
  } | null = null;

  const flushAgent = (): void => {
    if (!openAgent) {
      return;
    }
    if (openAgent.content.length > 0 || Object.keys(openAgent.tool_results).length > 0) {
      messages.push({
        Agent: { content: openAgent.content, tool_results: openAgent.tool_results },
      });
    }
    openAgent = null;
  };

  for (const entry of entries) {
    if (entry.type !== "user" && entry.type !== "assistant") {
      continue;
    }

    const blocks = normalizeContentBlocks(entry.message?.content);

    if (entry.type === "user") {
      const textBlocks = blocks.filter((b) => b.type === "text");
      const toolResultBlocks = blocks.filter((b) => b.type === "tool_result");

      // Pure tool-result entry — merge into open (or new) agent turn
      if (toolResultBlocks.length > 0 && textBlocks.length === 0) {
        if (!openAgent) {
          openAgent = { content: [], tool_results: {} };
        }
        for (const tr of toolResultBlocks) {
          if (typeof tr.tool_use_id !== "string") {
            continue;
          }
          openAgent.tool_results[tr.tool_use_id] = {
            tool_use_id: tr.tool_use_id,
            tool_name: "",
            is_error: tr.is_error ?? false,
            content: toolResultContentToSessionContent(tr.content),
          };
        }
        continue;
      }

      // Real user text — flush any open agent turn first
      flushAgent();

      const userContent: SessionUserContent[] = [];
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          userContent.push({ Text: block.text });
        }
      }

      if (userContent.length > 0) {
        messages.push({
          User: {
            id: entry.uuid ?? crypto.randomUUID(),
            content: userContent,
          },
        });
      }

      // Handle any interleaved tool_results in a mixed user entry
      if (toolResultBlocks.length > 0) {
        const lastMsg = messages.at(-1);
        if (lastMsg && typeof lastMsg === "object" && "Agent" in lastMsg) {
          for (const tr of toolResultBlocks) {
            if (typeof tr.tool_use_id !== "string") {
              continue;
            }
            lastMsg.Agent.tool_results[tr.tool_use_id] = {
              tool_use_id: tr.tool_use_id,
              tool_name: "",
              is_error: tr.is_error ?? false,
              content: toolResultContentToSessionContent(tr.content),
            };
          }
        }
      }
    } else {
      // assistant entry — accumulate into open agent turn
      if (!openAgent) {
        openAgent = { content: [], tool_results: {} };
      }
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          openAgent.content.push({ Text: block.text });
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          openAgent.content.push({
            Thinking: {
              text: block.thinking,
              signature: typeof block.signature === "string" ? block.signature : undefined,
            },
          });
        } else if (block.type === "tool_use" && typeof block.id === "string") {
          openAgent.content.push({
            ToolUse: {
              id: block.id,
              name: typeof block.name === "string" ? block.name : "",
              raw_input: block.input !== undefined ? JSON.stringify(block.input) : "{}",
              input: block.input ?? {},
              is_input_complete: true,
            },
          });
        }
      }
    }
  }

  flushAgent();
  return messages;
}

// ─── Real-time JSONL tailer ────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 300;
const FILE_APPEAR_TIMEOUT_MS = 30_000;
const NEWLINE = 0x0a;

export type JsonlTailerCallback = (newMessages: SessionMessage[]) => void;

export interface SubagentTailer {
  /** End now, after one last read. Does not wait out a poll sleep. */
  stop: () => Promise<void>;
  /**
   * The sub-agent has reported its end, but Claude may still be writing its
   * transcript (brick 99464f8c). Keep polling until the transcript is final and
   * one further poll found nothing new, or until `graceMs` passes; then do the
   * last read. A `stop()` meanwhile ends it at once.
   */
  finish: (graceMs: number) => Promise<void>;
}

/** Parses one transcript line. A blank, partial or malformed line is `undefined`. */
function parseEntry(line: Buffer): RawJsonlEntry | undefined {
  try {
    const parsed: unknown = JSON.parse(line.toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as RawJsonlEntry) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parses the terminated lines of `data`; `rest` is what follows the last
 * newline. The very last read also takes a rest that already parses.
 */
function splitEntries(data: Buffer, lastRead: boolean): { entries: RawJsonlEntry[]; rest: Buffer } {
  const lines: Buffer[] = [];
  let start = 0;
  for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE, start)) {
    lines.push(data.subarray(start, end));
    start = end + 1;
  }
  let rest = data.subarray(start);
  if (lastRead && parseEntry(rest)) {
    lines.push(rest);
    rest = Buffer.alloc(0);
  }
  return { entries: lines.map(parseEntry).filter((entry) => entry !== undefined), rest };
}

/**
 * Does this entry end the sub-agent's turn: assistant text, with a stop reason
 * that does not announce more to come? A thinking-only `end_turn` line is not
 * final — Claude writes the text line of the same message after it.
 */
function isFinalEntry(entry: RawJsonlEntry): boolean {
  const stopReason = entry.message?.stop_reason;
  return (
    entry.type === "assistant" &&
    Boolean(stopReason) &&
    stopReason !== "tool_use" &&
    stopReason !== "pause_turn" &&
    normalizeContentBlocks(entry.message?.content).some(
      (block) => block.type === "text" && Boolean(block.text),
    )
  );
}

/** The bytes of `filePath` from `offset` to its current end; empty if unreadable. */
async function readFrom(filePath: string, offset: number): Promise<Buffer> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.max(0, size - offset));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        filled,
        buffer.length - filled,
        offset + filled,
      );
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } catch {
    return Buffer.alloc(0); // file doesn't exist yet or read error — try again next tick
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Tails a Claude Code subagent JSONL file in near-real-time.
 *
 * Starts polling after `teammate_spawned`. The file may not exist yet —
 * we wait up to FILE_APPEAR_TIMEOUT_MS for it to appear, then poll every
 * POLL_INTERVAL_MS for new lines. Each batch of new lines is parsed into
 * SessionMessages and delivered to the callback. A line is parsed only once it
 * is terminated; the split is on bytes, so a character written in two halves
 * survives.
 *
 * Call `finish()` on task_completed/failed/stopped, `stop()` to cut it short.
 */
export function tailClaudeSubagentJsonl(
  jsonlDir: string,
  rawAgentId: string,
  onNewMessages: JsonlTailerCallback,
): SubagentTailer {
  const filePath = path.join(jsonlDir, `agent-${rawAgentId}.jsonl`);
  let offset = 0;
  let unterminated: Buffer = Buffer.alloc(0);
  let transcriptFinal = false;
  let stopRequested = false;
  let finishDeadline: number | undefined;
  let wake: (() => void) | undefined;

  /** Returns whether the file had grown. */
  const readNewLines = async (lastRead = false): Promise<boolean> => {
    const appended = await readFrom(filePath, offset);
    offset += appended.length;
    const { entries, rest } = splitEntries(Buffer.concat([unterminated, appended]), lastRead);
    unterminated = rest;

    for (const entry of entries) {
      if (entry.type === "user" || entry.type === "assistant") {
        transcriptFinal = isFinalEntry(entry);
      }
    }
    const messages = entriesToMessages(entries);
    if (messages.length > 0) {
      onNewMessages(messages);
    }
    return appended.length > 0;
  };

  const sleep = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, POLL_INTERVAL_MS);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wake = undefined;
  };

  /** Asked after each poll; `grew` says whether that poll found anything new. */
  const nothingLeftToWaitFor = (grew: boolean, appearDeadline: number): boolean => {
    if (finishDeadline === undefined) {
      // Stop waiting for a file that never appeared.
      return offset === 0 && Date.now() > appearDeadline;
    }
    const settled = transcriptFinal && !grew && unterminated.length === 0;
    return settled || Date.now() >= finishDeadline;
  };

  // Poll loop
  const poll = async (): Promise<void> => {
    const appearDeadline = Date.now() + FILE_APPEAR_TIMEOUT_MS;
    // eslint-disable-next-line no-unmodified-loop-condition -- false positive: `stopRequested` is mutated by the stop() closure below
    while (!stopRequested) {
      const grew = await readNewLines();
      if (stopRequested || nothingLeftToWaitFor(grew, appearDeadline)) {
        break;
      }
      await sleep();
    }
    await readNewLines(true);
  };

  const done = poll();
  // Whoever calls stop()/finish() sees a failure; until then it must not count
  // as an unhandled rejection, which would kill the queue owner.
  done.catch(() => {});

  return {
    stop: async () => {
      stopRequested = true;
      wake?.();
      await done;
    },
    finish: async (graceMs) => {
      finishDeadline = Date.now() + graceMs;
      await done;
    },
  };
}

// ─── One-shot read helper ──────────────────────────────────────────────────────

/**
 * Read and parse a complete Claude Code subagent JSONL file.
 * Returns [] if the file doesn't exist or can't be parsed.
 */
export async function readClaudeSubagentTranscript(
  jsonlDir: string,
  rawAgentId: string,
): Promise<SessionMessage[]> {
  const filePath = path.join(jsonlDir, `agent-${rawAgentId}.jsonl`);
  let content: string;
  try {
    content = await fs.readFile(filePath, "utf8");
  } catch {
    return [];
  }
  return parseClaudeJsonlToMessages(content);
}
