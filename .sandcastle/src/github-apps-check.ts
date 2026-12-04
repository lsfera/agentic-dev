/**
 * Verify the two GitHub Apps (#148, AC-19; docs/github-token.md):
 *
 *   author    Contents, Pull requests, Issues: write; Metadata: read. No `workflows`.
 *   reviewer  Pull requests: write; Metadata: read. Nothing else.
 *
 * Each must be installed on this repository and otherwise only on the factory repositories listed
 * in GITHUB_APPS_SHARED_REPOS (TR-6). The check authenticates
 * as each App with its private key (the same JWT the orchestrator uses), reads the installation
 * on the repo, compares its permissions to the documented set exactly, then lists the
 * repositories an unscoped installation token can reach. It never prints a key or a token.
 */
import { createAppJwt } from "./github-app.ts";

export type Role = "author" | "reviewer";

export const EXPECTED_PERMISSIONS: Record<Role, Record<string, string>> = {
  author: { contents: "write", issues: "write", metadata: "read", pull_requests: "write" },
  reviewer: { metadata: "read", pull_requests: "write" },
};

/** Env var names per role. Keys and ids live only in .sandcastle/orchestrator.env (TR-4). */
export const ENV_NAMES: Record<Role, { id: string; key: string }> = {
  author: { id: "GITHUB_APP_ID", key: "GITHUB_APP_PRIVATE_KEY_PATH" },
  reviewer: { id: "GITHUB_REVIEWER_APP_ID", key: "GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH" },
};

/** Env var: comma-separated owner/name of other factory repositories the Apps may be installed on. */
export const SHARED_REPOS_ENV = "GITHUB_APPS_SHARED_REPOS";

/** Pure: the listed repositories. Anything but a literal owner/name is rejected: no wildcards. */
export function parseSharedRepos(raw: string | undefined): { repos: string[]; invalid: string[] } {
  const entries = (raw ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  const literal = (e: string) => /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(e);
  return { repos: entries.filter(literal), invalid: entries.filter((e) => !literal(e)) };
}

/** Problems with an installation's permissions, repo selection and reachable repos. Empty = fine. */
export function assessInstallation(
  role: Role,
  installation: { permissions?: Record<string, string>; repository_selection?: string },
  repos: readonly string[],
  repo: string,
  shared: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  const want = EXPECTED_PERMISSIONS[role];
  const have = installation.permissions ?? {};
  for (const [perm, level] of Object.entries(want)) {
    if (have[perm] === undefined) problems.push(`missing permission ${perm}: ${level}`);
    else if (have[perm] !== level) problems.push(`permission ${perm} is ${have[perm]}, expected ${level}`);
  }
  for (const [perm, level] of Object.entries(have)) {
    if (!(perm in want)) problems.push(`unexpected permission ${perm}: ${level}${perm === "workflows" ? " (workflow files could be pushed)" : ""}`);
  }
  if (installation.repository_selection !== "selected") {
    problems.push(`installed on ${installation.repository_selection ?? "unknown"} repositories; choose "Only select repositories"`);
  }
  const allowed = new Set([repo, ...shared].map((r) => r.toLowerCase()));
  const others = repos.filter((r) => !allowed.has(r.toLowerCase()));
  if (others.length > 0) {
    problems.push(`also installed on: ${others.join(", ")} (allowed: ${repo} and the repositories in ${SHARED_REPOS_ENV})`);
  }
  if (!repos.includes(repo)) problems.push(`not installed on ${repo}`);
  return problems;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface AppCheckResult {
  readonly role: Role;
  readonly problems: string[];
}

/** Check one App. Every failure becomes a problem string; nothing secret is included. */
export async function checkApp(opts: {
  role: Role;
  repo: string;
  env: Record<string, string | undefined>;
  readFile: (path: string) => Promise<string>;
  fetch?: FetchLike;
  now?: () => number;
  apiUrl?: string;
}): Promise<AppCheckResult> {
  const { role, repo, env } = opts;
  const names = ENV_NAMES[role];
  const fail = (...problems: string[]): AppCheckResult => ({ role, problems });
  const appId = env[names.id]?.trim();
  const keyPath = env[names.key]?.trim();
  const missing = [!appId && names.id, !keyPath && names.key].filter(Boolean);
  if (missing.length) return fail(`${missing.join(" and ")} not set in the orchestrator env file`);
  let key: string;
  try {
    key = await opts.readFile(keyPath!);
  } catch {
    return fail(`cannot read the private key at ${keyPath} (${names.key})`);
  }
  const doFetch: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i as RequestInit) as ReturnType<FetchLike>);
  const api = opts.apiUrl ?? "https://api.github.com";
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  let jwt: string;
  try {
    jwt = createAppJwt(appId!, key, now());
  } catch {
    return fail(`the private key at ${keyPath} is not a valid RSA key`);
  }
  const call = async (method: string, path: string, bearer: string) => {
    try {
      const res = await doFetch(`${api}${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      });
      return { status: res.status, ok: res.ok, body: res.ok ? ((await res.json()) as Record<string, unknown>) : undefined };
    } catch (e) {
      return { status: 0, ok: false, body: undefined, error: (e as Error).message };
    }
  };

  const inst = await call("GET", `/repos/${repo}/installation`, jwt);
  if (inst.status === 0) return fail(`GitHub is unreachable (${(inst as { error?: string }).error})`);
  if (inst.status === 401) return fail(`GitHub rejected the App credentials (check ${names.id} and the key)`);
  if (inst.status === 404) return fail(`the App is not installed on ${repo}`);
  if (!inst.ok || !inst.body) return fail(`looking up the installation failed (HTTP ${inst.status})`);
  const installationId = Number(inst.body.id);

  const tok = await call("POST", `/app/installations/${installationId}/access_tokens`, jwt);
  if (!tok.ok || typeof tok.body?.token !== "string") return fail(`could not create an installation token (HTTP ${tok.status})`);
  const list = await call("GET", "/installation/repositories", tok.body.token as string);
  if (!list.ok || !list.body) return fail(`could not list the installation's repositories (HTTP ${list.status})`);
  const repos = ((list.body.repositories as { full_name: string }[]) ?? []).map((r) => r.full_name);

  const shared = parseSharedRepos(env[SHARED_REPOS_ENV]);
  return fail(
    ...shared.invalid.map((e) => `${SHARED_REPOS_ENV}: not an owner/name: ${e}`),
    ...assessInstallation(
      role,
      { permissions: inst.body.permissions as Record<string, string>, repository_selection: inst.body.repository_selection as string },
      repos,
      repo,
      shared.repos,
    ),
  );
}

export async function checkApps(opts: Omit<Parameters<typeof checkApp>[0], "role">): Promise<AppCheckResult[]> {
  return [await checkApp({ ...opts, role: "author" }), await checkApp({ ...opts, role: "reviewer" })];
}
