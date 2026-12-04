/**
 * End-to-end smoke tests for the Effect orchestrator loop, driving the real
 * entrypoint (src/main.ts) as a subprocess against fake `gh`/`docker`/`git`
 * binaries on PATH. No network, GitHub, Docker or Claude involved.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const TSX = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules", ".bin", "tsx");

// Startup mints a GitHub App token (#149); serve a fake GitHub API for it.
const { privateKey: APP_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
});
const keyDir = mkdtempSync(join(tmpdir(), "afk-appkey-"));
const KEY_PATH = join(keyDir, "app.pem");
writeFileSync(KEY_PATH, APP_KEY);
let installStatus = 200;
let tokenStatus = 201;
let shortLivedTokens = false;
const api = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url?.endsWith("/installation")) { res.statusCode = installStatus; res.end(JSON.stringify(installStatus === 200 ? { id: 5 } : { message: "Not Found" })); return; }
  if (req.url?.endsWith("/access_tokens")) {
    res.statusCode = tokenStatus;
    res.end(JSON.stringify(tokenStatus === 201
      ? { token: "ghs_faketoken", expires_at: new Date(Date.now() + (shortLivedTokens ? 60_000 : 3600_000)).toISOString() }
      : { message: "Bad credentials" }));
    return;
  }
  res.statusCode = 404; res.end("{}");
});
await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
const API_URL = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
after(() => { api.close(); rmSync(keyDir, { recursive: true, force: true }); });

/** A temp project: fake bins (logging every call), a git repo, and ready.json. */
function fixture(readyJson: string) {
  const root = mkdtempSync(join(tmpdir(), "afk-loop-"));
  const bin = join(root, "bin");
  const work = join(root, "work");
  mkdirSync(bin);
  mkdirSync(work);
  const calls = join(root, "calls.log");
  writeFileSync(join(root, "ready.json"), readyJson);
  const script = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script(
    "gh",
    `case "$*" in
  *"--label ready-for-agent"*) cat "${join(root, "ready.json")}" ;;
  *"issue list"*|*"pr list"*|*"dependencies/blocked_by"*) echo '[]' ;;
  *"issue view"*) echo '{"number":7,"title":"t","body":"b","labels":[]}' ;;
  *) echo ok ;;
esac`,
  );
  script("docker", "exit 0");
  script("git", "exit 0");
  execFileSync("git", ["init", "-q"], { cwd: work, env: { ...process.env } });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HEADROOM_MODE: "off",
    AGENTIC_PUSH_URL: "git@github.com:o/r.git",
    GITHUB_APP_ID: "4242",
    GITHUB_APP_PRIVATE_KEY_PATH: KEY_PATH,
    GITHUB_API_URL: API_URL,
  } as Record<string, string | undefined>;
  delete env.AGENTIC_IN_CONTAINER; // foreground mode
  return { root, work, calls, env };
}

