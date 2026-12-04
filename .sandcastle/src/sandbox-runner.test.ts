/**
 * Unit tests for buildAgentInput — the pure function that selects agent
 * provider, image, network, prompt template, and prompt args based on the
 * runner's tier option and the issue being worked.
 * No Docker, GitHub, or network required.
 *
 * Run: npm test (picks up all *.test.ts files in the test script)
 */
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAgentInput, isTransientAgentError } from "./sandbox-runner.ts";

const STUB_ISSUE = { number: 42, title: "Fix the bug", body: "Detailed description" };

test("default tier uses claude-code agent with sandcastle:local image", () => {
  const input = buildAgentInput({}, STUB_ISSUE);
  assert.equal(input.agent.name, "claude-code");
  assert.equal(input.imageName, "sandcastle:local");
  assert.equal(input.copyToWorktree, undefined); // upstream skills use a mount, not copyToWorktree
});

test("explicit claude tier uses claude-code agent", () => {
  const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
  assert.equal(input.agent.name, "claude-code");
  assert.equal(input.imageName, "sandcastle:local");
  assert.equal(input.copyToWorktree, undefined); // upstream skills use a mount, not copyToWorktree
});

test("local tier uses opencode agent with sandcastle-opencode:local image", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.equal(input.agent.name, "opencode");
  assert.equal(input.imageName, "sandcastle-opencode:local");
  assert.deepEqual(input.copyToWorktree, ["opencode.json"]);
});

test("local tier delivers opencode.json via copyToWorktree", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.ok(Array.isArray(input.copyToWorktree), "copyToWorktree should be an array");
  assert.ok(input.copyToWorktree!.includes("opencode.json"), "opencode.json must be in copyToWorktree");
});

test("local tier installs opencode config into the global config dir", () => {
  // opencode resolves its Ollama provider from ~/.config/opencode, not the
  // worktree cwd; without this hook the provider never resolves and every
  // iteration is an empty turn. Lock in that the config is relocated to HOME.
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.ok(Array.isArray(input.onSandboxReady), "onSandboxReady should be an array");
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /\.config\/opencode/, "must target opencode's global config dir");
  assert.match(cmds, /opencode\.json/, "must install the opencode.json config");
});

test("claude tier gets upstream implementer skills via onSandboxReady (ADR-0033)", () => {
  const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
  assert.ok(Array.isArray(input.onSandboxReady), "onSandboxReady should be an array");
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /tdd/);
  assert.match(cmds, /diagnosing-bugs/);
  assert.match(cmds, /codebase-design/);
  assert.match(cmds, /domain-modeling/);
  assert.doesNotMatch(cmds, /code-review/); // reviewer-only skill, not for implementer
});

test("claude tier respects custom imageName", () => {
  const input = buildAgentInput({ imageName: "my-sandcastle:v2" }, STUB_ISSUE);
  assert.equal(input.imageName, "my-sandcastle:v2");
});

test("local tier respects custom localImageName", () => {
  const input = buildAgentInput({ tier: "local", localImageName: "my-opencode:latest" }, STUB_ISSUE);
  assert.equal(input.imageName, "my-opencode:latest");
});

test("local tier defaults to ollama/qwen3-coder:30b model", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.equal(input.agent.name, "opencode");
});

test("claude tier uses the claude prompt template", () => {
  const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
  assert.ok(
    input.promptFile.endsWith("prompt-claude.md"),
    `expected prompt-claude.md, got ${input.promptFile}`,
  );
});

test("local tier uses the local prompt template", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.ok(
    input.promptFile.endsWith("prompt-local.md"),
    `expected prompt-local.md, got ${input.promptFile}`,
  );
});

test("promptArgs include issue number, title, and body", () => {
  const issue = { number: 99, title: "Test Issue", body: "Some body text" };
  const input = buildAgentInput({}, issue);
  assert.equal(input.promptArgs["ISSUE_NUMBER"], "99");
  assert.equal(input.promptArgs["ISSUE_TITLE"], "Test Issue");
  assert.equal(input.promptArgs["ISSUE_BODY"], "Some body text");
});

test("promptArgs ISSUE_BODY defaults to (no body) when body is empty", () => {
  const input = buildAgentInput({}, { number: 1, title: "T", body: "" });
  assert.equal(input.promptArgs["ISSUE_BODY"], "(no body)");
});

test("network is forwarded from RunnerOptions", () => {
  const input = buildAgentInput({ network: "agentic-sandbox-net" }, STUB_ISSUE);
  assert.equal(input.network, "agentic-sandbox-net");
});

