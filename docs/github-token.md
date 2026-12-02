# GitHub token for the orchestrator

`afk` / `hitl` need a GitHub token for the **orchestrator process only** (its `gh` calls).
It lives in `.sandcastle/orchestrator.env` (gitignored), never in `.sandcastle/.env`, so it is
not injected into the inner sandboxes — the implementing agent never sees it.

## What the token is used for

| Operation | Where | Needs |
|-----------|-------|-------|
| List / view / edit / comment / create issues; apply `ready-for-agent`, `agent:*` labels | `issue-source`, `attempts` | Issues: write |
| Create labels idempotently on startup | `main` | Issues: write |
| List / view / diff / create / merge PRs | `main`, `reviewer-adapter` | Pull requests: write, Contents: write (merge) |
| Read branch protection / rulesets (merge preflight) | `preflight` | Administration: read (or repo admin) |

Fetching and pushing the agent's branch is **not** done with this token: it uses a GitHub App
installation token (see [Pushes: the author GitHub App](#pushes-the-author-github-app) below).
The ssh-agent is no longer used by the orchestrator (ADR-0031).

## Required permissions

**Fine-grained PAT (recommended)** — scoped to this one repository:

- Issues: Read and write
- Pull requests: Read and write
- Contents: Read and write
- Administration: Read (without it the preflight cannot read branch protection and refuses to merge)
- Metadata: Read (automatic)

**Classic / OAuth token** — the `repo` scope (plus `workflow` if a run touches
`.github/workflows`). This is what `gh auth token` returns. It works, but it carries every
scope of your login across all your repositories, and `gho_` tokens do not expire — avoid it
for unattended runs.

## Create it

```sh
scripts/setup-gh-token.sh --fine-grained   # recommended: guided, repo-scoped, 90-day expiry
scripts/setup-gh-token.sh                  # quick: reuse your `gh auth token`
scripts/setup-gh-token.sh --check          # verify whatever is in orchestrator.env
```

GitHub has no API for minting fine-grained PATs, so `--fine-grained` opens a pre-filled
creation page (name, description, expiry, permissions — if GitHub ignores any pre-fill, set
them as listed above and choose **Only select repositories → this repo**), then reads the
pasted token silently. In every mode the script then verifies the token against the real
operations above and, only if they pass, writes `GH_TOKEN=` into the env file (mode 600). The
token is never printed.

Options: `--repo owner/name`, `--env-file PATH`.

## Verify and rotate

`scripts/setup-gh-token.sh --check` reports the token type, scopes and expiry (when GitHub
returns them), repository permissions, and whether issues, labels, PRs and branch protection
are reachable. Re-run it before a long `afk` run. To rotate, revoke the old token in GitHub
settings and re-run the script; there is nothing else to change.

For a shared or long-lived deployment, a GitHub App installation token (Issues, Pull requests,
Contents write; Administration read) avoids tying the automation to a person — set it as
`GH_TOKEN` the same way.

## Pushes: the author GitHub App

The orchestrator fetches and pushes with a short-lived token from a GitHub App installed on this
one repository, so a run can't reach your other repositories and can't push workflow files. It
**refuses to start without it** (no ssh or `GH_TOKEN` fallback for pushes).

Create the App (author) with these repository permissions and **no** `workflows` permission:
Contents: Read and write; Pull requests: Read and write; Issues: Read and write; Metadata: Read.
Install it on this repository only, and generate a private key. Then set, in
`.sandcastle/orchestrator.env` (gitignored; never in `.sandcastle/.env`, which sandboxes see):

```sh
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=.sandcastle/github-app.pem   # relative to the repo root, or absolute; mode 600
```

`.sandcastle/*.pem` is gitignored. The orchestrator mints a token at startup (and refuses to run
if it can't), refreshes it before the one-hour expiry, and sends it to git through an env var
scoped to github.com. If a token can't be minted later, the issue being worked is parked with a
comment (`ready-for-human`, no retry used) and the orchestrator stops; fix the App or key, restart,
and re-label the issue `ready-for-agent`.

A separate **reviewer** App (Pull requests: write only) is planned for posting reviews (M3); it is
not used yet. See #148.
