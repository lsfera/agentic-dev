/**
 * Fix-up rounds persisted as hidden marker comments on the PR, so a restart
 * cannot grant a fresh budget (same idea as attempts.ts). Counting per PR means
 * a re-queued issue, with its new PR, starts from zero. A forged marker can only
 * use up rounds, which hands the PR to a human sooner.
 */
export const FIXUP_ROUND_MARKER = "<!-- agentic:fixup-round -->";

/** Pure: fix-up rounds already started, from the PR's comment bodies. */
export const countFixupRounds = (comments: readonly string[]): number =>
  comments.filter((body) => body.includes(FIXUP_ROUND_MARKER)).length;

export const fixupRoundComment = (round: number, max: number): string =>
  `${FIXUP_ROUND_MARKER}\nFix-up round ${round}/${max} started.`;
