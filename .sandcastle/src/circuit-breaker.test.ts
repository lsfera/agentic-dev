/**
 * Table tests for the pure circuit-breaker function.
 * No I/O: given main-branch status, returns Revert + Pause actions or none.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCircuitBreaker, revertBranchName, type MainBranchStatus } from "./circuit-breaker.ts";

const redFactory: MainBranchStatus = {
  ciStatus: "failure",
  latestSha: "abc1234def567",
  factoryIssueId: 42,
};

const table: Array<[string, MainBranchStatus, boolean, string[]]> = [
  [
    "factory failure + not paused → Revert + SetPaused",
    redFactory, false,
    ["OpenRevertPr", "SetPaused"],
  ],
  [
    "factory failure but already paused → no actions",
    redFactory, true,
    [],
  ],
  [
    "main green + factory commit → no actions",
    { ...redFactory, ciStatus: "success" }, false,
    [],
  ],
  [
    "main pending + factory commit → no actions",
    { ...redFactory, ciStatus: "pending" }, false,
    [],
  ],
  [
    "main none + factory commit → no actions",
    { ...redFactory, ciStatus: "none" }, false,
    [],
  ],
  [
    "main red but not a factory commit (factoryIssueId null) → no actions",
    { ciStatus: "failure", latestSha: "deadbeef0000", factoryIssueId: null }, false,
    [],
  ],
  [
    "main red + factory + already paused → no actions (idempotent)",
    redFactory, true,
    [],
  ],
];

for (const [name, status, paused, expectedTypes] of table) {
  test(name, () => {
    const actions = applyCircuitBreaker(status, paused);
    assert.deepEqual(
      actions.map((a) => a.type),
      expectedTypes,
      `expected [${expectedTypes.join(", ")}] got [${actions.map((a) => a.type).join(", ")}]`,
    );
  });
}

test("OpenRevertPr action carries the sha and issueId from status", () => {
  const actions = applyCircuitBreaker(redFactory, false);
  const revert = actions.find((a) => a.type === "OpenRevertPr");
  assert.ok(revert && revert.type === "OpenRevertPr");
  assert.equal(revert.sha, redFactory.latestSha);
  assert.equal(revert.issueId, redFactory.factoryIssueId);
});

test("revertBranchName produces agent/revert-<sha7>", () => {
  assert.equal(revertBranchName("abc1234def567"), "agent/revert-abc1234");
  assert.equal(revertBranchName("deadbeef"), "agent/revert-deadbee");
});

// --- revertAndPush: the clone must end on the base branch, whatever happens ---
import { Effect } from "effect";
import { revertAndPush } from "./circuit-breaker.ts";

/** A git double that records every call and fails the ones whose first words match `failing`. */
function fakeGit(failing: string[] = []) {
  const calls: string[] = [];
  const git = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    if (failing.some((f) => line.startsWith(f))) throw new Error(`git ${line} failed`);
    return "";
  };
  return { git, calls };
}

test("revertAndPush: a clean revert is committed and pushed, then the clone returns to base", async () => {
  const g = fakeGit();
  assert.equal(await Effect.runPromise(revertAndPush(g.git, "main", "abc1234def", 7)), "pushed");
  assert.deepEqual(g.calls.slice(0, 4).map((c) => c.split(" ").slice(0, 2).join(" ")), [
    "checkout -B", "revert --no-commit", "commit --no-verify", "push --force-with-lease",
  ]);
  assert.equal(g.calls.at(-1), "checkout -f main");
});

test("revertAndPush: a conflicting revert is reported, never committed, and cleaned up", async () => {
  const g = fakeGit(["revert --no-commit"]);
  assert.equal(await Effect.runPromise(revertAndPush(g.git, "main", "abc1234def", 7)), "conflict");
  assert.ok(!g.calls.some((c) => c.startsWith("commit") || c.startsWith("push")));
  assert.deepEqual(g.calls.slice(-2), ["revert --abort", "checkout -f main"]);
});

test("revertAndPush: a rejected push is reported and the clone still returns to base", async () => {
  const g = fakeGit(["push"]);
  assert.equal(await Effect.runPromise(revertAndPush(g.git, "main", "abc1234def", 7)), "push-failed");
  assert.equal(g.calls.at(-1), "checkout -f main");
});

test("revertAndPush: a failing checkout surfaces as an error and still tries to return to base", async () => {
  const g = fakeGit(["checkout -B"]);
  await assert.rejects(Effect.runPromise(revertAndPush(g.git, "main", "abc1234def", 7)));
  assert.equal(g.calls.at(-1), "checkout -f main");
});
