/**
 * Drives open factory PRs through the M3 flow: wait for CI, review, bounded
 * fix-up rounds, human. The reducer decides; this module gathers the facts and
 * carries the actions out through injected dependencies.
 *
 * All durable state lives on GitHub, so a restart resumes from the open PRs:
 * - only PRs carrying PIPELINE_MARKER are driven;
 * - a head commit that has been dealt with carries `handledMarker(sha)`;
 * - fix-up rounds are counted from their own markers (fixup-rounds.ts);
 * - an issue labelled HUMAN_LABEL is left alone.
 * Only comments written by the orchestrator's own GitHub user are trusted.
 */
import { Effect } from "effect";
import { causeOf, orLog } from "./infra.ts";
import { countFixupRounds, fixupRoundComment, fixupRoundRefundComment } from "./fixup-rounds.ts";
import { formatReviewAsComment } from "./issue-source.ts";
import { findSecrets, type KnownSecret } from "./secret-scan.ts";
import { DEFAULT_DAILY_CAP, mergePolicy, type MergeFacts } from "./merge-policy.ts";
import { reduce, type Action, type Policy, type Pr, type ReviewOutput, type ReviewVerdict, type State } from "./reduce.ts";

export const PIPELINE_MARKER = "<!-- agentic:pipeline -->";
export const HUMAN_LABEL = "ready-for-human";
export const handledMarker = (sha: string): string => `<!-- agentic:pipeline-handled ${sha} -->`;

export const pipelineComment = `${PIPELINE_MARKER}\nThe orchestrator reviews this PR once CI passes.`;

/** One entry of GitHub's status check rollup: a check run or a commit status. */
export interface CheckEntry {
  readonly name: string;
  /** Check runs. */
  readonly status?: string;
  readonly conclusion?: string;
  /** Commit statuses. */
  readonly state?: string;
  readonly url?: string;
}

export type CiVerdict = "pending" | "success" | "failure";

const PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

const isUnfinished = (c: CheckEntry): boolean =>
  c.state !== undefined ? c.state === "PENDING" || c.state === "EXPECTED" : c.status !== "COMPLETED";

export const isFailed = (c: CheckEntry): boolean => !isUnfinished(c) && !PASSING.has(c.state ?? c.conclusion ?? "");

/** Pure: no checks at all counts as pending, never as green. */
export function ciVerdict(checks: readonly CheckEntry[]): CiVerdict {
  if (checks.length === 0 || checks.some(isUnfinished)) return "pending";
  return checks.some(isFailed) ? "failure" : "success";
}

const LOGGED_JOBS = 3;
const LOG_TAIL = 4000;

/** The fix-up brief for red CI: every failed check, plus the tail of the first
 *  failed Actions job logs. An unreadable log is skipped; one that carries
 *  secret material is never passed on. */
export function describeFailures(
  failed: readonly CheckEntry[],
  jobLog: (jobId: string) => Effect.Effect<string, unknown>,
  known: readonly KnownSecret[],
): Effect.Effect<string> {
  const jobs = failed
    .flatMap((c) => {
      const id = c.url?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
      return id ? [{ name: c.name, id }] : [];
    })
    .slice(0, LOGGED_JOBS);
  return Effect.forEach(jobs, ({ name, id }) =>
    jobLog(id).pipe(
      Effect.map((log) =>
        findSecrets(log, known).length > 0
          ? `Log of ${name}: withheld (possible secret).`
          : `Log of ${name} (tail):\n${log.slice(-Math.floor(LOG_TAIL / jobs.length))}`),
      Effect.catch(() => Effect.succeed(`Log of ${name}: not readable.`)),
    ),
  ).pipe(
    Effect.map((logs) => [`Failed checks:\n${failed.map((c) => `- ${c.name}`).join("\n")}`, ...logs].join("\n\n")),
  );
}

export interface PrSnapshot {
  readonly number: number;
  readonly headSha: string;
  readonly open: boolean;
  readonly crossRepo: boolean;
  readonly conflicting: boolean;
  readonly checks: readonly CheckEntry[];
  /** Bodies of the PR comments written by the orchestrator's GitHub user. */
  readonly ownComments: readonly string[];
  readonly issueLabels: readonly string[];
}

export interface ReviewResult {
  readonly verdict: ReviewVerdict;
  readonly output: ReviewOutput | null;
  /** False when the reviewer failed or its text was withheld: nothing to fix from. */
  readonly conclusive: boolean;
  /**
   * True when the review was deferred due to a quota / usage-limit: the
   * pipeline must not post anything, hand the PR over, or write the handled
   * marker — the next tick after the quota resets will review it again.
   */
  readonly deferred?: boolean;
}

