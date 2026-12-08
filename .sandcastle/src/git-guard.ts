/**
 * git-guard (#173): hardening for the orchestrator's own git calls in the host
 * repo. Sandboxes can write the host repo's `.git` (sandcastle bind-mounts it),
 * so its config is untrusted. Three layers:
 *
 * 1. **Pins** (`HARDENED_GIT_CONFIG`): `-c` overrides beat repo config for
 *    single-valued keys, so hooks, ssh/fsmonitor/pager/editor commands, diff
 *    drivers and the ext:: transport can't run code. `credential.helper=`
 *    (empty) resets the helper list, so repo-configured helpers never run.
 * 2. **Trusted remote**: fetch/push never use the `origin` remote's config.
 *    The URL is fixed at startup (`resolveTrustedRemoteUrl`) and passed
 *    explicitly, with explicit refspecs, so a rewritten `remote.origin.url` or
 *    `pushurl` has no effect and nothing writes upstream-tracking config.
 * 3. **Pre-flight check** (`assessRepoConfig`): URL rewrites
 *    (`url.*.insteadOf`) are multi-valued and apply even to explicit URLs, so
 *    no `-c` override can cancel them; `http.*` can proxy or add headers. Before
 *    any fetch/push the repo config (with includes) is read and the operation
 *    is refused if any of these are present.
 *
 * Mirrors sandcastle 0.14.1's own host-git hardening (its PINNED_GROUPS),
 * which isn't exported.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Effect, Semaphore } from "effect";
import type { GitRun } from "./infra.ts";

const sh = promisify(execFile);

/** [key, value] pins applied to every orchestrator git call. */
export const HARDENED_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.sshCommand", "ssh"],
  ["core.fsmonitor", "false"],
  ["core.pager", "cat"],
  ["core.editor", "true"],
  ["sequence.editor", "true"],
  ["core.askPass", ""],
  ["core.gitProxy", ""],
  ["credential.helper", ""],
  ["diff.external", ""],
  ["protocol.ext.allow", "never"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
];

/** Prefix `args` with the hardening pins. */
export function hardenedGitArgs(args: readonly string[]): string[] {
  return [...HARDENED_GIT_CONFIG.flatMap(([k, v]) => ["-c", `${k}=${v}`]), ...args];
}

export type ConfigVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Pure: assess `git config --local --includes --get-regexp .` output
 * ("key value" per line). Refuses settings no `-c` pin can neutralise.
 */
export function assessRepoConfig(configOutput: string): ConfigVerdict {
  const offending: string[] = [];
  for (const line of configOutput.split("\n")) {
    const key = line.trim().split(/\s/, 1)[0]?.toLowerCase() ?? "";
    if (!key) continue;
    if (/^url\..*\.(insteadof|pushinsteadof)$/.test(key)) offending.push(key);
    else if (key.startsWith("http.")) offending.push(key);
    else if (key === "extensions.worktreeconfig") offending.push(key); // a second, unchecked config file
  }
  if (offending.length === 0) return { ok: true };
  return {
    ok: false,
    reason:
      `refusing to fetch/push: the host repo's .git/config (or a file it includes) sets ${offending.join(", ")}, ` +
      `which can redirect or intercept git traffic and can't be overridden safely. ` +
      `A sandbox may have written it. Inspect and remove it, then restart.`,
  };
}

/**
 * Pure: route a fetch/push at `origin` to the trusted URL with explicit
 * refspecs. Other commands pass through unchanged.
 */
export function routeToTrustedRemote(args: readonly string[], trustedUrl: string): string[] {
  const [cmd, ...rest] = args;
  if (cmd !== "fetch" && cmd !== "push") return [...args];
  const i = rest.indexOf("origin");
  if (i < 0) throw new Error(`git-guard: ${cmd} may only target 'origin' (got: ${rest.join(" ")})`);
  const flags = rest.slice(0, i).filter((f) => f !== "-u" && f !== "--set-upstream");
  const after = rest.slice(i + 1);
  if (cmd === "fetch") {
    const specs = after.map((r) => (r.startsWith("-") || r.includes(":") ? r : `+refs/heads/${r}:refs/remotes/origin/${r}`));
    return ["fetch", ...flags, trustedUrl, ...specs];
  }
  if (after.includes("--delete") || after.includes("-d")) return ["push", ...flags, trustedUrl, ...after];
  const specs = after.map((r) => (r.startsWith("-") || r.includes(":") ? r : `refs/heads/${r}:refs/heads/${r}`));
  return ["push", ...flags, trustedUrl, ...specs];
}

