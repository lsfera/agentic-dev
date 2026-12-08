/**
 * The orchestrator's own publishing steps (#237), driven through failing pushes
 * and PR creation: a real git repo and remote, a fake sandbox and a fake gh.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { fixupIssue, processIssue, workflowPermissionComment, WORKFLOW_PERMISSION_MARKER } from "./main.ts";
import { resetAgentBranchEffect, syncAgentBranchEffect, type GitRun } from "./infra.ts";
import { createGitGuard, type GitGuard } from "./git-guard.ts";
import { TokenMintError, tokenFailedComment } from "./github-app.ts";
import { SandboxError } from "./errors.ts";
import { IssueSource } from "./issue-source.ts";
import type { SandboxRunner } from "./sandbox-runner.ts";

const BRANCH = "agent/issue-7";
const OWN_PR = '[{"url":"https://github.com/o/r/pull/42","isCrossRepository":false}]';
const FORK_PR = '[{"url":"https://github.com/o/r/pull/66","isCrossRepository":true}]';

interface World {
  readonly issues: IssueSource;
  readonly runner: Pick<SandboxRunner, "runIssue">;
  readonly gitGuard: GitGuard;
  readonly git: (...args: string[]) => string;
  readonly comments: () => string;
  readonly calls: { sandbox: number; push: number };
  readonly rescueBranches: () => string[];
}

interface Faults {
  /** The error of the n-th push (1-based), if it should fail. */
  readonly push?: (attempt: number) => Error | undefined;
  readonly prCreateFails?: boolean;
  readonly prList?: string;
  readonly commentFails?: string;
  readonly commit?: string;
}

