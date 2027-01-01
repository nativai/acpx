import fs from "node:fs/promises";
import path from "node:path";
import { askServerAgain } from "./packed/fresh-dir.js";
import { sessionBaseDir } from "./persistence.js";

/**
 * brick 492f77e6 — a Stop pressed before the agent has begun. atrium writes it into ITS delivery file
 * (`<id>.delivery.json`, server/delivery-store.ts `stopUnstarted`): each message it stops reads
 * `state: "cancelled"` with this text as its `attempt.error`. Keep both literals the same.
 */
const STOPPED_BEFORE_START = "stopped before the agent started";

type DeliveryFileItem = {
  wireMessageId?: unknown;
  state?: unknown;
  attempt?: { error?: unknown };
};

/**
 * Which of `messageIds` a person stopped before they reached the agent. By id, so a later message is never
 * caught by an old Stop. ⚠️ Ask as late as possible: a Stop written after this read is the running turn's
 * ordinary cancel, which atrium sends right after writing the file. An unreadable file stops nothing.
 */
export async function stoppedBeforeStart(
  sessionId: string,
  messageIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (messageIds.length === 0) {
    return new Set();
  }
  const dir = sessionBaseDir();
  try {
    await askServerAgain(dir); // atrium writes from another pod
    const file = path.join(dir, `${encodeURIComponent(sessionId)}.delivery.json`);
    const { items } = JSON.parse(await fs.readFile(file, "utf8")) as { items?: DeliveryFileItem[] };
    const stopped = new Set(
      (items ?? [])
        .filter(
          (item) => item.state === "cancelled" && item.attempt?.error === STOPPED_BEFORE_START,
        )
        .map((item) => item.wireMessageId),
    );
    return new Set(messageIds.filter((id) => stopped.has(id)));
  } catch {
    return new Set();
  }
}
