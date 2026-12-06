/**
 * ReviewerAdapter — runs the reviewer in a secret-free inner sandbox on the PR
 * branch and returns a structured verdict. Uses a two-pass produce→extract
 * pattern (ADR-0030):
 *
 *   Pass 1 (prompt.md): the agent reads the diff + ADRs + acceptance criteria
 *             and forms a free-form review.
 *   Pass 2 (extraction.md): the same session is resumed; the agent's only job
 *             is to emit a structured <output> block with the verdict JSON.
 *
 * The reviewer runs in a docker() inner sandbox (ADR-0030) that never sees the
 * host repo (#172). The orchestrator prepares a throwaway clone of the PR branch
 * (review-snapshot.ts) and mounts it read-only at REVIEW_SANDBOX_DIR; sandcastle's
 * cwd is an empty scratch repo. Writes and commits to the checkout fail, and
 * nothing the reviewer does can reach the host repo's .git. The env holds only
 * CLAUDE_CODE_OAUTH_TOKEN and ANTHROPIC_API_KEY="" (force OAuth). No GH_TOKEN,
 * GITHUB_TOKEN, SSH_AUTH_SOCK, docker.sock or ssh-agent socket, and no headroom
 * proxy (ADR-0023 keeps review data off it).
 *
 * Fail-safe: any exception (timeout, missing tag, schema failure) is caught and
 * returns `null`, which the orchestrator maps to "changes-requested" via
 * reviewVerdict() in reduce.ts.
 *
 * Prior art: mattpocock/sandcastle agent-workflows/review/ pattern (ADR-0020).
 */
import { Effect } from "effect";
import { run, claudeCode, Output, StructuredOutputError, type RunResult, type BranchStrategy, type SandboxProvider, type SandboxHooks } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { reviewVerdict, type ReviewOutput, type ReviewVerdict } from "./reduce.ts";
import { getCompressionCallback } from "./context-compressor.ts";
import { DEFAULT_SANDBOX_LIMITS, type SandboxLimits } from "./sandbox-limits.ts";
import { progressReporter, runLogging, type ProgressReporter } from "./progress.ts";
import { ensureUpstreamSkills } from "./upstream-skills.ts";
import type { KnownSecret } from "./secret-scan.ts";
import {
  prepareReviewSnapshot, removeReviewSnapshot, resolveOauthToken, type ReviewSnapshot,
} from "./review-snapshot.ts";
import { classifyQuota } from "./quota.ts";

const _dir = dirname(fileURLToPath(import.meta.url));

/** Shared mount point for vendored upstream skills inside each inner sandbox. */
const UPSTREAM_SKILLS_SANDBOX_PATH = '/tmp/agentic-upstream-skills';
/** Reviewer sandboxes receive this upstream skill (ADR-0033). */
const UPSTREAM_REVIEWER_SKILLS = ['code-review'];

/** Standard Schema-compatible validator for the reviewer's structured output. */
const reviewOutputSchema = {
  "~standard": {
    validate(value: unknown): { value: ReviewOutput } | { issues: { message: string }[] } {
      if (!value || typeof value !== "object") {
        return { issues: [{ message: "expected an object" }] };
      }
      const v = value as Record<string, unknown>;
      if (v.verdict !== "pass" && v.verdict !== "changes-requested") {
        return { issues: [{ message: `verdict must be 'pass' or 'changes-requested', got ${JSON.stringify(v.verdict)}` }] };
      }
      if (typeof v.summary !== "string") {
        return { issues: [{ message: "summary must be a string" }] };
      }
      if (!Array.isArray(v.comments)) {
        return { issues: [{ message: "comments must be an array" }] };
      }
      return { value: value as ReviewOutput };
    },
    version: 1,
    vendor: "agentic-dev",
  },
} as const;

export interface ReviewerOptions {
  /** Model to use for the reviewer agent (default: claude-sonnet-4-6). */
  readonly model?: string;
  /** Host repo root — anchors sandcastle's cwd and git operations. */
  readonly cwd?: string;
  /** Base branch the PR was cut from (used in the diff command). */
  readonly baseBranch?: string;
  /** Inner sandbox image (default: sandcastle:local). Same image as agent sandboxes. */
  readonly imageName?: string;
  /** Docker network for the sandbox (MTU-corrected, ADR-0013). */
  readonly network?: string;
  /** UID baked into the inner image (default: 1000). */
  readonly containerUid?: number;
  /** GID baked into the inner image (default: 1000). */
  readonly containerGid?: number;
  /** CPU / memory / pids caps (#151). Default: DEFAULT_SANDBOX_LIMITS. */
  readonly limits?: SandboxLimits;
  /** Values never to be echoed in progress lines on stdout (progress.ts). */
  readonly knownSecrets?: readonly KnownSecret[];
}

