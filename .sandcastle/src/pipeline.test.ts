import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import {
  PIPELINE_MARKER, HUMAN_LABEL, ciVerdict, createPipeline, describeFailures, handledMarker,
  type CheckEntry, type PipelineDeps, type PrMergeFacts, type PrSnapshot, type ReviewResult, type FixupResult,
} from "./pipeline.ts";
import { fixupRoundComment } from "./fixup-rounds.ts";
import { IN_REVIEW_LABEL, type Policy } from "./reduce.ts";

const green: CheckEntry = { name: "ci", status: "COMPLETED", conclusion: "SUCCESS" };
const red: CheckEntry = { name: "test", status: "COMPLETED", conclusion: "FAILURE" };

test("ciVerdict: nothing reported or anything unfinished is pending", () => {
  assert.equal(ciVerdict([]), "pending");
  assert.equal(ciVerdict([red, { name: "slow", status: "IN_PROGRESS" }]), "pending");
  assert.equal(ciVerdict([{ name: "ext", state: "PENDING" }]), "pending");
  assert.equal(ciVerdict([{ name: "ext", state: "EXPECTED" }]), "pending");
});

test("ciVerdict: finished checks are red on any failure, otherwise green", () => {
  assert.equal(ciVerdict([green, { name: "s", status: "COMPLETED", conclusion: "SKIPPED" }, { name: "x", state: "SUCCESS" }]), "success");
  assert.equal(ciVerdict([green, red]), "failure");
  assert.equal(ciVerdict([{ name: "x", state: "ERROR" }]), "failure");
  assert.equal(ciVerdict([{ name: "c", status: "COMPLETED", conclusion: "CANCELLED" }]), "failure");
});

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  number: 40, headSha: "aaa", open: true, crossRepo: false, conflicting: false,
  checks: [green], ownComments: [PIPELINE_MARKER], issueLabels: [], ...over,
});

const pass: ReviewResult = { verdict: "pass", output: { verdict: "pass", summary: "ok", comments: [] }, conclusive: true };
const changes: ReviewResult = {
  verdict: "changes-requested", output: { verdict: "changes-requested", summary: "add a test", comments: [] }, conclusive: true,
};

function harness(opts: {
  snap?: () => PrSnapshot;
  review?: ReviewResult;
  /** Results handed out one per review, before falling back to `review`. */
  reviews?: ReviewResult[];
  fixups?: FixupResult[];
  syncedSha?: string;
  mergeFails?: boolean;
  facts?: Partial<PrMergeFacts> | "unreadable";
  dailyCap?: number;
  policy?: Partial<Policy>;
} = {}) {
  const log: string[] = [];
  const comments: string[] = [];
  const briefs: string[] = [];
  const fixups = [...(opts.fixups ?? [])];
  const queued = [...(opts.reviews ?? [])];
  const note = (entry: string) => Effect.sync(() => { log.push(entry); });
  const deps: PipelineDeps = {
    policy: { concurrency: { implement: 1, review: 1 }, mode: "afk", pipeline: true, ...opts.policy },
    snapshot: () => Effect.sync(opts.snap ?? (() => snapshot())),
    comment: (_pr, body) => Effect.sync(() => { comments.push(body); }),
    addLabel: (_n, label) => note(`add ${label}`),
    removeLabel: (_n, label) => note(`remove ${label}`),
    failureDetails: () => Effect.succeed("test job failed"),
    syncBranch: () => Effect.succeed(opts.syncedSha ?? "aaa"),
    review: () => note("review").pipe(Effect.map(() => queued.shift() ?? opts.review ?? pass)),
    postReview: (_n, output, sha) => note(output.verdict === "pass" ? `approve ${sha}` : "post review"),
    dailyCap: opts.dailyCap,
    mergeFacts: () =>
      opts.facts === "unreadable"
        ? Effect.fail(new Error("gh down"))
        : Effect.succeed({
            branchUpToDate: true, changedLines: 20, changedFiles: ["src/a.ts"], labels: [], autoMergesToday: 0,
            ...opts.facts,
          }),
    enableAutoMerge: (_n, sha) => (opts.mergeFails ? Effect.fail(new Error("no")) : note(`auto-merge ${sha}`)),
    fixup: (_n, brief) => Effect.sync(() => { briefs.push(brief); log.push("fixup"); return fixups.shift() ?? { result: "pushed" }; }),
  };
  const pipeline = createPipeline(deps);
  /** Two ticks: a settled CI result must be seen twice before it counts. */
  const tick = async () => {
    const work = await Effect.runPromise(pipeline.scan(7));
    if (work) await Effect.runPromise(pipeline.run(work));
    return work;
  };
  const settle = async () => { await tick(); return tick(); };
  return { pipeline, log, comments, briefs, tick, settle };
}

