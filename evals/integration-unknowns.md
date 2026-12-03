# M0 integration unknowns (#144)

Status: AC-4 and AC-6 answered. AC-5 and AC-7 skipped by the maintainer (see the end).

## AC-4: does opencode load SKILL.md, and from where?

**Yes.** opencode 1.19.5 (the version pinned in `Dockerfile.opencode`), checked in a container with one skill planted at each candidate path and listed with `opencode debug skill`. All six were found:

| Scope | Path | Loaded |
|---|---|---|
| project | `<cwd>/.opencode/skill/<name>/SKILL.md` | yes |
| project | `<cwd>/.claude/skills/<name>/SKILL.md` | yes |
| project | `<cwd>/.agents/skills/<name>/SKILL.md` | yes |
| global | `~/.config/opencode/skill/<name>/SKILL.md` | yes |
| global | `~/.claude/skills/<name>/SKILL.md` | yes |
| global | `~/.agents/skills/<name>/SKILL.md` | yes |

Evidence from a real run (opencode + `qwen3-coder:30b` @ 32k, Ollama): asked to load `proj-claude-skill` (only present under `.claude/skills`), the model called the `skill` tool (`input: {"name":"proj-claude-skill"}`), got the skill body back with `Base directory ... /work/.claude/skills/proj-claude-skill`, and answered `proj-claude-skill-LOADED`.

Notes: the skill needs `name` and `description` frontmatter (without a description it is not offered to the model). `skills.paths` / `skills.urls` in `opencode.json` add more locations. `OPENCODE_DISABLE_EXTERNAL_SKILLS=1` and `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1` switch off the `~/.claude` and `~/.agents` scans. **Consequence for the factory:** skills installed for Claude Code (`.claude/skills`) are visible to opencode as-is; no copy step is needed.

## AC-6: the native `blocked_by` dependencies API

Captured on a throwaway issue pair in this repo (#196 blocker, open; #197 dependent; both closed afterwards, dependency removed). Request: `GET /repos/lsfera/agentic-dev/issues/197/dependencies/blocked_by`. HTTP 200, `X-GitHub-Api-Version-Selected: 2022-11-28`.

The body is an **array of full issue objects** (the blockers). Trimmed to the fields a consumer needs (the full objects also carry the whole `user` and `repository` blocks, about 6 KB each):

```json
[{"id":6751992157,"issue_dependencies_summary":{"blocked_by":0,"blocking":1,"total_blocked_by":0,"total_blocking":1},"number":196,"repository_full_name":"lsfera/agentic-dev","state":"open","state_reason":null,"title":"[throwaway] #144 blocked_by capture: blocker"}]
```

- An open blocker has `"state": "open"`; a closed one would carry `"state": "closed"` (the endpoint lists blockers regardless of state, so the consumer filters on `state`).
- The dependent issue itself carries a summary: `"issue_dependencies_summary": {"blocked_by":1,"blocking":0,"total_blocked_by":1,"total_blocking":0}` (from `GET /repos/.../issues/197`), which is enough to tell "has blockers" without a second call.
- Create: `POST .../issues/{n}/dependencies/blocked_by` with body `{"issue_id": <blocker's numeric id>}` (the REST `id`, not the issue number). Remove: `DELETE .../issues/{n}/dependencies/blocked_by/{issue_id}`.
- Not captured: a closed-blocker response and cross-repo blockers.

## Skipped (maintainer decision)

- **AC-5 (rtk hooks):** not done. rtk installs via `curl ... | sh` from github.com/rtk-ai/rtk; the sandbox refused to run that unreviewed install script. README facts (not verified by a run): `rtk init -g` is a hook for Claude Code, `rtk init -g --opencode` is a plugin for opencode 1.18.29+ (we pin 1.19.5), verify with `rtk gain`; no project-local flag and no statement about non-Anthropic backends.
- **AC-7 (usage-limit error sample):** needs the maintainer's Claude seat to actually hit the Pro usage limit with `claudeCode`; not something to trigger deliberately.

Both were skipped on the maintainer's decision, so #144 closed with AC-4 and AC-6 only. Consequence: nothing in M0 shows whether rtk hooks into either harness (revisit if rtk is wanted later), and the usage-limit classifier (M3+) has no real sample to match on yet.
