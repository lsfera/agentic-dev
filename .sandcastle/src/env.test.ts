import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detachAndRelaunch, type DetachSpawn } from "./env.ts";

test("detachAndRelaunch: starts the orchestrator entry point in the background, without the cockpit marker", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "detach-"));
  const previousCwd = process.cwd();
  const previousMarker = process.env.AGENTIC_IN_CONTAINER;
  process.chdir(dir);
  process.env.AGENTIC_IN_CONTAINER = "1";
  t.after(() => {
    process.chdir(previousCwd);
    if (previousMarker === undefined) delete process.env.AGENTIC_IN_CONTAINER;
    else process.env.AGENTIC_IN_CONTAINER = previousMarker;
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(console, "log", () => {});

  const calls: Parameters<DetachSpawn>[] = [];
  detachAndRelaunch("afk", (...call) => {
    calls.push(call);
    return { pid: 4242, unref() {} };
  });

  assert.equal(calls.length, 1);
  const [, args, options] = calls[0];
  assert.deepEqual(args, [fileURLToPath(new URL("./main.ts", import.meta.url))]);
  assert.equal(options.detached, true);
  assert.equal(options.env.AGENTIC_IN_CONTAINER, undefined);
  assert.equal(readFileSync(join(dir, ".sandcastle", "afk.pid"), "utf8"), "4242");
});

test("parseDailyCap: a non-negative integer, otherwise the default", async () => {
  const { parseDailyCap } = await import("./env.ts");
  const { DEFAULT_DAILY_CAP } = await import("./merge-policy.ts");
  assert.equal(parseDailyCap("3"), 3);
  assert.equal(parseDailyCap("0"), 0);
  for (const bad of [undefined, "", " ", "-1", "2.5", "many"]) assert.equal(parseDailyCap(bad), DEFAULT_DAILY_CAP);
});
