/**
 * Tests for the publish-with-rescue features (#237):
 *   - pushUnlessSecrets retries on transient push failure
 *   - createRescueBranchEffect creates / force-updates a rescue branch
 *   - openPr falls back to listing an existing PR when gh pr create fails
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { pushUnlessSecrets } from "./secret-guard.ts";
import { createRescueBranchEffect } from "./infra.ts";
import { IssueSource } from "./issue-source.ts";
import type { GitRun } from "./infra.ts";

// ─── fake-gh setup for IssueSource tests ────────────────────────────────────

let fakeGhDir: string;
let origPath: string | undefined;

function fakeGhRouted(routes: Record<string, string | null>) {
  const branches = Object.entries(routes).map(([pattern, output], i) => {
    const prefix = i === 0 ? "if" : "elif";
    const cond = `echo "$ARGS" | grep -qF '${pattern}'`;
    if (output === null) return `${prefix} ${cond}; then\n  echo "error" >&2; exit 1`;
    return `${prefix} ${cond}; then\n  printf '%s\\n' '${output}'`;
  });
  const script = ["#!/bin/sh", 'ARGS="$*"', ...branches, "else", "  printf '%s\\n' '[]'", "fi", ""].join("\n");
  writeFileSync(join(fakeGhDir, "gh"), script);
  chmodSync(join(fakeGhDir, "gh"), 0o755);
}

before(() => {
  fakeGhDir = mkdtempSync(join(tmpdir(), "fake-gh-rescue-"));
  origPath = process.env.PATH;
  process.env.PATH = `${fakeGhDir}:${origPath}`;
});
after(() => {
  process.env.PATH = origPath;
  rmSync(fakeGhDir, { recursive: true, force: true });
});

// ─── git helpers ─────────────────────────────────────────────────────────────

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

/** Create a temporary git repo with a base commit and an agent branch. */
const makeRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), "pub-rescue-"));
  git(dir, "-c", "init.defaultBranch=main", "init", "-q");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "main");
  git(dir, "checkout", "-q", "-b", "agent/issue-7");
  writeFileSync(join(dir, "b.txt", ), "b\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "work");
  return dir;
};

// ─── pushUnlessSecrets: retry on transient push failure ──────────────────────

test("pushUnlessSecrets: retries push on transient failure", async () => {
  let pushCalls = 0;
  const sleeps: number[] = [];
  const gitRun: GitRun = async (args) => {
    if (args[0] === "log") return { stdout: "" }; // no secrets
    if (args[0] === "push") {
      pushCalls++;
      if (pushCalls === 1) throw new Error("transient network error");
      return { stdout: "" };
    }
    return { stdout: "" };
  };

  const result = await pushUnlessSecrets({
    gitRun,
    baseRef: "origin/main",
    branch: "agent/issue-7",
    known: [],
    comment: async () => {},
    maxAttempts: 3,
    sleep: async (ms) => { sleeps.push(ms); },
  });

  assert.deepEqual(result, { pushed: true });
  assert.equal(pushCalls, 2, "push retried once after transient failure");
  assert.equal(sleeps.length, 1, "slept once between attempts");
});

test("pushUnlessSecrets: secret-blocked does not retry", async () => {
  const TOKEN = "sk-ant-oat01-" + "Q".repeat(40);
  let scanCalls = 0;
  const gitRun: GitRun = async (args) => {
    if (args[0] === "log") {
      scanCalls++;
      return { stdout: `planted: ${TOKEN}` };
    }
    return { stdout: "" };
  };
  const comments: string[] = [];

  const result = await pushUnlessSecrets({
    gitRun,
    baseRef: "origin/main",
    branch: "agent/issue-7",
    known: [{ name: "MY_TOKEN", value: TOKEN }],
    comment: async (b) => { comments.push(b); },
    maxAttempts: 4,
    sleep: async () => {},
  });

  assert.equal(result.pushed, false);
  assert.equal(scanCalls, 1, "scanned only once — no retry after secret hit");
  assert.equal(comments.length, 1, "one blocked comment posted");
});

test("pushUnlessSecrets: exhausted push retries reject with the last error", async () => {
  const gitRun: GitRun = async (args) => {
    if (args[0] === "log") return { stdout: "" };
    if (args[0] === "push") throw new Error("persistent failure");
    return { stdout: "" };
  };

  await assert.rejects(
    () => pushUnlessSecrets({
      gitRun,
      baseRef: "origin/main",
      branch: "agent/issue-7",
      known: [],
      comment: async () => {},
      maxAttempts: 2,
      sleep: async () => {},
    }),
    /persistent failure/,
  );
});

// ─── createRescueBranchEffect ─────────────────────────────────────────────────

test("createRescueBranchEffect: creates a rescue branch with the correct name", async () => {
  const dir = makeRepo();
  try {
    const sha = git(dir, "rev-parse", "agent/issue-7");
    const shortSha = sha.slice(0, 7);
    const run: GitRun = async (args) => ({ stdout: git(dir, ...args) });

    const rescue = await Effect.runPromise(createRescueBranchEffect(7, run));
    assert.equal(rescue, `agent/rescue/issue-7-${shortSha}`);
    // Branch must exist and point to the same commit.
    assert.equal(git(dir, "rev-parse", rescue), sha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createRescueBranchEffect: force-updates an existing rescue branch", async () => {
  const dir = makeRepo();
  try {
    const run: GitRun = async (args) => ({ stdout: git(dir, ...args) });

    const rescue1 = await Effect.runPromise(createRescueBranchEffect(7, run));
    // Add another commit and call again — the rescue branch should update.
    writeFileSync(join(dir, "c.txt"), "c\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "more work");

    const sha2 = git(dir, "rev-parse", "agent/issue-7");
    const rescue2 = await Effect.runPromise(createRescueBranchEffect(7, run));
    assert.notEqual(rescue1, rescue2, "new sha → different rescue branch name");
    assert.equal(git(dir, "rev-parse", rescue2), sha2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── openPr: "already exists" fallback ───────────────────────────────────────

test("openPr: returns existing PR URL when gh pr create fails and PR exists", async () => {
  fakeGhRouted({
    "pr create": null, // fail
    "pr list": '[{"url":"https://github.com/o/r/pull/42","isCrossRepository":false}]',
  });
  const url = await Effect.runPromise(new IssueSource().openPr({
    head: "agent/issue-7", base: "main", title: "test", body: "body",
  }));
  assert.equal(url, "https://github.com/o/r/pull/42");
});

test("openPr: propagates original error when create fails and no existing PR", async () => {
  fakeGhRouted({
    "pr create": null, // fail
    "pr list": null,   // also fail
  });
  await assert.rejects(
    () => Effect.runPromise(new IssueSource().openPr({
      head: "agent/issue-7", base: "main", title: "test", body: "body",
    })),
  );
});
