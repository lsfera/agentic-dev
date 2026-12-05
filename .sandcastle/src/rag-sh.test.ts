/**
 * Tests for .devcontainer/rag.sh, the init.sh run that precedes it, and run.sh
 * reading the sidecar's host name (#255). Each test builds a throwaway project
 * and a fake `docker` or `tsx` that prints what it was given.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { deriveRagHost } from "./rag-gate.ts";

const sh = promisify(execFile);
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

async function executable(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/usr/bin/env bash\n${body}`);
  await chmod(path, 0o755);
}

/** A project with its own copy of init.sh and rag.sh, plus a fake docker. */
async function project(folder: string, slug?: string, dotEnv?: string) {
  const base = await mkdtemp(join(tmpdir(), "ragsh-"));
  const root = join(base, folder);
  const dc = join(root, ".devcontainer");
  await mkdir(dc, { recursive: true });
  await mkdir(join(base, "bin"));
  for (const f of ["init.sh", "rag.sh"]) await copyFile(join(REPO, ".devcontainer", f), join(dc, f));
  if (slug) {
    execFileSync("git", ["-C", root, "init", "-q"]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", `https://github.com/${slug}.git`]);
  }
  if (dotEnv !== undefined) await writeFile(join(dc, ".env"), dotEnv);
  await executable(
    join(base, "bin", "docker"),
    'echo "ARGS=$*"; echo "HOST=${AGENTIC_RAG_HOST:-}"; echo "REPO=${AGENTIC_REPO:-}"; echo "FOLDER=${LOCAL_WORKSPACE_FOLDER:-}"\n',
  );
  // Nothing from the developer's shell may steer the scripts.
  const env = { PATH: `${join(base, "bin")}:${process.env.PATH}`, HOME: base };
  return { base, root, dc, env };
}

async function rag(p: Awaited<ReturnType<typeof project>>, args: string[] = [], extra = {}) {
  const { stdout } = await sh("bash", [join(p.dc, "rag.sh"), ...args], { env: { ...p.env, ...extra } });
  return Object.fromEntries(
    stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

test("rag.sh: starts both services in a project named after the host", async () => {
  const p = await project("MyProj", "octo/MyProj");
  const host = deriveRagHost("octo/MyProj")!;
  const out = await rag(p);
  assert.match(out.ARGS, new RegExp(`^compose -p ${host} -f .*docker-compose.yml --profile rag up -d qdrant rag$`));
  assert.equal(out.HOST, host);
  assert.equal(out.REPO, "octo/MyProj");
  assert.ok(out.FOLDER.endsWith("/MyProj"), out.FOLDER);
});

test("rag.sh: repositories in folders of the same name get different projects", async () => {
  const a = await rag(await project("app", "octo/one"));
  const b = await rag(await project("app", "other/two"));
  assert.notEqual(a.ARGS.split(" ")[2], b.ARGS.split(" ")[2]);
});

test("rag.sh: .devcontainer/.env overrides the derivation, and the project name stays legal", async () => {
  const p = await project("app", "octo/one", 'AGENTIC_RAG_HOST="My.Rag"\nLOCAL_WORKSPACE_FOLDER=/host/app\n');
  const out = await rag(p, [], { LOCAL_WORKSPACE_FOLDER: "/some/other/project" });
  assert.equal(out.HOST, "My.Rag");
  assert.equal(out.ARGS.split(" ")[2], "my-rag");
  assert.equal(out.FOLDER, "/host/app");
});

test("rag.sh: the environment overrides .devcontainer/.env", async () => {
  const p = await project("app", "octo/one", "AGENTIC_RAG_HOST=from-file\n");
  assert.equal((await rag(p, [], { AGENTIC_RAG_HOST: "from-env" })).HOST, "from-env");
});

test("rag.sh: down removes only the two services, never the shared networks", async () => {
  const out = await rag(await project("app", "octo/one"), ["down"]);
  assert.match(out.ARGS, /--profile rag rm -sf qdrant rag$/);
});

test("rag.sh: refuses to start a sidecar it cannot name", async () => {
  const p = await project("app");
  await assert.rejects(rag(p), /cannot name the sidecar/);
});

test("init.sh: writes the host name but leaves the Compose project name alone", async () => {
  const p = await project("MyProj", "octo/MyProj");
  await sh("bash", [join(p.dc, "init.sh"), p.root], { env: p.env });
  const written = await readFile(join(p.dc, ".env"), "utf8");
  assert.match(written, new RegExp(`^AGENTIC_RAG_HOST=${deriveRagHost("octo/MyProj")}$`, "m"));
  assert.doesNotMatch(written, /COMPOSE_PROJECT_NAME/);
});

test("init.sh: the host name follows an AGENTIC_REPO already in .env", async () => {
  const p = await project("app", "octo/one", "AGENTIC_REPO=other/two\n");
  await sh("bash", [join(p.dc, "init.sh"), p.root], { env: p.env });
  const written = await readFile(join(p.dc, ".env"), "utf8");
  assert.match(written, new RegExp(`^AGENTIC_RAG_HOST=${deriveRagHost("other/two")}$`, "m"));
});

/** Launch the real run.sh with a stand-in orchestrator that prints the host. */
async function launchedHost(dotEnv: string, orchestratorEnv = "", extra = {}): Promise<string> {
  const p = await project("app", undefined, dotEnv);
  await mkdir(join(p.root, ".sandcastle"));
  await writeFile(join(p.root, ".sandcastle", "orchestrator.env"), orchestratorEnv);
  const orch = join(p.base, "orch");
  await mkdir(join(orch, "src"), { recursive: true });
  await mkdir(join(orch, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(orch, "src", "main.ts"), "");
  await executable(join(orch, "node_modules", ".bin", "tsx"), 'echo "${AGENTIC_RAG_HOST:-unset}"\n');
  const platform = execFileSync("bash", ["-c", 'echo "$(uname -s)-$(uname -m)"']);
  await writeFile(join(orch, "node_modules", ".platform"), platform);
  const { stdout } = await sh("bash", [join(REPO, ".sandcastle", "run.sh"), "afk"], {
    env: { ...p.env, LOCAL_WORKSPACE_FOLDER: p.root, AGENTIC_ORCHESTRATOR_HOME: orch, ...extra },
  });
  return stdout.trim();
}

test("run.sh: the orchestrator gets the host name from .devcontainer/.env", async () => {
  assert.equal(await launchedHost("AGENTIC_RAG_HOST=from-file\n"), "from-file");
});

test("run.sh: orchestrator.env and the environment win over .devcontainer/.env", async () => {
  const file = "AGENTIC_RAG_HOST=from-file\n";
  assert.equal(await launchedHost(file, "AGENTIC_RAG_HOST=from-orchestrator\n"), "from-orchestrator");
  assert.equal(await launchedHost(file, "", { AGENTIC_RAG_HOST: "from-env" }), "from-env");
});

test("run.sh: a .env without the host name does not stop the launch", async () => {
  assert.equal(await launchedHost("DOCKER_SOCK=/x\n"), "unset");
});
