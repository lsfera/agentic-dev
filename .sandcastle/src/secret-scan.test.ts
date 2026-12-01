/** secret-scan (#153): find known secret values and secret-shaped tokens in text. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { findSecrets } from "./secret-scan.ts";

test("finds exact known secret values by name", () => {
  const hits = findSecrets("x CLAUDE=sk-ant-oat01-abcdefghijklmnop y", [
    { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-abcdefghijklmnop" },
    { name: "GH_TOKEN", value: "ghp_notpresent000000000000000000000000" },
  ]);
  assert.deepEqual(hits, ["CLAUDE_CODE_OAUTH_TOKEN", "pattern:anthropic-token"]);
});

test("finds secret-shaped tokens even when the value isn't known", () => {
  assert.deepEqual(findSecrets("token ghp_" + "a".repeat(36), []), ["pattern:github-token"]);
  assert.deepEqual(findSecrets("github_pat_" + "B".repeat(40), []), ["pattern:github-token"]);
  assert.deepEqual(findSecrets("-----BEGIN OPENSSH PRIVATE KEY-----", []), ["pattern:private-key"]);
});

test("ignores empty and very short known values (no false positives on '' or 'x')", () => {
  assert.deepEqual(findSecrets("x y z", [{ name: "EMPTY", value: "" }, { name: "SHORT", value: "x" }]), []);
});

test("clean text has no hits", () => {
  assert.deepEqual(findSecrets("Updated README badges.\n", [{ name: "T", value: "s3cr3t-value-123456" }]), []);
});
