/**
 * RAG gate: check AGENTIC_RAG=1 and a healthy sidecar before each
 * claude-tier sandbox. Fails open — any failure means "run without RAG".
 */
import { createHash } from 'node:crypto';

/** Sanitize a string the same way the sidecar sanitizes repo slugs:
 * keep ASCII letters, digits, and `-`, lowercase everything, replace
 * anything else with `_`, then trim leading and trailing `_`. */
export function sanitizeSlug(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Derive the per-repo RAG sidecar hostname from an `owner/name` slug.
 *
 * Format: `rag-<repo-name-slug>-<first-8-hex-sha256-of-lowercase-owner/name>`
 *
 * Rules:
 *  - Use only the repository name (the part after `/`).
 *  - Lowercase it; replace every run of non-[a-z0-9] with a single `-`; trim
 *    leading/trailing `-`.
 *  - Shorten to ≤ 50 characters so the total hostname stays ≤ 63 characters
 *    (`rag-` + name + `-` + 8 hex = 13 overhead); trim trailing `-` after truncation.
 *  - The hash is computed from the full lowercased `owner/name` to distinguish
 *    repos with the same name under different owners (e.g. `a/b-c` vs `a-b/c`).
 *
 * Returns `null` when `ownerName` is empty or yields no usable name slug. */
export function deriveRagHost(ownerName: string): string | null {
  if (!ownerName) return null;
  const slashIdx = ownerName.indexOf('/');
  const repoName = slashIdx >= 0 ? ownerName.slice(slashIdx + 1) : ownerName;

  let nameSlug = repoName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!nameSlug) return null;

  if (nameSlug.length > 50) {
    nameSlug = nameSlug.slice(0, 50).replace(/-+$/, '');
  }

  const hash8 = createHash('sha256')
    .update(ownerName.toLowerCase())
    .digest('hex')
    .slice(0, 8);

  return `rag-${nameSlug}-${hash8}`;
}

interface RagHealth {
  readonly contract_version?: unknown;
  readonly collection?: unknown;
}

export interface RagGateResult {
  readonly active: boolean;
  readonly reason: string;
}

/** Pure: assess whether a health response allows RAG to be active. */
export function assessRag(response: unknown, repoSlug: string): RagGateResult {
  if (!response || typeof response !== 'object') {
    return { active: false, reason: 'health response is not an object' };
  }
  const h = response as RagHealth;
  if (h.contract_version !== 1) {
    return { active: false, reason: `contract_version is ${String(h.contract_version)}, expected 1` };
  }
  if (typeof h.collection !== 'string' || !h.collection) {
    return { active: false, reason: 'collection is null or not a string' };
  }
  const prefix = sanitizeSlug(repoSlug) + '__';
  if (!h.collection.startsWith(prefix)) {
    return { active: false, reason: `collection "${h.collection}" does not begin with "${prefix}"` };
  }
  return { active: true, reason: 'ok' };
}

const RAG_HEALTH_TIMEOUT_MS = 3000;
export const RAG_REINDEX_TIMEOUT_MS = 5000;

/** Send POST /reindex to the RAG sidecar. Best-effort: 202 and 409 both count
 *  as success (409 means a job is already running — the index will be refreshed).
 *  Any other response, timeout, or unreachable sidecar returns an error message. */
export async function reindexRag(opts: {
  readonly ragBaseUrl?: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const baseUrl = opts.ragBaseUrl ?? 'http://rag:8080';
  try {
    const response = await fetch(`${baseUrl}/reindex`, {
      method: 'POST',
      signal: AbortSignal.timeout(RAG_REINDEX_TIMEOUT_MS),
    });
    if (response.status === 202 || response.status === 409) {
      return { ok: true };
    }
    return { ok: false, reason: `reindex returned HTTP ${response.status}` };
  } catch (err) {
    return { ok: false, reason: `reindex request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Check the RAG gate: AGENTIC_RAG=1, reachable sidecar, correct contract version and collection.
 * Reads AGENTIC_RAG at call time (not at module load) so tests can set it after import. */
export async function checkRagGate(opts: {
  readonly repoSlug: string;
  readonly ragBaseUrl?: string;
}): Promise<RagGateResult> {
  if (process.env.AGENTIC_RAG !== '1') {
    return { active: false, reason: 'AGENTIC_RAG not set' };
  }
  const baseUrl = opts.ragBaseUrl ?? 'http://rag:8080';
  try {
    const response = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(RAG_HEALTH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { active: false, reason: `health returned HTTP ${response.status}` };
    }
    const data = await response.json() as unknown;
    return assessRag(data, opts.repoSlug);
  } catch (err) {
    return { active: false, reason: `health check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