test("main loop: nothing ready → logs 'done', sweeps, exits 0", async () => {
  const fx = fixture("[]");
  try {
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env: fx.env });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("close", (code) => resolve({ code, text }));
    });
    assert.equal(out.code, 0, out.text);
    assert.match(out.text, /nothing ready, nothing in flight — done/);
    const calls = readFileSync(fx.calls, "utf8");
    assert.match(calls, /gh label create agent:in-progress/, "lifecycle labels ensured at boot");
    assert.match(calls, /docker network inspect/, "sandbox network ensured");
    assert.equal((calls.match(/docker ps -a/g) ?? []).length, 2, "orphan sweep at startup and at shutdown");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop: a ready issue is claimed; a failed sandbox is re-queued; SIGTERM interrupts cleanly", async () => {
  const fx = fixture('[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":""}]');
  try {
    const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env: fx.env });
      let text = "";
      let killed = false;
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out:\n${text}`)); }, 45_000);
      const onData = (d: Buffer) => {
        text += d;
        if (!killed && /re-queuing for retry/.test(text)) {
          killed = true;
          child.kill("SIGTERM");
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, text }); });
    });
    assert.match(out.text, /#7 starting \(1\/1 slots in use\)/);
    assert.match(out.text, /#7 "t" claimed → sandbox/);
    assert.match(out.text, /#7 failed — re-queuing for retry \(1\/2\)/);
    assert.match(out.text, /SIGTERM received — interrupted/);
    assert.equal(out.code, 143, out.text);
    const calls = readFileSync(fx.calls, "utf8");
    assert.match(calls, /gh issue edit 7 --add-label agent:in-progress/);
    assert.match(calls, /gh issue edit 7 --remove-label ready-for-agent/);
    assert.match(calls, /git (-c \S+ )*-c core\.hooksPath=\/dev\/null (-c \S+ )*branch -D agent\/issue-7/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop: refuses to start when no GitHub App token can be minted (AC-17, no fallback)", async () => {
  const fx = fixture("[]");
  installStatus = 404;
  try {
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env: { ...fx.env, GH_TOKEN: "ghp_fallback_must_not_be_used", SSH_AUTH_SOCK: "/tmp/agent.sock" } });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("close", (code) => resolve({ code, text }));
    });
    assert.equal(out.code, 1, out.text);
    assert.match(out.text, /cannot get a GitHub App token/);
    assert.match(out.text, /installation/i);
    assert.ok(!out.text.includes("nothing ready"), "it must not run");
    assert.ok(!out.text.includes("ghp_fallback"), "the fallback token is never used or printed");
    const calls = readFileSync(fx.calls, "utf8");
    assert.ok(!/git .*push|ssh/.test(calls), "no push or ssh attempted");
  } finally {
    installStatus = 200;
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop: refuses to start without the GitHub App configured", async () => {
  const fx = fixture("[]");
  try {
    const env = { ...fx.env };
    delete env.GITHUB_APP_ID;
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("close", (code) => resolve({ code, text }));
    });
    assert.equal(out.code, 1, out.text);
    assert.match(out.text, /GITHUB_APP_ID/);
    assert.match(out.text, /docs\/github-token\.md/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop: a failed issue is retried in the same run even when the tick fires between inFlight-empty and label-restore (#229)", async () => {
  // This test reproduces the race where handleIssue removes the issue from
  // inFlight (via Effect.ensuring in processIssue) but hasn't yet re-added
  // ready-for-agent. A tick in that window would see empty inFlight + empty
  // ready → Stop → early exit without the retry (the bug).
  //
  // Mechanics: the gh script tracks label state in a file; "add-label
  // ready-for-agent" is artificially delayed (300 ms) to widen the race
  // window. AGENTIC_RECONCILE_INTERVAL_MS=100 makes ticks fire fast enough
  // to land inside that window. maxRetries=2 means 3 total attempts, after
  // which retries are exhausted and the loop exits cleanly.
  const fx = fixture('[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":""}]');
  const labelFile = join(fx.root, "has_ready_label");
  const readyJson = join(fx.root, "ready.json");
  // Issue starts with ready-for-agent.
  writeFileSync(labelFile, "1");
  // Rewrite gh to track the ready-for-agent label state dynamically.
  writeFileSync(
    join(fx.root, "bin", "gh"),
    `#!/bin/sh
echo "gh $*" >> "${fx.calls}"
case "$*" in
  *"issue edit"*"--remove-label ready-for-agent"*)
    rm -f "${labelFile}"; echo ok ;;
  *"issue edit"*"--add-label ready-for-agent"*)
    sleep 0.3
    echo 1 > "${labelFile}"
    echo ok ;;
  *"--label ready-for-agent"*)
    if [ -f "${labelFile}" ]; then cat "${readyJson}"; else echo '[]'; fi ;;
  *"issue list"*|*"pr list"*|*"dependencies/blocked_by"*) echo '[]' ;;
  *"issue view"*) echo '{"number":7,"title":"t","body":"b","labels":[]}' ;;
  *) echo ok ;;
