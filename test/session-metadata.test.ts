import assert from "node:assert/strict";
import test from "node:test";
import { validateSessionMetadataValue } from "../src/cli/session/session-metadata.js";

// --- validateSessionMetadataValue ---

test("validateSessionMetadataValue trims and returns a generic value", () => {
  assert.equal(validateSessionMetadataValue("anything", "  hello  "), "hello");
});

test("validateSessionMetadataValue rejects empty / whitespace-only values", () => {
  assert.throws(() => validateSessionMetadataValue("k", ""), /must not be empty/);
  assert.throws(() => validateSessionMetadataValue("note", "   "), /must not be empty/);
});

// brick b11f98fb: `task_folder` used to be the one key with absolute-path semantics.
// The mechanism is gone, so it is now an ordinary generic key like any other.
test("validateSessionMetadataValue treats the legacy task_folder key as generic", () => {
  assert.equal(validateSessionMetadataValue("task_folder", "  relative/path  "), "relative/path");
});

test("validateSessionMetadataValue requires brick to be a full uuid and normalizes case", () => {
  assert.equal(
    validateSessionMetadataValue("brick", "  AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE  "),
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  );
  assert.throws(() => validateSessionMetadataValue("brick", "aaaaaaaa"), /full uuid/);
  assert.throws(() => validateSessionMetadataValue("brick", "slug"), /brick show <ref> --json/);
});

test("validateSessionMetadataValue does not enforce absoluteness for other keys", () => {
  assert.equal(validateSessionMetadataValue("note", "relative/is/fine"), "relative/is/fine");
});
