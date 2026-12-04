import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { syncAgentBranchEffect, type GitRun } from "./infra.ts";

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
