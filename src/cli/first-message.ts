import {
  readAcpxUiInternalOriginSources,
  resolveAcpxUiInternalOrigin,
} from "../acp/acpx-ui-internal-origin.js";
import { AcpxOperationalError } from "../errors.js";
import {
  atriumAwayFailure,
  callHome,
  callHomeBudgetMs,
  type CallHomeFailure,
  waitingLine,
} from "../pod/call-home.js";
import type { PromptInput, SessionRecord } from "../types.js";
import type { MessageLedgerCaller } from "./message-ledger.js";
import { atriumRequest, mintDeliveryId, readAtriumJson } from "./prompt-routing.js";
import type { MemberTaskOptions } from "./queue/messages.js";
import {
  announceWait,
  callHomeMessage,
  refusalOf,
  runRoutedPrompt,
  type WaitLines,
} from "./routed-prompt.js";
import {
  persistRoutedSendOwnerOptions,
  type SendOwnerOptionInputs,
} from "./session/queue-owner-runtime.js";

/**
 * The first message of a record-only create (pod mode, C1.3) — brief or fork notice — which goes into
 * atrium's queue. Atrium is away for up to two minutes at each in-place restart, so (brick f8214c18):
 * acpx waits for it BEFORE anything is created ({@link waitForAtriumBeforeCreate}), then posts in the
 * same call-home loop with one `delivery_id` ({@link queueFirstMessage}).
 */

/** The sender of a person's pod-mode first message — not the activation verb's tag (it is not one). */
const FIRST_MESSAGE_SENDER = "acpx:first-message";

/** An id no session and no delivery has: the probe asks only whether atrium answers at all. */
const NIL_ID = "00000000-0000-0000-0000-000000000000";

/**
 * The create was never started because atrium stayed away: `cli-core` prints the C7.2 `atrium_away`
 * refusal from `callHomeFailure` and exits 75.
 */
class AtriumAwayError extends AcpxOperationalError {
  constructor(readonly callHomeFailure: CallHomeFailure) {
    super(callHomeFailure.lines.join("\n"), { outputCode: "RUNTIME", origin: "cli" });
  }
}

/**
 * `atrium.json` for an agent caller, else the cluster-internal ladder. ⚠️ Atrium DELETES `atrium.json`
 * on a clean stop, so inside the away window an agent has no file and must still reach its atrium.
 */
function atriumOrigin(
  caller: MessageLedgerCaller | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return (
    (caller ? readAtriumJson()?.internalUrl : undefined) ??
    resolveAcpxUiInternalOrigin(env, readAcpxUiInternalOriginSources())
  );
}

function noOrigin(what: string): AcpxOperationalError {
  return new AcpxOperationalError(`no acpx-ui base URL resolved for this box; ${what}`, {
    outputCode: "RUNTIME",
    detailCode: "ATRIUM_AWAY",
    origin: "cli",
  });
}

function waitLines(
  jsonStrict: boolean | undefined,
  away: string,
  back: string,
): WaitLines | undefined {
  if (jsonStrict === true) {
    return undefined;
  }
  const minutes = Math.ceil(callHomeBudgetMs() / 60_000);
  return {
    away: `[acpx] atrium is not answering, waiting up to ${minutes} min${away}`,
    back: `[acpx] atrium answered${back}`,
  };
}

/**
 * A cheap GET in the call-home loop: any answer but a 503 means atrium is there. NOT `/api/health`,
 * which answers 503 when only the brick service is degraded. Away for the whole budget → nothing is
 * created (exit 75).
 */
