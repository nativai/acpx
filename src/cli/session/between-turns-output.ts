import type { SessionNotification } from "@agentclientprotocol/sdk";
import { stampLastCompleteTurnEnd } from "../../session/complete-turn.js";
import { isSubagentUpdate, recordSessionUpdate } from "../../session/conversation-model.js";
import { LiveSessionCheckpoint } from "../../session/live-checkpoint.js";
import { getLoggedMessageCount } from "../../session/messages-log-bookkeeping.js";
import type { AcpMessageDirection, SessionRecord } from "../../types.js";

/** The agent's own output. Settings echoes, usage and progress change nothing here, so an idle owner writes nothing. */
const OUTPUT_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);

function agentOutputOf(
  direction: AcpMessageDirection,
  message: unknown,
): SessionNotification | undefined {
  const { method, params } = message as { method?: unknown; params?: SessionNotification };
  if (direction !== "inbound" || method !== "session/update" || !params?.update) {
    return undefined;
  }
  return OUTPUT_UPDATES.has(params.update.sessionUpdate) && !isSubagentUpdate(params)
    ? params
    : undefined;
}

export type BetweenTurnsOutput = {
  /** Every wire message, in wire order, as the raw stream gets it. */
  observe: (direction: AcpMessageDirection, message: unknown) => void;
  /** The agent is idle again: what it said and did since the turn goes to the messages log. */
  agentIsIdle: () => Promise<void>;
  /** Runs `prepare`, which may add entries to the record, and logs everything, as one step. */
  log: (prepare: () => Promise<void>) => Promise<void>;
  /** Nothing is written after it settles; what is not logged yet is the caller's closing boundary write's. */
  stop: () => Promise<void>;
};

/**
 * Brick 5a2a705b — WHAT THE AGENT DOES BETWEEN TWO TURNS IS PART OF THE CONVERSATION. Background work reports, the agent
 * wakes itself, works and answers; that reached the raw stream only, so 130 of 150 counted gaps in the messages log were
 * such answers. It is recorded as a turn's output is: entry by entry, checkpointed while it grows, logged when it ends.
 *
 * ⚠️ OUTPUT THAT ARRIVES DURING A BOUNDARY WRITE WAITS FOR IT. The write logs the entries as they are when it takes them
 * and counts them as logged afterwards; a word added to the last one in between would be in neither (in a turn nothing
 * streams during an unbounded boundary write, here the agent may go on at any time).
 */
export function recordBetweenTurnsOutput(options: {
  record: SessionRecord;
  checkpoint: () => Promise<void>;
  boundary: () => Promise<void>;
}): BetweenTurnsOutput {
  const { record } = options;
  let held: SessionNotification[] | undefined;
  let unlogged = false;
  // The agent worked and went idle again while a write ran: nothing else would log that answer before the next message.
  let idleDuringWrite = false;
  let writes: Promise<void> = Promise.resolve();
  const live = new LiveSessionCheckpoint({ save: options.checkpoint });

  const add = (notification: SessionNotification): void => {
    record.acpx = recordSessionUpdate(record, record.acpx, notification);
    if (getLoggedMessageCount(record) < record.messages.length) {
      unlogged = true;
      live.request();
    }
  };

  const log = (prepare: () => Promise<void>): Promise<void> => {
    const write = async (): Promise<void> => {
      held = [];
      idleDuringWrite = false;
      try {
        await prepare();
        unlogged = false;
        await options.boundary();
      } catch {
        idleDuringWrite = false; // no loop on a write that fails
        unlogged = true; // the next boundary write, at the latest the drain's own at its stop, logs it
      } finally {
        const waited = held;
        held = undefined;
        waited.forEach(add);
      }
      if (idleDuringWrite && unlogged) {
        void logTurnEnd();
      }
    };
    writes = writes.then(write);
    return writes;
  };

  const logTurnEnd = (): Promise<void> => log(async () => stampLastCompleteTurnEnd(record));

  return {
    observe: (direction, message) => {
      const notification = agentOutputOf(direction, message);
      if (!notification) {
        return;
      }
      if (held) {
        held.push(notification);
        idleDuringWrite = false;
      } else {
        add(notification);
      }
    },
    agentIsIdle: async () => {
      if (held) {
        idleDuringWrite = true;
      } else if (unlogged) {
        await logTurnEnd();
      }
    },
    log,
    stop: async () => {
      // A write may ask for one more as it ends.
      for (let last; last !== writes; ) {
        last = writes;
        await last;
      }
      await live.flush().catch(() => {});
    },
  };
}
