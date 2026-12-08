# Architecture (current state)

The single description of how agentic-dev works **today**. Decisions and their
rationale live in [`docs/adr/`](adr/README.md); this page states the result and links
the ADR behind each point. Terms are defined in [GLOSSARY.md](../GLOSSARY.md); setup and
usage are in the [README](../README.md); the agent operating contract is
[CLAUDE.md](../CLAUDE.md).

## Layers

| Layer | What | Notes |
|-------|------|-------|
| Definition | `/setup-matt-pocock-skills` → `/grill-with-docs` → `/to-spec` → `/to-tickets` (or `/grill-me-with-docs` → `/to-prd` → `/to-issues`) | Produces GitHub issues as vertical slices; GitHub issues are the only durable state (ADR-0005) |
| Driver | Claude Code, **host-driven** (via `/exec` + docker MCP) or **cockpit** (inside the outer devcontainer) | `/exec` is the single shell boundary and detects context via `AGENTIC_IN_CONTAINER` (ADR-0005, ADR-0018) |
| Orchestrator | Effect 4 program in `.sandcastle/src/`, built on sandcastle, run by `afk` / `hitl` → `.sandcastle/run.sh` | Long-lived listener, runs in the outer devcontainer (ADR-0005, ADR-0008, ADR-0028) |
| Agentic sandbox | Disposable inner container per issue (Claude tier or opencode/Ollama tier) | Git-isolated; sibling container via docker-outside-of-docker (ADR-0001, ADR-0019). What it does and doesn't share with the host and other sandboxes: ADR-0032 |

## Overview

```mermaid
flowchart TB
    gh[("GitHub<br/>issues, labels, PRs, CI")]
    claude["Claude API"]

    subgraph host["Host: Docker daemon"]
        subgraph outer["Outer devcontainer (long-lived)"]
            orch["Orchestrator<br/>afk / hitl"]
        end
        subgraph inner["Agentic sandboxes (disposable, one per run)"]
            impl["Implement or fix-up<br/>claude or local tier"]
            rev["Reviewer<br/>no GitHub credentials"]
        end
        ollama["Ollama<br/>(local tier, embeddings)"]
        rag["RAG sidecar + qdrant (opt-in)<br/>--profile rag + AGENTIC_RAG=1"]
    end

    impl -.->|"code search over MCP"| rag
    orch -.->|"health check, reindex"| rag
    rag -.->|"embeddings"| ollama

    orch -->|"gh: issues and PRs (GH_TOKEN)"| gh
    orch -->|"fetch and push (author App token)"| gh
    orch -->|"posts the AI review (reviewer App token)"| gh
    gh -.->|"PR merged, via smee.io (optional)"| orch
    orch -->|"starts through the Docker socket"| impl
    orch -->|"starts with a snapshot of the branch"| rev
    impl -->|"commits on agent/issue-N"| orch
    rev -->|"verdict"| orch
    impl -->|"claude tier"| claude
    rev --> claude
    impl -->|"local tier"| ollama
```

## Outer devcontainer

- **Self-contained per project**: each project holds its own `.devcontainer/`; the container is named per project (`DEVCONTAINER_NAME`) (ADR-0012).
- **Path-matched mount**: the workspace is also bind-mounted at its absolute host path and the orchestrator runs from there, so sandcastle worktrees resolve correctly for sibling containers (ADR-0011).
- **Published image** (`ghcr.io/lsfera/agentic-dev/devcontainer`) bakes the orchestrator, workflow slash commands (upstream skills install as a Claude plugin, ADR-0029); the compose file boots standalone with fallbacks for every variable (ADR-0015, 0016, 0017).
- **Git auth**: the host ssh-agent socket is mounted for the user's own git operations (ADR-0026); the orchestrator's fetches and pushes authenticate with a short-lived token from an **author GitHub App** installed on this repository — not the user's ssh key (ADR-0031). A second, **reviewer** App posts the AI review as a formal `REQUEST_CHANGES` or `APPROVE`; without it, requested changes go out as a plain PR comment. Both Apps can be shared with other listed factory repositories (`docs/github-token.md`).
- **Claude state** persists on the host in `~/.devcontainer-claude/`.

## Inner sandboxes

