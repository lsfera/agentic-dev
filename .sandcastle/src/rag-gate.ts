/**
 * RAG gate: check AGENTIC_RAG=1 and a healthy sidecar before each
 * claude-tier sandbox. Fails open — any failure means "run without RAG".
 */

/** Sanitize a string the same way the sidecar sanitizes repo slugs:
 * keep ASCII letters, digits, and `-`, lowercase everything, replace
 * anything else with `_`, then trim leading and trailing `_`. */
export function sanitizeSlug(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '_')
    .replace(/^_+|_+$/g, '');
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

export const DEFAULT_RAG_BASE_URL = 'http://rag:8080';
const RAG_HEALTH_TIMEOUT_MS = 3000;

/** Check the RAG gate: AGENTIC_RAG=1, reachable sidecar, correct contract version and collection.
 * Reads AGENTIC_RAG at call time (not at module load) so tests can set it after import. */
export async function checkRagGate(opts: {
  readonly repoSlug: string;
  readonly ragBaseUrl?: string;
}): Promise<RagGateResult> {
  if (process.env.AGENTIC_RAG !== '1') {
    return { active: false, reason: 'AGENTIC_RAG not set' };
  }
  const baseUrl = opts.ragBaseUrl ?? DEFAULT_RAG_BASE_URL;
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
