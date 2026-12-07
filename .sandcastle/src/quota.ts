/**
 * Quota classifier: maps agent/reviewer output to a deferral result when
 * Claude has hit a usage limit (session, weekly, 5-hour, ...).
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

/**
 * Wordings of a Claude usage-limit message. Anchored on the CLI's own phrasing,
 * so output that merely mentions "session limit" (a doc edit, say) is not a limit:
 * - "You've hit your session limit · resets 12:20pm (UTC)" (also weekly, 5-hour, Opus)
 * - "Claude AI usage limit reached|1760000000" (older form, reset as epoch seconds)
 */
const HIT_LIMIT_RE = /you['\u2019]ve hit your [\w-]+ limit/i;
const LEGACY_LIMIT_RE = /usage limit reached\|(\d{9,11})/i;
const USAGE_LIMIT_RE = /usage limit reached/i;

/**
 * Reset clock time and timezone, e.g. "resets 12:20pm (UTC)", "resets 4pm (Europe/Rome)".
 */
const RESET_RE = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;

/**
 * Pure classifier: does `text` represent a Claude usage-limit error?
 *
 * @param text   The agent or reviewer output / error message to inspect.
 * @param now    Reference time (default: current wall clock). Injected for tests.
 */
export function classifyQuota(text: string, now: Date = new Date()): QuotaResult {
  const legacy = text.match(LEGACY_LIMIT_RE);
  if (legacy) {
    const at = new Date(Number(legacy[1]) * 1000);
    return { limited: true, resetAt: at > now ? at : null };
  }
  if (!HIT_LIMIT_RE.test(text) && !USAGE_LIMIT_RE.test(text)) return { limited: false };
  return { limited: true, resetAt: parseResetTime(text, now) };
}

/** Parse and resolve the reset wall-clock time from the message.
 *  Returns null when the time or timezone cannot be parsed. */
function parseResetTime(text: string, now: Date): Date | null {
  const match = text.match(RESET_RE);
  if (!match) return null;

  const [, hourStr, minuteStr, period, tzName] = match;
  let hour = parseInt(hourStr, 10);
  const minute = minuteStr === undefined ? 0 : parseInt(minuteStr, 10);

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
 * Convert a wall-clock datetime in the given timezone to the UTC instant it names.
 * The zone's offset is measured at a first guess and again at the corrected
 * instant, which settles it across a DST change. Returns null on failure.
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
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric",
    });
    /** Offset of the zone from UTC at instant `ms`, in ms (local wall clock read as UTC, minus `ms`). */
    const offsetAt = (ms: number): number => {
      const parts = fmt.formatToParts(new Date(ms));
      const get = (type: string) => parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
      const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
      return local - Math.floor(ms / 1000) * 1000;
    };
    // Date.UTC normalises overflow, e.g. day 32 becomes the 1st of the next month.
    const asIfUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
    let instant = asIfUtc - offsetAt(asIfUtc);
    instant = asIfUtc - offsetAt(instant);
    return new Date(instant);
  } catch {
    return null;
  }
}