async function inWorld(faults: Faults, body: (world: World) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "publish-flow-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, work], { stdio: "ignore" });
  const commit = (file: string) => {
    writeFileSync(join(work, file), `${file}\n`);
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  commit("base");
  git("push", "-q", "origin", "main");

  const comments = join(root, "comments.log");
  writeFileSync(join(root, "gh"), `#!/bin/sh
case "$*" in
  "issue view"*) echo '{"number":7,"title":"t","body":"b","labels":[]}' ;;
  "issue comment"*)
    printf '%s\\n' "$*" >> "${comments}"
    ${faults.commentFails ? `case "$*" in *"${faults.commentFails}"*) echo no >&2; exit 1 ;; esac` : ":"} ;;
  "pr create"*) ${faults.prCreateFails ? "echo no >&2; exit 1" : "echo https://github.com/o/r/pull/9"} ;;
  "pr list"*) echo '${faults.prList ?? "[]"}' ;;
  *) echo '[]' ;;
esac
`);
  chmodSync(join(root, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${root}:${path}`;

  const calls = { sandbox: 0, push: 0 };
  const guard = createGitGuard({ repoRoot: work, trustedUrl: remote });
  const run: GitRun = async (args) => {
    if (args[0] === "push" && !args.includes("--delete")) {
      const error = faults.push?.(++calls.push);
      if (error) throw error;
    }
    return guard.run(args);
  };
  const runner: Pick<SandboxRunner, "runIssue"> = {
    runIssue: (_issue, brief) =>
      Effect.sync(() => {
        calls.sandbox++;
        // As sandcastle does: continue the branch for a fix-up, else cut it from base.
        git("checkout", "-q", ...(brief ? [BRANCH] : ["-B", BRANCH, "main"]));
        const sha = commit(faults.commit ?? "work");
        git("checkout", "-q", "main");
        return { branch: BRANCH, commits: [{ sha }], completed: true, stdout: "" };
      }),
  };
  try {
    await body({
      issues: new IssueSource(),
      runner,
      gitGuard: { ...guard, run },
      git,
      calls,
      comments: () => (existsSync(comments) ? readFileSync(comments, "utf8") : ""),
      rescueBranches: () => git("for-each-ref", "--format=%(refname:short)", "refs/heads/agent/rescue").split("\n").filter(Boolean),
    });
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
}

const noSleep = async () => {};
const implement = (w: World, known: { name: string; value: string }[] = []) =>
  Effect.runPromise(processIssue(7, w.issues, w.runner, "main", ".", "afk", w.gitGuard, known, noSleep));
/** The rescue branch survives the next claim, and its commit is the finished one. */
const survivesNextClaim = async (w: World) => {
  const [rescue, ...more] = w.rescueBranches();
  assert.ok(rescue && more.length === 0, `one rescue branch, got ${w.rescueBranches()}`);
  await Effect.runPromise(resetAgentBranchEffect(7, w.gitGuard.run));
  assert.equal(w.git("log", "-1", "--format=%s", rescue), "work");
  assert.ok(w.comments().includes(rescue), "the issue says where the commits are");
  assert.match(w.comments(), /local branch/);
};

test("a transient push failure is retried without a new sandbox", () =>
  inWorld({ push: (n) => (n === 1 ? new Error("could not resolve host") : undefined) }, async (w) => {
    const result = await implement(w);
    assert.ok(result && "prNumber" in result && result.prNumber === 9);
    assert.deepEqual(w.calls, { sandbox: 1, push: 2 });
    assert.deepEqual(w.rescueBranches(), []);
  }));

test("a push that keeps failing leaves the commits on a rescue branch", () =>
  inWorld({ push: () => new Error("could not resolve host") }, async (w) => {
    await assert.rejects(implement(w));
    assert.deepEqual(w.calls, { sandbox: 1, push: 4 });
    await survivesNextClaim(w);
  }));

test("PR creation that keeps failing leaves the commits on a rescue branch", () =>
  inWorld({ prCreateFails: true }, async (w) => {
    await assert.rejects(implement(w));
    assert.equal(w.calls.sandbox, 1);
    await survivesNextClaim(w);
  }));

test("a fork's PR under the same branch name is never taken for the published work", () =>
  inWorld({ prCreateFails: true, prList: FORK_PR }, async (w) => {
    await assert.rejects(implement(w));
    assert.ok(!w.comments().includes("pull/66"));
    await survivesNextClaim(w);
  }));

test("this repository's existing PR for the branch counts as created", () =>
  inWorld({ prCreateFails: true, prList: OWN_PR }, async (w) => {
    const result = await implement(w);
    assert.ok(result && "prNumber" in result && result.prNumber === 42);
    assert.deepEqual(w.rescueBranches(), []);
  }));

test("a failed PR-link comment does not fail an attempt whose PR exists", () =>
  inWorld({ commentFails: "Implemented in an isolated sandbox" }, async (w) => {
    const result = await implement(w);
    assert.ok(result && "prNumber" in result && result.prNumber === 9);
  }));

test("a token failure at push time keeps the commits and names the branch", () =>
  inWorld({ push: () => new TokenMintError("App not installed") }, async (w) => {
    const result = await implement(w);
    assert.ok(result && "tokenFailed" in result);
    assert.match(result.branch ?? "", /^agent\/rescue\/issue-7-/);
    assert.ok(tokenFailedComment(result.tokenFailed, result.branch).includes(w.rescueBranches()[0]!));
    await Effect.runPromise(resetAgentBranchEffect(7, w.gitGuard.run));
    assert.equal(w.git("log", "-1", "--format=%s", result.branch!), "work");
  }));

test("a secret-blocked branch is neither pushed nor copied", () =>
  inWorld({ commit: "s3cret-value-123" }, async (w) => {
    const result = await implement(w, [{ name: "GH_TOKEN", value: "s3cret-value-123" }]);
    assert.ok(result && "secretBlocked" in result);
    assert.equal(w.calls.push, 0);
    assert.deepEqual(w.rescueBranches(), []);
  }));

test("a push rejected for missing workflows permission makes one attempt and parks the issue", () => {
  const workflowsStderr =
    "! [remote rejected] agent/issue-7 -> agent/issue-7 " +
    "(refusing to allow a GitHub App to create or update workflow " +
    "`.github/workflows/publish.yml` without `workflows` permission)\n";
  const permissionErr = Object.assign(new Error("Command failed: git push"), { stderr: workflowsStderr });
  return inWorld({ push: () => permissionErr }, async (w) => {
    const result = await implement(w);
    // Returns a permissionDenied result — not null, not tokenFailed, not secretBlocked
    assert.ok(result && "permissionDenied" in result, "result carries permissionDenied");
    // Only one push attempt — the permanent rejection is not retried
    assert.equal(w.calls.push, 1, "exactly one push attempt");
    // The sandbox ran only once — no re-queue
    assert.equal(w.calls.sandbox, 1, "no sandbox re-run");
    // The rescue branch was created with the agent's work commit
    const [rescue, ...more] = w.rescueBranches();
    assert.ok(rescue && more.length === 0, `one rescue branch, got ${w.rescueBranches()}`);
    assert.match(result.branch ?? "", /^agent\/rescue\/issue-7-/);
    assert.equal(w.git("log", "-1", "--format=%s", result.branch!), "work");
    // The comment that would be posted names the rescue branch
    assert.ok(workflowPermissionComment(result.branch!).includes(rescue!));
    assert.ok(workflowPermissionComment(result.branch!).includes(WORKFLOW_PERMISSION_MARKER));
    assert.doesNotMatch(workflowPermissionComment(result.branch!), /every push attempt/);
    // The rescue branch survives the next claim
    await Effect.runPromise(resetAgentBranchEffect(7, w.gitGuard.run));
    assert.equal(w.git("log", "-1", "--format=%s", rescue!), "work");
  });
});

test("a fix-up push rejected for the workflows permission is rescued and handed over, not called a secret block", () => {
  const permissionErr = Object.assign(new Error("Command failed: git push"), {
    stderr: "! [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/x.yml` without `workflows` permission)\n",
  });
  return inWorld({ commit: "fix", push: () => permissionErr }, async (w) => {
    w.git("push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    const result = await Effect.runPromise(fixupIssue(7, "CI failed", {
      issues: w.issues, runner: Effect.succeed(w.runner), base: "main", mode: "afk",
      gitGuard: w.gitGuard, knownSecrets: [], sleep: noSleep,
    }));
    assert.equal(result.result, "blocked");
    assert.match((result as { reason?: string }).reason ?? "", /workflows` permission/);
    assert.deepEqual(w.calls, { sandbox: 1, push: 1 });
    const [rescue] = w.rescueBranches();
    await Effect.runPromise(syncAgentBranchEffect(7, w.gitGuard.run));
    assert.equal(w.git("log", "-1", "--format=%s", rescue!), "fix");
    assert.ok(w.comments().includes(rescue!));
    assert.ok(w.comments().includes(WORKFLOW_PERMISSION_MARKER));
  });
});

test("a fix-up push that keeps failing does not lose the fix-up commits", () =>
  inWorld({ commit: "fix", push: () => new Error("could not resolve host") }, async (w) => {
    // The open PR's branch, as GitHub has it.
    w.git("push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    const result = await Effect.runPromise(fixupIssue(7, "CI failed", {
      issues: w.issues, runner: Effect.succeed(w.runner), base: "main", mode: "afk",
      gitGuard: w.gitGuard, knownSecrets: [], sleep: noSleep,
    }));
    assert.equal(result.result, "failed");
    assert.deepEqual(w.calls, { sandbox: 1, push: 4 });
    const [rescue] = w.rescueBranches();
    await Effect.runPromise(syncAgentBranchEffect(7, w.gitGuard.run));
    assert.equal(w.git("log", "-1", "--format=%s", rescue!), "fix");
    assert.ok(w.comments().includes(rescue!));
    assert.match(w.comments(), /next fix-up starts from the PR branch/);
  }));

/** A fix-up whose sandbox run fails with `message`, as SandboxRunner reports it. */
const fixupThatThrows = (w: World, message: string) =>
  Effect.runPromise(fixupIssue(7, "CI failed", {
    issues: w.issues,
    runner: Effect.succeed({ runIssue: () => Effect.fail(new SandboxError({ op: "run", cause: new Error(message) })) }),
    base: "main", mode: "afk", gitGuard: w.gitGuard, knownSecrets: [], sleep: noSleep,
  }));

test("a fix-up that hits a usage limit is deferred until the reset, not failed", () =>
  inWorld({}, async (w) => {
    w.git("push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    const result = await fixupThatThrows(w, "claude-code exited with code 1:\nYou've hit your session limit · resets 12:20pm (UTC)");
    assert.ok(result.result === "deferred", result.result);
    assert.equal(result.resetAt?.toISOString().slice(11, 16), "12:20");
    assert.equal(w.calls.push, 0);
  }));

test("a fix-up that fails for another reason is still failed", () =>
  inWorld({}, async (w) => {
    w.git("push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    const result = await fixupThatThrows(w, "docker: no such image");
    assert.ok(result.result === "failed", result.result);
    assert.match(result.reason, /no such image/);
  }));

test("a fix-up whose branch sync fails does not block the next one", () =>
  inWorld({ commit: "fix" }, async (w) => {
    const fixup = () =>
      Effect.runPromise(fixupIssue(7, "CI failed", {
        issues: w.issues, runner: Effect.succeed(w.runner), base: "main", mode: "afk",
        gitGuard: w.gitGuard, knownSecrets: [], sleep: noSleep,
      }).pipe(Effect.timeout(20_000)));
    // No branch on the remote yet: the sync fails.
    assert.equal((await fixup()).result, "failed");
    w.git("push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    assert.equal((await fixup()).result, "pushed");
  }));

test("an implementation waits for another sequence to leave the checkout", () =>
  inWorld({}, async (w) => {
    let release!: () => void;
    const held = Effect.runPromise(w.gitGuard.exclusive(Effect.promise(() => new Promise<void>((r) => { release = r; }))));
    const running = implement(w);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(w.calls.sandbox, 0, "the sandbox must not start while the checkout is taken");
    release();
    await Promise.all([held, running]);
    assert.equal(w.calls.sandbox, 1);
  }));
