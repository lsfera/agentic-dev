/**
 * IssueSource against a fake `gh` on PATH: verifies the Effect methods shape
 * gh output correctly and surface failures as typed GhError.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { IssueSource } from "./issue-source.ts";
import { GhError } from "./errors.ts";

let dir: string;
let origPath: string | undefined;

/** Install a fake `gh` that prints `stdout` (or exits 1 when `fail`). */
function fakeGh(stdout: string, fail = false) {
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\n${fail ? 'echo "boom" >&2; exit 1' : `cat <<'EOF'\n${stdout}\nEOF`}\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
}

/**
 * Install a fake `gh` that routes by matching all args as a fixed substring.
 * Routes are matched in order; unmatched calls fall back to `[]`.
 * Pass null output to make a matching call exit 1.
 */
function fakeGhRouted(routes: Record<string, string | null>) {
  const branches = Object.entries(routes).map(([pattern, output], i) => {
    const prefix = i === 0 ? "if" : "elif";
    const cond = `echo "$ARGS" | grep -qF '${pattern}'`;
    if (output === null) return `${prefix} ${cond}; then\n  echo "error" >&2; exit 1`;
    return `${prefix} ${cond}; then\n  printf '%s\\n' '${output}'`;
  });
  const script = ["#!/bin/sh", 'ARGS="$*"', ...branches, "else", "  printf '%s\\n' '[]'", "fi", ""].join("\n");
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
  origPath = process.env.PATH;
  process.env.PATH = `${dir}:${origPath}`;
});
after(() => {
  process.env.PATH = origPath;
  rmSync(dir, { recursive: true, force: true });
});

const run = <A>(eff: Effect.Effect<A, GhError>) => Effect.runPromise(eff);

test("listReady: maps gh JSON to reducer Issues with blockedBy parsed", async () => {
  fakeGhRouted({
    "issue list": '[{"number":5,"labels":[{"name":"ready-for-agent"}],"body":"Blocked by #2","subIssuesSummary":{"total":0}}]',
    "dependencies/blocked_by": "[]",
  });
  assert.deepEqual(await run(new IssueSource().listReady()), [
    { id: 5, labels: ["ready-for-agent"], blockedBy: [2] },
  ]);
});

test("listReady: blockedBy is de-duplicated union of body refs and native open blockers", async () => {
  fakeGhRouted({
    "issue list": '[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":"Blocked by #2","subIssuesSummary":{"total":0}}]',
    "dependencies/blocked_by": '[{"number":2,"state":"open"},{"number":4,"state":"open"}]',
  });
  const issues = await run(new IssueSource().listReady());
  assert.deepEqual(issues[0].blockedBy, [2, 4]);
});

test("listReady: closed native blocker with merged agent PR is included in blockedBy", async () => {
  fakeGhRouted({
    "issue list": '[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":"","subIssuesSummary":{"total":0}}]',
    "dependencies/blocked_by": '[{"number":3,"state":"closed"}]',
    "pr list": '[{"number":10,"isCrossRepository":false}]',
  });
  const issues = await run(new IssueSource().listReady());
  assert.deepEqual(issues[0].blockedBy, [3]);
});

test("listReady: closed native blocker without merged agent PR is dropped from blockedBy", async () => {
  fakeGhRouted({
    "issue list": '[{"number":7,"labels":[{"name":"ready-for-agent"}],"body":"","subIssuesSummary":{"total":0}}]',
    "dependencies/blocked_by": '[{"number":3,"state":"closed"}]',
    "pr list": "[]",
  });
  const issues = await run(new IssueSource().listReady());
  assert.deepEqual(issues[0].blockedBy, []);
});

test("listReady: parent spec (subIssuesSummary.total > 0) is excluded even when labelled ready-for-agent", async () => {
  fakeGhRouted({
    "issue list": '[{"number":8,"labels":[{"name":"ready-for-agent"}],"body":"","subIssuesSummary":{"total":3}}]',
  });
  assert.deepEqual(await run(new IssueSource().listReady()), []);
});

test("listReady: failed native blocker lookup surfaces as a typed GhError", async () => {
  fakeGhRouted({
    "issue list": '[{"number":5,"labels":[{"name":"ready-for-agent"}],"body":"","subIssuesSummary":{"total":0}}]',
    "dependencies/blocked_by": null,
  });
  const err = await Effect.runPromise(new IssueSource().listReady().pipe(Effect.flip));
  assert.ok(err instanceof GhError);
  assert.equal(err._tag, "GhError");
});

