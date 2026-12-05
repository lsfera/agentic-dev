/**
 * Tests for .devcontainer/init.sh per-project name derivation (#41).
 * Drives the script's `--dry-run` mode (writes no .env, no side effects) and
 * asserts the resolved DEVCONTAINER_NAME / workspace paths for a given folder.
 * Prior art: run-sh.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";

const sh = promisify(execFile);
const INIT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".devcontainer", "init.sh");

/** Make a real dir whose basename is `name`, return its absolute path. */
async function folderNamed(name: string): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "initsh-"));
  const dir = join(parent, name);
  await mkdir(dir);
  return dir;
}

/** Run init.sh --dry-run on a folder; return the printed KEY=value map. */
async function resolve(folder: string): Promise<Record<string, string>> {
  const { stdout } = await sh("bash", [INIT, "--dry-run", folder]);
  const env: Record<string, string> = {};
  for (const line of stdout.trim().split("\n").filter(Boolean)) {
    const i = line.indexOf("=");
    env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

test("init.sh: dots in the folder name collapse to '-' (agentic.dev → agentic-dev)", async () => {
  const env = await resolve(await folderNamed("agentic.dev"));
  assert.equal(env.DEVCONTAINER_NAME, "agentic-dev");
});

test("init.sh: spaces and other punctuation collapse to '-'", async () => {
  const env = await resolve(await folderNamed("My Proj.v2"));
  assert.equal(env.DEVCONTAINER_NAME, "My-Proj-v2");
});

test("init.sh: a plain name is used verbatim", async () => {
  const env = await resolve(await folderNamed("cv"));
  assert.equal(env.DEVCONTAINER_NAME, "cv");
});

test("init.sh: a non-alphanumeric first char is prefixed so Docker accepts it", async () => {
  const env = await resolve(await folderNamed("_secret"));
  assert.match(env.DEVCONTAINER_NAME, /^[a-zA-Z0-9]/);
  assert.equal(env.DEVCONTAINER_NAME, "x-_secret");
});

test("init.sh: workspace paths derive from the folder", async () => {
  const folder = await folderNamed("agentic.dev");
  const env = await resolve(folder);
  assert.equal(env.WORKSPACE_FOLDER, "/workspaces/agentic.dev");
  // macOS resolves tmp via /private; compare on the trailing real path component.
  assert.ok(env.LOCAL_WORKSPACE_FOLDER.endsWith("/agentic.dev"), env.LOCAL_WORKSPACE_FOLDER);
});

test("init.sh: --dry-run writes no .env (no side effects)", async () => {
  // Plain folder without a git repo → exactly the three workspace keys.
  const { stdout } = await sh("bash", [INIT, "--dry-run", await folderNamed("probe")]);
  const keys = stdout.trim().split("\n").map((l) => l.split("=")[0]).sort();
  assert.deepEqual(keys, ["DEVCONTAINER_NAME", "LOCAL_WORKSPACE_FOLDER", "WORKSPACE_FOLDER"]);
});

test("init.sh: --dry-run emits AGENTIC_RAG_HOST=rag-<name>-<hash> when AGENTIC_REPO is derivable", async () => {
  const env = await resolveWithRemote("https://github.com/lsfera/agentic-dev.git");
  assert.ok("AGENTIC_RAG_HOST" in env, "AGENTIC_RAG_HOST should be present");
  const host = env["AGENTIC_RAG_HOST"];
  assert.match(host!, /^rag-[a-z0-9][a-z0-9-]*-[0-9a-f]{8}$/);
  assert.ok(host!.length <= 63, `hostname too long: ${host}`);
  // Starts with the repo name slug
  assert.ok(host!.startsWith("rag-agentic-dev-"), host);
});

test("init.sh: AGENTIC_RAG_HOST matches TypeScript deriveRagHost for the same inputs", async () => {
  const { deriveRagHost } = await import("./rag-gate.ts");
  const cases = [
    "https://github.com/owner/my-repo.git",
    "https://github.com/a/b-c.git",
    "git@github.com:org/Some_Project.git",
  ];
  for (const url of cases) {
    const env = await resolveWithRemote(url);
    const shellHost = env["AGENTIC_RAG_HOST"];
    const tsHost = deriveRagHost(env["AGENTIC_REPO"]);
    assert.ok(shellHost !== undefined, `no AGENTIC_RAG_HOST for ${url}`);
    assert.equal(shellHost, tsHost, `mismatch for ${url}: shell='${shellHost}' ts='${tsHost}'`);
  }
});

test("init.sh: --dry-run omits AGENTIC_RAG_HOST when no git remote", async () => {
  const env = await resolve(await folderNamed("no-remote"));
  assert.equal(env["AGENTIC_RAG_HOST"], undefined);
});

// ─── AGENTIC_REPO slug derivation ────────────────────────────────────────────

/** Create a temp git repo with an origin remote, resolve via --dry-run. */
async function resolveWithRemote(remoteUrl: string): Promise<Record<string, string>> {
  const parent = await mkdtemp(join(tmpdir(), "initsh-repo-"));
  const dir = join(parent, "my-project");
  await mkdir(dir);
  await sh("git", ["-C", dir, "init"]);
  await sh("git", ["-C", dir, "remote", "add", "origin", remoteUrl]);
  return resolve(dir);
}

test("init.sh: derives AGENTIC_REPO from an HTTPS origin URL", async () => {
  const env = await resolveWithRemote("https://github.com/owner/my-repo.git");
  assert.equal(env["AGENTIC_REPO"], "owner/my-repo");
});

test("init.sh: derives AGENTIC_REPO from an SSH origin URL", async () => {
  const env = await resolveWithRemote("git@github.com:owner/my-repo.git");
  assert.equal(env["AGENTIC_REPO"], "owner/my-repo");
});

test("init.sh: --dry-run omits AGENTIC_REPO when workspace has no git remote", async () => {
  const env = await resolve(await folderNamed("no-git"));
  assert.equal(env["AGENTIC_REPO"], undefined);
});

test("init.sh: accepts the other GitHub origin forms", async () => {
  for (const url of [
    "ssh://git@github.com/owner/my-repo.git",
    "https://github.com/owner/my-repo",
    "https://github.com/owner/my-repo/",
    "https://github.com/owner/my-repo.git/",
    "https://user@github.com/owner/my-repo.git",
  ]) {
    const env = await resolveWithRemote(url);
    assert.equal(env["AGENTIC_REPO"], "owner/my-repo", url);
  }
});

test("init.sh: omits AGENTIC_REPO for an origin that is not a GitHub repository", async () => {
  for (const url of [
    "https://gitlab.com/owner/my-repo.git",
    "https://notgithub.com/owner/my-repo.git",
    "https://example.com/github.com/owner/my-repo.git",
    "git@gitlab.com:owner/my-repo.git",
    "/srv/git/my-repo.git",
    "https://github.com/owner",
    "https://github.com/owner/my-repo/extra",
  ]) {
    const env = await resolveWithRemote(url);
    assert.equal(env["AGENTIC_REPO"], undefined, url);
  }
});
