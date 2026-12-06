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
    // Native installer (ADR-0024) with an explicit version argument, never the
    // bare `| bash` form that installs whatever is current.
    assert.match(
      content,
      /^ARG CLAUDE_CODE_VERSION=\d+\.\d+\.\d+$/m,
      `${file}: must declare ARG CLAUDE_CODE_VERSION=<x.y.z>`
    );
    assert.match(
      content,
      /^# renovate: datasource=npm depName=@anthropic-ai\/claude-code\nARG CLAUDE_CODE_VERSION=/m,
      `${file}: ARG CLAUDE_CODE_VERSION needs the renovate annotation directly above it`
    );
    assert.match(
      content,
      /claude\.ai\/install\.sh\s*\|\s*bash\s+-s\s+\$\{CLAUDE_CODE_VERSION\}/,
      `${file}: must run install.sh with the pinned version: | bash -s \${CLAUDE_CODE_VERSION}`
    );
    assert.doesNotMatch(
      content,
      /claude\.ai\/install\.sh\s*\|\s*bash\s*$/m,
      `${file}: installs Claude Code via unversioned install.sh`
    );
    assert.doesNotMatch(content, /npm install[^\n]*@anthropic-ai\/claude-code/, `${file}: use the native installer, not npm`);
  }
});

test("devcontainer compose file pins the qdrant and rag images by digest", () => {
  const content = readFile(composeFile);
  const lines = content.split("\n");

  const qdrantLine = lines.find((l) => l.includes("qdrant/qdrant"));
  assert.ok(qdrantLine, "qdrant image not found in docker-compose.yml");
  assert.match(
    qdrantLine,
    /@sha256:[a-f0-9]{64}/,
    `qdrant image missing digest pin: ${qdrantLine!.trim()}`
  );

  // The rag image is in the default value of ${AGENTIC_RAG_IMAGE:-...}
  const ragLine = lines.find((l) => l.includes("lsfera/agentic-rag"));
  assert.ok(ragLine, "agentic-rag image not found in docker-compose.yml");
  assert.match(
    ragLine,
    /@sha256:[a-f0-9]{64}/,
    `agentic-rag image missing digest pin: ${ragLine!.trim()}`
  );
});

test("rag and qdrant services are gated on the rag profile", () => {
  const content = readFile(composeFile);
  // Both services must carry profiles: ["rag"] so a plain `docker compose up` skips them.
  const ragProfileMatches = [...content.matchAll(/profiles:\s*\["rag"\]/g)];
  assert.ok(
    ragProfileMatches.length >= 2,
    `expected at least 2 services with profiles: ["rag"], found ${ragProfileMatches.length}`
  );
});

test("no port of the rag or qdrant service is published to the host", () => {
  const content = readFile(composeFile);
  // Extract the rag/qdrant block (up to the next top-level service or section).
  // Simple check: neither image name should appear on the same line as a port mapping.
  const lines = content.split("\n");
  let inRagSection = false;
  for (const line of lines) {
    if (/^\s+(qdrant|rag):/.test(line)) { inRagSection = true; continue; }
    if (inRagSection && /^\s+\w+:/.test(line) && !/^\s+(image|profiles|depends_on|environment|volumes|networks|read_only|tmpfs|extra_hosts)/.test(line)) {
      // Another top-level key inside services; check if it's a new service
      if (/^  [a-z]/.test(line)) inRagSection = false;
    }
    if (inRagSection && /ports:/.test(line)) {
      assert.fail(`rag/qdrant section must not publish ports, found: ${line.trim()}`);
    }
  }
});

test("agentic-sandbox-net is declared in the compose file for rag profile compatibility", () => {
  const content = readFile(composeFile);
  assert.match(content, /agentic-sandbox-net:/, "agentic-sandbox-net network must be declared");
  assert.match(content, /com\.docker\.network\.driver\.mtu: "1400"/, "MTU must be 1400 (ADR-0013)");
});

