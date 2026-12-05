/**
 * SandboxRunner — the sandcastle adapter. Uses the high-level `createSandbox`
 * lifecycle to work one issue in a disposable, git-isolated Docker sandbox:
 * the agent gets its own checkout on `agent/issue-<N>`, implements the issue,
 * and commits. Scope-bound disposal (`await using`) ensures the worktree and
 * container are torn down even if the agent throws. A `completionSignal` stops
 * the agent as soon as it is done so it does not loop and produce duplicate
 * commits (observed in the spike with no signal).
 *
 * Auth: `claudeCode` uses CLAUDE_CODE_OAUTH_TOKEN, which sandcastle resolves
 * from `.sandcastle/.env` (no Anthropic API key). See ADR-0003.
 *
 * Topology: `createSandbox` is invoked with `cwd` = the path-matched host
 * mount (the orchestrator's working directory), so the worktree sandcastle
 * bind-mounts into the inner container resolves under docker-outside-of-docker
 * (ADR-0011).
 *
 * The agent does NOT push or open the PR — the orchestrator does that with the
 * devcontainer's existing gh + SSH auth (walking-skeleton choice; keeps tokens
 * out of inner sandboxes).
 *
 * Lifecycle idiom (ADR-0019): createSandbox owns worktree creation and
 * deterministic teardown; in-sandbox setup is declared via hooks.onSandboxReady;
 * agent prompts are .md templates resolved by promptFile + promptArgs.
 */
import { DEFAULT_SANDBOX_LIMITS, type SandboxLimits } from "./sandbox-limits.ts";
import { createSandbox, claudeCode, opencode, type AgentProvider, type PromptArgs } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { getCompressionCallback, isCompressionActive, HEADROOM_SANDBOX_URL } from "./context-compressor.ts";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { retryEffect } from "./retry.ts";
import { SandboxError } from "./errors.ts";
import { progressReporter, runLogging } from "./progress.ts";
import { ensureUpstreamSkills, stagedUpstreamSkillsDir } from "./upstream-skills.ts";
import type { KnownSecret } from "./secret-scan.ts";

const _dir = dirname(fileURLToPath(import.meta.url));

const COMPLETION_SIGNAL = "<promise>ISSUE_COMPLETE</promise>";

/**
 * Substrings of known-transient agent/network failures — worth one quick
 * retry on the SAME sandbox (cheaper than the orchestrator's own #76
 * requeue, which throws away the whole sandbox and starts a fresh one).
 * Deliberately excludes session-limit / rate-limit / credit-balance style
 * messages: retrying those immediately can't help (they clear on their own
 * schedule, not ours), so they're left to fail fast and fall through to the
 * coarser requeue-on-a-later-tick retry instead of wasting an attempt now.
 */
const TRANSIENT_AGENT_ERROR_PATTERNS = [
  "server disconnected",
  "econnreset",
  "etimedout",
  "socket hang up",
  "fetch failed",
  "network error",
  "econnrefused",
];

/** Pure predicate: does this sandbox.run() failure look worth retrying immediately? */
export function isTransientAgentError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  return TRANSIENT_AGENT_ERROR_PATTERNS.some((p) => lower.includes(p));
}

/**
 * Docker label applied to every inner sandbox image (via Dockerfile LABEL).
 * Used for label-scoped container sweeps on startup and shutdown.
 */
export const SANDBOX_LABEL = "agentic.sandbox=1";

/**
 * Docker label *key* carrying the project a sandbox belongs to. Baked into the
 * per-project inner image at build time (Dockerfile `ARG AGENTIC_PROJECT` →
 * `LABEL`) and inherited by every container. Used to scope the orphan sweep so
 * one project never reaps another project's in-flight sandboxes (#40). Legacy
 * images built before this label simply carry an empty value and are treated as
 * unowned (swept by any project) for backward compatibility.
 */
export const PROJECT_LABEL_KEY = "agentic.sandbox.project";

