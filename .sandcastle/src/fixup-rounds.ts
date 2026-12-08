/**
 * Fix-up rounds persisted as hidden marker comments on the PR, so a restart
 * cannot grant a fresh budget (same idea as attempts.ts). Counting per PR means
 * a re-queued issue, with its new PR, starts from zero.
 *
 * A quota-deferred fix-up posts a refund marker to cancel the round it pre-recorded,
 * so a deferral never burns a fix-up slot. A forged round marker only hands the PR
 * to a human sooner, but a forged refund would grant extra rounds: a refund counts
 * only when its marker opens the comment, so quoting it elsewhere does nothing.
 */
export const FIXUP_ROUND_MARKER = "<!-- agentic:fixup-round -->";
export const FIXUP_ROUND_REFUND_MARKER = "<!-- agentic:fixup-round-refund -->";

/** Pure: fix-up rounds already started (minus any quota refunds), from the PR's comment bodies. */
export const countFixupRounds = (comments: readonly string[]): number => {
  const rounds = comments.filter((body) => body.includes(FIXUP_ROUND_MARKER)).length;
  const refunds = comments.filter((body) => body.startsWith(FIXUP_ROUND_REFUND_MARKER)).length;
  return Math.max(0, rounds - refunds);
};

export const fixupRoundComment = (round: number, max: number): string =>
  `${FIXUP_ROUND_MARKER}\nFix-up round ${round}/${max} started.`;

export const fixupRoundRefundComment = (): string =>
  `${FIXUP_ROUND_REFUND_MARKER}\nFix-up round deferred (quota limit — will retry after reset).`;
