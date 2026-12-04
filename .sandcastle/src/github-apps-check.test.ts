/** github-apps-check (#148, AC-19): both Apps installed on this repo only, with exactly the documented permissions. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { assessInstallation, checkApp, checkApps, EXPECTED_PERMISSIONS } from "./github-apps-check.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const REPO = "o/r";

test("assessInstallation: exactly the documented permissions on exactly this repo is clean", () => {
  for (const role of ["author", "reviewer"] as const) {
    assert.deepEqual(assessInstallation(role, { permissions: EXPECTED_PERMISSIONS[role], repository_selection: "selected" }, [REPO], REPO), []);
  }
});

test("assessInstallation: workflows, extra, missing and weaker permissions are each named", () => {
  const p = (perms: Record<string, string>) => assessInstallation("author", { permissions: perms, repository_selection: "selected" }, [REPO], REPO);
  assert.match(p({ ...EXPECTED_PERMISSIONS.author, workflows: "write" }).join("\n"), /unexpected permission workflows.*workflow files/);
  assert.match(p({ ...EXPECTED_PERMISSIONS.author, administration: "read" }).join("\n"), /unexpected permission administration/);
  const { issues: _i, ...noIssues } = EXPECTED_PERMISSIONS.author;
  assert.match(p(noIssues).join("\n"), /missing permission issues: write/);
  assert.match(p({ ...EXPECTED_PERMISSIONS.author, contents: "read" }).join("\n"), /contents is read, expected write/);
  assert.match(assessInstallation("reviewer", { permissions: { ...EXPECTED_PERMISSIONS.reviewer, contents: "write" }, repository_selection: "selected" }, [REPO], REPO).join("\n"), /unexpected permission contents/);
});

test("assessInstallation: all-repositories installs and other repos are rejected (TR-6)", () => {
  const ok = EXPECTED_PERMISSIONS.reviewer;
  assert.match(assessInstallation("reviewer", { permissions: ok, repository_selection: "all" }, [REPO], REPO).join("\n"), /Only select repositories/);
  assert.match(assessInstallation("reviewer", { permissions: ok, repository_selection: "selected" }, [REPO, "o/other"], REPO).join("\n"), /also installed on: o\/other/);
  assert.match(assessInstallation("reviewer", { permissions: ok, repository_selection: "selected" }, [], REPO).join("\n"), /not installed on o\/r/);
});

// ─── against a fake GitHub ──────────────────────────────────────────────────

const fakeGitHub = (opts: { permissions: Record<string, string>; selection?: string; repos?: string[]; installStatus?: number }) => {
  const calls: string[] = [];
  const f = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
    const path = url.replace("https://api.github.com", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    const reply = (status: number, json: unknown) => ({ ok: status < 300, status, json: async () => json });
    if (path === `/repos/${REPO}/installation`) return opts.installStatus ? reply(opts.installStatus, {}) : reply(200, { id: 5, permissions: opts.permissions, repository_selection: opts.selection ?? "selected" });
    if (path === "/app/installations/5/access_tokens") return reply(201, { token: "ghs_x" });
    if (path === "/installation/repositories") return reply(200, { repositories: (opts.repos ?? [REPO]).map((full_name) => ({ full_name })) });
    return reply(404, {});
  };
  return { f, calls };
};
const env = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY_PATH: "a.pem", GITHUB_REVIEWER_APP_ID: "2", GITHUB_REVIEWER_APP_PRIVATE_KEY_PATH: "r.pem" };
const read = async () => privateKey;

test("checkApp: a correct App passes, with no write calls beyond the token mint", async () => {
  const gh = fakeGitHub({ permissions: EXPECTED_PERMISSIONS.author });
  const r = await checkApp({ role: "author", repo: REPO, env, readFile: read, fetch: gh.f });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(gh.calls, [`GET /repos/${REPO}/installation`, "POST /app/installations/5/access_tokens", "GET /installation/repositories"]);
});

test("checkApp: not installed, bad credentials, unreachable GitHub and missing config are named", async () => {
  const run = (o: Parameters<typeof fakeGitHub>[0], e = env, fetchOverride?: never) =>
    checkApp({ role: "author", repo: REPO, env: e, readFile: read, fetch: fakeGitHub(o).f });
  assert.match((await run({ permissions: {}, installStatus: 404 })).problems.join(), /not installed on o\/r/);
  assert.match((await run({ permissions: {}, installStatus: 401 })).problems.join(), /rejected the App credentials/);
  assert.match((await run({ permissions: {} }, { ...env, GITHUB_APP_ID: "" })).problems.join(), /GITHUB_APP_ID not set/);
  const down = await checkApp({ role: "author", repo: REPO, env, readFile: read, fetch: async () => { throw new Error("ECONNREFUSED"); } });
  assert.match(down.problems.join(), /unreachable.*ECONNREFUSED/);
  const noKey = await checkApp({ role: "author", repo: REPO, env, readFile: async () => { throw new Error("ENOENT"); }, fetch: fakeGitHub({ permissions: {} }).f });
  assert.match(noKey.problems.join(), /cannot read the private key at a\.pem/);
  const badKey = await checkApp({ role: "author", repo: REPO, env, readFile: async () => "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----", fetch: fakeGitHub({ permissions: {} }).f });
  assert.match(badKey.problems.join(), /not a valid RSA key/);
});

test("checkApps: reviewer uses its own env vars; results never contain a key or token", async () => {
  const seen: string[] = [];
  const results = await checkApps({
    repo: REPO, env, readFile: async (p) => { seen.push(p); return privateKey; },
    fetch: async (url, init) => {
      const g = fakeGitHub({ permissions: { ...EXPECTED_PERMISSIONS.reviewer, contents: "write" } });
      return g.f(url, init);
    },
  });
  assert.deepEqual(seen, ["a.pem", "r.pem"]);
  assert.equal(results[0].role, "author");
  assert.equal(results[1].role, "reviewer");
  const text = JSON.stringify(results);
  assert.ok(!text.includes("PRIVATE KEY") && !text.includes("ghs_x"));
});

// ─── Apps shared between factory repositories (TR-6) ───────────────────────

const selected = { permissions: EXPECTED_PERMISSIONS.reviewer, repository_selection: "selected" };

test("assessInstallation: a listed factory repository is allowed, any other is still rejected", () => {
  assert.deepEqual(assessInstallation("reviewer", selected, [REPO, "o/second"], REPO, ["o/second"]), []);
  assert.deepEqual(assessInstallation("reviewer", selected, [REPO, "O/Second"], REPO, ["o/second"]), [], "names are case-insensitive");
  const problems = assessInstallation("reviewer", selected, [REPO, "o/second", "o/other"], REPO, ["o/second"]).join("\n");
  assert.match(problems, /also installed on: o\/other/);
  assert.doesNotMatch(problems, /also installed on:[^(]*o\/second/);
});

test("assessInstallation: sharing never excuses an all-repositories install or a missing target", () => {
  const all = { ...selected, repository_selection: "all" };
  assert.match(assessInstallation("reviewer", all, [REPO, "o/second"], REPO, ["o/second"]).join("\n"), /Only select repositories/);
  assert.match(assessInstallation("reviewer", selected, ["o/second"], REPO, ["o/second"]).join("\n"), /not installed on o\/r/);
});

test("checkApp reads the shared list from GITHUB_APPS_SHARED_REPOS", async () => {
  const gh = () => fakeGitHub({ permissions: EXPECTED_PERMISSIONS.author, repos: [REPO, "o/second", "o/third"] }).f;
  const run = (shared: string | undefined) =>
    checkApp({ role: "author", repo: REPO, env: { ...env, GITHUB_APPS_SHARED_REPOS: shared }, readFile: read, fetch: gh() });
  assert.deepEqual((await run(" o/second, o/third ")).problems, []);
  assert.match((await run("o/second")).problems.join(), /also installed on: o\/third/);
  assert.match((await run(undefined)).problems.join(), /also installed on: o\/second, o\/third/);
});

test("checkApp: a wildcard or malformed shared entry is a problem, not a pattern", async () => {
  for (const bad of ["*", "o/*", "second", "o/second;o/third"]) {
    const r = await checkApp({
      role: "author", repo: REPO, env: { ...env, GITHUB_APPS_SHARED_REPOS: bad }, readFile: read,
      fetch: fakeGitHub({ permissions: EXPECTED_PERMISSIONS.author, repos: [REPO, "o/second"] }).f,
    });
    assert.match(r.problems.join("\n"), /GITHUB_APPS_SHARED_REPOS: not an owner\/name/, bad);
    assert.match(r.problems.join("\n"), /also installed on: o\/second/, bad);
  }
});
