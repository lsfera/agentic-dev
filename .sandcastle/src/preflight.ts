/**
 * Startup preflight for /afk (ADR-0020): auto-merge is only as safe as the
 * repo's required status checks. This module checks that the base branch
 * actually requires a status check (classic branch protection or a ruleset)
 * and reports a verdict. Pure assessment + a thin gh-backed reader.
 */
import { Effect } from "effect";
import type { ShellExec } from "./infra.ts";
import { HEADROOM_SANDBOX_URL, parseHeadroomMode } from "./context-compressor.ts";

export interface ProtectionInput {
  /** JSON of GET /branches/:b/protection, or null if 404 / unreadable. */
  readonly classic: unknown | null;
  /** JSON array of GET /rules/branches/:b, or null if unreadable. */
  readonly rules: unknown | null;
}

export interface ProtectionVerdict {
  readonly ok: boolean;
  readonly reason: string;
}

const hasChecks = (v: unknown): boolean => {
  if (!v || typeof v !== "object") return false;
  const rsc = (v as { required_status_checks?: unknown }).required_status_checks;
  if (!rsc || typeof rsc !== "object") return false;
  const r = rsc as { contexts?: unknown[]; checks?: unknown[] };
  return (r.contexts?.length ?? 0) + (r.checks?.length ?? 0) > 0;
};

/** Pure: does the base branch require at least one status check? */
export function assessProtection(input: ProtectionInput): ProtectionVerdict {
  if (hasChecks(input.classic)) {
    return { ok: true, reason: "branch protection requires status checks" };
  }
  if (
    Array.isArray(input.rules) &&
    input.rules.some((r) => (r as { type?: string })?.type === "required_status_checks")
  ) {
    return { ok: true, reason: "a ruleset requires status checks" };
  }
  if (input.classic === null && input.rules === null) {
    return { ok: false, reason: "could not read branch protection (missing permission or gh unavailable)" };
  }
  return { ok: false, reason: "no required status checks on the base branch" };
}

const readJson = (exec: ShellExec, args: string[]): Effect.Effect<unknown | null> =>
  Effect.tryPromise(async () => {
    const { stdout } = await exec("gh", ["api", ...args]);
    return JSON.parse(String(stdout)) as unknown;
  }).pipe(Effect.orElseSucceed(() => null));

/** Read protection state for `base` and assess it. Never fails. */
export const checkBranchProtection = (
  exec: ShellExec,
  base: string,
  repo?: string,
): Effect.Effect<ProtectionVerdict> =>
  Effect.gen(function* () {
    const root = repo ? `repos/${repo}` : "repos/{owner}/{repo}";
    const classic = yield* readJson(exec, [`${root}/branches/${base}/protection`]);
    const rules = yield* readJson(exec, [`${root}/rules/branches/${base}`]);
    return assessProtection({ classic, rules });
  });

/**
 * Pure: warnings about required reviews. Auto-merge waits for them, and the
 * factory's PRs are authored by the author App, so a required approval or a
 * code-owner review means every PR stalls until a person acts.
 */
export function assessReviewRequirements(classic: unknown | null, rules: unknown | null): string[] {
  const notes: string[] = [];
  const reviews = (classic as { required_pull_request_reviews?: Record<string, unknown> } | null)
    ?.required_pull_request_reviews;
  if (reviews) {
    const count = Number(reviews.required_approving_review_count ?? 0);
    if (count > 0) notes.push(`branch protection requires ${count} approving review(s): auto-merge waits for a person`);
    if (reviews.require_code_owner_reviews === true) {
      notes.push("code-owner reviews are required: auto-merge waits for the owners");
    }
  }
  const rule = Array.isArray(rules)
    ? (rules as { type?: string; parameters?: Record<string, unknown> }[]).find((r) => r?.type === "pull_request")
    : undefined;
  if (rule) {
    const count = Number(rule.parameters?.required_approving_review_count ?? 0);
    if (count > 0) notes.push(`a ruleset requires ${count} approving review(s): auto-merge waits for a person`);
    if (rule.parameters?.require_code_owner_review === true) {
      notes.push("a ruleset requires code-owner review: auto-merge waits for the owners");
    }
  }
  return notes;
}

/** Read the review requirements for `base`. Never fails; unreadable means no notes. */
export const checkReviewRequirements = (
  exec: ShellExec,
  base: string,
  repo?: string,
): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const root = repo ? `repos/${repo}` : "repos/{owner}/{repo}";
    const classic = yield* readJson(exec, [`${root}/branches/${base}/protection`]);
    const rules = yield* readJson(exec, [`${root}/rules/branches/${base}`]);
    return assessReviewRequirements(classic, rules);
  });

/** Decide what to do with a failing verdict: refuse (strict) or warn. */
export function protectionAction(
  verdict: ProtectionVerdict,
  strict: boolean,
): "ok" | "warn" | "refuse" {
  if (verdict.ok) return "ok";
  return strict ? "refuse" : "warn";
}

// --- headroom (ADR-0023 addendum 2026-11-30) ---------------------------------
// With HEADROOM_MODE on, every claude-tier sandbox sends its API traffic to the
// proxy. If the proxy isn't listening, each sandbox dies with ConnectionRefused
// and burns its persistent retry budget, so this is checked once at startup.

export type HeadroomVerdict =
  | { readonly action: "ok"; readonly reason: string }
  | { readonly action: "disable"; readonly reason: string }
  | { readonly action: "refuse"; readonly reason: string };

/**
 * Pure: decide what to do with the configured mode. `reachable` is the proxy
 * probe result, or null when no probe was made (mode off or invalid).
 */
export function assessHeadroom(raw: string | undefined, reachable: boolean | null): HeadroomVerdict {
  const parsed = parseHeadroomMode(raw);
  if (!parsed.ok) return { action: "refuse", reason: parsed.error };
  if (parsed.mode === "off") return { action: "ok", reason: "compression off" };
  if (reachable) return { action: "ok", reason: `compression ${parsed.mode}, proxy reachable` };
  return {
    action: "disable",
    reason: `HEADROOM_MODE=${parsed.mode} but the headroom proxy at ${HEADROOM_SANDBOX_URL} is unreachable`,
  };
}

/** Is anything listening at `url`? Any HTTP response counts; errors/timeouts don't. */
export const probeHttp = async (url: string): Promise<boolean> => {
  try {
    await fetch(`${url}/stats`, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
};

/** Validate HEADROOM_MODE and, when it compresses, probe the proxy. Never fails. */
export const checkHeadroom = (
  raw: string | undefined,
  probe: (url: string) => Promise<boolean> = probeHttp,
  url: string = HEADROOM_SANDBOX_URL,
): Effect.Effect<HeadroomVerdict> =>
  Effect.gen(function* () {
    const parsed = parseHeadroomMode(raw);
    if (!parsed.ok || parsed.mode === "off") return assessHeadroom(raw, null);
    const reachable = yield* Effect.tryPromise(() => probe(url)).pipe(Effect.orElseSucceed(() => false));
    return assessHeadroom(raw, reachable);
  });
