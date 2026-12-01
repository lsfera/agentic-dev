# Harden the orchestrator's git calls against sandbox-written repo config

**Status:** Accepted. Implements #173 (follow-up to #147). The App-token push planned for
#149 builds on this; it changes how the push authenticates, not this hardening.

## Context

Sandcastle bind-mounts the host repo's `.git` read-write into every agent sandbox, so the
repo config is untrusted: a sandbox can add hooks, set config keys that run commands, or
redirect the remote. The orchestrator runs git in the host repo with the user's ssh-agent:
`refreshBase` (fetch, checkout, `reset --hard`), `resetAgentBranch` (branch delete and a
remote branch delete) and the PR push. #147 added `-c core.hooksPath=/dev/null`, which
stops hooks but not the other vectors:

- commands in config: `core.sshCommand`, `core.fsmonitor`, `credential.helper`,
  `core.pager`, `core.editor`, `diff.external`, `core.askPass`, `core.gitProxy`, the
  `ext::` transport;
- redirection: `remote.origin.url` / `pushurl`, and `url.*.insteadOf` /
  `url.*.pushInsteadOf`, which rewrite even explicit URLs;
- interception: `http.*` (proxy, extra headers), relevant once pushes use HTTPS (#149).

Sandcastle 0.14.1 already neutralises most of these for its own host git calls (its
`PINNED_GROUPS`), but doesn't export that code.

## Decision

All orchestrator git calls in the host repo go through `git-guard.ts`:

1. **Pins.** Every call is prefixed with `-c` overrides (`HARDENED_GIT_CONFIG`): hooks off,
   `core.sshCommand=ssh`, `core.fsmonitor=false`, `credential.helper=` (an empty value
   resets the helper list), `core.pager=cat`, `core.editor=true`, `diff.external=`,
   `core.askPass=`, `core.gitProxy=`, `protocol.ext.allow=never`, no submodule recursion.
   Command-line config beats repo config for single-valued keys.
2. **Trusted remote.** The push/fetch URL is fixed once at startup, before any sandbox
   runs in that process: `AGENTIC_PUSH_URL` if set, otherwise `remote.origin.url`, which
   must point at `AGENTIC_REPO` when that is set (the orchestrator refuses to start
   otherwise). Fetch and push never use the `origin` remote's config: they pass the
   trusted URL with explicit refspecs (`+refs/heads/<b>:refs/remotes/origin/<b>` for
   fetch, `refs/heads/<b>:refs/heads/<b>` for push), and the push no longer uses `-u`, so
   it writes no upstream config.
3. **Pre-flight check.** `url.*.insteadOf` is multi-valued and applies to explicit URLs, so
   no `-c` override can cancel it. Before every fetch or push, the guard reads the repo
   config including included files (`git config --local --includes --get-regexp .`) and
   refuses the operation if it sets `url.*.insteadOf`, `url.*.pushInsteadOf`, any `http.*`
   key, or `extensions.worktreeConfig` (a second config file the check would miss). The
   refusal names the keys and says to inspect and remove them. A failed read also refuses.

Local commands (`checkout`, `reset`, `branch -D`) get the pins but not the check.

## Consequences

- A sandbox can no longer make the orchestrator run code through hooks or repo config, or
  send the push or fetch anywhere but the trusted URL.
- A repo whose local config legitimately uses `url.*.insteadOf` or `http.*` makes the
  orchestrator refuse to fetch or push. Move such settings to the user's global config,
  which sandboxes can't write.
- The trusted URL is read from the repo config at startup. If a previous, crashed run left
  a tampered `remote.origin.url`, setting `AGENTIC_REPO` (checked) or `AGENTIC_PUSH_URL`
  (authoritative) closes that gap.
- Tests (`git-guard.test.ts`) use real git against a local bare remote: planted hooks,
  malicious `core.sshCommand` / `core.fsmonitor` / `credential.helper` / `core.pager`, a
  rewritten `remote.origin.url` + `pushurl`, and `insteadOf` directly and via
  `include.path`. Removing the pins or the check makes them fail.
