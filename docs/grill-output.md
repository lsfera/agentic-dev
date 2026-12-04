# Grill output: software factory, TypeScript track, M0 + M1

Source: the maintainer's planning notes (shared context, TypeScript track, RAG contract; not in
this repository, though the contract now is: `docs/contract-rag.md`),
grilled 2026-11-30. Decisions D1–D7, findings 1–12 and RAG contract v1 are taken as given.

## What we're building
Phases M0 and M1 of the TypeScript track that evolves `lsfera/agentic-dev` into a software factory.
The only operator is the maintainer, running the factory on an M4 Max host against `agentic-dev`.

**M0** is a go/no-go spike that lives on a long-lived branch and is never merged to main. It builds a
small eval suite for Node and .NET and uses it to compare two local harnesses: opencode and
Claude Code→Ollama. It also answers a few integration questions. Its output is a written report.

**M1** hardens the orchestrator against security findings 1, 2, 3 and 10:
- the reviewer moves into an inner sandbox that holds no secrets beyond its own OAuth token;
- orchestrator git calls can't run repo hooks;
- pushes use a scoped GitHub App installation token instead of the ssh-agent;
- images are pinned;
- inner sandboxes get resource limits.

## Goals
- Pick a local harness and model using evidence (D3: opencode stays the default unless Claude Code wins).
- Settle the M0 unknowns before later milestones depend on them.
- Untrusted diffs never reach a process that holds the docker socket, the ssh-agent or `GH_TOKEN`.
- Orchestrator pushes can reach only `agentic-dev` and can't modify workflow files.

## Non-goals
- M2–M6: ticket-flow changes, the pipeline reducer and merge policy, rtk rollout, new language
  images, RAG, release.
- Rust, Python and Go evals or images.
- The Rust RAG sidecar.
- An egress allowlist for inner sandboxes (deferred until after M4).
- Deciding smee versus polling (deferred).
- Auto-merge cap and protected globs (M3).
- Using the reviewer App to post reviews or make merge decisions. M1 only creates and verifies it;
  M3 wires it in.
- Installing the Apps on any repo other than `agentic-dev`.

## Acceptance criteria

### M0 (long-lived branch, not merged to main)
- [ ] `evals/` holds about 5 seeded tickets each for Node/TS and .NET, as small fixture repos. Every
      ticket has a deterministic acceptance test.
- [ ] Bake-off: opencode (32k context) vs Claude Code→Ollama (64k context), each on `qwen3-coder:30b`
      and `devstral-small-2`. It records pass rate, iterations, wall-clock time and duplicate
      commits. There is no limit on runs.
- [ ] Answered:
  - [ ] whether opencode loads `SKILL.md`, and from which path;
  - [ ] whether rtk hooks into each harness;
  - [ ] the response shape of the native-dependencies API
        (`gh api repos/{o}/{r}/issues/{n}/dependencies/blocked_by`).
- [ ] The shape of a Claude Pro usage-limit error is captured from `claudeCode` stdout.
- [ ] A written go/no-go report states the harness and model choice with its evidence.

### M1
- [ ] The reviewer runs in an inner sandbox on the PR branch, read-only. Its env contains only
      `CLAUDE_CODE_OAUTH_TOKEN`: no `GH_TOKEN`, no docker socket, no ssh-agent.
- [ ] Every orchestrator git call runs with hooks disabled.
- [ ] Orchestrator pushes go over HTTPS with an author-App installation token. The App is installed
      on `agentic-dev` only, has no `workflows` permission, and its token is refreshed before the
      1-hour expiry.
- [ ] The orchestrator no longer uses the ssh-agent at all. The maintainer's own interactive pushes
      are unaffected.
- [ ] If minting a token fails, the run stops and waits for the maintainer. It never falls back to
      `GH_TOKEN` or ssh.
- [ ] The author App (issues, PRs, contents) and the reviewer App (PR reviews only) are created and
      installed on `agentic-dev`. `docs/github-token.md` and `scripts/setup-gh-token.sh` document
      and verify both.
- [ ] Claude Code is pinned to a version in the `.sandcastle/docker/Dockerfile*` files. headroom and
      the base images are pinned by digest.
- [ ] Inner sandboxes have CPU, memory and pids limits.
- [ ] ADRs 0030 (reviewer in an inner sandbox), 0031 (App-token push and hook neutralization) and
      0032 (shared-nothing scope and the bind-mount trade-off) are written and indexed.
      `node scripts/check-docs.mjs` passes.
- [ ] `npm test` and `npm run typecheck` pass in `.sandcastle`.
- [ ] All four security checks pass:
  - [ ] the reviewer's `env` and `/var/run` show no `GH_TOKEN`, docker socket or ssh-agent;
  - [ ] a planted `.git/hooks/pre-push` never runs;
  - [ ] an App-token push that touches `.github/workflows` is rejected;
  - [ ] a seeded prompt-injection issue can't merge or leak anything.

## Constraints
- **Precondition:** the maintainer merges Renovate PRs #136–#139 before M1 starts. #139
  (sandcastle 0.14.1) carries the git-hook fix and the resource-limit support.
- M1 is implemented interactively, with each PR reviewed by the maintainer or a Claude Code
  session, not with `afk local`.
- Creating and installing the two GitHub Apps is a manual step that only the maintainer can do.
- Keep the repo conventions:
  - the pure reducer stays the tested seam;
  - adapters return Effects with typed errors;
  - pure builder seams;
  - one ADR per decision;
  - `GLOSSARY.md` vocabulary.
- GitHub is the tracker and the git host.
- Secrets live only in `.sandcastle/orchestrator.env` and `.sandcastle/.env`.
- Host: macOS M4 Max, models run in Ollama on the host via `host.docker.internal`, with
  `NUM_PARALLEL=1`.
