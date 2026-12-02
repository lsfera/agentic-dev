# M0 eval suite

Small, deterministic coding tickets for the harness × model bake-off (#143). This directory
lives on the long-lived branch `spike/m0-evals` and is never merged to main (PRD, OQ-1).

Ten tickets, five per language, each a one-change task in its own tiny fixture repo:

| Ticket | Kind | What the agent must do |
|---|---|---|
| `ts-01-paginate-total-pages` | bug | `totalPages` rounds down; make a partial last page count |
| `ts-02-compound-durations` | feature | parse `"1h30m"`-style compound durations |
| `ts-03-dedupe-case-insensitive` | feature | case-insensitive dedupe, first occurrence wins |
| `ts-04-lru-ttl` | feature | per-entry TTL with an injectable clock |
| `ts-05-retry-attempts` | bug | `retries: N` means 1 + N attempts; no sleep after the last |
| `dn-01-daterange-overlaps` | bug | inclusive date ranges sharing a boundary day overlap |
| `dn-02-roman-subtractive` | feature | subtractive numerals (`IV`, `CM`) |
| `dn-03-wordwrap-exact-width` | bug | a line may be exactly `width` long |
| `dn-04-money-allocate-remainder` | bug | split cents without losing the remainder |
| `dn-05-csv-quoted-fields` | feature | quoted CSV fields, `""` escapes, unterminated → `FormatException` |

## Anatomy of a ticket

```
tickets/<id>/
  ticket.json    runner, test command, where acceptance tests go
  ISSUE.md       the issue: title + body. This is ALL the agent sees about the task.
  repo/          the fixture project, with its own passing tests
  acceptance/    HIDDEN acceptance tests. Copied in after the agent finishes.
  solution/      a reference fix (overlay on repo/). For validation only; never shown.
```

- **Node/TS** tickets use Node 26 running `.ts` directly (`node --test`), no dependencies.
- **.NET** tickets are a single xunit project on `net11.0` (`Fixture.csproj`), run in the
  sandcastle .NET image built from `.sandcastle/docker/Dockerfile.dotnet` (SDK 11).
- Both use only the images the repo already defines (PRD TR-7).

## Scoring a run (what #143 does)

1. Copy `repo/` into a fresh git repo, commit, and give the agent `ISSUE.md` as the issue.
2. When it finishes, copy `acceptance/` into `acceptanceDest` (`test/` or `Tests/`) and run the
   ticket's test command. Exit 0 = pass.
3. Record pass/fail, iterations, wall-clock time, and duplicate commits = commits on the
   agent's branch beyond the first (PRD, OQ-3).

Acceptance tests are hidden so an agent can't read them or edit them to pass.

## Validating the tickets

```sh
node evals/validate.mjs                  # all tickets, 2 runs per phase
node evals/validate.mjs --only ts-04     # one ticket (substring match)
```

For each ticket, in throwaway copies and run twice each (so it must be deterministic):

| Phase | Setup | Must |
|---|---|---|
| baseline | `repo/` | pass: the fixture is healthy |
| before | `repo/` + `acceptance/` | **fail**: the acceptance tests detect the missing change |
| after | `repo/` + `acceptance/` + `solution/` | **pass**: the change is achievable and correct |

This is AC-1. .NET tickets need Docker and the .NET image:

```sh
docker build -t sandcastle-dotnet:local -f .sandcastle/docker/Dockerfile.dotnet .sandcastle/docker
DOCKER_HOST=unix:///var/run/docker-host.sock node evals/validate.mjs    # inside the devcontainer
```

Bind mounts must be host paths: run from the path-matched mount (ADR-0011), or set
`EVALS_HOST_ROOT` to this repository's host path. `EVALS_DOTNET_IMAGE` overrides the image. A
stale `sandcastle-dotnet:local` (built before the move to SDK 11) fails with `NETSDK1045`:
rebuild it. Scratch space is `evals/.work/` (gitignored); the NuGet cache is kept there between runs.

## Running the bake-off (#143)

```sh
# one-time: images pinned to the repo's current Dockerfiles (tag :m0-evals leaves your :local images alone)
docker build -t sandcastle:m0-evals          -f .sandcastle/docker/Dockerfile .sandcastle/docker
docker build -t sandcastle-opencode:m0-evals -f .sandcastle/docker/Dockerfile.opencode .sandcastle/docker
docker build -t sandcastle-dotnet:m0-evals   -f .sandcastle/docker/Dockerfile.dotnet .sandcastle/docker
docker build -t sandcastle-opencode-dotnet:m0-evals -f evals/docker/Dockerfile.opencode-dotnet \
  --build-arg DOTNET_IMAGE=sandcastle-dotnet:m0-evals evals/docker      # opencode + .NET SDK

# on the host: Ollama running, base models pulled
ollama pull qwen3-coder:30b && ollama pull devstral-small-2
OLLAMA_NUM_PARALLEL=1 ollama serve

# from the path-matched mount (ADR-0011), inside the devcontainer:
DOCKER_HOST=unix:///var/run/docker-host.sock node evals/run.mjs --agent reference --no-record   # plumbing check, no LLM
DOCKER_HOST=unix:///var/run/docker-host.sock node evals/run.mjs --only ts-01 --harness opencode # smoke test one run
DOCKER_HOST=unix:///var/run/docker-host.sock node evals/run.mjs                                 # all 4 combinations x 10 tickets
node evals/run.mjs --report
```

`run.mjs` derives `<model>-ctx32k` / `<model>-ctx64k` in Ollama (`num_ctx`), runs the agent in a
container with only the fixture mounted, then copies the hidden acceptance tests in and scores.
Rows go to `evals/results/results.jsonl`, raw agent output to `evals/results/transcripts/`.
Per-run timeout is 20 minutes (`--timeout-min`). Not part of AC-2 and not wired in: Headroom
(see ADR-0023: it saves paid tokens, and the local tier has none).
