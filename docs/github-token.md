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

With `AGENTIC_PIPELINE=1` (ADR-0034) the token must also read a PR's check results and
Actions job logs. A classic token's `repo` scope covers this. For a fine-grained PAT add
Actions and Commit statuses: read; that combination has not been verified yet. If checks
cannot be read, the orchestrator logs it and leaves the PR alone.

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

## The two GitHub Apps

The factory uses two Apps, installed **only** on factory repositories (nothing else the maintainer
owns is reachable). By default that is this repository alone. Creating and installing them is
manual; `scripts/setup-gh-token.sh --apps` then verifies the result.

| App | Used for | Repository permissions (exactly) |
|---|---|---|
| **author** (`<owner>-factory-push`) | the orchestrator's fetch and push of agent branches | Contents: read and write. Pull requests: read and write. Issues: read and write. Metadata: read (automatic). **No `workflows`**, so a push touching `.github/workflows` is rejected by GitHub. |
| **reviewer** (`<owner>-factory-review`) | posting formal PR reviews (REQUEST_CHANGES / APPROVE) as the reviewer App, so GitHub accepts them even though the same run authored the PR | Pull requests: read and write. Metadata: read (automatic). Nothing else: no contents, no issues. |

### Create and install each App

For each App, as the repository owner:

1. GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.
2. Name it as in the table (names are global; add a suffix if taken). Homepage URL: this repository's URL.
3. **Uncheck Webhook → Active** (the orchestrator polls; no webhook is needed).
4. Set the repository permissions from the table and nothing else (no organisation or account permissions, no events). Under *Where can this GitHub App be installed?* choose **Only on this account**.
5. Create it, note the **App ID**, then **Generate a private key** (a `.pem` file downloads).
6. **Install App** → your account → **Only select repositories** → this repository.
7. Move the key to `.sandcastle/github-app.pem` (author) or `.sandcastle/github-reviewer-app.pem` (reviewer), `chmod 600` it, and put the ids and paths in `.sandcastle/orchestrator.env` (gitignored; never in `.sandcastle/.env`, which sandboxes see):

```sh
GITHUB_APP_ID=…
GITHUB_APP_PRIVATE_KEY_PATH=.sandcastle/github-app.pem
GITHUB_REVIEWER_APP_ID=…
GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH=.sandcastle/github-reviewer-app.pem
```

`.sandcastle/*.pem` is gitignored. Keys and ids live only in these files (TR-4).

### Verify

```sh
scripts/setup-gh-token.sh --apps
```

It signs in as each App with its key and exits 0 only if **both** are installed on this repository
with exactly the permissions above, on "Only select repositories" and on no repository other than
this one and those listed in `GITHUB_APPS_SHARED_REPOS`.
Otherwise it exits non-zero and names each problem, for example `unexpected permission workflows`,
`also installed on: owner/other`, `the App is not installed on owner/repo`, or
`GITHUB_REVIEWER_APP_ID not set`. It reads, and mints one installation token per App; it changes
nothing on GitHub, and prints no key or token.

### Sharing the Apps with another factory repository

One pair of Apps can serve several repositories:

1. In each App's settings: **Install App** → **Configure** → add the repository (keep **Only select repositories**).
2. In every checkout that runs the orchestrator, `.sandcastle/orchestrator.env` needs the App ids and
   key paths, and lists the *other* repositories:

   ```sh
   GITHUB_APPS_SHARED_REPOS=owner/second-repo   # comma-separated, no wildcards
   ```

3. Give that checkout's `GH_TOKEN` access to its repository, and run `scripts/setup-gh-token.sh --apps` there.

The token the orchestrator mints is still limited to the repository it is working on, and lasts one
hour. The private key is not: whoever holds it can mint a token for **any** repository the App is
installed on. Sharing trades that isolation for not running a second pair of Apps.

## Pushes: the author GitHub App

The orchestrator fetches and pushes with a short-lived token from a GitHub App, limited to the
repository it works on, so a run's token can't reach other repositories and can't push workflow
files. It
**refuses to start without it** (no ssh or `GH_TOKEN` fallback for pushes).

Create the author App as described above, then set, in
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

The **reviewer** App (Pull requests: write only) is used to post formal `REQUEST_CHANGES` or `APPROVE`
reviews on PRs. Because the author App opened the PR, the orchestrator's own token cannot post a formal
review on it (GitHub returns HTTP 422 for self-reviews). With the reviewer App configured, the review
is submitted as the reviewer App identity instead. If the reviewer App is not configured, the
orchestrator falls back to a plain PR comment carrying the same feedback.

A passing review is submitted as `APPROVE`, pinned to the reviewed commit, so the App's earlier
request for changes does not stay on the PR. Without the reviewer App a passing review posts nothing.
Whether GitHub counts this approval towards a repository's required approvals has not been checked
(#292); if it does, the factory satisfies that rule itself.

With `AGENTIC_PIPELINE=1`, the reviewer App's installation is verified at startup and any problems are
logged as warnings — startup is never refused for reviewer App issues.
