FROM node:26-bookworm@sha256:b355f0cc26c413eda7a4e04be3d14a992b5aa37ee2a5d772f626f01f77c47255

# Lean inner image (ADR-0002): git for the agent's checkout + commit work, and
# curl only to install the Claude Code CLI below. No `gh` and no SSH mount in
# slice 1 — the orchestrator pushes the branch and opens the PR with the outer
# devcontainer's gh + SSH auth (ADR-0004 "Status — deferred in slice 1"), so the
# agent never needs them. Add a project FROM/derived image if a project needs
# more toolchain (ADR-0002).
RUN apt-get update && apt-get install -y \
  git \
  curl \
  && rm -rf /var/lib/apt/lists/*

# Identifying label — lets the orchestrator find and sweep containers from this
# image with `docker ps --filter label=agentic.sandbox=1` on startup/shutdown.
LABEL "agentic.sandbox"="1"

# Project dimension (#40) — scopes the orphan sweep so concurrent projects don't
# reap each other's in-flight sandboxes. Pass `--build-arg AGENTIC_PROJECT=<name>`
# per project; the empty default marks the image as unowned (legacy behaviour:
# swept by any project) so single-project builds keep working unchanged.
ARG AGENTIC_PROJECT=""
LABEL "agentic.sandbox.project"="${AGENTIC_PROJECT}"

# Build-args for UID/GID alignment: sandcastle's image build defaults these to
# the host user's UID/GID so image-built files and bind-mounted worktree files
# share an owner without a runtime chown. The inner image must be UID 1000.
ARG AGENT_UID=1000
ARG AGENT_GID=1000

# Rename the base image's "node" user to "agent" and align UID/GID.
RUN groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node
USER ${AGENT_UID}:${AGENT_GID}

# Claude Code CLI — the agent the orchestrator drives via claudeCode().
# Native installer pinned to an exact version (AC-20); Renovate bumps it via
# the customManagers rule in renovate.json, following the npm 'stable' dist-tag.
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.332
RUN curl -fsSL https://claude.ai/install.sh | bash -s ${CLAUDE_CODE_VERSION}
ENV PATH="/home/agent/.local/bin:$PATH"

WORKDIR /home/agent

# In branch/worktree mode sandcastle bind-mounts the git worktree at
# /home/agent/workspace and sets it as the working directory at container start.
ENTRYPOINT ["sleep", "infinity"]
