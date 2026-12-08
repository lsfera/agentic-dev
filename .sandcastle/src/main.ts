/**
 * Orchestrator entrypoint — the engine `/afk` launches (replacing the old
 * host-sub-agent loop). It runs INSIDE the outer devcontainer, from the
 * path-matched host mount (`${LOCAL_WORKSPACE_FOLDER}`), so sandcastle's
 * git-isolated worktrees resolve under docker-outside-of-docker (ADR-0011).
 *
 * Event-driven operation (ADR-0008): a smee.io SSE channel relays GitHub
 * pull_request webhooks into the orchestrator as PrMerged events. The poll
 * loop is kept as a reconciliation backstop (5 min interval when smee is
 * active) so a missed delivery cannot stall the run.
 *
 * Env:
 *   AGENTIC_REPO          optional "owner/name" (default: cwd repo origin)
 *   AGENTIC_PUSH_URL      optional push/fetch URL (default: remote.origin.url at startup; ADR-0031)
 *   AGENTIC_SANDBOX_CPUS / _MEMORY / _PIDS  per-sandbox caps (default 4 / 8g / 2048; #151)
 *   AGENTIC_BASE_BRANCH   PR base branch (default: main)
 *   AGENTIC_MODEL         claudeCode model (default: claude-sonnet-4-6)
 *   SANDCASTLE_IMAGE      inner image (default: sandcastle:local)
 *   SANDCASTLE_CONTAINER_UID  inner image's non-root UID (default: 1000, sandcastle's
 *                             own default — only needed when a custom image renames its
 *                             user to a different UID, e.g. the dotnet SDK base's 1654)
 *   SANDCASTLE_CONTAINER_GID  matching GID (default: 1000)
 *   SANDCASTLE_SKILLS_DIR     comma-separated list of repo-relative dirs of Claude skills to
 *                             install into the inner sandbox's ~/.claude/skills in order;
 *                             later entries win on a name clash (ADR-0025)
 *   AGENTIC_REQUIRE_BRANCH_PROTECTION  =1 refuses /afk start when the base branch has no required
 *                             status checks (default: warn). AGENTIC_SKIP_PROTECTION_CHECK=1 disables.
 *   WEBHOOK_SIGNATURE_STRICT  =1 drops smee deliveries without a verified HMAC (default: advisory,
 *                             ADR-0008); the reconcile poll recovers genuine merges that are dropped.
 *   AGENTIC_CONCURRENCY   max parallel sandboxes (default: 1, serial)
 *   AGENTIC_PIPELINE      =1 (afk only): review after green CI, with fix-up rounds (ADR-0034)
 *   AGENTIC_DAILY_MERGE_CAP  auto-merges per day under the pipeline (default 5; 0 = a human merges everything)
 *   AGENTIC_FIXUP_TIER    agent tier for fix-ups: local (default) or claude
 *   AGENTIC_RAG           =1 enables the RAG sidecar for implementation and fix-up sandboxes and
 *                             reindexes it after a merge (off by default; gate checked before
 *                             each sandbox, fails open; docs/contract-rag.md)
 *   AGENTIC_RAG_HOST      per-repo sidecar hostname override (default: derived from AGENTIC_REPO
 *                             as `rag-<name>-<8hex>` per issue #255; init.sh writes this to .env)
 *   AGENTIC_RAG_BASE_URL  health-check/reindex base URL override (default: http://<ragHost>:8080;
 *                             for tests/unusual setups — sandboxes use the per-repo MCP URL)
 *   SMEE_URL              smee.io channel URL (enables event-driven mode)
 *   WEBHOOK_SECRET        shared HMAC secret for X-Hub-Signature-256 validation
 *
 * Concurrency note: raising AGENTIC_CONCURRENCY multiplies live resources —
 * N inner Docker sandboxes, N read-only SSH-key copies (ADR-0004), and
 * N concurrent Claude subscription seats. The safe default stays serial (1).
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reduce, READY_LABEL, IN_PROGRESS_LABEL, IN_REVIEW_LABEL, reviewVerdict, reconcileFromLabels, type State, type Pr, type Policy, type Mode, type ReviewOutput } from "./reduce.ts";
import { applyCircuitBreaker, revertAndPush, revertBranchName } from "./circuit-breaker.ts";
import { IssueSource } from "./issue-source.ts";
import { SandboxRunner, SANDBOX_LABEL, deriveProject } from "./sandbox-runner.ts";
import { ReviewerAdapter } from "./reviewer-adapter.ts";
import { Effect, Fiber } from "effect";
import { GhError, ShellError, SandboxError } from "./errors.ts";
import { withRetry, retryEffect } from "./retry.ts";
import { classifyQuota, DEFAULT_QUOTA_DEFER_MS } from "./quota.ts";
export { withRetry };

export { SANDBOX_LABEL };

import {
  sh, causeOf, orLog, ensureLifecycleLabels,
  resetAgentBranchEffect, refreshBaseEffect, sweepOrphanedSandboxesEffect, ensureSandboxNetworkEffect,
  syncAgentBranchEffect, createRescueBranchEffect, SANDBOX_NETWORK,
  type ShellExec,
} from "./infra.ts";
import { mergedAgentIssue, startSmeeListener } from "./webhook.ts";
import { createPipeline, describeFailures, pipelineComment, HUMAN_LABEL, PIPELINE_MARKER, type FixupResult } from "./pipeline.ts";
import { countPriorFailures, attemptFailedComment, exhaustedComment } from "./attempts.ts";
import { checkBranchProtection, checkHeadroom, checkReviewRequirements, protectionAction } from "./preflight.ts";
import { sweepReviewSnapshots } from "./review-snapshot.ts";
import { parseSandboxLimits } from "./sandbox-limits.ts";
import { createGitGuard, readOriginUrl, resolveTrustedRemoteUrl, type GitGuard } from "./git-guard.ts";
import { TokenMintError, createInstallationTokenProvider, gitAuthEnv, parseAppConfig, parseReviewerAppConfig, repoFromUrl, toHttpsUrl, tokenFailedComment } from "./github-app.ts";
import { checkApp } from "./github-apps-check.ts";
import { knownSecretsFromEnv, pushUnlessSecrets, sanitizeReviewOutput } from "./secret-guard.ts";
import type { KnownSecret } from "./secret-scan.ts";
import { resolveRunMode, detachAndRelaunch, resolveDockerHost, parseConcurrency, parseReviewConcurrency, parseDailyCap } from "./env.ts";
import { checkRagGate, reindexRag, deriveRagHost } from "./rag-gate.ts";

// Public, test-facing surface — implementations moved to env.ts / infra.ts / webhook.ts.
export {
  resetAgentBranchEffect, refreshBaseEffect, sweepOrphanedSandboxesEffect, ensureSandboxNetworkEffect,
  createRescueBranchEffect,
  SANDBOX_NETWORK, SANDBOX_MTU,
  resetAgentBranch, refreshBase, sweepOrphanedSandboxes, ensureSandboxNetwork, createRescueBranch,
} from "./infra.ts";
export {
  validateSignatureEffect, validateSignature, classifyDeliveryEffect, classifyDelivery,
  parseSmeeEvent, shouldProcessDelivery, startSmeeListener, type SignatureVerdict, type SmeeEvent, type SmeeHandler,
} from "./webhook.ts";
export {
  parseOrchEnv, resolveDockerHost, resolveCredentials, resolveRunMode, parseConcurrency, parseReviewConcurrency,
  type ResolvedCredentials,
} from "./env.ts";

// withRetry lives in retry.ts (shared with sandbox-runner.ts, which main.ts
// itself imports — keeping it there avoids a circular import). Imported and
// re-exported at the top of this file for existing consumers.

const main: Effect.Effect<void, GhError | ShellError> = Effect.gen(function* () {
  const mode = (process.env.AGENTIC_MODE ?? "afk") as Mode;

  if (resolveRunMode(process.env) === 'detached') {
    detachAndRelaunch(mode);
    return;
  }

  // Dodge the docker-outside-of-docker socat proxy (see resolveDockerHost): socat
  // breaks docker exec's streamed output, which sandcastle relies on for the agent
  // turn — without this every iteration is an empty turn. No-op when socat isn't in
  // play (bare `docker compose up`, or an explicit DOCKER_HOST). Must run before any
  // docker call below.
  const dockerHost = resolveDockerHost(
    process.env.DOCKER_HOST,
    existsSync("/var/run/docker-host.sock"),
  );
  if (dockerHost) process.env.DOCKER_HOST = dockerHost;

  const repo = process.env.AGENTIC_REPO;
  const base = process.env.AGENTIC_BASE_BRANCH ?? "main";
  const repoRoot = process.cwd();
  // Project identity scopes the orphan sweep so concurrent projects don't reap
  // each other's in-flight sandboxes (#40).
  const project = deriveProject(repo, repoRoot);

  // Startup sweep: remove this project's orphaned containers from any previous
  // crashed run.
  yield* sweepOrphanedSandboxesEffect(sh as ShellExec, project);
  // Fix the push/fetch URL now, before any sandbox runs in this process: later
  // the host .git/config is sandbox-writable (#173, git-guard.ts).
  const trustedUrl = yield* Effect.tryPromise(() => resolveTrustedRemoteUrl(process.env, readOriginUrl(repoRoot))).pipe(
    Effect.catch((err) =>
      Effect.sync(() => {
        console.error(`[${mode}] ${(err as { cause?: { message?: string } }).cause?.message ?? err}`);
        process.exit(1);
      }).pipe(Effect.andThen(Effect.never)),
    ),
  );
  // The orchestrator pushes with a token from the author GitHub App (#149), never
  // the ssh-agent or GH_TOKEN, and refuses to run without one. Check it works now.
  function fatal(msg: string): never {
    console.error(`[${mode}] ${msg}`);
    process.exit(1);
  }
  const repoSlug = repoFromUrl(trustedUrl) ?? fatal(`the remote '${trustedUrl}' is not a GitHub URL; App-token pushes need github.com.`);
  const appConfig = yield* Effect.promise(() =>
    parseAppConfig(process.env, repoSlug, (p) => readFile(isAbsolute(p) ? p : join(repoRoot, p), "utf8")),
  );
  if (!appConfig.ok) fatal(`${appConfig.error}. The orchestrator pushes with a GitHub App token; see docs/github-token.md.`);
  const tokens = createInstallationTokenProvider({ config: appConfig.config, apiUrl: process.env.GITHUB_API_URL || undefined });
  yield* Effect.tryPromise({ try: () => tokens.get(), catch: (e) => e }).pipe(
    Effect.catch((err) => Effect.sync(() => fatal(`cannot get a GitHub App token: ${(err as Error).message}. See docs/github-token.md.`))),
  );
  const gitGuard = createGitGuard({
    repoRoot,
    trustedUrl: toHttpsUrl(trustedUrl),
    auth: async () => gitAuthEnv(await tokens.get()),
  });
  // Secret values the orchestrator holds; nothing containing them (or anything
  // secret-shaped) is pushed or posted to GitHub (#183, secret-guard.ts).
  const knownSecrets = knownSecretsFromEnv(
    process.env,
    yield* Effect.promise(() => readFile(join(repoRoot, ".sandcastle", ".env"), "utf8").catch(() => "")),
  );
  console.log(`[${mode}] pushing to ${gitGuard.trustedUrl} with a GitHub App token`);

  // Reviewer App (#289): post formal PR reviews as the reviewer App so GitHub
  // allows REQUEST_CHANGES / APPROVE instead of falling back to a plain comment.
  // Optional — startup is never refused if the reviewer App is unset or broken.
  const reviewerAppConfig = yield* Effect.promise(() =>
    parseReviewerAppConfig(process.env, repoSlug, (p) => readFile(isAbsolute(p) ? p : join(repoRoot, p), "utf8")),
  );
  const reviewerTokens = reviewerAppConfig.ok
    ? createInstallationTokenProvider({ config: reviewerAppConfig.config, apiUrl: process.env.GITHUB_API_URL || undefined })
    : undefined;
  if (reviewerAppConfig.ok) {
    console.log(`[${mode}] reviewer App configured — reviews will be posted as the reviewer App`);
  } else {
    console.warn(`[${mode}] reviewer App not configured: ${reviewerAppConfig.error} — reviews will fall back to plain PR comments`);
  }

  // With AGENTIC_PIPELINE=1, verify the reviewer App at startup. Problems are
  // warnings only — startup is never refused for reviewer App issues (#289 AC-4).
  if (process.env.AGENTIC_PIPELINE === "1") {
    const reviewerCheck = yield* Effect.promise(() =>
      checkApp({
        role: "reviewer",
        repo: repoSlug,
        env: process.env,
        readFile: (p) => readFile(isAbsolute(p) ? p : join(repoRoot, p), "utf8"),
        apiUrl: process.env.GITHUB_API_URL || undefined,
      }),
    );
    for (const problem of reviewerCheck.problems) {
      console.warn(`[${mode}] reviewer App: ${problem}`);
    }
  }

  // Review snapshots (#172) left over from a crashed or interrupted review.
  yield* Effect.promise(() => sweepReviewSnapshots(repoRoot));

  // Ensure the durable lifecycle labels exist (ADR-0021). Best-effort — a failure
  // does not block the run; labels are only missing on first run or if deleted.
  yield* ensureLifecycleLabels(repo);
  if (process.env.AGENTIC_PIPELINE === "1") {
    // The pipeline hands PRs over with this label. No --force: an existing one keeps its look.
    yield* Effect.tryPromise(() => sh("gh", [...(repo ? ["-R", repo] : []), "label", "create", HUMAN_LABEL])).pipe(Effect.ignore);
  }

  // Headroom (ADR-0023): an invalid HEADROOM_MODE refuses to start; a valid
  // one with no proxy listening falls back to uncompressed runs instead of
  // failing every claude-tier sandbox with ConnectionRefused.
  const headroom = yield* checkHeadroom(process.env.HEADROOM_MODE);
  if (headroom.action === "refuse") {
    console.error(`[${mode}] ${headroom.reason}. Fix it in .devcontainer/.env or the environment.`);
    process.exit(1);
  }
  if (headroom.action === "disable") {
    console.warn(
      `[${mode}] WARNING: ${headroom.reason}. Running without compression. ` +
        `Start it with \`docker compose --profile headroom up -d headroom\`.`,
    );
    process.env.HEADROOM_MODE = "off";
  }

  // /afk auto-merges on green CI (ADR-0020), so CI must actually gate. Warn when
  // the base branch has no required status checks; refuse to start with
  // AGENTIC_REQUIRE_BRANCH_PROTECTION=1. /hitl has a human merge gate — skipped.
  if (mode === "afk" && process.env.AGENTIC_SKIP_PROTECTION_CHECK !== "1") {
    const verdict = yield* checkBranchProtection(sh as ShellExec, base, repo);
    const action = protectionAction(verdict, process.env.AGENTIC_REQUIRE_BRANCH_PROTECTION === "1");
    if (action !== "ok") {
      console.warn(
        `[afk] WARNING: ${verdict.reason} on '${base}'. Auto-merge would merge without a CI gate ` +
          `(ADR-0020). Require a status check via branch protection or a ruleset.`,
      );
    }
    if (action === "refuse") {
      console.error("[afk] refusing to start (AGENTIC_REQUIRE_BRANCH_PROTECTION=1).");
      process.exit(1);
    }
    for (const note of yield* checkReviewRequirements(sh as ShellExec, base, repo)) {
      console.warn(`[afk] WARNING: ${note}`);
    }
  }

  // Ensure the MTU-corrected sandbox network exists so the agent's streaming
  // responses don't stall on Docker Desktop's oversized default-bridge MTU (#48).
  const networkReady = yield* ensureSandboxNetworkEffect();
  const network = networkReady ? SANDBOX_NETWORK : undefined;

  const issues = new IssueSource(repo, { reviewerTokenProvider: reviewerTokens, fetchApiRepo: repoSlug, apiUrl: process.env.GITHUB_API_URL || undefined });
  const tier = (process.env.AGENTIC_TIER ?? "claude") as "claude" | "local";
  const containerUid = process.env.SANDCASTLE_CONTAINER_UID
    ? Number(process.env.SANDCASTLE_CONTAINER_UID)
    : undefined;
  const containerGid = process.env.SANDCASTLE_CONTAINER_GID
    ? Number(process.env.SANDCASTLE_CONTAINER_GID)
    : undefined;
  // Per-sandbox CPU / memory / pids caps (#151). Invalid values refuse to start.
  const parsedLimits = parseSandboxLimits(process.env);
  if (!parsedLimits.ok) {
    console.error(`[${mode}] ${parsedLimits.error}`);
    process.exit(1);
  }
  const limits = parsedLimits.limits;
  console.log(`[${mode}] sandbox limits: ${limits.cpus} CPUs, ${limits.memory} memory, ${limits.pidsLimit} pids`);

  // Per-repo RAG sidecar hostname: AGENTIC_RAG_HOST > derived from repoSlug > 'rag' fallback.
  // init.sh derives and writes AGENTIC_RAG_HOST to .devcontainer/.env (#255).
  const ragHost = process.env.AGENTIC_RAG_HOST || deriveRagHost(repoSlug) || 'rag';
  // AGENTIC_RAG_BASE_URL overrides the health-check and reindex address (tests, unusual setups).
  const ragBaseUrl = process.env.AGENTIC_RAG_BASE_URL || `http://${ragHost}:8080`;

  const runnerOptions = {
    imageName: process.env.SANDCASTLE_IMAGE,
    model: process.env.AGENTIC_MODEL,
    tier,
    localModel: process.env.AGENTIC_LOCAL_MODEL,
    localImageName: process.env.SANDCASTLE_OPENCODE_IMAGE,
    cwd: repoRoot,
    network,
    containerUid,
    containerGid,
    skillsDir: process.env.SANDCASTLE_SKILLS_DIR || undefined,
    limits,
    knownSecrets,
    ragHost,
  };

  /** Evaluate the RAG gate just before a sandbox starts. Fails open. */
  const evalRagGate = (): Promise<boolean> =>
    checkRagGate({ repoSlug, ragBaseUrl }).then((r) => {
      if (process.env.AGENTIC_RAG === '1' && !r.active) {
        console.log(`[${mode}] RAG gate: ${r.reason} — running without RAG`);
      }
      return r.active;
    });

  const pipelineOn = mode === "afk" && process.env.AGENTIC_PIPELINE === "1";
  const fixupTier: "claude" | "local" = process.env.AGENTIC_FIXUP_TIER === "claude" ? "claude" : "local";
  const fixupRunnerOptions: import("./sandbox-runner.ts").RunnerOptions = { ...runnerOptions, tier: fixupTier };

  const reviewer = new ReviewerAdapter({
    model: process.env.AGENTIC_MODEL,
    cwd: repoRoot,
    baseBranch: base,
    // Run the reviewer in an inner sandbox with the same image + network as the
    // agent sandboxes (ADR-0030). The sandbox env is filtered to CLAUDE_CODE_OAUTH_TOKEN
    // only — no GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, docker.sock (AC-10).
    imageName: process.env.SANDCASTLE_IMAGE,
    network,
    containerUid,
    containerGid,
    limits,
    knownSecrets,
  });

  // In-process scheduling state. Plain mutable structures on purpose: the
  // reducer reads `inFlight` by reference, and the "check + add before the
  // first suspension" dedupe below relies on fibers running synchronously
  // until their first async step.
  const inFlight: number[] = [];
  // Issue ids whose pipeline step (review + possible fix-up) is currently
  // running. Separate from inFlight so the two caps are independent.
  const inFlightReview: number[] = [];
  // Serialise the git operations in the fixup path (refreshBase + syncAgentBranch)
  // so concurrent fixup steps don't race on the orchestrator's checkout.
  let gitFixupLock: Promise<void> = Promise.resolve();
  const withGitFixupLock = <A, E>(fn: () => Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.gen(function* () {
      let resolveNext!: () => void;
      const myTurn = gitFixupLock;
      gitFixupLock = new Promise<void>((r) => { resolveNext = r; });
      yield* Effect.promise(() => myTurn);
      try {
        return yield* fn();
      } finally {
        resolveNext();
      }
    }) as Effect.Effect<A, E>;
  // Per-issue count of SandboxFailed events dispatched this run. Persists
  // across ticks so the retry cap is enforced within a single orchestrator run.
  const failedAttempts: Record<number, number> = {};
  // Issue ids whose PrMerged event has been dispatched to the reducer.
  const seenMerges = new Set<number>();
  // GitHub X-GitHub-Delivery ids seen via smee — coarse delivery-level de-dupe.
  const seenDeliveries = new Set<string>();
  // Background fibers (per-issue workers, boot-time re-reviews). Awaited before
  // a clean exit so no in-progress work is cut short.
  const background = new Set<Fiber.Fiber<void, never>>();
  const track = (fiber: Fiber.Fiber<void, never>) => {
    background.add(fiber);
    fiber.addObserver(() => { background.delete(fiber); });
    return fiber;
  };

  const policy: Policy = {
    concurrency: { implement: parseConcurrency(), review: parseReviewConcurrency() },
    mode,
    pipeline: pipelineOn,
    rag: process.env.AGENTIC_RAG === '1',
  };
  if (pipelineOn) console.log(`[${mode}] pipeline on: review after green CI, fix-ups on the ${fixupTier} tier (review concurrency: ${policy.concurrency.review})`);

  // Circuit-breaker in-process guard: SHAs for which we have already fired
  // (created a revert PR + pause issue this run) so we don't fire again on the
  // same commit across ticks.
  const seenCircuitBreakerShas = new Set<string>();
  // Quota deferral: set when a sandbox run or reviewer encounters a Claude
  // usage-limit error. While Date.now() < quotaUntil, no new sandboxes are
  // started (the reducer receives paused:true) and no reviews are run.
  // After a restart the first limited call sets it again, so nothing is lost.
  let quotaUntil: Date | null = null;
  // Runtime paused flag: read from GitHub at each tick, stored here so the
  // pipeline's merge-policy getter can read it without an extra gh call.
  let paused = false;

  /** gh call with the standard transient-failure backoff. */
  const gh = <A>(label: string, eff: Effect.Effect<A, GhError>) => retryEffect(eff, { label });
  const addLabel = (n: number, label: string) => gh(`addLabel #${n}`, issues.addLabel(n, label));

  // Dispatch a PrMerged event and execute the resulting Relabel actions.
  // Shared between the smee listener and the reconciliation poll; the
  // synchronous seenMerges check prevents double-dispatch.
  const handlePrMerged = (pr: Pr, source: string): Effect.Effect<void, GhError> =>
    Effect.gen(function* () {
      if (seenMerges.has(pr.issue)) return;
      seenMerges.add(pr.issue); // must stay before the first suspension

      console.log(`[${mode}] PR for #${pr.issue} merged (${source}) — checking dependents`);
      const allIssues = yield* gh("listAll", issues.listAll());
      const mergedPrsNow = yield* gh("listMergedPrs", issues.listMergedPrs());
      const openPrsNow = yield* gh("listOpenPrs", issues.listOpenPrs());
      const allPrsNow = [...mergedPrsNow, ...openPrsNow];

      const unblockState: State = { issues: allIssues, prs: allPrsNow, inFlight, inFlightReview, policy };
      const unblockActions = reduce(unblockState, { type: "PrMerged", pr });
      for (const action of unblockActions) {
        if (action.type === "Relabel") {
          console.log(`[${mode}] #${pr.issue} merged → relabelling #${action.issueId} as ${action.label}`);
          yield* addLabel(action.issueId, action.label);
        }
        if (action.type === "Reindex") {
          console.log(`[${mode}] #${pr.issue} merged — refreshing base and reindexing RAG sidecar`);
          // Bring origin/<base> up to date first so the sidecar indexes the new tip.
          yield* refreshBaseEffect(base, gitGuard.run).pipe(
            Effect.tapError((err) =>
              Effect.sync(() => console.warn(`[${mode}] refreshBase before RAG reindex failed:`, causeOf(err))),
            ),
            Effect.ignore,
          );
          const reindexResult = yield* Effect.promise(() => reindexRag({ ragBaseUrl }));
          if (!reindexResult.ok) {
            console.warn(`[${mode}] RAG reindex warning after #${pr.issue} merge: ${reindexResult.reason}`);
          }
        }
      }
    });

  // Run the read-only AI review for #n's PR. Fail-safe: any reviewer or gh
  // failure → changes-requested, so a crash can never auto-merge.
  // Returns deferred:true when Claude hit a usage limit; callers must not post
  // anything, hand over, or write the handled marker — the next tick reviews again.
  const reviewPr = (n: number, logPrefix: string) =>
    Effect.gen(function* () {
      const ghIssue = yield* issues.get(n);
      // Read before the diff, so an approval can never cover a later commit.
      // Unknown means no approval, not a failed review.
      const headSha = yield* issues.prHeadSha(n).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
      const diff = yield* issues.getPrDiff(n);
      const review = yield* reviewer.runReview(
        {
          issueNumber: n,
          issueTitle: ghIssue.title,
          issueBody: ghIssue.body,
          branch: `agent/issue-${n}`,
          prNumber: n,
        },
        diff,
      );
      if (review.deferred) {
        const deferUntil = review.resetAt ?? new Date(Date.now() + DEFAULT_QUOTA_DEFER_MS);
        if (!quotaUntil || deferUntil > quotaUntil) quotaUntil = deferUntil;
        console.log(`${logPrefix} review quota-limited — deferring (until ${quotaUntil!.toISOString()})`);
        return { verdict: reviewVerdict(null), output: null as ReviewOutput | null, conclusive: false, deferred: true as const, headSha };
      }
      // The review text is posted to the PR: withhold it if it carries secrets (#183).
      const output = sanitizeReviewOutput(review.output, knownSecrets);
      if (output === review.output) return { ...review, conclusive: output !== null, headSha };
      console.warn(`${logPrefix} review withheld: it contained secret material`);
      return { verdict: reviewVerdict(output), output, conclusive: false, headSha };
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.warn(`${logPrefix} reviewer failed — defaulting to changes-requested:`, causeOf(err));
          return { verdict: reviewVerdict(null), output: null as ReviewOutput | null, conclusive: false, deferred: false as const, headSha: undefined };
        }),
      ),
    );

  // Execute the reducer's follow-up actions for a finished review.
  const applyReviewActions = (
    actions: ReturnType<typeof reduce>,
    n: number,
    reviewOutput: ReviewOutput | null,
    reviewedSha: string | undefined,
    logPrefix: string,
  ) => {
    const post = reviewOutput
      ? issues.postPrReview(n, reviewOutput, reviewedSha).pipe(orLog(`${logPrefix} could not post PR review:`))
      : Effect.void;
    return Effect.forEach(
      actions,
      (ra) => {
        switch (ra.type) {
          case "RemoveLabel":
            return issues.removeLabel(ra.issueId, ra.label).pipe(
              orLog(`${logPrefix} could not remove label ${ra.label}:`),
            );
          case "EnableAutoMerge":
            return Effect.sync(() => console.log(`${logPrefix} review passed → enabling auto-merge`)).pipe(
              Effect.andThen(post),
              Effect.andThen(issues.enableAutoMerge(ra.pr.issue).pipe(orLog(`${logPrefix} could not enable auto-merge:`))),
            );
          case "WaitForHuman":
            return Effect.sync(() => console.log(`${logPrefix} review requested changes → parked for human`)).pipe(
              Effect.andThen(post),
            );
          default:
            return Effect.void;
        }
      },
      { discard: true },
    );
  };

  // A fix-up round runs with the RAG gate evaluated just before its sandbox starts (fails open).
  // Git operations (refreshBase + syncAgentBranch) are serialised via withGitFixupLock so
  // concurrent fix-up steps don't race on the orchestrator's checkout.
  const runFixup = (n: number, brief: string): Effect.Effect<FixupResult> =>
    fixupIssue(n, brief, {
      issues,
      runner: Effect.promise(evalRagGate).pipe(
        Effect.map((ragActive) => new SandboxRunner({ ...fixupRunnerOptions, ragActive })),
      ),
      base,
      mode,
      gitGuard,
      knownSecrets,
      gitLock: withGitFixupLock,
    }).pipe(
      Effect.tap((result) => {
        if (result.result === "deferred") {
          const deferUntil = result.resetAt ?? new Date(Date.now() + DEFAULT_QUOTA_DEFER_MS);
          if (!quotaUntil || deferUntil > quotaUntil) quotaUntil = deferUntil;
          console.log(`[${mode}] fixup #${n} quota-limited — deferring (until ${quotaUntil!.toISOString()})`);
        }
        return Effect.void;
      }),
    );

  const pipeline = createPipeline({
    policy,
    snapshot: (n) => issues.prSnapshot(n),
    comment: (prNumber, body) => issues.prComment(prNumber, body),
    addLabel,
    removeLabel: (n, label) => issues.removeLabel(n, label),
    failureDetails: (failed) => describeFailures(failed, (job) => issues.failedJobLog(job), knownSecrets),
    syncBranch: (n) =>
      refreshBaseEffect(base, gitGuard.run).pipe(Effect.andThen(syncAgentBranchEffect(n, gitGuard.run))),
    review: (n) => reviewPr(n, `[pipeline] #${n}`),
    postReview: (n, output, sha) => issues.postPrReview(n, output, sha),
    mergeFacts: (n, sha) => issues.prMergeFacts(n, sha, base),
    dailyCap: parseDailyCap(process.env.AGENTIC_DAILY_MERGE_CAP),
    enableAutoMerge: (n, sha) => issues.enableAutoMerge(n, sha),
    fixup: runFixup,
    paused: () => paused,
  });

  // Start the smee webhook listener if SMEE_URL is configured (ADR-0008).
  // The reconciliation poll below acts as the backstop for missed deliveries.
  const smeeUrl = process.env.SMEE_URL;
  const webhookSecret = process.env.WEBHOOK_SECRET;

  const signatureStrict = process.env.WEBHOOK_SIGNATURE_STRICT === "1";
  if (smeeUrl && signatureStrict && !webhookSecret) {
    console.warn("[smee] WEBHOOK_SIGNATURE_STRICT=1 but WEBHOOK_SECRET is unset — every delivery will be dropped; relying on the reconcile poll.");
  }
  if (smeeUrl && !signatureStrict) {
    console.warn("[smee] webhook signatures are advisory (the channel URL is the trust boundary). Set WEBHOOK_SIGNATURE_STRICT=1 to drop unverified deliveries; the reconcile poll covers any genuine ones lost.");
  }
  if (smeeUrl) {
    // The listener is a callback API; each delivery is run as its own fiber.
    startSmeeListener(smeeUrl, webhookSecret, async (body, headers, deliveryId) => {
      if (deliveryId && seenDeliveries.has(deliveryId)) return;
      if (deliveryId) seenDeliveries.add(deliveryId);

      if (headers["x-github-event"] !== "pull_request") return;

      const issueId = mergedAgentIssue(body);
      if (issueId === null) return;

      const payload = body as { pull_request?: { merge_commit_sha?: string } };
      const mergeSha = payload.pull_request?.merge_commit_sha ?? "";
      console.log(`[smee] PR merge: issue #${issueId} branch=agent/issue-${issueId} sha=${mergeSha.slice(0, 7)}`);

      await Effect.runPromise(
        handlePrMerged({ issue: issueId, ciStatus: "success", merged: true }, `smee:${deliveryId}`).pipe(
          orLog(`[smee] handlePrMerged #${issueId} failed:`),
        ),
      );
    }, { strict: signatureStrict });
  }

  // With smee handling real-time merges, the poll loop is a reconciliation
  // backstop only; 5 min is sufficient. Without smee, keep the original 60s.
  // AGENTIC_RECONCILE_INTERVAL_MS overrides both (useful in tests).
  const RECONCILE_INTERVAL = parseInt(process.env.AGENTIC_RECONCILE_INTERVAL_MS ?? '') || (smeeUrl ? 5 * 60_000 : 60_000);

  // Boot reconcile (ADR-0021): read labels from a crashed predecessor and recover
  // in-flight work. Labels are written at each transition and read ONLY here at
  // startup; State.inFlight is the runtime source of truth thereafter.
  {
    const fetched = yield* Effect.all([
      gh("listAll (boot reconcile)", issues.listAll()),
      gh("listOpenPrs (boot reconcile)", issues.listOpenPrs()),
      gh("listMergedPrs (boot reconcile)", issues.listMergedPrs()),
    ]).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.warn(`[${mode}] boot reconcile: could not fetch state — skipping:`, causeOf(err));
          return [[], [], []] as [import("./reduce.ts").Issue[], Pr[], Pr[]];
        }),
      ),
    );
    const [bootIssues, bootOpenPrs, bootMergedPrs] = fetched;
    const bootActions = reconcileFromLabels(bootIssues, bootOpenPrs);
    if (bootActions.length > 0) {
      console.log(`[${mode}] boot reconcile: ${bootActions.length} action(s) from crashed predecessor`);
    }
    for (const action of bootActions) {
      if (action.type === "RemoveLabel") {
        yield* issues.removeLabel(action.issueId, action.label).pipe(
          Effect.andThen(Effect.sync(() => console.log(`[${mode}] boot reconcile: #${action.issueId} removed label ${action.label}`))),
          orLog(`[${mode}] boot reconcile: could not remove label ${action.label} from #${action.issueId}:`),
        );
      }
      if (action.type === "Relabel") {
        yield* addLabel(action.issueId, action.label).pipe(
          Effect.andThen(Effect.sync(() => console.log(`[${mode}] boot reconcile: #${action.issueId} relabelled as ${action.label}`))),
          orLog(`[${mode}] boot reconcile: could not relabel #${action.issueId}:`),
        );
      }
      if (action.type === "StartReview" && pipelineOn) {
        const n = action.pr.issue;
        const managed = yield* issues.prSnapshot(n).pipe(
          Effect.map((s) => s.ownComments.some((body) => body.includes(PIPELINE_MARKER))),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (managed) {
          // The pipeline picks the PR up again once it sees its CI result.
          yield* issues.removeLabel(n, IN_REVIEW_LABEL).pipe(orLog(`[${mode}] boot reconcile: could not remove ${IN_REVIEW_LABEL} from #${n}:`));
          continue;
        }
      }
      if (action.type === "StartReview") {
        // Re-run the read-only AI review on the existing PR (idempotent).
        // Runs in the background so startup is not blocked.
        // Boot-reconcile reviews count against the review cap (AC-4).
        const pr = action.pr;
        const n = pr.issue;
        const prefix = `[${mode}] boot reconcile: #${n}`;
        console.log(`${prefix} agent:in-review + open PR — re-running AI review`);
        inFlightReview.push(n);
        const rereview = Effect.gen(function* () {
          const { verdict, output, headSha, deferred } = yield* reviewPr(n, prefix);
          if (deferred) {
            console.log(`${prefix} review quota-limited — deferring`);
            return;
          }
          console.log(`${prefix} review verdict: ${verdict}`);
          const reconcileState: State = { issues: bootIssues, prs: bootOpenPrs, inFlight, inFlightReview, policy };
          const followUps = reduce(reconcileState, { type: "ReviewFinished", issue: n, pr, verdict });
          yield* applyReviewActions(followUps, n, output, headSha, prefix);
        }).pipe(
          Effect.ensuring(Effect.sync(() => { inFlightReview.splice(inFlightReview.indexOf(n), 1); })),
        );
        track(yield* Effect.forkChild(rereview));
      }
    }

    // Pre-seed seenMerges with all currently-merged PRs so the first reconcile
    // tick does not replay them (#262). Dependency unblocking (Relabel) still runs;
    // all Reindex actions are coalesced into at most one base refresh + reindex.
    let bootNeedsReindex = false;
    const bootAllPrs = [...bootMergedPrs, ...bootOpenPrs];
    for (const bootPr of bootMergedPrs) {
      seenMerges.add(bootPr.issue);
      const unblockState: State = { issues: bootIssues, prs: bootAllPrs, inFlight, inFlightReview, policy };
      const unblockActions = reduce(unblockState, { type: "PrMerged", pr: bootPr });
      for (const unblockAction of unblockActions) {
        if (unblockAction.type === "Relabel") {
          console.log(`[${mode}] boot reconcile: PR for #${bootPr.issue} merged — relabelling #${unblockAction.issueId} as ${unblockAction.label}`);
          yield* addLabel(unblockAction.issueId, unblockAction.label).pipe(
            orLog(`[${mode}] boot reconcile: could not relabel #${unblockAction.issueId}:`),
          );
        }
        if (unblockAction.type === "Reindex") {
          bootNeedsReindex = true;
        }
      }
    }
    if (bootNeedsReindex) {
      console.log(`[${mode}] boot reconcile: refreshing base and reindexing RAG sidecar (once for all prior merges)`);
      yield* refreshBaseEffect(base, gitGuard.run).pipe(
        Effect.tapError((err) =>
          Effect.sync(() => console.warn(`[${mode}] boot reconcile: refreshBase before RAG reindex failed:`, causeOf(err))),
        ),
        Effect.ignore,
      );
      const bootReindexResult = yield* Effect.promise(() => reindexRag({ ragBaseUrl }));
      if (!bootReindexResult.ok) {
        console.warn(`[${mode}] boot reconcile: RAG reindex warning: ${bootReindexResult.reason}`);
      }
    }
  }

  // Everything one claimed issue goes through once its sandbox is launched:
  // run → record attempt → apply failure/finish transitions (+ AI review).
  const handleIssue = (
    n: number,
    snapshot: { ready: import("./reduce.ts").Issue[]; allPrs: Pr[] },
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Quota deferral: set when the sandbox throws a Claude usage-limit error.
      let sandboxQuotaResult: { resetAt: Date | null } | null = null;

      // Evaluate the RAG gate just before this sandbox starts (fails open).
      const ragActive = yield* Effect.promise(evalRagGate);
      const issueRunner = new SandboxRunner({ ...runnerOptions, ragActive });
      const result = yield* processIssue(n, issues, issueRunner, base, repoRoot, mode, gitGuard, knownSecrets).pipe(
        Effect.map((pr) =>
          pr === null
            ? ({ openedPr: null, failed: true, blocked: false } as const)
            : "secretBlocked" in pr
              ? ({ openedPr: null, failed: false, blocked: true } as const)
              : "tokenFailed" in pr
                ? ({ openedPr: null, failed: false, blocked: true, tokenFailed: pr } as const)
                : "permissionDenied" in pr
                  ? ({ openedPr: null, failed: false, blocked: true, permissionDenied: pr } as const)
                  : ({ openedPr: pr, failed: false, blocked: false } as const),
        ),
        Effect.tap((r) =>
          r.failed ? Effect.sync(() => console.log(`[${mode}] #${n} sandbox produced no commits`)) : Effect.void,
        ),
        Effect.catch((err) =>
          Effect.sync(() => {
            const rawErr = causeOf(err);
            const errText = rawErr instanceof Error ? rawErr.message : String(rawErr ?? err);
            const qr = classifyQuota(errText, new Date());
            if (qr.limited) sandboxQuotaResult = { resetAt: qr.resetAt };
            console.error(`[${mode}] #${n} failed:`, rawErr);
            return { openedPr: null, failed: true, blocked: false } as const;
          }),
        ),
        Effect.ensuring(Effect.sync(() => { inFlight.splice(inFlight.indexOf(n), 1); })),
      );
      const { openedPr, failed: sandboxFailed } = result;
      const { ready, allPrs } = snapshot;

      // Secrets on the branch (#183): no push, no PR, no retry. Hand the issue
      // to a human; the comment was posted by processIssue.
      if (result.blocked) {
        const tf = "tokenFailed" in result ? result.tokenFailed : undefined;
        const pd = "permissionDenied" in result ? result.permissionDenied : undefined;
        if (tf) {
          // No GitHub App token (#149): park the issue (no retry used) and stop the
          // orchestrator gracefully; nothing else can push either.
          console.error(`[${mode}] #${n} cannot get a GitHub App token: ${tf.tokenFailed}. Parking the issue and stopping.`);
          yield* issues.comment(n, tokenFailedComment(tf.tokenFailed, tf.branch)).pipe(
            orLog(`[${mode}] #${n} could not post the token-failure comment:`),
          );
        }
        if (pd) {
          // Permanent App permission rejection (#277): rescue branch already created.
          // Comment names the branch and explains what the maintainer must do.
          console.error(`[${mode}] #${n} push permanently rejected (App missing \`workflows\` permission). Parking the issue.`);
          if (pd.branch) {
            yield* issues.comment(n, workflowPermissionComment(pd.branch)).pipe(
              orLog(`[${mode}] #${n} could not post the workflow-permission comment:`),
            );
          }
        }
        yield* issues.removeLabel(n, IN_PROGRESS_LABEL).pipe(orLog(`[${mode}] #${n} could not remove ${IN_PROGRESS_LABEL}:`));
        yield* addLabel(n, "ready-for-human").pipe(orLog(`[${mode}] #${n} could not label ready-for-human:`));
        if (tf) process.kill(process.pid, "SIGTERM");
        return;
      }

      if (sandboxFailed) {
        // Quota-limited sandbox: re-queue without an attempt marker so it
        // doesn't count against maxRetries. The quota deferral prevents the
        // next tick from claiming it immediately.
        if (sandboxQuotaResult !== null) {
          const sq = sandboxQuotaResult as { resetAt: Date | null };
          const deferUntil = sq.resetAt ?? new Date(Date.now() + DEFAULT_QUOTA_DEFER_MS);
          if (!quotaUntil || deferUntil > quotaUntil) quotaUntil = deferUntil;
          console.log(`[${mode}] #${n} quota-limited — re-queuing without attempt marker (defer until ${quotaUntil!.toISOString()})`);
          yield* issues.removeLabel(n, IN_PROGRESS_LABEL).pipe(orLog(`[${mode}] #${n} could not remove ${IN_PROGRESS_LABEL}:`));
          yield* addLabel(n, READY_LABEL).pipe(orLog(`[${mode}] #${n} could not re-queue:`));
          return;
        }

        // Seed from the issue's own marker comments on first sight this run, so a
        // restart cannot reset the retry budget (cross-run persistence).
        if (!(n in failedAttempts)) {
          failedAttempts[n] = yield* issues.listComments(n).pipe(
            Effect.map(countPriorFailures),
            // Fail-open, including defects: an unreadable comment list must never
            // wedge the retry path (it just means "no prior failures known").
            Effect.catchCause(() => Effect.succeed(0)),
          );
        }
        const attempts = failedAttempts[n] ?? 0;
        const failState: State = { issues: ready, prs: allPrs, inFlight, inFlightReview, policy, failedAttempts };
        const failActions = reduce(failState, { type: "SandboxFailed", issue: n });
        failedAttempts[n] = attempts + 1;
        for (const action of failActions) {
          if (action.type === "RemoveLabel") {
            yield* issues.removeLabel(action.issueId, action.label).pipe(
              orLog(`[${mode}] #${n} could not remove label ${action.label}:`),
            );
          }
          if (action.type === "Relabel") {
            console.log(
              `[${mode}] #${n} failed — re-queuing for retry ` +
                `(${attempts + 1}/${policy.maxRetries ?? 2})`,
            );
            yield* addLabel(n, action.label).pipe(orLog(`[${mode}] #${n} could not re-queue:`));
            yield* issues.comment(n, attemptFailedComment(attempts + 1, policy.maxRetries ?? 2)).pipe(
              orLog(`[${mode}] #${n} could not record attempt marker:`),
            );
          }
          if (action.type === "Comment") {
            console.log(`[${mode}] #${n} retries exhausted after ${attempts + 1} failures`);
            yield* issues.comment(n, exhaustedComment(action.body)).pipe(
              orLog(`[${mode}] #${n} could not post exhaustion comment:`),
            );
          }
        }
      }

      // Hand the new PR to the pipeline; without the marker it is not driven.
      if (openedPr && pipelineOn && openedPr.prNumber !== undefined) {
        yield* issues.prComment(openedPr.prNumber, pipelineComment).pipe(
          Effect.catch((err) =>
            Effect.sync(() => console.error(`[${mode}] #${n} could not mark the PR for the pipeline:`, causeOf(err))).pipe(
              Effect.andThen(addLabel(n, HUMAN_LABEL).pipe(orLog(`[${mode}] #${n} could not label ${HUMAN_LABEL}:`))),
            ),
          ),
        );
      }

      if (openedPr) {
        const finishState: State = {
          issues: ready,
          prs: [...allPrs, openedPr],
          inFlight,
          inFlightReview,
          policy,
        };
        const finishActions = reduce(finishState, { type: "SandboxFinished", issue: n, pr: openedPr });
        const prefix = `[${mode}] #${n}`;
        for (const action of finishActions) {
          if (action.type === "RemoveLabel") {
            yield* issues.removeLabel(action.issueId, action.label).pipe(
              orLog(`${prefix} could not remove label ${action.label}:`),
            );
          }
          if (action.type === "Relabel") {
            yield* addLabel(action.issueId, action.label).pipe(
              orLog(`${prefix} could not add label ${action.label}:`),
            );
          }
          if (action.type === "StartReview") {
            console.log(`${prefix} → running AI review`);
            const { verdict, output, headSha, deferred: reviewDeferred } = yield* reviewPr(n, prefix);
            if (reviewDeferred) {
              console.log(`${prefix} review quota-limited — deferring (agent:in-review label retained for restart recovery)`);
              continue;
            }
            console.log(`${prefix} review verdict: ${verdict}`);
            const reviewActions = reduce(finishState, {
              type: "ReviewFinished",
              issue: n,
              pr: action.pr,
              verdict,
            });
            yield* applyReviewActions(
              reviewActions,
              n,
              output,
              headSha,
              prefix,
            );
          }
          if (action.type === "WaitForHuman") {
            console.log(`${prefix} → PR open, waiting for human review`);
          }
        }
      }
    }).pipe(
      // A defect (bug) in one issue's handling must never take down the loop.
      Effect.catchCause((cause) =>
        Effect.sync(() => console.error(`[${mode}] #${n} handler crashed:`, cause)),
      ),
    );

  /**
   * Circuit breaker — open a revert PR (ADR-0037).
   *
   * Creates branch `agent/revert-<sha7>` from the current origin/<base>,
   * reverts the given commit, pushes, opens a PR, and enables auto-merge once
   * CI is green.  Auto-merge is intentionally gated on the git revert
   * succeeding without conflicts: a conflict means the revert is not a pure
   * inverse and needs human attention.
   */
  const handleOpenRevertPr = (sha: string, issueId: number): Effect.Effect<void> => {
    const branch = revertBranchName(sha);
    const prefix = `[${mode}] circuit-breaker`;
    return Effect.gen(function* () {
      console.log(`${prefix} opening revert PR on branch ${branch} for factory commit ${sha.slice(0, 7)}`);

      // Ensure origin/<base> is current before branching.
      yield* refreshBaseEffect(base, gitGuard.run).pipe(
        Effect.tapError((e) => Effect.sync(() => console.warn(`${prefix} refreshBase failed:`, causeOf(e)))),
        Effect.ignore,
      );

      const outcome = yield* revertAndPush(gitGuard.run, base, sha, issueId);
      if (outcome === "conflict") {
        console.warn(`${prefix} git revert conflicted: not a pure inverse, leaving the revert for a human`);
        return;
      }
      if (outcome === "push-failed") {
        console.error(`${prefix} pushing ${branch} failed (a workflow change needs a person): revert by hand`);
        return;
      }

      // Open the PR (or find an existing one).
      const prUrl = yield* issues.openPr({
        head: branch,
        base,
        title: `Revert: factory commit ${sha.slice(0, 7)} from #${issueId}`,
        body:
          `This reverts the squash-merge of agent/issue-${issueId} ` +
          `(commit \`${sha.slice(0, 7)}\`) which broke main CI.\n\n` +
          `Opened automatically by the circuit breaker (ADR-0037). ` +
          `Auto-merges once CI is green.`,
      }).pipe(
        Effect.catch((e) =>
          Effect.sync(() => {
            console.error(`${prefix} could not open revert PR:`, causeOf(e));
            return "";
          }),
        ),
      );
      if (!prUrl) return;
      console.log(`${prefix} revert PR opened: ${prUrl}`);

      // Enable auto-merge: the revert applied cleanly, so the diff is the inverse of the commit.
      yield* gh("autoMergeRevert", issues.enableAutoMergeByBranch(branch)).pipe(
        Effect.catch((e) =>
          Effect.sync(() => console.warn(`${prefix} could not enable auto-merge on revert PR:`, causeOf(e))),
        ),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => console.error(`${prefix} failed:`, cause)),
      ),
    );
  };

  /** Circuit breaker — create the durable pause issue on GitHub (ADR-0037). */
  const handleSetPaused = (sha: string, issueId: number): Effect.Effect<void> => {
    const prefix = `[${mode}] circuit-breaker`;
    return Effect.gen(function* () {
      const pauseIssueNumber = yield* gh("createPauseIssue", issues.createPauseIssue(sha, issueId)).pipe(
        Effect.catch((e) =>
          Effect.sync(() => {
            console.error(`${prefix} could not create pause issue:`, causeOf(e));
            return 0;
          }),
        ),
      );
      if (pauseIssueNumber > 0) {
        console.log(`${prefix} factory paused — created issue #${pauseIssueNumber}. Close it to resume.`);
      }
    });
  };

  for (;;) {
    // Wrap all top-of-loop gh calls so a transient API blip causes a retry
    // rather than an unhandled failure that exits the process. If all retries
    // fail we log the error and sleep before the next tick.
    const poll = yield* Effect.gen(function* () {
      const mergedPrs = yield* gh("listMergedPrs", issues.listMergedPrs());
      const openPrs = yield* gh("listOpenPrs", issues.listOpenPrs());
      const allPrs = [...mergedPrs, ...openPrs];

      // Reconciliation backstop: process any merges the smee listener may have missed.
      for (const pr of mergedPrs) {
        yield* handlePrMerged(pr, "reconcile");
      }

      // Circuit breaker (ADR-0037): read durable pause state from GitHub and
      // check whether the latest main commit came from a factory merge.
      // Best-effort and deliberately not retried with backoff: a read that keeps
      // failing would otherwise stall every tick for the whole backoff. The next tick tries again.
      paused = yield* issues.isPaused().pipe(
        Effect.catch((err) => Effect.sync(() => {
          console.warn(`[${mode}] could not read paused state:`, causeOf(err));
          return paused; // keep last known value
        })),
      );

      if (mode === "afk" && !paused) {
        yield* issues.getMainBranchStatus(base).pipe(
          Effect.flatMap((status) => {
            const cbActions = applyCircuitBreaker(status, paused);
            if (cbActions.length === 0) return Effect.void;
            if (seenCircuitBreakerShas.has(status.latestSha)) return Effect.void;
            seenCircuitBreakerShas.add(status.latestSha);
            return Effect.gen(function* () {
              for (const action of cbActions) {
                if (action.type === "OpenRevertPr") {
                  yield* handleOpenRevertPr(action.sha, action.issueId);
                }
                if (action.type === "SetPaused") {
                  yield* handleSetPaused(status.latestSha, status.factoryIssueId!);
                  paused = true;
                }
              }
            });
          }),
          Effect.catch((err) =>
            Effect.sync(() => console.warn(`[${mode}] circuit breaker check failed:`, causeOf(err))),
          ),
        );
      }

      const ready = yield* gh("listReady", issues.listReady());
      return { ok: true, allPrs, ready } as const;
    }).pipe(
      Effect.catch((err) =>
        Effect.sync(() => {
          console.error(`[${mode}] poll tick failed after retries — sleeping before next tick:`, causeOf(err));
          return { ok: false } as const;
        }),
      ),
    );
    if (!poll.ok) {
      yield* Effect.sleep(RECONCILE_INTERVAL);
      continue;
    }
    const { allPrs, ready } = poll;

    // Quota deferral: treat an active quota as a temporary pause so the
    // reducer keeps the loop alive but starts no new sandboxes or reviews.
    const isQuotaActive = quotaUntil !== null && Date.now() < (quotaUntil as Date).getTime();
    if (isQuotaActive) {
      console.log(`[${mode}] quota in effect until ${quotaUntil!.toISOString()} — waiting`);
    }

    // Open factory PRs come first: finish what is started before starting more.
    // Skip when quota is active to avoid kicking off reviews that will fail.
    // Pipeline steps use inFlightReview (review cap), not inFlight (impl cap),
    // so the two pools are independent. An issue already implementing (inFlight)
    // cannot also be reviewed: skip it (AC-3).
    if (pipelineOn && !isQuotaActive) {
      for (const open of allPrs.filter((pr) => !pr.merged)) {
        if (inFlightReview.length >= policy.concurrency.review) break;
        const n = open.issue;
        if (inFlightReview.includes(n)) continue;
        if (inFlight.includes(n)) continue; // AC-3: never implement and review simultaneously
        const work = yield* pipeline.scan(n);
        if (!work) continue;
        inFlightReview.push(n);
        const step = pipeline.run(work).pipe(
          Effect.ensuring(Effect.sync(() => { inFlightReview.splice(inFlightReview.indexOf(n), 1); })),
        );
        track(yield* Effect.forkChild(step));
      }
    }

    const state: State = {
      issues: ready,
      prs: allPrs,
      inFlight,
      inFlightReview,
      policy,
      paused: paused || isQuotaActive,
    };

    const actions = reduce(state, { type: "Tick" });

    if (actions.some((a) => a.type === "Stop")) {
      // Don't stop while a background handler is still running — it may be
      // mid-way through re-queuing a failed issue. Sleep one interval and
      // re-tick; the retry will be picked up once the handler finishes.
      if (background.size > 0) {
        yield* Effect.sleep(RECONCILE_INTERVAL);
        continue;
      }
      console.log(`[${mode}] nothing ready, nothing in flight — done.`);
      // Shutdown sweep: confirm no containers linger after a clean exit.
      yield* sweepOrphanedSandboxesEffect(sh as ShellExec, project);
      return;
    }

    const starts = actions.filter(
      (a): a is { type: "StartSandbox"; issueId: number } => a.type === "StartSandbox",
    );

    // Apply label transitions emitted by Tick (agent:in-progress for each claimed issue).
    // Executed before the sandboxes are forked so the label is durable immediately.
    for (const action of actions) {
      if (action.type === "Relabel") {
        yield* addLabel(action.issueId, action.label).pipe(
          orLog(`[${mode}] could not add label ${action.label} to #${action.issueId}:`),
        );
      }
    }

    if (starts.length === 0) {
      // No sandbox to start this tick — either waiting for CI on open PRs or
      // all slots are occupied. Sleep and poll again.
      console.log(`[${mode}] waiting for pending PRs or in-flight sandboxes...`);
      yield* Effect.sleep(RECONCILE_INTERVAL);
      continue;
    }

    // Launch every StartSandbox the reducer emitted this tick in parallel.
    // Each runs as its own fiber; inFlight is updated synchronously so the next
    // tick's reducer counts these as occupied slots and won't over-subscribe.
    for (const start of starts) {
      const n = start.issueId;
      inFlight.push(n);
      console.log(`[${mode}] #${n} starting (${inFlight.length}/${policy.concurrency.implement} slots in use)`);
      track(yield* Effect.forkChild(handleIssue(n, { ready, allPrs })));
    }

    // Sleep before the next reconciliation poll.
    yield* Effect.sleep(RECONCILE_INTERVAL);
  }
});

