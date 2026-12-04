# Example configurations

Concrete, copy-pasteable setups by use case. Each directory holds the config
files that differ for that scenario (mainly `orchestrator.env`) plus a short
README with the run command. Copy the files into `.sandcastle/` (and follow the
per-example notes), then launch with `afk` / `hitl`.

| Use case | Directory | Tier | Inner image | Notes |
|----------|-----------|------|-------------|-------|
| Standard — just run it with Claude | [`claude-prebuilt/`](claude-prebuilt/) | claude | prebuilt GHCR `:latest` | no local image build |
| Offline / no API cost | [`local-ollama/`](local-ollama/) | local (opencode) | prebuilt GHCR `:latest` | needs host Ollama |
| Contributor / air-gapped / custom image | [`build-from-source/`](build-from-source/) | claude | built `:local` | builds images yourself |
| Reproducible — lock versions | [`pinned-reproducible/`](pinned-reproducible/) | claude | pinned `:vX.Y.Z` | inner **and** outer image pinned |
| Many issues in parallel | [`parallel-throughput/`](parallel-throughput/) | claude | prebuilt GHCR `:latest` | `AGENTIC_CONCURRENCY` > 1 |
| Non-TypeScript target project (dotnet) | [`dotnet-project/`](dotnet-project/) | claude | built `Dockerfile.dotnet` `:local` | targets an external repo via `AGENTIC_REPO` |

## Rust target projects

`.sandcastle/docker/Dockerfile.rust` is the inner image for a Rust project: the official Rust
toolchain with clippy and rustfmt, plus Claude Code. Use the prebuilt
`ghcr.io/lsfera/agentic-dev/sandbox-rust:latest` (published from `main`), or build it from this
repository, and point `orchestrator.env` at it:

```sh
docker build -f .sandcastle/docker/Dockerfile.rust -t sandcastle-rust:local .sandcastle
SANDCASTLE_IMAGE=sandcastle-rust:local
```

It serves the claude tier only: the local-tier image has no Rust toolchain.

## Common to every example

- **`GH_TOKEN`** (in `orchestrator.env`) — the orchestrator's own `gh` token for
  issue list/label/comment and PR create. On the host: `gh auth token`. It stays
  in `orchestrator.env` so it never reaches the inner sandboxes.
- **Author GitHub App** — `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` in
  `orchestrator.env`. `afk` / `hitl` push with it and refuse to start without it
  ([setup](../docs/github-token.md#the-two-github-apps)).
- **Claude tier** also needs `.sandcastle/.env` with `CLAUDE_CODE_OAUTH_TOKEN`
  (mint with `claude setup-token`). The **local** tier doesn't.
- **`AGENTIC_REPO`** is optional — omit it to act on the repo `gh` detects from the
  working directory; set `owner/name` to target another repo.
- **Run mode** is chosen by the launcher, not the env: `afk` (autonomous) or
  `hitl` (you merge each PR). Every example works with either.

See the repository README for the bigger picture (tiers, the prebuilt images, and
the `afk`/`hitl` launchers).