export async function waitForAtriumBeforeCreate(options: {
  caller: MessageLedgerCaller | undefined;
  jsonStrict?: boolean;
}): Promise<void> {
  const env = process.env;
  const origin = atriumOrigin(options.caller, env);
  if (!origin) {
    throw noOrigin("nothing was created: the first message could not be queued");
  }
  const wait = announceWait(
    () =>
      atriumRequest({
        method: "GET",
        url: `${origin}/api/sessions/${NIL_ID}/delivery/${NIL_ID}`,
        env,
      }),
    waitLines(options.jsonStrict, "; nothing has been created yet", "; going on with the create"),
  );
  const outcome = await callHome({
    send: wait.send,
    // A GET is always repeatable.
    settle: async () => ({ kind: "retry" }),
    ...(options.jsonStrict === true
      ? {}
      : { onWait: (info) => void process.stderr.write(`${waitingLine(info)}\n`) }),
  });
  if (outcome.kind === "away") {
    throw new AtriumAwayError(atriumAwayFailure(outcome.waitedMs));
  }
  wait.answered();
}

function notQueued(created: SessionRecord, why: string): AcpxOperationalError {
  return new AcpxOperationalError(
    `the first message for ${created.acpxRecordId} could not be queued in atrium: ${why}; ` +
      "in pod mode nothing is delivered directly",
    { outputCode: "RUNTIME", detailCode: "ATRIUM_AWAY", origin: "cli" },
  );
}

const AWAY_AFTER_CREATE = "atrium did not take it within the call-home budget";

type FirstMessage = {
  created: SessionRecord;
  prompt: PromptInput;
  /** The prompt as text, for the person's body. */
  text: string;
  caller: MessageLedgerCaller | undefined;
  taskOptions: MemberTaskOptions | undefined;
  ownerInputs: SendOwnerOptionInputs;
  jsonStrict?: boolean;
};

/**
 * Posts the first message of a session that now exists. An agent caller sends the ordinary routed body
 * (task options, `x-source-session`); a person sends `text` as `acpx:first-message`. Throws when it is
 * not queued — the caller reports `promptQueued: false`.
 */
export async function queueFirstMessage(message: FirstMessage): Promise<void> {
  const origin = atriumOrigin(message.caller, process.env);
  if (!origin) {
    throw notQueued(message.created, "no acpx-ui base URL resolved for this box");
  }
  const lines = waitLines(message.jsonStrict, " to queue the first message", "");
  if (message.caller) {
    await queueAsAgent(message, message.caller, origin, lines);
    return;
  }
  await queueAsPerson(message, origin, lines);
}

async function queueAsAgent(
  message: FirstMessage,
  caller: MessageLedgerCaller,
  origin: string,
  lines: WaitLines | undefined,
): Promise<void> {
  const routed = await runRoutedPrompt({
    route: { atrium: { internalUrl: origin }, caller, callHome: true },
    record: message.created,
    addressedSeat: undefined,
    prompt: message.prompt,
    taskOptions: message.taskOptions,
    ownerInputs: message.ownerInputs,
    jsonStrict: message.jsonStrict,
    waitLines: lines,
  });
  if (routed.kind !== "sent") {
    throw notQueued(message.created, AWAY_AFTER_CREATE);
  }
  // The control pod may write the recipient's record; an agent pod (the call-home path) may not.
  await persistRoutedSendOwnerOptions(message.ownerInputs);
}

async function queueAsPerson(
  message: FirstMessage,
  origin: string,
  lines: WaitLines | undefined,
): Promise<void> {
  const env = process.env;
  const { created } = message;
  const deliveryId = mintDeliveryId();
  const source = env.ACPX_SESSION_URL?.trim();
  const outcome = await callHomeMessage({
    base: origin,
    path: `/api/sessions/${encodeURIComponent(created.acpxRecordId)}/message`,
    sessionId: created.acpxRecordId,
    deliveryId,
    headers: source ? { "x-source-session": source } : {},
    body: { text: message.text, from: FIRST_MESSAGE_SENDER, delivery_id: deliveryId },
    env,
    jsonStrict: message.jsonStrict,
    waitLines: lines,
  });
  if (outcome.kind !== "answered") {
    throw notQueued(created, AWAY_AFTER_CREATE);
  }
  if (outcome.status < 200 || outcome.status >= 300) {
    throw refusalOf(outcome.status, outcome.body, created);
  }
}
