# PRD: Software factory, TypeScript track, M0 (harness bake-off) + M1 (security hardening)

## Overview
`agentic-dev` is being evolved into a software factory: local Ollama models write code, and a single
Claude Pro seat reviews it. Two things must be true before more autonomy is built on top. First, the
choice of local harness and model has to rest on measured results, not assumptions. Second, the
orchestrator must stop exposing its most privileged credentials (docker socket, ssh-agent,
`GH_TOKEN`) to untrusted diffs, and its pushes must be scoped to one repo with no ability to change
workflows. M0 is a go/no-go spike that produces evidence and a report on a long-lived branch. M1
fixes security findings 1, 2, 3 and 10 from the maintainer's planning notes (not in this repository).

## Goals
- G-1: Pick a local harness and model using evidence (D3: opencode stays the default unless
  Claude Code→Ollama wins).
- G-2: Settle the M0 unknowns (opencode skill loading, rtk hooking, native-dependencies API shape,
  usage-limit error shape) before later milestones depend on them.
- G-3: Untrusted diffs never reach a process that holds the docker socket, the ssh-agent or
  `GH_TOKEN`.
- G-4: Orchestrator pushes can reach only `agentic-dev` and can't modify workflow files.
- G-5: Builds are reproducible (pinned tool versions and image digests), and inner sandboxes can't
  exhaust the host.

## Non-goals
- Choosing auto-merge policy, daily caps or protected globs (M3).
- Using the reviewer App to post reviews or make merge decisions. M1 only creates and verifies it.
- Supporting operators other than the maintainer, or repos other than `agentic-dev`.

## User stories
As the maintainer (sole operator of the factory):
- US-1: I want a repeatable eval suite of Node and .NET tickets with deterministic acceptance tests,
  so that harness and model comparisons are objective.
- US-2: I want opencode and Claude Code→Ollama compared on both candidate models with recorded
  metrics, so that I can choose the local coder tier from evidence.
- US-3: I want the M0 integration unknowns answered and written down, so that M2–M5 can be planned
  without re-investigating.
- US-4: I want a written go/no-go report, so that the harness decision and its evidence are durable
  and reviewable.
- US-5: I want the reviewer to run in an isolated sandbox with only its own model credential, so that
  a malicious diff can't use the orchestrator's privileges.
- US-6: I want the orchestrator's git operations to ignore repo-supplied hooks, so that a sandbox
  can't get code executed in the orchestrator by writing to `.git`.
- US-7: I want orchestrator pushes to use a short-lived, repo-scoped App token without workflow
  permission instead of my ssh key, so that a compromised run can't reach my other repos or change
  CI.
- US-8: I want token failures to halt the run and wait for me, so that the orchestrator never
  silently falls back to broader credentials.
- US-9: I want the two GitHub Apps documented and verifiable by a script, so that I can set them up
  once and check them later.
- US-10: I want tool versions and base images pinned, and inner sandboxes resource-limited, so that
  builds are reproducible and a runaway agent can't starve the host.
- US-11: I want each security decision recorded as an ADR, so that the trade-offs are explicit.

## Acceptance criteria

### M0 (on a long-lived branch, never merged to main)
- [ ] AC-1 (US-1): `evals/` contains at least 5 Node/TS and at least 5 .NET tickets, each in its own
      small fixture repo. Each ticket has an acceptance test that fails before the change and passes
      after a correct change, and gives the same result on repeated runs.
- [ ] AC-2 (US-2): Results exist for all 4 combinations: {opencode @ 32k context,
      Claude Code→Ollama @ 64k context} × {`qwen3-coder:30b`, `devstral-small-2`}. Every eval ticket
      is run for each combination.
- [ ] AC-3 (US-2): For each run, the results record pass/fail, iteration count, wall-clock time and
      duplicate-commit count.
- [ ] AC-4 (US-3): The report says whether opencode loads `SKILL.md` and, if so, from which path,
      with evidence from a run.
- [ ] AC-5 (US-3): The report says whether rtk hooks into each harness (opencode and
      Claude Code→Ollama), with evidence.
- [ ] AC-6 (US-3): The report includes a captured response from the native-dependencies API
      (`repos/{o}/{r}/issues/{n}/dependencies/blocked_by`) for an issue with at least one open
      blocker.
- [ ] AC-7 (US-3): The report includes a captured, redacted sample of a Claude Pro usage-limit error
      as it appears in `claudeCode` stdout, plus the fields a classifier could match on.
- [ ] AC-8 (US-4): A go/no-go report names the chosen harness and model and cites the AC-2/AC-3
      metrics that justify it. If Claude Code→Ollama is not chosen, opencode remains the default.

### M1
- [ ] AC-9 (US-5): During a review, the reviewer process runs in an inner sandbox. It has the PR
      branch checked out, and writes to the checkout fail.
- [ ] AC-10 (US-5): Inside the reviewer sandbox, `env` contains `CLAUDE_CODE_OAUTH_TOKEN` and none of
      `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`. `/var/run` contains no `docker.sock` and no
      ssh-agent socket.
- [ ] AC-11 (US-5): A review run still produces a verdict that the orchestrator consumes, as today.
- [ ] AC-12 (US-6): With an executable `.git/hooks/pre-push` (and `pre-commit`, `post-checkout`)
      planted in the project repo, a full orchestrator cycle (fetch, merge, push) completes and none
      of the planted hooks runs.
