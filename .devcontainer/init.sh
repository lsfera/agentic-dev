#!/usr/bin/env bash
# Runs on the HOST via initializeCommand before the container is created or started.
# Idempotent — safe to run on every devcontainer open.
#
# Usage:
#   init.sh <workspace-folder>     generate/refresh .devcontainer/.env (the real run)
#   init.sh --dry-run <folder>     print the resolved values, write nothing (for tests)
#
# Responsibilities:
#   1. Derive the per-project names/paths from the workspace folder.
#   2. Generate .devcontainer/.env with host-expanded paths (once).
#   3. Pre-create the Claude persist directory on the host.
#
# Self-contained: the workspace folder IS the project root that holds this
# .devcontainer, so VS Code "Reopen in Container" discovers it natively — no
# AGENTIC_DC_INIT hook or walk-up search (#41).
#
# Socket permissions are handled by the docker-outside-of-docker feature at
# container startup, so no DOCKER_GID detection is needed here.
set -euo pipefail

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
  shift
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SHARED_ENV="${SCRIPT_DIR}/.env"

WORKSPACE_ROOT="$(cd "${1:-${SCRIPT_DIR}/..}" && pwd)"
WORKSPACE_BASENAME="$(basename "$WORKSPACE_ROOT")"

# Per-project container name (#41): derive from the workspace folder so two
# projects can run at once without a name collision. Sanitize to Docker's
# allowed container-name charset ([a-zA-Z0-9][a-zA-Z0-9_.-]); collapse any other
# character (incl. dots) to '-', and guarantee an alphanumeric first char.
derive_container_name() {
  local base="$1" name
  name="$(printf '%s' "$base" | sed 's/[^a-zA-Z0-9_-]/-/g')"
  case "$name" in [a-zA-Z0-9]*) ;; *) name="x-${name}" ;; esac
  printf '%s' "$name"
}

DEVCONTAINER_NAME="$(derive_container_name "$WORKSPACE_BASENAME")"
LOCAL_WORKSPACE_FOLDER="$WORKSPACE_ROOT"
WORKSPACE_FOLDER="/workspaces/${WORKSPACE_BASENAME}"

# Derive AGENTIC_REPO (owner/name) from a github.com origin remote. Any other kind
# of remote yields nothing: a bare `docker compose up` without it still boots, and
# the RAG sidecar falls back to the dir name.
derive_repo_slug() {
  local url re
  url="$(git -C "$WORKSPACE_ROOT" remote get-url origin 2>/dev/null)" || return 1
  url="${url%/}"
  url="${url%.git}"
  # git@github.com:o/r, ssh://git@github.com/o/r, https://[user@]github.com/o/r
  re='^(git@github\.com:|(ssh|https)://([^/@]+@)?github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$'
  [[ "$url" =~ $re ]] || return 1
  printf '%s' "${BASH_REMATCH[4]}"
}

# Derive the per-repo RAG sidecar hostname from an owner/name slug (#255).
# Format: rag-<repo-name-slug>-<first-8-hex-sha256-of-lowercase-owner/name>
# - repo-name: lowercased, runs of non-[a-z0-9] collapsed to one '-', leading/trailing '-' trimmed
# - shortened to ≤ 50 chars (total hostname ≤ 63: 'rag-' + name + '-' + 8hex = 13 overhead)
# - hash is from the full lowercased owner/name (disambiguates same-name repos under different owners)
# Returns nothing on failure.
derive_rag_host() {
  local owner_name="$1"
  [ -n "$owner_name" ] || return 1
  local repo_name="${owner_name##*/}"  # strip everything up to and including the last '/'
  local lc_name lc_full slug hash8

  lc_name="$(printf '%s' "$repo_name" | tr '[:upper:]' '[:lower:]')"
  # collapse non-[a-z0-9] runs to '-', strip leading/trailing '-'
  slug="$(printf '%s' "$lc_name" | sed 's/[^a-z0-9][^a-z0-9]*/\-/g' | sed 's/^-*//' | sed 's/-*$//')"
  [ -n "$slug" ] || return 1

  # Shorten slug to ≤ 50 chars; re-strip trailing '-' introduced by truncation
  if [ "${#slug}" -gt 50 ]; then
    slug="$(printf '%s' "$slug" | cut -c1-50 | sed 's/-*$//')"
    [ -n "$slug" ] || return 1
  fi

  # Hash the full lowercased owner/name (portable: sha256sum on Linux, shasum on macOS)
  lc_full="$(printf '%s' "$owner_name" | tr '[:upper:]' '[:lower:]')"
  if command -v sha256sum >/dev/null 2>&1; then
    hash8="$(printf '%s' "$lc_full" | sha256sum | cut -c1-8)"
  else
    hash8="$(printf '%s' "$lc_full" | shasum -a 256 | cut -c1-8)"
  fi

  printf 'rag-%s-%s' "$slug" "$hash8"
}

