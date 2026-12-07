/**
 * Unit tests for the quota classifier (quota.ts).
 * No I/O, no network — pure function + injected `now`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyQuota, DEFAULT_QUOTA_DEFER_MS } from "./quota.ts";

// Reference "now": 2026-12-06T14:00:00Z (Sunday afternoon UTC, December = UTC+1 for Rome)
const NOW = new Date("2026-12-06T14:00:00.000Z");

test("classifyQuota: false for a regular error", () => {
  assert.deepEqual(classifyQuota("claude-code exited with code 1: some error", NOW), { limited: false });
});

test("classifyQuota: false for a network-disconnect error (isTransientAgentError fixture)", () => {
  assert.deepEqual(classifyQuota("API Error: Server disconnected", NOW), { limited: false });
});

// Fixture from sandbox-runner.test.ts — classifyQuota must return limited:true for this.
test("classifyQuota: true for the real session-limit message from the issue", () => {
  const result = classifyQuota("You've hit your session limit · resets 12:20pm (UTC)", NOW);
  assert.equal(result.limited, true);
});

test("classifyQuota: session-limit — reset today is in the future (UTC)", () => {
  // NOW is 14:00 UTC; reset is 16:00 UTC (future today)
  const result = classifyQuota("You've hit your session limit · resets 4:00pm (UTC)", NOW);
  assert.equal(result.limited, true);
  assert.ok(result.resetAt instanceof Date, "resetAt should be a Date");
  assert.equal(result.resetAt!.toISOString(), "2026-12-06T16:00:00.000Z");
});

test("classifyQuota: session-limit — reset today is in the past → next occurrence is tomorrow (UTC)", () => {
  // NOW is 14:00 UTC; reset is 12:20 UTC (already past today) → tomorrow
  const result = classifyQuota("You've hit your session limit · resets 12:20pm (UTC)", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt!.toISOString(), "2026-12-07T12:20:00.000Z");
});

test("classifyQuota: weekly limit is classified as limited", () => {
  const result = classifyQuota("You've hit your weekly limit · resets 9:00am (UTC)", NOW);
  assert.equal(result.limited, true);
  assert.ok(result.resetAt instanceof Date);
});

test("classifyQuota: Europe/Rome timezone resolved correctly (CET = UTC+1 in December)", () => {
  // Europe/Rome is UTC+1 in December.
  // "resets 3:00pm (Europe/Rome)" = 15:00 CET = 14:00 UTC.
  // NOW is 14:00 UTC — that's exactly the boundary; candidate > NOW is false,
  // so the next occurrence is tomorrow: 2026-12-07T14:00:00Z.
  const result = classifyQuota("You've hit your session limit · resets 3:00pm (Europe/Rome)", NOW);
  assert.equal(result.limited, true);
  assert.ok(result.resetAt instanceof Date, "resetAt must be a Date");
  // 15:00 CET tomorrow = 14:00 UTC 2026-12-07
  assert.equal(result.resetAt!.toISOString(), "2026-12-07T14:00:00.000Z");
});

test("classifyQuota: Europe/Rome timezone — reset is later today", () => {
  // "resets 4:00pm (Europe/Rome)" = 16:00 CET = 15:00 UTC; NOW is 14:00 UTC → still future
  const result = classifyQuota("You've hit your session limit · resets 4:00pm (Europe/Rome)", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt!.toISOString(), "2026-12-06T15:00:00.000Z");
});

test("classifyQuota: limited=true with resetAt=null when timezone is unknown", () => {
  const result = classifyQuota("You've hit your session limit · resets 12:20pm (NotAZone/Fake)", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt, null);
});

test("classifyQuota: limited=true with resetAt=null when no reset time in message", () => {
  const result = classifyQuota("You've hit your session limit", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt, null);
});

test("DEFAULT_QUOTA_DEFER_MS is 30 minutes", () => {
  assert.equal(DEFAULT_QUOTA_DEFER_MS, 30 * 60_000);
});

test("classifyQuota: case-insensitive match on 'Session Limit'", () => {
  assert.equal(classifyQuota("You've hit your Session Limit · resets 1:00pm (UTC)", NOW).limited, true);
});

test("classifyQuota: 12am is midnight (00:00 UTC), past today → tomorrow", () => {
  // NOW is 14:00 UTC; 12am UTC = 00:00 UTC is past today → tomorrow
  const result = classifyQuota("You've hit your session limit · resets 12:00am (UTC)", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt!.toISOString(), "2026-12-07T00:00:00.000Z");
});

test("classifyQuota: 12pm is noon (12:00 UTC), past today → tomorrow", () => {
  // NOW is 14:00 UTC; 12pm UTC = 12:00 UTC is past today → tomorrow
  const result = classifyQuota("You've hit your session limit · resets 12:00pm (UTC)", NOW);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt!.toISOString(), "2026-12-07T12:00:00.000Z");
});

test("classifyQuota: false for empty string", () => {
  assert.deepEqual(classifyQuota("", NOW), { limited: false });
});

test("classifyQuota: AFk-run sample from the issue (14:06 UTC, limit resets 16:00 UTC)", () => {
  // Real sample: /afk ended at 14:06 UTC, limit resets at 16:00 UTC.
  // NOW set to 14:06 UTC; reset at 4:00pm (UTC) = 16:00 UTC (future today).
  const nowAfk = new Date("2026-12-06T14:06:00.000Z");
  const result = classifyQuota("You've hit your session limit · resets 4:00pm (UTC)", nowAfk);
  assert.equal(result.limited, true);
  assert.equal(result.resetAt!.toISOString(), "2026-12-06T16:00:00.000Z");
});

// --- zones ahead of UTC: the date must follow the zone, not UTC ---
test("classifyQuota: a zone ahead of UTC resolves to the right day (Pacific/Auckland, UTC+13 in December)", () => {
  const early = new Date("2026-12-06T00:00:00.000Z"); // 13:00 on the 6th in Auckland
  // 11pm on the 6th in Auckland = 10:00 UTC the same UTC day.
  assert.equal(classifyQuota("You've hit your session limit · resets 11:00pm (Pacific/Auckland)", early).limited && (classifyQuota("You've hit your session limit · resets 11:00pm (Pacific/Auckland)", early) as { resetAt: Date }).resetAt.toISOString(), "2026-12-06T10:00:00.000Z");
  const late = new Date("2026-12-06T20:00:00.000Z"); // 09:00 on the 7th in Auckland
  const r = classifyQuota("You've hit your session limit · resets 11:00pm (Pacific/Auckland)", late);
  assert.equal(r.limited && r.resetAt!.toISOString(), "2026-12-07T10:00:00.000Z");
});

test("classifyQuota: Asia/Tokyo and Asia/Kolkata (half-hour offset)", () => {
  const early = new Date("2026-12-06T00:00:00.000Z");
  const tokyo = classifyQuota("You've hit your session limit · resets 6:00pm (Asia/Tokyo)", early);
  assert.equal(tokyo.limited && tokyo.resetAt!.toISOString(), "2026-12-06T09:00:00.000Z");
  const kolkata = classifyQuota("You've hit your session limit · resets 9:30am (Asia/Kolkata)", early);
  assert.equal(kolkata.limited && kolkata.resetAt!.toISOString(), "2026-12-06T04:00:00.000Z");
});

test("classifyQuota: a reset across a DST change uses the offset in force at the reset", () => {
  // Europe/Rome springs forward on 2027-03-28 (CET UTC+1 -> CEST UTC+2). 4pm that day is 14:00 UTC.
  const before = new Date("2027-03-27T20:00:00.000Z");
  const r = classifyQuota("You've hit your session limit · resets 4:00pm (Europe/Rome)", before);
  assert.equal(r.limited && r.resetAt!.toISOString(), "2027-03-28T14:00:00.000Z");
});

// --- wordings ---
test("classifyQuota: other limit wordings are limits", () => {
  assert.equal(classifyQuota("You've hit your 5-hour limit · resets 4pm (UTC)", NOW).limited, true);
  assert.equal(classifyQuota("You\u2019ve hit your Opus limit · resets 4:00pm (UTC)", NOW).limited, true);
  const noMinutes = classifyQuota("You've hit your session limit · resets 4pm (UTC)", NOW);
  assert.equal(noMinutes.limited && noMinutes.resetAt!.toISOString(), "2026-12-06T16:00:00.000Z");
});

test("classifyQuota: the older 'usage limit reached|<epoch>' form carries its reset", () => {
  const epoch = Math.floor(new Date("2026-12-06T18:00:00.000Z").getTime() / 1000);
  const r = classifyQuota(`Claude AI usage limit reached|${epoch}`, NOW);
  assert.equal(r.limited && r.resetAt!.toISOString(), "2026-12-06T18:00:00.000Z");
  const plain = classifyQuota("Claude AI usage limit reached", NOW);
  assert.deepEqual(plain, { limited: true, resetAt: null });
});

test("classifyQuota: output that merely mentions a session limit is not a limit", () => {
  assert.deepEqual(classifyQuota("Edited docs: explains what a session limit and a weekly limit are.", NOW), { limited: false });
  assert.deepEqual(classifyQuota("rate limit exceeded, retry later", NOW), { limited: false });
});
