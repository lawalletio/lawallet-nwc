#!/usr/bin/env bash

set -euo pipefail

LAWALLET_HOME="${LAWALLET_HOME:-${HOME:+${HOME}/.lawallet}}"
LAWALLET_HOME="${LAWALLET_HOME:-$PWD/.lawallet}"
# The release this script installs. scripts/release.mjs rewrites this line with
# every version bump, so the copy on main always names the latest release.
LAWALLET_VERSION="${LAWALLET_VERSION:-2.12.0}"
# Run the CLI from a local checkout instead of downloading it (CLI development).
LAWALLET_CLI_DIR="${LAWALLET_CLI_DIR:-}"
LAWALLET_CLI_ARCHIVE_URL="${LAWALLET_CLI_ARCHIVE_URL:-https://github.com/lawalletio/lawallet-nwc/archive/refs/tags/v${LAWALLET_VERSION}.tar.gz}"
LAWALLET_INSTALL_NODE_VERSION="${LAWALLET_INSTALL_NODE_VERSION:-24.22.1}"
LAWALLET_MIN_NODE_VERSION="${LAWALLET_MIN_NODE_VERSION:-20.13.0}"
LAWALLET_INSTALL_SKIP_PROFILE="${LAWALLET_INSTALL_SKIP_PROFILE:-false}"
LAWALLET_INSTALL_SKIP_RUN="${LAWALLET_INSTALL_SKIP_RUN:-false}"
LAWALLET_INSTALL_FORCE_NODE_DOWNLOAD="${LAWALLET_INSTALL_FORCE_NODE_DOWNLOAD:-false}"

BIN_DIR="${LAWALLET_HOME}/bin"
ENV_FILE="${LAWALLET_HOME}/env"
RUNTIME_ROOT="${LAWALLET_HOME}/runtime"

TEMP_DIR=""

cleanup() {
  if [ -n "${TEMP_DIR}" ]; then
    rm -rf "${TEMP_DIR}"
  fi
}

log() {
  printf '==> %s\n' "$1"
}

warn() {
  printf 'Warning: %s\n' "$1" >&2
}

fail() {
  printf 'LaWallet installer error: %s\n' "$1" >&2
  exit 1
}

command_exists() {
  command -v "$1" >/dev/null 2>&1
}

is_true() {
  case "${1:-}" in
    1|true|TRUE|yes|YES|on|ON)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

require_command() {
  local command_name="$1"

  if ! command_exists "${command_name}"; then
    fail "Missing required command: ${command_name}"
  fi
}

check_node_version() {
  local node_bin="$1"

  LAWALLET_MIN_NODE_VERSION="${LAWALLET_MIN_NODE_VERSION}" "${node_bin}" -e '
const parse = value => value.split(".").map(part => Number.parseInt(part, 10) || 0)
const current = parse(process.versions.node)
const minimum = parse(process.env.LAWALLET_MIN_NODE_VERSION || "20.13.0")

for (let index = 0; index < Math.max(current.length, minimum.length); index += 1) {
  const currentPart = current[index] || 0
  const minimumPart = minimum[index] || 0

  if (currentPart > minimumPart) {
    process.exit(0)
  }

  if (currentPart < minimumPart) {
    process.exit(1)
  }
}

process.exit(0)
'
}

detect_node_platform() {
  case "$(uname -s)" in
    Darwin)
      printf 'darwin'
      ;;
    Linux)
      printf 'linux'
      ;;
    *)
      fail "Only macOS and Linux are supported by this installer."
      ;;
  esac
}

detect_node_arch() {
  case "$(uname -m)" in
    x86_64|amd64)
      printf 'x64'
      ;;
    arm64|aarch64)
      printf 'arm64'
      ;;
    *)
      fail "Unsupported CPU architecture: $(uname -m)"
      ;;
  esac
}

download_to_file() {
  local url="$1"
  local destination="$2"

  if command_exists curl; then
    # `file` is for a local archive (tests); a redirect may only go to https.
    curl -fsSL --proto '=https,file' --proto-redir '=https' --tlsv1.2 \
      "${url}" -o "${destination}"
    return
  fi

  if command_exists wget; then
    wget -qO "${destination}" "${url}"
    return
  fi

  fail "curl or wget is required to download the bundled Node.js runtime."
}

sha256_of() {
  if command_exists sha256sum; then
    sha256sum "$1" | cut -d' ' -f1
  elif command_exists shasum; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    fail "sha256sum or shasum is required to verify the Node.js download."
  fi
}

