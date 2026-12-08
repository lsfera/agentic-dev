/**
 * Author-App installation tokens for the orchestrator's git (#149, ADR-0031).
 *
 * Fetches and pushes authenticate with a short-lived token minted from a GitHub
 * App installed on this one repository, instead of the user's ssh-agent (whose
 * key reaches every repo they own and can push workflow files):
 *
 *   App private key --RS256 JWT--> GET /repos/{repo}/installation
 *                   --JWT--> POST /app/installations/{id}/access_tokens
 *                            {repositories: [<this repo>]}   -> 1-hour token
 *
 * The App itself carries no `workflows` permission, so a push touching
 * `.github/workflows` is rejected by GitHub. The token is cached and refreshed
 * before it expires, and handed to git through a config env var scoped to
 * github.com, so it never appears in process arguments or on disk.
 *
 * Any failure is a TokenMintError (no secret in its message). There is no
 * fallback to GH_TOKEN or ssh: the caller parks the issue and stops.
 */
import { createSign } from "node:crypto";

/** Hidden marker on the issue comment recording a token-mint failure. */
export const TOKEN_FAILED_MARKER = "<!-- agentic:token-mint-failed -->";

export class TokenMintError extends Error {
  override readonly name = "TokenMintError";
}

export interface AppConfig {
  readonly appId: string;
  /** PEM private key. Never logged. */
  readonly privateKey: string;
  /** owner/name the token is scoped to. */
  readonly repo: string;
}

export type ParsedAppConfig =
  | { readonly ok: true; readonly config: AppConfig }
  | { readonly ok: false; readonly error: string };

/** owner/name from an scp-style, ssh:// or https GitHub URL; undefined for other hosts. */
export function repoFromUrl(url: string): string | undefined {
  const m =
    /^[^@/]+@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^ssh:\/\/[^@/]+@github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return m?.[1];
}

/** The https form of a GitHub remote URL (what App tokens authenticate). */
export function toHttpsUrl(url: string): string {
  const repo = repoFromUrl(url);
  if (!repo) throw new Error(`the remote '${url}' is not a GitHub URL; App-token pushes need github.com`);
  return `https://github.com/${repo}.git`;
}

/**
 * Read GITHUB_APP_ID and the private key (GITHUB_APP_PRIVATE_KEY_PATH, a PEM
 * file readable by the orchestrator, never mounted into sandboxes).
 */
export async function parseAppConfig(
  env: Record<string, string | undefined>,
  repo: string,
  readFile: (path: string) => Promise<string>,
): Promise<ParsedAppConfig> {
  const appId = env.GITHUB_APP_ID?.trim();
  const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
  const missing = [!appId && "GITHUB_APP_ID", !keyPath && "GITHUB_APP_PRIVATE_KEY_PATH"].filter(Boolean);
  if (missing.length) return { ok: false, error: `${missing.join(" and ")} must be set (author GitHub App)` };
  let privateKey: string;
  try {
    privateKey = await readFile(keyPath!);
  } catch {
    return { ok: false, error: `cannot read the App private key at ${keyPath} (GITHUB_APP_PRIVATE_KEY_PATH)` };
  }
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) {
    return { ok: false, error: `${keyPath} is not a PEM private key` };
  }
  return { ok: true, config: { appId: appId!, privateKey, repo } };
}

/**
 * Read GITHUB_REVIEWER_APP_ID and the private key (GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH).
 * Returns ok:false with an error string when either is missing or unreadable — the caller
 * treats this as "no reviewer App configured" and falls back to plain PR comments.
 */