test("a settled result counts only once seen twice, so late-registering checks are not missed", async () => {
  const h = harness();
  assert.equal(await h.tick(), null);
  assert.deepEqual(h.log, []);
  assert.notEqual(await h.tick(), null);
});

test("green CI: review, then auto-merge pinned to the reviewed commit, then the commit is marked handled", async () => {
  const h = harness();
  await h.settle();
  assert.deepEqual(h.log, [`add ${IN_REVIEW_LABEL}`, "review", "approve aaa", "auto-merge aaa", `remove ${IN_REVIEW_LABEL}`]);
  assert.deepEqual(h.comments, [handledMarker("aaa")]);
  assert.equal(await h.tick(), null, "the same commit is not handled twice");
});

const ignored: ReadonlyArray<[string, Partial<PrSnapshot>]> = [
  ["a PR the pipeline did not open", { ownComments: [] }],
  ["a PR from a fork", { crossRepo: true }],
  ["a closed PR", { open: false }],
  ["a conflicting PR", { conflicting: true }],
  ["an issue already handed to a human", { issueLabels: [HUMAN_LABEL] }],
  ["a commit handled before a restart", { ownComments: [PIPELINE_MARKER, handledMarker("aaa")] }],
  ["pending CI", { checks: [] }],
];
for (const [name, over] of ignored) {
  test(`ignores ${name}`, async () => {
    const h = harness({ snap: () => snapshot(over) });
    assert.equal(await h.settle(), null);
    assert.deepEqual(h.log, []);
  });
}

test("red CI: records the round, runs a fix-up with the failure details", async () => {
  const h = harness({ snap: () => snapshot({ checks: [red] }) });
  await h.settle();
  assert.deepEqual(h.log, ["fixup"]);
  assert.match(h.briefs[0] ?? "", /CI failed[\s\S]*test job failed/);
  assert.deepEqual(h.comments, [fixupRoundComment(1, 2), handledMarker("aaa")]);
});

test("rounds recorded before a restart count, and a spent budget goes to a human", async () => {
  const h = harness({
    snap: () => snapshot({ checks: [red], ownComments: [PIPELINE_MARKER, fixupRoundComment(1, 2), fixupRoundComment(2, 2)] }),
  });
  await h.settle();
  assert.deepEqual(h.log, [`add ${HUMAN_LABEL}`]);
});

test("a failed fix-up uses the next round, then hands over", async () => {
  const failed: FixupResult = { result: "failed", reason: "no commits" };
  const h = harness({ snap: () => snapshot({ checks: [red] }), fixups: [failed, failed] });
  await h.settle();
  assert.deepEqual(h.log, ["fixup", "fixup", `add ${HUMAN_LABEL}`]);
  assert.deepEqual(h.comments, [fixupRoundComment(1, 2), fixupRoundComment(2, 2), handledMarker("aaa")]);
});

test("a fix-up blocked by the secret scan goes straight to a human", async () => {
  const h = harness({ snap: () => snapshot({ checks: [red] }), fixups: [{ result: "blocked" }] });
  await h.settle();
  assert.deepEqual(h.log, ["fixup", `add ${HUMAN_LABEL}`]);
});

