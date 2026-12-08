# agentic-dev

A reusable devcontainer + agentic workflow. GitHub issues hold the durable state.
See `README.md` for the full picture — this file is the operating contract.

There are two ways to drive the workflow:

| Mode | Where Claude runs | How to start |
|------|------------------|--------------|
| **Host-driven** (default) | On the host; reaches the container via docker MCP | `./up.sh .` then open a host Claude session |
| **Cockpit** | Inside the devcontainer | `docker compose exec -it devcontainer cockpit` |

Both modes use the same slash commands. `/exec` detects the context automatically
(`AGENTIC_IN_CONTAINER` env var, baked into the image) and routes correctly.

## GitHub Apps

`afk` / `hitl` fetch and push with the author GitHub App and refuse to start without it
(`docs/github-token.md`).

## Code and tests

The orchestrator is TypeScript in `.sandcastle/`. Check a change with
`cd .sandcastle && npm run typecheck && npm test` (run `npm install` first in a fresh checkout),
and the docs with `node scripts/check-docs.mjs`.

## Execution environment

- **Use `/exec` for all shell commands**, never the Bash tool directly.
  - **Host mode:** `/exec` routes to `mcp__docker__run_command(service="devcontainer")`.
  - **Cockpit mode:** `/exec` runs the command in the local shell (inside the container).
- The workflow is **headless** — VS Code is never required. (`code.sh` exists only for the human.)
- Each project is **self-contained**: it holds its own `.devcontainer/`, gets a per-project
  container name (`DEVCONTAINER_NAME`), and is discovered natively by `devcontainer up` /
  VS Code *Reopen in Container* (ADR-0012). In host mode, `/exec` targets
  `devcontainer:<DEVCONTAINER_NAME>` (this repo: `agentic-dev`).

## Run commands (host-driven mode)

```
./up.sh .                    # spin up THIS project's sandbox (init.sh runs automatically)
./up.sh <folder>             # any folder holding its own .devcontainer/
./down.sh <folder>           # tear down that sandbox   (./down.sh = all from this repo)
./code.sh <folder>           # optional: attach VS Code to a running sandbox
```

## Cockpit mode (drive from inside the container)

With only the compose file and exported credentials — no host Claude, no docker MCP wiring:

```sh
# Export credentials on the host, then:
docker compose -f .devcontainer/docker-compose.yml exec -it devcontainer cockpit
# → lands in Claude Code inside the container, at the workspace root
```

The workflow slash commands (`/grill-me-with-docs`, `/to-prd`, `/to-issues`, `/afk`, `/hitl`)
are baked into the published image and available immediately (ADR-0017/0018).

### Autonomous cockpit: kick off, monitor, stop

Inside cockpit, `/afk` (and `/hitl`) **detach automatically** — the orchestrator
starts as a background job, freeing the interactive Claude session immediately:

```sh
/afk          # kicks off, prints PID + log path, returns to prompt
```

The orchestrator writes to `.sandcastle/logs/<mode>-<timestamp>.log` and saves
its PID in `.sandcastle/<mode>.pid`. To monitor or stop it:

Each running sandbox reports there as it works (`[#<N> implement] …`, `[#<N> review] …`, and
`still running, no output for <n>m` during silences); the full agent output stays in
`.sandcastle/logs/agent-*.log`.

```sh
# Tail the live log (Ctrl-C to stop tailing; orchestrator keeps running)
tail -f .sandcastle/logs/afk-*.log

# Check the PID
cat .sandcastle/afk.pid

# Stop the orchestrator
kill $(cat .sandcastle/afk.pid) && rm .sandcastle/afk.pid
```

Host-driven `/afk`/`/hitl` (via `/exec`) are unaffected — they run in the
foreground as before.

## Development workflow

**Upstream flow** (using the `mattpocock-skills` plugin, available after `/setup-matt-pocock-skills`):

```
./up.sh .                  →  sandbox up at /workspaces/<project>
/setup-matt-pocock-skills  →  install mattpocock/skills plugin (one-time per container)
/grill-with-docs           →  interview + domain model
/to-spec                   →  structured spec
/to-tickets                →  GitHub issues (vertical slices, label: ready-for-agent)
/afk                       →  autonomous: sandbox + PR per issue, auto-merge after AI review and CI
/hitl                      →  reviewed: sandbox + PR per issue, you merge each PR
./down.sh <folder>         →  tear down when done
```