/** Issue comment posted when publishing fails and commits are rescued (#237). */
const rescueComment = (rescueBranch: string, next: string): string =>
  `Publishing failed after retries. The finished commits are kept on the local branch \`${rescueBranch}\` ` +
  `in the orchestrator's checkout. That branch is not pushed, and is lost if the checkout is deleted. ` +
  `Check it for secrets before pushing it yourself. ${next}`;

/** Hidden marker on the issue comment that records a workflow-permission push rejection. */
export const WORKFLOW_PERMISSION_MARKER = "<!-- agentic:workflow-permission-denied -->";

/**
 * Issue comment for a push permanently rejected because the author App lacks
 * the `workflows` permission (#277). Names the rescue branch and explains what
 * the maintainer must do; granting the permission is out of scope.
 */
export function workflowPermissionComment(rescueBranch: string): string {
  return [
    WORKFLOW_PERMISSION_MARKER,
    `**Push rejected: the orchestrator's GitHub App does not have \`workflows\` permission.**`,
    "",
    "GitHub refused the push because the branch touches `.github/workflows/` and the author App has " +
      "not been granted the `workflows` permission. " +
      "This is a permanent rejection — retrying would produce the same result.",
    "",
    `The commits are on the local branch \`${rescueBranch}\` in the orchestrator's checkout. ` +
      "That branch is not pushed, and is lost if the checkout is deleted. " +
      "Check it for secrets before pushing it yourself.",
    "",
    "This issue is labelled `ready-for-human`. " +
      "Granting the App `workflows` permission is a security decision for the maintainer and is out of scope for the orchestrator.",
  ].join("\n");
}

