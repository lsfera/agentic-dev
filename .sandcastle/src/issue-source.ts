/**
 * IssueSource — the GitHub adapter. Thin wrapper over the `gh` CLI: list ready
 * issues, read one, claim/relabel, comment, and open a PR. No decision logic
 * lives here (that is the reducer's job); this only carries out actions and
 * shapes GitHub state into the reducer's `Issue` type.
 *
 * Runs inside the outer devcontainer, where `gh` is already authenticated.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { Effect } from "effect";
import { GhError } from "./errors.ts";
import type { CheckEntry, PrMergeFacts, PrSnapshot } from "./pipeline.ts";
import { READY_LABEL, PAUSED_LABEL, agentBranchIssue, type Issue, type Pr, type CiStatus, type ReviewOutput } from "./reduce.ts";
import type { MainBranchStatus } from "./circuit-breaker.ts";

const exec = promisify(execFile);

/**
 * Render a structured review verdict as plain markdown, for postPrReview's
 * final fallback (a plain PR comment) when GitHub's formal review API is
 * unavailable (self-review restriction — see postPrReview).
 */
export function formatReviewAsComment(output: ReviewOutput): string {
  // The text is the model's and is posted under the orchestrator's identity, whose
  // PR comments carry its hidden markers: no HTML comment may survive in it.
  const inert = (text: string) => text.replaceAll("<!--", "&lt;!--");
  const header = `**AI review: ${output.verdict}**\n\n${inert(output.summary)}`;
  if (output.comments.length === 0) return header;
  const commentsBlock = output.comments
    .map((c) => `**${inert(c.path)}:${c.line}** — ${inert(c.body)}`)
    .join("\n\n");
  return `${header}\n\n---\n${commentsBlock}`;
}

/** Parse "Blocked by #N" references from an issue body (one or many). */
export function parseBlockedBy(body: string): number[] {
  const idx = body.search(/blocked\s+by\b/i);
  if (idx < 0) return [];
  const rest = body.slice(idx);
  // Stop at the next markdown section header, if any.
  const end = rest.search(/\n##/);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/#(\d+)/g)].map((m) => parseInt(m[1], 10));
}

export interface GhIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly labels: { name: string }[];
}

/** `fetch`-compatible signature used for direct GitHub API calls (reviewer token). */
export type IssueSourceFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface IssueSourceOpts {
  /** `fetch`-compatible function for direct GitHub API calls. Injectable for tests. */
  readonly fetch?: IssueSourceFetch;
  /** Reviewer App token provider. When set, reviews are posted as the reviewer App. */
  readonly reviewerTokenProvider?: { get(): Promise<string> };
  /** Repo slug (owner/repo) for fetch-based review posts. Falls back to the `repo` constructor arg. */
  readonly fetchApiRepo?: string;
  /** GitHub API base URL for fetch-based calls (default: https://api.github.com). */
  readonly apiUrl?: string;
}

export class IssueSource {
  /** @param repo optional "owner/name"; omit to use the cwd repo's origin. */
  constructor(private readonly repo?: string, private readonly opts?: IssueSourceOpts) {}

  private fullArgs(args: string[]): string[] {
    // `gh api` has no -R flag: its repo goes in the path (apiRepo).
    return this.repo && args[0] !== "api" ? ["-R", this.repo, ...args] : args;
  }

  /** Path prefix for `gh api`; without an explicit repo, gh fills the
   *  placeholders from the cwd repo. */
  private get apiRepo(): string {
    return `repos/${this.repo ?? "{owner}/{repo}"}`;
  }

  /** Run `gh`, failing with a typed GhError. `op` names the call for diagnostics. */
  private gh(op: string, args: string[]): Effect.Effect<{ stdout: string }, GhError> {
    return Effect.tryPromise({
      try: () => exec("gh", this.fullArgs(args), { maxBuffer: 16 * 1024 * 1024 }),
      catch: (cause) => new GhError({ op, cause }),
    });
  }

