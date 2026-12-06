# Harden the orchestrator's git calls against sandbox-written repo config

**Status:** Accepted. Implements #173 (follow-up to #147). The App-token push (#149) is
described in the second addendum below.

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

## Addendum (2026-12-01, #183): no secrets leave for GitHub

The agent sandbox holds its own `CLAUDE_CODE_OAUTH_TOKEN`, and the orchestrator publishes
what the agent produces. `secret-guard.ts` scans each output with `findSecrets` (the secret
values the orchestrator holds, i.e. env vars named `*TOKEN`, `*SECRET`, `*PASSWORD`,
`*PRIVATE_KEY`, `*API_KEY` and the `.sandcastle/.env` OAuth token, plus GitHub/Anthropic
token and private-key shapes):

- **Push:** before pushing `agent/issue-N`, every commit's message and patch on top of
  `origin/<base>` is scanned (`pushUnlessSecrets`). On a hit nothing is pushed and no PR is
  opened. The issue gets a comment (marker `<!-- agentic:secret-blocked -->`) naming the
  kinds found, never the values. It moves from `agent:in-progress` to `ready-for-human` and
  is not retried. The local branch is kept for inspection. A scan error fails the attempt
  without pushing.
- **Memory entries** (feature since removed, ADR-0022) containing secrets were dropped before they were
  posted to the memory issue.
- **Review output** containing secrets is withheld: it becomes `changes-requested` with a
  summary naming only the kinds.

The PR title and body are built by the orchestrator from the issue, not by the agent.

## Addendum (2026-12-02, #149): App-token push, no ssh-agent

The orchestrator's fetches and pushes no longer use the user's ssh-agent (ADR-0026), whose key
reaches every repository and can push workflow files. They authenticate with a short-lived
installation token from an **author GitHub App** installed on this one repository
(`github-app.ts`):

- The App private key (`GITHUB_APP_PRIVATE_KEY_PATH`, a PEM readable by the orchestrator and
  never mounted into sandboxes) signs an RS256 JWT (`GITHUB_APP_ID`). The JWT looks up the
  repo's installation and requests an access token limited to this repository. The token lasts
  one hour; it is cached and refreshed 5 minutes early, so long runs keep working. The App has
  no `workflows` permission, so GitHub rejects a push touching `.github/workflows`.
- The git guard sends the token as `GIT_CONFIG_*` env (`http.https://github.com/.extraheader`),
  not in args and not in any config file, to the `https://github.com/<owner>/<repo>.git` form
  of the trusted URL. It drops `SSH_AUTH_SOCK` from every git call.
- **No fallback.** If the App isn't configured, or a token can't be minted, there is no
  GH_TOKEN or ssh path:
  - at startup the orchestrator refuses to run, pointing at `docs/github-token.md`;
  - before a sandbox starts, or at push time, the issue is parked (comment with marker
    `<!-- agentic:token-mint-failed -->` and the reason, `ready-for-human`, no retry used, the
    local branch kept) and the orchestrator stops gracefully (SIGTERM to itself), since nothing
    else could push either.
- `gh` calls (issues, PRs, labels) still use `GH_TOKEN`; moving them to the App token is
  separate.

## Addendum (2026-12-04): Apps shared between factory repositories

The maintainer may install the same two Apps on several factory repositories instead of one pair
per repository. The orchestrator's token request is unchanged: it names the single repository being
worked on. What widens is the private key, which can mint a token for any repository the App is
installed on. `--apps` accepts only repositories listed literally in `GITHUB_APPS_SHARED_REPOS`,
and still rejects an all-repositories install.