test("listOpenPrs: only agent/issue-N branches; CONFLICTING maps to 'conflicting'", async () => {
  fakeGh(
    '[{"number":1,"headRefName":"agent/issue-3","isCrossRepository":false,"mergeable":"CONFLICTING"},' +
      '{"number":2,"headRefName":"agent/issue-4","isCrossRepository":false,"mergeable":"MERGEABLE"},' +
      '{"number":3,"headRefName":"feature/x","isCrossRepository":false,"mergeable":"MERGEABLE"}]',
  );
  assert.deepEqual(await run(new IssueSource().listOpenPrs()), [
    { issue: 3, ciStatus: "conflicting", merged: false },
    { issue: 4, ciStatus: "pending", merged: false },
  ]);
});

test("listMergedPrs: maps merged agent branches to success", async () => {
  fakeGh('[{"number":9,"headRefName":"agent/issue-7","isCrossRepository":false}]');
  assert.deepEqual(await run(new IssueSource().listMergedPrs()), [
    { issue: 7, ciStatus: "success", merged: true },
  ]);
});

test("a failing gh call surfaces as a typed GhError carrying the op", async () => {
  fakeGh("", true);
  const err = await Effect.runPromise(new IssueSource().listAll().pipe(Effect.flip));
  assert.ok(err instanceof GhError);
  assert.equal(err._tag, "GhError");
  assert.equal(err.op, "listAll");
});

test("invalid JSON from gh is a GhError, not a thrown SyntaxError", async () => {
  fakeGh("{nope");
  const err = await Effect.runPromise(new IssueSource().listReady().pipe(Effect.flip));
  assert.equal(err._tag, "GhError");
});

/** Like real gh: `api` has no -R flag. Logs every call; `api` posts succeed. */
function fakeGhRejectingRepoFlagOnApi(log: string) {
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  "-R "*" api "*) echo "unknown shorthand flag: 'R' in -R" >&2; exit 1 ;;
  *"issue list"*) echo '[{"number":7,"labels":[],"body":""}]' ;;
  *"dependencies/blocked_by"*) echo '[{"number":3,"state":"open"}]' ;;
  *"pr view"*) echo '{"number":40,"headRefOid":"abc"}' ;;
  api*) cat >/dev/null; echo '{}' ;;
  *) echo '[]' ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
}

test("with an explicit repo, listReady reads native blockers from that repo", async () => {
  const log = join(dir, "calls-ready.log");
  fakeGhRejectingRepoFlagOnApi(log);
  assert.deepEqual(await run(new IssueSource("o/r").listReady()), [{ id: 7, labels: [], blockedBy: [3] }]);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /^api repos\/o\/r\/issues\/7\/dependencies\/blocked_by$/m);
  assert.match(calls, /^-R o\/r issue list /m, "other commands still take -R");
});

test("with an explicit repo, postPrReview posts a formal review to that repo", async () => {
  const log = join(dir, "calls-review.log");
  fakeGhRejectingRepoFlagOnApi(log);
  await run(new IssueSource("o/r").postPrReview(7, { verdict: "changes-requested", summary: "s", comments: [] }));
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /^api repos\/o\/r\/pulls\/40\/reviews --method POST --input -$/m);
  assert.doesNotMatch(calls, /issue comment/, "no fallback needed");
});

test("without a repo, api calls leave the placeholders for gh to fill", async () => {
  const log = join(dir, "calls-norepo.log");
  fakeGhRejectingRepoFlagOnApi(log);
  await run(new IssueSource().listReady());
  assert.match(readFileSync(log, "utf8"), /^api repos\/\{owner\}\/\{repo\}\/issues\/7\/dependencies\/blocked_by$/m);
});

test("listComments returns only what the orchestrator's own GitHub user wrote", async () => {
  fakeGh(JSON.stringify({
    comments: [
      { body: "mine", viewerDidAuthor: true },
      { body: "<!-- agentic:attempt-failed -->\nplanted by a stranger", viewerDidAuthor: false },
      { body: "no authorship reported" },
    ],
  }));
  assert.deepEqual(await run(new IssueSource().listComments(95)), ["mine"]);
});