const NEXT_ATTEMPT = "The next attempt starts fresh from the base branch.";
const NEXT_FIXUP = "The next fix-up starts from the PR branch as it is on GitHub.";

/** Copy `agent/issue-N` to a rescue branch. Best effort: undefined when it cannot be made. */
const rescueCommits = (n: number, gitGuard: GitGuard, mode: Mode): Effect.Effect<string | undefined> =>
  createRescueBranchEffect(n, gitGuard.run).pipe(
    Effect.catch((err) =>
      Effect.sync(() => {
        console.error(`[${mode}] #${n} could not create a rescue branch:`, causeOf(err));
        return undefined;
      }),
    ),
  );

/** Rescue the commits and say on the issue where they are. */
const rescueAndReport = (n: number, issues: IssueSource, gitGuard: GitGuard, mode: Mode, next: string): Effect.Effect<void> =>
  rescueCommits(n, gitGuard, mode).pipe(
    Effect.flatMap((branch) =>
      branch === undefined
        ? Effect.void
        : issues.comment(n, rescueComment(branch, next)).pipe(
            orLog(`[${mode}] #${n} could not post the rescue comment for ${branch}:`),
          ),
    ),
  );

type Sleep = (ms: number) => Promise<void>;

/** A fix-up round: continue the PR branch in a fresh sandbox and push the
 *  result through the same secret scan as an implementation. */
