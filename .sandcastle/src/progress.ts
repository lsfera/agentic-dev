/**
 * progress: report what a running sandbox's agent is doing on the
 * orchestrator's stdout. The agent runs via `docker exec`, so neither
 * `docker logs` nor the orchestrator showed anything until it finished.
 *
 * The text comes from an agent working on untrusted input, so each event is
 * reduced to one bounded, prefixed line with no control characters, and is
 * withheld when it contains a secret.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AgentStreamEvent, LoggingOption } from "@ai-hero/sandcastle";
import { findSecrets, type KnownSecret } from "./secret-scan.ts";

export const MAX_PROGRESS_CHARS = 160;
export const HEARTBEAT_MS = 60_000;

// Claude tools sandcastle already emits as typed toolCall events: skipped here so none is reported twice.
const SANDCASTLE_KNOWN_TOOLS = new Set(["Bash", "WebSearch", "WebFetch", "Agent", "Skill"]);

interface RawToolCall {
  readonly name: string;
  readonly args: string;
  /** Every string in the input: args shows only one of them. */
  readonly scanned: string;
}

const stringsIn = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
};

/** The tool calls in a raw Claude stream line that sandcastle drops (MCP tools,
 *  Read, Edit, …). Other lines, including the local tier's, yield none. */
function droppedToolCalls(line: string): RawToolCall[] {
  if (!line.startsWith("{")) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return []; }
  const { type, message } = (parsed ?? {}) as { type?: unknown; message?: { content?: unknown } | null };
  if (type !== "assistant" || !Array.isArray(message?.content)) return [];
  return (message.content as unknown[]).flatMap((block) => {
    const { type: blockType, name, input } = (block ?? {}) as { type?: unknown; name?: unknown; input?: unknown };
    if (blockType !== "tool_use" || typeof name !== "string" || SANDCASTLE_KNOWN_TOOLS.has(name)) return [];
    const json = JSON.stringify(input) ?? "";
    const first = typeof input === "object" && input !== null
      ? Object.values(input).find((v): v is string => typeof v === "string")
      : undefined;
    return [{ name, args: first ?? json, scanned: [json, ...stringsIn(input)].join("\n") }];
  });
}

/** One bounded, prefixed line without control characters, or null when blank. */
function formatLine(label: string, body: string, scanned: string, known: readonly KnownSecret[]): string | null {
  const flat = stripVTControlCharacters(body)
    // Line breaks, other control characters and invisible format characters.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  if (!flat) return null;
  // Scan everything before cutting: a shortened secret would no longer match.
  if (findSecrets(`${body}\n${flat}\n${scanned}`, known).length > 0) return `[${label}] (withheld: possible secret)`;
  const shown = flat.length > MAX_PROGRESS_CHARS ? `${flat.slice(0, MAX_PROGRESS_CHARS)}…` : flat;
  return `[${label}] ${shown}`;
}

/** Pure: the stdout lines for one agent stream event; none when there is nothing to show. */
export function formatProgress(label: string, event: AgentStreamEvent, known: readonly KnownSecret[]): string[] {
  const parts: [body: string, scanned: string][] =
    event.type === "raw" ? droppedToolCalls(event.line).map((c) => [`${c.name}: ${c.args}`, c.scanned])
    : event.type === "toolCall" ? [[`${event.name}: ${event.formattedArgs}`, ""]]
    : [[event.message, ""]];
  return parts.flatMap(([body, scanned]) => formatLine(label, body, scanned, known) ?? []);
}

export interface ProgressReporter {
  /** Writes the event's progress lines and returns them. */
  readonly onEvent: (event: AgentStreamEvent) => readonly string[];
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
      const lines = formatProgress(opts.label, event, opts.known ?? []);
      if (lines.length > 0) lastOutput = lastBeat = Date.now();
      for (const line of lines) write(line);
      return lines;
    },
    stop: () => clearInterval(timer),
  };
}

const endsMidLine = (path: string): boolean => {
  const text = readFileSync(path);
  return text.length > 0 && text[text.length - 1] !== 10;
};

/** Best effort: a log that cannot be written must not disturb the run. */
function appendLines(path: string, lines: readonly string[]): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const lead = existsSync(path) && endsMidLine(path) ? "\n" : "";
    appendFileSync(path, `${lead}${lines.join("\n")}\n`);
  } catch {
    // The progress lines on stdout still report the call.
  }
}

/** sandcastle's log-to-file mode with its default file name, plus the event feed.
 *  The tool calls sandcastle drops are added to its log file as well. */
export function runLogging(
  cwd: string,
  branch: string,
  name: string,
  reporter: ProgressReporter,
): Extract<LoggingOption, { type: "file" }> {
  const safe = (s: string) => s.replaceAll(/[/\\:*?"<>|]/g, "-");
  const file = `${safe(branch)}-${name.toLowerCase().replaceAll(/[^a-z0-9_.-]/g, "-")}.log`;
  const path = join(cwd, ".sandcastle", "logs", file);
  return {
    type: "file",
    path,
    onAgentStreamEvent: (event) => {
      const lines = reporter.onEvent(event);
      if (event.type === "raw" && lines.length > 0) appendLines(path, lines);
    },
  };
}