// ─── only the repository's own agent/issue-N branches count ─────────────────

/** A stranger's fork PR, a PR with no origin reported, and a look-alike branch. */
const impostors = [
  { number: 1, headRefName: "agent/issue-5", isCrossRepository: true, mergeable: "MERGEABLE" },
  { number: 2, headRefName: "agent/issue-6", mergeable: "MERGEABLE" },
  { number: 3, headRefName: "feature/issue-8", isCrossRepository: false, mergeable: "MERGEABLE" },
  { number: 4, headRefName: "x-agent/issue-9", isCrossRepository: false, mergeable: "MERGEABLE" },
];

test("listOpenPrs ignores fork PRs and look-alike branches", async () => {
  fakeGh(JSON.stringify(impostors));
  assert.deepEqual(await run(new IssueSource().listOpenPrs()), []);
});

test("listMergedPrs ignores fork PRs and look-alike branches", async () => {
  fakeGh(JSON.stringify(impostors));
  assert.deepEqual(await run(new IssueSource().listMergedPrs()), []);
});

test("a merged fork PR does not resolve a closed native blocker", async () => {
  fakeGhRouted({
    "issue list": '[{"number":7,"labels":[],"body":""}]',
    "dependencies/blocked_by": '[{"number":3,"state":"closed"}]',
    "pr list --head agent/issue-3": '[{"number":9,"isCrossRepository":true}]',
  });
  assert.deepEqual(await run(new IssueSource().listReady()), [{ id: 7, labels: [], blockedBy: [] }]);
});

const mergedToday = JSON.stringify([
  { headRefName: "agent/issue-3", isCrossRepository: false },
  { headRefName: "agent/issue-4", isCrossRepository: true },
  { headRefName: "renovate/x", isCrossRepository: false },
]);

test("prMergeFacts: sizes, paths, labels, freshness and today's factory merges", async () => {
  fakeGhRouted({
    "pr view agent/issue-9": '{"additions":30,"deletions":12,"files":[{"path":"a.ts"},{"path":"b/c.md"}],"labels":[{"name":"risk:high"}]}',
    "compare/main...abc": "0",
    "pr list --state merged": mergedToday,
  });
  assert.deepEqual(await run(new IssueSource("o/r").prMergeFacts(9, "abc", "main")), {
    branchUpToDate: true,
    changedLines: 42,
    changedFiles: ["a.ts", "b/c.md"],
    labels: ["risk:high"],
    autoMergesToday: 1,
  });
});

test("prMergeFacts: a branch behind its base is not up to date", async () => {
  fakeGhRouted({
    "pr view agent/issue-9": '{"additions":1,"deletions":0,"files":[{"path":"a.ts"}],"labels":[]}',
    "compare/main...abc": "3",
    "pr list --state merged": "[]",
  });
  assert.equal((await run(new IssueSource("o/r").prMergeFacts(9, "abc", "main"))).branchUpToDate, false);
});

test("prMergeFacts: a failing gh call is a GhError, never a guess", async () => {
  fakeGhRouted({ "pr view agent/issue-9": null });
  await assert.rejects(run(new IssueSource("o/r").prMergeFacts(9, "abc", "main")));
});

test("isPaused: true only while an open agent:paused issue exists", async () => {
  fakeGhRouted({ "issue list --state open --label agent:paused": '[{"number":5,"labels":[{"name":"agent:paused"}]}]' });
  assert.equal(await run(new IssueSource("o/r").isPaused()), true);
  // An issue that does not carry the label does not pause, whatever the filter returned.
  fakeGhRouted({ "issue list --state open --label agent:paused": '[{"number":5,"labels":[]}]' });
  assert.equal(await run(new IssueSource("o/r").isPaused()), false);
  fakeGhRouted({ "issue list --state open --label agent:paused": "[]" });
  assert.equal(await run(new IssueSource("o/r").isPaused()), false);
});

test("createPauseIssue: reads the number from the URL gh prints and labels the issue", async () => {
  writeFileSync(join(dir, "args.txt"), "");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho "$*" > "${join(dir, "args.txt")}"\necho https://github.com/o/r/issues/321\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  assert.equal(await run(new IssueSource("o/r").createPauseIssue("abc1234def", 9)), 321);
  const args = readFileSync(join(dir, "args.txt"), "utf8");
  assert.match(args, /issue create/);
  assert.match(args, /--label agent:paused/);
  assert.doesNotMatch(args, /--json/);
});

