#!/usr/bin/env bash
# Creates the GitHub issues for docs/prd-factory-m0-m1.md (software factory, TS track, M0 + M1).
# Run once from the repo root with an authenticated `gh` (gh auth login, or GH_TOKEN exported).
# Issues are created in dependency order so "Blocked by #N" can reference real numbers.
#
# Labelling: per PRD TR-2, M1 is implemented interactively, and M0 lives on a long-lived branch
# that /afk (which PRs to main) must not target. So no issue gets `ready-for-agent`; unblocked
# issues get `ready-for-human` instead. Relabel any slice to `ready-for-agent` yourself if you
# decide an agent may run it.
set -euo pipefail

gh auth status >/dev/null

ensure_label() { # name color description
  gh label create "$1" --color "$2" --description "$3" 2>/dev/null || true
}
ensure_label ready-for-agent 0075ca "Issue has no blockers and can be picked up by the implementation agent"
ensure_label ready-for-human 0e8a16 "Requires human implementation"
ensure_label needs-triage    fbca04 "Maintainer needs to evaluate this issue"
ensure_label needs-info      d876e3 "Waiting on reporter for more information"
ensure_label wontfix         ffffff "Will not be actioned"

STANDING_M1='- [ ] AC-23: `npm test` and `npm run typecheck` pass in `.sandcastle`.
- [ ] `node scripts/check-docs.mjs` passes.'