export interface ReviewInput {
  readonly issueNumber: number;
  readonly issueTitle: string;
  readonly issueBody: string;
  readonly branch: string;
  /** PR number for posting the review. */
  readonly prNumber: number;
}

/**
 * Parse a unified diff and return a Set of "path:line" pairs for all lines
 * that appear in diff hunks (both added and context lines). Used by
 * filterInlineComments to drop comments whose path/line aren't in the diff.
 */
export function parseDiffLines(diff: string): Set<string> {
  const result = new Set<string>();
  let currentFile = "";
  let currentLine = 0;

  for (const line of diff.split("\n")) {
    const fileMatch = line.match(/^\+\+\+ b\/(.+)$/);
    if (fileMatch) {
      currentFile = fileMatch[1];
      continue;
    }
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentLine = parseInt(hunkMatch[1], 10) - 1;
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith("-")) continue; // removed lines have no new-file line number
    if (line.startsWith("+") || line.startsWith(" ")) {
      currentLine++;
      result.add(`${currentFile}:${currentLine}`);
    }
  }

  return result;
}

/**
 * Filter inline review comments to only those whose path+line appear in the
 * diff hunks. Mirrors the reference's filterInlineComments guard so off-diff
 * line references (hallucinated or stale) are never posted to the PR.
 */
export function filterInlineComments(
  comments: ReviewOutput["comments"],
  diffLines: Set<string>,
): ReviewOutput["comments"] {
  return comments.filter((c) => diffLines.has(`${c.path}:${c.line}`));
}

/** Pass-1 (produce) run options returned by buildReviewerPassOneConfig. */
export interface ReviewerPassOneConfig {
  readonly promptFile: string;
  readonly promptArgs: Record<string, string>;
  readonly name: string;
  // A review is a single-pass job: read diff → emit verdict → done.
  // maxIterations: 1 prevents sandcastle re-invoking the agent toward a
  // spurious second pass (observed at 8× in issue #80).
  readonly maxIterations: 1;
}

/** Pass-2 (extract) run options returned by buildReviewerPassTwoConfig. */
export interface ReviewerPassTwoConfig {
  /** The extraction prompt file path — review-extraction.md with no {{KEY}} placeholders. */
  readonly promptFile: string;
  /** No args needed: review-extraction.md has zero template keys. */
  readonly name: string;
}

/** Where the read-only PR checkout appears inside the reviewer sandbox. */
export const REVIEW_SANDBOX_DIR = "/home/agent/review";

/**
 * Resolved docker sandbox configuration for the reviewer.
 * Returned by buildReviewerSandboxConfig; consumed by reviewSandboxRunBase().
 */
export interface ReviewerSandboxConfig {
  readonly imageName: string;
  readonly containerUid: number;
  readonly containerGid: number;
  readonly network?: string;
  /**
   * Env passed to the inner container via docker -e flags. Only the OAuth token
   * and ANTHROPIC_API_KEY="" (so a pay-as-you-go key can't shadow OAuth, ADR-0003).
   * No GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, and no ANTHROPIC_BASE_URL (AC-10).
   */
  readonly sandboxEnv: Record<string, string>;
  /** The snapshot clone, mounted read-only (AC-9). The only extra mount. */
  readonly mounts: ReadonlyArray<{ readonly hostPath: string; readonly sandboxPath: string; readonly readonly: true }>;
  /** CPU / memory / pids caps, same as the agent sandboxes (#151). */
  readonly limits: SandboxLimits;
}

export interface ReviewerSandboxContext {
  /** Host path of the snapshot clone (review-snapshot.ts). */
  readonly repoDir: string;
  /** CLAUDE_CODE_OAUTH_TOKEN for the reviewer, if configured. */
  readonly oauthToken?: string;
}

/**
 * Pure function: resolve ReviewerOptions + snapshot context to the docker
 * sandbox configuration for the reviewer. No I/O.
 */