export type FixupResult =
  | { readonly result: "pushed" }
  | { readonly result: "blocked"; readonly reason?: string }
  | { readonly result: "failed"; readonly reason: string }
  | { readonly result: "deferred"; readonly resetAt: Date | null };

/** The merge-policy facts only GitHub can answer; the pipeline knows the rest. */
export type PrMergeFacts = Pick<
  MergeFacts,
  "branchUpToDate" | "changedLines" | "changedFiles" | "labels" | "autoMergesToday"
>;

export interface PipelineDeps {
  readonly policy: Policy;
  /** Auto-merges allowed per day (default DEFAULT_DAILY_CAP). */
  readonly dailyCap?: number;
  /**
   * Returns `true` when the circuit breaker has fired and the factory is
   * paused. Called at merge-decision time so the check is always current.
   * Defaults to `false` when omitted.
   */
  readonly paused?: () => boolean;
  /** Facts for merge-policy.ts about the PR at `sha`. A failure means no auto-merge. */
  readonly mergeFacts: (issue: number, sha: string) => Effect.Effect<PrMergeFacts, unknown>;
  readonly snapshot: (issue: number) => Effect.Effect<PrSnapshot, unknown>;
  readonly comment: (prNumber: number, body: string) => Effect.Effect<void, unknown>;
  readonly addLabel: (issue: number, label: string) => Effect.Effect<void, unknown>;
  readonly removeLabel: (issue: number, label: string) => Effect.Effect<void, unknown>;
  readonly failureDetails: (failed: readonly CheckEntry[]) => Effect.Effect<string>;
  /** Point the local agent branch at the remote one; yields its head sha. */
  readonly syncBranch: (issue: number) => Effect.Effect<string, unknown>;
  readonly review: (issue: number) => Effect.Effect<ReviewResult>;
  /** `reviewedSha` is the commit the review saw; only that commit may be approved. */
  readonly postReview: (issue: number, output: ReviewOutput, reviewedSha: string) => Effect.Effect<void, unknown>;
  /** Must refuse if the PR head is no longer `sha`. */
  readonly enableAutoMerge: (issue: number, sha: string) => Effect.Effect<void, unknown>;
  readonly fixup: (issue: number, brief: string) => Effect.Effect<FixupResult>;
}

export interface PipelineWork {
  readonly issue: number;
  readonly status: "success" | "failure";
  readonly snapshot: PrSnapshot;
}