export const fixupIssue = (
  n: number,
  brief: string,
  deps: {
    readonly issues: IssueSource;
    readonly runner: Effect.Effect<Pick<SandboxRunner, "runIssue">>;
    readonly base: string;
    readonly mode: Mode;
    readonly gitGuard: GitGuard;
    readonly knownSecrets: readonly KnownSecret[];
    readonly sleep?: Sleep;
    /** Optional lock that serialises git operations to avoid concurrent-fixup
     *  races on the orchestrator's checkout. Identity (no lock) when omitted. */
    readonly gitLock?: <A, E>(fn: () => Effect.Effect<A, E>) => Effect.Effect<A, E>;
  },
): Effect.Effect<FixupResult> => {
  const { issues, base, mode, gitGuard, knownSecrets, sleep } = deps;
  const gitLock = deps.gitLock ?? (<A, E>(fn: () => Effect.Effect<A, E>) => fn());
  return Effect.gen(function* () {
    yield* gitLock(() =>
      refreshBaseEffect(base, gitGuard.run).pipe(
        Effect.andThen(syncAgentBranchEffect(n, gitGuard.run)),
      ),
    );
    const issue = yield* issues.get(n);
    const runner = yield* deps.runner;
    const outcome = yield* runner.runIssue(issue, brief);
    if (outcome.commits.length === 0) return { result: "failed", reason: "no commits" } as const;
    const pushed = yield* Effect.tryPromise(() =>
      pushUnlessSecrets({
        gitRun: gitGuard.run,
        baseRef: `origin/${base}`,
        branch: outcome.branch,
        known: knownSecrets,
        comment: (body) => Effect.runPromise(issues.comment(n, `During a fix-up of the open PR:\n\n${body}`)),
        maxAttempts: 4,
        sleep,
      }),
    ).pipe(
      // The next fix-up resets the local branch to the remote one (#237).
      Effect.tapError(() => rescueAndReport(n, issues, gitGuard, mode, NEXT_FIXUP)),
    );
    if ("permissionDenied" in pushed) {
      // The App cannot push workflow changes (#277). Keep the fix-up commits (the next fix-up
      // resets the local branch to the remote one) and say what happened.
      const rescued = yield* rescueCommits(n, gitGuard, mode);
      if (rescued) {
        yield* issues.comment(n, `During a fix-up of the open PR:\n\n${workflowPermissionComment(rescued)}`).pipe(
          orLog(`[${mode}] #${n} could not post the workflow-permission comment:`),
        );
      }
      return { result: "blocked", reason: "the push was rejected: the App lacks the `workflows` permission" } as const;
    }
    return pushed.pushed ? ({ result: "pushed" } as const) : ({ result: "blocked" } as const);
  }).pipe(Effect.catch((err) => Effect.sync(() => {
    const rawErr = causeOf(err);
    const errText = rawErr instanceof Error ? rawErr.message : String(rawErr ?? err);
    const qr = classifyQuota(errText, new Date());
    if (qr.limited) return { result: "deferred" as const, resetAt: qr.resetAt };
    return { result: "failed" as const, reason: String(rawErr) };
  })));
};

