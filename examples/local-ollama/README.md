# Offline: local Ollama tier

Implement issues with a local Ollama model via [opencode](https://opencode.ai) —
no API cost, fully offline. Quality depends on the model, so it's best for cheap
parallel work, not yet a drop-in for Claude on hard slices.

## Prerequisites

- Ollama on the host, bound to `0.0.0.0:11434` so containers reach it at
  `http://host.docker.internal:11434`.
- A coding model pulled, e.g. `ollama pull qwen3-coder:30b` (keep weights
  ~15–22 GB so RAM stays free for Docker + the sandbox stack).

- A context window big enough for an agent. Ollama's default is small and the agent
  then truncates silently, so start it with e.g. `OLLAMA_CONTEXT_LENGTH=32768`
  (`OLLAMA_HOST=0.0.0.0:11434 OLLAMA_CONTEXT_LENGTH=32768 ollama serve`, or set both in
  the Ollama app). Keep it modest with big models: the KV cache competes with the weights
  for RAM.

## Setup

```bash
cp examples/local-ollama/orchestrator.env .sandcastle/orchestrator.env
cp examples/local-ollama/opencode.json    opencode.json   # repo root; the model map
# then edit .sandcastle/orchestrator.env → set GH_TOKEN
```

`opencode.json` points opencode at the host Ollama and lists the available
models; add a model by pulling it in Ollama and adding it to the `models` map.
`devstral-small-2` (24B, Q4_K_M, ~15 GB) is pre-listed as a lighter alternative
(`ollama pull devstral-small-2`, then `afk local devstral-small-2`).
Verify reachability from a container:

```bash
docker run --rm --add-host=host.docker.internal:host-gateway curlimages/curl \
  -s http://host.docker.internal:11434/api/tags
```

Pushing also needs the author GitHub App: set `GITHUB_APP_ID` and
`GITHUB_APP_PRIVATE_KEY_PATH` ([setup](../../docs/github-token.md#the-two-github-apps)).

## Run

```bash
afk local                       # uses AGENTIC_LOCAL_MODEL
afk local qwen2.5-coder:32b     # override the model for this run
hitl local                      # review between issues
```