- **Code crosses the boundary via git**, not bind mounts: each sandbox gets its own checkout and commits to `agent/issue-<N>` (ADR-0001). Today the orchestrator pushes and opens the PR; inner push via read-only SSH remains the design target (ADR-0004).
- **Images**: sandcastle's lean default, published to GHCR (`sandbox`, `sandbox-opencode`, `sandbox-rust`) or built locally from `.sandcastle/docker/` (ADR-0002, ADR-0014). Team conventions are injected as skills via `onSandboxReady` (ADR-0024, ADR-0025); a language whose toolchain the default image lacks has its own Dockerfile (Rust, .NET).
- **Network**: attached to an MTU-corrected network created by the orchestrator (ADR-0013); the DooD socat proxy is bypassed via `resolveDockerHost` (ADR-0019).
- **Lifecycle**: `createSandbox` + `await using`; labelled sandboxes are swept on startup and shutdown (ADR-0008, ADR-0019).
- **Auth and concurrency**: Claude subscription OAuth token via `CLAUDE_CODE_OAUTH_TOKEN`; one implementation runs at a time by default because one seat shapes concurrency (ADR-0003); `AGENTIC_CONCURRENCY` raises that cap. With `AGENTIC_PIPELINE=1`, `AGENTIC_REVIEW_CONCURRENCY` (default 1) caps pipeline steps (review + fix-up) independently — a review in flight never occupies an implementation slot. Git sequences in the orchestrator's one checkout still run one at a time.

## Issue → merge pipeline

The orchestrator's `IssueSource.listReady()` merges body-referenced blockers with **native GitHub blocking edges** (the "blocked by" relationship GitHub tracks natively) and excludes issues that are **parent specs** (issues with sub-issues, i.e. `subIssuesSummary.total > 0`), so only leaf implementation issues reach the queue.

```mermaid
flowchart TD
    ready(["Issue labelled ready-for-agent"]) --> run["Sandbox implements<br/>agent:in-progress"]
    run -->|"error or no commits"| budget{"Retries left?"}
    budget -->|"yes"| ready
    budget -->|"no"| parked["Left unlabelled, with a comment"]
    run -->|"secret found in commits"| human(["ready-for-human"])
    run -->|"commits"| pr["Orchestrator pushes and opens a PR"]

    pr --> mode{"Mode"}
    mode -->|"hitl"| manual["A person reviews and merges"]
    mode -->|"afk"| review["AI review<br/>agent:in-review"]
    review -->|"pass"| auto["Auto-merge once required CI is green"]
    review -->|"changes requested or failure"| manual

    mode -->|"afk with AGENTIC_PIPELINE=1"| ci{"CI result"}
    ci -->|"green"| preview{"AI review"}
    preview -->|"pass"| policy{"Merge policy"}
    policy -->|"allows"| auto
    policy -->|"says wait, with a PR comment"| human
    preview -->|"changes requested"| fix{"Fix-up rounds left? (max 2)"}
    ci -->|"red"| fix
    preview -->|"no usable result"| human
    fix -->|"yes: fix-up pushes to the PR"| ci
    fix -->|"no"| human

    auto --> merged(["PR merged, issue closed"])
    manual --> merged
    merged --> unblock["Unblocked dependents get ready-for-agent"]
    merged -.->|"AGENTIC_RAG=1"| reindex["Refresh base, reindex the RAG sidecar"]
```

1. `ready-for-agent` issue is claimed → label `agent:in-progress` (ADR-0021).
2. Sandbox implements with `/tdd`, commits, and a PR is opened → `agent:in-review`.
3. **`/afk`**: a read-only reviewer sandbox returns `pass` or `changes-requested` (a failure resolves to `changes-requested`). `pass` enables GitHub-native auto-merge, which lands when required CI is green (ADR-0020). **`/hitl`**: no review sandbox; the PR waits for a human merge while the next ready issue is claimed (ADR-0020). With `AGENTIC_PIPELINE=1`, `/afk` instead waits for CI, reviews only a green PR, runs up to two fix-ups and otherwise labels the issue `ready-for-human` (ADR-0034). A merge policy then auto-merges only a PR that is up to date with its base, has at most 300 changed lines and 10 files, touches no protected path, carries no `risk:high` label and fits the daily cap; others wait for a person (ADR-0036). In either `/afk` flow, a configured reviewer App posts the review; a pass is submitted as `APPROVE`, only while the PR is still at the reviewed commit.
4. A `PR merged` webhook (smee.io relay) unblocks dependents; a periodic re-derivation from live GitHub state is the backstop for missed deliveries. The HMAC signature is advisory because smee re-serialises bodies (ADR-0008).
5. Failures re-label the issue `ready-for-agent` up to `maxRetries` (default 2); attempts are persisted as hidden marker comments on the issue, so restarts don't reset the budget. Startup reconciles any leftover `agent:*` labels from a crashed run (ADR-0021). A push or PR creation that fails is retried without a new sandbox; if it still fails, the finished commits are copied to a local `agent/rescue/issue-<N>-<sha>` branch in the orchestrator's checkout, which is never pushed, and a comment names it.

