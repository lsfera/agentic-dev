#!/usr/bin/env bash
# Run this project's RAG sidecar (#255, ADR-0035).
#
# Usage:
#   rag.sh [up]     start qdrant and rag
#   rag.sh down     remove their containers; the index volume is kept
#   rag.sh ps       list them
#   rag.sh logs     show their logs (extra arguments go to `docker compose logs`)
#
# The sidecar runs in a Compose project of its own, named after its host name, so
# repositories sharing a Docker host do not replace each other's containers or
# volumes. The devcontainer's project is left alone.
#
# Values come from the environment, then .devcontainer/.env, then the origin
# remote. Works on the host and inside the devcontainer.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"

env_value() {
  [ -f "$SCRIPT_DIR/.env" ] || return 0
  sed -n "s/^$1=//p" "$SCRIPT_DIR/.env" | tail -1 | tr -d "\r\"'"
}

action="${1:-up}"
[ $# -eq 0 ] || shift
case "$action" in
  up)   args=(up -d "$@" qdrant rag) ;;
  down) args=(rm -sf "$@" qdrant rag) ;;
  ps)   args=(ps "$@") ;;
  logs) args=(logs "$@") ;;
  *)    echo "rag.sh: unknown command '$action' (up, down, ps, logs)" >&2; exit 2 ;;
esac

repo="${AGENTIC_REPO:-$(env_value AGENTIC_REPO)}"
if [ -z "$repo" ]; then
  repo="$(bash "$SCRIPT_DIR/init.sh" --dry-run "$ROOT" | sed -n 's/^AGENTIC_REPO=//p')"
fi

host="${AGENTIC_RAG_HOST:-$(env_value AGENTIC_RAG_HOST)}"
if [ -z "$host" ] && [ -n "$repo" ]; then
  host="$(bash "$SCRIPT_DIR/init.sh" --rag-host "$repo" || true)"
fi
if [ -z "$host" ]; then
  echo "rag.sh: cannot name the sidecar; set AGENTIC_REPO=owner/name or AGENTIC_RAG_HOST in .devcontainer/.env" >&2
  exit 1
fi

# Compose project names allow only lowercase letters, digits, '-' and '_'.
project="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]/-/g')"

export AGENTIC_RAG_HOST="$host"
if [ -n "$repo" ]; then export AGENTIC_REPO="$repo"; fi

# The directory the sidecar indexes: this project, never a value inherited from
# the shell, which may belong to another project's devcontainer.
folder="$(env_value LOCAL_WORKSPACE_FOLDER)"
export LOCAL_WORKSPACE_FOLDER="${folder:-$ROOT}"

exec docker compose -p "$project" -f "$SCRIPT_DIR/docker-compose.yml" --profile rag "${args[@]}"
