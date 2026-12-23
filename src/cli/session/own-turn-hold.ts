/**
 * brick 43f79392 — turns the agent starts by itself (a finished background task wakes it), and the HOLD: after a
 * person's Stop or End the agent stays stopped until the owner takes the next prompt.
 *
 * ⚠️ THE ONE PLACE. Whether a stopped agent may go on by itself is a decision of the owner of this product:
 * `false` here gives the behaviour before 43f79392 back, and nothing else has to change.
 */
export const STAYS_STOPPED_UNTIL_NEXT_MESSAGE = true;

/**
 * The Claude adapter sends it on each change while no prompt runs, never during one. ⚠️ So do not ask here whether a
 * turn of ours runs: after a Stop ours lasts up to 6 s longer than the prompt, and an own turn in that time is cut too.
 */
const CLAUDE_STATE_METHOD = "_claude/sessionState";

export type OwnTurnHold = {
  observe: (message: unknown) => void;
  /** The agent works on its own now. */
  running: () => boolean;
  /** A Stop (`undo`: it was not accepted after all), or an End while no turn runs. */
  hold: () => { undo: () => void };
  /** The owner takes a prompt: the hold is over, and what runs from here on is a turn of ours. */
  promptTaken: () => void;
  cutNow: () => Promise<void>;
};

function stateLine(message: unknown): { sessionId: string; state: unknown } | undefined {
  const { method, params } = (message ?? {}) as {
    method?: unknown;
    params?: { sessionId?: unknown; state?: unknown };
  };
  return method === CLAUDE_STATE_METHOD && typeof params?.sessionId === "string"
    ? { sessionId: params.sessionId, state: params.state }
    : undefined;
}

export function createOwnTurnHold(params: {
  cut: (acpSessionId: string) => Promise<void>;
}): OwnTurnHold {
  let held = false;
  let runningSession: string | undefined;
  const cutNow = async (): Promise<void> => {
    if (runningSession !== undefined) {
      await params.cut(runningSession);
    }
  };
  return {
    observe: (message) => {
      const said = stateLine(message);
      if (!said) {
        return;
      }
      runningSession = said.state === "running" ? said.sessionId : undefined;
      if (held) {
        void cutNow().catch(() => {});
      }
    },
    running: () => runningSession !== undefined,
    hold: () => {
      const before = held;
      held = STAYS_STOPPED_UNTIL_NEXT_MESSAGE;
      return {
        undo: () => {
          held = before;
        },
      };
    },
    promptTaken: () => {
      held = false;
      runningSession = undefined;
    },
    cutNow,
  };
}
