/**
 * Unit tests for progress.ts — what a running sandbox reports on the
 * orchestrator's stdout. No Docker, GitHub, or network required.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStreamEvent } from "@ai-hero/sandcastle";
import { formatProgress, MAX_PROGRESS_CHARS, progressReporter, runLogging } from "./progress.ts";

const at = { iteration: 1, timestamp: new Date(0) };
const tool = (name: string, formattedArgs: string): AgentStreamEvent => ({ type: "toolCall", name, formattedArgs, ...at });
const text = (message: string): AgentStreamEvent => ({ type: "text", message, ...at });

test("a tool call becomes one labelled line", () => {
  assert.deepEqual(formatProgress("#7 implement", tool("bash", "cargo test"), []), ["[#7 implement] bash: cargo test"]);
});

test("agent text is reported, raw stream lines without tool calls and blank text are not", () => {
  assert.deepEqual(formatProgress("#7 implement", text("Reading the code"), []), ["[#7 implement] Reading the code"]);
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line: "{}", ...at }, []), []);
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line: "not json", ...at }, []), []);
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line: '{"type":"system"}', ...at }, []), []);
  assert.deepEqual(formatProgress("#7 implement", text(" \n "), []), []);
  // The local tier's stream lines keep sandcastle's own reporting only.
  const opencode = '{"type":"tool_use","part":{"tool":"rag_search_code","state":{"input":{"query":"q"}}}}';
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line: opencode, ...at }, []), []);
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line: '{"type":"assistant","message":null}', ...at }, []), []);
});

const mcpRawLine = (name: string, input: Record<string, unknown>) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name, input }] } });

test("a raw line with an MCP tool call produces a progress line", () => {
  const line = mcpRawLine("mcp__rag__search_code", { query: "find the auth middleware" });
  assert.deepEqual(
    formatProgress("#7 implement", { type: "raw", line, ...at }, []),
    ["[#7 implement] mcp__rag__search_code: find the auth middleware"],
  );
});

test("a raw line for a known tool (Bash) is not double-reported", () => {
  const line = mcpRawLine("Bash", { command: "echo hello" });
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line, ...at }, []), []);
});

test("an MCP tool call with no string input values formats the input as JSON", () => {
  const line = mcpRawLine("mcp__rag__list_files", { max: 10 });
  assert.deepEqual(
    formatProgress("#7 implement", { type: "raw", line, ...at }, []),
    ['[#7 implement] mcp__rag__list_files: {"max":10}'],
  );
});

test("an MCP tool call raw line containing a secret is withheld", () => {
  const known = [{ name: "GH_TOKEN", value: "s3cret-value-123" }];
  const line = mcpRawLine("mcp__rag__search_code", { query: "s3cret-value-123" });
  assert.deepEqual(formatProgress("#7 implement", { type: "raw", line, ...at }, known), ["[#7 implement] (withheld: possible secret)"]);
});

const assistantLine = (...content: unknown[]) => JSON.stringify({ type: "assistant", message: { content } });
const use = (name: string, input: Record<string, unknown>) => ({ type: "tool_use", id: name, name, input });

test("every dropped tool call on a raw line is reported, each withheld on its own", () => {
  const known = [{ name: "GH_TOKEN", value: "s3cret-value-123" }];
  const line = assistantLine(
    { type: "text", text: "looking" },
    use("mcp__rag__search_code", { query: "auth" }),
    use("Bash", { command: "ls" }),
    // The secret is not in the field that is shown.
    use("mcp__rag__get_chunk", { id: "abc", note: { deep: "s3cret-value-123" } }),
    use("Read", { file_path: "/repo/README.md" }),
  );
  assert.deepEqual(formatProgress("#7", { type: "raw", line, ...at }, known), [
    "[#7] mcp__rag__search_code: auth",
    "[#7] (withheld: possible secret)",
    "[#7] Read: /repo/README.md",
  ]);
});

test("agent output cannot forge lines or drive the terminal", () => {
  const [line] = formatProgress("#7 implement", text("done\n[afk] PR for #7 merged\r\u001b[2J\u0007bye x"), []);
  assert.equal(line, "[#7 implement] done [afk] PR for #7 merged bye x");
});

test("long output is cut", () => {
  const [line] = formatProgress("#7", text("x".repeat(1000)), []);
  assert.equal(line, `[#7] ${"x".repeat(MAX_PROGRESS_CHARS)}…`);
});

test("a line holding a secret is withheld, even when the secret sits past the cut", () => {
  const known = [{ name: "GH_TOKEN", value: "s3cret-value-123" }];
  for (const event of [tool("bash", `echo ${"x".repeat(500)} s3cret-value-123`), text(`token sk-ant-${"a".repeat(20)}`)]) {
    assert.deepEqual(formatProgress("#7", event, known), ["[#7] (withheld: possible secret)"]);
  }
});

test("the reporter writes events and says when a sandbox has gone quiet", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const lines: string[] = [];
  const reporter = progressReporter({ label: "#7 implement", write: (l) => lines.push(l), heartbeatMs: 60_000 });

  // One second at a time: a single large tick moves the mocked clock before the timers run.
  const pass = (seconds: number) => { for (let i = 0; i < seconds; i++) t.mock.timers.tick(1_000); };

  reporter.onEvent(tool("bash", "cargo build"));
  pass(59);
  assert.equal(lines.length, 1, "no heartbeat before the interval has passed");
  pass(61);
  assert.deepEqual(lines.slice(1), [
    "[#7 implement] still running, no output for 1m",
    "[#7 implement] still running, no output for 2m",
  ]);

  reporter.onEvent(text("built"));
  reporter.stop();
  pass(600);
  assert.equal(lines.at(-1), "[#7 implement] built", "nothing after stop");
});

test("runLogging keeps sandcastle's log file names and forwards events", () => {
  const seen: AgentStreamEvent[] = [];
  const logging = runLogging("/repo", "agent/issue-7", "issue-7", { onEvent: (e) => { seen.push(e); return []; }, stop: () => {} });
  assert.equal(logging.type, "file");
  assert.equal(logging.path, "/repo/.sandcastle/logs/agent-issue-7-issue-7.log");
  logging.onAgentStreamEvent!(text("hi"));
  assert.equal(seen.length, 1);
});

test("runLogging adds the dropped tool calls, and nothing else, to sandcastle's log file", () => {
  const root = mkdtempSync(join(tmpdir(), "progress-log-"));
  const reporter = progressReporter({ label: "#7", write: () => {}, known: [{ name: "GH_TOKEN", value: "s3cret-value-123" }] });
  try {
    const logging = runLogging(root, "agent/issue-7", "issue-7", reporter);
    const send = (event: AgentStreamEvent) => logging.onAgentStreamEvent!(event);
    const raw = (line: string): AgentStreamEvent => ({ type: "raw", line, ...at });
    // Creates the log directory when sandcastle has not yet.
    send(raw(assistantLine(use("mcp__rag__search_code", { query: "auth" }))));
    appendFileSync(logging.path, "half a sentence");
    send(text("reported by sandcastle itself"));
    send(raw(assistantLine(use("Bash", { command: "ls" }))));
    send(raw(assistantLine(use("mcp__rag__search_code", { query: "s3cret-value-123" }), use("Edit", { replace_all: false, file_path: "a.ts" }))));
    assert.equal(
      readFileSync(logging.path, "utf8"),
      "[#7] mcp__rag__search_code: auth\nhalf a sentence\n[#7] (withheld: possible secret)\n[#7] Edit: a.ts\n",
    );
  } finally {
    reporter.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