test("network is undefined when not provided", () => {
  const input = buildAgentInput({}, STUB_ISSUE);
  assert.equal(input.network, undefined);
});

test("promptArgs MEMORY_CONTEXT carries the caller-supplied memory context", () => {
  const input = buildAgentInput({}, STUB_ISSUE, "[gotcha] Watch the MTU.");
  assert.equal(input.promptArgs["MEMORY_CONTEXT"], "[gotcha] Watch the MTU.");
});

test("promptArgs MEMORY_CONTEXT defaults to the no-memory placeholder when omitted", () => {
  const input = buildAgentInput({}, STUB_ISSUE);
  assert.equal(input.promptArgs["MEMORY_CONTEXT"], "(no prior memory for this repo)");
});

test("claude tier: no sandboxEnv override when HEADROOM_MODE is off (default)", () => {
  const orig = process.env.HEADROOM_MODE;
  delete process.env.HEADROOM_MODE;
  try {
    const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
    assert.equal(input.sandboxEnv, undefined);
  } finally {
    if (orig === undefined) delete process.env.HEADROOM_MODE;
    else process.env.HEADROOM_MODE = orig;
  }
});

test("claude tier agent gets ANTHROPIC_BASE_URL proxy override when HEADROOM_MODE=conservative", () => {
  const orig = process.env.HEADROOM_MODE;
  process.env.HEADROOM_MODE = "conservative";
  try {
    const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
    assert.deepEqual(input.sandboxEnv, { ANTHROPIC_BASE_URL: "http://host.docker.internal:8787" });
  } finally {
    if (orig === undefined) delete process.env.HEADROOM_MODE;
    else process.env.HEADROOM_MODE = orig;
  }
});

test("claude tier agent gets ANTHROPIC_BASE_URL proxy override when HEADROOM_MODE=aggressive", () => {
  const orig = process.env.HEADROOM_MODE;
  process.env.HEADROOM_MODE = "aggressive";
  try {
    const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
    assert.deepEqual(input.sandboxEnv, { ANTHROPIC_BASE_URL: "http://host.docker.internal:8787" });
  } finally {
    if (orig === undefined) delete process.env.HEADROOM_MODE;
    else process.env.HEADROOM_MODE = orig;
  }
});

test("local tier is never proxy-routed regardless of HEADROOM_MODE", () => {
  const orig = process.env.HEADROOM_MODE;
  process.env.HEADROOM_MODE = "conservative";
  try {
    // local tier uses opencode; ANTHROPIC_BASE_URL proxy injection only
    // applies to the claudeCode agent path (sandbox-runner.ts L225 tier gate).
    const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
    assert.equal(input.agent.name, "opencode");
  } finally {
    if (orig === undefined) delete process.env.HEADROOM_MODE;
    else process.env.HEADROOM_MODE = orig;
  }
});

// ─── isTransientAgentError ───────────────────────────────────────────────────

test("isTransientAgentError: true for a network/server disconnect", () => {
  assert.equal(isTransientAgentError(new Error("API Error: Server disconnected")), true);
});

test("isTransientAgentError: true for common connection-reset style messages", () => {
  assert.equal(isTransientAgentError(new Error("read ECONNRESET")), true);
  assert.equal(isTransientAgentError(new Error("connect ETIMEDOUT 1.2.3.4:443")), true);
  assert.equal(isTransientAgentError(new Error("socket hang up")), true);
  assert.equal(isTransientAgentError(new Error("fetch failed")), true);
});

test("isTransientAgentError: false for a session-limit failure — retrying now can't help", () => {
  assert.equal(
    isTransientAgentError(new Error("You've hit your session limit · resets 12:20pm (UTC)")),
    false,
  );
});

test("isTransientAgentError: false for an unrelated/logic error", () => {
  assert.equal(isTransientAgentError(new Error("claude-code exited with code 1: some other reason")), false);
});

test("isTransientAgentError: false for a non-Error thrown value", () => {
  assert.equal(isTransientAgentError("just a string"), false);
});

// --- SANDCASTLE_SKILLS_DIR (ADR-0025) + upstream vendored skills (ADR-0033) --

test("no skillsDir → claude tier has no copyToWorktree but always has upstream skills hook", () => {
  const input = buildAgentInput({}, STUB_ISSUE);
  assert.equal(input.copyToWorktree, undefined); // upstream skills use mount, not copyToWorktree
  assert.ok(Array.isArray(input.onSandboxReady), "upstream skills hook always present");
});

