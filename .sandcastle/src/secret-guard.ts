/**
 * secret-guard (#183): nothing secret leaves the orchestrator for GitHub.
 *
 * The agent sandbox holds its own CLAUDE_CODE_OAUTH_TOKEN, and the orchestrator
 * publishes what the agent produces: the pushed branch (diffs and commit
 * messages), memory entries and review comments. A prompt injection or an
 * honest mistake could put a secret in any of them. Each is scanned with
 * `findSecrets` (known values held by the orchestrator, plus secret-shaped
 * tokens) before it goes out:
 *
 * - branch: the push is refused, no PR is opened, the issue gets a comment
 *   naming the secret kinds (never values) and waits for a human;
 * - memory entries: dropped;
 * - review: withheld and replaced by a changes-requested stub.
 *
 * The PR title and body are built by the orchestrator from the issue, not the
 * agent, so they carry no agent output beyond commit SHAs.
 */
import type { GitRun } from "./infra.ts";
import type { ReviewOutput } from "./reduce.ts";
import { parseEnvValue } from "./review-snapshot.ts";
import { findSecrets, type KnownSecret } from "./secret-scan.ts";
import { withRetry } from "./retry.ts";

/** Hidden marker on the issue comment that records a blocked push. */
export const SECRET_BLOCKED_MARKER = "<!-- agentic:secret-blocked -->";

/** Env var names whose values are treated as secrets. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)$/i;

/**
 * The secret values the orchestrator holds: every env var whose name looks
 * like a secret, plus the OAuth token from `.sandcastle/.env` (sandcastle
 * passes it to the agent sandboxes). Values under 8 characters are ignored
 * (findSecrets would match too much).
 */
export function knownSecretsFromEnv(env: Record<string, string | undefined>, sandcastleDotEnv: string): KnownSecret[] {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SECRET_NAME.test(name)) out.set(name, value);
  }
  const oauth = parseEnvValue(sandcastleDotEnv, "CLAUDE_CODE_OAUTH_TOKEN");
  if (oauth && oauth.length >= 8) out.set("CLAUDE_CODE_OAUTH_TOKEN", oauth);
  return [...out].map(([name, value]) => ({ name, value }));
}

/**
 * Scan everything a push of `branch` would publish beyond `baseRef`: each
 * commit's message and patch. Fails closed: a git error rejects, and the
 * caller must not push.
 */
export async function scanBranchForSecrets(
  gitRun: GitRun,
  baseRef: string,
  branch: string,
  known: readonly KnownSecret[],
): Promise<string[]> {
  const r = (await gitRun(["log", "-p", "--no-color", "--no-ext-diff", "--format=%H%n%B", `${baseRef}..${branch}`])) as
    | { stdout?: unknown }
    | undefined;
  return findSecrets(String(r?.stdout ?? ""), known);
}

/** Issue comment for a blocked push. Names the kinds, never the values. */
export function secretBlockedComment(kinds: readonly string[], branch: string): string {
  return [
    SECRET_BLOCKED_MARKER,
    `**Push blocked: the agent's branch contains secret material.** Found: ${kinds.map((k) => `\`${k}\``).join(", ")}.`,
    "",
    `Nothing was pushed and no PR was opened. The branch \`${branch}\` is kept locally for inspection.`,
    "If a real credential is involved, rotate it. This issue is left for a human and won't be retried automatically.",
  ].join("\n");
}

/** Drop memory entries that contain secrets; report how many were dropped. */
export function filterMemoryEntries<T>(entries: readonly T[], known: readonly KnownSecret[]): { kept: T[]; dropped: number } {
  const kept = entries.filter((e) => findSecrets(JSON.stringify(e), known).length === 0);
  return { kept, dropped: entries.length - kept.length };
}

/**
 * Withhold a review that contains secrets: it becomes changes-requested with
 * no comments, and a summary naming only the kinds found.
 */
export function sanitizeReviewOutput(output: ReviewOutput | null, known: readonly KnownSecret[]): ReviewOutput | null {
  if (!output) return output;
  const kinds = findSecrets(JSON.stringify(output), known);
  if (kinds.length === 0) return output;
  return {
    verdict: "changes-requested",
    summary:
      `The automated review was withheld because its text contained secret material (${kinds.join(", ")}). ` +
      `A human must review this PR.`,
    comments: [],
  };
}

/**
 * Returns true when a push error is a permanent App permission rejection that
 * retrying cannot fix. Specifically detects GitHub's "without `workflows`
 * permission" message, which appears when the author App lacks the workflows
 * scope and the branch touches .github/workflows/. Fail-open: an unreadable
 * error (no stderr, unexpected shape) returns false so the existing retry path
 * is used instead (#277).
 */
export function isPermanentPushError(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const e = err as Record<string, unknown>;
  const raw = e["stderr"];
  const stderr =
    typeof raw === "string"
      ? raw
      : raw != null && typeof (raw as { toString?: unknown }).toString === "function"
        ? (raw as { toString(): string }).toString()
        : "";
  return /without `workflows` permission/.test(stderr);
}

/**
 * Scan, then push only if clean. On a hit: nothing is pushed, `comment` gets
 * secretBlockedComment (kinds only), and the kinds are returned. Fails closed:
 * a scan error rejects before any push.
 *
 * The scan runs before every push attempt. `maxAttempts` controls how many
 * times a failing push (not a secret hit) is retried with exponential backoff
 * (#237). Defaults to 1 (no retry); callers opt in by passing maxAttempts > 1.
 *
 * A push permanently rejected for a missing App permission (e.g. `workflows`)
 * is not retried: `withRetry` aborts after one attempt and
 * `{ pushed: false, permissionDenied }` is returned instead of throwing (#277).
 */
export async function pushUnlessSecrets(opts: {
  gitRun: GitRun;
  baseRef: string;
  branch: string;
  known: readonly KnownSecret[];
  comment: (body: string) => Promise<unknown>;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ pushed: true } | { pushed: false; kinds: string[] } | { pushed: false; permissionDenied: string }> {
  const { maxAttempts = 1, sleep, gitRun, baseRef, branch, known, comment } = opts;
  try {
    return await withRetry(
      async () => {
        const kinds = await scanBranchForSecrets(gitRun, baseRef, branch, known);
        if (kinds.length > 0) {
          await comment(secretBlockedComment(kinds, branch)).catch((err) =>
            console.error(`[secret-guard] could not post the secret-blocked comment:`, err),
          );
          // Return (not throw) so the retry loop does not fire for secret hits.
          return { pushed: false as const, kinds };
        }
        await gitRun(["push", "origin", branch]);
        return { pushed: true as const };
      },
      { maxAttempts, sleep, label: `push ${branch}`, shouldRetry: (err) => !isPermanentPushError(err) },
    );
  } catch (err) {
    if (isPermanentPushError(err)) {
      const e = err as Record<string, unknown>;
      const raw = e["stderr"];
      const reason =
        typeof raw === "string"
          ? raw
          : raw != null && typeof (raw as { toString?: unknown }).toString === "function"
            ? (raw as { toString(): string }).toString()
            : String(err);
      return { pushed: false, permissionDenied: reason };
    }
    throw err;
  }
}
