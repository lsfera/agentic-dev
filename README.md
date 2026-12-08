# agentic-dev

A reusable devcontainer + agentic workflow you drop into **your own project**. The
devcontainer image is published to GHCR and booted by a single self-contained
`docker-compose.yml` — no clone, no local build, no `init.sh`. Claude drives the
feature lifecycle from requirements to implementation; all shell execution is isolated
in a Docker sandbox, and GitHub issues hold the durable state.

## TL;DR

Download [`.devcontainer/docker-compose.yml`](.devcontainer/docker-compose.yml) into your
project (it points at the published image), set your GitHub + Claude credentials, then run the
commands below. Before `/afk` or `/hitl` can push anything you also need the author
[GitHub App](docs/github-token.md#the-two-github-apps) installed on your repository.


```bash
mkdir -p .devcontainer
curl -fsSL -o .devcontainer/docker-compose.yml \
  https://raw.githubusercontent.com/lsfera/agentic-dev/main/.devcontainer/docker-compose.yml
# or: wget -O .devcontainer/docker-compose.yml \
#       https://raw.githubusercontent.com/lsfera/agentic-dev/main/.devcontainer/docker-compose.yml

docker compose -f .devcontainer/docker-compose.yml up -d   # standalone — no .env, no init.sh
#  optional code search (RAG): needs Ollama with bge-m3, and AGENTIC_RAG=1 in .sandcastle/orchestrator.env.
#  Pick a name no other repository on this Docker host uses, and put the first line in .devcontainer/.env too:
#  echo AGENTIC_RAG_HOST=rag-myrepo >> .devcontainer/.env
#  AGENTIC_REPO=owner/name docker compose -p rag-myrepo -f .devcontainer/docker-compose.yml --profile rag up -d qdrant rag
#  …drive the workflow with Claude (cockpit, no host setup):
docker compose -f .devcontainer/docker-compose.yml exec -it devcontainer cockpit
#  then: /setup-matt-pocock-skills → /grill-with-docs → /to-spec → /to-tickets → /afk | /hitl …
#  (or: /grill-me-with-docs → /to-prd → /to-issues → /afk | /hitl …)
docker compose -f .devcontainer/docker-compose.yml down
```

Every variable in the compose file carries a fallback (`${PWD}`, `${HOME}/.devcontainer-claude`, …), so a
bare `docker compose up` works with no generated `.env`. Grab a ready-made setup from
[`examples/`](examples/), or see [Outer orchestrator image](#outer-orchestrator-image)
to pin a release instead of `:latest`.

> **Developing agentic-dev itself** (the dogfood) uses `./up.sh .` instead — it adds
> per-project container naming via `init.sh`. See
> [Local development & dogfood](#local-development--dogfood).

You do **not** need VS Code — the workflow is headless (see [Do I need VS Code?](#do-i-need-vs-code)).

Don't want to build the images locally? Pull the prebuilt ones from GHCR instead — see [Inner sandbox images](#inner-sandbox-images) and the ready-made setups in [`examples/`](examples/).

## How it fits together

```mermaid
flowchart LR
    you["You + Claude Code"]
    subgraph docker["Docker"]
        dev["Outer devcontainer<br/>your project at /workspaces/&lt;project&gt;<br/>orchestrator"]
        sb["Agentic sandboxes<br/>one per issue"]
    end
    gh[("GitHub issues and PRs<br/>the durable state")]
    rag["RAG sidecar (opt-in)<br/>--profile rag + AGENTIC_RAG=1"]

    sb -.->|"code search over MCP"| rag
    dev -.->|"health check, reindex"| rag
    you -->|"host-driven: /exec via docker MCP"| dev
    you -->|"cockpit: Claude Code inside the container"| dev
    you -->|"define work as issues"| gh
    dev -->|"/afk, /hitl"| sb
    dev <--> gh
```

[docs/architecture.md](docs/architecture.md) has the detailed diagrams.

There are two ways to drive the workflow; both use the same slash commands, and `/exec` detects the context automatically (`AGENTIC_IN_CONTAINER`):

| Mode | Where Claude runs | How to start |
|------|-------------------|--------------|
| **Host-driven** (default for the dogfood) | On the host; reaches the container via `/exec` → `mcp__docker__run_command(service="devcontainer")`, a thin `docker compose exec` wrapper | `./up.sh .`, then open a host Claude session |
| **Cockpit** (needs no host Claude or docker MCP) | Inside the devcontainer | `docker compose -f .devcontainer/docker-compose.yml exec -it devcontainer cockpit` — see [Cockpit mode](#cockpit-mode) |

- **GitHub issues are the durable state.** The container is disposable; progress lives in issues, not in local files.
- **The image bakes the workflow in.** The published devcontainer installs the slash commands → `~/.claude/commands` and engineering-discipline skills plugin ([ADR-0017](docs/adr/0017-bake-workflow-commands-and-upstream-skills.md)). This is what cockpit mode relies on; host-driven mode uses the workspace `.claude/commands` and needs the docker MCP wiring (see [Sandbox wiring](#sandbox-wiring)).
- **Terminology** (see [GLOSSARY.md](GLOSSARY.md)): the *outer devcontainer* is where you and the orchestrator work; an *agentic sandbox* is a disposable inner container per unit of work. Below, "sandbox" without qualification means the outer devcontainer when talking about `/exec`/`up.sh`, and the inner container under [Inner sandbox images](#inner-sandbox-images).

## Cockpit mode

Drive everything from inside the container with only the compose file and exported credentials:

```bash
docker compose -f .devcontainer/docker-compose.yml exec -it devcontainer cockpit
# → Claude Code inside the container, at the workspace root (ADR-0018)
```

Inside cockpit, `/afk` and `/hitl` **detach automatically**: the orchestrator starts as a background job, prints its PID and log path, and returns the prompt.

```bash
tail -f .sandcastle/logs/afk-*.log          # follow the live log (Ctrl-C stops tailing only)
cat .sandcastle/afk.pid                     # PID
kill $(cat .sandcastle/afk.pid) && rm .sandcastle/afk.pid   # stop it
```

The published image bakes a global `~/.claude/settings.json` that pre-allows `gh`, `git`, `afk` and `hitl`; a workspace `.claude/settings.local.json` overrides it. Host-driven `/afk`/`/hitl` (via `/exec`) are unaffected and run in the foreground.

## Local development & dogfood

The `up.sh` / `down.sh` / `code.sh` helpers and `init.sh` are for **developing
agentic-dev itself** and the per-project-subfolder model — they're not needed to *use*
the published image, where the [standalone compose file](#tldr) is the whole story.
`up.sh` adds one thing the bare `docker compose up` doesn't: per-project container
naming (`DEVCONTAINER_NAME`) derived by `init.sh`, so several projects under this repo
can run side by side without colliding.

| Command | What it does |
|---------|--------------|
| `./up.sh <folder>` | Spin up `<folder>`'s sandbox (the folder must hold its own `.devcontainer/`), bound at `/workspaces/<folder>` in a per-project container. Re-runs `init.sh` automatically; rebuilds the container (image layers stay cached). `./up.sh .` brings up this repo. |
| `./down.sh <folder>` | Tear down the sandbox for `<folder>`. |
| `./down.sh` | Tear down **all** sandboxes started from this repo (safe — scoped by label, never touches other projects). |
| `./code.sh <folder>` | *Optional.* Open VS Code attached to the running sandbox, at `/workspaces/<folder>`. |
| `docker exec -it $(docker ps -q --filter label=devcontainer.local_folder=$PWD/<folder>) bash` | *Optional.* Drop into a shell in the running sandbox without VS Code. |

`up.sh` is a thin wrapper; the raw equivalent is:

```bash
devcontainer up \
  --workspace-folder "$(pwd)" \
  --remove-existing-container
```

No `--config` is needed: the project root holds its own `.devcontainer/`, so the devcontainer CLI (and VS Code *Reopen in Container*) auto-discovers it. The `initializeCommand` runs the in-project `.devcontainer/init.sh`, which derives a per-project container name (`DEVCONTAINER_NAME`, e.g. `agentic-dev`) and writes `.devcontainer/.env`. This replaces the previous shared-`.devcontainer`/`AGENTIC_DC_INIT` model (see [ADR-0012](docs/adr/0012-self-contained-per-project-devcontainer.md)).

## Do I need VS Code?

**No.** The agentic workflow is headless: Claude reaches the container from the host via the docker MCP sandbox (`/exec`), so the loop runs with nothing but the container up. There are two ways to *be inside* the container, both optional and only for when **you** want to look or edit interactively:

| You want to… | Do this |
|--------------|---------|
| Run the agentic workflow | Just boot the sandbox (`docker compose … up -d`, or `./up.sh <folder>` for the dogfood) — no editor needed |
| Edit/inspect in VS Code | `./code.sh <folder>` (attaches at the right workspace folder), **or** in VS Code: *Dev Containers: Attach to Running Container* → pick the container → *File ▸ Open Folder ▸ `/workspaces/<folder>`* |
| Just a shell | `docker exec -it <container> bash` (see table above) |

Attaching VS Code to an already-running container is fine and does not disturb the workflow — it's the same container, just with an editor pointed at it.

## The workflow

End to end, from a clean checkout to merged work:

1. **One-time setup** *(host-driven mode only — cockpit mode needs none of this)*
   - Add `mcp__docker__run_command` to the `allow` list in `.claude/settings.local.json` (see [Permissions](#permissions)).
   - Make sure the docker MCP server targets your project's compose project (see [Sandbox wiring](#sandbox-wiring)).
2. **Boot the sandbox** in your project: `docker compose -f .devcontainer/docker-compose.yml up -d`. *(Developing this repo? Use `./up.sh <folder>` — see [Local development & dogfood](#local-development--dogfood).)*
3. **Define your work** using one of these flows:

   **Upstream flow** (recommended — uses the `mattpocock-skills` plugin):
   - **`/setup-matt-pocock-skills`** — installs the [mattpocock/skills](https://github.com/mattpocock/skills) plugin (one-time per container; baked into the published image, so this is a no-op there).
   - **`/grill-with-docs`** — Claude interviews you and reads any docs you point at.
   - **`/to-spec`** — turns the interview into a structured spec.
   - **`/to-tickets`** — breaks the spec into **vertical slices** as GitHub issues. Unblocked issues get `ready-for-agent`.

   **Alternative flow** (sandcastle-coupled commands, always available):
   - **`/grill-me-with-docs`** — interview, producing `docs/grill-output.md`.
   - **`/to-prd`** — structured `docs/prd.md`.
   - **`/to-issues`** — GitHub issues from the PRD, `ready-for-agent` on unblocked ones.

4. **Implement** — pick one:
   - **`/afk`** — autonomous: the orchestrator runs one sandbox per `ready-for-agent` issue and opens a PR for each. A PR that passes the AI review is set to auto-merge. No interruptions.
   - **`/hitl`** — same sandboxes and PRs, but you merge each PR yourself. It does not wait between issues: while PRs are open it goes on to the next ready one.
5. **Review & merge** the PRs that are waiting for you. An issue closes when its PR merges, and its dependents then become ready.
6. **Tear down** when finished: `docker compose -f .devcontainer/docker-compose.yml down` (or `./down.sh <folder>`).

Each implementing agent works inside its own sandbox: it gets the issue body, is told to touch only that issue's files and add no dependencies of its own, and commits to `agent/issue-<N>`. It never pushes; the orchestrator pushes the branch and opens the PR. Both modes need the author [GitHub App](docs/github-token.md#the-two-github-apps) and refuse to start without it.

## Slash commands

**Upstream flow** (from the `mattpocock-skills` plugin — install once with `/setup-matt-pocock-skills`):

| Command | Phase | Output |
|---------|-------|--------|
| `/setup-matt-pocock-skills` | Install the upstream skills plugin | plugin installed in `~/.claude` |
| `/grill-with-docs` | Interview — ask questions, read provided docs | domain model + notes |
| `/to-spec` | Structure the requirements | spec document |
| `/to-tickets` | Break spec into vertical slices | GitHub issues (label: `ready-for-agent`) |

**Sandcastle-coupled commands** (always available):

| Command | Phase | Output |
|---------|-------|--------|
| `/grill-me-with-docs` | Interview — ask questions, read provided docs | `docs/grill-output.md` |
| `/to-prd` | Structure the requirements | `docs/prd.md` |
| `/to-issues` | Break PRD into vertical slices | GitHub issues (label: `ready-for-agent`) |
| `/afk` | Autonomous implementation — one sandbox per issue, no interruptions | PRs, auto-merged after the AI review and CI |
| `/hitl` | Reviewed implementation — you merge each PR | open PRs |

Supporting commands:

| Command | Purpose |
|---------|---------|
| `/exec <cmd>` | Run a shell command in the Docker sandbox (`mcp__docker__run_command(service="devcontainer")`). The **only** place that MCP tool is named — every other command routes through it. |
| `/tdd` | Red → green → refactor loop for each acceptance criterion. Used by the implementation agents (also baked as a model-invoked `tdd` skill, ADR-0017). |

### Issue lifecycle

- `/to-issues` (and `/to-tickets`) create issues as **vertical slices** (end-to-end value, not layers) and apply `ready-for-agent` only to issues with no blockers.
- `/afk` and `/hitl` pick up **only** `ready-for-agent` issues that are **not** parent specs (issues that have sub-issues are excluded — only leaf implementation issues enter the queue). Both body-referenced blockers and **native GitHub blocking edges** are honoured.
- After an issue closes, its dependents are re-checked; if all their blockers are now closed, they get `ready-for-agent`.
- **GitHub is the durable state** — nothing is stored in `/tmp` or local files that would be lost on container restart.

| Label | Meaning |
|-------|---------|
| `ready-for-agent` | Unblocked; waiting to be claimed by the orchestrator |
| `agent:in-progress` | A sandbox is actively implementing this issue |
| `agent:in-review` | The AI reviewer is running on the open PR (`/afk` only) |
| `ready-for-human` | The orchestrator has handed the issue to you: a push was blocked, a token could not be minted, the pipeline gave up ([ADR-0034](docs/adr/0034-ci-gated-review-and-fix-up-rounds.md)), or the merge policy left the PR for you ([ADR-0036](docs/adr/0036-merge-policy-gates-auto-merge.md)) |
| `agent:paused` | The factory is paused while an issue with this label is open; close it to resume ([ADR-0037](docs/adr/0037-circuit-breaker-revert-and-pause.md)) |

`agent:in-progress` / `agent:in-review` mirror the orchestrator's in-flight state and are read once at startup to recover work left mid-flight by a crashed run ([ADR-0021](docs/adr/0021-durable-agent-lifecycle-labels.md)); the orchestrator creates them idempotently.

**Retries.** If a sandbox throws or produces no commits, the issue is re-labelled `ready-for-agent` and retried up to `Policy.maxRetries` times per run (default 2); after that it is left unlabelled with an explanatory comment. Attempts are persisted on the issue as hidden marker comments, so a restart cannot reset the budget; re-labelling an exhausted issue `ready-for-agent` starts a fresh one.

### Orchestrator behaviour (`/afk`)

- **Review gate** ([ADR-0020](docs/adr/0020-review-gate-before-auto-merge.md)): after the implementing sandbox opens a PR, a reviewer sandbox checks the diff against the issue's acceptance criteria. Only a `pass` verdict proceeds; `changes-requested` parks the PR for a human.
- **Auto-merge** ([ADR-0020](docs/adr/0020-review-gate-before-auto-merge.md)): on `pass`, GitHub-native auto-merge merges the PR once CI is green. CI must be meaningful and required — at startup `/afk` checks that the base branch requires a status check (branch protection or a ruleset) and warns if not; set `AGENTIC_REQUIRE_BRANCH_PROTECTION=1` to refuse to start instead (`AGENTIC_SKIP_PROTECTION_CHECK=1` disables the check). `/hitl` keeps a human merge gate instead ([ADR-0020](docs/adr/0020-review-gate-before-auto-merge.md)).
- **Event-driven** ([ADR-0008](docs/adr/0008-event-driven-orchestration-via-smee.md)): with `SMEE_URL` set, a persistent listener reacts to `PR merged` webhooks relayed via smee.io (`WEBHOOK_SECRET` verifies their signature). The orchestrator also periodically re-derives the ready-set from live GitHub state as a backstop. Webhook signatures are advisory by default (the secret channel URL is the trust boundary); set `WEBHOOK_SIGNATURE_STRICT=1` to drop any delivery without a verified HMAC — the backstop poll recovers genuine merges that strict mode drops.
- **CI-gated pipeline** ([ADR-0034](docs/adr/0034-ci-gated-review-and-fix-up-rounds.md), opt-in with `AGENTIC_PIPELINE=1`): review only after CI is green, with up to two fix-up runs per PR before the issue is handed to you. A merge policy ([ADR-0036](docs/adr/0036-merge-policy-gates-auto-merge.md)) then auto-merges only small, unprotected, low-risk PRs under a daily cap (`AGENTIC_DAILY_MERGE_CAP`, default 5); the rest wait for you.
- **Reviews** are posted by the [reviewer GitHub App](docs/github-token.md#the-two-github-apps) when it is configured: requested changes as a formal review, and a pass as `APPROVE` of the reviewed commit. Without it, requested changes are a plain PR comment and a pass posts nothing. Whether that approval counts towards your repository's required approvals has not been checked.
- **Circuit breaker** ([ADR-0037](docs/adr/0037-circuit-breaker-revert-and-pause.md)): if the base branch goes red right after a factory merge, `/afk` opens a revert PR and an `agent:paused` issue, and claims nothing new until you close it.
- **Claude usage limits** ([ADR-0038](docs/adr/0038-quota-classifier-defers-work.md)): a limited run, review or fix-up waits for the reset instead of using up a retry or being handed to you.
- **Concurrency**: one implementation at a time by default; `AGENTIC_CONCURRENCY` (or `--concurrency <n>`) sets that cap. With `AGENTIC_PIPELINE=1`, `AGENTIC_REVIEW_CONCURRENCY` (default 1) sets an independent cap for pipeline steps (review + any fix-up it triggers); a review in flight never blocks an implementation slot and vice versa.
- **Per-language skills** ([ADR-0025](docs/adr/0025-per-language-skills-via-onsandboxready.md)): toolchain comes from a per-language inner image (`.sandcastle/docker/Dockerfile.dotnet`), and team conventions are injected as Claude skills by pointing `SANDCASTLE_SKILLS_DIR` at a repo-relative directory of `SKILL.md` folders — copied into each inner sandbox's `~/.claude/skills`, no image rebuild (see [`examples/dotnet-project`](examples/dotnet-project/)).
- **Implementation** is built on Effect 4 ([ADR-0028](docs/adr/0028-effect-4-orchestrator.md)); sources are in `.sandcastle/src/`, with prompts in `.sandcastle/prompts/` and inner-image Dockerfiles in `.sandcastle/docker/` ([ADR-0027](docs/adr/0027-sandcastle-directory-layout.md)).

## Devcontainer internals

| File | Role |
|------|------|
| `up.sh` | Thin `devcontainer up` wrapper for a self-contained project (`./up.sh .`). |
| `down.sh` | Tear down sandboxes from this repo, scoped by label (`./down.sh [folder]`). |
| `code.sh` | Optional: attach VS Code to a running sandbox at its workspace folder. |
| `.devcontainer/init.sh` | Host `initializeCommand`: derives the per-project `DEVCONTAINER_NAME`, writes `.devcontainer/.env` and pre-creates the persist dir. Optional — the compose fallbacks cover a bare `docker compose up`. `--dry-run` prints the resolved names without side effects. |
| `.devcontainer/Dockerfile` | Ubuntu 26.04 devcontainer base; bakes in `claude-persist-setup` and the `afk`/`hitl` launchers. When built for publishing (`BAKE_ORCHESTRATOR=1`) it also bakes the orchestrator source + workflow commands (ADR-0016/0017). |
| `.devcontainer/docker-compose.yml` | Service `devcontainer` — the sandbox target, `container_name: ${DEVCONTAINER_NAME}`. Mounts workspace (`consistency: cached`), host ssh-agent socket (ADR-0026), Claude persist dir, Docker socket. Every var has a fallback, so it boots standalone without `init.sh`. |
| `.devcontainer/devcontainer.json` | `claude-code` + `docker-outside-of-docker` features; in-project `initializeCommand` → `init.sh`; `postCreateCommand` → `claude-persist-setup`. |
| `.devcontainer/cockpit` | Launches Claude Code at the workspace root for [cockpit mode](#cockpit-mode) (ADR-0018). |
| `.devcontainer/cockpit-settings.json` | Global `~/.claude/settings.json` baked into the image (pre-allows `gh`, `git`, `afk`, `hitl`). |
| `.devcontainer/afk` | Baked as `afk` (and `hitl` symlink): resolves the project root and launches `.sandcastle/run.sh`. |
| `.devcontainer/devcontainer.build.json` | Build-only, dockerfile-based config used by CI to publish the multi-arch outer image (ADR-0015); must mirror `devcontainer.json`'s Dockerfile + features. |
| `.devcontainer/claude-persist-setup` | Symlinks `~/.claude.json` + `~/.claude/` into the persist mount; installs the baked workflow commands → `~/.claude/commands` and installs the upstream skills plugin (ADR-0029). |

### Sandbox

`mcp__docker__run_command(service="devcontainer")` is a plain `docker compose exec` wrapper — no AI model, it just runs a command in the running `devcontainer` service. Claude reaches it through `/exec`. This works from the **host**, so the sandbox itself does not require Docker installed inside the container.

Docker *inside* the container (for `docker build`, testcontainers, etc. invoked by the workflow) is provided separately by the `docker-outside-of-docker` feature, which installs the CLI and shares the host socket. Socket permissions for the non-root `vscode` user are fixed by the feature at startup — no `group_add`/`DOCKER_GID` needed.

### Sandbox wiring

For `/exec` to land in *this* repo's container, the docker MCP server must run `docker compose exec` against this project (service `devcontainer`). After `./up.sh <folder>`, sanity-check with `/exec whoami` → expect `vscode`. If it can't find the service, point the MCP server's compose context at `.devcontainer/docker-compose.yml`.

### Claude persistence

Config, MCP registrations, and memory persist on the host at `~/.devcontainer-claude/`, surviving container rebuilds. `.env` reflects the **last** folder spun up (`init.sh` upserts the workspace paths on each `up.sh`).

## Inner sandbox images

Each implementation runs in a disposable inner container. There is one image per tier:
the default **claude** image (`SANDCASTLE_IMAGE`, default `sandcastle:local`) and the
**local/Ollama** image (`SANDCASTLE_OPENCODE_IMAGE`, default `sandcastle-opencode:local`).
For other target languages the claude tier has variants: `Dockerfile.rust` (published as
`sandbox-rust`) and `Dockerfile.dotnet` (build it yourself). You can either pull prebuilt
images or build them locally.

**Pull prebuilt (no build step).** CI publishes `sandbox`, `sandbox-opencode`
and `sandbox-rust`, multi-arch (amd64 + arm64), to GHCR (ADR-0014). Point a project at them with env vars — the
orchestrator already honours these overrides, so nothing else changes:

```bash
export SANDCASTLE_IMAGE=ghcr.io/lsfera/agentic-dev/sandbox:latest
export SANDCASTLE_OPENCODE_IMAGE=ghcr.io/lsfera/agentic-dev/sandbox-opencode:latest
```

Set these in `.sandcastle/orchestrator.env` to make them stick. `:latest` tracks
the newest publish. The images are built by `.github/workflows/publish-images.yml`
on version tags (`v*`), on `main`, and via manual dispatch; each release also
publishes a matching `:X.Y.Z` image tag (the image tag drops the release's `v`,
per Docker convention). To pin a release instead of floating `:latest`, resolve
the current tag:

```bash
curl -s https://api.github.com/repos/lsfera/agentic-dev/releases | jq -r '.[0].tag_name | ltrimstr("v")'
# → e.g. 0.2.0 ; then use ...sandbox:0.2.0
```

The orchestrator's `GH_TOKEN` (required permissions, `scripts/setup-gh-token.sh` to create and
verify it): [docs/github-token.md](docs/github-token.md).

> **Package visibility.** The published packages (`sandbox`, `sandbox-opencode`,
> `sandbox-rust` and `devcontainer`) must be **public** to pull anonymously. If they're private,
> run `docker login ghcr.io` on the host first (with a token that has
> `read:packages`), or make them public in the repo's *Packages* settings.

**Build locally (the default).** The defaults stay `sandcastle:local` /
`sandcastle-opencode:local` so source-of-truth and offline dev don't depend on a
pull. Build them from the `.sandcastle` context:

```bash
docker build -f .sandcastle/docker/Dockerfile          -t sandcastle:local          .sandcastle
docker build -f .sandcastle/docker/Dockerfile.opencode -t sandcastle-opencode:local .sandcastle
docker build -f .sandcastle/docker/Dockerfile.rust     -t sandcastle-rust:local     .sandcastle   # Rust target projects
```

A project that needs an **owned** image (so the #40 orphan sweep won't let another
project reap its sandboxes) builds with `--build-arg AGENTIC_PROJECT=<name>`; the
published GHCR images are unowned/legacy.

## Outer orchestrator image

The **outer** image — the devcontainer the orchestrator runs in — is also
published to GHCR, multi-arch, as `ghcr.io/lsfera/agentic-dev/devcontainer`
(ADR-0015), so adopters can skip the local devcontainer build (~2.3 GB, four
features). It is a *devcontainer* (base + features + Dockerfile), so it is built
with the devcontainer CLI, not a plain `docker build`; the workflow is
`.github/workflows/publish-devcontainer.yml`.

The published image also **bakes the orchestrator source** into
`/opt/agentic-orchestrator` (ADR-0016), so an adopter using it doesn't need to
vendor `.sandcastle/src/` at all — keep only your **config** in `.sandcastle/`
(`orchestrator.env`, `.env`, `opencode.json`) and run `afk`/`hitl`. The launchers
prefer a workspace `.sandcastle/` when it carries the source (so this repo and any
vendoring project still run their own copy) and fall back to the baked one
otherwise; deps install into `/opt` on first use. Override the baked location with
`AGENTIC_ORCHESTRATOR_HOME`.

It also bakes the **workflow itself** ([ADR-0017](docs/adr/0017-bake-workflow-commands-and-upstream-skills.md)):
the user-invoked slash commands (`/afk`, `/hitl`, `/exec`, `/to-prd`, `/to-issues`,
`/tdd`, `/grill-me-with-docs`) at `/opt/agentic-commands`. At container creation
`claude-persist-setup` installs them into `~/.claude/commands`, and installs the
model-invoked engineering disciplines via the
`mattpocock-skills@claude-plugins-official` plugin
([mattpocock/skills](https://github.com/mattpocock/skills), MIT;
[ADR-0029](docs/adr/0029-upstream-skills-via-claude-plugin.md)). The plugin install is
best-effort (needs network); set `AGENTIC_SKILLS_PLUGIN=` (empty) to skip it, or to another
`plugin@marketplace` id to use a different one. This is **groundwork** for running the
workflow from *inside* the container — the current flow runs Claude on the host (see
[How it fits together](#how-it-fits-together)), which uses the workspace
`.claude/commands`, so the baked copies are inert for the host flow today.

To consume it instead of building locally, either point the compose service at it

```yaml
# .devcontainer/docker-compose.yml
services:
  devcontainer:
    image: ghcr.io/lsfera/agentic-dev/devcontainer:latest   # instead of build:
```

or keep `build:` and add the published image as a cache source so `devcontainer up`
is a registry cache hit rather than a full rebuild. **This repo dogfoods the
published image** — its `docker-compose.yml` uses `image:` (with `build:` kept as a
commented fallback); the workspace still carries `.sandcastle/src/`, so the
orchestrator runs from the workspace source while the devcontainer itself comes
from GHCR.

The same [package-visibility](#inner-sandbox-images) note applies — pulling the
`devcontainer` image anonymously needs it to be public, else `docker login ghcr.io`.

The committed `docker-compose.yml` carries a fallback for every variable
(`LOCAL_WORKSPACE_FOLDER:-${PWD}`, `SSH_AUTH_SOCK_HOST:-/run/host-services/ssh-auth.sock`, …), so a bare
`docker compose up` from a project root works with no `.env` and no `init.sh` —
`${PWD}` preserves the path-matched mount ([ADR-0011](docs/adr/0011-path-match-the-outer-mount.md)).
`init.sh` (run by `up.sh` / `devcontainer up`) stays the path for VS Code and
per-project container naming, and when it sets those vars they win; it is now an
optimization, not a requirement.

## Local model tier (Ollama)

By default each implementation sandbox runs Claude (`claudeCode`). You can instead point the implementer at a **local Ollama model** via [opencode](https://opencode.ai) — no API cost, fully offline. Useful for cheap parallel work; quality depends on the local model, so it is not yet a drop-in for Claude on hard slices.

**Prerequisites**

- Ollama running on the host, bound to `0.0.0.0:11434` so containers can reach it at `http://host.docker.internal:11434`.
- A coding model pulled, e.g. `ollama pull qwen3-coder:30b`. Keep weights ~15–22 GB so RAM stays free for Docker + the sandbox stack.

**One-time: get the opencode inner image**

Pull the prebuilt `sandbox-opencode` image or build it locally — see
[Inner sandbox images](#inner-sandbox-images). The local build is:

```bash
docker build -f .sandcastle/docker/Dockerfile.opencode -t sandcastle-opencode:local .sandcastle
```

This image ships the `opencode` CLI (version pinned in `Dockerfile.opencode`) instead of Claude Code. The provider config in `opencode.json` (repo root) points opencode at the host Ollama; on sandbox start an `onSandboxReady` hook copies it into opencode's **global** config dir (`~/.config/opencode/`) — opencode resolves its provider from there, not the worktree cwd, so this step is what makes the model actually load.

**Run the orchestrator on the local tier**

The devcontainer image bakes in `afk` and `hitl` commands, so from anywhere inside a project you can just:

```bash
afk                          # autonomous, claude tier
afk local                    # default local model
afk local qwen2.5-coder:32b  # pick a model
hitl local                   # review before merge
```

`afk`/`hitl` are thin launchers over `.sandcastle/run.sh` (which steers tier/model from arguments and handles the `cd` to the path-matched mount, `npm install`, and `orchestrator.env` sourcing). They resolve the project root and set `LOCAL_WORKSPACE_FOLDER` from `.devcontainer/.env` so the run launches from the host-path mount (ADR-0011) regardless of your working directory. The underlying script is equivalent:

```bash
.sandcastle/run.sh afk local qwen2.5-coder:32b
```

The same arguments work from the `/afk` and `/hitl` slash commands (e.g. `/afk local qwen2.5-coder:32b`). A bare model name is routed to the active tier and gets the `ollama/` prefix added if missing. Under the hood the arguments resolve to these env vars (arguments override `orchestrator.env`); `afk … --dry-run` prints the resolved values without launching:

| Env var | Default | Purpose |
|---------|---------|---------|
| `AGENTIC_TIER` | `claude` | Set to `local` (arg: `local`) to use opencode + host Ollama instead of Claude Code. |
| `AGENTIC_LOCAL_MODEL` | `ollama/qwen3-coder:30b` | opencode model ref (`ollama/<model>`); the model must exist in `ollama list`. |
| `SANDCASTLE_OPENCODE_IMAGE` | `sandcastle-opencode:local` | Inner image for the local tier. |

To add a model, pull it in Ollama and add it to the `models` map in `opencode.json` (repo root — the authoritative copy; `examples/local-ollama/opencode.json` is a template to copy into your project), then pass it as the model argument (or via `AGENTIC_LOCAL_MODEL`). Verify reachability from a container with `docker run --rm --add-host=host.docker.internal:host-gateway curlimages/curl -s http://host.docker.internal:11434/api/tags`.

## Context compression (headroom)

Off by default (`HEADROOM_MODE=off`). When enabled, [headroom-ai](https://github.com/headroomlabs-ai/headroom) compresses agent traffic to cut token cost on long, multi-turn `/afk` sandboxes: the initial prompt is compressed on the host before the sandbox launches, and — when the proxy is running — the inner sandbox's entire live Claude Code session is routed through it too, compressing every turn. See [ADR-0023](docs/adr/0023-headroom-context-compression-proxy.md).

**Prerequisites**

None beyond `CLAUDE_CODE_OAUTH_TOKEN` (the default subscription auth, ADR-0003) — the proxy classifies subscription traffic as its own auth mode and forwards it to Anthropic unchanged; compression runs a local model, not a live LLM call. `ANTHROPIC_API_KEY` is optional and not required for this path (see ADR-0023's addendum).

**Run the proxy (opt-in compose profile)**

```bash
HEADROOM_MODE=conservative \
  docker compose -f .devcontainer/docker-compose.yml --profile headroom up
```

The `headroom` service is only started with `--profile headroom` — a bare `docker compose up` never pulls or runs it.

| Env var | Default | Purpose |
|---------|---------|---------|
| `HEADROOM_MODE` | `off` | `conservative` or `aggressive` enables compression; read by `context-compressor.ts`. |
| `HEADROOM_MODEL` | `claude-sonnet-4-6` | Model the proxy compresses for (compose passes it empty when unset; `context-compressor.ts` applies this default). |
| `HEADROOM_BASE_URL` | `http://headroom:8787` | Where the *outer* devcontainer's one-shot `compress()` call reaches the proxy (compose-internal DNS). Override to point at Headroom Cloud instead. |
| `HEADROOM_API_KEY` | unset | Headroom Cloud key, if using the cloud service instead of the local proxy. |

The *inner* sandbox reaches the proxy differently — via `host.docker.internal:8787` (same mechanism the local/Ollama tier uses, since it's a docker-outside-of-docker sibling container on a separate network from the compose project). Confirm the proxy container is up with `docker compose -f .devcontainer/docker-compose.yml --profile headroom ps`.

Live-verified (ADR-0023's addendum): `CLAUDE_CODE_OAUTH_TOKEN`'s subscription-OAuth flow survives being routed through the proxy — no `ANTHROPIC_API_KEY` needed for a subscription-only setup.

## Code search (RAG sidecar)

An opt-in compose profile starts [`agentic-rag`](https://github.com/lsfera/agentic-rag), a per-repository code index served over MCP, with its Qdrant store. When `AGENTIC_RAG=1` and the sidecar is healthy, each implementation or fix-up sandbox, on either tier, gets the `rag` MCP server registered and a prompt hint to use `search_code` before broad grepping. The reviewer sandbox does not. After a PR merges, the orchestrator refreshes the base branch and asks the sidecar to reindex it. See [ADR-0035](docs/adr/0035-per-repo-rag-sidecar.md) and the [contract](docs/contract-rag.md).

**Prerequisite:** Ollama on the host with the embedding model pulled:

```bash
ollama pull bge-m3
```

**Start it** from the project root, on the host or inside the devcontainer:

```bash
.devcontainer/rag.sh up      # also: down (keeps the index), ps, logs
```

**Turn it on** for the orchestrator with `AGENTIC_RAG=1` in `.sandcastle/orchestrator.env`. Both switches are needed: the compose profile runs the sidecar, `AGENTIC_RAG` makes runs use it.

**Several repositories on one Docker host** each get their own sidecar. Its host name is `rag-<repository name>-<8 hex digits of SHA-256 of owner/name>`, and `rag.sh` runs it in a Compose project of that name, with its own containers, index volume and private network for Qdrant. The devcontainer's Compose project is not changed. Two checkouts of the same repository share one sidecar.

**Without `rag.sh`** (only the compose file), choose a unique name, write `AGENTIC_RAG_HOST=<name>` to `.devcontainer/.env`, and start the services with `AGENTIC_REPO=owner/name docker compose -p <name> … --profile rag up -d qdrant rag`. Without `-p`, repositories replace each other's sidecar.

**Upgrading** from a sidecar started with the earlier `docker compose … --profile rag up` command: remove it, then start the new one. Its index is rebuilt on first start. If you ran that command without `-p`, the old resources are:

```bash
docker rm -f devcontainer-rag-1 devcontainer-qdrant-1
docker volume rm devcontainer_qdrant-data
```

No port is published to the host. From a container on `agentic-sandbox-net`, `curl -s http://<host name>:8080/health` reports `status: ok` and an `indexed_sha` once the first index is built, and `degraded` with a `detail` while Ollama or Qdrant cannot be reached. `.devcontainer/rag.sh ps` shows the project name, which is the host name.

| Env var | Default | Purpose |
|---------|---------|---------|
| `AGENTIC_RAG` | `0` (off) | Set to `1` to enable RAG. The gate is evaluated before each sandbox: the sidecar must answer `/health` with contract version 1 and an index for this repository. Fails open — otherwise the run goes on without RAG. |
| `AGENTIC_RAG_HOST` | derived as `rag-<name>-<8hex>` | The sidecar's host name. To override it, set it in `.devcontainer/.env`, which `rag.sh` and the orchestrator's launcher both read, then restart the sidecar. `init.sh` writes the derived name there. |
| `AGENTIC_RAG_BASE_URL` | `http://<ragHost>:8080` | Override the health-check/reindex base URL for the orchestrator (tests, unusual setups). Sandboxes use the per-repo MCP URL. |
| `AGENTIC_REPO` | derived from a github.com `origin` by `.devcontainer/init.sh` | `owner/name`, used for the index name and the hostname derivation. Without it the sidecar uses the directory name. |
| `AGENTIC_BASE_BRANCH` | `main` | The sidecar indexes `origin/<branch>`. |
| `RAG_EMBED_URL` | `http://host.docker.internal:11434` | Ollama base URL. |
| `RAG_EMBED_MODEL` | `bge-m3` | Embedding model. |
| `AGENTIC_RAG_IMAGE` | the pinned release | Overrides the sidecar image. |

## Development and CI

From `.sandcastle/`: `npm test` (all `src/**/*.test.ts`; the Docker integration test is skipped unless `SANDCASTLE_INTEGRATION=1`, run it with `npm run test:integration`) and `npm run typecheck` (also fails on unused locals). From the repo root: `node scripts/check-docs.mjs` verifies markdown links, ADR references and ADR status lines. CI (`.github/workflows/ci.yml`) runs the typecheck and tests, the docs check, shell-script and compose validation plus a secrets check on tracked templates, and builds all four inner Dockerfiles (without pushing).

## Documentation map

| Doc | Purpose |
|-----|---------|
| [docs/architecture.md](docs/architecture.md) | Current-state design in one page |
| [docs/adr/](docs/adr/README.md) | Decision records (index with status) |
| [GLOSSARY.md](GLOSSARY.md) | Glossary / ubiquitous language |
| [CLAUDE.md](CLAUDE.md) | Operating contract for the agent |
| [docs/prd.md](docs/prd.md) | Requirements of the original sandcastle-based orchestrator |
| [docs/prd-factory-m0-m1.md](docs/prd-factory-m0-m1.md) | Requirements of the software-factory work (harness evaluation and hardening) |
| [docs/github-token.md](docs/github-token.md) | The orchestrator's token and the two GitHub Apps |
| [docs/contract-rag.md](docs/contract-rag.md) | Wire contract with the RAG sidecar |
| [examples/](examples/) | Ready-made configurations |

## Example configurations

Concrete, copy-pasteable setups by use case live in [`examples/`](examples/) —
standard Claude + prebuilt image, offline Ollama tier, build-from-source,
version-pinned reproducible runs, and parallel/high-throughput. Each directory has
the config files to copy into `.sandcastle/` plus a short README.

## Permissions

Add `mcp__docker__run_command` to the `allow` list in `.claude/settings.local.json` so `/exec` never prompts:

```json
{
  "permissions": {
    "allow": ["mcp__docker__run_command"]
  }
}
```

## Notes

- **`consistency: cached`** on the workspace mount is a no-op on modern Docker Desktop (VirtioFS) — kept for correct intent / older osxfs. The real macOS perf levers are VirtioFS (default) and **not** bind-mounting heavy dirs (`node_modules`, `.venv`) — use named volumes for those.
- **Per-project, self-contained.** Each project carries its own `.devcontainer/`, so `up.sh`, `devcontainer up`, and VS Code *Reopen in Container* all discover the config natively (no `--config` split, no `AGENTIC_DC_INIT`). The container is named per project (`DEVCONTAINER_NAME`, derived from the workspace folder), so two projects don't collide. **Tradeoff:** each project keeps its own copy of `.devcontainer/`, so improvements to the shared config must be propagated to each project (e.g. by re-copying or templating) rather than landing everywhere at once. See [ADR-0012](docs/adr/0012-self-contained-per-project-devcontainer.md).
- **The docker MCP map is per-project.** `/exec` targets the sandbox via `ALLOWED_CONTAINERS=devcontainer:<DEVCONTAINER_NAME>`; for this repo that's `agentic-dev`. Point it at the project's container name (no longer the old fixed `agentic-sandbox`).

## License

[MIT](LICENSE) © 2026 Luca Giordano.

## Credits

The orchestrator under `.sandcastle/` is built on **[sandcastle](https://github.com/mattpocock/sandcastle)** by [Matt Pocock](https://github.com/mattpocock) — a TypeScript library for orchestrating sandboxed coding agents (`sandcastle.run()`, published as [`@ai-hero/sandcastle`](https://www.npmjs.com/package/@ai-hero/sandcastle)). It handles the disposable, git-isolated Docker sandbox each agent runs in; this project wraps it into the issue-driven `/afk` and `/hitl` workflow. Thanks to Matt and the sandcastle contributors.

The published image also installs model-invoked engineering disciplines (`tdd`, `diagnosing-bugs`, `domain-modeling`, `codebase-design`, …) as a plugin from **[mattpocock/skills](https://github.com/mattpocock/skills)** (MIT, © Matt Pocock). The user-invoked workflow commands (`/afk`, `/hitl`, `/to-prd`, …) are this project's own.