/** Derive the project identifier from an "owner/name" repo or a directory path. */
export function deriveProject(repo: string | undefined, cwd: string): string {
  if (repo && repo.includes("/")) return repo.split("/").pop()!.trim();
  if (repo && repo.trim()) return repo.trim();
  return cwd.replace(/\/+$/, "").split("/").pop() ?? "";
}

export interface SandboxOutcome {
  readonly branch: string;
  readonly commits: { sha: string }[];
  /** Whether the completion signal fired (vs. hitting the iteration cap). */
  readonly completed: boolean;
  readonly logFilePath?: string;
  /** Combined agent stdout across all iterations — scanned by the caller for
   *  optional <repo-convention>/<gotcha> memory tags (ADR-0022, memory.ts's
   *  parseMemoryTags). Kept here rather than in sandbox-runner.ts itself so
   *  this module stays free of GitHub I/O. */
  readonly stdout: string;
}

export interface RunnerOptions {
  readonly imageName?: string;
  readonly model?: string;
  /** Agent tier: "claude" (default, uses claudeCode + CLAUDE_CODE_OAUTH_TOKEN)
   *  or "local" (uses opencode against the host Ollama server). */
  readonly tier?: "claude" | "local";
  /** Model for the local Ollama tier (default: "ollama/qwen3-coder:30b"). */
  readonly localModel?: string;
  /** Inner image for the local tier (default: "sandcastle-opencode:local"). */
  readonly localImageName?: string;
  /** Host repo root; anchors sandcastle worktrees/.env. Should be the
   *  path-matched mount (process.cwd() of the orchestrator). */
  readonly cwd?: string;
  /** Docker network to attach the inner sandbox to. Used to give the sandbox a
   *  path-correct MTU (Docker's default bridge advertises MTU 65535 while the
   *  Docker-Desktop path is ~1400, a PMTUD black hole that stalls the agent's
   *  streaming API/Ollama responses after the first chunk → empty turns, #48).
   *  The orchestrator creates an MTU-1400 network and passes it here. */
  readonly network?: string;
  readonly maxIterations?: number;
  /** UID/GID baked into the inner image (Dockerfile ARG AGENT_UID/GID = 1000).
   *  Must match the image, NOT the host user — sandcastle otherwise defaults to
   *  the host UID, which mismatches on a host-direct run (e.g. macOS uid 501).
   *  A no-op in the devcontainer, where the user is already 1000. */
  readonly containerUid?: number;
  readonly containerGid?: number;
  /** Directory (or comma-separated list of directories) of Claude Code skills
   *  (SKILL.md folders) to install into the inner sandbox's ~/.claude/skills
   *  before the agent starts (ADR-0025; env SANDCASTLE_SKILLS_DIR). Each entry
   *  must be relative to `cwd` (the repo root). Later entries win on name clash. */
  readonly skillsDir?: string;
  /** CPU / memory / pids caps for every sandbox (#151). Default: DEFAULT_SANDBOX_LIMITS. */
  readonly limits?: SandboxLimits;
  /** Values never to be echoed in progress lines on stdout (progress.ts). */
  readonly knownSecrets?: readonly KnownSecret[];
  /** When true (AGENTIC_RAG=1 and sidecar healthy), register the rag MCP server
   *  in the sandbox and inject a RAG_HINT into the prompt. Applies to both the
   *  claude tier (via `claude mcp add`) and the local tier (via opencode config patch). */
  readonly ragActive?: boolean;
  /** Per-repo RAG sidecar hostname (default: `rag`). Set by main.ts from
   *  AGENTIC_RAG_HOST or derived via deriveRagHost (#255). */
  readonly ragHost?: string;
}

/** A command to run inside the sandbox once it is ready (sandcastle's
 *  `hooks.sandbox.onSandboxReady` shape). */
interface SandboxReadyHook {
  readonly command: string;
  readonly sudo?: boolean;
}