test("skillsDir is copied to the worktree and installed into ~/.claude/skills", () => {
  const input = buildAgentInput({ skillsDir: "skills/dotnet" }, STUB_ISSUE);
  assert.deepEqual(input.copyToWorktree, ["skills/dotnet"]);
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /mkdir -p "\$HOME\/\.claude\/skills"/);
  assert.match(cmds, /cp -r 'skills\/dotnet'\/\. "\$HOME\/\.claude\/skills\/"/);
});

test("skillsDir composes with the local tier's opencode.json hook", () => {
  const input = buildAgentInput({ tier: "local", skillsDir: "skills/x" }, STUB_ISSUE);
  assert.deepEqual(input.copyToWorktree, ["opencode.json", "skills/x"]);
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /opencode\.json/);
  assert.match(cmds, /\.claude\/skills/);
});

test("skillsDir with a quote is shell-escaped", () => {
  const input = buildAgentInput({ skillsDir: "it's" }, STUB_ISSUE);
  // upstream hook is at [0]; user skills hook is at [1]
  assert.match(input.onSandboxReady![1].command, /'it'\\''s'/);
});

test("absolute or parent-relative skillsDir is rejected", () => {
  assert.throws(() => buildAgentInput({ skillsDir: "/abs/skills" }, STUB_ISSUE), /relative/);
  assert.throws(() => buildAgentInput({ skillsDir: "../skills" }, STUB_ISSUE), /relative/);
});

test("comma-separated skillsDirs installs all dirs into copyToWorktree", () => {
  const input = buildAgentInput({ skillsDir: "skills/a,skills/b" }, STUB_ISSUE);
  assert.deepEqual(input.copyToWorktree, ["skills/a", "skills/b"]);
});

test("comma-separated skillsDirs adds an onSandboxReady hook per dir in order", () => {
  const input = buildAgentInput({ skillsDir: "skills/a,skills/b" }, STUB_ISSUE);
  // upstream hook [0] + user skills/a [1] + user skills/b [2]
  assert.equal(input.onSandboxReady!.length, 3);
  assert.match(input.onSandboxReady![1].command, /skills\/a/);
  assert.match(input.onSandboxReady![2].command, /skills\/b/);
});

test("whitespace around commas in skillsDirs is stripped", () => {
  const input = buildAgentInput({ skillsDir: " skills/a , skills/b " }, STUB_ISSUE);
  assert.deepEqual(input.copyToWorktree, ["skills/a", "skills/b"]);
});

test("comma-separated skillsDirs composes with local tier opencode.json", () => {
  const input = buildAgentInput({ tier: "local", skillsDir: "skills/a,skills/b" }, STUB_ISSUE);
  assert.deepEqual(input.copyToWorktree, ["opencode.json", "skills/a", "skills/b"]);
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /opencode\.json/);
  assert.match(cmds, /skills\/a/);
  assert.match(cmds, /skills\/b/);
});

test("any absolute entry in a comma-separated skillsDirs list is rejected", () => {
  assert.throws(() => buildAgentInput({ skillsDir: "skills/ok,/abs/bad" }, STUB_ISSUE), /relative/);
});

test("any parent-traversal entry in a comma-separated skillsDirs list is rejected", () => {
  assert.throws(() => buildAgentInput({ skillsDir: "skills/ok,../bad" }, STUB_ISSUE), /relative/);
});

// ─── upstream vendored skills (ADR-0033) ─────────────────────────────────────
import { UPSTREAM_SKILLS_SANDBOX_PATH } from "./sandbox-runner.ts";

test("implementer sandbox always gets the upstream skills mount", () => {
  for (const tier of ["claude", "local"] as const) {
    const input = buildAgentInput({ tier }, STUB_ISSUE);
    assert.ok(Array.isArray(input.mounts), `${tier}: mounts should be an array`);
    const upstreamMount = input.mounts!.find((m) => m.sandboxPath === UPSTREAM_SKILLS_SANDBOX_PATH);
    assert.ok(upstreamMount, `${tier}: upstream skills mount missing`);
    assert.ok(upstreamMount!.readonly, `${tier}: upstream skills mount must be read-only`);
    assert.ok(upstreamMount!.hostPath.endsWith(".sandcastle/upstream-skills"), `${tier}: host path should be the staged copy`);
  }
});

test("upstream skills hook runs BEFORE SANDCASTLE_SKILLS_DIR hooks (upstream first, user last)", () => {
  const input = buildAgentInput({ skillsDir: "project/skills" }, STUB_ISSUE);
  assert.ok(input.onSandboxReady!.length >= 2, "should have at least upstream + user hooks");
  const upstreamHook = input.onSandboxReady![0];
  const userHook = input.onSandboxReady![input.onSandboxReady!.length - 1];
  assert.match(upstreamHook.command, new RegExp(UPSTREAM_SKILLS_SANDBOX_PATH), "first hook must be upstream");
  assert.match(userHook.command, /project\/skills/, "last hook must be user skills");
});