  /** `gh` with a JSON stdout payload, parsed (a parse failure is a GhError too). */
  private ghJson<T>(op: string, args: string[]): Effect.Effect<T, GhError> {
    return this.gh(op, args).pipe(
      Effect.flatMap(({ stdout }) =>
        Effect.try({
          try: () => JSON.parse(stdout) as T,
          catch: (cause) => new GhError({ op, cause }),
        }),
      ),
    );
  }

  private ghWithInput(op: string, args: string[], input: string): Effect.Effect<{ stdout: string }, GhError> {
    return Effect.callback<{ stdout: string }, GhError>((resume) => {
      const child = spawn("gh", this.fullArgs(args), { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("close", (code: number | null) => {
        if (code !== 0) resume(Effect.fail(new GhError({ op, cause: new Error(`gh exited ${code}: ${stderr}`) })));
        else resume(Effect.succeed({ stdout }));
      });
      child.on("error", (cause) => resume(Effect.fail(new GhError({ op, cause }))));
      child.stdin.write(input);
      child.stdin.end();
      return Effect.sync(() => { child.kill(); });
    });
  }

  /**
   * Open issues carrying the ready label, with body refs and native GitHub
   * dependency blockers merged. Issues that are parent specs
   * (subIssuesSummary.total > 0) are excluded even when labelled ready.
   */
  listReady(): Effect.Effect<Issue[], GhError> {
    return this.ghJson<RawIssue[]>("listReady", [
      "issue", "list",
      "--state", "open",
      "--label", READY_LABEL,
      "--json", "number,labels,body,subIssuesSummary",
    ]).pipe(
      Effect.map((raw) => raw.filter((r) => (r.subIssuesSummary?.total ?? 0) === 0)),
      Effect.flatMap((filtered) =>
        Effect.forEach(
          filtered,
          (r) =>
            this.fetchNativeBlockers(r.number).pipe(
              Effect.map((native) => ({
                id: r.number,
                labels: r.labels.map((l) => l.name),
                blockedBy: dedup([...parseBlockedBy(r.body), ...native]),
              })),
            ),
          { concurrency: "unbounded" },
        ),
      ),
    );
  }

  /** All open issues (regardless of label), with dependency refs parsed. */
  listAll(): Effect.Effect<Issue[], GhError> {
    return this.ghJson<RawIssue[]>("listAll", [
      "issue", "list",
      "--state", "open",
      "--json", "number,labels,body,subIssuesSummary",
    ]).pipe(
      Effect.flatMap((raw) =>
        Effect.forEach(
          raw,
          (r) =>
            this.fetchNativeBlockers(r.number).pipe(
              Effect.map((native) => ({
                id: r.number,
                labels: r.labels.map((l) => l.name),
                blockedBy: dedup([...parseBlockedBy(r.body), ...native]),
              })),
            ),
          { concurrency: "unbounded" },
        ),
      ),
    );
  }

  /**
   * Fetch native GitHub dependency blockers for issue `n`.
   *
   * Rule: open blockers are always included; closed ones are included only
   * when resolved via a merged `agent/issue-N` PR (the form the reducer
   * recognises). A failure propagates as GhError rather than silently
   * returning an empty list, so a blocked issue is never made workable by a
   * transient API error.
   */
  private fetchNativeBlockers(n: number): Effect.Effect<number[], GhError> {
    return this.ghJson<{ number: number; state: string }[]>(
      "fetchNativeBlockers",
      ["api", `${this.apiRepo}/issues/${n}/dependencies/blocked_by`],
    ).pipe(
      Effect.flatMap((blockers) =>
        Effect.forEach(
          blockers,
          (b): Effect.Effect<number | null, GhError> => {
            if (b.state === "open") return Effect.succeed(b.number);
            // Closed: include only if resolved by a merged agent PR.
            // `--head` matches the branch name in forks too.
            return this.ghJson<{ isCrossRepository?: boolean }[]>(
              "fetchNativeBlockers",
              ["pr", "list", "--head", `agent/issue-${b.number}`, "--state", "merged", "--json", "number,isCrossRepository"],
            ).pipe(Effect.map((prs) => (prs.some((pr) => pr.isCrossRepository === false) ? b.number : null)));
          },
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map((results) => results.filter((v): v is number => v !== null)),
    );
  }

  /** Merged PRs opened from `agent/issue-N` branches, mapped back to issue ids. */
  listMergedPrs(): Effect.Effect<Pr[], GhError> {
    return this.ghJson<ListedPr[]>("listMergedPrs", [
      "pr", "list",
      "--state", "merged",
      "--json", "number,headRefName,isCrossRepository",
    ]).pipe(
      Effect.map((raw) =>
        raw.flatMap((pr): Pr[] => {
          const issue = factoryIssue(pr);
          return issue === null ? [] : [{ issue, ciStatus: "success" as CiStatus, merged: true }];
        }),
      ),
    );
  }

  /** Open PRs from `agent/issue-N` branches, mapped back to issue ids. */
  listOpenPrs(): Effect.Effect<Pr[], GhError> {
    return this.ghJson<(ListedPr & { mergeable: string })[]>("listOpenPrs", [
      "pr", "list",
      "--state", "open",
      // Above gh's default of 30, so other people's PRs can't easily crowd ours out.
      "--limit", "500",
      "--json", "number,headRefName,isCrossRepository,mergeable",
    ]).pipe(
      Effect.map((raw) =>
        raw.flatMap((pr): Pr[] => {
          const issue = factoryIssue(pr);
          if (issue === null) return [];
          // A CONFLICTING PR can never auto-merge; mark it so the reducer does
          // not keep the loop alive forever waiting on it (#23).
          const ciStatus: CiStatus = pr.mergeable === "CONFLICTING" ? "conflicting" : "pending";
          return [{ issue, ciStatus, merged: false }];
        }),
      ),
    );
  }

  /** Enable GitHub-native auto-merge on the PR for the given issue. With
   *  `headSha`, GitHub refuses if the PR head is no longer that commit. */
  enableAutoMerge(issueId: number, headSha?: string): Effect.Effect<void, GhError> {
    return this.gh("enableAutoMerge", [
      "pr", "merge", `agent/issue-${issueId}`, "--auto", "--squash",
      ...(headSha ? ["--match-head-commit", headSha] : []),
    ]).pipe(Effect.asVoid);
  }

  /** Enable GitHub-native auto-merge on the PR for the given head branch. */
  enableAutoMergeByBranch(branch: string): Effect.Effect<void, GhError> {
    return this.gh("enableAutoMergeByBranch", [
      "pr", "merge", branch, "--auto", "--squash",
    ]).pipe(Effect.asVoid);
  }

  /** What the pipeline needs to know about the PR of `agent/issue-N`. */
  prSnapshot(issueId: number): Effect.Effect<PrSnapshot, GhError> {
    return Effect.all([
      this.ghJson<RawPr>("prSnapshot", [
        "pr", "view", `agent/issue-${issueId}`,
        "--json", "number,headRefOid,isCrossRepository,mergeable,state,statusCheckRollup,comments",
      ]),
      this.get(issueId),
    ]).pipe(
      Effect.map(([pr, issue]) => ({
        number: pr.number,
        headSha: pr.headRefOid,
        open: pr.state === "OPEN",
        crossRepo: pr.isCrossRepository,
        conflicting: pr.mergeable === "CONFLICTING",
        checks: (pr.statusCheckRollup ?? []).map(toCheckEntry),
        ownComments: pr.comments.filter((c) => c.viewerDidAuthor).map((c) => c.body),
        issueLabels: issue.labels.map((l) => l.name),
      })),
    );
  }

  /**
   * What merge-policy.ts needs to know about the PR of `agent/issue-N` at
   * `headSha`. A failure propagates: the caller must not merge on a guess.
   * A renamed file lists only its new path here.
   */
  prMergeFacts(issueId: number, headSha: string, base: string): Effect.Effect<PrMergeFacts, GhError> {
    const today = new Date().toISOString().slice(0, 10);
    return Effect.all([
      this.ghJson<{ additions: number; deletions: number; files: { path: string }[]; labels: { name: string }[] }>(
        "prMergeFacts",
        ["pr", "view", `agent/issue-${issueId}`, "--json", "additions,deletions,files,labels"],
      ),
      this.ghJson<number>(
        "prMergeFacts",
        ["api", `${this.apiRepo}/compare/${base}...${headSha}`, "--jq", ".behind_by"],
      ),
      this.ghJson<ListedPr[]>("prMergeFacts", [
        "pr", "list", "--state", "merged", "--search", `merged:>=${today}`,
        "--json", "headRefName,isCrossRepository", "--limit", "100",
      ]),
    ]).pipe(
      Effect.map(([pr, behindBy, merged]) => ({
        branchUpToDate: behindBy === 0,
        changedLines: pr.additions + pr.deletions,
        changedFiles: pr.files.map((f) => f.path),
        labels: pr.labels.map((l) => l.name),
        autoMergesToday: merged.filter((m) => factoryIssue(m) !== null).length,
      })),
    );
  }

  prComment(prNumber: number, body: string): Effect.Effect<void, GhError> {
    return this.gh("prComment", ["pr", "comment", String(prNumber), "--body", body]).pipe(Effect.asVoid);
  }

  /** The failed steps' log of one GitHub Actions job. */
  failedJobLog(jobId: string): Effect.Effect<string, GhError> {
    return this.gh("failedJobLog", ["run", "view", "--job", jobId, "--log-failed"]).pipe(Effect.map((r) => r.stdout));
  }

  get(n: number): Effect.Effect<GhIssue, GhError> {
    return this.ghJson<GhIssue>("get", ["issue", "view", String(n), "--json", "number,title,body,labels"]);
  }

  removeLabel(n: number, label: string): Effect.Effect<void, GhError> {
    return this.gh("removeLabel", ["issue", "edit", String(n), "--remove-label", label]).pipe(Effect.asVoid);
  }

  addLabel(n: number, label: string): Effect.Effect<void, GhError> {
    return this.gh("addLabel", ["issue", "edit", String(n), "--add-label", label]).pipe(Effect.asVoid);
  }

  comment(n: number, body: string): Effect.Effect<void, GhError> {
    return this.gh("comment", ["issue", "comment", String(n), "--body", body]).pipe(Effect.asVoid);
  }

  /**
   * Bodies of the comments the orchestrator's own GitHub user wrote on an
   * issue, oldest first. Anyone can comment on a public repository, and these
   * bodies feed the retry budget and the pipeline's markers, so
   * everyone else's are dropped.
   */
  listComments(n: number): Effect.Effect<string[], GhError> {
    return this.ghJson<{ comments: { body: string; viewerDidAuthor?: boolean }[] }>(
      "listComments",
      ["issue", "view", String(n), "--json", "comments"],
    ).pipe(Effect.map((raw) => raw.comments.filter((c) => c.viewerDidAuthor === true).map((c) => c.body)));
  }

  /** Return the unified diff for the PR on the given issue's branch. */
  getPrDiff(issueId: number): Effect.Effect<string, GhError> {
    return this.gh("getPrDiff", ["pr", "diff", `agent/issue-${issueId}`]).pipe(Effect.map((r) => r.stdout));
  }

  /**
   * Whether any open issue carries the `agent:paused` label (circuit breaker
   * fired). Closing that issue on GitHub unpauses the factory.
   */
  isPaused(): Effect.Effect<boolean, GhError> {
    return this.ghJson<{ number: number; labels?: { name: string }[] }[]>("isPaused", [
      "issue", "list",
      "--state", "open",
      "--label", PAUSED_LABEL,
      "--json", "number,labels",
    ]).pipe(
      // Trust the label on each issue, not just the filter: a pause must be deliberate.
      Effect.map((issues) => issues.some((i) => i.labels?.some((l) => l.name === PAUSED_LABEL))),
    );
  }

  /**
   * Create an issue labelled `agent:paused` to record the circuit-breaker
   * pause durably on GitHub.  Closing this issue unpauses the factory.
   * Returns the new issue number.
   */
  createPauseIssue(factorySha: string, issueId: number): Effect.Effect<number, GhError> {
    // `gh issue create` has no --json: it prints the new issue's URL.
    return this.gh("createPauseIssue", [
      "issue", "create",
      "--title", `Factory paused: main CI failed after agent/issue-${issueId} (${factorySha.slice(0, 7)})`,
      "--body",
        `The circuit breaker fired: main CI went red after the factory merged the PR for #${issueId} ` +
        `(commit \`${factorySha.slice(0, 7)}\`).\n\n` +
        `The circuit breaker tries to open a revert PR on branch \`agent/revert-${factorySha.slice(0, 7)}\`. ` +
        `If none appears (a conflicting revert, or a rejected push), revert the commit by hand. ` +
        `Once main is green again, **close this issue** to unpause the factory.`,
      "--label", PAUSED_LABEL,
    ]).pipe(
      Effect.flatMap(({ stdout }) => {
        const n = stdout.trim().match(/\/issues\/(\d+)\s*$/)?.[1];
        return n
          ? Effect.succeed(Number(n))
          : Effect.fail(new GhError({ op: "createPauseIssue", cause: new Error(`no issue URL in: ${stdout.trim()}`) }));
      }),
    );
  }

  /**
   * Read the latest CI status for the base branch and determine whether its
   * HEAD commit came from a factory (`agent/issue-N`) PR merge.
   *
   * Uses the GitHub REST API directly because `gh pr` / `gh issue` have no
   * commit-level lookup shortcut.
   */
  getMainBranchStatus(base: string): Effect.Effect<MainBranchStatus, GhError> {
    return this.ghJson<{ commit: { sha: string } }>("getMainBranchStatus:branch", [
      "api", `${this.apiRepo}/branches/${base}`,
    ]).pipe(
      Effect.flatMap(({ commit: { sha } }) =>
        Effect.all([
          // CI status: check runs for the latest commit.
          this.ghJson<{ check_runs: RawCheck[] }>("getMainBranchStatus:checks", [
            "api", `${this.apiRepo}/commits/${sha}/check-runs`,
          ]).pipe(
            Effect.map(({ check_runs }) => {
              const entries = check_runs.map(toCheckEntry);
              if (entries.length === 0) return "none" as CiStatus;
              const anyUnfinished = entries.some(
                (c) => c.status !== undefined ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED",
              );
              if (anyUnfinished) return "pending" as CiStatus;
              const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
              const anyFailed = entries.some((c) => !PASS.has(c.state ?? c.conclusion ?? ""));
              return (anyFailed ? "failure" : "success") as CiStatus;
            }),
          ),
          // Look for a merged factory PR whose merge commit is this SHA.
          this.ghJson<{ items: Array<{ pull_request?: { merged_at?: string }; number?: number; html_url?: string }> }>(
            "getMainBranchStatus:prs",
            ["api", `${this.apiRepo}/commits/${sha}/pulls`],
          ).pipe(
            Effect.map((data) => {
              // The API returns an array directly (not wrapped in items).
              const prs = Array.isArray(data) ? (data as Array<{ head?: { ref?: string }; merged_at?: string | null }>) : [];
              const factoryPr = prs.find((pr) =>
                pr.merged_at && pr.head?.ref && /^agent\/issue-(\d+)$/.test(pr.head.ref),
              );
              if (!factoryPr || !factoryPr.head?.ref) return null as number | null;
              const m = factoryPr.head.ref.match(/^agent\/issue-(\d+)$/);
              return m ? Number(m[1]) : (null as number | null);
            }),
          ),
        ]).pipe(
          Effect.map(([ciStatus, factoryIssueId]) => ({ ciStatus, latestSha: sha, factoryIssueId })),
        ),
      ),
    );
  }

  /** The head commit of the issue's PR. */
  prHeadSha(issueId: number): Effect.Effect<string, GhError> {
    return this.ghJson<{ headRefOid: string }>("prHeadSha", ["pr", "view", `agent/issue-${issueId}`, "--json", "headRefOid"]).pipe(
      Effect.map((pr) => pr.headRefOid),
    );
  }

  /**
   * Post an AI review on the PR for the given issue.
   *
   * When the reviewer App is configured (`opts.reviewerTokenProvider`), the review
   * is posted as the reviewer App via direct fetch — avoiding the self-review 422
   * that the orchestrator's own GH_TOKEN hits (which authored the PR). The event
   * is APPROVE for a passing verdict and REQUEST_CHANGES for changes-requested,
   * so the reviewer App's own earlier request for changes is replaced by an APPROVE.
   *
   * A passing verdict is posted only as the reviewer App, and only while the PR is
   * still at `reviewedSha`: a commit nobody reviewed is never approved.
   *
   * Without a reviewer App token, falls back to the existing gh-api path with a
   * two-stage fallback: inline → body-only → plain PR comment.
   */
  postPrReview(issueId: number, output: ReviewOutput, reviewedSha?: string): Effect.Effect<void, GhError> {
    const self = this;
    return Effect.gen(function* () {
      const passed = output.verdict === "pass";
      if (passed && !self.opts?.reviewerTokenProvider) return;
      const prInfo = yield* self.ghJson<{ number: number; headRefOid: string }>("postPrReview", [
        "pr", "view", `agent/issue-${issueId}`,
        "--json", "number,headRefOid",
      ]);

      if (passed && prInfo.headRefOid !== reviewedSha) {
        console.warn(`[issue-source] not approving #${prInfo.number}: the PR is not at the reviewed commit`);
        return;
      }
      const event = passed ? "APPROVE" : "REQUEST_CHANGES";
      const reviewBody = {
        commit_id: reviewedSha ?? prInfo.headRefOid,
        event,
        body: output.summary,
        comments: output.comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: "RIGHT",
          body: c.body,
        })),
      };

      // ── Reviewer App path ──────────────────────────────────────────────────
      const { reviewerTokenProvider, fetch: fetchFn, fetchApiRepo, apiUrl } = self.opts ?? {};
      if (reviewerTokenProvider) {
        const apiRepo = fetchApiRepo ?? self.repo;
        if (!apiRepo) {
          console.warn(`[issue-source] reviewer App token is set but repo slug is unknown — falling back to plain PR comment`);
          yield* self.prComment(prInfo.number, formatReviewAsComment(output));
          return;
        }
        const posted = yield* Effect.promise(async () => {
          let token: string;
          try {
            token = await reviewerTokenProvider.get();
          } catch (err) {
            console.warn(`[issue-source] could not mint reviewer App token — falling back to plain PR comment:`, (err as Error).message ?? err);
            return false;
          }
          const doFetch: IssueSourceFetch = fetchFn ?? (async (url, init) => {
            const r = await fetch(url, init as RequestInit);
            return { ok: r.ok, status: r.status, json: () => r.json() as Promise<unknown> };
          });
          const reviewUrl = `${apiUrl ?? "https://api.github.com"}/repos/${apiRepo}/pulls/${prInfo.number}/reviews`;
          const headers: Record<string, string> = {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "content-type": "application/json",
          };
          // Try with inline comments first.
          try {
            const r1 = await doFetch(reviewUrl, { method: "POST", headers, body: JSON.stringify(reviewBody) });
            if (r1.ok) return true;
            console.warn(`[issue-source] reviewer App inline review HTTP ${r1.status} — retrying without inline comments`);
          } catch (err) {
            console.warn(`[issue-source] reviewer App inline review failed — retrying without inline comments:`, (err as Error).message);
          }
          // Retry without inline comments.
          try {
            const r2 = await doFetch(reviewUrl, { method: "POST", headers, body: JSON.stringify({ ...reviewBody, comments: [] }) });
            if (r2.ok) return true;
            console.warn(`[issue-source] reviewer App body-only review HTTP ${r2.status} — falling back to plain PR comment`);
          } catch (err) {
            console.warn(`[issue-source] reviewer App body-only review failed — falling back to plain PR comment:`, (err as Error).message);
          }
          return false;
        });
        if (!posted) yield* self.prComment(prInfo.number, formatReviewAsComment(output));
        return;
      }

      // ── gh-api fallback path (no reviewer App token) ──────────────────────
      // GitHub rejects REQUEST_CHANGES from a PR's own author (HTTP 422). A plain
      // PR comment carries the same feedback without that restriction, so it is
      // the final fallback rather than letting the verdict go unposted.
      const post = (body: unknown) =>
        self.ghWithInput(
          "postPrReview",
          ["api", `${self.apiRepo}/pulls/${prInfo.number}/reviews`, "--method", "POST", "--input", "-"],
          JSON.stringify(body),
        );

      const inline = yield* post(reviewBody).pipe(
        Effect.as(true),
        Effect.catch((err) =>
          Effect.sync(() => {
            console.warn(`[issue-source] inline review post failed — falling back to body-only review:`, err.cause);
            return false;
          }),
        ),
      );
      if (inline) return;

      const bodyOnly = yield* post({ ...reviewBody, comments: [] }).pipe(
        Effect.as(true),
        Effect.catch((err) =>
          Effect.sync(() => {
            console.warn(`[issue-source] body-only review post also failed — falling back to a plain PR comment:`, err.cause);
            return false;
          }),
        ),
      );
      if (bodyOnly) return;

      yield* self.prComment(prInfo.number, formatReviewAsComment(output));
    });
  }

  /** Open a PR for an already-pushed head branch. Returns the PR URL.
   *  If this repository already has an open PR from that branch into that base,
   *  returns its URL (#237). Fork PRs under the same branch name never count. */
  openPr(opts: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Effect.Effect<string, GhError> {
    const tryCreate = this.gh("openPr", [
      "pr", "create",
      "--head", opts.head,
      "--base", opts.base,
      "--title", opts.title,
      "--body", opts.body,
    ]).pipe(Effect.map((r) => r.stdout.trim()));

    return tryCreate.pipe(
      Effect.catch((createErr) =>
        // `--head` also matches forks' branches, so check where each PR comes from.
        this.ghJson<{ url: string; isCrossRepository?: boolean }[]>("openPr:findExisting", [
          "pr", "list", "--head", opts.head, "--base", opts.base, "--state", "open",
          "--json", "url,isCrossRepository",
        ]).pipe(
          Effect.flatMap((prs) => {
            const own = prs.find((pr) => pr.isCrossRepository === false);
            return own ? Effect.succeed(own.url) : Effect.fail(createErr as GhError);
          }),
          Effect.catch(() => Effect.fail(createErr as GhError)),
        ),
      ),
    );
  }
}

interface ListedPr {
  headRefName: string;
  isCrossRepository?: boolean;
}

/** The issue a factory PR belongs to. Anyone can open a PR from a fork under any
 *  branch name, so only the repository's own agent branches count. */
const factoryIssue = (pr: ListedPr): number | null =>
  pr.isCrossRepository === false ? agentBranchIssue(pr.headRefName) : null;

interface RawCheck {
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  /** Commit statuses use these instead. */
  context?: string;
  state?: string;
  targetUrl?: string;
}

interface RawPr {
  number: number;
  headRefOid: string;
  isCrossRepository: boolean;
  mergeable: string;
  state: string;
  statusCheckRollup: RawCheck[] | null;
  comments: { body: string; viewerDidAuthor: boolean }[];
}

function toCheckEntry(c: RawCheck): CheckEntry {
  return c.context !== undefined
    ? { name: c.context, state: c.state, url: c.targetUrl }
    : { name: c.name ?? "(unnamed check)", status: c.status, conclusion: c.conclusion, url: c.detailsUrl };
}

interface RawIssue {
  number: number;
  labels: { name: string }[];
  body: string;
  subIssuesSummary?: { total: number };
}

function dedup(arr: number[]): number[] {
  return [...new Set(arr)];
}