export function buildReviewerSandboxConfig(opts: ReviewerOptions, ctx: ReviewerSandboxContext): ReviewerSandboxConfig {
  return {
    imageName: opts.imageName ?? "sandcastle:local",
    containerUid: opts.containerUid ?? 1000,
    containerGid: opts.containerGid ?? 1000,
    network: opts.network,
    sandboxEnv: {
      ANTHROPIC_API_KEY: "",
      ...(ctx.oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: ctx.oauthToken } : {}),
    },
    mounts: [{ hostPath: ctx.repoDir, sandboxPath: REVIEW_SANDBOX_DIR, readonly: true }],
    limits: opts.limits ?? DEFAULT_SANDBOX_LIMITS,
  };
}

/** The sandbox/cwd/branch part of every reviewer run() call. */
export interface ReviewRunBase {
  readonly sandbox: SandboxProvider;
  readonly cwd: string;
  readonly branchStrategy: BranchStrategy;
  /** onSandboxReady hooks injected by reviewSandboxRunBase (upstream skills, ADR-0033). */
  readonly hooks?: SandboxHooks;
}

/** Build the run() base for a prepared snapshot: docker() + scratch cwd + head strategy.
 *  Adds the vendored upstream code-review skill via a read-only bind-mount and an
 *  onSandboxReady hook that installs it into ~/.claude/skills/ (ADR-0033). */
export function reviewSandboxRunBase(opts: ReviewerOptions, snap: ReviewSnapshot, oauthToken?: string): ReviewRunBase {
  const c = buildReviewerSandboxConfig(opts, { repoDir: snap.repoDir, oauthToken });
  const skillCopies = UPSTREAM_REVIEWER_SKILLS
    .map((n) => `cp -r '${UPSTREAM_SKILLS_SANDBOX_PATH}/${n}' "$HOME/.claude/skills/"`)
    .join(' && ');
  return {
    sandbox: docker({
      imageName: c.imageName,
      containerUid: c.containerUid,
      containerGid: c.containerGid,
      ...(c.network ? { network: c.network } : {}),
      env: c.sandboxEnv,
      mounts: [
        ...c.mounts,
        // Upstream skills, staged inside the project so the host Docker daemon
        // can see them (ADR-0033).
        {
          hostPath: ensureUpstreamSkills(opts.cwd ?? process.cwd()),
          sandboxPath: UPSTREAM_SKILLS_SANDBOX_PATH,
          readonly: true as const,
        },
      ],
      cpus: c.limits.cpus,
      memory: c.limits.memory,
      pidsLimit: c.limits.pidsLimit,
    }),
    // sandcastle bind-mounts cwd (and its .git) read-write: point it at the
    // empty scratch repo, never the host repo or the snapshot.
    cwd: snap.workDir,
    branchStrategy: { type: "head" },
    hooks: {
      sandbox: {
        onSandboxReady: [
          { command: `mkdir -p "$HOME/.claude/skills" && ${skillCopies}` },
        ],
      },
    },
  };
}

/**
 * Prepare a review snapshot for `input.branch`, run `use` with the run() base,
 * and always remove the snapshot afterwards. Used by ReviewerAdapter and the
 * integration test.
 */
export function withReviewSandbox<A, E>(
  opts: ReviewerOptions,
  input: Pick<ReviewInput, "branch" | "issueNumber">,
  use: (base: ReviewRunBase) => Effect.Effect<A, E>,
): Effect.Effect<A, E | unknown> {
  const repoRoot = opts.cwd ?? process.cwd();
  return Effect.acquireUseRelease(
    Effect.tryPromise(async () => {
      const snap = await prepareReviewSnapshot({
        repoRoot,
        branch: input.branch,
        baseBranch: opts.baseBranch ?? "main",
        name: `review-issue-${input.issueNumber}`,
      });
      return { snap, token: await resolveOauthToken(repoRoot) };
    }),
    ({ snap, token }) => use(reviewSandboxRunBase(opts, snap, token)),
    ({ snap }) => Effect.promise(() => removeReviewSnapshot(snap)),
  );
}

/**
 * Pure function: resolve ReviewerOptions + ReviewInput to the produce-pass
 * run options — no Docker, no network. Mirrors buildAgentInput in
 * sandbox-runner.ts; the caller wires in agent/sandbox/cwd before calling run().
 */
