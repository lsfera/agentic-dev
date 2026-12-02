#!/usr/bin/env node
/**
 * The M0 bake-off runner (#143): harness x model x ticket, with recorded metrics (AC-2, AC-3).
 *
 *   node evals/run.mjs                              # all 4 combinations x all tickets
 *   node evals/run.mjs --harness opencode --model qwen3-coder:30b --only ts-0
 *   node evals/run.mjs --agent reference            # plumbing check: apply solution/, no LLM
 *   node evals/run.mjs --report                     # summarise evals/results/results.jsonl
 *
 * Combinations (PRD AC-2):  opencode @ 32k context, Claude Code -> Ollama @ 64k context,
 * each on qwen3-coder:30b and devstral-small-2. Context is set per run by deriving an Ollama model
 * (`<model>-ctx32k`, `num_ctx` in its parameters) through POST /api/create, because neither Ollama
 * endpoint takes num_ctx per request. Override models with --models a,b.
 *
 * One run = fresh git repo from the ticket's fixture; the agent sees ISSUE.md only, in a container
 * on the host Ollama; afterwards the HIDDEN acceptance tests are copied in and the ticket's test
 * command decides pass/fail. Recorded: pass, iterations, wall-clock seconds, commits, duplicate
 * commits (= commits beyond the first, OQ-3). Raw agent output is saved per run under
 * evals/results/transcripts/ for audit.
 *
 * Needs: Docker (DOCKER_HOST=unix:///var/run/docker-host.sock in the devcontainer), run from the
 * path-matched mount (or EVALS_HOST_ROOT), Ollama on the host (OLLAMA_URL, default
 * http://host.docker.internal:11434) with the base models pulled, and the images:
 *   sandcastle-opencode:local, sandcastle:local, sandcastle-dotnet:local (or EVALS_DOTNET_IMAGE),
 *   sandcastle-opencode-dotnet:m0-evals (evals/docker/Dockerfile.opencode-dotnet; see README).
 */
import { spawnSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const hostRoot = process.env.EVALS_HOST_ROOT ?? repoRoot;
const toHost = (p) => p.replace(repoRoot, hostRoot);
const ticketsDir = join(here, "tickets");
const workRoot = join(here, ".work");
const resultsDir = join(here, "results");
const resultsFile = join(resultsDir, "results.jsonl");
const OLLAMA = process.env.OLLAMA_URL ?? "http://host.docker.internal:11434";
const NETWORK = "agentic-sandbox-net";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? dflt : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(name);

// ─── combinations ────────────────────────────────────────────────────────────

const HARNESSES = {
  opencode: { ctx: 32768 },
  claude: { ctx: 65536 },
};
const MODELS = (arg("--models", "qwen3-coder:30b,devstral-small-2")).split(",");
const ctxTag = (model, ctx) => `${model}-ctx${ctx / 1024}k`;

const dotnetImage = process.env.EVALS_DOTNET_IMAGE ?? "sandcastle-dotnet:m0-evals";
const IMAGES = {
  opencode: { node: "sandcastle-opencode:m0-evals", dotnet: process.env.EVALS_OPENCODE_DOTNET_IMAGE ?? "sandcastle-opencode-dotnet:m0-evals" },
  claude: { node: "sandcastle:m0-evals", dotnet: dotnetImage },
};

// ─── report ──────────────────────────────────────────────────────────────────

function report() {
  if (!existsSync(resultsFile)) return console.log("no results yet");
  const rows = readFileSync(resultsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.harness} @ ${r.ctx / 1024}k / ${r.model}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  console.log("| combination | runs | pass | mean iterations | mean seconds | mean duplicate commits |");
  console.log("|---|---|---|---|---|---|");
  for (const [k, rs] of groups) {
    console.log(`| ${k} | ${rs.length} | ${rs.filter((r) => r.pass).length}/${rs.length} | ${mean(rs.map((r) => r.iterations)).toFixed(1)} | ${mean(rs.map((r) => r.seconds)).toFixed(0)} | ${mean(rs.map((r) => r.duplicateCommits)).toFixed(2)} |`);
  }
  console.log("\nper ticket (pass count across combinations):");
  const byTicket = new Map();
  for (const r of rows) byTicket.set(r.ticket, [...(byTicket.get(r.ticket) ?? []), r]);
  for (const [t, rs] of [...byTicket].sort()) console.log(`  ${t}: ${rs.filter((r) => r.pass).length}/${rs.length}`);
}
if (flag("--report")) {
  report();
  process.exit(0);
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const git = (cwd, ...a) =>
  spawnSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.com", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8" });

