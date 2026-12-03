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
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
    // The reviewer needs a branch with a real diff. It used to point at a PR branch
    // (agent/issue-82-review-gate) that was deleted after merge, so the test rotted. Build a
    // throwaway local branch instead: the review snapshot clones this repo, so a local branch is
    // what `origin/<branch>` resolves to there. Made in a temporary worktree so the developer's
    // checkout and index are never touched.
    const branch = "agent/issue-9182-review-gate-fixture";
    const wt = mkdtempSync(join(tmpdir(), "review-gate-fixture-"));
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const cleanup = () => {
      try { git(repoRoot, "worktree", "remove", "--force", wt); } catch { /* already gone */ }
      try { git(repoRoot, "branch", "-D", branch); } catch { /* not created */ }
      rmSync(wt, { recursive: true, force: true });
    };
    cleanup();
    let result;
    try {
      git(repoRoot, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
      writeFileSync(
        join(wt, "docs", "review-gate-fixture.md"),
        "# Review gate fixture\n\nA small documentation-only change so the reviewer has a real diff.\nThe retry limit is two attempts per issue.\n",
      );
      git(wt, "add", "docs/review-gate-fixture.md");
      git(wt, "commit", "-q", "-m", "docs: add a review gate fixture note (#9182)");

      const reviewer = new ReviewerAdapter({ cwd: repoRoot });
      result = await Effect.runPromise(reviewer.review({
        issueNumber: 9182,
        issueTitle: "Add a short note about the retry limit",
        issueBody: "Add a documentation note that states the retry limit.",
        branch,
        prNumber: 9182,
      }));
    } finally {
      cleanup();
    }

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

// ─── Sandbox resource limits (#151, AC-21) ──────────────────────────────────
// Small limits so the test is cheap: the cgroup caps must be set, a pids flood
// must be stopped, and a memory hog must be OOM-killed inside the container
// while this (orchestrator-side) process carries on.

test(
  "sandbox limits: cgroup caps applied; pids flood and memory hog are contained (AC-21)",
  { skip: enabled ? false : "set SANDCASTLE_INTEGRATION=1 (Docker required)" },
  async () => {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const script = [
      `echo "PIDSMAX=$(cat /sys/fs/cgroup/pids.max)"`,
      `echo "MEMMAX=$(cat /sys/fs/cgroup/memory.max)"`,
      `echo "CPUMAX=$(cat /sys/fs/cgroup/cpu.max)"`,
      // Try to hold 200 short sleepers under a 64-pid cap. Node handles the
      // failed forks (EAGAIN) itself, so the probe shell isn't the one starved.
      `node -e "const {spawn}=require('child_process');let ok=0,fail=0,done=0;for(let i=0;i<200;i++){try{const c=spawn('sleep',['2']);c.on('spawn',()=>ok++);c.on('error',()=>{fail++;if(++done===200)out()});c.on('exit',()=>{if(++done===200)out()})}catch(e){fail++;if(++done===200)out()}}function out(){console.log('SPAWNED='+ok);console.log('REFUSED='+fail)}"`,
      // Allocate far past the 64 MiB cap; the kernel must kill it (137).
      `node -e "const a=[];for(;;)a.push(Buffer.alloc(1<<20,1))" >/dev/null 2>&1; echo "OOMRC=$?"`,
      `echo "SURVIVED=yes"`,
      `echo "<promise>COMPLETE</promise>"`,
    ].join("; ");

    const out = await Effect.runPromise(
      withReviewSandbox(
        { cwd: repoRoot, imageName: process.env.SANDCASTLE_IMAGE ?? "sandcastle:local", limits: { cpus: 1, memory: "64m", pidsLimit: 64 } },
        { branch, issueNumber: 9151 },
        (base) => Effect.promise(() => run({ agent: probeAgent(script), ...base, prompt: "probe", name: "limits-probe", maxIterations: 1 })),
      ),
    ) as { stdout: string };
    const get = (k: string) => out.stdout.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim();

    assert.equal(get("PIDSMAX"), "64");
    assert.equal(get("MEMMAX"), String(64 * 1024 * 1024));
    assert.match(get("CPUMAX") ?? "", /^100000 100000$/, "1 CPU = 100000/100000 µs");
    assert.ok(Number(get("SPAWNED")) < 64, `concurrent spawns must stay under the cap, got ${get("SPAWNED")}`);
    assert.ok(Number(get("REFUSED")) > 0, "spawns beyond the cap must be refused");
    assert.equal(get("OOMRC"), "137", "the memory hog must be OOM-killed (SIGKILL)");
    assert.equal(get("SURVIVED"), "yes", "the container's other processes keep running");
  },
);
