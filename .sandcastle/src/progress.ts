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

/** Pure: the stdout line for one agent stream event, or null when there is nothing to show. */
export function formatProgress(label: string, event: AgentStreamEvent, known: readonly KnownSecret[]): string | null {
  if (event.type === "raw") return null;
  const body = event.type === "toolCall" ? `${event.name}: ${event.formattedArgs}` : event.message;
  const flat = stripVTControlCharacters(body)
    // Line breaks, other control characters and invisible format characters.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  if (!flat) return null;
  // Scan everything before cutting: a shortened secret would no longer match.
  if (findSecrets(`${body}\n${flat}`, known).length > 0) return `[${label}] (withheld: possible secret)`;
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