test("createPauseIssue: output without an issue URL is a GhError", async () => {
  fakeGh("created, probably");
  await assert.rejects(run(new IssueSource("o/r").createPauseIssue("abc1234def", 9)));
});

test("getMainBranchStatus: red check on a factory merge commit", async () => {
  fakeGhRouted({
    "repos/o/r/branches/main": '{"commit":{"sha":"abc1234def"}}',
    "commits/abc1234def/check-runs": '{"check_runs":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}]}',
    "commits/abc1234def/pulls": '[{"merged_at":"2026-12-06T10:00:00Z","head":{"ref":"agent/issue-12"}}]',
  });
  assert.deepEqual(await run(new IssueSource("o/r").getMainBranchStatus("main")), {
    ciStatus: "failure", latestSha: "abc1234def", factoryIssueId: 12,
  });
});

test("getMainBranchStatus: a human's commit is not a factory commit", async () => {
  fakeGhRouted({
    "repos/o/r/branches/main": '{"commit":{"sha":"abc1234def"}}',
    "commits/abc1234def/check-runs": '{"check_runs":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}]}',
    "commits/abc1234def/pulls": '[{"merged_at":"2026-12-06T10:00:00Z","head":{"ref":"feature/x"}}]',
  });
  const s = await run(new IssueSource("o/r").getMainBranchStatus("main"));
  assert.equal(s.factoryIssueId, null);
  assert.equal(s.ciStatus, "success");
});

// ─── postPrReview with reviewer App token (#289) ─────────────────────────────

/** Fake fetch for reviewer-token tests. */
function fakeFetch(responses: Array<{ ok: boolean; status: number }>) {
  const calls: { url: string; method?: string; headers?: Record<string, string>; body?: string }[] = [];
  let i = 0;
  const f = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    calls.push({ url, ...init });
    const res = responses[i++] ?? { ok: false, status: 500 };
    return { ok: res.ok, status: res.status, json: async () => ({}) };
  };
  return { f, calls };
}

/** Install fake gh that returns PR info (head abc123) and records PR comments. */
function fakeGhForReviewerToken(commentLog: string) {
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$*" in
  *"pr view"*) echo '{"number":40,"headRefOid":"abc123"}' ;;
  *"pr comment 40 "*) echo "commented" >> '${commentLog}'; echo '{}' ;;
  *) echo '{}' ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
}

test("postPrReview with reviewer token: REQUEST_CHANGES for changes-requested verdict", async () => {
  const ff = fakeFetch([{ ok: true, status: 200 }]);
  const commentLog = join(dir, "reviewer-token-rfc.log");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", {
    fetch: ff.f,
    reviewerTokenProvider: { get: async () => "ghs_reviewer_token" },
    fetchApiRepo: "o/r",
  });
  await run(src.postPrReview(7, { verdict: "changes-requested", summary: "needs work", comments: [] }));
  assert.equal(ff.calls.length, 1, "one fetch call for inline review");
  assert.match(ff.calls[0].url, /repos\/o\/r\/pulls\/40\/reviews/);
  assert.equal(ff.calls[0].headers?.authorization, "Bearer ghs_reviewer_token");
  const body = JSON.parse(ff.calls[0].body ?? "{}");
  assert.equal(body.event, "REQUEST_CHANGES");
  assert.equal(body.body, "needs work");
});

test("postPrReview with reviewer token: APPROVE for pass verdict", async () => {
  const ff = fakeFetch([{ ok: true, status: 200 }]);
  const commentLog = join(dir, "reviewer-token-approve.log");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", {
    fetch: ff.f,
    reviewerTokenProvider: { get: async () => "ghs_reviewer_token" },
    fetchApiRepo: "o/r",
  });
  await run(src.postPrReview(7, { verdict: "pass", summary: "looks good", comments: [] }, "abc123"));
  assert.equal(ff.calls.length, 1);
  const body = JSON.parse(ff.calls[0].body ?? "{}");
  assert.equal(body.event, "APPROVE");
  assert.equal(body.commit_id, "abc123");
  assert.equal(body.body, "looks good");
});

