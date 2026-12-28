import fs from "node:fs/promises";
import path from "node:path";
import { DELIVERY_SIDECAR_SUFFIXES } from "../persistence/session-dir-files.js";

/**
 * THE ONE PREDICATE: may a session be archived with the delivery files beside its record? (brick 9c88aac0)
 *
 * atrium owns `<id>.delivery.json` (`server/delivery-store.ts`) and keeps failed and cancelled messages in it for good,
 * so blocking on its mere presence kept 403 closed sessions on devbox hot forever. A file that holds only FINISHED
 * messages moves along with its session; one with a message atrium still acts on blocks.
 *
 * ⚠️ FAILS CLOSED, AND BY ALLOWLIST. Whatever is not known to be finished blocks: an unknown state, mark, field or shape,
 * a file that cannot be read, the two old forms (`.queue.json`, `.inflight.json`). A new state in atrium therefore keeps
 * sessions hot until it is taught here; the report's detail names it. Never turn this into a list of what blocks.
 *
 * ⚠️ "FAILED" IS NOT ALWAYS FINISHED. `attempt.refusal` `parked` and `telling` mean atrium starts the message again
 * (acpx-ui brick 3bfd7111); `told` and `expired` are final.
 */

const DELIVERY_SUFFIX = ".delivery.json";
const LEGACY_SUFFIXES = DELIVERY_SIDECAR_SUFFIXES.filter((suffix) => suffix !== DELIVERY_SUFFIX);

const CONTAINER_KEYS: ReadonlySet<string> = new Set(["items", "paused", "pausedBy"]);
const MESSAGE_STRINGS = ["id", "wireMessageId", "text", "createdAt", "policy", "source"] as const;
const FINAL_REFUSALS: ReadonlySet<string> = new Set(["told", "expired"]);

export function deliveryFileNameFor(safeId: string): string {
  return `${safeId}${DELIVERY_SUFFIX}`;
}

/** Why the session's delivery files block its archiving, in words for the report; `undefined` when nothing does. */
export async function deliveryBlockIn(dir: string, safeId: string): Promise<string | undefined> {
  for (const suffix of LEGACY_SUFFIXES) {
    if (await mayExist(path.join(dir, `${safeId}${suffix}`))) {
      return `${suffix} present (old form)`;
    }
  }
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, deliveryFileNameFor(safeId)), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? undefined
      : `${DELIVERY_SUFFIX} unreadable (${code ?? "read-failed"})`;
  }
  return deliveryBlockOf(text);
}

/** The same, for the text of a `<id>.delivery.json`. Never quotes a message. */
export function deliveryBlockOf(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return `${DELIVERY_SUFFIX} unreadable (invalid JSON)`;
  }
  if (!isKnownContainer(parsed)) {
    return `${DELIVERY_SUFFIX} has an unknown shape`;
  }
  for (const message of parsed.items) {
    const block = messageBlock(message);
    if (block) {
      return block;
    }
  }
  return undefined;
}

function isKnownContainer(value: unknown): value is { items: unknown[] } {
  return (
    isObject(value) &&
    Array.isArray(value.items) &&
    Object.keys(value).every((key) => CONTAINER_KEYS.has(key)) &&
    isOptional(value.paused, "boolean") &&
    isOptional(value.pausedBy, "string")
  );
}

function messageBlock(message: unknown): string | undefined {
  if (!isObject(message) || MESSAGE_STRINGS.some((key) => typeof message[key] !== "string")) {
    return `${DELIVERY_SUFFIX} has a message of an unknown shape`;
  }
  switch (message.state) {
    case "done":
    case "cancelled":
      return undefined;
    case "failed":
      return refusalBlock(message.attempt);
    case "queued":
      return "a message is queued";
    case "delivering":
      return "a message is on its way";
    default:
      return "a message has an unknown state";
  }
}

function refusalBlock(attempt: unknown): string | undefined {
  if (attempt === undefined) {
    return undefined;
  }
  if (!isObject(attempt)) {
    return `${DELIVERY_SUFFIX} has a message of an unknown shape`;
  }
  const refusal = attempt.refusal;
  if (refusal === undefined || (typeof refusal === "string" && FINAL_REFUSALS.has(refusal))) {
    return undefined;
  }
  return refusal === "parked" || refusal === "telling"
    ? `a refused message is started again (${refusal})`
    : "a refused message has an unknown mark";
}

/** Anything but a clean "not there" counts as there. */
async function mayExist(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptional(value: unknown, type: "boolean" | "string"): boolean {
  return value === undefined || typeof value === type;
}