if [ "$DRY_RUN" = 1 ]; then
  # Stable KEY=value output so a run.sh-style test can assert the derivation
  # without touching the real .env (prior art: run-sh.test.ts).
  printf 'DEVCONTAINER_NAME=%s\n' "$DEVCONTAINER_NAME"
  printf 'LOCAL_WORKSPACE_FOLDER=%s\n' "$LOCAL_WORKSPACE_FOLDER"
  printf 'WORKSPACE_FOLDER=%s\n' "$WORKSPACE_FOLDER"
  # AGENTIC_REPO and AGENTIC_RAG_HOST are printed only when derivable.
  if slug="$(derive_repo_slug 2>/dev/null)" && [ -n "$slug" ]; then
    printf 'AGENTIC_REPO=%s\n' "$slug"
    if rag_host="$(derive_rag_host "$slug" 2>/dev/null)" && [ -n "$rag_host" ]; then
      printf 'AGENTIC_RAG_HOST=%s\n' "$rag_host"
    fi
  fi
  exit 0
fi

ensure_env() {
  local key="$1" value="$2"
  grep -q "^${key}=" "$SHARED_ENV" 2>/dev/null && return 0
  printf '%s=%s\n' "$key" "$value" >> "$SHARED_ENV"
}

upsert_env() {
  local key="$1" value="$2"
  [ -f "$SHARED_ENV" ] && sed -i.bak "/^${key}=/d" "$SHARED_ENV" && rm -f "${SHARED_ENV}.bak"
  printf '%s=%s\n' "$key" "$value" >> "$SHARED_ENV"
}

if [ ! -f "$SHARED_ENV" ]; then
  cat > "$SHARED_ENV" <<EOF
# Generated by .devcontainer/init.sh — do not commit (see .gitignore).

CLAUDE_PERSIST_HOST_DIR=${HOME}/.devcontainer-claude
DOCKER_SOCK=/var/run/docker.sock
EOF
  echo "[init] Created .devcontainer/.env"
fi

upsert_env LOCAL_WORKSPACE_FOLDER "$LOCAL_WORKSPACE_FOLDER"
upsert_env WORKSPACE_FOLDER       "$WORKSPACE_FOLDER"
upsert_env DEVCONTAINER_NAME      "$DEVCONTAINER_NAME"
echo "[init] workspace → ${WORKSPACE_ROOT} (mounts at ${WORKSPACE_FOLDER}, container '${DEVCONTAINER_NAME}')"

# SSH agent socket to forward (ADR-0026). Docker Desktop (macOS/Windows/Linux)
# proxies the host agent — on macOS the Keychain-backed one — at a fixed in-VM
# path; native Docker Engine on Linux bind-mounts the host's own $SSH_AUTH_SOCK.
detect_ssh_auth_sock() {
  if [ "$(uname -s)" = "Linux" ] && [ -n "${SSH_AUTH_SOCK:-}" ] \
     && ! docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -q 'Docker Desktop'; then
    printf '%s' "$SSH_AUTH_SOCK"
  else
    printf '%s' "/run/host-services/ssh-auth.sock"
  fi
}
ensure_env SSH_AUTH_SOCK_HOST      "$(detect_ssh_auth_sock)"
ensure_env CLAUDE_PERSIST_HOST_DIR "${HOME}/.devcontainer-claude"
ensure_env DOCKER_SOCK             "/var/run/docker.sock"

set -a; source "$SHARED_ENV"; set +a
mkdir -p "${CLAUDE_PERSIST_HOST_DIR}"

# Per-project Compose project name so each repo's rag services get their own
# qdrant volume (devcontainer CLI overrides this with --project-name, so the
# devcontainer itself is unaffected on VS Code / up.sh launch paths).
upsert_env COMPOSE_PROJECT_NAME "$DEVCONTAINER_NAME"

# Write AGENTIC_REPO and AGENTIC_RAG_HOST once each (ensure_env skips if the
# key already exists, so a manual override in .env is preserved).
if slug="$(derive_repo_slug 2>/dev/null)" && [ -n "$slug" ]; then
  ensure_env AGENTIC_REPO "$slug"
  if rag_host="$(derive_rag_host "$slug" 2>/dev/null)" && [ -n "$rag_host" ]; then
    ensure_env AGENTIC_RAG_HOST "$rag_host"
  fi
fi
