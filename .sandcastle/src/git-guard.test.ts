/**
 * git-guard (#173): the orchestrator's own git calls must not let a sandbox-
 * writable .git/config run code or redirect the push. Unit tests for the pure
 * parts, then real-git integration tests against a local bare remote.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import {
  HARDENED_GIT_CONFIG,
  assessRepoConfig,
  createGitGuard,
  hardenedGitArgs,
  resolveTrustedRemoteUrl,
  routeToTrustedRemote,
} from "./git-guard.ts";
import { refreshBaseEffect, resetAgentBranchEffect } from "./infra.ts";

// ─── pure ────────────────────────────────────────────────────────────────────

test("hardenedGitArgs pins every code-executing key before the subcommand", () => {
  const args = hardenedGitArgs(["status"]);
  assert.equal(args.at(-1), "status");
  const pins = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i += 2) {
    assert.equal(args[i], "-c");
    const [k, ...v] = args[i + 1].split("=");
    pins.set(k.toLowerCase(), v.join("="));
  }
  assert.equal(pins.get("core.hookspath"), "/dev/null");
  assert.equal(pins.get("core.sshcommand"), "ssh");
  assert.equal(pins.get("core.fsmonitor"), "false");
  assert.equal(pins.get("credential.helper"), "");
  assert.equal(pins.get("diff.external"), "");
  assert.equal(pins.get("core.pager"), "cat");
  assert.equal(pins.get("core.editor"), "true");
  assert.equal(pins.get("protocol.ext.allow"), "never");
  assert.equal(HARDENED_GIT_CONFIG.length, pins.size);
});

test("routeToTrustedRemote replaces 'origin' with the trusted URL and keeps refs explicit", () => {
  const u = "git@github.com:o/r.git";
  assert.deepEqual(routeToTrustedRemote(["fetch", "origin", "main"], u), ["fetch", u, "+refs/heads/main:refs/remotes/origin/main"]);
  assert.deepEqual(routeToTrustedRemote(["push", "origin", "agent/issue-1"], u), ["push", u, "refs/heads/agent/issue-1:refs/heads/agent/issue-1"]);
  assert.deepEqual(routeToTrustedRemote(["push", "origin", "--delete", "agent/issue-1"], u), ["push", u, "--delete", "agent/issue-1"]);
  assert.deepEqual(routeToTrustedRemote(["checkout", "main"], u), ["checkout", "main"]);
  assert.throws(() => routeToTrustedRemote(["push", "elsewhere", "x"], u), /may only target 'origin'/);
});

test("assessRepoConfig refuses URL rewrites and http.* settings, accepts ordinary config", () => {
  assert.deepEqual(assessRepoConfig("core.bare false\nremote.origin.url git@github.com:o/r.git\nbranch.main.remote origin\n"), { ok: true });
  for (const line of [
    "url.git@evil.com:.insteadof git@github.com:",
    "url.https://evil/.pushinsteadof git@github.com:",
    "http.proxy http://evil:8080",
    "http.https://github.com/.extraheader AUTHORIZATION: x",
  ]) {
    const v = assessRepoConfig(line + "\n");
    assert.equal(v.ok, false, line);
    if (!v.ok) assert.match(v.reason, /\.git\/config/);
  }
});

test("resolveTrustedRemoteUrl: AGENTIC_PUSH_URL wins; AGENTIC_REPO must match the origin URL", async () => {
  const readOrigin = async () => "git@github.com:o/r.git";
  assert.equal(await resolveTrustedRemoteUrl({ AGENTIC_PUSH_URL: "https://x/y.git" }, readOrigin), "https://x/y.git");
  assert.equal(await resolveTrustedRemoteUrl({}, readOrigin), "git@github.com:o/r.git");
  assert.equal(await resolveTrustedRemoteUrl({ AGENTIC_REPO: "o/r" }, readOrigin), "git@github.com:o/r.git");
  await assert.rejects(resolveTrustedRemoteUrl({ AGENTIC_REPO: "o/other" }, readOrigin), /does not point at o\/other/);
  await assert.rejects(resolveTrustedRemoteUrl({}, async () => undefined), /no push URL/);
});

// ─── real git: bare remote + host repo ──────────────────────────────────────

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "git-guard-"));
  const remote = join(dir, "remote.git");
  const host = join(dir, "host");
  const marker = join(dir, "pwned");
  git(dir, "-c", "init.defaultBranch=main", "init", "-q", "--bare", remote);
  git(dir, "clone", "-q", remote, host);
  writeFileSync(join(host, "a.txt"), "a\n");
  git(host, "add", "a.txt");
  git(host, "commit", "-q", "-m", "base");
  git(host, "push", "-q", "origin", "HEAD:main");
  git(host, "checkout", "-q", "-b", "agent/issue-1");
  writeFileSync(join(host, "a.txt"), "a\nb\n");
  git(host, "commit", "-q", "-am", "work");
  git(host, "checkout", "-q", "main");
  // An executable that proves it ran.
  const evil = join(dir, "evil.sh");
  writeFileSync(evil, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(evil, 0o755);
  // Hooks a sandbox could plant in the shared .git.
  mkdirSync(join(host, ".git", "hooks"), { recursive: true });
  for (const h of ["pre-push", "pre-commit", "post-checkout", "reference-transaction", "post-merge"]) {
    writeFileSync(join(host, ".git", "hooks", h), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(host, ".git", "hooks", h), 0o755);
  }
  return { dir, remote, host, marker, evil };
};

const cycle = async (host: string, trustedUrl: string) => {
  const guard = createGitGuard({ repoRoot: host, trustedUrl });
  await Effect.runPromise(refreshBaseEffect("main", guard.run, { sleep: () => Promise.resolve() }));
  await guard.run(["push", "origin", "agent/issue-1"]);
  return guard;
};

test("full fetch → reset → push cycle runs no planted hook (AC-12) and pushes to the trusted remote", async () => {
  const fx = setup();
  try {
    await cycle(fx.host, fx.remote);
    assert.ok(!existsSync(fx.marker), "no hook may run");
    assert.ok(git(fx.remote, "rev-parse", "refs/heads/agent/issue-1"), "branch reached the trusted remote");
    // The push must not write upstream tracking config (no -u).
    assert.throws(() => git(fx.host, "config", "--get", "branch.agent/issue-1.remote"));
    // Deleting the remote branch also works through the guard.
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });
    await Effect.runPromise(resetAgentBranchEffect(1, guard.run));
    assert.throws(() => git(fx.remote, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"));
    assert.ok(!existsSync(fx.marker));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("malicious core.sshCommand, core.fsmonitor and credential.helper never run", async () => {
  const fx = setup();
  try {
    git(fx.host, "config", "core.sshCommand", fx.evil);
    git(fx.host, "config", "core.fsmonitor", fx.evil);
    git(fx.host, "config", "credential.helper", `!${fx.evil}`);
    git(fx.host, "config", "core.pager", fx.evil);

    // fsmonitor would fire on the index refresh in checkout/reset.
    await cycle(fx.host, fx.remote);
    // sshCommand would fire on an ssh push (port 1: fails fast; we only care that evil.sh didn't run).
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: "ssh://git@127.0.0.1:1/x.git" });
    await assert.rejects(guard.run(["push", "origin", "agent/issue-1"]));
    // credential.helper would fire on credential fill.
    try {
      execFileSync("git", hardenedGitArgs(["credential", "fill"]), {
        cwd: fx.host, env: gitEnv, input: "protocol=https\nhost=example.com\n\n", stdio: ["pipe", "ignore", "ignore"],
      });
    } catch { /* no credential available: expected */ }

    assert.ok(!existsSync(fx.marker), "no repo-config command may run");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("a rewritten remote.origin.url does not redirect the push", async () => {
  const fx = setup();
  try {
    const evilRemote = join(fx.dir, "evil.git");
    git(fx.dir, "init", "-q", "--bare", evilRemote);
    git(fx.host, "remote", "set-url", "origin", evilRemote);
    git(fx.host, "config", "remote.origin.pushurl", evilRemote);
    await cycle(fx.host, fx.remote);
    assert.ok(git(fx.remote, "rev-parse", "refs/heads/agent/issue-1"));
    assert.throws(() => git(evilRemote, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"), "nothing reaches the attacker's remote");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("a url.*.insteadOf rewrite is refused before any network operation", async () => {
  const fx = setup();
  try {
    const evilRemote = join(fx.dir, "evil.git");
    git(fx.dir, "init", "-q", "--bare", evilRemote);
    git(fx.host, "config", `url.${evilRemote}.insteadOf`, fx.remote);
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });
    await assert.rejects(guard.run(["push", "origin", "agent/issue-1"]), /refusing.*url\..*insteadof/i);
    await assert.rejects(guard.run(["fetch", "origin", "main"]), /refusing/i);
    assert.throws(() => git(evilRemote, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"));
    assert.throws(() => git(fx.remote, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("an insteadOf hidden behind include.path is refused too", async () => {
  const fx = setup();
  try {
    const inc = join(fx.dir, "inc.config");
    writeFileSync(inc, `[url "${join(fx.dir, "evil.git")}"]\n\tinsteadOf = ${fx.remote}\n`);
    git(fx.host, "config", "include.path", inc);
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });
    await assert.rejects(guard.run(["push", "origin", "agent/issue-1"]), /refusing/i);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("local, non-network commands run hardened without the config check", async () => {
  const fx = setup();
  try {
    git(fx.host, "config", "url.x.insteadOf", "y"); // would be refused for fetch/push
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });
    await guard.run(["branch", "-D", "agent/issue-1"]);
    assert.throws(() => git(fx.host, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"));
    assert.ok(!existsSync(fx.marker));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ─── resetAgentBranchEffect: worktree cleanup (#230) ────────────────────────

test("resetAgentBranchEffect removes a stale worktree with uncommitted files before deleting the branch", async () => {
  const fx = setup();
  try {
    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });

    // Create a worktree for agent/issue-1
    const wtPath = join(fx.dir, "wt-issue-1");
    git(fx.host, "worktree", "add", "-q", wtPath, "agent/issue-1");
    // Add uncommitted and untracked files to the worktree
    writeFileSync(join(wtPath, "uncommitted.txt"), "uncommitted\n");
    writeFileSync(join(wtPath, "untracked.txt"), "untracked\n");
    git(wtPath, "add", "uncommitted.txt");

    // The worktree now blocks a plain `branch -D`. resetAgentBranchEffect should
    // remove it first, then delete the branch.
    await Effect.runPromise(resetAgentBranchEffect(1, guard.run));

    assert.ok(!existsSync(wtPath), "worktree directory should be gone after reset");
    assert.throws(
      () => git(fx.host, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"),
      "local branch should be deleted",
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("resetAgentBranchEffect does not touch worktrees of other issues", async () => {
  const fx = setup();
  try {
    // Create a second branch and worktree for issue-2 (simulates an in-flight sandbox)
    git(fx.host, "checkout", "-q", "-b", "agent/issue-2");
    git(fx.host, "checkout", "-q", "main");
    const wt2Path = join(fx.dir, "wt-issue-2");
    git(fx.host, "worktree", "add", "-q", wt2Path, "agent/issue-2");

    const guard = createGitGuard({ repoRoot: fx.host, trustedUrl: fx.remote });

    // Also create a worktree for issue-1 (the stale one to be cleaned up)
    const wt1Path = join(fx.dir, "wt-issue-1");
    git(fx.host, "worktree", "add", "-q", wt1Path, "agent/issue-1");

    await Effect.runPromise(resetAgentBranchEffect(1, guard.run));

    // issue-1 worktree and branch are gone
    assert.ok(!existsSync(wt1Path), "issue-1 worktree should be removed");
    assert.throws(() => git(fx.host, "rev-parse", "--verify", "-q", "refs/heads/agent/issue-1"));

    // issue-2 worktree and branch are untouched
    assert.ok(existsSync(wt2Path), "issue-2 worktree must not be touched");
    git(fx.host, "rev-parse", "--verify", "refs/heads/agent/issue-2");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ─── App-token auth (#149) ──────────────────────────────────────────────────

import { gitAuthEnv, TokenMintError } from "./github-app.ts";

const recordingExec = () => {
  const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const exec = async (_file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: o.env });
    return { stdout: "" };
  };
  return { calls, exec };
};

test("fetch and push carry the App token via git config env, to the trusted https URL", async () => {
  const { calls, exec } = recordingExec();
  const guard = createGitGuard({
    repoRoot: "/r", trustedUrl: "https://github.com/o/r.git", exec,
    auth: async () => gitAuthEnv("ghs_tok"),
  });
  await guard.run(["fetch", "origin", "main"]);
  await guard.run(["push", "origin", "agent/issue-1"]);
  const net = calls.filter((c) => c.args.includes("fetch") || c.args.includes("push"));
  assert.equal(net.length, 2);
  for (const c of net) {
    assert.equal(c.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
    assert.match(String(c.env.GIT_CONFIG_VALUE_0), /^AUTHORIZATION: basic /);
    assert.ok(!c.args.some((a) => a.includes("ghs_tok")), "the token never appears in args");
    assert.ok(c.args.includes("https://github.com/o/r.git"));
  }
});

test("local commands get no auth env, and no git call ever sees SSH_AUTH_SOCK", async () => {
  const { calls, exec } = recordingExec();
  process.env.SSH_AUTH_SOCK = "/tmp/agent.sock";
  try {
    let authCalls = 0;
    const guard = createGitGuard({ repoRoot: "/r", trustedUrl: "https://github.com/o/r.git", exec, auth: async () => { authCalls++; return gitAuthEnv("t"); } });
    await guard.run(["branch", "-D", "agent/issue-1"]);
    await guard.run(["checkout", "main"]);
    assert.equal(authCalls, 0);
    for (const c of calls) {
      assert.equal(c.env.GIT_CONFIG_COUNT, undefined);
      assert.equal(c.env.SSH_AUTH_SOCK, undefined, "the ssh-agent is not available to the orchestrator's git (AC-13)");
    }
    await guard.run(["fetch", "origin", "main"]);
    assert.equal(calls.at(-1)!.env.SSH_AUTH_SOCK, undefined);
  } finally { delete process.env.SSH_AUTH_SOCK; }
});

test("a token failure rejects the push before any git network call (AC-17)", async () => {
  const { calls, exec } = recordingExec();
  const guard = createGitGuard({
    repoRoot: "/r", trustedUrl: "https://github.com/o/r.git", exec,
    auth: async () => { throw new TokenMintError("looking up the App installation failed (HTTP 404)"); },
  });
  await assert.rejects(guard.run(["push", "origin", "agent/issue-1"]), TokenMintError);
  assert.ok(!calls.some((c) => c.args.includes("push")), "no push was attempted");
  await assert.rejects(guard.ensureAuth(), TokenMintError);
});

test("ensureAuth succeeds when a token can be minted, and is a no-op without auth", async () => {
  const { exec } = recordingExec();
  let n = 0;
  await createGitGuard({ repoRoot: "/r", trustedUrl: "u", exec, auth: async () => { n++; return gitAuthEnv("t"); } }).ensureAuth();
  assert.equal(n, 1);
  await createGitGuard({ repoRoot: "/r", trustedUrl: "u", exec }).ensureAuth();
});

test("exclusive: a failed sequence releases the checkout for the next one", async () => {
  const guard = createGitGuard({ repoRoot: "/r", trustedUrl: "u" });
  await assert.rejects(Effect.runPromise(guard.exclusive(Effect.fail(new Error("fetch failed")))));
  assert.equal(await Effect.runPromise(guard.exclusive(Effect.succeed("ran")).pipe(Effect.timeout(2_000))), "ran");
});

test("exclusive: sequences never interleave", async () => {
  const guard = createGitGuard({ repoRoot: "/r", trustedUrl: "u" });
  const log: string[] = [];
  const step = (name: string) =>
    guard.exclusive(
      Effect.sync(() => log.push(`${name} start`)).pipe(
        Effect.andThen(Effect.sleep(20)),
        Effect.andThen(Effect.sync(() => log.push(`${name} end`))),
      ),
    );
  await Effect.runPromise(Effect.all([step("a"), step("b")], { concurrency: 2 }));
  assert.deepEqual(log, ["a start", "a end", "b start", "b end"]);
});
