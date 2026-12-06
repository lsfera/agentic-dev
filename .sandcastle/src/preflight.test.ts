import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import {
  assessProtection, assessReviewRequirements, checkBranchProtection, protectionAction, assessHeadroom, checkHeadroom,
} from "./preflight.ts";

test("classic protection with contexts is ok", () => {
  const v = assessProtection({ classic: { required_status_checks: { contexts: ["ci"], checks: [] } }, rules: [] });
  assert.equal(v.ok, true);
});

test("classic protection with checks[] is ok", () => {
  assert.equal(assessProtection({ classic: { required_status_checks: { contexts: [], checks: [{ context: "ci" }] } }, rules: null }).ok, true);
});

test("protection without status checks fails", () => {
  const v = assessProtection({ classic: { required_status_checks: { contexts: [], checks: [] } }, rules: [] });
  assert.equal(v.ok, false);
  assert.match(v.reason, /no required status checks/);
});

test("a ruleset with required_status_checks is ok", () => {
  assert.equal(assessProtection({ classic: null, rules: [{ type: "required_status_checks" }] }).ok, true);
});

test("unreadable protection fails with a distinct reason", () => {
  const v = assessProtection({ classic: null, rules: null });
  assert.equal(v.ok, false);
  assert.match(v.reason, /could not read/);
});

test("unprotected branch (classic 404, empty rules) fails", () => {
  assert.match(assessProtection({ classic: null, rules: [] }).reason, /no required status checks/);
});

test("protectionAction: warn by default, refuse when strict", () => {
  assert.equal(protectionAction({ ok: true, reason: "" }, true), "ok");
  assert.equal(protectionAction({ ok: false, reason: "" }, false), "warn");
  assert.equal(protectionAction({ ok: false, reason: "" }, true), "refuse");
});

test("checkBranchProtection queries both endpoints and tolerates gh failure", async () => {
  const calls: string[][] = [];
  const exec = (file: string, args: string[]) => {
    calls.push(args);
    if (args[1].includes("/protection")) return Promise.reject(new Error("404"));
    return Promise.resolve({ stdout: JSON.stringify([{ type: "required_status_checks" }]) });
  };
  const v = await Effect.runPromise(checkBranchProtection(exec, "main", "o/r"));
  assert.equal(v.ok, true);
  assert.deepEqual(calls.map((c) => c[1]), ["repos/o/r/branches/main/protection", "repos/o/r/rules/branches/main"]);
});

// --- headroom (ADR-0023 addendum 2026-11-30) ---

test("assessHeadroom: off/unset needs no proxy", () => {
  assert.equal(assessHeadroom(undefined, null).action, "ok");
  assert.equal(assessHeadroom("off", null).action, "ok");
});

test("assessHeadroom: an unknown mode refuses to start", () => {
  const v = assessHeadroom("optimize", null);
  assert.equal(v.action, "refuse");
  assert.match(v.reason, /optimize/);
});

test("assessHeadroom: valid mode with reachable proxy is ok", () => {
  assert.equal(assessHeadroom("conservative", true).action, "ok");
});

test("assessHeadroom: valid mode with unreachable proxy disables compression (fail-open)", () => {
  const v = assessHeadroom("aggressive", false);
  assert.equal(v.action, "disable");
  assert.match(v.reason, /unreachable/);
});

test("checkHeadroom probes only when a valid compressing mode is set", async () => {
  const probed: string[] = [];
  const probe = async (url: string) => { probed.push(url); return false; };
  assert.equal((await Effect.runPromise(checkHeadroom(undefined, probe))).action, "ok");
  assert.equal((await Effect.runPromise(checkHeadroom("optimize", probe))).action, "refuse");
  assert.deepEqual(probed, []);
  assert.equal((await Effect.runPromise(checkHeadroom("conservative", probe, "http://x:1"))).action, "disable");
  assert.deepEqual(probed, ["http://x:1"]);
});

test("checkHeadroom treats a throwing probe as unreachable", async () => {
  const probe = async () => { throw new Error("boom"); };
  assert.equal((await Effect.runPromise(checkHeadroom("conservative", probe))).action, "disable");
});

test("assessReviewRequirements: classic protection with approvals or code owners warns", () => {
  assert.deepEqual(assessReviewRequirements({ required_status_checks: { contexts: ["ci"] } }, []), []);
  const notes = assessReviewRequirements(
    { required_pull_request_reviews: { required_approving_review_count: 1, require_code_owner_reviews: true } },
    null,
  );
  assert.equal(notes.length, 2);
  assert.match(notes[0], /1 approving review/);
  assert.match(notes[1], /code-owner/);
});

test("assessReviewRequirements: a ruleset's pull_request rule warns", () => {
  const notes = assessReviewRequirements(null, [
    { type: "pull_request", parameters: { required_approving_review_count: 2, require_code_owner_review: true } },
  ]);
  assert.equal(notes.length, 2);
  assert.deepEqual(assessReviewRequirements(null, [{ type: "pull_request", parameters: { required_approving_review_count: 0 } }]), []);
});