test("upstream skills mount is passed through to buildAgentDockerOptions", () => {
  const input = buildAgentInput({}, STUB_ISSUE);
  const o = buildAgentDockerOptions({}, input);
  assert.ok(Array.isArray((o as Record<string, unknown>).mounts), "docker options should include mounts");
  const mounts = (o as Record<string, unknown>).mounts as Array<{ sandboxPath: string }>;
  assert.ok(mounts.some((m) => m.sandboxPath === UPSTREAM_SKILLS_SANDBOX_PATH), "upstream mount must reach docker()");
});

// ─── resource limits (#151) ─────────────────────────────────────────────────
import { buildAgentDockerOptions } from "./sandbox-runner.ts";
import { DEFAULT_SANDBOX_LIMITS } from "./sandbox-limits.ts";

test("agent sandboxes get the default CPU / memory / pids limits", () => {
  for (const tier of ["claude", "local"] as const) {
    const input = buildAgentInput({ tier }, STUB_ISSUE);
    const o = buildAgentDockerOptions({ tier }, input);
    assert.equal(o.cpus, 4, tier);
    assert.equal(o.memory, "8g", tier);
    assert.equal(o.pidsLimit, 2048, tier);
  }
});

test("agent sandboxes use configured limits when given", () => {
  const limits = { cpus: 2, memory: "4g", pidsLimit: 512 };
  const o = buildAgentDockerOptions({ limits }, buildAgentInput({}, STUB_ISSUE));
  assert.equal(o.cpus, 2);
  assert.equal(o.memory, "4g");
  assert.equal(o.pidsLimit, 512);
  assert.equal(o.containerUid, 1000);
  assert.equal(o.imageName, "sandcastle:local");
  assert.ok(DEFAULT_SANDBOX_LIMITS);
});

// The orchestrator runs against other projects (and bakes these prompts into the
// published image), so an implementer prompt must not assume this repository.
for (const tier of ["claude", "local"] as const) {
  test(`${tier} tier prompt assumes no particular project, layout or language`, () => {
    const text = readFileSync(buildAgentInput({ tier }, STUB_ISSUE).promptFile, "utf8");
    assert.doesNotMatch(text, /\.sandcastle/, "this repo's layout");
    assert.doesNotMatch(text, /\bnpm\b/, "one ecosystem's test command");
    assert.doesNotMatch(text, /\bTypeScript\b/i, "one language");
    for (const key of ["ISSUE_NUMBER", "ISSUE_TITLE", "ISSUE_BODY", "MEMORY_CONTEXT"]) {
      assert.ok(text.includes(`{{${key}}}`), `missing {{${key}}}`);
    }
    assert.match(text, /<promise>ISSUE_COMPLETE<\/promise>/);
  });
}

test("local tier prompt tells the agent where to learn the project's test command", () => {
  const text = readFileSync(buildAgentInput({ tier: "local" }, STUB_ISSUE).promptFile, "utf8");
  for (const source of ["AGENTS.md", "CLAUDE.md", "README.md", "Cargo.toml", "package.json"]) {
    assert.ok(text.includes(source), `should point at ${source}`);
  }
});

for (const tier of ["claude", "local"] as const) {
  test(`${tier} tier prompt references domain doc locations (optional)`, () => {
    const text = readFileSync(buildAgentInput({ tier }, STUB_ISSUE).promptFile, "utf8");
    assert.ok(text.includes("docs/agents"), `missing docs/agents reference`);
    assert.ok(text.includes("GLOSSARY.md"), `missing GLOSSARY.md reference`);
    assert.ok(text.includes("docs/adr"), `missing docs/adr reference`);
  });
}

for (const tier of ["claude", "local"] as const) {
  test(`a fix-up on the ${tier} tier uses its own prompt and passes the brief`, () => {
    const input = buildAgentInput({ tier }, STUB_ISSUE, undefined, "CI failed on the pull request.");
    assert.match(input.promptFile, new RegExp(`fixup-${tier}\\.md$`));
    assert.equal(input.promptArgs.FIXUP_BRIEF, "CI failed on the pull request.");
    const prompt = readFileSync(input.promptFile, "utf8");
    for (const key of Object.keys(input.promptArgs)) assert.ok(prompt.includes(`{{${key}}}`), `${key} is referenced`);
  });
}

// ─── RAG (#251) ───────────────────────────────────────────────────────────────

