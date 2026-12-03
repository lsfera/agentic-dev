/**
 * Unit tests for buildReviewerPassOneConfig, buildReviewerPassTwoConfig, and
 * buildReviewerSandboxConfig — the pure functions that return the produce-pass,
 * extraction-pass, and sandbox configuration for the reviewer adapter.
 * No Docker, GitHub, or network required.
 *
 * Run: npm test
 */
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReviewerPassOneConfig, buildReviewerPassTwoConfig, buildReviewerSandboxConfig, REVIEW_SANDBOX_DIR } from "./reviewer-adapter.ts";

const STUB_INPUT = {
  issueNumber: 42,
  issueTitle: "Fix the bug",
  issueBody: "Detailed description",
  branch: "agent/issue-42",
  prNumber: 7,
};

test("produce pass is capped at a single iteration", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.equal(config.maxIterations, 1);
});

test("produce pass uses review-prompt.md template", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.ok(config.promptFile.endsWith("review-prompt.md"), `expected review-prompt.md, got ${config.promptFile}`);
});

test("promptArgs include issue number, title, body, branch, and base branch", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.equal(config.promptArgs["ISSUE_NUMBER"], "42");
  assert.equal(config.promptArgs["ISSUE_TITLE"], "Fix the bug");
  assert.equal(config.promptArgs["ISSUE_BODY"], "Detailed description");
  assert.equal(config.promptArgs["BRANCH"], "agent/issue-42");
  assert.equal(config.promptArgs["BASE_BRANCH"], "main");
});

test("baseBranch defaults to main", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.equal(config.promptArgs["BASE_BRANCH"], "main");
});

test("baseBranch is overridable via options", () => {
  const config = buildReviewerPassOneConfig({ baseBranch: "develop" }, STUB_INPUT);
  assert.equal(config.promptArgs["BASE_BRANCH"], "develop");
});

test("name includes the issue number", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.ok(config.name.includes("42"), `expected name to include issue number, got ${config.name}`);
});

test("ISSUE_BODY defaults to (no body) when empty", () => {
  const config = buildReviewerPassOneConfig({}, { ...STUB_INPUT, issueBody: "" });
  assert.equal(config.promptArgs["ISSUE_BODY"], "(no body)");
});

// ─── Pass-2 extraction config tests ────────────────────────────────────────

test("extraction pass uses review-extraction.md template", () => {
  const config = buildReviewerPassTwoConfig(STUB_INPUT);
  assert.ok(config.promptFile.endsWith("review-extraction.md"), `expected review-extraction.md, got ${config.promptFile}`);
});

test("extraction pass name includes the issue number", () => {
  const config = buildReviewerPassTwoConfig(STUB_INPUT);
  assert.ok(config.name.includes("42"), `expected name to include issue number, got ${config.name}`);
});

test("extraction pass has no promptArgs — only promptFile is needed", () => {
  const config = buildReviewerPassTwoConfig(STUB_INPUT);
  // The interface does not expose promptArgs; confirm the return shape is { promptFile, name }.
  assert.ok("promptFile" in config);
  assert.ok("name" in config);
  assert.doesNotThrow(() => JSON.stringify(config)); // no circular refs
});

test("extraction pass is independent of input beyond issue number", () => {
  const fullInput = { ...STUB_INPUT, issueNumber: 99, issueTitle: "A very long title with many words and special chars @#$%", issueBody: "extremely detailed body".repeat(50), branch: "agent/issue-99" };
  const config = buildReviewerPassTwoConfig(fullInput);
  assert.ok(config.name.includes("99"), `expected name to include issue number 99, got ${config.name}`);
});

test("extraction promptFile is an absolute path", () => {
  const config = buildReviewerPassTwoConfig(STUB_INPUT);
  assert.ok(config.promptFile.startsWith("/"), `expected absolute path, got ${config.promptFile}`);
});

// ─── Sandbox configuration tests (ADR-0030) ────────────────────────────────

test("promptArgs tell the reviewer where the read-only checkout is", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  assert.equal(config.promptArgs["REVIEW_DIR"], REVIEW_SANDBOX_DIR);
});

// ─── sandbox config (#172: read-only snapshot, no host repo) ────────────────

const CTX = { repoDir: "/Users/x/proj/.sandcastle/review/review-issue-42-1/repo", oauthToken: "sk-ant-oat-test" };

const withHeadroom = (mode: string | undefined, fn: () => void) => {
  const orig = process.env.HEADROOM_MODE;
  if (mode === undefined) delete process.env.HEADROOM_MODE; else process.env.HEADROOM_MODE = mode;
  try { fn(); } finally {
    if (orig === undefined) delete process.env.HEADROOM_MODE; else process.env.HEADROOM_MODE = orig;
  }
};

test("sandbox config defaults to sandcastle:local image and uid/gid 1000", () => {
  const c = buildReviewerSandboxConfig({}, CTX);
  assert.equal(c.imageName, "sandcastle:local");
  assert.equal(c.containerUid, 1000);
  assert.equal(c.containerGid, 1000);
  assert.equal(c.network, undefined);
});