`/afk` also runs a preflight that checks the base branch requires a status check (`preflight.ts`). State transitions are pure functions in `reduce.ts`; the orchestrator (`main.ts`, with helpers in `env.ts`, `infra.ts`, `webhook.ts`, `attempts.ts`) carries out the emitted actions. Adapters (`IssueSource`, `SandboxRunner`, `ReviewerAdapter`) return Effects with typed errors (ADR-0028).

## When the factory stops itself

Two conditions hold back new work without failing it. Both are decided by pure functions
(`circuit-breaker.ts`, `quota.ts`).

```mermaid
flowchart TD
    tick(["Each tick"]) --> red{"afk: main is red and its head<br/>is a factory squash-merge?"}
    red -->|"yes"| revert["Open a revert PR<br/>auto-merge only if it applied cleanly"]
    revert --> pause["Open an issue labelled agent:paused"]
    pause --> held["No new issues claimed<br/>no auto-merge by the merge policy"]
    held -->|"a person closes the issue"| tick

    limit(["A run or review hits a Claude usage limit"]) --> defer["Defer until the stated reset<br/>30 minutes if it cannot be read"]
    defer --> kept["No retry or fix-up round used<br/>nothing handed to a person"]
    kept --> tick
```

- **Circuit breaker** (ADR-0037): the open `agent:paused` issue is the pause record, so it survives restarts; opening one by hand also pauses. Work already in flight finishes.
- **Usage limits** (ADR-0038): implementation, review and fix-up runs are deferred. The deferral is held in memory. Without `AGENTIC_PIPELINE=1`, a deferred review is picked up only after a restart.

## Optional subsystems

- **Code search**: opt-in RAG sidecar (`agentic-rag` + Qdrant) via a compose profile; with `AGENTIC_RAG=1` sandboxes get its MCP tools and it is reindexed after merges (ADR-0035, `docs/contract-rag.md`). `.devcontainer/rag.sh` runs it under a per-repository host name (`AGENTIC_RAG_HOST`) and Compose project, so several repositories can share a Docker host.
- **Context compression**: opt-in headroom proxy via a compose profile (ADR-0023).
- **Local tier**: opencode + host Ollama (`afk local [model]`) (README, ADR-0019).

### Sidecars and networks

Both sidecars are off unless their compose profile is started.

```mermaid
flowchart LR
    subgraph defnet["devcontainer-network"]
        dev["Outer devcontainer<br/>(orchestrator)"]
        headroom["headroom<br/>profile: headroom"]
    end
    subgraph sbnet["agentic-sandbox-net (MTU 1400)"]
        sb["Agentic sandbox"]
    end
    rag["rag (agentic-rag)<br/>profile: rag, alias: rag-&lt;name&gt;-&lt;8hex&gt;<br/>on all three networks"]
    subgraph storenet["rag-store (per Compose project)"]
        qdrant[("qdrant")]
    end
    ollama["Ollama on the host"]

    dev -->|"/health, /reindex"| rag
    sb -->|"MCP: search_code, get_chunk"| rag
    rag --> qdrant
    rag -->|"embeddings"| ollama
    dev -->|"compress the initial prompt"| headroom
    sb -->|"live session, via host.docker.internal:8787"| headroom
```

How a run uses the RAG sidecar when `AGENTIC_RAG=1` ([contract](contract-rag.md)):

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant R as rag sidecar
    participant S as Sandbox
    O->>R: GET /health
    alt contract version 1 and an index for this repository
        O->>S: start, register the rag MCP server, add the prompt hint
        S->>R: search_code, get_chunk
        R-->>S: results from the base branch
    else anything else
        O->>S: start without RAG
    end
    Note over O: later, a PR merges
    O->>O: bring origin/base up to date
    O->>R: POST /reindex (best effort)
```

## Repository layout

```
.devcontainer/   outer image, compose, init.sh, cockpit, afk/hitl launchers
.sandcastle/     src/ (orchestrator + tests), docker/ (inner images), prompts/, run.sh, config   (ADR-0027)
.claude/commands slash commands (baked into the published image)
docs/            this page, PRDs, github-token.md, contract-rag.md, adr/
examples/        copy-pasteable orchestrator configurations
```
