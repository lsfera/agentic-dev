import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { buildAgentInput, UPSTREAM_SKILLS_SANDBOX_PATH } from "./sandbox-runner.ts";
import { reviewSandboxRunBase } from "./reviewer-adapter.ts";
import { ensureUpstreamSkills, stagedUpstreamSkillsDir } from "./upstream-skills.ts";

const tempDir = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), "skills-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// The orchestrator may run from the image (/opt/agentic-orchestrator), which the
// host Docker daemon cannot see; only paths inside the project can be mounted.
test("the implementer's skills mount is inside the project, not beside the orchestrator source", (t) => {
  const project = tempDir(t);
  const mount = buildAgentInput({ cwd: project }, { number: 1, title: "t", body: "b" })
    .mounts!.find((m) => m.sandboxPath === UPSTREAM_SKILLS_SANDBOX_PATH)!;
  assert.ok(mount.hostPath.startsWith(project + sep), mount.hostPath);
  assert.equal(mount.hostPath, stagedUpstreamSkillsDir(project));
});

test("the reviewer's run base stages the skills into the project", (t) => {
  const project = tempDir(t);
  const snap = { dir: project, repoDir: project, workDir: project };
  reviewSandboxRunBase({ cwd: project }, snap as never);
  assert.ok(existsSync(join(stagedUpstreamSkillsDir(project), "code-review", "SKILL.md")));
});

test("staging copies the skills and keeps them out of git without touching the project's ignore files", (t) => {
  const project = tempDir(t);
  execFileSync("git", ["init", "-q"], { cwd: project });
  const dir = ensureUpstreamSkills(project);
  for (const name of ["tdd", "diagnosing-bugs", "codebase-design", "domain-modeling", "code-review"]) {
    assert.ok(existsSync(join(dir, name, "SKILL.md")), name);
  }
  assert.equal(execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: project }).toString(), "");
});

test("a copy left by an earlier process is replaced, and a symlink there is not followed", (t) => {
  const project = tempDir(t);
  const elsewhere = tempDir(t);
  writeFileSync(join(elsewhere, "keep"), "keep");
  mkdirSync(join(project, ".sandcastle"), { recursive: true });
  symlinkSync(elsewhere, stagedUpstreamSkillsDir(project));
  const dir = ensureUpstreamSkills(project);
  assert.equal(readFileSync(join(elsewhere, "keep"), "utf8"), "keep");
  assert.ok(!existsSync(join(elsewhere, "tdd")));
  assert.ok(existsSync(join(dir, "tdd", "SKILL.md")));
});

test("staging once per process leaves a copy that running sandboxes mount alone", (t) => {
  const project = tempDir(t);
  const dir = ensureUpstreamSkills(project);
  writeFileSync(join(dir, "marker"), "x");
  ensureUpstreamSkills(project);
  assert.ok(existsSync(join(dir, "marker")));
  rmSync(dir, { recursive: true });
  ensureUpstreamSkills(project);
  assert.ok(existsSync(join(dir, "tdd", "SKILL.md")), "restaged when missing");
});