export function buildReviewerPassOneConfig(
  opts: ReviewerOptions,
  input: ReviewInput,
): ReviewerPassOneConfig {
  const baseBranch = opts.baseBranch ?? "main";
  return {
    promptFile: join(_dir, "..", "prompts", "review-prompt.md"),
    promptArgs: {
      ISSUE_NUMBER: String(input.issueNumber),
      ISSUE_TITLE: input.issueTitle,
      ISSUE_BODY: input.issueBody || "(no body)",
      BRANCH: input.branch,
      BASE_BRANCH: baseBranch,
      REVIEW_DIR: REVIEW_SANDBOX_DIR,
    },
    name: `review-issue-${input.issueNumber}`,
    maxIterations: 1,
  };
}

/**
 * Pure function: resolve the extraction-pass run options — no Docker, no network.
 * Mirrors buildReviewerPassOneConfig from #80. The extraction template has zero
 * {{KEY}} placeholders so promptArgs are not needed (and would conflict with inline
 * prompts per sandcastle's constraint). The caller wires in agent/sandbox/cwd/output
 * before calling run().
 */
export function buildReviewerPassTwoConfig(input: ReviewInput): ReviewerPassTwoConfig {
  return {
    promptFile: join(_dir, "..", "prompts", "review-extraction.md"),
    name: `review-extract-${input.issueNumber}`,
  };
}

/** Quota deferral returned by review() when Claude hit a usage limit. */
export interface ReviewerQuotaDeferred {
  readonly quotaLimited: true;
  readonly resetAt: Date | null;
}

/** Internal failure signal — either a plain null (generic failure) or a quota deferral. */
type ReviewerInternalError = null | { readonly type: 'quota'; readonly resetAt: Date | null };

export class ReviewerAdapter {
  private readonly opts: ReviewerOptions;

  constructor(opts: ReviewerOptions = {}) {
    this.opts = opts;
  }

  /**
   * Run the reviewer on the given PR branch and return the validated structured
   * output, null on extraction/validation failure, or a QuotaDeferred object
   * when Claude hit a usage limit. Never fails: every failure is mapped to a
   * typed result (fail-safe). Internal use — public callers use review() or runReview().
   */
  private _reviewFull(input: ReviewInput): Effect.Effect<ReviewOutput | null | ReviewerQuotaDeferred> {
    const model = this.opts.model ?? "claude-sonnet-4-6";
    const passOneConfig = buildReviewerPassOneConfig(this.opts, input);
    const passTwoConfig = buildReviewerPassTwoConfig(input);
    const compression = getCompressionCallback();
    const agent = () => claudeCode(model, { permissionMode: "auto" });
    const outputSpec = () => Output.object({ tag: "output", schema: reviewOutputSchema });

    /** Fill a prompt template's {{KEY}} args, then compress it. */
    const compressTemplate = (file: string, args: Record<string, string> = {}) =>
      Effect.tryPromise(async () => {
        let text = await readFile(file, "utf8");
        for (const [key, value] of Object.entries(args)) {
          text = text.replaceAll(`{{${key}}}`, String(value));
        }
        return compression!(text);
      });

    const reviewWith = (base: ReviewRunBase, progress: ProgressReporter) => {
      const logging = (name: string) => runLogging(base.cwd, "review", name, progress);
      // Pass 1: produce — the reviewer reads the diff and forms a free-form review.
      const passOne = Effect.gen(function* () {
        if (compression) {
          const prompt = yield* compressTemplate(passOneConfig.promptFile, passOneConfig.promptArgs);
          return yield* Effect.tryPromise(() =>
            run({ agent: agent(), ...base, prompt, name: passOneConfig.name, maxIterations: passOneConfig.maxIterations, logging: logging(passOneConfig.name) }),
          );
        }
        return yield* Effect.tryPromise(() =>
          run({
            agent: agent(),
            ...base,
            promptFile: passOneConfig.promptFile,
            promptArgs: passOneConfig.promptArgs,
            name: passOneConfig.name,
            maxIterations: passOneConfig.maxIterations,
            logging: logging(passOneConfig.name),
          }),
        );
      });

      // Pass 2: extract — resume the session and ask for the structured output block.
      const passTwo = (reviewResult: RunResult) =>
        Effect.gen(function* () {
          if (!reviewResult.resume) {
            console.warn(`[reviewer] resume not available after pass-1 for #${input.issueNumber} — using fresh run for extraction`);
          }
          const prompt = compression
            ? yield* compressTemplate(passTwoConfig.promptFile)
            : yield* Effect.tryPromise(() => loadPromptFile(passTwoConfig.promptFile));
          const extractResult = yield* Effect.tryPromise(() =>
            reviewResult.resume
              ? reviewResult.resume(prompt, { output: outputSpec(), cwd: base.cwd, logging: logging(passTwoConfig.name) })
              : run({ agent: agent(), ...base, prompt, output: outputSpec(), name: passTwoConfig.name, logging: logging(passTwoConfig.name) }),
          );
          return (extractResult as RunResult & { output: ReviewOutput }).output;
        });

      return passOne.pipe(
        Effect.catch((err) => {
          const rawErr = err instanceof Error ? err : (err as { cause?: unknown })?.cause;
          const errText = rawErr instanceof Error ? rawErr.message : String(rawErr ?? err);
          const qr = classifyQuota(errText, new Date());
          if (qr.limited) {
            console.warn(`[reviewer] pass-1 (produce) quota-limited for #${input.issueNumber}: deferred`);
            return Effect.fail({ type: 'quota' as const, resetAt: qr.resetAt } as ReviewerInternalError);
          }
          console.warn(`[reviewer] pass-1 (produce) failed for #${input.issueNumber}:`, err instanceof Error ? err : (err as { cause?: unknown })?.cause ?? err);
          return Effect.fail(null as ReviewerInternalError);
        }),
        Effect.flatMap((reviewResult) =>
          passTwo(reviewResult).pipe(
            Effect.catch((err) =>
              Effect.sync(() => {
                const cause = err.cause;
                if (cause instanceof StructuredOutputError) {
                  console.warn(`[reviewer] structured output extraction failed for #${input.issueNumber}: ${cause.message}`);
                } else {
                  console.warn(`[reviewer] pass-2 (extract) failed for #${input.issueNumber}:`, cause ?? err);
                }
              }).pipe(Effect.andThen(Effect.fail(null))),
            ),
          ),
        ),
      );
    };

    const reviewIn = (base: ReviewRunBase) =>
      Effect.acquireUseRelease(
        Effect.sync(() => progressReporter({ label: `#${input.issueNumber} review`, known: this.opts.knownSecrets })),
        (progress) => reviewWith(base, progress),
        (progress) => Effect.sync(progress.stop),
      );

    return withReviewSandbox(this.opts, input, reviewIn).pipe(
      Effect.catch((err: unknown) => {
        // A quota signal from pass-1 propagates here as the internal error type.
        if (err && typeof err === 'object' && 'type' in err && (err as { type: string }).type === 'quota') {
          const q = err as { type: 'quota'; resetAt: Date | null };
          const result: ReviewOutput | null | ReviewerQuotaDeferred = { quotaLimited: true as const, resetAt: q.resetAt };
          return Effect.succeed(result);
        }
        if (err !== null) console.warn(`[reviewer] could not prepare the review snapshot for #${input.issueNumber}:`, (err as { cause?: unknown })?.cause ?? err);
        const result: ReviewOutput | null | ReviewerQuotaDeferred = null;
        return Effect.succeed(result);
      }),
    );
  }