test("postPrReview with reviewer token: retries body-only when inline fails (non-200)", async () => {
  const ff = fakeFetch([{ ok: false, status: 422 }, { ok: true, status: 200 }]);
  const commentLog = join(dir, "reviewer-token-retry.log");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", {
    fetch: ff.f,
    reviewerTokenProvider: { get: async () => "ghs_reviewer_token" },
    fetchApiRepo: "o/r",
  });
  await run(src.postPrReview(7, { verdict: "changes-requested", summary: "s", comments: [{ path: "a.ts", line: 1, body: "fix" }] }));
  assert.equal(ff.calls.length, 2, "retried without inline comments");
  const b1 = JSON.parse(ff.calls[0].body ?? "{}");
  assert.ok(b1.comments.length > 0, "first attempt includes inline comments");
  const b2 = JSON.parse(ff.calls[1].body ?? "{}");
  assert.deepEqual(b2.comments, [], "retry has no inline comments");
});

test("postPrReview with reviewer token: falls back to plain comment when all fetch attempts fail", async () => {
  const ff = fakeFetch([{ ok: false, status: 500 }, { ok: false, status: 500 }]);
  const commentLog = join(dir, "reviewer-token-fallback.log");
  writeFileSync(commentLog, "");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", {
    fetch: ff.f,
    reviewerTokenProvider: { get: async () => "ghs_reviewer_token" },
    fetchApiRepo: "o/r",
  });
  await run(src.postPrReview(7, { verdict: "changes-requested", summary: "s", comments: [] }));
  assert.equal(ff.calls.length, 2, "tried inline and body-only");
  assert.match(readFileSync(commentLog, "utf8"), /commented/, "fell back to a plain PR comment");
});

test("postPrReview with reviewer token: falls back to plain comment when token mint fails", async () => {
  const ff = fakeFetch([]);
  const commentLog = join(dir, "reviewer-token-mintfail.log");
  writeFileSync(commentLog, "");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", {
    fetch: ff.f,
    reviewerTokenProvider: { get: async () => { throw new Error("token mint failed"); } },
    fetchApiRepo: "o/r",
  });
  await run(src.postPrReview(7, { verdict: "changes-requested", summary: "s", comments: [] }));
  assert.equal(ff.calls.length, 0, "no fetch attempt when token mint fails");
  assert.match(readFileSync(commentLog, "utf8"), /commented/, "fell back to a plain PR comment");
});

test("postPrReview: nothing is approved when the PR moved on or the reviewed commit is unknown", async () => {
  const ff = fakeFetch([{ ok: true, status: 200 }]);
  const commentLog = join(dir, "reviewer-token-moved.log");
  writeFileSync(commentLog, "");
  fakeGhForReviewerToken(commentLog);
  const src = new IssueSource("o/r", { fetch: ff.f, reviewerTokenProvider: { get: async () => "ghs_reviewer_token" } });
  await run(src.postPrReview(7, { verdict: "pass", summary: "s", comments: [] }, "older-sha"));
  await run(src.postPrReview(7, { verdict: "pass", summary: "s", comments: [] }));
  assert.equal(ff.calls.length, 0);
  assert.equal(readFileSync(commentLog, "utf8"), "");
});

test("postPrReview: without the reviewer App a passing review posts nothing", async () => {
  const commentLog = join(dir, "no-reviewer-pass.log");
  writeFileSync(commentLog, "");
  fakeGhForReviewerToken(commentLog);
  await run(new IssueSource("o/r").postPrReview(7, { verdict: "pass", summary: "s", comments: [] }, "abc123"));
  assert.equal(readFileSync(commentLog, "utf8"), "");
});

test("postPrReview: requested changes are pinned to the reviewed commit", async () => {
  const ff = fakeFetch([{ ok: true, status: 200 }]);
  fakeGhForReviewerToken(join(dir, "reviewer-token-pin.log"));
  const src = new IssueSource("o/r", { fetch: ff.f, reviewerTokenProvider: { get: async () => "ghs_reviewer_token" } });
  await run(src.postPrReview(7, { verdict: "changes-requested", summary: "s", comments: [] }, "older-sha"));
  assert.equal(JSON.parse(ff.calls[0].body ?? "{}").commit_id, "older-sha");
});
