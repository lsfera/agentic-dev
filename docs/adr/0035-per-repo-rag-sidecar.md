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
.devcontainer/rag.sh up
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

- `.devcontainer/rag.sh up` starts the RAG sidecar next to the devcontainer.
- Ollama must have `bge-m3` pulled on the host before the sidecar can index.
- The MTU option on `agentic-sandbox-net` matches ADR-0013 (1400).
- The orchestrator gains a new env var (`AGENTIC_REPO`) that is benign when empty.

## Amendment: one sidecar per repository on a shared host (#255, 2026-12-05)

**Problem**: two repositories that started the profile both landed in the Compose project
`devcontainer`. Their sidecars shared the name `rag` and the volume
`devcontainer_qdrant-data`, so starting the second recreated the first.

**Decision**:

- Each sidecar has the host name `rag-<repo name>-<8 hex of SHA-256 of lowercased owner/name>`
  as an alias on both shared networks and in `RAG_ALLOWED_HOSTS`. `init.sh` and
  `deriveRagHost` derive it identically.
- `AGENTIC_RAG_HOST` overrides it. Compose reads it from `.devcontainer/.env`, and `run.sh`
  reads the same file for the orchestrator when neither the environment nor
  `orchestrator.env` sets it.
- `.devcontainer/rag.sh` runs the two services in a Compose project named after that host.
- Qdrant joins only a per-project network, as `rag-qdrant`.

**Rejected**:

- Writing `COMPOSE_PROJECT_NAME` to `.devcontainer/.env`. The devcontainer CLI honours it, so
  an existing devcontainer's project is renamed and `devcontainer up` fails on the container
  name. A name taken from the folder is also invalid with capitals and not unique.
- A separate network alias for Qdrant on the shared network. A private network also keeps
  other projects' containers away from the unauthenticated store.

The contract version stays 1; the HTTP API and MCP tools do not change.
