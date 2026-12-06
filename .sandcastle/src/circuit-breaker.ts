/**
 * Pure circuit-breaker logic: maps "main CI red + factory commit" to
 * OpenRevertPr + SetPaused actions.  No I/O — the caller supplies the facts.
 */
import { Effect } from "effect";
import type { Action, CiStatus } from "./reduce.ts";

export interface MainBranchStatus {
  /** CI result for the latest commit on the base branch. */
  readonly ciStatus: CiStatus;
  /** Full SHA of that commit. */
  readonly latestSha: string;
  /**
   * The issue id if the latest commit is a squash-merge of an `agent/issue-N`
   * PR; null when the commit did not come from the factory.
   */
  readonly factoryIssueId: number | null;
}

/** Returns `agent/revert-<sha7>`. */
export function revertBranchName(sha: string): string {
  return `agent/revert-${sha.slice(0, 7)}`;
}

/**
 * Pure decision: should the circuit breaker fire?
 *
 * - Fires only when main CI is red AND the offending commit came from the
 *   factory (factoryIssueId !== null) AND the factory is not already paused.
 * - Idempotent: a second call with paused=true is a no-op.
 * - A red main that did not come from a factory merge never pauses the factory.
 */
export function applyCircuitBreaker(
  status: MainBranchStatus,
  paused: boolean,
): Action[] {
  if (paused) return [];
  if (status.ciStatus !== "failure") return [];
  if (status.factoryIssueId === null) return [];
  return [
    { type: "OpenRevertPr", sha: status.latestSha, issueId: status.factoryIssueId },
    { type: "SetPaused" },
  ];
}

export type RevertOutcome = "pushed" | "conflict" | "push-failed";

/**
 * Revert `sha` on a fresh `agent/revert-<sha7>` branch cut from origin/<base>
 * and push it. Whatever happens, the working tree is left on <base> with no
 * revert in progress, because the orchestrator keeps using this clone.
 * `conflict` means the revert did not apply cleanly, so it is not a pure inverse.
 */
export function revertAndPush(
  git: (args: string[]) => Promise<unknown>,
  base: string,
  sha: string,
  issueId: number,
): Effect.Effect<RevertOutcome, unknown> {
  const branch = revertBranchName(sha);
  const attempt = (args: string[]) => Effect.tryPromise(() => git(args));
  return Effect.gen(function* () {
    yield* attempt(["checkout", "-B", branch, `origin/${base}`]);
    const applied = yield* attempt(["revert", "--no-commit", sha]).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!applied) return "conflict" as const;
    yield* attempt([
      "commit", "--no-verify",
      "-m", `Revert factory commit ${sha.slice(0, 7)} (issue #${issueId})\n\nThis reverts the squash-merge of agent/issue-${issueId}.`,
    ]);
    return yield* attempt(["push", "--force-with-lease", "origin", branch]).pipe(
      Effect.as("pushed" as const),
      Effect.catch(() => Effect.succeed("push-failed" as const)),
    );
  }).pipe(
    Effect.ensuring(
      attempt(["revert", "--abort"]).pipe(
        Effect.ignore,
        Effect.andThen(attempt(["checkout", "-f", base]).pipe(Effect.ignore)),
      ),
    ),
  );
}
