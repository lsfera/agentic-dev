/**
 * progress: report what a running sandbox's agent is doing on the
 * orchestrator's stdout. The agent runs via `docker exec`, so neither
 * `docker logs` nor the orchestrator showed anything until it finished.
 *
 * The text comes from an agent working on untrusted input, so each event is
 * reduced to one bounded, prefixed line with no control characters, and is
 * withheld when it contains a secret.
 */
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentStreamEvent, LoggingOption } from "@ai-hero/sandcastle";
import { findSecrets, type KnownSecret } from "./secret-scan.ts";

export const MAX_PROGRESS_CHARS = 160;
export const HEARTBEAT_MS = 60_000;

// Tool names that sandcastle already emits as typed toolCall events — skip them in raw parsing to avoid double-reporting.
const SANDCASTLE_KNOWN_TOOLS = new Set(["Bash", "WebSearch", "WebFetch", "Agent", "Skill"]);

/**
 * Extract the first MCP (or other non-sandcastle-known) tool call from a raw
 * Claude stream JSON line.  Returns null for non-matching lines.
 */
function parseMcpToolCallFromRaw(line: string): { name: string; formattedArgs: string } | null {
  if (!line.startsWith("{")) return null;
  let obj: unknown;
  try { obj = JSON.parse(line); } catch { return null; }
  if (typeof obj !== "object" || obj === null) return null;
  const { type, message } = obj as Record<string, unknown>;
  if (type !== "assistant" || typeof message !== "object" || message === null) return null;
  const { content } = message as Record<string, unknown>;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { type: bt, name, input } = block as Record<string, unknown>;
    if (bt !== "tool_use" || typeof name !== "string" || SANDCASTLE_KNOWN_TOOLS.has(name)) continue;
    return { name, formattedArgs: formatMcpInput(input) };
  }
  return null;
}

function formatMcpInput(input: unknown): string {
  if (typeof input !== "object" || input === null) return String(input ?? "");
  const firstStr = Object.values(input as Record<string, unknown>).find((v) => typeof v === "string");
  if (firstStr !== undefined) return firstStr as string;
  return JSON.stringify(input);
}

/** Pure: the stdout line for one agent stream event, or null when there is nothing to show. */
export function formatProgress(label: string, event: AgentStreamEvent, known: readonly KnownSecret[]): string | null {
  let body: string;
  let scanExtra = "";
  if (event.type === "raw") {
    const call = parseMcpToolCallFromRaw(event.line);
    if (call === null) return null;
    body = `${call.name}: ${call.formattedArgs}`;
    // Scan the full raw JSON too — formattedArgs captures only the first string field.
    scanExtra = `\n${event.line}`;
  } else if (event.type === "toolCall") {
    body = `${event.name}: ${event.formattedArgs}`;
  } else {
    body = event.message;
  }
  const flat = stripVTControlCharacters(body)
    // Line breaks, other control characters and invisible format characters.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  if (!flat) return null;
  // Scan everything before cutting: a shortened secret would no longer match.
  if (findSecrets(`${body}\n${flat}${scanExtra}`, known).length > 0) return `[${label}] (withheld: possible secret)`;
  const shown = flat.length > MAX_PROGRESS_CHARS ? `${flat.slice(0, MAX_PROGRESS_CHARS)}…` : flat;
  return `[${label}] ${shown}`;
}

export interface ProgressReporter {
  readonly onEvent: (event: AgentStreamEvent) => void;
  readonly stop: () => void;
}

export interface ProgressOptions {
  /** Prefix of every line, e.g. "#7 implement". */
  readonly label: string;
  readonly known?: readonly KnownSecret[];
  readonly write?: (line: string) => void;
  /** How long a sandbox may be silent before it is reported as still running. */
  readonly heartbeatMs?: number;
}

/** Writes progress lines until stop(). A long command emits nothing until it
 *  ends, so silence is reported too. */
export function progressReporter(opts: ProgressOptions): ProgressReporter {
  const write = opts.write ?? ((line: string) => console.log(line));
  const every = opts.heartbeatMs ?? HEARTBEAT_MS;
  let lastOutput = Date.now();
  let lastBeat = lastOutput;
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - lastBeat < every) return;
    lastBeat = now;
    write(`[${opts.label}] still running, no output for ${Math.floor((now - lastOutput) / 60_000)}m`);
  }, 1_000);
  timer.unref?.();
  return {
    onEvent: (event) => {
      const line = formatProgress(opts.label, event, opts.known ?? []);
      if (line === null) return;
      lastOutput = lastBeat = Date.now();
      write(line);
    },
    stop: () => clearInterval(timer),
  };
}

/** sandcastle's log-to-file mode with its default file name, plus the event feed. */
export function runLogging(
  cwd: string,
  branch: string,
  name: string,
  reporter: ProgressReporter,
): Extract<LoggingOption, { type: "file" }> {
  const safe = (s: string) => s.replaceAll(/[/\\:*?"<>|]/g, "-");
  const file = `${safe(branch)}-${name.toLowerCase().replaceAll(/[^a-z0-9_.-]/g, "-")}.log`;
  return { type: "file", path: join(cwd, ".sandcastle", "logs", file), onAgentStreamEvent: reporter.onEvent };
}
