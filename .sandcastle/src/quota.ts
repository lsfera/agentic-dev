/**
 * Quota classifier: maps agent/reviewer output to a deferral result when
 * Claude has hit a session or weekly usage limit.
 *
 * Pure, no I/O — classifyQuota(text, now) returns either { limited: false }
 * or { limited: true, resetAt: Date | null }. The caller decides the deferral
 * delay when resetAt is null.
 *
 * Uses Intl to resolve a wall-clock reset time in a named timezone to the next
 * UTC instant it occurs; no new dependencies.
 */

export interface QuotaLimited {
  readonly limited: true;
  /** UTC instant to defer until; null when the reset time cannot be parsed. */
  readonly resetAt: Date | null;
}

export interface QuotaOk {
  readonly limited: false;
}

export type QuotaResult = QuotaLimited | QuotaOk;

/** Default defer delay (ms) when no reset time can be parsed from the message. */
export const DEFAULT_QUOTA_DEFER_MS = 30 * 60_000;

/** Substrings (lowercase) that identify a Claude usage-limit message. */
const QUOTA_TRIGGERS = ["session limit", "weekly limit"];

/**
 * Regex that extracts the reset clock time and timezone from a Claude
 * usage-limit message, e.g. "resets 12:20pm (UTC)" or "resets 3:00pm (Europe/Rome)".
 */
const RESET_RE = /resets\s+(\d{1,2}):(\d{2})(am|pm)\s*\(([^)]+)\)/i;

/**
 * Pure classifier: does `text` represent a Claude usage-limit error?
 *
 * @param text   The agent or reviewer output / error message to inspect.
 * @param now    Reference time (default: current wall clock). Injected for tests.
 */
export function classifyQuota(text: string, now: Date = new Date()): QuotaResult {
  const lower = text.toLowerCase();
  if (!QUOTA_TRIGGERS.some((p) => lower.includes(p))) {
    return { limited: false };
  }
  return { limited: true, resetAt: parseResetTime(text, now) };
}

/** Parse and resolve the reset wall-clock time from the message.
 *  Returns null when the time or timezone cannot be parsed. */
function parseResetTime(text: string, now: Date): Date | null {
  const match = text.match(RESET_RE);
  if (!match) return null;

  const [, hourStr, minuteStr, period, tzName] = match;
  let hour = parseInt(hourStr, 10);
  const minute = parseInt(minuteStr, 10);

  // Convert 12-hour → 24-hour
  if (period.toLowerCase() === "am") {
    if (hour === 12) hour = 0; // 12am = midnight
  } else {
    if (hour !== 12) hour += 12; // pm: add 12 except for 12pm (noon)
  }

  // Validate the IANA timezone
  try {
    new Intl.DateTimeFormat("en", { timeZone: tzName });
  } catch {
    return null;
  }

  return nextOccurrenceInZone(hour, minute, tzName, now);
}

/** Find the next UTC Date when the wall clock in `tzName` reads `hour:minute` (24h). */
function nextOccurrenceInZone(hour: number, minute: number, tzName: string, now: Date): Date {
  // Get the current calendar date in the target timezone.
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzName,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parseInt(dateParts.find((p) => p.type === "year")!.value, 10);
  const month = parseInt(dateParts.find((p) => p.type === "month")!.value, 10);
  const day = parseInt(dateParts.find((p) => p.type === "day")!.value, 10);

  // Try today, then tomorrow.
  for (const dayOffset of [0, 1]) {
    const candidate = wallClockToUtc(year, month, day + dayOffset, hour, minute, tzName);
    if (candidate !== null && candidate > now) return candidate;
  }

  // Fallback: 48 h from now (should never be reached for valid inputs).
  return new Date(now.getTime() + 48 * 60 * 60_000);
}

/**
 * Convert a wall-clock datetime in the given timezone to a UTC Date.
 * Uses Intl to find the offset at the approximate time, then corrects for DST.
 * Returns null if conversion fails.
 */
function wallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tzName: string,
): Date | null {
  try {
    // Step 1: Treat the local datetime as UTC to get a rough starting point.
    // Date.UTC auto-normalises overflow (e.g. day 32 → next month).
    const roughMs = Date.UTC(year, month - 1, day, hour, minute, 0);
    const rough = new Date(roughMs);

    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });

    const getTimeParts = (d: Date) => {
      const parts = fmt.formatToParts(d);
      const get = (type: string) =>
        parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
      return { h: get("hour") % 24, m: get("minute"), s: get("second") };
    };

    // Step 2: Find the offset between the rough UTC's local representation and the target.
    const tzTime = getTimeParts(rough);
    const diffMs =
      ((hour - tzTime.h) * 3600 + (minute - tzTime.m) * 60 - tzTime.s) * 1000;
    const candidate = new Date(roughMs + diffMs);

    // Step 3: Verify (DST transitions can shift the result by ±1 h).
    const verified = getTimeParts(candidate);
    if (verified.h !== hour || verified.m !== minute) {
      const residualMs =
        ((hour - verified.h) * 3600 + (minute - verified.m) * 60) * 1000;
      return new Date(candidate.getTime() + residualMs);
    }

    return candidate;
  } catch {
    return null;
  }
}
