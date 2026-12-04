/**
 * Pure merge policy: may the factory merge this PR by itself?
 *
 * Fail-closed: AutoMerge needs every condition to hold, and a fact that cannot
 * be read (no files, a NaN count) never counts in favour of merging. The
 * caller gathers the facts; this module performs no I/O.
 */
import type { CiStatus } from "./reduce.ts";

export const MAX_CHANGED_LINES = 300;
export const MAX_CHANGED_FILES = 10;
export const HIGH_RISK_LABEL = "risk:high";
/** Auto-merges per day unless the caller configures another cap. */
export const DEFAULT_DAILY_CAP = 5;

export interface MergeFacts {
  readonly ciStatus: CiStatus;
  readonly branchUpToDate: boolean;
  readonly reviewerApproved: boolean;
  readonly blockingComments: number;
  /** Added plus deleted lines. */
  readonly changedLines: number;
  /** Every touched path, repo-relative; a rename lists both its old and new path. */
  readonly changedFiles: readonly string[];
  readonly labels: readonly string[];
  readonly paused: boolean;
  readonly autoMergesToday: number;
  readonly dailyCap: number;
}

export type MergeDecision =
  | { readonly type: "AutoMerge" }
  | { readonly type: "WaitForHuman"; readonly reason: string };

/** Paths a human must always look at, matched against the repo-relative path. */
const PROTECTED: readonly RegExp[] = [
  // CI, ownership and agent instructions
  /^\.github\//,
  /(^|\/)(CODEOWNERS|CLAUDE\.md|AGENTS\.md)$/,
  /(^|\/)skills\//,
  // manifests and lockfiles
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/,
  /(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum))$/,
  /(^|\/)(pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt)$/,
  /(^|\/)(packages\.lock\.json|Directory\.Packages\.props|[^/]+\.(cs|fs|vb)proj)$/,
  // migrations
  /(^|\/)[Mm]igrations\//,
  // release configuration
  /(^|\/)(release-plz\.toml|\.releaserc(\.[^/]+)?|release\.config\.[^/]+|\.goreleaser\.ya?ml)$/,
  /(^|\/)\.changeset\//,
  // the factory's own machinery, and anything that defines an image
  /^\.(claude|sandcastle|devcontainer)\//,
  /(^|\/)(Dockerfile(\.[^/]+)?|[^/]+\.Dockerfile)$/,
];

export const isProtectedPath = (path: string): boolean => PROTECTED.some((pattern) => pattern.test(path));

const wait = (reason: string): MergeDecision => ({ type: "WaitForHuman", reason });

/** The first unmet condition decides the reason. */
export function mergePolicy(facts: MergeFacts): MergeDecision {
  if (facts.paused) return wait("the factory is paused");
  if (facts.ciStatus !== "success") return wait(`CI is ${facts.ciStatus}`);
  if (!facts.branchUpToDate) return wait("the branch is not up to date with its base");
  if (!facts.reviewerApproved) return wait("the reviewer has not approved");
  if (facts.blockingComments !== 0) return wait(`${facts.blockingComments} blocking review comment(s)`);
  if (!(facts.changedLines <= MAX_CHANGED_LINES)) {
    return wait(`${facts.changedLines} changed lines (limit ${MAX_CHANGED_LINES})`);
  }
  if (facts.changedFiles.length === 0) return wait("the changed file list is empty or unknown");
  if (facts.changedFiles.length > MAX_CHANGED_FILES) {
    return wait(`${facts.changedFiles.length} changed files (limit ${MAX_CHANGED_FILES})`);
  }
  const protectedPath = facts.changedFiles.find(isProtectedPath);
  if (protectedPath !== undefined) return wait(`protected path: ${protectedPath}`);
  if (facts.labels.includes(HIGH_RISK_LABEL)) return wait(`labelled ${HIGH_RISK_LABEL}`);
  if (!(facts.autoMergesToday < facts.dailyCap)) {
    return wait(`daily cap reached (${facts.autoMergesToday} of ${facts.dailyCap})`);
  }
  return { type: "AutoMerge" };
}
