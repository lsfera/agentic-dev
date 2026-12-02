/** github-app (#149): author-App installation tokens for the orchestrator's git. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import {
  TOKEN_FAILED_MARKER,
  TokenMintError,
  createAppJwt,
  createInstallationTokenProvider,
  gitAuthEnv,
  parseAppConfig,
  repoFromUrl,
  toHttpsUrl,
  tokenFailedComment,
} from "./github-app.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const b64urlJson = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

test("createAppJwt: RS256, iss = app id, short-lived, signature verifies", () => {
  const now = 1_800_000_000;
  const jwt = createAppJwt("12345", privateKey, now);
  const [h, p, sig] = jwt.split(".");
  assert.deepEqual(b64urlJson(h), { alg: "RS256", typ: "JWT" });
  const claims = b64urlJson(p);
  assert.equal(claims.iss, "12345");
  assert.ok(claims.iat <= now && claims.iat >= now - 120, "iat is backdated for clock skew");
  assert.ok(claims.exp > now && claims.exp - now <= 600, "exp within GitHub's 10 minute maximum");
  const v = createVerify("RSA-SHA256").update(`${h}.${p}`);
  assert.ok(v.verify(createPublicKey(publicKey), Buffer.from(sig, "base64url")), "signature verifies with the public key");
});

test("repoFromUrl / toHttpsUrl handle scp-style, ssh and https GitHub URLs", () => {
  assert.equal(repoFromUrl("git@github.com:o/r.git"), "o/r");
  assert.equal(repoFromUrl("ssh://git@github.com/o/r.git"), "o/r");
  assert.equal(repoFromUrl("https://github.com/o/r"), "o/r");
  assert.equal(repoFromUrl("https://x:tok@github.com/o/r.git"), "o/r");
  assert.equal(repoFromUrl("git@gitlab.com:o/r.git"), undefined);
  assert.equal(toHttpsUrl("git@github.com:o/r.git"), "https://github.com/o/r.git");
  assert.equal(toHttpsUrl("ssh://git@github.com/o/r.git"), "https://github.com/o/r.git");
  assert.equal(toHttpsUrl("https://github.com/o/r"), "https://github.com/o/r.git");
  assert.throws(() => toHttpsUrl("git@gitlab.com:o/r.git"), /GitHub/);
});

test("parseAppConfig: needs an app id and a readable key; names what is missing", async () => {
  const read = async (p: string) => (p === "/k.pem" ? privateKey : Promise.reject(new Error("ENOENT")));
  const ok = await parseAppConfig({ GITHUB_APP_ID: "9", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" }, "o/r", read);
  assert.deepEqual(ok, { ok: true, config: { appId: "9", privateKey, repo: "o/r" } });

  const noId = await parseAppConfig({ GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" }, "o/r", read);
  assert.equal(noId.ok, false);
  if (!noId.ok) assert.match(noId.error, /GITHUB_APP_ID/);

  const noKey = await parseAppConfig({ GITHUB_APP_ID: "9" }, "o/r", read);
  assert.equal(noKey.ok, false);
  if (!noKey.ok) assert.match(noKey.error, /GITHUB_APP_PRIVATE_KEY_PATH/);

  const unreadable = await parseAppConfig({ GITHUB_APP_ID: "9", GITHUB_APP_PRIVATE_KEY_PATH: "/missing.pem" }, "o/r", read);
  assert.equal(unreadable.ok, false);
  if (!unreadable.ok) assert.match(unreadable.error, /\/missing\.pem/);

  const notPem = await parseAppConfig({ GITHUB_APP_ID: "9", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem" }, "o/r", async () => "garbage");
  assert.equal(notPem.ok, false);
  if (!notPem.ok) assert.match(notPem.error, /PEM/);
});

// ─── token provider against a fake GitHub API ───────────────────────────────

interface Call { method: string; url: string; auth: string; body?: unknown }
const fakeGitHub = (opts: { tokens?: string[]; expiresInSec?: number; clock: { t: number }; failInstall?: number; failToken?: number } = { clock: { t: 0 } }) => {
  const calls: Call[] = [];
  let minted = 0;
  const f = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const call: Call = { method: init?.method ?? "GET", url, auth: init?.headers?.authorization ?? "", body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const reply = (status: number, json: unknown) => ({ ok: status < 300, status, json: async () => json, text: async () => JSON.stringify(json) });
    if (url.endsWith("/repos/o/r/installation")) return opts.failInstall ? reply(opts.failInstall, { message: "Not Found" }) : reply(200, { id: 777 });
    if (url.endsWith("/app/installations/777/access_tokens")) {
      if (opts.failToken) return reply(opts.failToken, { message: "Bad credentials" });
      const token = (opts.tokens ?? ["ghs_tok1", "ghs_tok2", "ghs_tok3"])[minted++];
      return reply(201, { token, expires_at: new Date((opts.clock.t + (opts.expiresInSec ?? 3600)) * 1000).toISOString() });
    }
    return reply(404, {});
  };
  return { f, calls };
};

const cfg = { appId: "9", privateKey, repo: "o/r" };

test("provider: JWT-authenticated installation lookup, then a token scoped to this repo", async () => {
  const clock = { t: 1_800_000_000 };
  const gh = fakeGitHub({ clock });
  const p = createInstallationTokenProvider({ config: cfg, fetch: gh.f, now: () => clock.t });
  assert.equal(await p.get(), "ghs_tok1");
  assert.equal(gh.calls.length, 2);
  assert.equal(gh.calls[0].method, "GET");
  assert.match(gh.calls[0].auth, /^Bearer ey/, "the lookup uses the App JWT");
  assert.equal(gh.calls[1].method, "POST");
  assert.deepEqual(gh.calls[1].body, { repositories: ["r"] }, "the token is limited to this one repository");
});

test("provider: caches the token, then refreshes before the 1-hour expiry (AC-16)", async () => {
  const clock = { t: 1_800_000_000 };
  const gh = fakeGitHub({ clock });
  const p = createInstallationTokenProvider({ config: cfg, fetch: gh.f, now: () => clock.t });
  assert.equal(await p.get(), "ghs_tok1");
  clock.t += 30 * 60;                       // 30 min: still fresh
  assert.equal(await p.get(), "ghs_tok1");
  assert.equal(gh.calls.filter((c) => c.method === "POST").length, 1);
  clock.t += 26 * 60;                       // 56 min: inside the 5-minute refresh margin
  assert.equal(await p.get(), "ghs_tok2");
  clock.t += 61 * 60;                       // past the second token's expiry
  assert.equal(await p.get(), "ghs_tok3");
  assert.equal(gh.calls.filter((c) => c.url.endsWith("/installation")).length, 1, "the installation id is looked up once");
});

test("provider: concurrent callers share one mint", async () => {
  const clock = { t: 1_800_000_000 };
  const gh = fakeGitHub({ clock });
  const p = createInstallationTokenProvider({ config: cfg, fetch: gh.f, now: () => clock.t });
  const all = await Promise.all([p.get(), p.get(), p.get()]);
  assert.deepEqual(all, ["ghs_tok1", "ghs_tok1", "ghs_tok1"]);
  assert.equal(gh.calls.filter((c) => c.method === "POST").length, 1);
});

test("provider: failures (App uninstalled, bad key, GitHub down) are TokenMintError, with no secrets in the message (AC-17)", async () => {
  const clock = { t: 1_800_000_000 };
  for (const [opts, re] of [
    [{ failInstall: 404 }, /installation.*404/i],
    [{ failToken: 401 }, /access token.*401/i],
  ] as const) {
    const p = createInstallationTokenProvider({ config: cfg, fetch: fakeGitHub({ clock, ...opts }).f, now: () => clock.t });
    await assert.rejects(p.get(), (e: unknown) => {
      assert.ok(e instanceof TokenMintError);
      assert.match((e as Error).message, re);
      assert.ok(!(e as Error).message.includes("PRIVATE KEY"));
      return true;
    });
  }
  const down = createInstallationTokenProvider({ config: cfg, fetch: async () => { throw new Error("ECONNREFUSED"); }, now: () => clock.t });
  await assert.rejects(down.get(), (e: unknown) => e instanceof TokenMintError && /ECONNREFUSED/.test((e as Error).message));
  const badKey = createInstallationTokenProvider({ config: { ...cfg, privateKey: "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----" }, fetch: fakeGitHub({ clock }).f, now: () => clock.t });
  await assert.rejects(badKey.get(), (e: unknown) => e instanceof TokenMintError && /private key/i.test((e as Error).message));
});

test("provider: a failed mint is not cached; the next call retries", async () => {
  const clock = { t: 1_800_000_000 };
  let fail = true;
  const gh = fakeGitHub({ clock });
  const flaky = async (url: string, init?: Parameters<typeof gh.f>[1]) => (fail ? (() => { throw new Error("blip"); })() : gh.f(url, init));
  const p = createInstallationTokenProvider({ config: cfg, fetch: flaky, now: () => clock.t });
  await assert.rejects(p.get(), TokenMintError);
  fail = false;
  assert.equal(await p.get(), "ghs_tok1");
});

test("gitAuthEnv puts the token in a git config env var scoped to github.com, never in args", () => {
  const env = gitAuthEnv("ghs_secret");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, "AUTHORIZATION: basic " + Buffer.from("x-access-token:ghs_secret").toString("base64"));
});

test("tokenFailedComment carries the marker and the reason, never a key", () => {
  const body = tokenFailedComment("could not get the installation (404)", "agent/issue-7");
  assert.ok(body.includes(TOKEN_FAILED_MARKER));
  assert.match(body, /installation \(404\)/);
  assert.match(body, /agent\/issue-7/);
  assert.ok(!/PRIVATE KEY/.test(body));
});
