# agentic.dev

A reusable devcontainer and host-driven workflow for running AI coding agents against a project inside Docker isolation. An in-container **orchestrator** spins up multiple disposable **agentic sandboxes**, one per unit of work.

## Language

**Outer devcontainer**:
The long-lived container in which a human and the orchestrator work. It is the orchestrator's home, not where agent work executes.
_Avoid_: "the sandbox" (now ambiguous), host.

**Agentic sandbox**:
A disposable inner container the orchestrator spins up to run a single agent's unit of work, then tears down. Distinct from the outer devcontainer that launched it.
_Avoid_: "the sandbox" (bare), container, worker, inner devcontainer.

**Orchestrator**:
The process running inside the outer devcontainer (sandcastle) that creates agentic sandboxes, runs the agent loop in each, and collects results.
_Avoid_: driver, runner, controller.

**Git-isolated**:
The model by which code crosses the boundary into and out of an agentic sandbox: each sandbox gets its own checkout and the agent commits to a named branch pushed back to the remote. Contrast with bind-mounting a shared worktree.
_Avoid_: branch strategy (implementation term), mounted.

**Host-driven mode**:
Claude Code runs on the host and reaches the outer devcontainer through `/exec` (docker MCP). The default for the dogfood.
_Avoid_: remote mode.

**Cockpit mode**:
Claude Code runs inside the outer devcontainer (`cockpit` command, ADR-0018). `/afk` and `/hitl` detach as background jobs with a log and PID file under `.sandcastle/`.
_Avoid_: in-container mode.

**Tier**:
Which agent powers the implementing sandbox: `claude` (Claude Code, default) or `local` (opencode + host Ollama).
_Avoid_: backend, provider.

**ready-for-agent**:
The GitHub label marking an unblocked issue the orchestrator may claim. Companion lifecycle labels: `agent:in-progress`, `agent:in-review`.
_Avoid_: todo, queued.

**In-flight**:
An issue currently being implemented or reviewed. Authoritative in orchestrator runtime state; mirrored to labels so a restart can recover it (ADR-0021).

**Review gate**:
The reviewer sandbox that must return a `pass` verdict on a PR before `/afk` enables auto-merge (ADR-0020).
_Avoid_: approval (reserved for the `/hitl` human merge gate).

**Vertical slice**:
An issue delivering end-to-end value through all layers, as opposed to a horizontal layer of work. What `/to-issues` produces.

**Pipeline**:
The opt-in `/afk` flow in which a PR is reviewed only after CI is green, and may get fix-up runs (ADR-0034).

**Fix-up run**:
A sandbox run on an existing PR branch to repair red CI or a changes-requested review. At most two per PR.
_Avoid_: retry (that is a fresh attempt at an issue that produced no PR).

**ready-for-human**:
The label marking an issue the orchestrator has handed to a person.

**Author App**:
The GitHub App whose short-lived token the orchestrator fetches and pushes with.

**Reviewer App**:
The GitHub App that posts the AI review on a PR, since the identity that opened the PR cannot review it.

**Merge policy**:
The rules a reviewed, green PR must also meet before the pipeline lets it auto-merge (ADR-0036).

**Paused**:
The state, recorded as an open `agent:paused` issue, in which no new issue is claimed (ADR-0037).
_Avoid_: stopped (the orchestrator keeps running).

**Deferred**:
Work held back by a Claude usage limit until it resets, without counting as a failure (ADR-0038).

**RAG sidecar**:
The opt-in per-repository code index (`agentic-rag`) that sandboxes query over MCP (ADR-0035).
_Avoid_: the index server, search service.
