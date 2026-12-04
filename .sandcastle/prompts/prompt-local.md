Implement this change in the repository, then commit. Use your tools now — read files, edit files, run bash. Do not just describe a plan.

TASK (issue #{{ISSUE_NUMBER}}): {{ISSUE_TITLE}}
{{RAG_HINT}}
{{ISSUE_BODY}}

MEMORY FROM PREVIOUS RUNS:
{{MEMORY_CONTEXT}}

You are at the root of the repository. Steps:
1. Learn how this project works: read `AGENTS.md`, `CLAUDE.md` or `README.md` if present, and list the files. Use the project's own language, layout and test command. If the docs do not name a test command, infer it from the manifest (`Cargo.toml`, `package.json`, `pyproject.toml`, `go.mod`, `*.csproj` or `*.sln`). Also read `docs/agents/*.md`, `GLOSSARY.md`, and `docs/adr/` if they exist — these carry agent conventions, terminology, and architecture decisions specific to this project.
2. Read the source files the task concerns with your read tool.
3. Make the change with your edit tool.
4. Run the project's tests — fix until they pass.
5. Check `git status`, then commit only your changes, never build output or downloaded dependencies: `git add <files> && git commit -m "<message> (#{{ISSUE_NUMBER}})"`
6. Do NOT push or open a PR.
7. Optional: if you learned a reusable project convention or hit a trap,
   emit `<repo-convention>...</repo-convention>` or `<gotcha>...</gotcha>`
   before the completion line.

When committed, output this exact line alone and stop:
<promise>ISSUE_COMPLETE</promise>

Begin now by reading the project's instructions.
