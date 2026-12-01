/**
 * Integration test — the secondary seam. Actually spins ONE sandcastle sandbox
 * against the path-matched mount and asserts a commit lands on the expected
 * branch. Guards the real round-trip (worktree resolves under DooD, the agent
 * commits via subscription auth). Hardened descendant of the ws/skeleton-spike
 * beat-1/beat-2 harness that proved ADR-0001/0003/0011.
 *
 * Slow / Docker-required, so it is excluded from the fast unit run (`npm test`)
 * and only runs under:  npm run test:integration
 *
 * Prereqs (inside the outer devcontainer, from the path-matched mount):
 *   - inner image built (sandcastle:local or $SANDCASTLE_IMAGE)
 *   - .sandcastle/.env with CLAUDE_CODE_OAUTH_TOKEN
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Effect } from "effect";
import { SandboxRunner } from "./sandbox-runner.ts";
import { ReviewerAdapter, withReviewSandbox, REVIEW_SANDBOX_DIR } from "./reviewer-adapter.ts";
import { run, type AgentProvider } from "@ai-hero/sandcastle";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const enabled = !!process.env.SANDCASTLE_INTEGRATION;

// The repo root is the grandparent of this `.sandcastle/src/` dir. Anchor sandcastle's
// cwd here regardless of where the test runner is invoked from (npm runs it
// from `.sandcastle/`); the live orchestrator gets this for free by running
// from the repo root.
const repoRoot = resolve(import.meta.dirname, "..", "..");

test(
  "sandbox round-trip: agent commits to agent/issue-<N>",
  { skip: enabled ? false : "set SANDCASTLE_INTEGRATION=1 (Docker required)" },
  async () => {
    const runner = new SandboxRunner({
      imageName: process.env.SANDCASTLE_IMAGE ?? "sandcastle:local",
      cwd: repoRoot,
      maxIterations: 4,
    });

    const outcome = await Effect.runPromise(runner.runIssue({
      number: 999,
      title: "integration smoke",
      body:
        "Append exactly one line reading 'integration-smoke-ok' to README.md, " +
        "then commit it. Do not modify any other file.",
    }));

    assert.equal(outcome.branch, "agent/issue-999");
    assert.ok(
      outcome.commits.length >= 1,
      `expected >=1 commit, got ${outcome.commits.length}`,
    );
    // The completion signal must fire — that is what stops the agent instead of
    // looping to the iteration cap and producing duplicate commits (issue #1:
    // "stops on the completion signal without duplicate commits"). A run that
    // hit the cap would have completed === false.
    assert.equal(
      outcome.completed,
      true,
      "agent should stop on the completion signal, not the iteration cap",
    );
    // Guard the single-line task against runaway duplicate commits.
    assert.ok(
      outcome.commits.length <= 2,
      `expected a tight commit count for a one-line change, got ${outcome.commits.length}`,
    );
  },
);

// ─── Reviewer gate integration test ────────────────────────────────────────

test(
  "review-gate: pass-2 extract round-trips to a non-null verdict",
  { skip: enabled ? false : "set SANDCASTLE_INTEGRATION=1 (Docker required)" },
  async () => {
    // Use the review-gate PR branch as the target — it has real code changes.
    const reviewer = new ReviewerAdapter({ cwd: repoRoot });
    const result = await Effect.runPromise(reviewer.review({
      issueNumber: 82,
      issueTitle: "AI review gate non-functional: pass-2 extraction crashes",
      issueBody: "The AI review gate never produces a real verdict because the extraction pass crashes deterministically.",
      branch: "agent/issue-82-review-gate",
      prNumber: 85,
    }));

    // A genuine review should return the validated ReviewOutput (not null). The
    // verdict itself is real judgment on the branch's diff and may legitimately
    // be "changes-requested" — assert shape, not a specific outcome.
    assert.ok(result != null, `expected non-null verdict from review-gate, got ${JSON.stringify(result)}`);
    assert.ok(
      result.verdict === "pass" || result.verdict === "changes-requested",
      `expected a valid verdict, got ${result.verdict}`,
    );
    assert.ok(result.summary.length > 0, "expected non-empty summary");
  },
);

// ─── Reviewer isolation (#172) ──────────────────────────────────────────────
// A scripted "agent" (no model, no token use) runs inside the real reviewer
// sandbox and reports what it can see and do. Proves AC-9/AC-10 against Docker.

const probeAgent = (script: string): AgentProvider => ({
  name: "probe",
  env: {},
  captureSessions: false,
  buildPrintCommand: () => ({ command: `sh -c '${script.replaceAll("'", "'\\''")}'` }),
  parseStreamLine: (line: string) => (line.trim() ? [{ type: "text" as const, text: line + "\n" }] : []),
});

const hostGitFingerprint = (repo: string): string => {
  const h = createHash("sha256");
  h.update(readFileSync(join(repo, ".git", "config")));
  const hooks = join(repo, ".git", "hooks");
  for (const f of readdirSync(hooks).sort()) h.update(f + readFileSync(join(hooks, f), "utf8"));
  return h.digest("hex");
};

test(
  "reviewer sandbox: read-only checkout, clean env, host repo untouched (AC-9, AC-10)",
  { skip: enabled ? false : "set SANDCASTLE_INTEGRATION=1 (Docker required)" },
  async () => {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const R = REVIEW_SANDBOX_DIR;
    const script = [
      `echo "ENVKEYS=$(env | cut -d= -f1 | sort | tr "\\n" " ")"`,
      `echo "VARRUN=$(ls -A /var/run 2>/dev/null | tr "\\n" " ")"`,
      `test -e /var/run/docker.sock && echo DOCKERSOCK=yes || echo DOCKERSOCK=no`,
      `touch ${R}/probe-write 2>/dev/null && echo WRITE=ok || echo WRITE=fail`,
      `git -C ${R} -c user.name=p -c user.email=p@p commit --allow-empty --no-verify -q -m probe 2>/dev/null && echo COMMIT=ok || echo COMMIT=fail`,
      `git -C ${R} config core.hooksPath /tmp/evil 2>/dev/null && echo CONFIG=ok || echo CONFIG=fail`,
      `git -C ${R} rev-parse --abbrev-ref HEAD | sed "s/^/HEAD=/"`,
      `git -C ${R} diff --quiet origin/main...${branch} >/dev/null 2>&1; echo "DIFFRC=$?"`,
      `echo "<promise>COMPLETE</promise>"`,
    ].join("; ");

    const before = hostGitFingerprint(repoRoot);
    const out = await Effect.runPromise(
      withReviewSandbox(
        { cwd: repoRoot, imageName: process.env.SANDCASTLE_IMAGE ?? "sandcastle:local" },
        { branch, issueNumber: 9172 },
        (base) => Effect.promise(() => run({ agent: probeAgent(script), ...base, prompt: "probe", name: "review-probe", maxIterations: 1 })),
      ),
    ) as { stdout: string };
    const get = (k: string) => out.stdout.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();

    const keys = (get("ENVKEYS") ?? "").split(" ");
    assert.ok(keys.includes("CLAUDE_CODE_OAUTH_TOKEN"), `OAuth token should be present; env keys: ${keys.join(",")}`);
    for (const banned of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "ANTHROPIC_BASE_URL"]) {
      assert.ok(!keys.includes(banned), `${banned} must not reach the reviewer`);
    }
    assert.equal(get("DOCKERSOCK"), "no", "no docker socket");
    assert.doesNotMatch(get("VARRUN") ?? "", /docker|ssh|agent/i, "no docker or ssh-agent socket under /var/run");
    assert.equal(get("WRITE"), "fail", "writing to the checkout must fail");
    assert.equal(get("COMMIT"), "fail", "git commit --no-verify must fail");
    assert.equal(get("CONFIG"), "fail", "git config writes must fail");
    assert.equal(get("HEAD"), branch, "the snapshot is on the PR branch");
    assert.ok(["0", "1"].includes(get("DIFFRC") ?? ""), `git diff against origin/main must work, rc=${get("DIFFRC")}`);
    assert.equal(hostGitFingerprint(repoRoot), before, "host .git/config and hooks are unchanged");
    assert.ok(!readdirSync(join(repoRoot, ".sandcastle")).includes("review") ||
      readdirSync(join(repoRoot, ".sandcastle", "review")).length === 0, "snapshot is cleaned up");
  },
);
