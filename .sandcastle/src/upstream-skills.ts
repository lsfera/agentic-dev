/**
 * Stages the vendored upstream skills (ADR-0033) inside the project so inner
 * sandboxes can mount them. Docker resolves mount sources on the host, which
 * sees the path-matched project (ADR-0011) but not the orchestrator source baked
 * into the devcontainer image at /opt/agentic-orchestrator.
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "upstream");

const staged = new Set<string>();

/** Pure: where the staged copy lives for a project. */
export function stagedUpstreamSkillsDir(projectRoot: string): string {
  return resolve(projectRoot, ".sandcastle", "upstream-skills");
}

/**
 * Copy the vendored skills into the project and return the directory. The first
 * call in a process replaces whatever is there; later calls leave it alone,
 * because running sandboxes may be mounting it. Synchronous, so concurrent
 * sandbox starts cannot interleave with a half-written copy.
 */
export function ensureUpstreamSkills(projectRoot: string): string {
  const dir = stagedUpstreamSkillsDir(projectRoot);
  if (staged.has(dir) && existsSync(dir)) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  cpSync(SOURCE, dir, { recursive: true });
  // Self-ignoring, so adopters need no change to their own .gitignore.
  writeFileSync(join(dir, ".gitignore"), "*\n");
  staged.add(dir);
  return dir;
}