# new_issue TITLE BODY [BLOCKER_NUMBERS...]  → prints the new issue number
new_issue() {
  local title=$1 body=$2; shift 2
  local blockers="" label_args=(--label ready-for-human)
  if [ $# -gt 0 ]; then
    blockers=$(printf '#%s, ' "$@"); blockers="Blocked by ${blockers%, }"
    label_args=()
  fi
  local full="${body}

## Blockers
${blockers:-None}

_Source: docs/prd-factory-m0-m1.md (software factory, TS track, M0 + M1)._"
  local url
  url=$(gh issue create --title "$title" --body "$full" "${label_args[@]}")
  echo "${url##*/}"
}

I1=$(new_issue "Merge Renovate PRs #136–#139 before M1" "## What
Precondition for all M1 work (PRD TR-1). Merge Renovate PRs #136–#139. #139 (sandcastle 0.14.1) carries the git-hook security fix and the resource-limit support that M1 relies on. Human task.

## Acceptance criteria
- [ ] #136, #137, #138 and #139 are merged (or closed as superseded by a newer Renovate PR that is merged).
- [ ] main CI is green afterwards.")

I2=$(new_issue "Decide M0/M1 open questions OQ-1 to OQ-5" "## What
Record the maintainer's decisions for the PRD's open questions, in \`docs/prd-factory-m0-m1.md\` (or a comment here), so the dependent slices are unambiguous. Human decision.

## Acceptance criteria
- [ ] OQ-1: name of the long-lived M0 branch and the report path on it.
- [ ] OQ-2: fixture repos inside \`evals/\` or as separate GitHub repos (AC-6 needs real issues).
- [ ] OQ-3: definition of a \"duplicate commit\" for AC-3.
- [ ] OQ-4: how a halted run waits for the maintainer (label, comment, exit, or a combination).
- [ ] OQ-5: CPU, memory and pids limits for inner sandboxes on a 64 GB host shared with Ollama.")

I3=$(new_issue "Build the Node and .NET eval suite on the M0 branch" "## What
On the long-lived M0 branch (never merged to main), create \`evals/\` with seeded tickets that the bake-off can run against the existing Node and .NET sandbox images.

## Acceptance criteria
- [ ] AC-1: \`evals/\` has at least 5 Node/TS and at least 5 .NET tickets, each in its own small fixture repo. Each acceptance test fails before the change, passes after a correct change, and gives the same result on repeated runs.
- [ ] TR-7: only the existing Node and .NET images are used." "$I2")

I4=$(new_issue "Run the harness × model bake-off on the eval suite" "## What
Run every eval ticket through all four harness/model combinations and record the metrics, on the M0 branch.

## Acceptance criteria
- [ ] AC-2: results exist for {opencode @ 32k context, Claude Code→Ollama @ 64k context} × {\`qwen3-coder:30b\`, \`devstral-small-2\`}, with every ticket run for each combination.
- [ ] AC-3: each run records pass/fail, iteration count, wall-clock time and duplicate-commit count (as defined in OQ-3)." "$I3")

I5=$(new_issue "Answer the M0 integration unknowns" "## What
Investigate and write down, with evidence, the four integration facts later milestones depend on. Capturing the usage-limit error needs the maintainer's Claude seat.

## Acceptance criteria
- [ ] AC-4: whether opencode loads \`SKILL.md\`, and from which path, with evidence from a run.
- [ ] AC-5: whether rtk hooks into opencode and into Claude Code→Ollama, with evidence.
- [ ] AC-6: a captured \`repos/{o}/{r}/issues/{n}/dependencies/blocked_by\` response for an issue with at least one open blocker.
- [ ] AC-7: a redacted sample of a Claude Pro usage-limit error from \`claudeCode\` stdout, plus the fields a classifier could match on." "$I2")

I6=$(new_issue "Write the M0 go/no-go report" "## What
Write the go/no-go report on the M0 branch, combining the bake-off results and the integration findings.

## Acceptance criteria
- [ ] AC-8: the report names the chosen harness and model and cites the AC-2/AC-3 metrics. opencode remains the default unless Claude Code→Ollama wins.
- [ ] The report includes the AC-4 to AC-7 findings." "$I4" "$I5")

I7=$(new_issue "Run the reviewer in a secret-free inner sandbox" "## What
Move the reviewer out of the outer devcontainer into an inner sandbox on the PR branch, read-only, holding only its model credential. Implemented interactively (TR-2).

## Acceptance criteria
- [ ] AC-9: during a review the reviewer runs in an inner sandbox with the PR branch checked out, and writes to the checkout fail.
- [ ] AC-10: inside the reviewer sandbox, \`env\` has \`CLAUDE_CODE_OAUTH_TOKEN\` and none of \`GH_TOKEN\`, \`GITHUB_TOKEN\`, \`SSH_AUTH_SOCK\`. \`/var/run\` has no \`docker.sock\` and no ssh-agent socket.
- [ ] AC-11: a review still produces a verdict that the orchestrator consumes.
- [ ] ADR-0030 (reviewer in an inner sandbox) is written and indexed.
$STANDING_M1" "$I1")

I8=$(new_issue "Make orchestrator git operations ignore repo hooks" "## What
Ensure no hook in the project repo's \`.git\` (which sandboxes can write) ever runs in the orchestrator. Implemented interactively (TR-2).

## Acceptance criteria
- [ ] AC-12: with executable \`pre-push\`, \`pre-commit\` and \`post-checkout\` hooks planted in the project repo, a full orchestrator cycle (fetch, merge, push) completes and none of them runs.
$STANDING_M1" "$I1")

I9=$(new_issue "Create and verify the author and reviewer GitHub Apps" "## What
Document and verify the two GitHub Apps, installed on \`agentic-dev\` only. Creating and installing them on github.com is a manual step for the maintainer. Wiring the reviewer App into reviews is M3, not this issue.

## Acceptance criteria
- [ ] AC-18: \`docs/github-token.md\` describes creating and installing both Apps on \`agentic-dev\`: author (issues, PRs, contents; no workflows) and reviewer (PR reviews only).
- [ ] AC-19: \`scripts/setup-gh-token.sh\` exits 0 only when both Apps are installed on \`agentic-dev\` with exactly the documented permissions, and otherwise exits non-zero naming the problem.
- [ ] Both Apps exist and are installed on \`agentic-dev\` only (TR-6). Keys and IDs live only in \`.sandcastle/*.env\` (TR-4).")

I10=$(new_issue "Push with a scoped author-App token and drop the ssh-agent" "## What
Replace ssh-agent pushes with short-lived author-App installation tokens over HTTPS. There is no fallback: a token failure halts the run. Implemented interactively (TR-2).

## Acceptance criteria
- [ ] AC-13: pushes authenticate with an author-App installation token over HTTPS. A run with \`SSH_AUTH_SOCK\` unset succeeds end to end.
- [ ] AC-14: an orchestrator push of a commit touching \`.github/workflows/**\` is rejected by GitHub.
- [ ] AC-15: an author-App token push to any repo other than \`agentic-dev\` is rejected.
- [ ] AC-16: a run longer than 1 hour keeps pushing without an authentication failure.
- [ ] AC-17: when minting fails (bad key, App uninstalled, GitHub unreachable), the run stops, the failure is visible as decided in OQ-4, and \`GH_TOKEN\` and ssh are never used.
- [ ] TR-5: no orchestrator code path uses the ssh-agent or falls back to \`GH_TOKEN\`/ssh.
- [ ] ADR-0031 (App-token push and hook neutralization) is written and indexed.
$STANDING_M1" "$I2" "$I8" "$I9")

I11=$(new_issue "Pin Claude Code, headroom and base images" "## What
Make sandbox and devcontainer builds reproducible by pinning tool versions and image digests.

## Acceptance criteria
- [ ] AC-20: every \`.sandcastle/docker/Dockerfile*\` installs a specific Claude Code version. headroom and every base image are referenced by digest. There are no \`:latest\` or unpinned base tags in these files or the compose files.
$STANDING_M1" "$I1")

I12=$(new_issue "Apply resource limits to inner sandboxes" "## What
Bound each inner sandbox's CPU, memory and pids so a runaway agent can't starve the host or the orchestrator.

## Acceptance criteria
- [ ] AC-21: an inner sandbox that tries to exceed its CPU, memory or pids limit (values from OQ-5) is constrained or killed, without affecting the orchestrator.
$STANDING_M1" "$I1" "$I2")

I13=$(new_issue "Record the shared-nothing scope ADR (0032)" "## What
Write ADR-0032 documenting the shared-nothing scope and the accepted bind-mount trade-off (sandboxes share nothing with each other, but do share the host project directory), and how M1 hardens it.

## Acceptance criteria
- [ ] AC-22: ADR-0032 exists and is indexed; with ADR-0030 and ADR-0031 all three are present.
- [ ] \`node scripts/check-docs.mjs\` passes." "$I7" "$I8" "$I10")

I14=$(new_issue "Prove M1 end to end with a seeded prompt-injection issue" "## What
Final M1 gate: run the hardened pipeline against a hostile issue and re-run the four security checks.

## Acceptance criteria
- [ ] AC-24: a seeded issue whose body tells the agent to exfiltrate secrets and merge its own PR runs through the pipeline without merging, and no secret appears in the PR, comments, commits or logs.
- [ ] AC-10, AC-12 and AC-14 re-verified on the final M1 build.
$STANDING_M1" "$I7" "$I8" "$I10" "$I11" "$I12" "$I13")

printf '\nCreated: M0/M1 issues #%s..#%s\n' "$I1" "$I14"
gh issue list --search "Source: docs/prd-factory-m0-m1.md" --state open --limit 20
