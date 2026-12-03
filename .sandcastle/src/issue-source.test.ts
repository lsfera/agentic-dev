/**
 * IssueSource against a fake `gh` on PATH: verifies the Effect methods shape
 * gh output correctly and surface failures as typed GhError.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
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
    "pr list": '[{"number":10}]',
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
    '[{"number":1,"headRefName":"agent/issue-3","mergeable":"CONFLICTING"},' +
      '{"number":2,"headRefName":"agent/issue-4","mergeable":"MERGEABLE"},' +
      '{"number":3,"headRefName":"feature/x","mergeable":"MERGEABLE"}]',
  );
  assert.deepEqual(await run(new IssueSource().listOpenPrs()), [
    { issue: 3, ciStatus: "conflicting", merged: false },
    { issue: 4, ciStatus: "pending", merged: false },
  ]);
});

test("listMergedPrs: maps merged agent branches to success", async () => {
  fakeGh('[{"number":9,"headRefName":"agent/issue-7"}]');
  assert.deepEqual(await run(new IssueSource().listMergedPrs()), [
    { issue: 7, ciStatus: "success", merged: true },
  ]);
});

test("findIssueByLabel: none → null; several → lowest number", async () => {
  fakeGh("[]");
  assert.equal(await run(new IssueSource().findIssueByLabel("x")), null);
  fakeGh('[{"number":9},{"number":4},{"number":6}]');
  assert.deepEqual(await run(new IssueSource().findIssueByLabel("x")), { number: 4 });
});

test("createIssue: parses the issue number from the URL gh prints", async () => {
  fakeGh("https://github.com/o/r/issues/42");
  assert.equal(await run(new IssueSource().createIssue({ title: "t", body: "b", labels: ["l"] })), 42);
});

test("createIssue: unparseable gh output → GhError", async () => {
  fakeGh("not a url");
  const err = await Effect.runPromise(
    new IssueSource().createIssue({ title: "t", body: "b", labels: [] }).pipe(Effect.flip),
  );
  assert.ok(err instanceof GhError);
  assert.equal(err.op, "createIssue");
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
