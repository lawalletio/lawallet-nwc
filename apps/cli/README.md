# LaWallet CLI

Global CLI entrypoint for bootstrapping and managing a local LaWallet install.

## Standalone bootstrap

The repo-root installer is designed to be hosted and fetched directly:

```bash
curl -fsSL https://raw.githubusercontent.com/lawalletio/lawallet-nwc/main/install.sh | bash
curl -fsSL https://raw.githubusercontent.com/lawalletio/lawallet-nwc/main/install.sh | \
  bash -s -- --mode docker --yes
```

By default that script:

- downloads the CLI of the release it pins (`LAWALLET_VERSION`) from that
  release's source archive on GitHub into `~/.lawallet/cli` — the CLI has no
  dependencies, so no package registry is involved
- downloads a bundled Node.js runtime if the machine does not already have a
  compatible one, and refuses it unless its SHA-256 matches the pinned checksum
- adds `~/.lawallet/bin` to the user's shell profile
- runs `lawallet install`

Useful environment overrides:

```bash
LAWALLET_REPO_URL=https://github.com/lawalletio/lawallet-nwc.git
LAWALLET_VERSION=2.12.0            # another release
LAWALLET_CLI_DIR=/path/to/apps/cli # run a local CLI instead of downloading one
LAWALLET_REPO_REF=main             # what `lawallet install` clones (default: v<version>)
LAWALLET_HOME=$HOME/.lawallet
LAWALLET_INSTALL_SKIP_RUN=true
LAWALLET_INSTALL_SKIP_PROFILE=true
LAWALLET_INSTALL_FORCE_NODE_DOWNLOAD=true
```

## Commands

```bash
lawallet install
lawallet install --dir ~/projects --mode docker
lawallet install --public-url https://wallet.example.com
lawallet install --docs-port 3001 --openapi-port 4501
lawallet service status
lawallet service restart
```

## What `install` does

- prompts for a base install directory
- stops before changing anything if an earlier install in that directory left its
  database behind, or if the images of this release are not published yet
- clones `lawallet-nwc` at the tag of the CLI's own release (`--ref` to override)
- prefers Docker when it is available: runs the published images at that same
  version from `docker-compose.hub.yml` (web and PostgreSQL; Postgres is not
  published on the host)
- otherwise installs workspace dependencies with `pnpm`, installs/runs
  PostgreSQL natively, migrates, builds, and starts web, docs and openapi
- writes `.env`, `apps/web/.env` and `.lawallet/install-state.json` readable by
  the owner only: they hold the database password and the signing/vault keys

An install made by an older CLI built from source with `docker-compose.yml`.
Its state file has no `composeFile`, and `lawallet service` keeps managing it
that way, on its existing Postgres volume.

## Local bootstrap from this repo

From the monorepo root:

```bash
bash ./scripts/install-lawallet-cli.sh
```

That wrapper sets `LAWALLET_CLI_DIR` to the local `apps/cli` and clears
`LAWALLET_REPO_REF` (clone the default branch), then delegates into the same root [`install.sh`](../../install.sh) entrypoint used by the hosted flow.

## Docker smoke test

To verify the bootstrap installer end-to-end inside an isolated Docker-in-Docker
environment:

```bash
bash ./scripts/test-install-cli-docker.sh
```

That builds a disposable Linux runner image, runs the root `install.sh`
bootstrap with the CLI from this checkout, clones the repo, starts the published
web image (at the CLI's version) with Postgres, and checks
`http://127.0.0.1:2288/api/health`.

To debug the runner interactively instead of launching the smoke test:

```bash
bash ./scripts/test-install-cli-docker.sh bash
```
