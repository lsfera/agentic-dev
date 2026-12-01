# Run the reviewer in a secret-free inner sandbox

**Status:** Accepted. Implements the M1 reviewer isolation requirement (AC-9 through AC-11).
Revised 2026-12-01 (#172): the first version (#146) did not make the reviewer read-only and
wrote to the host repo's git config; see "Revision" below.

The reviewer originally ran in `noSandbox()` — directly inside the outer devcontainer
process, inheriting its full environment including `GH_TOKEN`, `GITHUB_TOKEN`,
`SSH_AUTH_SOCK`, and docker socket access. A compromised or buggy reviewer prompt could
silently exfiltrate secrets, push commits, or escalate to the host Docker daemon.

## Decision

Run the reviewer in a `docker()` inner sandbox (same image and network as the agent
sandboxes) that never sees the host repo:

- **Read-only snapshot, not a worktree.** Before each review the orchestrator makes a
  throwaway clone of the PR branch (`review-snapshot.ts`): `git clone --no-hardlinks
  --template= file://<repo>`, plus the host's `refs/remotes/origin/<base>` so the diff
  base is current. The clone has its own `.git`. It is mounted **read-only** at
  `/home/agent/review`, so writes, commits (even with `--no-verify`) and `git config`
  all fail.
- **Scratch cwd.** Sandcastle bind-mounts the run's `cwd` and its `.git` read-write, so
  `cwd` is an empty scratch repo next to the snapshot (`branchStrategy: { type: "head" }`).
  It never holds PR code and is discarded.
- **Host-visible location.** Both live under `<repo>/.sandcastle/review/` (gitignored),
  because sandboxes are docker-outside-of-docker siblings and bind-mount sources must be
  host paths (ADR-0011). They are removed after the review (with retries, since the
  container may still be releasing its mounts) and swept at orchestrator startup.
- **Env:** exactly `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY=""` (forces OAuth,
  ADR-0003). Sandcastle would normally load the token from `<cwd>/.sandcastle/.env`;
  the scratch cwd has none, so the orchestrator resolves it the same way (file value,
  else process env) and passes it explicitly.
- **Absent:** `GH_TOKEN`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`, `ANTHROPIC_BASE_URL`; no
  docker socket and no ssh-agent socket mounts.
- **No headroom proxy.** ADR-0023 keeps review data off the third-party proxy; the
  reviewer is never routed through it, whatever `HEADROOM_MODE` says.

The two-pass produce→extract pattern is unchanged: pass 2 resumes the captured session
(`result.resume()`), in the same scratch cwd, against the same snapshot.

The reviewer's sandbox options (`imageName`, `network`, `containerUid`, `containerGid`)
come from the same settings as the agent sandboxes (`SANDCASTLE_IMAGE`, the ADR-0013
network, `SANDCASTLE_CONTAINER_UID/GID`).

`buildReviewerSandboxConfig()` (pure, unit-tested) returns the env and mounts.
`withReviewSandbox()` prepares the snapshot, builds the `run()` base and always removes
the snapshot; the integration test drives it with a scripted probe agent to verify the
isolation against real Docker (`npm run test:integration`).

## Consequences

- The reviewer can only call the Claude API with its OAuth token. It cannot reach
  GitHub, the host Docker daemon, the ssh-agent, or the host repo's `.git`.
- A review cannot change the host repo: its config, hooks, refs and working tree are
  identical before and after (checked by the integration test).
- Each review clones the repo once (local, file:// transfer). For this repo that is
  well under a second; a very large repo would pay more.
- Review round-trip time also includes a docker sandbox start per pass, as before.

## Revision (2026-12-01, #172)

The first version ran the reviewer on the PR branch with `branchStrategy: { type:
"branch" }`, i.e. in a linked worktree whose `.git` points into the host repo's `.git`,
which sandcastle mounts read-write. It enforced "read-only" with a `pre-commit` hook
installed via `git -C /home/agent/workspace config core.hooksPath …`. That:

- wrote `core.hooksPath` into the host repo's shared `.git/config` (a linked worktree
  shares its config), which would have disabled every git hook on the host after the
  first review;
- blocked only `git commit`, which `--no-verify` bypasses, and left file writes and the
  host `.git` writable;
- routed the reviewer through the headroom proxy, contrary to ADR-0023.

The reviewer only runs in `/afk`, and no `/afk` run happened with that version, so the
host config was never changed (`git config --get core.hooksPath` was unset).