/** processIssue outcome when the agent's branch carried secrets (#183). */
interface SecretBlocked {
  readonly secretBlocked: readonly string[];
}

/** processIssue outcome when no GitHub App token could be minted (#149). */
interface TokenFailed {
  readonly tokenFailed: string;
  readonly branch?: string;
}

/** processIssue outcome when the push was permanently rejected for a missing App permission (#277). */
export interface PermissionDenied {
  readonly permissionDenied: string;
  readonly branch?: string;
}

export const processIssue = (
  n: number,
  issues: IssueSource,
  runner: Pick<SandboxRunner, "runIssue">,
  base: string,
  repoRoot: string,
  mode: Mode,
  gitGuard: GitGuard,
  knownSecrets: readonly KnownSecret[],
  sleep?: Sleep,
): Effect.Effect<(Pr & { prNumber?: number }) | SecretBlocked | TokenFailed | PermissionDenied | null, GhError | ShellError | SandboxError> =>
  Effect.gen(function* () {
    const issue = yield* issues.get(n);

    // Claim: drop the ready label so the next tick won't re-pick this issue.
    yield* issues.removeLabel(n, READY_LABEL);
    console.log(`[${mode}] #${n} "${issue.title}" claimed → sandbox`);

    // No token, no work: check before the sandbox starts so nothing is lost (#149).
    const authFailure = yield* Effect.promise(() =>
      gitGuard.ensureAuth().then(() => undefined, (e: unknown) => (e instanceof TokenMintError ? e.message : Promise.reject(e))),
    );
    if (authFailure) return { tokenFailed: authFailure };

    // Refresh the base branch from origin so the sandbox branch is cut from the
    // current origin/<base>, not a stale local HEAD that would conflict at merge
    // time (#28). Runs before resetAgentBranch so the recreated branch is based
    // on fresh origin.
    yield* refreshBaseEffect(base, gitGuard.run);

    // Delete any stale agent/issue-N branch (local + remote) left by a prior
    // failed/partial run, so sandcastle branches from the current base instead
    // of reusing a stale ref that would conflict at merge time (#23).
    yield* resetAgentBranchEffect(n, gitGuard.run);

    const outcome = yield* runner.runIssue(issue);
    console.log(
      `[${mode}] #${n} sandbox done: branch=${outcome.branch} ` +
        `commits=${outcome.commits.length} completed=${outcome.completed}` +
        (outcome.logFilePath ? ` log=${outcome.logFilePath}` : ""),
    );

    if (outcome.commits.length === 0) {
      return null;
    }

    // Push, unless the branch carries secrets (#183): every commit (message +
    // patch) on top of origin/<base> is scanned first. Fails closed: a scan or
    // push error is a failed attempt, never an unscanned push. Retried up to 4
    // times on transient failure; rescue branch created on exhaustion (#237).
    const pushed = yield* Effect.tryPromise({
      try: () =>
        pushUnlessSecrets({
          gitRun: gitGuard.run,
          baseRef: `origin/${base}`,
          branch: outcome.branch,
          known: knownSecrets,
          comment: (body) => Effect.runPromise(issues.comment(n, body)),
          maxAttempts: 4,
          sleep,
        }).catch((e: unknown) => {
          if (e instanceof TokenMintError) return { tokenFailed: e.message } as const;
          throw e;
        }),
      catch: (cause) => new ShellError({ command: `git push ${gitGuard.trustedUrl} ${outcome.branch}`, cause }),
    }).pipe(
      // Push failed after all retries — preserve commits on a rescue branch (#237).
      Effect.tapError(() => rescueAndReport(n, issues, gitGuard, mode, NEXT_ATTEMPT)),
    );
    if ("tokenFailed" in pushed) {
      // Re-claiming the issue deletes agent/issue-N: the token-failure comment names the copy.
      const rescued = yield* rescueCommits(n, gitGuard, mode);
      return { tokenFailed: pushed.tokenFailed, branch: rescued ?? outcome.branch };
    }
    if ("permissionDenied" in pushed) {
      // Permanent App permission rejection (#277): rescue commits, return for human triage.
      // The rescue comment is posted by handleIssue, which also labels ready-for-human.
      const rescued = yield* rescueCommits(n, gitGuard, mode);
      return { permissionDenied: pushed.permissionDenied, branch: rescued ?? outcome.branch };
    }
    if (!pushed.pushed) {
      console.error(
        `[${mode}] #${n} push BLOCKED: ${outcome.branch} contains secret material (${pushed.kinds.join(", ")}). ` +
          `Nothing pushed; the local branch is kept for inspection.`,
      );
      return { secretBlocked: pushed.kinds };
    }
    const shas = outcome.commits.map((c) => c.sha.slice(0, 7)).join(", ");
    const prUrl = yield* retryEffect(
      issues.openPr({
        head: outcome.branch,
        base,
        title: `#${n}: ${issue.title}`,
        body:
          `Closes #${n}\n\n` +
          `Implemented autonomously by the AFK orchestrator in an isolated, ` +
          `git-isolated sandbox.\n\nCommits: ${shas}`,
      }),
      { label: `gh pr create for #${n}`, sleep },
    ).pipe(
      // PR creation failed after all retries — log and rescue commits locally (#237).
      Effect.tapError((err) =>
        Effect.sync(() =>
          console.error(
            `[${mode}] #${n} gh pr create failed — branch ${outcome.branch} is pushed but has no PR:`,
            causeOf(err),
          ),
        ).pipe(Effect.andThen(rescueAndReport(n, issues, gitGuard, mode, NEXT_ATTEMPT))),
      ),
    );
    // The PR exists: failing the attempt here would delete its branch on the retry.
    yield* issues.comment(n, `Implemented in an isolated sandbox; opened ${prUrl}.`).pipe(
      orLog(`[${mode}] #${n} could not comment with the PR link:`),
    );
    console.log(`[${mode}] #${n} → ${prUrl}`);
    const prNumberMatch = prUrl.match(/\/pull\/(\d+)/);
    return {
      issue: n,
      ciStatus: "pending" as const,
      merged: false,
      prNumber: prNumberMatch ? parseInt(prNumberMatch[1], 10) : undefined,
    };
  });

// Run only when executed directly; not when imported (e.g., in tests).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Run as a root fiber so SIGINT/SIGTERM interrupt it: acquire/release
  // finalizers (sandbox close, worktree cleanup) then run instead of being
  // skipped by an abrupt process exit.
  const fiber = Effect.runFork(main);
  let signal: NodeJS.Signals | undefined;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      signal = sig;
      void Effect.runPromise(Fiber.interrupt(fiber));
    });
  }
  try {
    await Effect.runPromise(Fiber.join(fiber));
  } catch (err) {
    if (!signal) throw err;
    console.log(`[afk] ${signal} received — interrupted, resources released.`);
    process.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}
