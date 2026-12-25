#!/usr/bin/env bash

# Claude Code SessionStart hook (also safe to run by hand).
#
# Makes sure this checkout — main clone or git worktree — has a usable
# apps/web env file without ever clobbering one a human already configured.
# Worktrees get their own isolated env (ports, DB name, JWT secret) via
# scripts/dev-worktree.mjs, which is idempotent and preserves existing values.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Put the Node version from .nvmrc first on PATH, when nvm has it installed:
# for this script, and (through CLAUDE_ENV_FILE) for every shell command of the
# session. A shell that starts on an older Node otherwise fails in ways that
# look like code errors.
node_version="$(tr -d '[:space:]' 2>/dev/null <"$root/.nvmrc" || true)"
node_bin="${NVM_DIR:-$HOME/.nvm}/versions/node/v${node_version#v}/bin"
if [[ -x "$node_bin/node" ]]; then
  export PATH="$node_bin:$PATH"
  if [[ -n "${CLAUDE_ENV_FILE:-}" ]]; then
    echo "export PATH=\"$node_bin:\$PATH\"" >>"$CLAUDE_ENV_FILE"
  fi
fi

# An env file already exists (hand-written .env or generated .env.local):
# leave everything alone.
if [[ -e "$root/apps/web/.env" || -e "$root/apps/web/.env.local" ]]; then
  exit 0
fi

# No env at all (fresh clone or fresh worktree): materialize one. `env` only
# writes files — it does not install, start docker, or touch the database.
node "$root/scripts/dev-worktree.mjs" env >/dev/null 2>&1 || true
