# Circuit breaker: revert and pause when main goes red after a factory merge

**Status:** Accepted. Extends ADR-0036.

## Context

ADR-0036 wired the merge policy but left `paused` always false:
> "The paused state is always false: the circuit breaker (revert PR and pause when main
> goes red after a factory merge) is not built."

A single bad factory merge can break main CI for every developer on the project.
Without a circuit breaker, the factory keeps opening PRs on a broken base and
reviewers have to triage a cascade of CI failures.

## Decision

Each orchestrator tick, in `afk` mode, reads:
1. **Paused state** — an open GitHub issue labelled `agent:paused` means the factory is paused.
   Closing it unpauses.  A human can pause by hand by opening such an issue.
2. **Main-branch CI** — the check-runs for the latest commit on the base branch.
   If red, look up whether that commit came from a squash-merge of an `agent/issue-N` PR.

The pure function `applyCircuitBreaker(status, paused)` in `circuit-breaker.ts` decides:
- `ciStatus === "failure"` **AND** `factoryIssueId !== null` **AND** `paused === false`
  → emit `OpenRevertPr` + `SetPaused`.
- Any other combination → no action.

The orchestrator executes those actions:

**OpenRevertPr** — creates branch `agent/revert-<sha7>` from `origin/<base>`, runs
`git revert --no-commit <sha>`, commits, pushes, opens a PR, and enables auto-merge
**only when the git revert applied cleanly** (so the diff inverts the merged commit).
A conflicting revert is left for a human, as is a revert whose push is rejected (the author App
cannot push workflow changes). Either way the clone is returned to the base branch with no
revert in progress (`revertAndPush`).

**SetPaused** — creates a GitHub issue labelled `agent:paused` with the commit SHA and
the factory issue.  This is the durable pause record that survives restarts. The label is
created at startup with the other lifecycle labels. The issue is created even when no revert
PR could be opened, and says to revert by hand.

## Consequences — in-force rules

- **No new issues claimed while paused.**  `onTick` in `reduce.ts` returns `[]` (not
  `Stop`) when `state.paused === true`, so the loop keeps polling.  In-flight
  sandboxes finish; no new ones start.
- **`mergePolicy` receives `paused: true` while paused.**  `pipeline.ts` calls
  `deps.paused?.() ?? false` at merge-decision time, so the merge policy blocks
  auto-merge for any PR that settles while the factory is paused.
- **Red main without a factory commit does not pause.**  `applyCircuitBreaker` returns
  `[]` when `factoryIssueId === null`.
- **Idempotent across ticks.**  The in-process `seenCircuitBreakerShas` set prevents
  re-triggering for the same commit within a run.  The `paused` flag prevents re-
  triggering across restarts.
- **Restart recovery.**  `isPaused()` is read from GitHub on every tick, so a restarted
  orchestrator immediately sees the paused state and does not claim new issues.
- **Human unpause.**  Close the `agent:paused` issue on GitHub; the next tick detects
  `isPaused() === false` and resumes normally.

## Non-goals

- The revert PR is not tracked in `allPrs` / the reducer's `Pr` type; GitHub handles
  the auto-merge once CI passes.
- `hitl` mode does not trigger the circuit breaker (a human reviews every PR anyway).

## Failure behaviour

- Both per-tick reads (`isPaused`, `getMainBranchStatus`) are best-effort and not retried with
  backoff: a read that keeps failing would stall every tick. A failed pause read keeps the last
  known value (the first read defaults to not paused), a failed main-status read skips the check.
- The main-status read needs the token to read check runs and PR lookups for commits, as the
  pipeline already does (`docs/github-token.md`).
- `isPaused` trusts the `agent:paused` label on each returned issue, not only the list filter.
