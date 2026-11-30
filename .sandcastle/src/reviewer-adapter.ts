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
 * The reviewer runs in a docker() inner sandbox (ADR-0030), identical to the
 * agent sandbox but with a minimal env: only ANTHROPIC_API_KEY="" (force OAuth)
 * and, when headroom is active, ANTHROPIC_BASE_URL. No GH_TOKEN, GITHUB_TOKEN,
 * SSH_AUTH_SOCK, docker.sock or ssh-agent socket reach the reviewer. A
 * pre-commit git hook installed in onSandboxReady ensures commits are disabled.
 *
 * Fail-safe: any exception (timeout, missing tag, schema failure) is caught and
 * returns `null`, which the orchestrator maps to "changes-requested" via
 * reviewVerdict() in reduce.ts.
 *
 * Prior art: mattpocock/sandcastle agent-workflows/review/ pattern (ADR-0020).
 */
import { Effect } from "effect";
import { run, claudeCode, Output, StructuredOutputError, type RunResult, type SandboxHooks, type BranchStrategy } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { reviewVerdict, type ReviewOutput, type ReviewVerdict } from "./reduce.ts";
import { getCompressionCallback, isCompressionActive } from "./context-compressor.ts";

const _dir = dirname(fileURLToPath(import.meta.url));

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

/**
 * Resolved docker sandbox configuration for the reviewer — image, env, hooks.
 * Returned by buildReviewerSandboxConfig; consumed by ReviewerAdapter.review().
 */
export interface ReviewerSandboxConfig {
  readonly imageName: string;
  readonly containerUid: number;
  readonly containerGid: number;
  readonly network?: string;
  /**
   * Env passed to the inner container via docker -e flags (ADR-0030).
   * Contains ANTHROPIC_API_KEY="" to force Claude Code to use
   * CLAUDE_CODE_OAUTH_TOKEN (sandcastle injects it from .sandcastle/.env).
   * No GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK — those must never reach the
   * reviewer (AC-10).
   */
  readonly sandboxEnv: Record<string, string>;
  /**
   * Hooks run inside the sandbox immediately after it boots, before the agent
   * runs (ADR-0030). Installs a git pre-commit hook that rejects all commits,
   * enforcing read-only semantics inside the reviewer sandbox (AC-9).
   */
  readonly onSandboxReady: ReadonlyArray<{ readonly command: string }>;
}

/**
 * Pure function: resolve ReviewerOptions to the docker sandbox configuration
 * for the reviewer. No I/O. Mirrors buildTierInput in sandbox-runner.ts; the
 * caller wires these values into docker()/hooks before calling run().
 */