async function ensureContextModel(base, ctx) {
  const tag = ctxTag(base, ctx);
  const res = await fetch(`${OLLAMA}/api/create`, {
    method: "POST",
    body: JSON.stringify({ model: tag, from: base, parameters: { num_ctx: ctx }, stream: false }),
  }).catch((e) => {
    throw new Error(`cannot reach Ollama at ${OLLAMA}: ${e.message}`);
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`could not derive ${tag} from ${base} (HTTP ${res.status}): ${text.slice(0, 300)}. Is ${base} pulled?`);
  return tag;
}

function promptFor(t) {
  const issue = readFileSync(join(t.dir, "ISSUE.md"), "utf8");
  return [
    "Implement this change in the repository in the current directory, then commit it. Use your tools now: read files, edit files, run bash. Do not just describe a plan.",
    "",
    "TASK:",
    issue.trim(),
    "",
    `Run the tests with \`${t.test.join(" ")}\` and fix until they pass. Commit your work with git (do not push). When committed, stop.`,
  ].join("\n");
}

/** Count agent iterations (assistant turns / steps) from a raw transcript. */
export function countIterations(harness, transcript) {
  let steps = 0, assistant = 0;
  for (const line of transcript.split("\n")) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (harness === "claude") {
      if (ev.type === "assistant") assistant++;
    } else {
      if (ev.type === "step_finish" || ev.type === "step-finish") steps++;
      if (ev.type === "tool_use" || ev.type === "text") assistant++;
    }
  }
  return harness === "claude" ? assistant : steps || assistant;
}

function agentCommand(harness, model, tag, prompt) {
  if (harness === "opencode") return ["opencode", "run", "--format", "json", "--model", `ollama/${tag}`, prompt];
  return ["claude", "-p", prompt, "--model", tag, "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
}

function writeOpencodeConfig(path, tag, ctx) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: `ollama/${tag}`,
    provider: { ollama: { npm: "@ai-sdk/openai-compatible", name: "Ollama (local)", options: { baseURL: "http://host.docker.internal:11434/v1" },
      models: { [tag]: { name: tag, limit: { context: ctx, output: 8192 } } } } },
    agent: { build: { temperature: 0.2, permission: { task: "deny", todowrite: "deny" } } },
  }, null, 2));
  chmodSync(path, 0o644);
}

/** Run the agent in a container; resolves { code, out, timedOut }. */
function runAgent({ harness, t, work, tag, ctx, runId }) {
  const image = IMAGES[harness][t.runner === "docker" ? "dotnet" : "node"];
  const args = ["run", "--rm", "--init", "--network", NETWORK, "--add-host", "host.docker.internal:host-gateway",
    "--name", `evals-${runId}`, "-v", `${toHost(work)}:/home/agent/workspace`, "-w", "/home/agent/workspace",
    "-e", "HOME=/home/agent", "-e", "GIT_CONFIG_COUNT=3",
    "-e", "GIT_CONFIG_KEY_0=safe.directory", "-e", "GIT_CONFIG_VALUE_0=*",
    "-e", "GIT_CONFIG_KEY_1=user.name", "-e", "GIT_CONFIG_VALUE_1=agent",
    "-e", "GIT_CONFIG_KEY_2=user.email", "-e", "GIT_CONFIG_VALUE_2=agent@example.com",
    "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1", "-e", "MSBUILDDISABLENODEREUSE=1", "-e", "DOTNET_CLI_USE_MSBUILD_SERVER=0"];
  if (harness === "opencode") {
    const cfg = join(workRoot, "cfg", runId, "opencode.json");
    writeOpencodeConfig(cfg, tag, ctx);
    args.push("-v", `${toHost(cfg)}:/home/agent/.config/opencode/opencode.json:ro`);
  } else {
    args.push("-e", `ANTHROPIC_BASE_URL=http://host.docker.internal:11434`, "-e", "ANTHROPIC_AUTH_TOKEN=ollama", "-e", "ANTHROPIC_API_KEY=",
      "-e", `ANTHROPIC_DEFAULT_OPUS_MODEL=${tag}`, "-e", `ANTHROPIC_DEFAULT_SONNET_MODEL=${tag}`, "-e", `ANTHROPIC_DEFAULT_HAIKU_MODEL=${tag}`,
      "-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "-e", "DISABLE_AUTOUPDATER=1");
  }
  const [bin, ...rest] = agentCommand(harness, tag, tag, promptFor(t));
  args.push("--entrypoint", bin, image, ...rest);
  const timeoutMs = Number(arg("--timeout-min", "20")) * 60_000;
  return new Promise((res) => {
    const p = spawn("docker", args);
    let out = "", timedOut = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => { timedOut = true; spawnSync("docker", ["kill", `evals-${runId}`]); }, timeoutMs);
    p.on("close", (code) => { clearTimeout(timer); res({ code: code ?? 1, out, timedOut }); });
  });
}

