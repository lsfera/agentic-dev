/**
 * Reproducibility guard: every sandcastle Dockerfile and the devcontainer
 * compose file must pin base images by digest and install a specific
 * Claude Code version. Any build using :latest or the unversioned install
 * script will produce a different image on each pull and silently diverge.
 *
 * Run: npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dockerDir = join(root, ".sandcastle", "docker");
const composeFile = join(root, ".devcontainer", "docker-compose.yml");

function readFile(path: string): string {
  return readFileSync(path, "utf8");
}

function sandcastleDockerfiles(): string[] {
  return readdirSync(dockerDir)
    .filter((f) => f.startsWith("Dockerfile"))
    .map((f) => join(dockerDir, f));
}

test("all sandcastle Dockerfiles pin base images by digest", () => {
  for (const file of sandcastleDockerfiles()) {
    const content = readFile(file);
    const fromLines = content.split("\n").filter((l) => /^FROM /i.test(l));
    assert.ok(fromLines.length > 0, `${file}: no FROM line found`);
    for (const line of fromLines) {
      assert.match(
        line,
        /@sha256:[a-f0-9]{64}/,
        `${file}: FROM line missing digest pin: ${line.trim()}`
      );
    }
  }
});

test("all sandcastle Dockerfiles contain no :latest tag", () => {
  for (const file of sandcastleDockerfiles()) {
    const content = readFile(file);
    const lines = content.split("\n");
    for (const line of lines) {
      if (line.trimStart().startsWith("#")) continue;
      assert.doesNotMatch(
        line,
        /:latest\b/,
        `${file}: found :latest tag: ${line.trim()}`
      );
    }
  }
});

test("sandcastle Dockerfiles that install Claude Code pin the version", () => {
  for (const file of sandcastleDockerfiles()) {
    const content = readFile(file);
    if (!content.includes("claude-code") && !content.includes("claude.ai/install")) continue;
    // Must use npm install with an explicit pinned version, not the bare install script
    assert.doesNotMatch(
      content,
      /curl[^|]+claude\.ai\/install\.sh\s*\|\s*bash/,
      `${file}: installs Claude Code via unversioned install.sh — use npm install -g @anthropic-ai/claude-code@<version> instead`
    );
    assert.match(
      content,
      /@anthropic-ai\/claude-code@\d+\.\d+\.\d+/,
      `${file}: must install @anthropic-ai/claude-code@<x.y.z>`
    );
  }
});

test("devcontainer compose file pins the headroom image by digest", () => {
  const content = readFile(composeFile);
  const lines = content.split("\n");
  const headroomLine = lines.find((l) => l.includes("chopratejas/headroom"));
  assert.ok(headroomLine, "headroom image not found in docker-compose.yml");
  assert.match(
    headroomLine,
    /@sha256:[a-f0-9]{64}/,
    `headroom image missing digest pin: ${headroomLine!.trim()}`
  );
  assert.doesNotMatch(
    headroomLine,
    /:latest\b/,
    `headroom image uses :latest: ${headroomLine!.trim()}`
  );
});

test("devcontainer compose file contains no other :latest tags", () => {
  const content = readFile(composeFile);
  const lines = content.split("\n");
  for (const line of lines) {
    if (line.trimStart().startsWith("#")) continue;
    assert.doesNotMatch(
      line,
      /:latest\b/,
      `docker-compose.yml: found :latest tag: ${line.trim()}`
    );
  }
});