/** Resolved agent-tier inputs: agent provider, docker image, network, any
 *  extra worktree files to copy, any in-sandbox setup commands, and the
 *  prompt template path + args for this issue. */
export interface AgentInput {
  readonly agent: AgentProvider;
  readonly imageName: string;
  readonly network?: string;
  readonly copyToWorktree?: string[];
  /** Commands run inside the sandbox after it boots, before the agent runs. */
  readonly onSandboxReady?: SandboxReadyHook[];
  /** Absolute path to the .md prompt template (resolved against import.meta.url). */
  readonly promptFile: string;
  /** {{KEY}} substitution args for the prompt template. */
  readonly promptArgs: PromptArgs;
  /**
   * Extra env vars for the sandbox CONTAINER itself (docker()'s `env`, applied
   * via real `-e` flags at `docker run` time in createSandbox — confirmed by
   * reading @ai-hero/sandcastle 0.10.0's source). NOT the same as an
   * AgentProvider's own `.env` field: sandcastle's createSandbox() hardcodes
   * `agentProviderEnv: {}` when starting the container, and invokeAgent()'s
   * sandbox.exec() call never passes an env override either — so
   * `claudeCode(model, { env })` is silently never applied to the running
   * agent process. This field is the one that actually reaches the container.
   */
  readonly sandboxEnv?: Record<string, string>;
  /** Extra bind-mounts for the sandbox container (passed to docker()'s `mounts`).
   *  Used to expose the vendored upstream skills directory (ADR-0033). */
  readonly mounts?: ReadonlyArray<{ readonly hostPath: string; readonly sandboxPath: string; readonly readonly?: boolean }>;
}

export interface IssueInput {
  readonly number: number;
  readonly title: string;
  readonly body: string;
}

/** Mount point inside every inner sandbox for the vendored upstream skills. */
export const UPSTREAM_SKILLS_SANDBOX_PATH = '/tmp/agentic-upstream-skills';

/** Implementer sandboxes receive these four upstream skills (ADR-0033). */
const UPSTREAM_IMPLEMENTER_SKILLS = ['tdd', 'diagnosing-bugs', 'codebase-design', 'domain-modeling'];

/** Parse a comma-separated SANDCASTLE_SKILLS_DIR value into an ordered list
 *  of trimmed, non-empty directory paths. */