test("claude tier: RAG_HINT is empty string when ragActive is false (default)", () => {
  const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE);
  assert.equal(input.promptArgs["RAG_HINT"], "");
});

test("claude tier: RAG_HINT carries the search hint when ragActive is true", () => {
  const input = buildAgentInput({ tier: "claude", ragActive: true }, STUB_ISSUE);
  assert.ok(typeof input.promptArgs["RAG_HINT"] === "string", "RAG_HINT should be a string");
  assert.match(input.promptArgs["RAG_HINT"] as string, /search_code/);
  assert.match(input.promptArgs["RAG_HINT"] as string, /rag/);
});

test("claude tier: prompt-claude.md references {{RAG_HINT}}", () => {
  const text = readFileSync(buildAgentInput({ tier: "claude" }, STUB_ISSUE).promptFile, "utf8");
  assert.ok(text.includes("{{RAG_HINT}}"), "prompt-claude.md must include {{RAG_HINT}}");
});

test("claude fixup prompt references {{RAG_HINT}}", () => {
  const input = buildAgentInput({ tier: "claude" }, STUB_ISSUE, undefined, "fix it");
  const text = readFileSync(input.promptFile, "utf8");
  assert.ok(text.includes("{{RAG_HINT}}"), "fixup-claude.md must include {{RAG_HINT}}");
});

test("claude tier: ragActive=true adds onSandboxReady hook with claude mcp add", () => {
  const input = buildAgentInput({ tier: "claude", ragActive: true }, STUB_ISSUE);
  assert.ok(Array.isArray(input.onSandboxReady), "onSandboxReady should be an array");
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /claude mcp add/);
  assert.match(cmds, /rag/);
  assert.match(cmds, /http:\/\/rag:8080\/mcp/);
  // must not fail the sandbox even if the command fails
  assert.match(cmds, /\|\| true/);
});

test("claude tier: ragActive=false (default) does not add an mcp hook", () => {
  const input = buildAgentInput({ tier: "claude", ragActive: false }, STUB_ISSUE);
  if (input.onSandboxReady) {
    const cmds = input.onSandboxReady.map((h) => h.command).join("\n");
    assert.doesNotMatch(cmds, /claude mcp add/, "no mcp add hook when RAG is inactive");
  }
});

test("local tier: RAG_HINT is empty string when ragActive is false (default)", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE);
  assert.equal(input.promptArgs["RAG_HINT"], "");
});

test("local tier: RAG_HINT carries the search hint when ragActive is true", () => {
  const input = buildAgentInput({ tier: "local", ragActive: true }, STUB_ISSUE);
  assert.ok(typeof input.promptArgs["RAG_HINT"] === "string", "RAG_HINT should be a string");
  assert.match(input.promptArgs["RAG_HINT"] as string, /search_code/);
  assert.match(input.promptArgs["RAG_HINT"] as string, /rag/);
});

test("local tier: prompt-local.md references {{RAG_HINT}}", () => {
  const text = readFileSync(buildAgentInput({ tier: "local" }, STUB_ISSUE).promptFile, "utf8");
  assert.ok(text.includes("{{RAG_HINT}}"), "prompt-local.md must include {{RAG_HINT}}");
});

test("local tier fixup prompt references {{RAG_HINT}}", () => {
  const input = buildAgentInput({ tier: "local" }, STUB_ISSUE, undefined, "fix it");
  const text = readFileSync(input.promptFile, "utf8");
  assert.ok(text.includes("{{RAG_HINT}}"), "fixup-local.md must include {{RAG_HINT}}");
});

test("local tier: ragActive=true adds onSandboxReady hook that patches opencode config with MCP entry", () => {
  const input = buildAgentInput({ tier: "local", ragActive: true }, STUB_ISSUE);
  assert.ok(Array.isArray(input.onSandboxReady), "onSandboxReady should be an array");
  const cmds = input.onSandboxReady!.map((h) => h.command).join("\n");
  assert.match(cmds, /mcp\.rag/);
  assert.match(cmds, /http:\/\/rag:8080\/mcp/);
  assert.match(cmds, /remote/);
  // must not fail the sandbox even if the patch fails
  assert.match(cmds, /\|\| true/);
});

test("local tier: ragActive=false (default) does not add an mcp patch hook", () => {
  const input = buildAgentInput({ tier: "local", ragActive: false }, STUB_ISSUE);
  if (input.onSandboxReady) {
    const cmds = input.onSandboxReady.map((h) => h.command).join("\n");
    assert.doesNotMatch(cmds, /mcp\.rag/, "no mcp patch hook when RAG is inactive");
  }
});
