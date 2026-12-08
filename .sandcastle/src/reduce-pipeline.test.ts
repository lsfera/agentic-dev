/**
 * The M3 pipeline flow: implement → CI → review → bounded fix-up rounds.
 * Opt-in through `Policy.pipeline`; without it the reducer behaves as before.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, IN_PROGRESS_LABEL, IN_REVIEW_LABEL, type Pr, type State } from "./reduce.ts";

const pr: Pr = { issue: 7, ciStatus: "pending", merged: false };

const state = (over: Partial<State> = {}): State => ({
  issues: [],
  prs: [pr],
  inFlight: [],
  policy: { concurrency: { implement: 1, review: 1 }, mode: "afk", pipeline: true },
  ...over,
});

const hitl = state({ policy: { concurrency: { implement: 1, review: 1 }, mode: "hitl", pipeline: true } });

const types = (s: State, event: Parameters<typeof reduce>[1]) => reduce(s, event).map((a) => a.type);

test("a finished sandbox waits for CI before any review", () => {
  assert.deepEqual(reduce(state(), { type: "SandboxFinished", issue: 7, pr }), [
    { type: "RemoveLabel", issueId: 7, label: IN_PROGRESS_LABEL },
  ]);
});

test("without the pipeline flag a finished sandbox is reviewed straight away, as before", () => {
  const legacy = state({ policy: { concurrency: { implement: 1, review: 1 }, mode: "afk" } });
  assert.deepEqual(types(legacy, { type: "SandboxFinished", issue: 7, pr }), ["RemoveLabel", "Relabel", "StartReview"]);
});

test("green CI starts the review, with the durable label written first", () => {
  assert.deepEqual(reduce(state(), { type: "CiFinished", pr, status: "success" }), [
    { type: "Relabel", issueId: 7, label: IN_REVIEW_LABEL },
    { type: "StartReview", pr },
  ]);
});

test("red CI starts a fix-up carrying the failure details", () => {
  const [action, ...rest] = reduce(state(), { type: "CiFinished", pr, status: "failure", details: "test job: 2 failed" });
  assert.deepEqual(rest, []);
  assert.equal(action?.type, "StartFixup");
  assert.match(action?.type === "StartFixup" ? action.brief : "", /CI failed[\s\S]*2 failed/);
});

test("changes requested starts a fix-up instead of waiting", () => {
  const actions = reduce(state(), { type: "ReviewFinished", issue: 7, pr, verdict: "changes-requested", details: "missing a test" });
  assert.deepEqual(actions.map((a) => a.type), ["RemoveLabel", "StartFixup"]);
  const fixup = actions[1];
  assert.match(fixup?.type === "StartFixup" ? fixup.brief : "", /review requested changes[\s\S]*missing a test/);
});

test("a passing review still enables auto-merge", () => {
  assert.deepEqual(types(state(), { type: "ReviewFinished", issue: 7, pr, verdict: "pass" }), ["EnableAutoMerge", "RemoveLabel"]);
});

const failing = [
  { type: "CiFinished", pr, status: "failure" },
  { type: "FixupFailed", pr },
  { type: "ReviewFinished", issue: 7, pr, verdict: "changes-requested" },
] as const;

for (const event of failing) {
  test(`${event.type}: the second round (default limit 2) still runs, a third waits for a human`, () => {
    assert.ok(types(state({ fixupRounds: { 7: 1 } }), event).includes("StartFixup"));
    const spent = types(state({ fixupRounds: { 7: 2 } }), event);
    assert.ok(spent.includes("WaitForHuman"));
    assert.ok(!spent.includes("StartFixup"));
  });
}

test("maxFixupRounds 0 sends the first failure to a human", () => {
  const none = state({ policy: { concurrency: { implement: 1, review: 1 }, mode: "afk", pipeline: true, maxFixupRounds: 0 } });
  assert.deepEqual(types(none, { type: "CiFinished", pr, status: "failure" }), ["WaitForHuman"]);
});

test("another PR's rounds do not count", () => {
  assert.deepEqual(types(state({ fixupRounds: { 8: 2 } }), { type: "CiFinished", pr, status: "failure" }), ["StartFixup"]);
});

test("a finished fix-up goes back to waiting for CI", () => {
  assert.deepEqual(reduce(state(), { type: "FixupFinished", pr }), []);
});

test("hitl never starts a fix-up or an AI review", () => {
  assert.deepEqual(reduce(hitl, { type: "CiFinished", pr, status: "success" }), []);
  assert.deepEqual(types(hitl, { type: "CiFinished", pr, status: "failure" }), ["WaitForHuman"]);
  assert.deepEqual(types(hitl, { type: "FixupFailed", pr }), ["WaitForHuman"]);
});

test("pipeline events are ignored without the flag", () => {
  const legacy = state({ policy: { concurrency: { implement: 1, review: 1 }, mode: "afk" } });
  assert.deepEqual(reduce(legacy, { type: "CiFinished", pr, status: "success" }), []);
  assert.deepEqual(reduce(legacy, { type: "FixupFailed", pr }), []);
});
