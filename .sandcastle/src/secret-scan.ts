/**
 * secret-scan (#153): detect secrets in agent output, commits and logs.
 * Exact matches of known secret values (reported by name), plus common
 * secret shapes (GitHub/Anthropic tokens, private keys) so a leak is caught
 * even when the value isn't known to the caller.
 */

export interface KnownSecret {
  readonly name: string;
  readonly value: string | undefined;
}

const PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["pattern:github-token", /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/],
  ["pattern:anthropic-token", /\bsk-ant-[A-Za-z0-9_-]{10,}/],
  ["pattern:private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

/** Names of the known secrets (values of 8+ chars) and secret patterns found in `text`. */
export function findSecrets(text: string, known: readonly KnownSecret[]): string[] {
  const hits: string[] = [];
  for (const s of known) {
    if (s.value && s.value.length >= 8 && text.includes(s.value)) hits.push(s.name);
  }
  for (const [name, re] of PATTERNS) if (re.test(text)) hits.push(name);
  return hits;
}