/** Score: copy hidden acceptance tests in, run the ticket's test command. */
function score(t, work) {
  cpSync(join(t.dir, "acceptance"), join(work, t.acceptanceDest), { recursive: true });
  spawnSync("chmod", ["-R", "a+rwX", work]);
  if (t.runner === "docker") {
    const nuget = join(workRoot, "nuget");
    mkdirSync(nuget, { recursive: true });
    chmodSync(nuget, 0o777);
    const r = spawnSync("docker", ["run", "--rm", "--init", "--network", NETWORK, "-v", `${toHost(work)}:/work`, "-v", `${toHost(nuget)}:/nuget`,
      "-w", "/work", "-e", "NUGET_PACKAGES=/nuget", "-e", "HOME=/tmp", "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1",
      "-e", "MSBUILDDISABLENODEREUSE=1", "-e", "DOTNET_CLI_USE_MSBUILD_SERVER=0",
      "--entrypoint", t.test[0], dotnetImage, ...t.test.slice(1)], { encoding: "utf8", timeout: 300_000 });
    return r.status === 0;
  }
  return spawnSync(t.test[0], t.test.slice(1), { cwd: work, encoding: "utf8", timeout: 120_000 }).status === 0;
}

// ─── main ────────────────────────────────────────────────────────────────────

const only = arg("--only", "");
const harnessOnly = arg("--harness", "");
const reference = arg("--agent", "llm") === "reference";
const tickets = readdirSync(ticketsDir)
  .filter((d) => existsSync(join(ticketsDir, d, "ticket.json")) && d.includes(only))
  .sort()
  .map((d) => ({ dir: join(ticketsDir, d), ...JSON.parse(readFileSync(join(ticketsDir, d, "ticket.json"), "utf8")) }));
const combos = Object.keys(HARNESSES)
  .filter((h) => !harnessOnly || h === harnessOnly)
  .flatMap((h) => MODELS.map((m) => ({ harness: h, model: m, ctx: HARNESSES[h].ctx })));

if (!reference) {
  const net = spawnSync("docker", ["network", "inspect", NETWORK]);
  if (net.status !== 0) {
    console.error(`docker network ${NETWORK} is missing; run /afk once or: docker network create --opt com.docker.network.driver.mtu=1400 ${NETWORK}`);
    process.exit(2);
  }
}
mkdirSync(join(resultsDir, "transcripts"), { recursive: true });
console.log(`${combos.length} combination(s) x ${tickets.length} ticket(s)${reference ? " [reference agent: no LLM]" : ""}\n`);

for (const c of combos) {
  const tag = reference ? c.model : await ensureContextModel(c.model, c.ctx);
  for (const t of tickets) {
    const runId = `${c.harness}-${c.model.replace(/[^a-z0-9]+/gi, "_")}-${t.id}`;
    const work = join(workRoot, "runs", runId);
    rmSync(work, { recursive: true, force: true });
    cpSync(join(t.dir, "repo"), work, { recursive: true });
    git(work, "init", "-q");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "fixture");
    const base = git(work, "rev-parse", "HEAD").stdout.trim();
    spawnSync("chmod", ["-R", "a+rwX", work]);

    const started = Date.now();
    let agent;
    if (reference) {
      cpSync(join(t.dir, "solution"), work, { recursive: true });
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "reference solution");
      agent = { code: 0, out: "", timedOut: false };
    } else {
      agent = await runAgent({ harness: c.harness, t, work, tag, ctx: c.ctx, runId });
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const commits = Number(git(work, "rev-list", "--count", `${base}..HEAD`).stdout.trim() || 0);
    // Uncommitted edits are scored too (the agent was told to commit; commits are what we count).
    const scored = score(t, work);
    // A run killed at the timeout is a failure even if its partial work happens to pass.
    const pass = scored && !agent.timedOut;
    const row = {
      at: new Date().toISOString(), harness: c.harness, model: c.model, ctx: c.ctx, ticket: t.id, pass,
      iterations: reference ? 0 : countIterations(c.harness, agent.out), seconds, commits,
      duplicateCommits: Math.max(0, commits - 1), agentExit: agent.code, timedOut: agent.timedOut, passedAtTimeout: agent.timedOut && scored,
      ...(reference ? { reference: true } : {}),
    };
    if (!reference) writeFileSync(join(resultsDir, "transcripts", `${runId}.log`), agent.out);
    if (!flag("--no-record")) appendFileSync(resultsFile, JSON.stringify(row) + "\n");
    console.log(`${pass ? "PASS" : "FAIL"}  ${c.harness}@${c.ctx / 1024}k ${c.model}  ${t.id}  ${seconds}s  it=${row.iterations} commits=${commits}${agent.timedOut ? "  TIMEOUT" : ""}`);
  }
}
if (!flag("--keep")) rmSync(workRoot, { recursive: true, force: true });
console.log("\n" + (flag("--no-record") ? "" : `recorded in ${resultsFile}; summarise with: node evals/run.mjs --report`));
