import assert from "node:assert/strict";
import test from "node:test";
import { deliveryBlockOf } from "../src/session/archive/delivery-file.js";

// Which `<id>.delivery.json` lets its session be archived (brick 9c88aac0). The shapes are atrium's
// (`server/delivery-store.ts`), as counted on devbox on 2026-12-28.

const message = (fields: Record<string, unknown>): Record<string, unknown> => ({
  id: "m",
  wireMessageId: "m",
  text: "SECRET TEXT",
  createdAt: "2026-12-01T00:00:00.000Z",
  policy: "deliver-now",
  source: "message",
  ...fields,
});
const file = (items: unknown, rest: Record<string, unknown> = { paused: false }): string =>
  JSON.stringify({ items, ...rest });

test("finished messages do not block: failed, cancelled, delivered", () => {
  for (const [label, text] of Object.entries({
    failed: file([message({ state: "failed", failed: true })]),
    "failed with an attempt": file([
      message({ state: "failed", attempt: { generation: 1, failureCode: "retry-exhausted" } }),
    ]),
    "refused, sender told": file([message({ state: "failed", attempt: { refusal: "told" } })]),
    "refused, expired": file([message({ state: "failed", attempt: { refusal: "expired" } })]),
    cancelled: file([message({ state: "cancelled" })]),
    delivered: file([message({ state: "done" })]),
    "no message, paused by a person": file([], { paused: true, pausedBy: "person" }),
    "a field on a message that atrium added later": file([message({ state: "failed", later: 1 })]),
  })) {
    assert.equal(deliveryBlockOf(text), undefined, label);
  }
});

test("a message atrium still acts on blocks, also behind finished ones", () => {
  const finished = message({ state: "failed" });
  for (const [open, words] of [
    [message({ state: "queued" }), /queued/],
    [message({ state: "delivering" }), /on its way/],
    [message({ state: "failed", attempt: { refusal: "parked" } }), /started again \(parked\)/],
    [message({ state: "failed", attempt: { refusal: "telling" } }), /started again \(telling\)/],
  ] as const) {
    assert.match(deliveryBlockOf(file([finished, open, finished])) ?? "", words);
  }
});

test("everything unknown blocks, and the reason never quotes a message", () => {
  const cases: Record<string, string> = {
    "empty file": "",
    "cut off": file([message({ state: "failed" })]).slice(0, -5),
    null: "null",
    "a list": "[]",
    "no items": "{}",
    "items no list": file({}),
    "the old inflight form": JSON.stringify({ sends: [] }),
    "a version field": file([], { paused: false, version: 2 }),
    "paused no boolean": file([], { paused: "yes" }),
    "pausedBy no text": file([], { paused: true, pausedBy: 1 }),
    "a message that is no object": file(["SECRET TEXT"]),
    "a message without a state": file([message({})]),
    "a new state": file([message({ state: "SECRET TEXT" })]),
    "a state that is no text": file([message({ state: 1 })]),
    "a new refusal mark": file([message({ state: "failed", attempt: { refusal: "waiting" } })]),
    "a refusal mark that is no text": file([
      message({ state: "failed", attempt: { refusal: null } }),
    ]),
    "an attempt that is no object": file([message({ state: "failed", attempt: "x" })]),
    ...Object.fromEntries(
      ["id", "wireMessageId", "text", "createdAt", "policy", "source"].map((key) => [
        `a message without ${key}`,
        file([message({ state: "failed", [key]: undefined })]),
      ]),
    ),
  };
  for (const [label, text] of Object.entries(cases)) {
    const block = deliveryBlockOf(text);
    assert.ok(block, `${label} must block`);
    assert.doesNotMatch(block, /SECRET/, label);
  }
});
