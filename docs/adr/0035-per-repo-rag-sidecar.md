# Per-repo RAG sidecar

**Status:** Accepted, opt-in (`--profile rag` and `AGENTIC_RAG=1`).

## Context

Agents rely on grep to locate relevant code. For large repos grep is slow and misses
semantic matches. A vector-search sidecar (`lsfera/agentic-rag`) can answer queries
like "find the function that parses config" in milliseconds.

The sidecar needs to be co-located with the repo it indexes. Each project already
has its own compose stack (ADR-0012), making it natural to run the sidecar there.

Qdrant is the vector store. Ollama (running on the host) provides embeddings via
`bge-m3`; the model must be pulled before first use:

```sh
ollama pull bge-m3
```

## Decision

Add `qdrant` and `rag` services to `.devcontainer/docker-compose.yml` under the
`rag` compose profile. A plain `docker compose up` is unaffected; opting in is:

```sh
docker compose --profile rag up -d
```

Both services, all networks, and the `qdrant-data` volume are gated on the `rag`
profile so they add zero cost to the default boot path.

The `rag` service is pinned by digest
(`ghcr.io/lsfera/agentic-rag:0.1.0@sha256:c609ebeb…`), overridable via
`AGENTIC_RAG_IMAGE` for local development.

No port of either service is published to the host. Inner sandboxes reach `rag` over
`agentic-sandbox-net`; the outer devcontainer reaches it over the compose default
network.

The `agentic-sandbox-net` network is declared in the compose file (without
`external: true`) so `--profile rag up` creates it if absent. `ensureSandboxNetwork`
already skips creation when it exists, so ownership is race-free.

`init.sh` derives `AGENTIC_REPO` (owner/name) from the `origin` remote and writes it
to `.devcontainer/.env` via `ensure_env` (skipped if already set). The sidecar uses
this slug for the Qdrant collection name. Without it the sidecar falls back to the
directory name.

The full contract between the Rust sidecar and this TypeScript orchestrator is
`docs/contract-rag.md`.

The orchestrator uses the sidecar only with `AGENTIC_RAG=1` and a `/health` answer with
contract version 1 and a collection for this repository. It then registers the `rag` MCP
server in implementation and fix-up sandboxes of either tier, adds a prompt hint, and asks
for a reindex after a PR merges. Every failure leaves the run going without RAG.

## Consequences

- `docker compose --profile rag up` starts the RAG sidecar next to the devcontainer.
- Ollama must have `bge-m3` pulled on the host before the sidecar can index.
- The MTU option on `agentic-sandbox-net` matches ADR-0013 (1400).
- The orchestrator gains a new env var (`AGENTIC_REPO`) that is benign when empty.

## Amendment: per-repo hostname (#255, 2026-12-05)

**Problem**: two repos both ran `docker compose --profile rag up`, ending up in the same
Compose project (`devcontainer`). Their sidecars shared the name `rag` and the volume
`devcontainer_qdrant-data`, so starting the second one recreated the first's containers.

**Decision**: each repo gets a unique sidecar hostname and Compose project.

- `init.sh` derives `AGENTIC_RAG_HOST = rag-<repo-name>-<first-8-hex-sha256-of-lowercase-owner/name>`
  and writes it to `.devcontainer/.env` via `ensure_env` (skips if already set, so manual
  overrides are preserved). It also writes `COMPOSE_PROJECT_NAME = DEVCONTAINER_NAME` via
  `upsert_env`, making each repo's rag volume unique.
- Both networks carry the alias `${AGENTIC_RAG_HOST:-rag}`, and `RAG_ALLOWED_HOSTS` includes it.
- The orchestrator reads `AGENTIC_RAG_HOST` at startup; `deriveRagHost(repoSlug)` is the
  TypeScript mirror of the shell derivation. `AGENTIC_RAG_HOST` overrides both sides.
- The devcontainer CLI overrides `COMPOSE_PROJECT_NAME` with its own `--project-name` (derived
  from the workspace folder path) on VS Code / `up.sh` launch paths, so the devcontainer itself is
  unaffected. The bare `docker compose` path picks up `COMPOSE_PROJECT_NAME` from `.env`.
- The contract version stays 1; the HTTP API and MCP tools do not change.