export async function parseReviewerAppConfig(
  env: Record<string, string | undefined>,
  repo: string,
  readFile: (path: string) => Promise<string>,
): Promise<ParsedAppConfig> {
  const appId = env.GITHUB_REVIEWER_APP_ID?.trim();
  const keyPath = env.GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH?.trim();
  const missing = [!appId && "GITHUB_REVIEWER_APP_ID", !keyPath && "GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH"].filter(Boolean);
  if (missing.length) return { ok: false, error: `${missing.join(" and ")} not set (reviewer GitHub App)` };
  let privateKey: string;
  try {
    privateKey = await readFile(keyPath!);
  } catch {
    return { ok: false, error: `cannot read the reviewer App private key at ${keyPath} (GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH)` };
  }
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) {
    return { ok: false, error: `${keyPath} is not a PEM private key` };
  }
  return { ok: true, config: { appId: appId!, privateKey, repo } };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** RS256 App JWT. `iat` is backdated 60 s for clock skew; lifetime is 9 minutes (GitHub's max is 10). */
export function createAppJwt(appId: string, privateKeyPem: string, nowSec: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 9 * 60, iss: appId }));
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKeyPem);
  return `${header}.${payload}.${b64url(signature)}`;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface InstallationTokenProvider {
  /** A valid installation token, minting or refreshing as needed. Rejects with TokenMintError. */
  get(): Promise<string>;
}

/** Refresh when fewer than this many seconds remain. */
const REFRESH_MARGIN_SEC = 5 * 60;

export function createInstallationTokenProvider(opts: {
  config: AppConfig;
  fetch?: FetchLike;
  now?: () => number;
  apiUrl?: string;
}): InstallationTokenProvider {
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init as RequestInit) as ReturnType<FetchLike>);
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const api = opts.apiUrl ?? "https://api.github.com";
  const repoName = opts.config.repo.split("/")[1];
  let installationId: number | undefined;
  let cached: { token: string; expiresAt: number } | undefined;
  let inflight: Promise<string> | undefined;

  const call = async (what: string, url: string, method: string, jwt: string, body?: unknown) => {
    let res;
    try {
      res = await doFetch(url, {
        method,
        headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new TokenMintError(`${what}: GitHub is unreachable (${(err as Error).message})`);
    }
    if (!res.ok) throw new TokenMintError(`${what} failed (HTTP ${res.status})`);
    return (await res.json()) as Record<string, unknown>;
  };

  const mint = async (): Promise<string> => {
    let jwt: string;
    try {
      jwt = createAppJwt(opts.config.appId, opts.config.privateKey, now());
    } catch {
      throw new TokenMintError("could not sign the App JWT: the private key is invalid");
    }
    if (installationId === undefined) {
      const inst = await call("looking up the App installation", `${api}/repos/${opts.config.repo}/installation`, "GET", jwt);
      installationId = Number(inst.id);
    }
    const t = await call(
      "creating the installation access token",
      `${api}/app/installations/${installationId}/access_tokens`,
      "POST",
      jwt,
      { repositories: [repoName] },
    );
    const token = String(t.token ?? "");
    const expiresAt = Math.floor(Date.parse(String(t.expires_at)) / 1000);
    if (!token || Number.isNaN(expiresAt)) throw new TokenMintError("creating the installation access token: unexpected response");
    cached = { token, expiresAt };
    return token;
  };

  return {
    async get() {
      if (cached && cached.expiresAt - now() > REFRESH_MARGIN_SEC) return cached.token;
      inflight ??= mint().finally(() => { inflight = undefined; });
      return inflight;
    },
  };
}

/**
 * git config env that authenticates github.com requests with `token`. Env
 * (GIT_CONFIG_COUNT/KEY/VALUE) keeps the token out of process args and out of
 * any repo config, and beats repo config.
 */
export function gitAuthEnv(token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/** Issue comment when a token can't be minted. Reason only, never a key. */
export function tokenFailedComment(reason: string, branch?: string): string {
  return [
    TOKEN_FAILED_MARKER,
    `**The orchestrator could not get a GitHub App token: ${reason}.**`,
    "",
    branch
      ? `Nothing was pushed. The commits are on the local branch \`${branch}\` in the orchestrator's checkout, ` +
        "and are lost if that checkout is deleted. Check them for secrets before pushing them yourself."
      : "The agent had not started yet, so no work was lost.",
    "The orchestrator is stopping; this issue is left for a human and no retry was used.",
    "Fix the App or its key (see docs/github-token.md), then restart and re-label this issue `ready-for-agent`.",
  ].join("\n");
}
