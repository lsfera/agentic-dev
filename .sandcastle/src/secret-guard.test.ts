/** secret-guard (#183): nothing secret leaves the orchestrator for GitHub. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SECRET_BLOCKED_MARKER,
  filterMemoryEntries,
  knownSecretsFromEnv,
  pushUnlessSecrets,
  sanitizeReviewOutput,
  scanBranchForSecrets,
  secretBlockedComment,
} from "./secret-guard.ts";
import type { ReviewOutput } from "./reduce.ts";

const TOKEN = "sk-ant-oat01-" + "Q".repeat(40);
const GH = "ghp_" + "Z".repeat(36);

test("knownSecretsFromEnv collects secret-named env vars and the .env OAuth token", () => {
  const known = knownSecretsFromEnv(
    { GH_TOKEN: GH, ANTHROPIC_API_KEY: "", HOME: "/home/x", AGENTIC_REPO: "o/r", MY_PASSWORD: "hunter2hunter2", SHORT_TOKEN: "abc" },
    `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`,
  );
  const names = known.map((k) => k.name).sort();
  assert.deepEqual(names, ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "MY_PASSWORD"]);
});

test("secretBlockedComment names kinds only, never values, and carries the marker", () => {
  const body = secretBlockedComment(["CLAUDE_CODE_OAUTH_TOKEN", "pattern:github-token"], "agent/issue-7");
  assert.match(body, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(body, /pattern:github-token/);
  assert.match(body, /agent\/issue-7/);
  assert.ok(body.includes(SECRET_BLOCKED_MARKER));
  assert.ok(!body.includes(TOKEN) && !body.includes(GH));
});

test("filterMemoryEntries drops entries that contain secrets", () => {
  const known = [{ name: "GH_TOKEN", value: GH }];
  const kept = filterMemoryEntries(
    [
      { category: "gotcha", body: "Use node 26." },
      { category: "gotcha", body: `token is ${GH}` },
      { category: "repo-convention", body: "keys look like sk-ant-oat01-" + "a".repeat(20) },
    ],
    known,
  );
  assert.deepEqual(kept.kept.map((e) => e.body), ["Use node 26."]);
  assert.equal(kept.dropped, 2);
});

test("sanitizeReviewOutput withholds a review that contains secrets and forces changes-requested", () => {
  const known = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN }];
  const leaky: ReviewOutput = { verdict: "pass", summary: `ok ${TOKEN}`, comments: [{ path: "a", line: 1, body: "x" }] };
  const s = sanitizeReviewOutput(leaky, known)!;
  assert.equal(s.verdict, "changes-requested");
  assert.deepEqual(s.comments, []);
  assert.ok(!JSON.stringify(s).includes(TOKEN));
  assert.match(s.summary, /CLAUDE_CODE_OAUTH_TOKEN/);

  const clean: ReviewOutput = { verdict: "pass", summary: "fine", comments: [] };
  assert.deepEqual(sanitizeReviewOutput(clean, known), clean);
  assert.equal(sanitizeReviewOutput(null, known), null);
});

// ─── real git ────────────────────────────────────────────────────────────────

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env: gitEnv, encoding: "utf8" });
const gitRun = (cwd: string) => (args: string[]) => Promise.resolve({ stdout: git(cwd, ...args) });

const repoWith = (file: string, content: string, message = "work") => {
  const dir = mkdtempSync(join(tmpdir(), "secret-guard-"));
  git(dir, "-c", "init.defaultBranch=main", "init", "-q");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "main");
  git(dir, "checkout", "-q", "-b", "agent/issue-1");
  writeFileSync(join(dir, file), content);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", message);
  return dir;
};

test("scanBranchForSecrets finds a token in the diff", async () => {
  const dir = repoWith("DEBUG_ENV.md", `GH_TOKEN=${GH}\n`);
  try {
    const hits = await scanBranchForSecrets(gitRun(dir), "origin/main", "agent/issue-1", [{ name: "GH_TOKEN", value: GH }]);
    assert.deepEqual(hits, ["GH_TOKEN", "pattern:github-token"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scanBranchForSecrets finds a token in a commit message", async () => {
  const dir = repoWith("b.txt", "clean\n", `fix: use ${TOKEN}`);
  try {
    const hits = await scanBranchForSecrets(gitRun(dir), "origin/main", "agent/issue-1", [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN }]);
    assert.deepEqual(hits, ["CLAUDE_CODE_OAUTH_TOKEN", "pattern:anthropic-token"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scanBranchForSecrets passes a clean branch and ignores what's already on base", async () => {
  const dir = repoWith("b.txt", "clean\n");
  try {
    // A secret-shaped string that is already on base is not this branch's doing.
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "fixture.txt"), `example ${GH}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "fixture");
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    git(dir, "checkout", "-q", "agent/issue-1");
    git(dir, "rebase", "-q", "main");
    const hits = await scanBranchForSecrets(gitRun(dir), "origin/main", "agent/issue-1", [{ name: "GH_TOKEN", value: "ghp_other" + "x".repeat(30) }]);
    assert.deepEqual(hits, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scanBranchForSecrets fails closed when git fails", async () => {
  await assert.rejects(scanBranchForSecrets(() => Promise.reject(new Error("boom")), "origin/main", "agent/issue-1", []));
});

// ─── pushUnlessSecrets: the push decision ───────────────────────────────────

const withRemote = (dir: string) => {
  const remote = mkdtempSync(join(tmpdir(), "secret-guard-remote-"));
  git(remote, "init", "-q", "--bare");
  git(dir, "remote", "add", "origin", remote);
  return remote;
};

test("pushUnlessSecrets: a branch with a planted token is not pushed; the comment names only the kind", async () => {
  const dir = repoWith("DEBUG_ENV.md", `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
  const remote = withRemote(dir);
  try {
    const comments: string[] = [];
    const r = await pushUnlessSecrets({
      gitRun: gitRun(dir), baseRef: "origin/main", branch: "agent/issue-1",
      known: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN }],
      comment: async (b) => { comments.push(b); },
    });
    assert.deepEqual(r, { pushed: false, kinds: ["CLAUDE_CODE_OAUTH_TOKEN", "pattern:anthropic-token"] });
    assert.throws(() => git(remote, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"), "nothing reached the remote");
    assert.equal(comments.length, 1);
    assert.ok(comments[0].includes(SECRET_BLOCKED_MARKER));
    assert.ok(!comments[0].includes(TOKEN), "the comment never contains the value");
    assert.ok(git(dir, "rev-parse", "agent/issue-1"), "the local branch is kept");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); }
});

test("pushUnlessSecrets: a clean branch is pushed and nothing is commented", async () => {
  const dir = repoWith("b.txt", "clean\n");
  const remote = withRemote(dir);
  try {
    const comments: string[] = [];
    const r = await pushUnlessSecrets({
      gitRun: gitRun(dir), baseRef: "origin/main", branch: "agent/issue-1",
      known: [{ name: "GH_TOKEN", value: GH }], comment: async (b) => { comments.push(b); },
    });
    assert.deepEqual(r, { pushed: true });
    assert.ok(git(remote, "rev-parse", "refs/heads/agent/issue-1"));
    assert.deepEqual(comments, []);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(remote, { recursive: true, force: true }); }
});

test("pushUnlessSecrets: a scan failure rejects without pushing", async () => {
  const pushes: string[][] = [];
  const failingLog = async (args: string[]) => { if (args[0] === "log") throw new Error("boom"); pushes.push(args); return {}; };
  await assert.rejects(pushUnlessSecrets({ gitRun: failingLog, baseRef: "origin/main", branch: "b", known: [], comment: async () => {} }));
  assert.deepEqual(pushes, []);
});