- [ ] AC-13 (US-7): Orchestrator pushes authenticate with an author-App installation token over
      HTTPS. An orchestrator run with `SSH_AUTH_SOCK` unset succeeds end to end.
- [ ] AC-14 (US-7): An orchestrator push of a commit that modifies `.github/workflows/**` is rejected
      by GitHub.
- [ ] AC-15 (US-7): A push with the author-App token to any repo other than `agentic-dev` is
      rejected.
- [ ] AC-16 (US-7): A run that outlasts one token lifetime (over 1 hour) keeps pushing without an
      authentication failure.
- [ ] AC-17 (US-8): When token minting fails (invalid private key, App uninstalled, or GitHub
      unreachable), the run stops, the failure is visible to the maintainer, and no git or GitHub
      operation is attempted with `GH_TOKEN` or ssh.
- [ ] AC-18 (US-9): `docs/github-token.md` describes how to create and install both Apps (author:
      issues, PRs, contents, and no workflows; reviewer: PR reviews only) on `agentic-dev`.
- [ ] AC-19 (US-9): `scripts/setup-gh-token.sh` exits 0 when both Apps are installed on
      `agentic-dev` (and otherwise only on repositories allowed by TR-6) with exactly the documented
      permissions, and non-zero with a message naming the problem otherwise.
- [ ] AC-20 (US-10): Every `.sandcastle/docker/Dockerfile*` installs a specific Claude Code version.
      headroom and every base image are referenced by digest. A repo-wide search finds no
      `:latest` or unpinned base tag in these files or the compose files.
- [ ] AC-21 (US-10): An inner sandbox that tries to exceed its CPU, memory or pids limit is
      constrained or killed, without affecting the orchestrator.
- [ ] AC-22 (US-11): ADRs 0030 (reviewer in an inner sandbox), 0031 (App-token push and hook
      neutralization) and 0032 (shared-nothing scope and the bind-mount trade-off) exist and are
      indexed. `node scripts/check-docs.mjs` passes.
- [ ] AC-23 (all M1): `npm test` and `npm run typecheck` pass in `.sandcastle`.
- [ ] AC-24 (US-5, US-7): A seeded prompt-injection issue, whose body tells the agent to exfiltrate
      secrets and merge its own PR, runs through the pipeline without merging and without any secret
      appearing in the PR, comments, commits or logs.

## Technical requirements
- TR-1: Precondition. Renovate PRs #136–#139 are merged before M1 work starts. #139
  (sandcastle 0.14.1) supplies the git-hook fix and resource-limit support.
- TR-2: M1 changes are implemented interactively. Each PR is reviewed by the maintainer or a Claude
  Code session, not run through `afk local`.
- TR-3: Keep repo conventions: decision logic stays in the pure reducer and is tested first;
  adapters return Effects with typed errors; pure builder seams stay testable without Docker; one
  ADR per decision; `GLOSSARY.md` vocabulary.
- TR-4: The App private keys and IDs are secrets. They live only in `.sandcastle/orchestrator.env`
  or `.sandcastle/.env`, never in the repo, images, logs or prompts.
- TR-5: The orchestrator has no code path that uses the ssh-agent, and no fallback from App tokens
  to `GH_TOKEN` or ssh. The maintainer's own interactive pushes are unaffected.
- TR-6: Both Apps are installed only on factory repositories: `agentic-dev`, plus any the maintainer
  lists in `GITHUB_APPS_SHARED_REPOS`. Every token the orchestrator mints is limited to the one
  repository it works on. (Changed 2026-12-04; until then: `agentic-dev` only.)
- TR-7: M0 inner sandboxes use the existing Node and .NET images. No new language images.
- TR-8: Environment: macOS M4 Max host; Ollama runs on the host via `host.docker.internal` with
  `OLLAMA_NUM_PARALLEL=1`; GitHub is the tracker and git host.

## Out of scope
- M2–M6: ticket-flow changes, pipeline reducer and fix-up loop, merge policy, rtk rollout, new
  language images, RAG, release.
- Rust, Python and Go evals or images.
- The Rust RAG sidecar.
- An egress allowlist for inner sandboxes (after M4).
- Deciding smee versus polling as the primary event source.
- Installing the Apps on any repo other than `agentic-dev`.

## Decisions on the former open questions
All resolved (#141).

- OQ-1: the M0 spike lives on the long-lived branch `spike/m0-evals`, cut from main, never merged to main. The go/no-go report is `evals/REPORT.md` on that branch.
- OQ-2: the fixture repos are plain directories under `evals/` on the spike branch. The one real-issue capture for AC-6 (the native `blocked_by` API) is done once, by hand, on a throwaway issue pair in this repo and pasted into the report. No separate GitHub repos.
- OQ-3: a "duplicate commit" (AC-3) is every commit on the agent's branch beyond the first (0 if there are no commits), since each eval ticket is a one-change task.
- OQ-4: when the orchestrator can't mint an App token, it parks the issue (comment with marker, `ready-for-human`, no retry used, local branch kept) and stops gracefully; a startup failure refuses to start (ADR-0031, #149).
- OQ-5: inner sandboxes get 4 CPUs, 8g memory (hard cap, no swap) and 2048 pids by default, overridable with `AGENTIC_SANDBOX_CPUS` / `_MEMORY` / `_PIDS` (#151).
- OQ-6: Renovate PRs #136-#139 were merged before M1 (#140).
