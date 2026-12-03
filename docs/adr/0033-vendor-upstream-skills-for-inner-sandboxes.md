# Vendor a pinned subset of upstream skills for inner sandboxes

**Status:** Accepted. Extends ADR-0025 (per-language skills via onSandboxReady).

## Context

ADR-0025 introduced `SANDCASTLE_SKILLS_DIR` so project adopters can inject
per-language conventions into every implementer sandbox via the
`copyToWorktree` + `onSandboxReady` hook pair. ADR-0029 installs the full
`mattpocock-skills` plugin into the **outer** devcontainer for cockpit-mode
sessions, but inner per-issue sandboxes run a fresh container per issue and
never see the outer container's `~/.claude`.

A subset of the upstream skills — `tdd`, `diagnosing-bugs`, `codebase-design`,
`domain-modeling`, and `code-review` — are directly applicable to every
implementer and reviewer sandbox, regardless of language. Having them always
present means agents can invoke them without project authors enumerating them in
`SANDCASTLE_SKILLS_DIR`, and they remain available even in projects that have no
`SANDCASTLE_SKILLS_DIR` at all.

`copyToWorktree` requires files to exist relative to the project's cwd
(`LOCAL_WORKSPACE_FOLDER`). The orchestrator's own `skills/upstream/` directory
is *not* guaranteed to be under the project root (the baked image puts it at
`/opt/agentic-orchestrator/skills/upstream/`), so a simple `copyToWorktree`
entry would work only in the dogfood repo but silently skip in every other
project. A docker bind-mount sidesteps this: `import.meta.url` gives the
orchestrator source's absolute path at runtime — the same path that already
serves prompt templates — and docker's `mounts` option accepts an absolute
`hostPath` that is resolved from `process.cwd()` or directly if absolute.

## Decision

**Vendor** `tdd`, `diagnosing-bugs`, `codebase-design`, `domain-modeling`, and
`code-review` from `mattpocock/skills` at a pinned commit into
`.sandcastle/skills/upstream/`, alongside the upstream `LICENSE` and an
`UPSTREAM_COMMIT` file recording the commit SHA.

**Inject via mount + hook** (not `copyToWorktree`):

- `sandbox-runner.ts`'s `buildAgentInput` always adds a read-only bind-mount of
  `join(_dir, '..', 'skills', 'upstream')` → `/tmp/agentic-upstream-skills`
  and an `onSandboxReady` hook that copies the four implementer skills into
  `~/.claude/skills/` **before** any `SANDCASTLE_SKILLS_DIR` hooks.
- `reviewer-adapter.ts`'s `reviewSandboxRunBase` similarly adds the same
  bind-mount and an `onSandboxReady` hook that copies only `code-review`.

**Ordering**: upstream hooks run first; `SANDCASTLE_SKILLS_DIR` hooks run after.
Because `cp -r` overwrites on name clash, a later entry wins — project-specific
skills always take precedence over the vendored upstream baseline.

**Reviewer's structured verdict is unchanged**: the hook installs a skill, it
does not modify the two-pass produce→extract flow or its output schema.

## Consequences

- Implementer sandboxes always have `tdd`, `diagnosing-bugs`, `codebase-design`,
  `domain-modeling` without any project configuration.
- Reviewer sandboxes always have `code-review` without any project configuration.
- Works in every project, including those using the baked orchestrator image at
  `/opt/agentic-orchestrator/` — `import.meta.url` resolves the absolute path
  correctly in both the workspace-copy and baked-image cases.
- Skills stay pinned to the recorded commit SHA; updates require a re-vendor PR.
- `SANDCASTLE_SKILLS_DIR` can override any upstream skill by providing a file of
  the same name in a later-listed directory.

## Relations

- ADR-0025: the `copyToWorktree` + `onSandboxReady` hook pair this ADR reuses.
- ADR-0029: installs the full upstream plugin into the **outer** devcontainer;
  this ADR handles the **inner** per-issue sandboxes.
- ADR-0030: the reviewer sandbox this ADR injects `code-review` into.
- ADR-0016: `cp -a /tmp/agentic-src/.sandcastle/. /opt/agentic-orchestrator/`
  bakes `.sandcastle/skills/` into the outer image, making the mount available
  for projects that use the published image.

## Addendum 2026-12-03: mount a copy inside the project

The mount source above was wrong for the baked orchestrator. Docker resolves
bind-mount sources on the host, and `/opt/agentic-orchestrator` exists only inside
the devcontainer, so the mount was empty and the install hook failed every
implementer and reviewer sandbox. Resolving the path with `import.meta.url` only
works when the orchestrator source is itself under the path-matched project
(ADR-0011), as in this repository.

`upstream-skills.ts` now copies the vendored directory to
`.sandcastle/upstream-skills/` in the project before a sandbox starts, and both
sandbox kinds mount that copy. The first start in a process replaces any earlier
copy; the directory ignores itself in git, so adopters change nothing.
