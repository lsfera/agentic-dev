# Publish the prebuilt outer orchestrator image to GHCR

**Status:** Accepted.

ADR-0014 published the *inner* sandbox images so adopters skip building those.
The *outer* image — the devcontainer the orchestrator itself runs in — was still
built locally on every adopter's machine by `devcontainer up` (base image + the
claude-code / docker-outside-of-docker / node / github-cli features + the
Dockerfile). That is a slow first-run (~2.3 GB, four features) repeated per host.

## Decision

Build the outer image in CI and publish it to GHCR
(`ghcr.io/<owner>/agentic-dev/devcontainer`), multi-arch (`linux/amd64,linux/arm64`).

Because the outer image is a **devcontainer** — its features are applied by the
devcontainer CLI, not by the Dockerfile — a plain `docker build` of
`.devcontainer/Dockerfile` produces a broken image (no node/docker/gh/claude). So
the workflow builds with the **devcontainer CLI** (`devcontainer build --push`),
which layers the features and pushes. Tags mirror the inner-image workflow (semver
/ branch / sha / `latest` on the default branch), via `docker/metadata-action`.

The build uses a dedicated **dockerfile-based** config, `devcontainer.build.json`,
not the runtime `devcontainer.json` (which is docker-compose, for the workspace /
SSH / persist / socket mounts and the path-match). The CLI **rejects
`--platform`/`--push` for compose-based configs** (`--platform or --push not
supported`) — this was caught by the first CI run, which had pointed at the compose
config. The runtime mounts are irrelevant to image content, so `devcontainer.build.json`
mirrors only the `build.dockerfile` + `features`; it must be kept in sync with
`devcontainer.json`'s feature list.

Validated locally: `devcontainer build --config devcontainer.build.json --platform
linux/arm64` succeeds (and on the compose config yields an image with `node`,
`docker`, `gh`, `claude`, and the baked-in `afk`/`hitl` all present).

## Consequences

- Adopters can consume the prebuilt image instead of building locally — either by
  pointing the compose service at it (`image:`) or adding it as a build
  `cacheFrom` source so `devcontainer up` is a cache hit. The dogfood compose file
  keeps its `build:` block (source of truth); consumption is documented, not
  forced, so local development still builds from the Dockerfile.
- A correctness prerequisite surfaced while validating this: `.devcontainer/`
  uses an allowlist `.dockerignore` (`*` then `!Dockerfile` …), so every file the
  Dockerfile `COPY`s must be allowlisted. The `afk` launcher (ADR — baked-in
  command) was missing its `!afk` entry, which broke the devcontainer build; this
  workflow's validation caught and fixed it.
- The arm64 leg builds under QEMU emulation, so the job is slow (generous
  `timeout-minutes`). If it becomes a bottleneck, switch to native per-arch
  runners (`ubuntu-24.04-arm`) with a manifest-merge step. (Done: see the 2026-12-03 addendum.)
- Path-scoped to `.devcontainer/**` on `main`, plus every `v*` tag and manual
  dispatch — kept in a separate workflow from the inner images so a change to one
  image type does not rebuild the other.

## Addendum (2026-12-03): native per-arch builds replace QEMU (#200)

The emulated arm64 leg started crashing while installing Claude Code (`qemu: uncaught target
signal 4 (Illegal instruction)`), in 3 of 16 runs on `main`. The "switch to native per-arch
runners" step anticipated above is now done:

- A `build` matrix builds `linux/amd64` on `ubuntu-latest` and `linux/arm64` on `ubuntu-24.04-arm`,
  with no emulation. Each leg pushes only a staging tag, `build-<run id>-<arch>`.
- A `publish` job, which runs only when both legs succeeded, joins the two with
  `docker buildx imagetools create` under the semver / branch / sha / `latest` tags and checks
  that both platforms are present.
- Pull requests that touch the image definition build both architectures and push nothing.

Consequence: the staging tags accumulate in GHCR. They are not deleted, because the published
manifests refer to the same per-arch images.

This applies to the outer image only. The inner sandbox images (`publish-images.yml`, ADR-0014)
still build arm64 under QEMU.

## Addendum (2026-12-03): what triggers a publish

- A change to `.devcontainer/docker-compose.yml` alone no longer publishes or builds. The compose
  file is not copied into the image. It pins the published digest, so publishing on a digest bump
  produced a new digest to bump to, without end.
- A change under `.claude/commands/` on `main` now publishes. The image bakes those commands
  (ADR-0017), and without this trigger the published copy fell behind.
