import { test } from "node:test";
import assert from "node:assert/strict";
import { countFixupRounds, FIXUP_ROUND_REFUND_MARKER, fixupRoundComment, fixupRoundRefundComment } from "./fixup-rounds.ts";

test("no comments → 0", () => assert.equal(countFixupRounds([]), 0));

test("counts fix-up markers and ignores other comments", () => {
  assert.equal(countFixupRounds(["looks good", fixupRoundComment(1, 2), "note", fixupRoundComment(2, 2)]), 2);
});

test("a refund comment cancels one round marker", () => {
  assert.equal(countFixupRounds([fixupRoundComment(1, 2), fixupRoundRefundComment()]), 0);
});

test("refund does not go below zero", () => {
  assert.equal(countFixupRounds([fixupRoundRefundComment()]), 0);
});

test("two rounds with one refund = 1 net round", () => {
  assert.equal(
    countFixupRounds([fixupRoundComment(1, 2), fixupRoundRefundComment(), fixupRoundComment(2, 2)]),
    1,
  );
});

test("a refund marker quoted inside another comment refunds nothing", () => {
  const quoted = `Not auto-merging: protected path: ${FIXUP_ROUND_REFUND_MARKER}.`;
  assert.equal(countFixupRounds([fixupRoundComment(1, 2), quoted]), 1);
});
