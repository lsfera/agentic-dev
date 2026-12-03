# CI-gated review and bounded fix-up rounds

**Status:** Accepted, opt-in (`AGENTIC_PIPELINE=1`). Changes the review timing of ADR-0020 when on.

## Context

In `/afk` the AI review runs as soon as the PR is opened (ADR-0020). It spends a
review on code that CI may reject, and both a red CI run and a changes-requested
review leave the PR waiting for a human, although an agent could often fix it.

## Decision

With `AGENTIC_PIPELINE=1` (afk only) an open factory PR goes through:

1. wait for CI;
2. CI green: AI review; pass: enable auto-merge, pinned to the reviewed commit;
3. CI red or changes requested: a fix-up run on the same branch, at most two per PR;
4. otherwise, or when the review gives no usable result: label the issue `ready-for-human`.

The reducer decides; `pipeline.ts` gathers facts and carries actions out.

State lives on the PR as hidden comments, so a restart resumes from the open PRs:
one marker says the pipeline owns the PR, one per head commit says it was dealt
with, one per fix-up round counts the budget. Only comments written by the
orchestrator's own GitHub user count, and PRs from forks are never driven.

A CI result counts once two consecutive polls agree, because checks can register
one after another. A PR with no checks stays pending.

Fix-ups use the local tier by default (`AGENTIC_FIXUP_TIER=claude` to change it),
and their commits pass the same secret scan before the push (ADR-0031).

## Consequences

- The repository needs CI on pull requests, or nothing is ever reviewed.
- The default fix-up tier needs the local-tier image and Ollama. Without them both
  rounds fail and the PR goes to a human.
- To hand a parked PR back: remove `ready-for-human` and push a commit.
- PRs opened while the pipeline was off are left as they were.
- Reviews and fix-ups share `AGENTIC_CONCURRENCY` with implementation runs.
- Not yet connected: the merge policy, deferring reviews on usage limits, separate
  concurrency, and the circuit breaker for a broken base branch.
