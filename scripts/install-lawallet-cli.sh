#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

export LAWALLET_CLI_DIR="${LAWALLET_CLI_DIR:-${REPO_ROOT}/apps/cli}"
# The checkout's version is usually not released yet: clone the default branch
# instead of its tag unless a ref was asked for.
export LAWALLET_REPO_REF="${LAWALLET_REPO_REF-}"
export LAWALLET_REPO_URL="${LAWALLET_REPO_URL:-${LAWALLET_CLI_REPO_URL:-https://github.com/lawalletio/lawallet-nwc.git}}"

exec bash "${REPO_ROOT}/install.sh" "$@"
