/**
 * Per-sandbox resource caps (#151, AC-21, OQ-5). Applied to every inner
 * sandbox (agent tiers and the reviewer) through sandcastle's docker()
 * `cpus` / `memory` / `pidsLimit`, i.e. `docker run --cpus --memory
 * --memory-swap --pids-limit`. Memory is a hard cap (swap = memory), so a
 * runaway process is OOM-killed inside its container instead of starving the
 * Docker Desktop VM the orchestrator shares.
 *
 * Defaults (decided in #141 / OQ-5): 4 CPUs, 8 GB, 2048 pids. Linux counts
 * threads as pids, and .NET/Node builds are thread-heavy, hence 2048.
 */

export interface SandboxLimits {
  /** `--cpus`, may be fractional. */
  readonly cpus: number;
  /** `--memory` (and `--memory-swap`), Docker size string, e.g. "8g". */
  readonly memory: string;
  /** `--pids-limit`. */
  readonly pidsLimit: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = { cpus: 4, memory: "8g", pidsLimit: 2048 };

export type ParsedSandboxLimits =
  | { readonly ok: true; readonly limits: SandboxLimits }
  | { readonly ok: false; readonly error: string };

/** Pure: read AGENTIC_SANDBOX_CPUS / _MEMORY / _PIDS; unset or empty → default. */
export function parseSandboxLimits(env: Record<string, string | undefined>): ParsedSandboxLimits {
  const errors: string[] = [];
  const raw = (k: string) => (env[k] ?? "").trim();

  let cpus = DEFAULT_SANDBOX_LIMITS.cpus;
  const c = raw("AGENTIC_SANDBOX_CPUS");
  if (c) {
    const n = Number(c);
    if (!/^\d+(\.\d+)?$/.test(c) || !(n > 0)) errors.push(`AGENTIC_SANDBOX_CPUS='${c}' must be a positive number`);
    else cpus = n;
  }

  let memory = DEFAULT_SANDBOX_LIMITS.memory;
  const m = raw("AGENTIC_SANDBOX_MEMORY").toLowerCase();
  if (m) {
    const match = /^(\d+)([kmg])$/.exec(m);
    if (!match || Number(match[1]) === 0) errors.push(`AGENTIC_SANDBOX_MEMORY='${m}' must look like 512m or 8g`);
    else memory = m;
  }

  let pidsLimit = DEFAULT_SANDBOX_LIMITS.pidsLimit;
  const p = raw("AGENTIC_SANDBOX_PIDS");
  if (p) {
    if (!/^\d+$/.test(p) || Number(p) === 0) errors.push(`AGENTIC_SANDBOX_PIDS='${p}' must be a positive integer`);
    else pidsLimit = Number(p);
  }

  return errors.length ? { ok: false, error: errors.join("; ") } : { ok: true, limits: { cpus, memory, pidsLimit } };
}
