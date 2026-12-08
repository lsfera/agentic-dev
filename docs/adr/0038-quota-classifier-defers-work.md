# Quota classifier defers work instead of failing it

**Status:** Accepted. Extends ADR-0034 and ADR-0037.

## Context
Claude has session and weekly usage limits. When an in-flight sandbox or reviewer
hits a limit, the error surfaces as a plain string in the agent output or the
sandbox run exception, e.g.:

```
You've hit your session limit · resets 12:20pm (UTC)
```

Before this ADR the orchestrator treated this as a generic failure:
- **Implementer**: the sandbox throw was counted as `SandboxFailed`, burned a
  `maxRetries` slot, and posted an attempt marker.
- **Reviewer**: `reviewPr` fell back to `changes-requested` with `conclusive:false`,
  which handed the PR to a human.

Both outcomes were wrong: the quota clears on its own schedule, and retrying
immediately (or transferring to a human) wastes the budget.

## Decision
Add a pure quota classifier (`quota.ts`) and wire quota-aware paths into
the orchestrator:

### Classifier (`quota.ts`)
`classifyQuota(text, now)` recognises the CLI's own wording: "You've hit your <session|weekly|5-hour|Opus|...> limit"
and "usage limit reached" (the older form may carry its reset as epoch seconds). Output that
merely mentions a session limit is not a limit. It parses the reset clock time and timezone
("resets 12:20pm (UTC)", minutes optional), resolves it to the next UTC instant that wall clock
occurs in the named zone (via `Intl.DateTimeFormat`, correct for zones ahead of UTC and across a
DST change), and returns `{ limited: true, resetAt: Date | null }`. When the reset time cannot be
parsed (or the timezone is unknown), `resetAt` is `null` and the caller defers by a default
30 minutes. A weekly limit may word its reset differently; that case falls back to the default delay.

### Quota state (`main.ts`)
An in-process `quotaUntil: Date | null` variable is set whenever a limited sandbox run
or reviewer run is encountered. While `Date.now() < quotaUntil`, the orchestrator:
- Passes `paused: true` to the reducer for the `Tick` event, which suppresses
  `StartSandbox` actions and keeps the loop alive (same behaviour as the
  circuit breaker pause).
- Skips the pipeline's PR scan so no reviews are started.

The state is not persisted: after a restart the first limited call sets it again,
and the re-queued ready issues are simply not claimed until the quota resets.

### Implementer path
When the sandbox throws a quota error, `handleIssue` detects the message, sets
`quotaUntil`, re-labels the issue `ready-for-agent`, and returns — without posting
an attempt marker and without counting against `Policy.maxRetries`.

### Reviewer path
`ReviewerAdapter.review()` detects a quota error in its pass-1 failure catch and
returns `{ quotaLimited: true, resetAt }` instead of `null`. `runReview()` translates
this to `{ deferred: true, resetAt }`. `reviewPr()` in `main.ts` sets `quotaUntil`
and returns `{ deferred: true }`. Callers (non-pipeline `handleIssue` and
`pipeline.ts`'s `reviewAndFollowUp`) skip posting, skip hand-over, and do NOT write
the handled marker — so the next scan after the quota resets reviews the PR again.
The `agent:in-review` label is left on the issue to enable restart recovery via the
boot reconcile (ADR-0021).

## Limits

- Without `AGENTIC_PIPELINE=1`, a quota-limited inline review is not retried within the run:
  the PR keeps `agent:in-review` and is re-reviewed by the boot reconcile after a restart.
- The classifier assumes the limit surfaces in the error message of the sandbox run. If the
  agent instead exits normally with the message only in its output, that run is not classified.
- Fix-up runs (`AGENTIC_FIXUP_TIER=claude`) are quota-aware: a quota-limited fix-up posts a
  refund comment that cancels the pre-recorded round marker, so it does not count against
  `maxFixupRounds`. The refund is durable; a restart reads the net count (rounds − refunds)
  from PR comments, so the budget is correctly preserved across restarts.

## Consequences
- A Claude usage-limit error no longer burns the retry budget or routes work to a
  human.
- The orchestrator keeps running and polling during the quota window; it resumes
  normally as soon as the wall clock reaches `quotaUntil`.
- Quota deferral survives a restart: nothing is permanently lost.
- The `classifyQuota` function is pure and fixture-tested (the real message from
  the issue is a fixed test input).
- No new dependencies: timezone resolution uses only `Intl.DateTimeFormat`.