export function createPipeline(deps: PipelineDeps) {
  /** Last settled CI result per issue: a result counts once two ticks agree,
   *  because checks can register one after another. */
  const lastSettled = new Map<number, string>();
  /** In-memory mirror of the handled markers, in case posting one fails. */
  const handled = new Set<string>();

  const scan = (issue: number): Effect.Effect<PipelineWork | null> =>
    deps.snapshot(issue).pipe(
      Effect.map((s): PipelineWork | null => {
        if (!s.open || s.crossRepo || s.conflicting) return null;
        if (!s.ownComments.some((body) => body.includes(PIPELINE_MARKER))) return null;
        if (s.issueLabels.includes(HUMAN_LABEL)) return null;
        if (handled.has(s.headSha) || s.ownComments.some((body) => body.includes(handledMarker(s.headSha)))) return null;
        const status = ciVerdict(s.checks);
        if (status === "pending") {
          lastSettled.delete(issue);
          return null;
        }
        const seen = `${s.headSha}:${status}`;
        if (lastSettled.get(issue) !== seen) {
          lastSettled.set(issue, seen);
          return null;
        }
        return { issue, status, snapshot: s };
      }),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          console.warn(`[pipeline] #${issue} could not read its PR:`, cause);
          return null;
        }),
      ),
    );

  const run = (work: PipelineWork): Effect.Effect<void> => {
    const { issue, status, snapshot } = work;
    const prefix = `[pipeline] #${issue}`;
    const pr: Pr = { issue, ciStatus: status, merged: false };
    const max = deps.policy.maxFixupRounds ?? 2;
    let rounds = countFixupRounds(snapshot.ownComments);
    let movedOn = false;
    let deferred = false;
    const state = (): State => ({
      issues: [], prs: [pr], inFlight: [issue], policy: deps.policy, fixupRounds: { [issue]: rounds },
    });

    const unlabel = (label: string) => deps.removeLabel(issue, label).pipe(orLog(`${prefix} could not remove ${label}:`));
    const handOver = (why: string) =>
      Effect.sync(() => console.log(`${prefix} → ${why}; parked for a human`)).pipe(
        Effect.andThen(deps.addLabel(issue, HUMAN_LABEL).pipe(orLog(`${prefix} could not add ${HUMAN_LABEL}:`))),
      );

    const execute = (actions: readonly Action[]): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        for (const action of actions) {
          switch (action.type) {
            case "Relabel":
              yield* deps.addLabel(action.issueId, action.label).pipe(orLog(`${prefix} could not add ${action.label}:`));
              break;
            case "RemoveLabel":
              yield* unlabel(action.label);
              break;
            case "StartReview":
              yield* reviewAndFollowUp;
              break;
            case "StartFixup": {
              rounds += 1;
              // Recorded before the run: an unrecorded round must not happen.
              yield* deps.comment(snapshot.number, fixupRoundComment(rounds, max));
              console.log(`${prefix} → fix-up round ${rounds}/${max}`);
              const result = yield* deps.fixup(issue, action.brief);
              if (result.result === "deferred") {
                // Quota / usage-limit: refund the pre-recorded round so it doesn't
                // count against maxFixupRounds. The refund is durable (comment) so a
                // restart also sees the correct count. Skip hand-over and handled marker.
                rounds -= 1;
                yield* deps.comment(snapshot.number, fixupRoundRefundComment());
                deferred = true;
              } else if (result.result === "blocked") {
                yield* handOver(result.reason ?? "the fix-up was blocked by the secret scan");
              } else if (result.result === "pushed") {
                yield* execute(reduce(state(), { type: "FixupFinished", pr }));
              } else {
                console.log(`${prefix} fix-up failed: ${result.reason}`);
                yield* execute(reduce(state(), { type: "FixupFailed", pr }));
              }
              break;
            }
            case "WaitForHuman":
              yield* handOver("no automatic step left");
              break;
          }
        }
      });

    const reviewAndFollowUp: Effect.Effect<void, unknown> = Effect.gen(function* () {
      const sha = yield* deps.syncBranch(issue);
      if (sha !== snapshot.headSha) {
        movedOn = true;
        yield* unlabel("agent:in-review");
        return;
      }
      const review = yield* deps.review(issue);
      console.log(`${prefix} review verdict: ${review.verdict}`);
      if (review.deferred) {
        // Quota / usage-limit: skip posting, skip hand-over, skip the handled
        // marker so the next scan after the reset reviews it again.
        deferred = true;
        return;
      }
      const { output } = review;
      // A pass is posted (as an approval) only when the review is usable.
      if (output && (review.verdict !== "pass" || review.conclusive)) {
        yield* deps.postReview(issue, output, sha).pipe(orLog(`${prefix} could not post the review:`));
      }
      if (!review.conclusive) {
        yield* handOver("the review produced no usable result");
        yield* unlabel("agent:in-review");
        return;
      }
      const followUps = reduce(state(), {
        type: "ReviewFinished", issue, pr, verdict: review.verdict,
        details: output ? formatReviewAsComment(output) : undefined,
      });
      for (const action of followUps) {
        if (action.type !== "EnableAutoMerge") {
          yield* execute([action]);
          continue;
        }
        // Only a green, reviewed PR gets here; the policy adds size, paths, labels and the cap.
        const decision = yield* deps.mergeFacts(issue, sha).pipe(
          Effect.map((facts) =>
            mergePolicy({
              ...facts,
              labels: [...facts.labels, ...snapshot.issueLabels],
              ciStatus: status,
              reviewerApproved: true,
              blockingComments: 0,
              paused: deps.paused?.() ?? false,
              dailyCap: deps.dailyCap ?? DEFAULT_DAILY_CAP,
            }),
          ),
          Effect.catch((err) =>
            Effect.succeed({ type: "WaitForHuman" as const, reason: `its merge facts could not be read (${String(causeOf(err))})` }),
          ),
        );
        if (decision.type === "WaitForHuman") {
          yield* deps.comment(snapshot.number, `Not auto-merging: ${decision.reason}. A person needs to merge this PR.`).pipe(
            orLog(`${prefix} could not post the merge-policy comment:`),
          );
          yield* handOver(`the merge policy says wait: ${decision.reason}`);
          continue;
        }
        yield* deps.enableAutoMerge(issue, sha).pipe(
          Effect.catch((err) => handOver(`auto-merge could not be enabled (${String(causeOf(err))})`)),
        );
      }
    });

    return Effect.gen(function* () {
      const details = status === "failure" ? yield* deps.failureDetails(snapshot.checks.filter(isFailed)) : undefined;
      console.log(`${prefix} CI ${status} on ${snapshot.headSha.slice(0, 7)}`);
      yield* execute(reduce(state(), { type: "CiFinished", pr, status, details }));
      if (movedOn || deferred) return;
      handled.add(snapshot.headSha);
      yield* deps.comment(snapshot.number, handledMarker(snapshot.headSha));
    }).pipe(
      // Anything left unhandled is picked up again on a later tick.
      Effect.catchCause((cause) => Effect.sync(() => console.error(`${prefix} pipeline step failed:`, cause))),
    );
  };

  return { scan, run };
}
