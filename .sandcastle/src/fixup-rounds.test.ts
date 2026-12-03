import { test } from "node:test";
import assert from "node:assert/strict";
import { countFixupRounds, fixupRoundComment } from "./fixup-rounds.ts";

test("no comments → 0", () => assert.equal(countFixupRounds([]), 0));

test("counts fix-up markers and ignores other comments", () => {
  assert.equal(countFixupRounds(["looks good", fixupRoundComment(1, 2), "note", fixupRoundComment(2, 2)]), 2);
});