**Alternative flow** (sandcastle-coupled commands, always available):

```
./up.sh .             →  sandbox up at /workspaces/<project>
/grill-me-with-docs   →  interview + docs/grill-output.md
/to-prd               →  docs/prd.md
/to-issues            →  GitHub issues (vertical slices, label: ready-for-agent)
/afk                  →  autonomous: sandbox + PR per issue, auto-merge after AI review and CI
/hitl                 →  reviewed: sandbox + PR per issue, you merge each PR
./down.sh <folder>    →  tear down when done
```

Inside the devcontainer the image bakes in `afk` / `hitl` shell commands (thin
launchers over `.sandcastle/run.sh`) — run `afk [tier] [model] [flags]` or
`hitl …` from anywhere in a project. They resolve the project root and set
`LOCAL_WORKSPACE_FOLDER` from `.devcontainer/.env` so the run honours the
path-matched mount (ADR-0011) regardless of cwd. `afk --dry-run` prints the
resolved env without launching.

The **published** image additionally bakes the workflow slash commands → `~/.claude/commands`
and installs the upstream engineering-discipline skills as the `mattpocock-skills@claude-plugins-official` Claude Code plugin (ADR-0029), and
`.devcontainer/docker-compose.yml` boots standalone without `init.sh` (every var has a
fallback). This is what cockpit mode depends on.

### Issue lifecycle

- `to-issues` (and `to-tickets`) create issues as vertical slices and apply `ready-for-agent` to unblocked ones.
- `afk`/`hitl` pick up only `ready-for-agent` issues that are **not** parent specs (issues with sub-issues are excluded — only leaf implementation issues enter the queue). Both body-referenced and native GitHub blocking edges are honoured.
- After each close, dependents are checked and labelled if now unblocked.
- GitHub issues are the durable state — nothing is stored locally.

#### Labels

| Label | Meaning |
|-------|---------|
| `ready-for-agent` | Issue is unblocked and waiting to be claimed by the orchestrator |
| `agent:in-progress` | A sandbox is actively implementing this issue |
| `agent:in-review` | The AI reviewer is running on the open PR (afk mode only) |
| `ready-for-human` | The orchestrator handed the issue to a person (blocked push, token failure, the pipeline gave up, or the merge policy said wait) |
| `agent:paused` | Circuit breaker fired: main CI went red after a factory merge. Close the issue to unpause (ADR-0037) |

`agent:in-progress` and `agent:in-review` are **durable mirrors** of the orchestrator's in-flight state (ADR-0021). They are written at each transition and read at startup to recover work left mid-flight by a crashed predecessor (`State.inFlight` remains the authoritative runtime source of truth — the labels are only read once, at boot). The orchestrator creates both labels idempotently on startup.

### Sandbox retry semantics (#76)

When a sandbox fails (throws or produces no commits) the orchestrator automatically
re-labels the issue `ready-for-agent` so the next tick picks it up again, up to
`Policy.maxRetries` times per run (default **2**). After the cap the issue is left
unlabelled and a comment explains the exhaustion — never an infinite retry loop.

**Cross-run persistence:** each failed attempt posts a hidden `<!-- agentic:attempt-failed -->`
comment on the issue, and exhaustion posts `<!-- agentic:retries-exhausted -->`. On first sight of
an issue in a run the orchestrator counts attempt markers after the last exhaustion marker, so a
restart cannot grant a fresh budget. Re-labelling an exhausted issue `ready-for-agent` starts a new
budget (the exhaustion marker resets the count). If the comments can't be read the count falls back
to 0 (fail-open).

### Implementation approach

Each implementing agent runs inside its own sandbox, is asked to work test-first, stays scoped
to its issue's files and adds no dependencies of its own. It commits to `agent/issue-<N>` and
never pushes: the orchestrator pushes the branch and opens the PR.

## Permissions

**Host-driven mode:** add `mcp__docker__run_command` to the `allow` list in
`.claude/settings.local.json` so `/exec` never prompts:

```json
{
  "permissions": {
    "allow": ["mcp__docker__run_command"]
  }
}
```

**Cockpit mode:** the published image bakes a global `~/.claude/settings.json` that
pre-allows `gh`, `git`, `afk`, and `hitl` (installed by `claude-persist-setup`). A
workspace `.claude/settings.local.json` overrides it as usual.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `lsfera/agentic-dev`, accessed via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`); `ready-for-agent` doubles as the orchestrator pickup label. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
