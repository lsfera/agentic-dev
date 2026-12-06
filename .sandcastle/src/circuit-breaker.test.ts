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
