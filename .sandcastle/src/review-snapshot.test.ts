/**
 * review-snapshot (#172): the reviewer reads a throwaway clone of the PR branch,
 * never the host repo. These tests use real git against a temp repo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseEnvValue,
  prepareReviewSnapshot,
  removeReviewSnapshot,
  reviewSnapshotRoot,
  sweepReviewSnapshots,
} from "./review-snapshot.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

/** Hash every file under .git/config and .git/hooks so we can prove they're untouched. */
const fingerprint = (repo: string): string => {
  const h = createHash("sha256");
  h.update(readFileSync(join(repo, ".git", "config")));
  const hooks = join(repo, ".git", "hooks");
  for (const f of readdirSync(hooks).sort()) {
    h.update(f);
    h.update(readFileSync(join(hooks, f)));
    h.update(String(statSync(join(hooks, f)).mode));
  }
  return h.digest("hex");
};

/** A host repo with main, a PR branch, and a planted post-checkout hook. */
const makeHostRepo = () => {
  const root = mkdtempSync(join(tmpdir(), "review-host-"));
  git(root, "-c", "init.defaultBranch=main", "init", "-q");
  writeFileSync(join(root, "a.txt"), "base\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "agent/issue-7");
  writeFileSync(join(root, "a.txt"), "base\nchange\n");
  git(root, "commit", "-q", "-am", "change");
  git(root, "checkout", "-q", "main");
  // Simulate origin/main as the orchestrator's refreshBase leaves it.
  git(root, "update-ref", "refs/remotes/origin/main", "main");
  const marker = join(root, "hook-fired");
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  writeFileSync(join(root, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch "${marker}"\n`);
  chmodSync(join(root, ".git", "hooks", "post-checkout"), 0o755);
  return { root, marker };
};

test("parseEnvValue reads a key from .env content, stripping quotes", () => {
  const content = "# c\nFOO=bar\nCLAUDE_CODE_OAUTH_TOKEN=\"sk-ant-oat-x\"\nEMPTY=\n";
  assert.equal(parseEnvValue(content, "CLAUDE_CODE_OAUTH_TOKEN"), "sk-ant-oat-x");
  assert.equal(parseEnvValue(content, "FOO"), "bar");
  assert.equal(parseEnvValue(content, "EMPTY"), undefined);
  assert.equal(parseEnvValue(content, "MISSING"), undefined);
});

test("reviewSnapshotRoot lives under the repo's .sandcastle/review/ (host-visible for DooD)", () => {
  const root = reviewSnapshotRoot("/Users/x/proj", "review-issue-7", 123);
  assert.equal(root, "/Users/x/proj/.sandcastle/review/review-issue-7-123");
});

test("prepareReviewSnapshot clones the PR branch and base ref without touching the host repo", async () => {
  const { root, marker } = makeHostRepo();
  const before = fingerprint(root);
  const headBefore = git(root, "rev-parse", "HEAD");
  try {
    const snap = await prepareReviewSnapshot({ repoRoot: root, branch: "agent/issue-7", baseBranch: "main", name: "review-issue-7" });

    // The snapshot is a separate repo on the PR branch with the base ref present.
    assert.equal(git(snap.repoDir, "rev-parse", "--abbrev-ref", "HEAD"), "agent/issue-7");
    assert.equal(readFileSync(join(snap.repoDir, "a.txt"), "utf8"), "base\nchange\n");
    const diff = git(snap.repoDir, "diff", "origin/main...agent/issue-7");
    assert.match(diff, /\+change/);
    // Its .git is its own, not a pointer into the host repo.
    assert.ok(statSync(join(snap.repoDir, ".git")).isDirectory());

    // The scratch workdir is a separate, valid git repo with a commit (sandcastle's head mode needs one).
    assert.ok(git(snap.workDir, "rev-parse", "HEAD"));
    assert.notEqual(snap.workDir, snap.repoDir);

    // Host repo untouched: config, hooks, HEAD; and no hook fired.
    assert.equal(fingerprint(root), before);
    assert.equal(git(root, "rev-parse", "HEAD"), headBefore);
    assert.ok(!existsSync(marker), "no host hook may fire while preparing the snapshot");

    await removeReviewSnapshot(snap, { mountUsers: async () => [] });
    assert.ok(!existsSync(snap.root), "snapshot root is removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareReviewSnapshot rejects a branch that does not exist", async () => {
  const { root } = makeHostRepo();
  try {
    await assert.rejects(
      prepareReviewSnapshot({ repoRoot: root, branch: "agent/issue-404", baseBranch: "main", name: "review-issue-404" }),
    );
    // A failed prepare leaves nothing behind.
    const dir = join(root, ".sandcastle", "review");
    assert.ok(!existsSync(dir) || readdirSync(dir).length === 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepReviewSnapshots removes leftovers under .sandcastle/review/", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-sweep-"));
  try {
    mkdirSync(join(root, ".sandcastle", "review", "review-issue-1-1", "work", ".git"), { recursive: true });
    await sweepReviewSnapshots(root);
    assert.ok(!existsSync(join(root, ".sandcastle", "review")));
    await sweepReviewSnapshots(root); // idempotent when nothing is there
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeReviewSnapshot waits until no container mounts the snapshot before deleting", async () => {
  const { root } = makeHostRepo();
  try {
    const snap = await prepareReviewSnapshot({ repoRoot: root, branch: "agent/issue-7", baseBranch: "main", name: "review-issue-7" });
    let calls = 0;
    let existedWhileMounted = true;
    const mountUsers = async (paths: readonly string[]) => {
      calls++;
      assert.ok(paths.includes(snap.repoDir) && paths.includes(snap.workDir));
      if (calls < 3) {
        existedWhileMounted &&= existsSync(snap.root);
        return ["abc123"];
      }
      return [];
    };
    await removeReviewSnapshot(snap, { mountUsers, stepMs: 5 });
    assert.equal(calls, 3, "polled until the container was gone");
    assert.ok(existedWhileMounted, "nothing is deleted while a container still mounts it");
    assert.ok(!existsSync(snap.root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeReviewSnapshot doesn't block when docker can't be queried", async () => {
  const { root } = makeHostRepo();
  try {
    const snap = await prepareReviewSnapshot({ repoRoot: root, branch: "agent/issue-7", baseBranch: "main", name: "review-issue-7" });
    await removeReviewSnapshot(snap, { mountUsers: async () => { throw new Error("no docker"); }, stepMs: 5 });
    assert.ok(!existsSync(snap.root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
