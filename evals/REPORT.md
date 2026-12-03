# M0 go/no-go report

**Decision: GO. Keep opencode as the local harness, with `qwen3-coder:30b`.** Claude Code→Ollama did not win, so by the PRD's rule (D3) opencode stays the default.

Data: `evals/results/results.jsonl` (40 runs), raw agent output in `evals/results/transcripts/`. Reproduce the table with `node evals/run.mjs --report`.

## Evidence (AC-2, AC-3)

10 tickets (5 Node/TS, 5 .NET), 4 combinations, one run per cell. A run killed at the 20-minute cap counts as a fail.

| Combination | Pass | Mean iterations | Mean seconds | Timeouts | Runs with 0 commits | Duplicate commits |
|---|---|---|---|---|---|---|
| **opencode @ 32k, `qwen3-coder:30b`** | **8/10** | 21.1 | 150 | 0 | 0 | 0 |
| opencode @ 32k, `devstral-small-2` | 6/10 | 9.2 | 530 | 1 | 3 | 0 |
| Claude Code→Ollama @ 64k, `qwen3-coder:30b` | 6/10 | 93.8 | 859 | 3 | 1 | 0 |
| Claude Code→Ollama @ 64k, `devstral-small-2` | 2/10 | 6.8 | 50 | 0 | 8 | 0 |

Per ticket, passes across the 4 combinations: `ts-01` 4, `ts-03` 4, `dn-01` 3, `dn-04` 3, `dn-02` 2, `dn-03` 2, `dn-05` 2, `ts-05` 2, **`ts-02` 0, `ts-04` 0**.

### Why opencode + `qwen3-coder:30b`

- Highest pass rate (8/10). It failed only the two tickets nobody solved.
- Same model under Claude Code→Ollama passed 6/10 and needed about 4.5x the iterations and 5.7x the wall-clock. Two of its passes were reached only after the cap and are counted as fails; those are `dn-03` and `ts-05`.
- `devstral-small-2` is not competitive on either harness. Under Claude Code→Ollama it writes its tool calls out as plain text instead of invoking them, so 8 of 10 runs made no commit. Under opencode it is fast per iteration but less accurate (6/10) and left 3 runs without a commit.
- Duplicate commits are 0 everywhere (OQ-3: commits beyond the first), so that metric does not separate the combinations.

### Caveats

- One run per cell, small one-change tickets: the differences between 8, 6 and 6 of 10 are suggestive, not statistically firm. The gap to `devstral-small-2` on Claude Code→Ollama (2/10) is large enough to trust.
- The contexts differ by design (32k vs 64k), so this compares the harness setups the PRD named, not the harnesses at equal context.
- `ts-02-compound-durations` and `ts-04-lru-ttl` failed in all 4 combinations. Both have a validated reference solution (AC-1), so the tickets are achievable; whether they are too hard for these models or ambiguous in their wording was not investigated. Worth a look before treating them as model limits.
- Wall-clock for `devstral-small-2` is noisy (one ticket took 1288s vs 29s for the other model), likely model load time on the host. Some timed-out runs ran well past the 20-minute cap (1412 to 2471 s) because the kill landed late.

## Integration findings (AC-4 to AC-7)

Detail and evidence: `evals/integration-unknowns.md`.

- **AC-4, answered.** opencode 1.19.5 loads `SKILL.md` from `.opencode/skill`, `.claude/skills` and `.agents/skills` (project), and `~/.config/opencode/skill`, `~/.claude/skills`, `~/.agents/skills` (global). Confirmed with `opencode debug skill` and a real run in which the model loaded a skill that existed only under `.claude/skills`. Skills written for Claude Code work in opencode without copying.
- **AC-5 (rtk hooks), skipped by the maintainer.** Unknown. The README claims `rtk init -g` hooks Claude Code and `rtk init -g --opencode` adds an opencode plugin; nothing was run. Revisit if rtk is wanted.
- **AC-6, answered.** `GET /repos/{o}/{r}/issues/{n}/dependencies/blocked_by` returns an array of issue objects; an open blocker has `state: "open"`. The dependent issue carries `issue_dependencies_summary`. Captured sample in the findings file.
- **AC-7 (usage-limit error sample), skipped by the maintainer.** The usage-limit classifier has no real sample to match on yet.

## What this means for the next milestones

- Keep `qwen3-coder:30b` via opencode @ 32k as the local tier (it already is the default in `sandbox-runner.ts`). No harness change.
- Do not pursue Claude Code→Ollama with `devstral-small-2`; with `qwen3-coder:30b` it works but costs far more time per ticket.
- Open items carried forward: the two unsolved tickets (`ts-02`, `ts-04`), the rtk question, and a real usage-limit sample before the M3 classifier is built.
