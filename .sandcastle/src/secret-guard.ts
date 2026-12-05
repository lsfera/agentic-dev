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
 * Scan, then push only if clean. On a hit: nothing is pushed, `comment` gets
 * secretBlockedComment (kinds only), and the kinds are returned. Fails closed:
 * a scan error rejects before any push.
 *
 * The scan runs before every push attempt. `maxAttempts` controls how many
 * times a failing push (not a secret hit) is retried with exponential backoff
 * (#237). Defaults to 1 (no retry); callers opt in by passing maxAttempts > 1.
 */
export async function pushUnlessSecrets(opts: {
  gitRun: GitRun;
  baseRef: string;
  branch: string;
  known: readonly KnownSecret[];
  comment: (body: string) => Promise<unknown>;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ pushed: true } | { pushed: false; kinds: string[] }> {
  const { maxAttempts = 1, sleep, gitRun, baseRef, branch, known, comment } = opts;
  return withRetry(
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
    { maxAttempts, sleep, label: `push ${branch}` },
  );
}
