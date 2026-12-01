/**
 * Review snapshot (#172, ADR-0030 addendum): the reviewer never sees the host
 * repo. Before each review the orchestrator makes a throwaway clone of the PR
 * branch, which the reviewer sandbox mounts read-only, plus an empty scratch
 * repo that sandcastle uses as the agent's working directory.
 *
 * Why not a worktree: a linked worktree's `.git` points into the host repo's
 * `.git`, which sandcastle bind-mounts read-write. Anything the reviewer did
 * through git (config, hooks, refs) would land in the host repo. A clone has
 * its own `.git`, and mounting it read-only makes writes and commits fail.
 *
 * Both directories live under `<repoRoot>/.sandcastle/review/` because the
 * sandboxes are docker-outside-of-docker siblings: bind-mount sources must be
 * host-visible paths, and repoRoot is the path-matched host mount (ADR-0011).
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface ReviewSnapshot {
  /** Directory holding both parts; removed after the review. */
  readonly root: string;
  /** Clone of the PR branch (own .git). Mounted read-only into the sandbox. */
  readonly repoDir: string;
  /** Empty scratch repo: sandcastle's cwd (head strategy). Never holds PR code. */
  readonly workDir: string;
}

export interface ReviewSnapshotRequest {
  readonly repoRoot: string;
  readonly branch: string;
  readonly baseBranch: string;
  /** Run name, e.g. review-issue-7; used in the directory name. */
  readonly name: string;
}

/** Pure: where a review snapshot lives. */
export function reviewSnapshotRoot(repoRoot: string, name: string, stamp: number): string {
  return join(repoRoot, ".sandcastle", "review", `${name}-${stamp}`);
}

/** Pure: read one key from .env-style content. Empty values count as unset. */
export function parseEnvValue(content: string, key: string): string | undefined {
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== key) continue;
    const value = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    return value || undefined;
  }
  return undefined;
}

/**
 * The reviewer's OAuth token. Sandcastle normally reads it from the run cwd's
 * `.sandcastle/.env`; the reviewer's cwd is the scratch repo, so it is resolved
 * here (same precedence as sandcastle: file value, else process env) and passed
 * to the sandbox explicitly.
 */
export async function resolveOauthToken(repoRoot: string): Promise<string | undefined> {
  const content = await readFile(join(repoRoot, ".sandcastle", ".env"), "utf8").catch(() => "");
  return parseEnvValue(content, "CLAUDE_CODE_OAUTH_TOKEN") ?? (process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined);
}

/** git with hooks off, no template dir, and a fixed identity. Never reads the host repo's hooks. */
const git = (cwd: string, args: string[]) =>
  exec("git", [
    "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=agentic-reviewer",
    "-c", "user.email=reviewer@localhost",
    ...args,
  ], { cwd });

export async function prepareReviewSnapshot(req: ReviewSnapshotRequest): Promise<ReviewSnapshot> {
  const root = reviewSnapshotRoot(req.repoRoot, req.name, Date.now());
  const repoDir = join(root, "repo");
  const workDir = join(root, "work");
  const snap: ReviewSnapshot = { root, repoDir, workDir };
  try {
    await mkdir(workDir, { recursive: true });

    // Clone over file:// (a real transfer, no hardlinks into the host's object
    // store) and with an empty template dir (no sample hooks).
    await git(root, ["clone", "--quiet", "--no-checkout", "--no-hardlinks", "--template=", `file://${req.repoRoot}`, repoDir]);
    // The host's local base branch may be stale; the orchestrator keeps
    // refs/remotes/origin/<base> fresh (refreshBase), so prefer that. Best-effort:
    // without it the clone's origin/<base> (the host's local branch) remains.
    await git(repoDir, ["fetch", "--quiet", "origin", `+refs/remotes/origin/${req.baseBranch}:refs/remotes/origin/${req.baseBranch}`])
      .catch(() => undefined);
    await git(repoDir, ["checkout", "--quiet", "-B", req.branch, `origin/${req.branch}`]);

    // sandcastle's head strategy needs a repo with a current branch at cwd.
    await git(workDir, ["init", "--quiet", "--template=", "--initial-branch=review"]);
    await git(workDir, ["commit", "--quiet", "--allow-empty", "-m", "review scratch"]);
    return snap;
  } catch (err) {
    await removeReviewSnapshot(snap);
    throw err;
  }
}

/**
 * Remove a snapshot. The sandbox container may still be releasing its bind
 * mounts when the run resolves (observed live: ENOTEMPTY on the scratch .git),
 * so retry with backoff; whatever survives is swept at the next startup.
 */
export async function removeReviewSnapshot(snap: ReviewSnapshot): Promise<void> {
  await rm(snap.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((err) =>
    console.warn(`[reviewer] could not remove review snapshot ${snap.root} (swept at next startup):`, err),
  );
}

/** Startup sweep: no review is in flight yet, so every snapshot left over is stale. */
export async function sweepReviewSnapshots(repoRoot: string): Promise<void> {
  await rm(join(repoRoot, ".sandcastle", "review"), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
    .catch(() => undefined);
}
