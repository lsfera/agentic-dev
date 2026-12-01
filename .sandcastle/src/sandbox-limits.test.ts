/** sandbox-limits (#151, AC-21): per-sandbox CPU / memory / pids caps. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SANDBOX_LIMITS, parseSandboxLimits } from "./sandbox-limits.ts";

test("defaults are 4 CPUs, 8 GB, 2048 pids (OQ-5)", () => {
  assert.deepEqual(DEFAULT_SANDBOX_LIMITS, { cpus: 4, memory: "8g", pidsLimit: 2048 });
  assert.deepEqual(parseSandboxLimits({}), { ok: true, limits: DEFAULT_SANDBOX_LIMITS });
});

test("each limit is overridable through its env var", () => {
  assert.deepEqual(
    parseSandboxLimits({ AGENTIC_SANDBOX_CPUS: "1.5", AGENTIC_SANDBOX_MEMORY: "512m", AGENTIC_SANDBOX_PIDS: "256" }),
    { ok: true, limits: { cpus: 1.5, memory: "512m", pidsLimit: 256 } },
  );
  assert.deepEqual(parseSandboxLimits({ AGENTIC_SANDBOX_MEMORY: "16G" }), {
    ok: true, limits: { ...DEFAULT_SANDBOX_LIMITS, memory: "16g" },
  });
});

test("empty values fall back to the defaults", () => {
  assert.deepEqual(parseSandboxLimits({ AGENTIC_SANDBOX_CPUS: "", AGENTIC_SANDBOX_MEMORY: "", AGENTIC_SANDBOX_PIDS: "" }), {
    ok: true, limits: DEFAULT_SANDBOX_LIMITS,
  });
});

test("invalid values are rejected with the variable name", () => {
  for (const [k, v] of [
    ["AGENTIC_SANDBOX_CPUS", "0"], ["AGENTIC_SANDBOX_CPUS", "-1"], ["AGENTIC_SANDBOX_CPUS", "four"],
    ["AGENTIC_SANDBOX_MEMORY", "8"], ["AGENTIC_SANDBOX_MEMORY", "8gb"], ["AGENTIC_SANDBOX_MEMORY", "0g"],
    ["AGENTIC_SANDBOX_PIDS", "1.5"], ["AGENTIC_SANDBOX_PIDS", "0"], ["AGENTIC_SANDBOX_PIDS", "lots"],
  ] as const) {
    const r = parseSandboxLimits({ [k]: v });
    assert.equal(r.ok, false, `${k}=${v}`);
    if (!r.ok) assert.match(r.error, new RegExp(k));
  }
});