# Checksums of the official tarballs for the pinned Node.js version, copied
# from https://nodejs.org/dist/v24.22.1/SHASUMS256.txt. Change them together
# with LAWALLET_INSTALL_NODE_VERSION.
pinned_node_sha256() {
  case "$1" in
    node-v24.22.1-darwin-arm64)
      printf '654ba79de6155647e22321932b45f2a1ccb705976cc337c9b8e278beb085a628'
      ;;
    node-v24.22.1-darwin-x64)
      printf '65e450f90a6eaacd5000f611861c4ce65fadc87f813795dc4ed0c0e5f2fca2d4'
      ;;
    node-v24.22.1-linux-arm64)
      printf 'dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e'
      ;;
    node-v24.22.1-linux-x64)
      printf '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6'
      ;;
  esac
}

verify_node_archive() {
  local archive_path="$1"
  local runtime_name="$2"
  local expected actual

  expected="$(pinned_node_sha256 "${runtime_name}")"

  if [ -z "${expected}" ]; then
    # Another version was asked for: the list published next to the tarball is
    # the best reference left. It catches a corrupt or truncated download, not
    # a tampered origin.
    download_to_file \
      "https://nodejs.org/dist/v${LAWALLET_INSTALL_NODE_VERSION}/SHASUMS256.txt" \
      "${archive_path}.sums"
    expected="$(awk -v name="${runtime_name}.tar.xz" '$2 == name { print $1 }' "${archive_path}.sums")"
  fi

  actual="$(sha256_of "${archive_path}")"

  if [ -z "${expected}" ] || [ "${expected}" != "${actual}" ]; then
    fail "Checksum mismatch for ${runtime_name}.tar.xz (expected ${expected:-none}, got ${actual}). Nothing was installed."
  fi
}

install_bundled_node() {
  local platform arch runtime_name node_dir archive_url archive_path

  require_command tar

  platform="$(detect_node_platform)"
  arch="$(detect_node_arch)"
  runtime_name="node-v${LAWALLET_INSTALL_NODE_VERSION}-${platform}-${arch}"
  node_dir="${RUNTIME_ROOT}/${runtime_name}"

  if [ -x "${node_dir}/bin/node" ]; then
    NODE_BIN="${node_dir}/bin/node"
    NODE_BIN_DIR="${node_dir}/bin"
    return
  fi

  archive_url="https://nodejs.org/dist/v${LAWALLET_INSTALL_NODE_VERSION}/${runtime_name}.tar.xz"
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lawallet-install.XXXXXX")"
  archive_path="${TEMP_DIR}/${runtime_name}.tar.xz"

  mkdir -p "${RUNTIME_ROOT}"

  log "Installing bundled Node.js v${LAWALLET_INSTALL_NODE_VERSION}"
  download_to_file "${archive_url}" "${archive_path}"
  verify_node_archive "${archive_path}" "${runtime_name}"
  rm -rf "${node_dir}.tmp"
  mkdir -p "${node_dir}.tmp"
  tar --no-same-owner -xf "${archive_path}" -C "${node_dir}.tmp" --strip-components=1
  rm -rf "${node_dir}"
  mv "${node_dir}.tmp" "${node_dir}"
  rm -rf "${TEMP_DIR}"

  NODE_BIN="${node_dir}/bin/node"
  NODE_BIN_DIR="${node_dir}/bin"
}

select_node_runtime() {
  if ! is_true "${LAWALLET_INSTALL_FORCE_NODE_DOWNLOAD}" &&
    command_exists node &&
    check_node_version "$(command -v node)"; then
    NODE_BIN="$(command -v node)"
    NODE_BIN_DIR="$(dirname "${NODE_BIN}")"
    return
  fi

  if command_exists node && ! check_node_version "$(command -v node)"; then
    warn "Node.js $(node -v 2>/dev/null || printf 'unknown') is installed, but LaWallet needs ${LAWALLET_MIN_NODE_VERSION}+ for the CLI bootstrap."
  fi

  install_bundled_node
}

write_env_file() {
  mkdir -p "${LAWALLET_HOME}" "${BIN_DIR}"

  cat > "${ENV_FILE}" <<EOF
export LAWALLET_HOME="${LAWALLET_HOME}"
if [ -d "${BIN_DIR}" ]; then
  export PATH="${BIN_DIR}:\$PATH"
fi
EOF
}

