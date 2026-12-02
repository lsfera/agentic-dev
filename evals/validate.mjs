#!/usr/bin/env node
/**
 * Validate the eval tickets (M0, AC-1). For every ticket, in a throwaway copy:
 *
 *   baseline  the fixture's own tests pass (the fixture is healthy);
 *   before    + the hidden acceptance tests: they must FAIL;
 *   after     + the reference solution:       they must PASS.
 *
 * Each phase runs `--repeat` times (default 2) and must give the same result every time
 * (deterministic). Exit code 1 if any ticket misbehaves.
 *
 * Usage:  node evals/validate.mjs [--only <id-substring>] [--repeat N] [--keep]
 *
 * Node tickets run on the host Node. .NET tickets run in the sandcastle .NET image through
 * the Docker socket; bind mounts must be host paths, so run from the path-matched mount
 * (e.g. /Users/<you>/…/agentic-dev, ADR-0011) or set EVALS_HOST_ROOT to the host path of
 * this repository. Set DOCKER_HOST=unix:///var/run/docker-host.sock inside the devcontainer.
 * The image is the one in ticket.json (sandcastle-dotnet:local, built from
 * .sandcastle/docker/Dockerfile.dotnet); EVALS_DOTNET_IMAGE overrides it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const hostRoot = process.env.EVALS_HOST_ROOT ?? repoRoot;
const ticketsDir = join(here, "tickets");
const workRoot = join(here, ".work");

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? dflt : process.argv[i + 1];
};
const only = arg("--only", "");
const repeat = Number(arg("--repeat", "2"));
const keep = process.argv.includes("--keep");

const tickets = readdirSync(ticketsDir)
  .filter((d) => existsSync(join(ticketsDir, d, "ticket.json")) && d.includes(only))
  .sort()
  .map((d) => ({ dir: join(ticketsDir, d), ...JSON.parse(readFileSync(join(ticketsDir, d, "ticket.json"), "utf8")) }));

const toHost = (p) => p.replace(repoRoot, hostRoot);

/** Run the ticket's test command in `work`; returns { code, out }. */
function runTests(t, work) {
  if (t.runner === "docker") {
    // a+rwX: the container user (uid 1654) isn't the host user.
    spawnSync("chmod", ["-R", "a+rwX", work]);
    const nuget = join(workRoot, "nuget");
    mkdirSync(nuget, { recursive: true });
    chmodSync(nuget, 0o777);
    const r = spawnSync(
      "docker",
      [
        // --init: dotnet as PID 1 never exits while its build-server children linger.
        "run", "--rm", "--init", "--network", "agentic-sandbox-net",
        "-v", `${toHost(work)}:/work`, "-v", `${toHost(nuget)}:/nuget`,
        "-w", "/work", "-e", "NUGET_PACKAGES=/nuget", "-e", "HOME=/tmp",
        "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1",
        "-e", "MSBUILDDISABLENODEREUSE=1", "-e", "DOTNET_CLI_USE_MSBUILD_SERVER=0",
        "--entrypoint", t.test[0], process.env.EVALS_DOTNET_IMAGE ?? t.image, ...t.test.slice(1),
      ],
      { encoding: "utf8", timeout: 300_000 },
    );
    return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
  }
  const r = spawnSync(t.test[0], t.test.slice(1), { cwd: work, encoding: "utf8", timeout: 120_000 });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
}

/** Fresh working copy of the fixture, optionally with acceptance tests and the solution. */
function prepare(t, name, { acceptance, solution }) {
  const work = join(workRoot, t.id, name);
  rmSync(work, { recursive: true, force: true });
  cpSync(join(t.dir, "repo"), work, { recursive: true });
  if (acceptance) cpSync(join(t.dir, "acceptance"), join(work, t.acceptanceDest), { recursive: true });
  if (solution) cpSync(join(t.dir, "solution"), work, { recursive: true });
  return work;
}

const PHASES = [
  { name: "baseline", opts: {}, expect: 0, label: "fixture tests pass" },
  { name: "before", opts: { acceptance: true }, expect: 1, label: "acceptance fails before the fix" },
  { name: "after", opts: { acceptance: true, solution: true }, expect: 0, label: "acceptance passes after the fix" },
];

let failures = 0;
console.log(`${tickets.length} ticket(s), ${repeat} run(s) per phase\n`);
for (const t of tickets) {
  const results = [];
  for (const p of PHASES) {
    const codes = [];
    let lastOut = "";
    for (let i = 1; i <= repeat; i++) {
      const work = prepare(t, `${p.name}-${i}`, p.opts);
      const r = runTests(t, work);
      codes.push(r.code === 0 ? 0 : 1);
      lastOut = r.out;
    }
    const consistent = codes.every((c) => c === codes[0]);
    const ok = consistent && codes[0] === p.expect;
    results.push({ p, ok, consistent, codes, out: lastOut });
  }
  const ok = results.every((r) => r.ok);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${t.id}`);
  for (const r of results) {
    if (r.ok) continue;
    console.log(`        ${r.p.name}: expected ${r.p.label}; got exit codes [${r.codes.join(", ")}]${r.consistent ? "" : " (flaky!)"}`);
    console.log(r.out.split("\n").slice(-25).map((l) => `          | ${l}`).join("\n"));
  }
}
if (!keep) rmSync(workRoot, { recursive: true, force: true });
console.log(`\n${tickets.length - failures}/${tickets.length} tickets valid`);
process.exit(failures ? 1 : 0);