function parseSkillsDirs(val: string): string[] {
  return val.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Pure: the copyToWorktree entry + onSandboxReady step that install a skills
 *  directory into ~/.claude/skills (ADR-0025). Reuses the same hook pair as the
 *  local tier's opencode.json relocation. */
function skillsInstall(dir: string): { copy: string; hook: SandboxReadyHook } {
  if (dir.startsWith("/") || dir.split("/").includes("..")) {
    throw new Error(
      `SANDCASTLE_SKILLS_DIR must be a path relative to the repo root without "..": ${dir}`,
    );
  }
  const quoted = `'${dir.replace(/'/g, `'\\''`)}'`;
  return {
    copy: dir,
    hook: {
      command: `mkdir -p "$HOME/.claude/skills" && cp -r ${quoted}/. "$HOME/.claude/skills/"`,
    },
  };
}

/** Pure: an onSandboxReady hook that copies each named skill from the upstream
 *  mount (UPSTREAM_SKILLS_SANDBOX_PATH) into ~/.claude/skills/ (ADR-0033). */
function upstreamSkillsHook(skillNames: string[]): SandboxReadyHook {
  const copies = skillNames
    .map((n) => `cp -r '${UPSTREAM_SKILLS_SANDBOX_PATH}/${n}' "$HOME/.claude/skills/"`)
    .join(' && ');
  return { command: `mkdir -p "$HOME/.claude/skills" && ${copies}` };
}

/** Pure: the docker() options for an agent sandbox, including resource limits (#151). */
export function buildAgentDockerOptions(opts: RunnerOptions, agentInput: AgentInput) {
  const limits = opts.limits ?? DEFAULT_SANDBOX_LIMITS;
  return {
    imageName: agentInput.imageName,
    containerUid: opts.containerUid ?? 1000,
    containerGid: opts.containerGid ?? 1000,
    ...(agentInput.network ? { network: agentInput.network } : {}),
    ...(agentInput.sandboxEnv ? { env: agentInput.sandboxEnv } : {}),
    ...(agentInput.mounts ? { mounts: agentInput.mounts } : {}),
    cpus: limits.cpus,
    memory: limits.memory,
    pidsLimit: limits.pidsLimit,
  };
}

/** Pure function: resolve RunnerOptions + IssueInput to the per-tier agent
 *  config, including the prompt template path and substitution args.
 *  `memoryContext` (ADR-0022) is the caller-retrieved {{MEMORY_CONTEXT}}
 *  rendering — this function stays free of GitHub I/O, matching the existing
 *  pure-reducer/impure-adapter split (memory-store.ts owns the retrieval). */
export function buildAgentInput(
  opts: RunnerOptions,
  issue: IssueInput,
  memoryContext?: string,
  fixupBrief?: string,
): AgentInput {
  const tierInput = buildTierInput(opts, issue, memoryContext);
  // A fix-up continues the PR branch with its own prompt.
  const base = fixupBrief === undefined
    ? tierInput
    : {
        ...tierInput,
        promptFile: join(_dir, "..", "prompts", `fixup-${opts.tier === "local" ? "local" : "claude"}.md`),
        promptArgs: { ...tierInput.promptArgs, FIXUP_BRIEF: fixupBrief },
      };
  const userInstalls = opts.skillsDir ? parseSkillsDirs(opts.skillsDir).map(skillsInstall) : [];
  const allCopies = [...(base.copyToWorktree ?? []), ...userInstalls.map((i) => i.copy)];
  // Upstream skills mount: a copy inside the project, which the host Docker
  // daemon can see wherever the orchestrator itself runs from (ADR-0033).
  return {
    ...base,
    mounts: [
      ...(base.mounts ?? []),
      {
        hostPath: stagedUpstreamSkillsDir(opts.cwd ?? process.cwd()),
        sandboxPath: UPSTREAM_SKILLS_SANDBOX_PATH,
        readonly: true as const,
      },
    ],
    // Upstream hooks first so SANDCASTLE_SKILLS_DIR wins on a name clash.
    onSandboxReady: [
      upstreamSkillsHook(UPSTREAM_IMPLEMENTER_SKILLS),
      ...(base.onSandboxReady ?? []),
      ...userInstalls.map((i) => i.hook),
    ],
    copyToWorktree: allCopies.length > 0 ? allCopies : undefined,
  };
}

const RAG_HINT_TEXT =
  "Use the `rag` MCP tool `search_code` to locate relevant code and docs before broad grepping.";

function buildTierInput(
  opts: RunnerOptions,
  issue: IssueInput,
  memoryContext?: string,
): AgentInput {
  const ragMcpUrl = `http://${opts.ragHost ?? 'rag'}:8080/mcp`;
  const basePromptArgs: PromptArgs = {
    ISSUE_NUMBER: String(issue.number),
    ISSUE_TITLE: issue.title,
    ISSUE_BODY: issue.body || "(no body)",
    MEMORY_CONTEXT: memoryContext ?? "(no prior memory for this repo)",
  };

  if (opts.tier === "local") {
    // opencode resolves its Ollama provider from its *global* config
    // (~/.config/opencode/opencode.json), NOT from a config in the worktree
    // cwd under sandcastle's launch — without this the provider never resolves,
    // opencode bails before any inference (Ollama shows no model loaded), and
    // every iteration is an empty "started → stopped" turn. Relocate the
    // copied worktree config into opencode's global path so the model loads.
    const localOnSandboxReady: SandboxReadyHook[] = [
      {
        command:
          "mkdir -p \"$HOME/.config/opencode\" && " +
          "cp opencode.json \"$HOME/.config/opencode/opencode.json\"",
      },
    ];
    if (opts.ragActive) {
      localOnSandboxReady.push({
        // Patch the global opencode config to add the RAG MCP server.
        // A failing patch must not fail the sandbox.
        command:
          `node -e "const fs=require('fs'),p=process.env.HOME+'/.config/opencode/opencode.json',c=JSON.parse(fs.readFileSync(p,'utf8'));c.mcp=c.mcp||{};c.mcp.rag={type:'remote',url:'${ragMcpUrl}'};fs.writeFileSync(p,JSON.stringify(c,null,2));" || true`,
      });
    }
    return {
      agent: opencode(opts.localModel ?? "ollama/qwen3-coder:30b"),
      imageName: opts.localImageName ?? "sandcastle-opencode:local",
      network: opts.network,
      copyToWorktree: ["opencode.json"],
      onSandboxReady: localOnSandboxReady,
      promptFile: join(_dir, "..", "prompts", "prompt-local.md"),
      promptArgs: {
        ...basePromptArgs,
        RAG_HINT: opts.ragActive ? RAG_HINT_TEXT : "",
      },
    };
  }

  const ragOnSandboxReady: SandboxReadyHook[] = opts.ragActive
    ? [
        {
          // Register the RAG MCP server in the sandbox. A failing registration
          // must not fail the sandbox — prefix with `true ||` so the hook
          // always exits 0 even when `claude mcp add` fails.
          command: `claude mcp add --transport http --scope user rag ${ragMcpUrl} || true`,
        },
      ]
    : [];

  return {
    // Route the inner sandbox's whole live Claude Code session through the
    // headroom proxy (docker-compose.yml's `headroom` service), not just the
    // one-shot prompt compression above — compresses every turn, including
    // tool output and file contents the pre-read compression never sees.
    // host.docker.internal is how the inner sandbox already reaches host-side
    // services on agentic-sandbox-net (main.ts's ensureSandboxNetwork comment
    // — the same trick the local/Ollama tier uses): the proxy lives on
    // devcontainer-network, a separate compose network the inner sandbox
    // can't resolve by service name. Off unless HEADROOM_MODE is enabled.
    //
    // This MUST be sandboxEnv (applied to the docker() sandbox provider,
    // below), NOT claudeCode()'s own `env` option: live-verified against
    // @ai-hero/sandcastle 0.10.0 that an AgentProvider's `.env` is silently
    // discarded on the createSandbox()+.run() path this runner uses —
    // createSandbox() hardcodes `agentProviderEnv: {}` when starting the
    // container, and invokeAgent()'s sandbox.exec() call never applies an env
    // override either. Confirmed live: with it on claudeCode() only, a real
    // sandbox run completed commits but headroom's own /stats endpoint showed
    // api_requests: 0 the whole time. docker()'s `env` IS applied (real -e
    // flags at container-create time in startContainer), so container-level
    // env is inherited by every later `docker exec`.
    agent: claudeCode(opts.model ?? "claude-sonnet-4-6", {
      permissionMode: "auto",
    }),
    imageName: opts.imageName ?? "sandcastle:local",
    network: opts.network,
    sandboxEnv: isCompressionActive()
      ? { ANTHROPIC_BASE_URL: HEADROOM_SANDBOX_URL }
      : undefined,
    onSandboxReady: ragOnSandboxReady.length > 0 ? ragOnSandboxReady : undefined,
    promptFile: join(_dir, "..", "prompts", "prompt-claude.md"),
    promptArgs: {
      ...basePromptArgs,
      RAG_HINT: opts.ragActive ? RAG_HINT_TEXT : "",
    },
  };
}

export class SandboxRunner {
  constructor(private readonly opts: RunnerOptions = {}) {}

  /**
   * Run one issue in a fresh sandbox. The sandbox is an acquire/release
   * resource (ADR-0019): `close()` fires on success, failure and interruption
   * alike, so the worktree/container never leaks.
   */
  runIssue(issue: IssueInput, memoryContext?: string, fixupBrief?: string): Effect.Effect<SandboxOutcome, SandboxError> {
    const opts = this.opts;
    const branch = `agent/issue-${issue.number}`;
    const agentInput = buildAgentInput(opts, issue, memoryContext, fixupBrief);
    const activity = fixupBrief === undefined ? "implement" : "fixup";

    const acquire = Effect.tryPromise({
      try: async () => {
        // The mount source must exist before docker() sees it.
        ensureUpstreamSkills(opts.cwd ?? process.cwd());
        return createSandbox({
          branch,
          sandbox: docker(buildAgentDockerOptions(opts, agentInput)),
          cwd: opts.cwd,
          copyToWorktree: agentInput.copyToWorktree,
          hooks: agentInput.onSandboxReady
            ? { sandbox: { onSandboxReady: agentInput.onSandboxReady } }
            : undefined,
        });
      },
      catch: (cause) => new SandboxError({ op: "createSandbox", cause }),
    });
    const sandboxResource = Effect.acquireRelease(acquire, (sandbox) =>
      Effect.promise(() => sandbox.close()).pipe(Effect.ignore),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        // Acquired first, so a slow sandbox boot is reported as still running too.
        const progress = yield* Effect.acquireRelease(
          Effect.sync(() => progressReporter({ label: `#${issue.number} ${activity}`, known: opts.knownSecrets })),
          (p) => Effect.sync(p.stop),
        );
        const sandbox = yield* sandboxResource;

        // Resolve compression callback once (off by default — set HEADROOM_MODE=conservative or
        // aggressive to enable). Claude tier only: the local/Ollama tier has no token cost to save,
        // so compressing there would only add latency for no benefit.
        const compression = opts.tier === "local" ? undefined : getCompressionCallback();

        // With compression: pre-read the template, resolve args, compress, and pass an
        // inline prompt. Without: let sandcastle read the template itself.
        const promptInput = compression
          ? { prompt: yield* compressedPrompt(agentInput, compression) }
          : { promptFile: agentInput.promptFile, promptArgs: agentInput.promptArgs };

        const turn = Effect.tryPromise({
          try: () =>
            sandbox.run({
              agent: agentInput.agent,
              name: `issue-${issue.number}`,
              maxIterations: opts.maxIterations ?? 12,
              completionSignal: COMPLETION_SIGNAL,
              logging: runLogging(opts.cwd ?? process.cwd(), branch, `issue-${issue.number}`, progress),
              ...promptInput,
            }),
          catch: (e) => e,
        });
        const result = yield* retryEffect(turn, {
          maxAttempts: 2,
          baseDelayMs: 5_000,
          label: `issue-${issue.number} agent turn`,
          shouldRetry: isTransientAgentError,
        }).pipe(Effect.mapError((cause) => new SandboxError({ op: "agent turn", cause })));

        return {
          branch: sandbox.branch,
          commits: result.commits,
          completed: result.completionSignal !== undefined,
          logFilePath: result.logFilePath,
          stdout: result.stdout,
        } satisfies SandboxOutcome;
      }),
    );
  }
}

/** Read the prompt template, substitute {{KEY}} args, and run it through `compression`. */
function compressedPrompt(
  agentInput: AgentInput,
  compression: (prompt: string) => Promise<string>,
): Effect.Effect<string, SandboxError> {
  return Effect.tryPromise({
    try: async () => {
      let text = await readFile(agentInput.promptFile, "utf8");
      for (const [key, value] of Object.entries(agentInput.promptArgs)) {
        text = text.replaceAll(`{{${key}}}`, String(value));
      }
      return compression(text);
    },
    catch: (cause) => new SandboxError({ op: "compress prompt", cause }),
  });
}
