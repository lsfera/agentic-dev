# Shared-nothing scope: what sandboxes do and don't share

**Status:** Accepted. Closes the M1 requirement to record the bind-mount trade-off (AC-22,
#152). Builds on ADR-0001 (disposable sandboxes), ADR-0011 (path-matched mount), ADR-0030
(reviewer), ADR-0031 (git hardening, secret scan, App token).

The factory's design goal is that agents work in disposable containers and coordinate only
through git and GitHub. That is true of the containers. It is not true of the host project
directory, because sandcastle runs each agent in a **bind-mounted git worktree**. This ADR
states exactly what is and isn't shared, so the claim "shared-nothing" isn't read more broadly
than it holds.

## What a sandbox gets

Each agent sandbox (one per issue; one at a time by default) is a fresh container started
from a pinned image (#150) with CPU, memory and pid caps (#151). It mounts:

- its own worktree, `.sandcastle/worktrees/agent-issue-<N>`, read-write;
- the host repository's **`.git` directory, read-write** (sandcastle mounts the common git dir
  so `git` works inside the worktree).

It does not mount the repository root, so the files outside the worktree are not visible to it
by construction: `.sandcastle/orchestrator.env`, `.sandcastle/.env`, the App private key,
other worktrees' files, and the rest of the host. Its environment holds what
`.sandcastle/.env` lists (today only `CLAUDE_CODE_OAUTH_TOKEN`, which the agent needs), so
keep anything else out of that file: the sandbox gets no `GH_TOKEN`, no ssh-agent socket, no
Docker socket and no App key. Code leaves a sandbox only as commits on
`agent/issue-<N>`, which the orchestrator pushes.

## What is shared (the accepted trade-off)

1. **The host `.git`.** Objects, refs, config and hooks are one store for the orchestrator and
   every sandbox. A sandbox can write all of them: move or delete other branches, add tags,
   plant hooks, edit `.git/config`. Sandcastle 0.14.2 stops a worktree sandbox modifying
   *other worktrees'* git admin files, but not the shared refs, config and hooks.
2. **Concurrent sandboxes** (`AGENTIC_CONCURRENCY` > 1) therefore share that store and can
   interfere with each other's refs. The default is 1 (serial); raising it accepts this.
3. **One Docker network.** Sandboxes sit on `agentic-sandbox-net` (ADR-0013), so concurrent
   sandboxes can reach each other over the network, and egress to the internet is open.
4. **One model credential.** Every sandbox holds the same OAuth token.
5. **Cross-run memory** (ADR-0022): entries one run writes to the memory issue are read by
   later runs.

We accept these because the alternative, a full clone per sandbox with commits carried back as
patches or bundles, means leaving sandcastle's worktree model and its commit collection. The
reviewer already works this way (ADR-0030: a throwaway clone mounted read-only); doing the same
for agents is the way to remove item 1 if it stops being tolerable.

## How M1 limits the damage

The risk in the shared `.git` is that a hostile agent turns it into code execution in the
orchestrator, or into something published. Each path is closed separately:

| Path | Control |
|------|---------|
| Hooks and config commands run by the orchestrator's git (`core.hooksPath`, `core.sshCommand`, `core.fsmonitor`, `credential.helper`, pager, editor, `diff.external`) | Every orchestrator git call is pinned (ADR-0031, #147, #173). |
| Redirecting fetch/push (`remote.origin.url`, `pushurl`, `url.*.insteadOf`, `http.*`) | Fetch/push use a trusted URL fixed at startup with explicit refspecs, and are refused if the repo config carries rewrites or `http.*` (ADR-0031). |
| A poisoned local ref reaching `main` | Pushes are `agent/issue-<N>` only, via explicit refspec. On GitHub, `main` then changes only through a PR; ADR-0020's preflight warns (or refuses, with `AGENTIC_REQUIRE_BRANCH_PROTECTION=1`) when the base branch has no required checks. |
| Stolen push credentials | None in the sandbox. The orchestrator pushes with a one-hour App token limited to the repository it works on, with no `workflows` permission (ADR-0031, #149), so a leaked token can't push to other repos or change CI. The App private key reaches every repository the App is installed on: one, unless the Apps are shared between factory repositories (docs/github-token.md). |
| Secrets published | Branch, memory entries and review text are scanned before they leave (ADR-0031, #183). |
| The reviewer reaching the host repo | It reads a read-only snapshot, not the host `.git` (ADR-0030, #172). |
| Resource exhaustion | CPU, memory and pids caps per sandbox (#151). |
| Supply chain of the sandbox itself | Images and Claude Code pinned by digest/version (#150). |

## Residual risk

- **The agent's own token can still be exfiltrated over the open network.** The scan stops it
  being committed or posted, not sent elsewhere. An egress allowlist is deferred until after M4.
- **A sandbox can corrupt the local `.git`** (refs, objects). The orchestrator resets the base
  branch and deletes the stale `agent/issue-<N>` before each run, but a corrupted store needs
  a human; nothing here makes that cheap to detect.
- **Concurrency > 1** weakens isolation as above.

## Revisit when

Any of these makes the shared `.git` the next thing to fix: running sandboxes concurrently by
default, running the factory on repositories you don't fully control, or an incident involving
a sandbox-written ref or config.
