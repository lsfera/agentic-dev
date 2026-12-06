# ADR-0038: Quota classifier defers work instead of failing it

## Status
Accepted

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
`classifyQuota(text, now)` checks for `"session limit"` or `"weekly limit"` substrings
(case-insensitive). If found, it parses the reset clock time and timezone from the
message using a regex, resolves it to the next UTC instant that wall clock occurs in
the named timezone (via `Intl.DateTimeFormat`), and returns
`{ limited: true, resetAt: Date | null }`. When the reset time cannot be parsed (or
the timezone is unknown), `resetAt` is `null` and the caller defers by a default
30-minute delay.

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

## Consequences
- A Claude usage-limit error no longer burns the retry budget or routes work to a
  human.
- The orchestrator keeps running and polling during the quota window; it resumes
  normally as soon as the wall clock reaches `quotaUntil`.
- Quota deferral survives a restart: nothing is permanently lost.
- The `classifyQuota` function is pure and fixture-tested (the real message from
  the issue is a fixed test input).
- No new dependencies: timezone resolution uses only `Intl.DateTimeFormat`.