/**
 * Resolve the push/fetch URL once, at startup, before any sandbox runs in this
 * process. `AGENTIC_PUSH_URL` wins; otherwise the current `remote.origin.url`,
 * which must point at `AGENTIC_REPO` when that is set.
 */
export async function resolveTrustedRemoteUrl(
  env: Record<string, string | undefined>,
  readOriginUrl: () => Promise<string | undefined>,
): Promise<string> {
  if (env.AGENTIC_PUSH_URL) return env.AGENTIC_PUSH_URL;
  const url = (await readOriginUrl())?.trim();
  if (!url) throw new Error("git-guard: no push URL (set AGENTIC_PUSH_URL or a remote.origin.url)");
  const repo = env.AGENTIC_REPO;
  if (repo && !new RegExp(`[:/]${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\.git)?/?$`).test(url)) {
    throw new Error(`git-guard: remote.origin.url '${url}' does not point at ${repo} (AGENTIC_REPO). Fix the remote or set AGENTIC_PUSH_URL.`);
  }
  return url;
}

/** Read remote.origin.url with hardened git (exit 1 = unset). */
export const readOriginUrl = (repoRoot: string) => async (): Promise<string | undefined> => {
  try {
    const { stdout } = await sh("git", hardenedGitArgs(["config", "--get", "remote.origin.url"]), { cwd: repoRoot });
    return String(stdout).trim() || undefined;
  } catch {
    return undefined;
  }
};

export type GitExec = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<unknown>;

export interface GitGuard {
  /** Hardened git in the host repo; fetch/push are config-checked, routed to the trusted URL and authenticated. */
  readonly run: GitRun;
  readonly trustedUrl: string;
  /** Verify a token can be obtained (no-op without `auth`). Rejects with the auth error. */
  ensureAuth(): Promise<void>;
  /**
   * Run `sequence` with the host repo to itself. Implementations, reviews and fix-ups
   * run concurrently and share one checkout, so every sequence that moves HEAD or a
   * ref goes through here. Released on success, failure and interruption. Not reentrant.
   */
  exclusive<A, E, R>(sequence: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

/** Extra git env (GIT_CONFIG_*) that authenticates network operations; may reject. */
export type GitAuth = () => Promise<Record<string, string>>;

export function createGitGuard(opts: { repoRoot: string; trustedUrl: string; exec?: GitExec; auth?: GitAuth }): GitGuard {
  const exec: GitExec = opts.exec ?? ((file, args, o) => sh(file, args, o));
  // The orchestrator never uses the ssh-agent (#149): drop it from every call.
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete baseEnv.SSH_AUTH_SOCK;
  const git = (args: string[], extraEnv: Record<string, string> = {}) =>
    exec("git", hardenedGitArgs(args), { cwd: opts.repoRoot, env: { ...baseEnv, ...extraEnv } });

  const checkConfig = async () => {
    let out = "";
    try {
      const r = (await git(["config", "--local", "--includes", "--get-regexp", "."])) as { stdout?: unknown } | undefined;
      out = String(r?.stdout ?? "");
    } catch (err) {
      // Exit 1 = no keys at all; anything else is a real failure: fail closed.
      if ((err as { code?: unknown }).code !== 1) throw err;
    }
    const verdict = assessRepoConfig(out);
    if (!verdict.ok) throw new Error(`[git-guard] ${verdict.reason}`);
  };

  const run: GitRun = async (args) => {
    if (args[0] === "fetch" || args[0] === "push") {
      await checkConfig();
      // Mint (or reuse) the token before touching the network: a failure rejects here.
      const authEnv = opts.auth ? await opts.auth() : {};
      return git(routeToTrustedRemote(args, opts.trustedUrl), authEnv);
    }
    return git([...args]);
  };
  const checkout = Semaphore.makeUnsafe(1);
  return {
    run,
    exclusive: (sequence) => checkout.withPermits(1)(sequence),
    trustedUrl: opts.trustedUrl,
    async ensureAuth() {
      if (opts.auth) await opts.auth();
    },
  };
}