esac`,
  );
  chmodSync(join(fx.root, "bin", "gh"), 0o755);
  const env = { ...fx.env, AGENTIC_RECONCILE_INTERVAL_MS: "100" };
  try {
    const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env });
      let text = "";
      const timer = setTimeout(
        () => { child.kill("SIGKILL"); reject(new Error(`timed out:\n${text}`)); },
        30_000,
      );
      child.stdout.on("data", (d: Buffer) => (text += d));
      child.stderr.on("data", (d: Buffer) => (text += d));
      child.on("close", (code: number | null) => { clearTimeout(timer); resolve({ code, text }); });
    });
    // All three attempts (1 initial + 2 retries) must run in the same process.
    assert.match(out.text, /#7 failed — re-queuing for retry \(1\/2\)/);
    assert.match(out.text, /#7 failed — re-queuing for retry \(2\/2\)/);
    assert.match(out.text, /retries exhausted/);
    assert.match(out.text, /nothing ready, nothing in flight — done/);
    assert.equal(out.code, 0, out.text);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop: a token failure after startup parks the issue (no retry used) and stops gracefully (AC-17)", async () => {
  const fx = fixture('[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":""}]');
  shortLivedTokens = true; // the startup token is already inside the refresh margin
  try {
    const out = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env: { ...fx.env, GH_TOKEN: "ghp_fallback_must_not_be_used" } });
      let text = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out:\n${text}`)); }, 45_000);
      const onData = (d: Buffer) => {
        text += d;
        // The startup mint succeeded; from now on GitHub rejects new tokens.
        if (/with a GitHub App token/.test(text)) tokenStatus = 401;
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, text }); });
    });
    assert.match(out.text, /#7 cannot get a GitHub App token/);
    assert.match(out.text, /Parking the issue and stopping/);
    assert.doesNotMatch(out.text, /re-queuing for retry/, "a token failure must not spend a retry");
    assert.doesNotMatch(out.text, /ghp_fallback/, "GH_TOKEN is never used or printed");
    assert.equal(out.code, 143, out.text); // graceful SIGTERM stop
    const calls = readFileSync(fx.calls, "utf8");
    assert.match(calls, /gh issue comment 7 --body <!-- agentic:token-mint-failed -->/);
    assert.match(calls, /gh issue edit 7 --add-label ready-for-human/);
    assert.match(calls, /gh issue edit 7 --remove-label agent:in-progress/);
    assert.doesNotMatch(calls, /git .*(fetch|push)/, "no network git without a token");
    assert.doesNotMatch(calls, /docker run/, "no sandbox was started");
  } finally {
    shortLivedTokens = false;
    tokenStatus = 201;
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("main loop with AGENTIC_PIPELINE=1: a marked PR with red CI and no rounds left is handed to a human", async () => {
  const fx = fixture("[]");
  const pr = {
    number: 40, headRefOid: "abc1234def", isCrossRepository: false, mergeable: "MERGEABLE", state: "OPEN",
    statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
    comments: ["<!-- agentic:pipeline -->", "<!-- agentic:fixup-round -->", "<!-- agentic:fixup-round -->"]
      .map((body) => ({ body, viewerDidAuthor: true })),
  };
  writeFileSync(join(fx.root, "pr.json"), JSON.stringify(pr));
  writeFileSync(join(fx.root, "open.json"), JSON.stringify([{ number: 40, headRefName: "agent/issue-7", isCrossRepository: false, mergeable: "MERGEABLE" }]));
  writeFileSync(
    join(fx.root, "bin", "gh"),
    `#!/bin/sh
echo "gh $*" >> "${fx.calls}"
case "$*" in
  *"pr list --state open"*) cat "${join(fx.root, "open.json")}" ;;
  *"pr view agent/issue-7"*) cat "${join(fx.root, "pr.json")}" ;;
  *"issue list"*|*"pr list"*|*"dependencies/blocked_by"*) echo '[]' ;;
  *"issue view"*) echo '{"number":7,"title":"t","body":"b","labels":[]}' ;;
  *) echo ok ;;
esac
`,
  );
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(TSX, [MAIN], { cwd: fx.work, env: { ...fx.env, AGENTIC_PIPELINE: "1", AGENTIC_RECONCILE_INTERVAL_MS: "200" } });
      let text = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out:\n${text}`)); }, 45_000);
      let killing = false;
      const onData = (d: Buffer) => {
        text += d;
        if (!killing && /parked for a human/.test(text)) {
          killing = true;
          // Give the step time to write its marker.
          setTimeout(() => child.kill("SIGTERM"), 1_500);
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("close", () => { clearTimeout(timer); resolve(text); });
    });
    assert.match(out, /pipeline on/);
    assert.match(out, /#7 CI failure on abc1234/);
    const calls = readFileSync(fx.calls, "utf8");
    assert.match(calls, /gh issue edit 7 --add-label ready-for-human/);
    assert.match(calls, /gh pr comment 40 --body <!-- agentic:pipeline-handled abc1234def -->/);
    assert.equal((calls.match(/--add-label ready-for-human/g) ?? []).length, 1, "handled once");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