detect_profile_file() {
  if [ -n "${LAWALLET_PROFILE:-}" ]; then
    printf '%s' "${LAWALLET_PROFILE}"
    return
  fi

  case "$(basename "${SHELL:-}")" in
    zsh)
      printf '%s/.zshrc' "${HOME}"
      ;;
    bash)
      if [ "$(detect_node_platform)" = 'darwin' ]; then
        printf '%s/.bash_profile' "${HOME}"
      else
        printf '%s/.bashrc' "${HOME}"
      fi
      ;;
    *)
      printf '%s/.profile' "${HOME}"
      ;;
  esac
}

persist_path_update() {
  local profile_file

  if is_true "${LAWALLET_INSTALL_SKIP_PROFILE}"; then
    return
  fi

  profile_file="$(detect_profile_file)"
  mkdir -p "$(dirname "${profile_file}")"
  touch "${profile_file}"

  if grep -Fq '# >>> lawallet >>>' "${profile_file}"; then
    return
  fi

  cat >> "${profile_file}" <<EOF

# >>> lawallet >>>
if [ -f "${ENV_FILE}" ]; then
  . "${ENV_FILE}"
fi
# <<< lawallet <<<
EOF

  log "Updated ${profile_file} so 'lawallet' is available in new shells"
}

install_cli() {
  local cli_dir

  mkdir -p "${BIN_DIR}"

  if [ -n "${LAWALLET_CLI_DIR}" ]; then
    cli_dir="${LAWALLET_CLI_DIR}"
    log "Using the LaWallet CLI at ${cli_dir}"
  else
    require_command tar

    cli_dir="${LAWALLET_HOME}/cli/v${LAWALLET_VERSION}"
    TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lawallet-install.XXXXXX")"

    # The CLI has no dependencies, so it runs straight from the release's
    # source archive: no package registry involved. GitHub names the archive
    # root lawallet-nwc-<version>; only apps/cli is unpacked.
    log "Installing LaWallet CLI v${LAWALLET_VERSION}"
    download_to_file "${LAWALLET_CLI_ARCHIVE_URL}" "${TEMP_DIR}/source.tar.gz"
    rm -rf "${cli_dir}.tmp"
    mkdir -p "${cli_dir}.tmp"
    tar --no-same-owner -xzf "${TEMP_DIR}/source.tar.gz" -C "${cli_dir}.tmp" \
      --strip-components=3 "lawallet-nwc-${LAWALLET_VERSION}/apps/cli"
    rm -rf "${cli_dir}"
    mv "${cli_dir}.tmp" "${cli_dir}"
    rm -rf "${TEMP_DIR}"
  fi

  if [ ! -f "${cli_dir}/src/index.js" ]; then
    fail "Expected the CLI entrypoint at ${cli_dir}/src/index.js."
  fi

  cat > "${BIN_DIR}/lawallet" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PATH="${NODE_BIN_DIR}:\$PATH"
exec "${NODE_BIN}" "${cli_dir}/src/index.js" "\$@"
EOF
  chmod +x "${BIN_DIR}/lawallet"
}

print_success_summary() {
  printf '\nLaWallet CLI is installed.\n'
  printf 'CLI path: %s\n' "${BIN_DIR}/lawallet"
  printf 'CLI version: %s\n' "${LAWALLET_CLI_DIR:-v${LAWALLET_VERSION}}"

  if is_true "${LAWALLET_INSTALL_SKIP_PROFILE}"; then
    printf 'Add this to your shell before using the CLI manually:\n'
    printf '  export PATH="%s:$PATH"\n' "${BIN_DIR}"
  else
    printf 'Open a new shell or run this now if you want the command immediately:\n'
    printf '  export PATH="%s:$PATH"\n' "${BIN_DIR}"
  fi
}

main() {
  trap cleanup EXIT
  select_node_runtime
  write_env_file
  install_cli
  persist_path_update
  export PATH="${BIN_DIR}:${PATH}"

  print_success_summary

  if is_true "${LAWALLET_INSTALL_SKIP_RUN}"; then
    printf '\nSkipping `lawallet install` because LAWALLET_INSTALL_SKIP_RUN=true.\n'
    exit 0
  fi

  printf '\nRunning `lawallet install`.\n'
  exec "${BIN_DIR}/lawallet" install "$@"
}

# Tests source this file to call single functions.
if ! is_true "${LAWALLET_INSTALL_SOURCE_ONLY:-false}"; then
  main "$@"
fi