export function buildReviewerSandboxConfig(opts: ReviewerOptions): ReviewerSandboxConfig {
  return {
    imageName: opts.imageName ?? "sandcastle:local",
    containerUid: opts.containerUid ?? 1000,
    containerGid: opts.containerGid ?? 1000,
    network: opts.network,
    sandboxEnv: {
      // Force Claude Code to authenticate via CLAUDE_CODE_OAUTH_TOKEN (AC-10,
      // ADR-0030, ADR-0003). Sandcastle injects CLAUDE_CODE_OAUTH_TOKEN from
      // .sandcastle/.env automatically; setting ANTHROPIC_API_KEY to empty
      // string prevents it from shadowing the OAuth token (same reasoning as
      // the former FORCE_OAUTH_ENV in noSandbox() mode — see ADR-0030).
      ANTHROPIC_API_KEY: "",
      // Route Claude Code API calls through the headroom proxy when active
      // (same as agent sandboxes — see buildTierInput in sandbox-runner.ts).
      ...(isCompressionActive() ? { ANTHROPIC_BASE_URL: "http://host.docker.internal:8787" } : {}),
    },
    onSandboxReady: [
      {
        // Install a git pre-commit hook that rejects all commits (AC-9,
        // ADR-0030). The hooks directory lives outside the workspace so the
        // host-visible worktree files are untouched; git config core.hooksPath
        // points git at this private directory for the lifetime of the sandbox.
        command:
          "mkdir -p /home/agent/.git-reviewer-hooks && " +
          "printf '#!/bin/sh\\necho \"reviewer sandbox: commits disabled\" >&2\\nexit 1\\n' " +
          "> /home/agent/.git-reviewer-hooks/pre-commit && " +
          "chmod +x /home/agent/.git-reviewer-hooks/pre-commit && " +
          "git -C /home/agent/workspace config core.hooksPath /home/agent/.git-reviewer-hooks",
      },
    ],
  };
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

export class ReviewerAdapter {
  private readonly opts: ReviewerOptions;

  constructor(opts: ReviewerOptions = {}) {
    this.opts = opts;
  }

  /**
   * Run the reviewer on the given PR branch and return the validated structured
   * output, or null when extraction/validation fails (caller maps to
   * "changes-requested" via reviewVerdict()). Never fails: every failure is
   * logged and mapped to null (fail-safe).
   */
  review(input: ReviewInput): Effect.Effect<ReviewOutput | null> {
    const model = this.opts.model ?? "claude-sonnet-4-6";
    const cwd = this.opts.cwd;
    const passOneConfig = buildReviewerPassOneConfig(this.opts, input);
    const passTwoConfig = buildReviewerPassTwoConfig(input);
    const compression = getCompressionCallback();
    const sandboxConfig = buildReviewerSandboxConfig(this.opts);

    // The reviewer uses the same inner sandbox image as the agent, but with a
    // minimal env: no GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK, docker.sock or
    // ssh-agent socket (ADR-0030, AC-10). branchStrategy checks out the
    // existing PR branch; a pre-commit hook rejects commits (AC-9).
    const sandboxProvider = () => docker({
      imageName: sandboxConfig.imageName,
      containerUid: sandboxConfig.containerUid,
      containerGid: sandboxConfig.containerGid,
      ...(sandboxConfig.network ? { network: sandboxConfig.network } : {}),
      env: sandboxConfig.sandboxEnv,
    });
    const readonlyHooks: SandboxHooks = { sandbox: { onSandboxReady: sandboxConfig.onSandboxReady } };
    const branchStrategy: BranchStrategy = { type: "branch", branch: input.branch };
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

    // Pass 1: produce — the reviewer reads the diff and forms a free-form review.
    const passOne = Effect.gen(function* () {
      if (compression) {
        const prompt = yield* compressTemplate(passOneConfig.promptFile, passOneConfig.promptArgs);
        return yield* Effect.tryPromise(() =>
          run({
            agent: agent(),
            sandbox: sandboxProvider(),
            cwd,
            branchStrategy,
            hooks: readonlyHooks,
            prompt,
            name: passOneConfig.name,
            maxIterations: passOneConfig.maxIterations,
          }),
        );
      }
      return yield* Effect.tryPromise(() =>
        run({
          agent: agent(),
          sandbox: sandboxProvider(),
          cwd,
          branchStrategy,
          hooks: readonlyHooks,
          promptFile: passOneConfig.promptFile,
          promptArgs: passOneConfig.promptArgs,
          name: passOneConfig.name,
          maxIterations: passOneConfig.maxIterations,
        }),
      );
    });

    // Pass 2: extract — resume the session and ask for the structured output block.
    const passTwo = (reviewResult: RunResult) =>
      Effect.gen(function* () {
        if (!reviewResult.resume) {
          console.warn(`[reviewer] resume not available after pass-1 for #${input.issueNumber} — using fresh run for extraction`);
        }
        const extractResult = compression
          ? yield* Effect.gen(function* () {
              const prompt = yield* compressTemplate(passTwoConfig.promptFile);
              return yield* Effect.tryPromise(() =>
                reviewResult.resume
                  ? reviewResult.resume(prompt, { output: outputSpec(), cwd, hooks: readonlyHooks })
                  : run({
                      agent: agent(),
                      sandbox: sandboxProvider(),
                      cwd,
                      branchStrategy,
                      hooks: readonlyHooks,
                      prompt,
                      output: outputSpec(),
                      name: passTwoConfig.name,
                    }),
              );
            })
          : yield* Effect.tryPromise(async () =>
              reviewResult.resume
                ? reviewResult.resume(await loadPromptFile(passTwoConfig.promptFile), { output: outputSpec(), cwd, hooks: readonlyHooks })
                : run({
                    agent: agent(),
                    sandbox: sandboxProvider(),
                    cwd,
                    branchStrategy,
                    hooks: readonlyHooks,
                    promptFile: passTwoConfig.promptFile,
                    output: outputSpec(),
                    name: passTwoConfig.name,
                  }),
            );
        return (extractResult as RunResult & { output: ReviewOutput }).output;
      });

    return passOne.pipe(
      Effect.catch((err) =>
        Effect.sync(() => console.warn(`[reviewer] pass-1 (produce) failed for #${input.issueNumber}:`, err.cause ?? err)).pipe(
          Effect.andThen(Effect.fail(null)),
        ),
      ),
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
      Effect.catch(() => Effect.succeed(null)),
    );
  }

  /**
   * Run a full review pass: run the agent, validate output, filter comments to
   * diff-only lines, and return the verdict. On any failure, returns
   * "changes-requested" (fail-safe).
   */
  runReview(
    input: ReviewInput,
    diff: string,
  ): Effect.Effect<{ verdict: ReviewVerdict; output: ReviewOutput | null }> {
    return this.review(input).pipe(
      Effect.map((raw) => {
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