  /**
   * Run the reviewer on the given PR branch and return the validated structured
   * output, or null when extraction/validation fails (caller maps to
   * "changes-requested" via reviewVerdict()). Never fails: every failure is
   * logged and mapped to null (fail-safe).
   */
  review(input: ReviewInput): Effect.Effect<ReviewOutput | null> {
    return this._reviewFull(input).pipe(
      Effect.map((raw) => (raw && 'quotaLimited' in raw ? null : raw)),
    );
  }

  /**
   * Run a full review pass: run the agent, validate output, filter comments to
   * diff-only lines, and return the verdict. On any failure, returns
   * "changes-requested" (fail-safe). When quota-limited, returns a deferred
   * result so the caller can skip posting and preserve the handled marker.
   */
  runReview(
    input: ReviewInput,
    diff: string,
  ): Effect.Effect<{ verdict: ReviewVerdict; output: ReviewOutput | null; deferred?: true; resetAt?: Date | null }> {
    return this._reviewFull(input).pipe(
      Effect.map((raw) => {
        if (raw && 'quotaLimited' in raw) {
          return { verdict: reviewVerdict(null), output: null, deferred: true as const, resetAt: raw.resetAt };
        }
        const verdict = reviewVerdict(raw);
        if (raw && raw.comments.length > 0) {
          const diffLines = parseDiffLines(diff);
          const filtered: ReviewOutput = {
            ...raw,
            comments: filterInlineComments(raw.comments, diffLines),
          };
          return { verdict, output: filtered };
        }
        return { verdict, output: raw };
      }),
    );
  }
}

function loadPromptFile(path: string): Promise<string> {
  return readFile(path, "utf8");
}