test("devcontainer compose file pins the headroom image by digest", () => {
  const content = readFile(composeFile);
  const lines = content.split("\n");
  const headroomLine = lines.find((l) => l.includes("headroomlabs-ai/headroom"));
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

test("the publish config's features mirror devcontainer.json exactly (ADR-0015)", () => {
  const features = (f: string) =>
    (JSON.parse(readFileSync(join(root, ".devcontainer", f), "utf8")) as { features: Record<string, unknown> }).features;
  assert.deepEqual(
    features("devcontainer.build.json"),
    features("devcontainer.json"),
    "devcontainer.build.json (published image) must use the same features, versions and options as devcontainer.json",
  );
});

test("the docker-outside-of-docker feature skips the standalone docker-compose download", () => {
  // Its checksum fetch (`curl -sSL`, no -f) fails intermittently on GitHub
  // errors and broke the multi-arch publish; `docker compose` comes from the
  // moby-compose apt package the feature installs anyway.
  for (const f of ["devcontainer.json", "devcontainer.build.json"]) {
    const { features } = JSON.parse(readFileSync(join(root, ".devcontainer", f), "utf8")) as { features: Record<string, Record<string, unknown>> };
    const key = Object.keys(features).find((k) => k.includes("docker-outside-of-docker"));
    assert.ok(key, `${f}: docker-outside-of-docker feature present`);
    assert.equal(features[key!].dockerDashComposeVersion, "none", f);
  }
});

test("headroom service is published on host loopback only and acknowledges the bind", () => {
  const content = readFile(composeFile);
  assert.match(content, /- "127\.0\.0\.1:8787:8787"/, "headroom must publish 8787 on 127.0.0.1 only");
  assert.doesNotMatch(content, /- "8787:8787"/);
  assert.match(content, /HEADROOM_ALLOW_UNAUTHENTICATED_BIND: "1"/, "0.45+ refuses --host 0.0.0.0 without this");
});

// ─── publish-devcontainer (#200) ─────────────────────────────────────────────

const publishWorkflow = join(root, ".github", "workflows", "publish-devcontainer.yml");

test("publish-devcontainer builds each architecture natively, without QEMU (#200)", () => {
  const content = readFile(publishWorkflow);
  assert.doesNotMatch(content, /uses:\s*docker\/setup-qemu-action/, "emulated builds crash installing Claude Code");
  assert.match(content, /arch: amd64\s+runner: ubuntu-latest/);
  assert.match(content, /arch: arm64\s+runner: ubuntu-24\.04-arm/);
  assert.match(content, /--platform "linux\/\$ARCH"/, "each leg builds only its own platform");
});

test("publish-devcontainer moves public tags only after both architectures built (#200)", () => {
  const content = readFile(publishWorkflow);
  const publish = content.slice(content.indexOf("\n  publish:"));
  assert.match(publish, /needs: build/, "a failed leg must stop the manifest");
  assert.doesNotMatch(publish, /if:.*always\(\)/);
  assert.match(publish, /imagetools create .*"\$STAGING-amd64" "\$STAGING-arm64"/);
  const build = content.slice(content.indexOf("\n  build:"), content.indexOf("\n  publish:"));
  assert.doesNotMatch(build, /metadata-action/, "the build legs must not push latest/branch/sha tags");
});

/** The `paths:` entries of one trigger in the publish workflow, in order. */
function triggerPaths(trigger: "push" | "pull_request"): string[] {
  const lines = readFile(publishWorkflow).split("\n");
  const start = lines.indexOf(`  ${trigger}:`);
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {0,2}[a-z_]+:/.test(line)) break; // the next trigger or top-level key
    const entry = line.match(/^ {6}- "([^"]+)"$/);
    if (entry) paths.push(entry[1]!);
  }
  return paths;
}

test("publish-devcontainer ignores a compose-only change, so a digest bump does not republish", () => {
  for (const trigger of ["push", "pull_request"] as const) {
    const paths = triggerPaths(trigger);
    const include = paths.indexOf(".devcontainer/**");
    const exclude = paths.indexOf("!.devcontainer/docker-compose.yml");
    assert.ok(include >= 0 && exclude > include, `${trigger}: the exclusion must follow .devcontainer/**`);
  }
});

test("publish-devcontainer rebuilds when a source baked into the image changes", () => {
  const paths = triggerPaths("push");
  assert.ok(paths.includes(".sandcastle/**"));
  assert.ok(paths.includes(".claude/commands/**"), "the image bakes .claude/commands");
});

// ─── Renovate sees every version pinned through a build ARG ──────────────────

test("every CLI version pinned in a sandbox Dockerfile is matched by the Renovate regex manager", () => {
  const renovate = JSON.parse(readFile(join(root, "renovate.json"))) as { customManagers: { matchStrings: string[] }[] };
  const matcher = new RegExp(renovate.customManagers[0]!.matchStrings[0]!, "g");
  const found = sandcastleDockerfiles().flatMap((file) =>
    [...readFile(file).matchAll(matcher)].map((m) => m.groups!.depName!),
  );
  assert.ok(found.includes("opencode-ai"), "opencode must be tracked");
  assert.equal(found.filter((n) => n === "@anthropic-ai/claude-code").length, 3);
  for (const file of sandcastleDockerfiles()) {
    assert.doesNotMatch(readFile(file), /npm install -g [^\n$]*@\d+\.\d+\.\d+/, `${file}: pin through an annotated ARG`);
  }
});