test("sandbox config passes image, uid/gid and network through", () => {
  const c = buildReviewerSandboxConfig({ imageName: "img:v2", containerUid: 1654, containerGid: 1654, network: "agentic-sandbox-net" }, CTX);
  assert.equal(c.imageName, "img:v2");
  assert.equal(c.containerUid, 1654);
  assert.equal(c.containerGid, 1654);
  assert.equal(c.network, "agentic-sandbox-net");
});

test("the only mount is the snapshot clone, read-only, at REVIEW_SANDBOX_DIR (AC-9)", () => {
  const c = buildReviewerSandboxConfig({}, CTX);
  assert.deepEqual(c.mounts, [{ hostPath: CTX.repoDir, sandboxPath: REVIEW_SANDBOX_DIR, readonly: true }]);
});

test("sandbox env is exactly the OAuth token plus the empty API key (AC-10)", () => {
  withHeadroom(undefined, () => {
    const c = buildReviewerSandboxConfig({}, CTX);
    assert.deepEqual(c.sandboxEnv, { ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test" });
  });
});

test("sandbox env omits the token when none is configured", () => {
  const c = buildReviewerSandboxConfig({}, { repoDir: CTX.repoDir });
  assert.deepEqual(c.sandboxEnv, { ANTHROPIC_API_KEY: "" });
});

test("the reviewer is never routed through the headroom proxy (ADR-0023 scope)", () => {
  withHeadroom("conservative", () => {
    const c = buildReviewerSandboxConfig({}, CTX);
    assert.equal(c.sandboxEnv.ANTHROPIC_BASE_URL, undefined);
  });
});

test("sandbox config installs no git hooks or onSandboxReady commands", () => {
  const c = buildReviewerSandboxConfig({}, CTX) as unknown as Record<string, unknown>;
  assert.equal(c.onSandboxReady, undefined);
});

test("the reviewer sandbox gets resource limits (default, then configured) (#151)", () => {
  const d = buildReviewerSandboxConfig({}, CTX);
  assert.deepEqual(d.limits, { cpus: 4, memory: "8g", pidsLimit: 2048 });
  const c = buildReviewerSandboxConfig({ limits: { cpus: 1, memory: "1g", pidsLimit: 128 } }, CTX);
  assert.deepEqual(c.limits, { cpus: 1, memory: "1g", pidsLimit: 128 });
});

test("review prompt references domain doc locations (optional)", () => {
  const config = buildReviewerPassOneConfig({}, STUB_INPUT);
  const text = readFileSync(config.promptFile, "utf8");
  assert.ok(text.includes("docs/agents"), `missing docs/agents reference`);
  assert.ok(text.includes("GLOSSARY.md"), `missing GLOSSARY.md reference`);
  assert.ok(text.includes("docs/adr"), `missing docs/adr reference`);
});

// ─── upstream vendored skills for the reviewer (ADR-0033) ────────────────────
// reviewSandboxRunBase calls docker() which validates that hostPaths exist.
// Reuse the actual repo root (which does have the skills directory) and a
// real scratch dir for workDir — no git init needed for the pure config check.
import { reviewSandboxRunBase } from "./reviewer-adapter.ts";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname as _dn, join as pathJoin } from "node:path";
import { fileURLToPath as ftu } from "node:url";
import { execFileSync } from "node:child_process";

const _testDir = _dn(ftu(import.meta.url));
// A throwaway project to stage the skills into.
const PROJECT = mkdtempSync(pathJoin(tmpdir(), "reviewer-project-"));
// Point repoDir at a real directory (the .sandcastle/src directory itself works
// as a stand-in; docker() only checks existence, not git status).
const SNAP_REPO_DIR = _testDir;
// workDir must be a real directory; git init is required for the head strategy.
const SNAP_WORK_DIR = pathJoin(_testDir, "../../.sandcastle/review/adr0033-test-work");
mkdirSync(SNAP_WORK_DIR, { recursive: true });
try { execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=review", SNAP_WORK_DIR]); } catch { /* already a repo */ }

const STUB_SNAP_REAL = {
  root: pathJoin(_testDir, "../../.sandcastle/review/adr0033-test-work"),
  repoDir: SNAP_REPO_DIR,
  workDir: SNAP_WORK_DIR,
};

test("reviewer sandbox gets the upstream code-review skill via a mount (ADR-0033)", () => {
  const base = reviewSandboxRunBase({ cwd: PROJECT }, STUB_SNAP_REAL);
  // hooks must carry an onSandboxReady that installs code-review
  assert.ok(base.hooks?.sandbox?.onSandboxReady, "reviewer must have an onSandboxReady hook");
  const cmds = base.hooks!.sandbox!.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /code-review/);
  assert.doesNotMatch(cmds, /\btdd\b/); // implementer-only skill, not for reviewer
});

test("reviewer's onSandboxReady hook installs into ~/.claude/skills", () => {
  const base = reviewSandboxRunBase({ cwd: PROJECT }, STUB_SNAP_REAL);
  const cmds = base.hooks!.sandbox!.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /\.claude\/skills/);
});
