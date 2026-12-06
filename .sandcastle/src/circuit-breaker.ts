/**
 * Pure circuit-breaker logic: maps "main CI red + factory commit" to
 * OpenRevertPr + SetPaused actions.  No I/O — the caller supplies the facts.
 */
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