test("the Rust sandbox image ships clippy and rustfmt, and is built by CI and published", () => {
  const dockerfile = readFile(join(dockerDir, "Dockerfile.rust"));
  assert.match(dockerfile, /^FROM rust:\d+\.\d+\.\d+-bookworm@sha256:/m);
  assert.match(dockerfile, /rustup component add clippy rustfmt/);
  assert.match(dockerfile, /\/etc\/profile\.d\/cargo\.sh/, "login shells keep cargo on PATH");
  assert.match(dockerfile, /^LABEL "agentic\.sandbox"="1"$/m, "the orphan sweep finds containers by this label");
  const workflow = (f: string) => readFile(join(root, ".github", "workflows", f));
  assert.match(workflow("ci.yml"), /dockerfile: \[[^\]]*Dockerfile\.rust/);
  assert.match(workflow("publish-images.yml"), /- variant: sandbox-rust\n\s+dockerfile: Dockerfile\.rust/);
  assert.match(workflow("publish-images.yml"), /- "\.sandcastle\/docker\/Dockerfile\.rust"/);
});

// ─── Stale-run guard: mutable tags are only moved when this commit is HEAD (#275) ──

test("publish-devcontainer guards mutable tags against stale parallel runs (#275)", () => {
  const content = readFile(publishWorkflow);
  const publish = content.slice(content.indexOf("\n  publish:"));
  // The sha tag must be separated from mutable tags and always created unconditionally.
  assert.match(publish, /sha_tags/, "must separate the immutable sha tag into its own array");
  assert.match(publish, /mutable_tags/, "must separate the mutable tags into their own array");
  // The sha-tag manifest is created before the HEAD guard check.
  const shaCreateIdx = publish.indexOf("imagetools create");
  const headGuardIdx = publish.indexOf("gh api");
  assert.ok(shaCreateIdx !== -1, "sha imagetools create must exist");
  assert.ok(headGuardIdx !== -1, "HEAD guard must exist");
  assert.ok(shaCreateIdx < headGuardIdx, "sha-tag manifest must be created before the HEAD guard check");
  // HEAD guard: compares this commit to the current branch HEAD via gh API.
  assert.match(publish, /gh api.*git\/ref\/heads/, "must check HEAD via GitHub API");
  assert.match(publish, /GITHUB_SHA.*!=.*HEAD_SHA|HEAD_SHA.*!=.*GITHUB_SHA/, "must skip mutable tags when not HEAD");
});

const imagesWorkflow = join(root, ".github", "workflows", "publish-images.yml");

test("publish-images build step pushes only the immutable sha tag (#275)", () => {
  const content = readFile(imagesWorkflow);
  // The meta step feeding the build must not include mutable tags.
  const metaToEnd = content.slice(content.indexOf("Derive tags and labels"));
  const metaSection = metaToEnd.slice(0, metaToEnd.indexOf("Build and push"));
  assert.doesNotMatch(metaSection, /type=raw,value=latest/, "build meta step must not include mutable latest tag");
  assert.doesNotMatch(metaSection, /type=ref,event=branch/, "build meta step must not include mutable branch tag");
  assert.match(metaSection, /type=sha/, "build meta step must keep the immutable sha tag");
  // There must be a guarded step that moves the mutable tags after the build.
  assert.match(content, /Move mutable tags if still HEAD/, "must have a guarded move-tags step");
  assert.match(content, /gh api.*git\/ref\/heads/, "must check HEAD via GitHub API");
  assert.match(content, /GITHUB_SHA.*!=.*HEAD_SHA|HEAD_SHA.*!=.*GITHUB_SHA/, "must skip when not HEAD");
});

test("qdrant is reachable only on the project's own network (#255)", () => {
  const content = readFile(composeFile);
  const service = /^ {2}qdrant:\n((?: {4,}.*\n)+)/m.exec(content)?.[1] ?? "";
  assert.match(service, /networks:\n(?: *#.*\n)* {6}rag-store:\n {8}aliases: \[rag-qdrant\]/);
  assert.doesNotMatch(service, /default|agentic-sandbox-net:/);
  assert.match(content, /QDRANT_URL: http:\/\/rag-qdrant:6334/);
  assert.match(content, /^ {2}rag-store: \{\}$/m);
});
