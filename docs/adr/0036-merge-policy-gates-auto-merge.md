# A merge policy gates auto-merge in the pipeline

**Status:** Accepted. Applies with `AGENTIC_PIPELINE=1` only; extends ADR-0034.

## Context

A passing AI review turned straight into auto-merge. Nothing limited the size of
what the factory merged on its own, the files it touched, or how many merges a
day it made. A change to CI, a lockfile or the agent's own instructions merged
as readily as a typo fix.

## Decision

Before enabling auto-merge the pipeline asks `mergePolicy` (`merge-policy.ts`, pure and
fail-closed). It wants all of: CI green, the branch not behind its base, a passing
review with no blocking comments, at most 300 changed lines and 10 files, no protected
path (CI config, manifests and lockfiles, migrations, release config, agent
instructions, skills, Dockerfiles, the factory's own directories), no `risk:high` label
on the PR or the issue, and fewer than the daily cap of factory merges today.

Anything else comments the reason on the PR and labels the issue `ready-for-human`.
Facts that cannot be read count against merging. The cap is `AGENTIC_DAILY_MERGE_CAP`
(default 5, `0` sends every PR to a person). It counts factory PRs merged since 00:00 UTC.

Startup also warns when the base branch requires approving or code-owner reviews,
because auto-merge then waits for a person.

## Consequences

- Without `AGENTIC_PIPELINE=1` the inline review path still enables auto-merge on a
  pass, ungated: its review runs before CI finishes, so "CI green" cannot be asked.
- The circuit breaker (revert PR and pause when main goes red after a factory merge) is
  built in ADR-0037; `paused` is now live.
- A renamed file lists only its new path; GitHub's file list is capped, but a PR that
  long is over the file limit anyway.
- The cap counts merges that have landed, so auto-merges enabled in the same minute can
  overshoot it by the concurrency.
- With `AGENTIC_PIPELINE=1`, the reviewer App's installation is checked at startup and any problems are
  logged as warnings. Startup is not refused — the pipeline falls back to plain PR comments if the
  reviewer App is unset or broken (#289).
