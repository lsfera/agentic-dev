import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { syncAgentBranchEffect, type GitRun } from "./infra.ts";
import { mergedAgentIssue } from "./webhook.ts";

test("syncing moves a stale local agent branch to the remote head, even with a leftover worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "afk-sync-"));
  try {
    const remote = join(root, "remote");
    const local = join(root, "local");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", remote]);
    git(remote, "commit", "-q", "--allow-empty", "-m", "base");
    git(remote, "branch", "agent/issue-7");
    execFileSync("git", ["clone", "-q", remote, local]);
    git(local, "branch", "-q", "agent/issue-7", "origin/agent/issue-7");
    git(local, "worktree", "add", "-q", join(root, "wt"), "agent/issue-7");
    writeFileSync(join(root, "wt", "leftover"), "x");
    // Someone else pushes to the PR branch.
    git(remote, "checkout", "-q", "agent/issue-7");
    git(remote, "commit", "-q", "--allow-empty", "-m", "newer");
    const head = git(remote, "rev-parse", "HEAD");

    const run: GitRun = async (args) => ({ stdout: git(local, ...args) });
    assert.equal(await Effect.runPromise(syncAgentBranchEffect(7, run)), head);
    assert.equal(git(local, "rev-parse", "agent/issue-7"), head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a webhook merge counts only for the repository's own agent branch", () => {
  const delivery = (over: { action?: string; merged?: boolean; ref?: string; head?: string }) => ({
    action: over.action ?? "closed",
    pull_request: {
      merged: over.merged ?? true,
      head: { ref: over.ref ?? "agent/issue-7", repo: over.head === undefined ? { full_name: "o/r" } : { full_name: over.head } },
      base: { repo: { full_name: "o/r" } },
    },
  });
  assert.equal(mergedAgentIssue(delivery({})), 7);
  assert.equal(mergedAgentIssue(delivery({ head: "stranger/r" })), null);
  assert.equal(mergedAgentIssue(delivery({ merged: false })), null);
  assert.equal(mergedAgentIssue(delivery({ action: "opened" })), null);
  assert.equal(mergedAgentIssue(delivery({ ref: "feature/issue-7" })), null);
  assert.equal(mergedAgentIssue({ action: "closed", pull_request: { merged: true, head: { ref: "agent/issue-7" } } }), null);
  assert.equal(mergedAgentIssue(null), null);
});