test("a blocked fix-up names its own reason when it has one, not the secret scan", async () => {
  const lines: string[] = [];
  const log = mock.method(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  try {
    const h = harness({
      snap: () => snapshot({ checks: [red] }),
      fixups: [{ result: "blocked", reason: "the push was rejected: the App lacks the `workflows` permission" }],
    });
    await h.settle();
    assert.deepEqual(h.log, ["fixup", `add ${HUMAN_LABEL}`]);
  } finally {
    log.mock.restore();
  }
  const parked = lines.filter((l) => l.includes("parked for a human")).join("\n");
  assert.match(parked, /the App lacks the `workflows` permission/);
  assert.doesNotMatch(parked, /secret scan/);
});

test("changes requested: the review is posted and fed to a fix-up", async () => {
  const h = harness({ review: changes });
  await h.settle();
  assert.deepEqual(h.log, [`add ${IN_REVIEW_LABEL}`, "review", "post review", `remove ${IN_REVIEW_LABEL}`, "fixup"]);
  assert.match(h.briefs[0] ?? "", /review requested changes[\s\S]*add a test/);
});

test("a review without a usable result never starts a fix-up", async () => {
  const h = harness({ review: { verdict: "changes-requested", output: null, conclusive: false } });
  await h.settle();
  assert.deepEqual(h.log, [`add ${IN_REVIEW_LABEL}`, "review", `add ${HUMAN_LABEL}`, `remove ${IN_REVIEW_LABEL}`]);
});

test("a branch that moved is not reviewed or marked handled", async () => {
  const h = harness({ syncedSha: "bbb" });
  await h.settle();
  assert.deepEqual(h.log, [`add ${IN_REVIEW_LABEL}`, `remove ${IN_REVIEW_LABEL}`]);
  assert.deepEqual(h.comments, []);
});

test("auto-merge that cannot be enabled goes to a human", async () => {
  const h = harness({ mergeFails: true });
  await h.settle();
  assert.ok(h.log.includes(`add ${HUMAN_LABEL}`));
});

test("an unreadable PR is skipped, not fatal", async () => {
  const h = harness({ snap: () => { throw new Error("gh down"); } });
  assert.equal(await h.settle(), null);
});

test("hitl: red CI hands over, green CI does nothing", async () => {
  const redRun = harness({ snap: () => snapshot({ checks: [red] }), policy: { mode: "hitl" } });
  await redRun.settle();
  assert.deepEqual(redRun.log, [`add ${HUMAN_LABEL}`]);
  const greenRun = harness({ policy: { mode: "hitl" } });
  await greenRun.settle();
  assert.deepEqual(greenRun.log, []);
});

test("failure details name every failed check and quote the tail of job logs", async () => {
  const failed: CheckEntry[] = [
    { name: "test", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/22" },
    { name: "external", state: "FAILURE" },
  ];
  const asked: string[] = [];
  const text = await Effect.runPromise(
    describeFailures(failed, (job) => Effect.sync(() => { asked.push(job); return `${"x".repeat(9000)}assertion failed`; }), []),
  );
  assert.deepEqual(asked, ["22"]);
  assert.match(text, /- test[\s\S]*- external[\s\S]*assertion failed/);
  assert.ok(text.length < 5000);
});

test("failure details withhold a log containing a secret and survive an unreadable one", async () => {
  const failed: CheckEntry[] = [{ name: "test", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/22" }];
  const known = [{ name: "token", value: "s3cr3t-value-123456" }];
  const leaked = await Effect.runPromise(describeFailures(failed, () => Effect.succeed("boom s3cr3t-value-123456"), known));
  assert.doesNotMatch(leaked, /s3cr3t/);
  const unreadable = await Effect.runPromise(describeFailures(failed, () => Effect.fail(new Error("403")), known));
  assert.match(unreadable, /- test/);
});

const merged = (log: string[]) => log.some((l) => l.startsWith("auto-merge"));

test("a green, reviewed, small PR is auto-merged", async () => {
  const h = harness();
  await h.settle();
  assert.equal(merged(h.log), true);
});

for (const [name, facts, reason] of [
  ["a protected path", { changedFiles: ["src/a.ts", ".github/workflows/ci.yml"] }, "protected path: .github/workflows/ci.yml"],
  ["too many lines", { changedLines: 301 }, "301 changed lines"],
  ["a stale branch", { branchUpToDate: false }, "not up to date"],
  ["the daily cap", { autoMergesToday: 5 }, "daily cap reached"],
  ["a risk:high PR label", { labels: ["risk:high"] }, "risk:high"],
] as const) {
  test(`the merge policy hands the PR to a human on ${name}`, async () => {
    const h = harness({ facts });
    await h.settle();
    assert.equal(merged(h.log), false);
    assert.ok(h.log.includes(`add ${HUMAN_LABEL}`));
    assert.ok(h.comments.some((c) => c.includes("Not auto-merging") && c.includes(reason)), h.comments.join("\n"));
  });
}

test("a risk:high label on the issue also stops the merge", async () => {
  const h = harness({ snap: () => snapshot({ issueLabels: ["risk:high"] }) });
  await h.settle();
  assert.equal(merged(h.log), false);
  assert.ok(h.log.includes(`add ${HUMAN_LABEL}`));
});

test("a configured daily cap of 0 sends every PR to a human", async () => {
  const h = harness({ dailyCap: 0 });
  await h.settle();
  assert.equal(merged(h.log), false);
});

test("unreadable merge facts mean no auto-merge", async () => {
  const h = harness({ facts: "unreadable" });
  await h.settle();
  assert.equal(merged(h.log), false);
  assert.ok(h.log.includes(`add ${HUMAN_LABEL}`));
  assert.ok(h.comments.some((c) => c.includes("could not be read")));
});

// ─── Paused state in merge policy ────────────────────────────────────────────

function harnessWithPaused(paused: () => boolean) {
  const log: string[] = [];
  const comments: string[] = [];
  const deps: PipelineDeps = {
    policy: { concurrency: { implement: 1, review: 1 }, mode: "afk", pipeline: true },
    paused,
    snapshot: () => Effect.sync(() => snapshot()),
    comment: (_pr, body) => Effect.sync(() => { comments.push(body); }),
    addLabel: (_n, label) => Effect.sync(() => { log.push(`add ${label}`); }),
    removeLabel: (_n, label) => Effect.sync(() => { log.push(`remove ${label}`); }),
    failureDetails: () => Effect.succeed(""),
    syncBranch: () => Effect.succeed("aaa"),
    review: () => Effect.succeed({ verdict: "pass", output: { verdict: "pass", summary: "ok", comments: [] }, conclusive: true }),
    postReview: () => Effect.void,
    mergeFacts: () => Effect.succeed({ branchUpToDate: true, changedLines: 10, changedFiles: ["src/a.ts"], labels: [], autoMergesToday: 0 }),
    enableAutoMerge: (_n, sha) => Effect.sync(() => { log.push(`auto-merge ${sha}`); }),
    fixup: () => Effect.succeed({ result: "pushed" }),
  };
  const pipeline = createPipeline(deps);
  const tick = () => Effect.runPromise(pipeline.scan(7).pipe(
    Effect.flatMap((w) => w ? pipeline.run(w) : Effect.void),
  ));
  const settle = async () => { await tick(); await tick(); };
  return { log, comments, settle };
}

test("paused=true → merge policy blocks auto-merge even after a passing review", async () => {
  const h = harnessWithPaused(() => true);
  await h.settle();
  assert.ok(!h.log.some((e) => e.startsWith("auto-merge")), "must not auto-merge when paused");
  assert.ok(h.log.includes(`add ${HUMAN_LABEL}`), "must hand to human when paused");
  assert.ok(h.comments.some((c) => c.includes("paused")), "must comment that factory is paused");
});

test("paused=false → auto-merge proceeds normally", async () => {
  const h = harnessWithPaused(() => false);
  await h.settle();
  assert.ok(h.log.some((e) => e.startsWith("auto-merge")), "must auto-merge when not paused");
});

const limited: ReviewResult = { verdict: "changes-requested", output: null, conclusive: false, deferred: true };

test("a quota-limited review posts nothing, hands nothing over and leaves no handled marker", async () => {
  const h = harness({ reviews: [limited] });
  await h.settle();
  assert.ok(h.log.includes("review"));
  assert.ok(!h.log.includes("post review"), h.log.join(","));
  assert.ok(!h.log.includes(`add ${HUMAN_LABEL}`), h.log.join(","));
  assert.ok(!h.log.some((l) => l.startsWith("auto-merge")));
  assert.equal(h.comments.some((c) => c.includes("agentic:pipeline-handled")), false);
});

test("after a quota-limited review the next scan reviews the same commit again", async () => {
  const h = harness({ reviews: [limited] });
  await h.settle();
  assert.notEqual(await h.tick(), null, "the PR must come back to the pipeline");
  assert.equal(h.log.filter((l) => l === "review").length, 2);
  assert.ok(h.log.some((l) => l.startsWith("auto-merge")), h.log.join(","));
});

const deferredFixup: FixupResult = { result: "deferred", resetAt: null };

test("a quota-deferred fix-up: posts refund comment, no hand-over, no handled marker", async () => {
  const h = harness({ snap: () => snapshot({ checks: [red] }), fixups: [deferredFixup] });
  await h.settle();
  assert.ok(h.log.includes("fixup"), "fix-up was run");
  assert.ok(!h.log.includes(`add ${HUMAN_LABEL}`), "must not hand over to human");
  assert.ok(!h.comments.some((c) => c.includes("agentic:pipeline-handled")), "must not write handled marker");
  const { FIXUP_ROUND_REFUND_MARKER } = await import("./fixup-rounds.ts");
  assert.ok(h.comments.some((c) => c.includes(FIXUP_ROUND_REFUND_MARKER)), "must post refund comment");
});

test("a quota-deferred fix-up does not count against maxFixupRounds after restart", async () => {
  const { fixupRoundRefundComment } = await import("./fixup-rounds.ts");
  // Simulate restart: snapshot already has a round marker + refund (net = 0 rounds used)
  const h = harness({
    snap: () => snapshot({
      checks: [red],
      ownComments: [PIPELINE_MARKER, fixupRoundComment(1, 2), fixupRoundRefundComment()],
    }),
    fixups: [{ result: "pushed" }],
  });
  await h.settle();
  // Should run a fix-up (not go to human), because net rounds = 0
  assert.ok(h.log.includes("fixup"), "fix-up must run after a refunded round");
  assert.ok(!h.log.includes(`add ${HUMAN_LABEL}`), "must not hand over — budget not spent");
});

test("after requested changes and a fix-up, the passing review approves the new commit", async () => {
  let head = "aaa";
  const opts = { snap: () => snapshot({ headSha: head }), syncedSha: head, reviews: [changes] };
  const h = harness(opts);
  await h.settle();
  assert.ok(h.log.includes("post review") && !h.log.some((l) => l.startsWith("approve")), h.log.join(","));
  head = opts.syncedSha = "bbb";
  await h.settle();
  const approved = h.log.indexOf("approve bbb");
  assert.ok(approved >= 0 && approved < h.log.indexOf("auto-merge bbb"), h.log.join(","));
});

test("a passing review with no usable result approves nothing", async () => {
  const h = harness({ review: { ...pass, conclusive: false } });
  await h.settle();
  assert.ok(!h.log.some((l) => l.startsWith("approve")), h.log.join(","));
});
