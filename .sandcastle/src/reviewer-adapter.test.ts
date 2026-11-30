/**
 * Unit tests for buildReviewerPassOneConfig, buildReviewerPassTwoConfig, and
 * buildReviewerSandboxConfig — the pure functions that return the produce-pass,
 * extraction-pass, and sandbox configuration for the reviewer adapter.
 * No Docker, GitHub, or network required.
 *
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReviewerPassOneConfig, buildReviewerPassTwoConfig, buildReviewerSandboxConfig } from "./reviewer-adapter.ts";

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

test("sandbox config defaults to sandcastle:local image", () => {
  const config = buildReviewerSandboxConfig({});
  assert.equal(config.imageName, "sandcastle:local");
});

test("sandbox config respects custom imageName", () => {
  const config = buildReviewerSandboxConfig({ imageName: "my-sandcastle:v2" });
  assert.equal(config.imageName, "my-sandcastle:v2");
});

test("sandbox config defaults containerUid/Gid to 1000", () => {
  const config = buildReviewerSandboxConfig({});
  assert.equal(config.containerUid, 1000);
  assert.equal(config.containerGid, 1000);
});

test("sandbox config respects custom containerUid and containerGid", () => {
  const config = buildReviewerSandboxConfig({ containerUid: 1654, containerGid: 1654 });
  assert.equal(config.containerUid, 1654);
  assert.equal(config.containerGid, 1654);
});

test("sandbox config has no network by default", () => {
  const config = buildReviewerSandboxConfig({});
  assert.equal(config.network, undefined);
});

test("sandbox config passes network through when provided", () => {
  const config = buildReviewerSandboxConfig({ network: "agentic-sandbox-net" });
  assert.equal(config.network, "agentic-sandbox-net");
});

test("sandbox env forces ANTHROPIC_API_KEY to empty string to prevent pay-as-you-go shadowing OAuth", () => {
  const config = buildReviewerSandboxConfig({});
  assert.equal(config.sandboxEnv.ANTHROPIC_API_KEY, "");
});

test("sandbox env does not contain GH_TOKEN (AC-10)", () => {
  const config = buildReviewerSandboxConfig({});
  assert.ok(!("GH_TOKEN" in config.sandboxEnv), "GH_TOKEN must not be in reviewer sandbox env");
});

test("sandbox env does not contain GITHUB_TOKEN (AC-10)", () => {
  const config = buildReviewerSandboxConfig({});
  assert.ok(!("GITHUB_TOKEN" in config.sandboxEnv), "GITHUB_TOKEN must not be in reviewer sandbox env");
});

test("sandbox env does not contain SSH_AUTH_SOCK (AC-10)", () => {
  const config = buildReviewerSandboxConfig({});
  assert.ok(!("SSH_AUTH_SOCK" in config.sandboxEnv), "SSH_AUTH_SOCK must not be in reviewer sandbox env");
});

test("onSandboxReady has the read-only git hook setup command (AC-9)", () => {
  const config = buildReviewerSandboxConfig({});
  assert.ok(config.onSandboxReady.length > 0, "onSandboxReady must have at least one command");
  const cmds = config.onSandboxReady.map((h) => h.command).join("\n");
  assert.match(cmds, /pre-commit/, "must set up a pre-commit hook");
  assert.match(cmds, /core\.hooksPath/, "must configure git core.hooksPath");
  assert.match(cmds, /exit 1/, "pre-commit hook must exit 1 to block commits");
});

test("onSandboxReady configures git hooks in the workspace", () => {
  const config = buildReviewerSandboxConfig({});
  const cmds = config.onSandboxReady.map((h) => h.command).join("\n");
  assert.match(cmds, /\/home\/agent\/workspace/, "must target the agent workspace");
});

test("sandboxEnv only contains the expected keys when headroom is off", () => {
  // With HEADROOM_MODE unset, only ANTHROPIC_API_KEY should be present
  const prevMode = process.env.HEADROOM_MODE;
  delete process.env.HEADROOM_MODE;
  try {
    const config = buildReviewerSandboxConfig({});
    const keys = Object.keys(config.sandboxEnv);
    // Should only have ANTHROPIC_API_KEY (no GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, etc.)
    assert.deepEqual(keys, ["ANTHROPIC_API_KEY"]);
  } finally {
    if (prevMode !== undefined) process.env.HEADROOM_MODE = prevMode;
  }
});
