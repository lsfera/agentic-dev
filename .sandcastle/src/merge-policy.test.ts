import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DAILY_CAP, isProtectedPath, mergePolicy, type MergeFacts } from "./merge-policy.ts";

const eligible: MergeFacts = {
  ciStatus: "success",
  branchUpToDate: true,
  reviewerApproved: true,
  blockingComments: 0,
  changedLines: 40,
  changedFiles: ["src/app.ts", "src/app.test.ts"],
  labels: [],
  paused: false,
  autoMergesToday: 0,
  dailyCap: DEFAULT_DAILY_CAP,
};

test("the default daily cap is 5", () => assert.equal(DEFAULT_DAILY_CAP, 5));

test("a small, green, approved change auto-merges", () => {
  assert.deepEqual(mergePolicy(eligible), { type: "AutoMerge" });
});

test("the size and cap limits are inclusive up to the boundary", () => {
  const atLimit: MergeFacts = {
    ...eligible,
    changedLines: 300,
    changedFiles: Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`),
    autoMergesToday: 4,
  };
  assert.deepEqual(mergePolicy(atLimit), { type: "AutoMerge" });
});

const refusals: ReadonlyArray<[string, Partial<MergeFacts>, RegExp]> = [
  ["CI failed", { ciStatus: "failure" }, /CI is failure/],
  ["CI pending", { ciStatus: "pending" }, /CI is pending/],
  ["no CI at all", { ciStatus: "none" }, /CI is none/],
  ["conflicting", { ciStatus: "conflicting" }, /CI is conflicting/],
  ["stale branch", { branchUpToDate: false }, /up to date/],
  ["not approved", { reviewerApproved: false }, /not approved/],
  ["blocking comments", { blockingComments: 1 }, /1 blocking/],
  ["too many lines", { changedLines: 301 }, /301 changed lines/],
  ["too many files", { changedFiles: Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`) }, /11 changed files/],
  ["unknown file list", { changedFiles: [] }, /file list/],
  ["protected path", { changedFiles: ["src/app.ts", ".github/workflows/ci.yml"] }, /\.github\/workflows\/ci\.yml/],
  ["high risk", { labels: ["risk:high"] }, /risk:high/],
  ["paused", { paused: true }, /paused/],
  ["daily cap reached", { autoMergesToday: 5 }, /daily cap/],
  ["unreadable line count", { changedLines: Number.NaN }, /changed lines/],
  ["unreadable cap", { dailyCap: Number.NaN }, /daily cap/],
];

for (const [name, override, reason] of refusals) {
  test(`waits for a human: ${name}`, () => {
    const decision = mergePolicy({ ...eligible, ...override });
    assert.equal(decision.type, "WaitForHuman");
    assert.match(decision.type === "WaitForHuman" ? decision.reason : "", reason);
  });
}

const protectedPaths = [
  ".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS",
  "CLAUDE.md", "pkg/AGENTS.md",
  "package.json", ".sandcastle/package-lock.json", "pnpm-lock.yaml", "yarn.lock",
  "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "pyproject.toml", "poetry.lock", "uv.lock",
  "requirements.txt", "requirements-dev.txt", "src/App/App.csproj", "Directory.Packages.props", "packages.lock.json",
  "db/migrations/001_init.sql", "Migrations/20260101_Init.cs",
  "release-plz.toml", ".releaserc.json", ".changeset/config.json", ".goreleaser.yaml",
  ".sandcastle/skills/upstream/tdd/SKILL.md", "skills/ts-conventions/SKILL.md",
  // the factory's own machinery and image definitions
  ".claude/settings.json", ".claude/commands/afk.md", ".sandcastle/src/main.ts", ".devcontainer/docker-compose.yml",
  "Dockerfile", "docker/Dockerfile.rust", "build/app.Dockerfile",
];

for (const path of protectedPaths) {
  test(`protected: ${path}`, () => assert.equal(isProtectedPath(path), true));
}

for (const path of ["src/app.ts", "README.md", "docs/architecture.md", "src/migration-notes.ts", "src/skills.ts", "my-package.json.md", "src/dockerfile-parser.ts", "docs/Dockerfiles.md"]) {
  test(`not protected: ${path}`, () => assert.equal(isProtectedPath(path), false));
}
