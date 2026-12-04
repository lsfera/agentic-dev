/** CLI for scripts/setup-gh-token.sh --apps: `node src/check-apps.ts <owner/repo>`. Exit 0 only if both Apps are right. */
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkApps, parseSharedRepos, SHARED_REPOS_ENV } from "./github-apps-check.ts";

const repo = process.argv[2];
if (!repo || !repo.includes("/")) {
  console.error("usage: check-apps.ts <owner/repo>");
  process.exit(2);
}
const root = process.env.AGENTIC_REPO_ROOT ?? process.cwd();
const results = await checkApps({
  repo,
  env: process.env,
  readFile: (p) => readFile(isAbsolute(p) ? p : join(root, p), "utf8"),
  apiUrl: process.env.GITHUB_API_URL || undefined,
});
const shared = parseSharedRepos(process.env[SHARED_REPOS_ENV]).repos;
const where = shared.length === 0 ? `${repo} only` : `${repo}, and nowhere beyond ${shared.join(", ")}`;
let bad = 0;
for (const r of results) {
  if (r.problems.length === 0) console.log(`  ✔ ${r.role} App: installed on ${where}, permissions exactly as documented`);
  else {
    bad++;
    for (const p of r.problems) console.log(`  ✘ ${r.role} App: ${p}`);
  }
}
console.log(bad === 0 ? "\nBoth Apps are correct." : `\n${bad} of 2 Apps need fixing (see docs/github-token.md).`);
process.exit(bad === 0 ? 0 : 1);
