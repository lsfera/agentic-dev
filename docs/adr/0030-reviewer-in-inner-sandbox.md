# Run the reviewer in a secret-free inner sandbox

**Status:** Accepted. Implements the M1 reviewer isolation requirement (AC-9 through AC-11).

The reviewer originally ran in `noSandbox()` — directly inside the outer devcontainer
process, inheriting its full environment including `GH_TOKEN`, `GITHUB_TOKEN`,
`SSH_AUTH_SOCK`, and docker socket access. A compromised or buggy reviewer prompt could
silently exfiltrate secrets, push commits, or escalate to the host Docker daemon.

## Decision

Move the reviewer into a docker() inner sandbox, identical in image and network to the
agent sandboxes, but with a tightly filtered environment:

- **Allowed env vars:** `ANTHROPIC_API_KEY=""` (forces OAuth over pay-as-you-go, same
  reasoning as the former `FORCE_OAUTH_ENV`), plus `ANTHROPIC_BASE_URL` when headroom
  mode is active. Sandcastle injects `CLAUDE_CODE_OAUTH_TOKEN` automatically from
  `.sandcastle/.env` for Claude Code authentication.
- **Absent env vars:** `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK` — never passed to
  the container via `-e` flags.
- **Absent mounts:** no `/var/run/docker.sock`, no ssh-agent socket — not mounted.
- **Read-only git:** an `onSandboxReady` hook installs a `pre-commit` git hook that
  exits 1, preventing any commits inside the reviewer sandbox.

The existing two-pass produce→extract pattern is preserved. The top-level sandcastle
`run()` is called with `sandbox: docker(...)` and `branchStrategy: { type: "branch",
branch }` (the existing PR branch) instead of `sandbox: noSandbox()`. Pass 2 resumes
the captured session via `result.resume()`, which also uses the same docker sandbox.
The structured output (`Output.object`) path is unchanged.

The reviewer's sandbox options (`imageName`, `network`, `containerUid`, `containerGid`)
are taken from the same environment variables that drive the agent sandboxes
(`SANDCASTLE_IMAGE`, the network ensured by ADR-0013, `SANDCASTLE_CONTAINER_UID/GID`),
so reviewer and agent always use the same image.

A pure function `buildReviewerSandboxConfig()` returns the resolved sandbox config,
mirroring `buildAgentInput()` in `sandbox-runner.ts`, so the security-critical env
filtering is unit-tested without Docker.

## Consequences

- The reviewer can no longer reach GitHub, the host Docker daemon, or SSH agent —
  it can only call the Claude API via its OAuth token.
- Any attempt to `git commit` inside the reviewer sandbox fails immediately with a clear
  error message, enforcing the read-only contract.
- Review round-trip time increases slightly: a docker sandbox starts and tears down twice
  per review (once per pass). The overhead matches what the agent sandbox already pays.
- The session-capture/resume mechanism (`claudeCode().sessionStorage`) works across the
  two docker containers: pass-1 captures the session JSONL to the host, pass-2 restores
  it into the new container. This requires `claudeCode()` to be the agent provider for
  both passes (unchanged).
- The former `FORCE_OAUTH_ENV = { ANTHROPIC_API_KEY: "" }` applied to `claudeCode()`'s
  `env` option is replaced by the same value in `docker()`'s `env` — the per-process env
  approach worked with `noSandbox()` but is silently ignored on the
  `createSandbox()+.run()` path (see the existing comment in `sandbox-runner.ts`).
