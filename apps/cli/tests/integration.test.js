import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')
const cliEntry = path.join(repoRoot, 'apps/cli/src/index.js')
const bootstrapScript = path.join(repoRoot, 'install.sh')

async function pathExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function createExecutable(filePath, contents) {
  await writeFile(filePath, contents, 'utf8')
  await chmod(filePath, 0o755)
}

async function runProcess(command, args, options = {}) {
  const { cwd, env, allowFailure = false } = options

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: {
        ...process.env,
        ...env
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''

    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
    })

    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
    })

    child.on('error', reject)
    child.on('close', code => {
      const result = {
        code: code ?? 0,
        stdout,
        stderr
      }

      if (code === 0 || allowFailure) {
        resolve(result)
        return
      }

      reject(
        new Error(
          `Command failed (${command} ${args.join(' ')}): ${stderr || stdout || `exit ${code}`}`
        )
      )
    })
  })
}

async function createFixtureRepo(parentDir) {
  const repoDir = path.join(parentDir, 'lawallet-nwc')

  await mkdir(path.join(repoDir, 'apps/web'), { recursive: true })
  await mkdir(path.join(repoDir, 'apps/docs'), { recursive: true })
  await mkdir(path.join(repoDir, 'packages/openapi'), { recursive: true })

  await writeFile(
    path.join(repoDir, 'pnpm-workspace.yaml'),
    "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
    'utf8'
  )
  await writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: 'lawallet-fixture',
        private: true,
        packageManager: 'pnpm@11.26.0'
      },
      null,
      2
    ),
    'utf8'
  )
  await writeFile(
    path.join(repoDir, 'docker-compose.yml'),
    "version: '3.8'\nservices: {}\n",
    'utf8'
  )
  await writeFile(
    path.join(repoDir, 'apps/web/package.json'),
    JSON.stringify(
      {
        name: '@lawallet-nwc/web',
        private: true,
        scripts: {
          start: 'next start',
          build: 'next build'
        }
      },
      null,
      2
    ),
    'utf8'
  )
  await writeFile(
    path.join(repoDir, 'apps/docs/package.json'),
    JSON.stringify(
      {
        name: '@lawallet-nwc/docs',
        private: true,
        scripts: {
          start: 'next start',
          build: 'next build'
        }
      },
      null,
      2
    ),
    'utf8'
  )
  await writeFile(
    path.join(repoDir, 'packages/openapi/package.json'),
    JSON.stringify(
      {
        name: '@lawallet-nwc/openapi',
        private: true,
        scripts: {
          start: 'node server.js',
          build: 'tsc -p tsconfig.json'
        }
      },
      null,
      2
    ),
    'utf8'
  )

  return repoDir
}

async function createFakeTools(parentDir, options = {}) {
  const fakeBinDir = path.join(parentDir, 'fake-bin')
  const homeDir = path.join(parentDir, 'home')
  const toolStateDir = path.join(parentDir, 'tool-state')

  await mkdir(fakeBinDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await mkdir(toolStateDir, { recursive: true })

  await createExecutable(
    path.join(fakeBinDir, 'git'),
    `#!/usr/bin/env bash
set -euo pipefail

if [[ "\${1:-}" == "clone" ]]; then
  src="\${2:?}"
  dest="\${3:?}"
  mkdir -p "$(dirname "$dest")"
  cp -R "$src" "$dest"
  exit 0
fi

echo "unsupported fake git invocation: $*" >&2
exit 1
`
  )

  await createExecutable(
    path.join(fakeBinDir, 'pnpm'),
    `#!/usr/bin/env bash
set -euo pipefail

command="\${1:-}"

case "$command" in
  install)
    mkdir -p "$PWD/node_modules" "$PWD/apps/web/node_modules"
    exit 0
    ;;
  exec)
    if [[ "\${2:-}" == "prisma" && "\${3:-}" == "migrate" && "\${4:-}" == "deploy" ]]; then
      exit 0
    fi
    ;;
  build)
    mkdir -p "$PWD/.next"
    exit 0
    ;;
  start)
    exec /bin/sleep 300
    ;;
esac

echo "unsupported fake pnpm invocation: $*" >&2
exit 1
`
  )

  await createExecutable(
    path.join(fakeBinDir, 'pg_isready'),
    `#!/usr/bin/env bash
exit 0
`
  )

  await createExecutable(
    path.join(fakeBinDir, 'psql'),
    `#!/usr/bin/env bash
set -euo pipefail

sql="\${*: -1}"
flag="${toolStateDir}/native-db-created"

if [[ "$sql" == *"SELECT 1 FROM pg_database"* ]]; then
  if [[ -f "$flag" ]]; then
    printf '1\\n'
  fi
  exit 0
fi

if [[ "$sql" == *"CREATE DATABASE"* ]]; then
  mkdir -p "$(dirname "$flag")"
  : > "$flag"
  exit 0
fi

exit 0
`
  )

  for (const command of [
    'brew',
    'apt-get',
    'dnf',
    'yum',
    'pacman',
    'apk',
    'systemctl',
    'service',
    'rc-service',
    'postgresql-setup'
  ]) {
    await createExecutable(
      path.join(fakeBinDir, command),
      `#!/usr/bin/env bash
exit 0
`
    )
  }

  await createExecutable(
    path.join(fakeBinDir, 'sudo'),
    `#!/usr/bin/env bash
set -euo pipefail

if [[ "\${1:-}" == "-u" ]]; then
  shift 2
fi

exec "$@"
`
  )

  await createExecutable(
    path.join(fakeBinDir, 'runuser'),
    `#!/usr/bin/env bash
set -euo pipefail

if [[ "\${1:-}" == "-u" ]]; then
  shift 2
fi

if [[ "\${1:-}" == "--" ]]; then
  shift
fi

exec "$@"
`
  )

  if (options.includeDocker) {
    await createExecutable(
      path.join(fakeBinDir, 'docker'),
      `#!/usr/bin/env bash
set -euo pipefail

pid_file="$PWD/.lawallet/fake-docker.pid"
mkdir -p "$PWD/.lawallet"

parse_port() {
  sed -n 's/^PORT=\\([0-9][0-9]*\\)$/\\1/p' "$PWD/.env" | head -n 1
}

case "\${1:-}" in
  info)
    exit 0
    ;;
  compose)
    case "\${2:-}" in
      version)
        printf 'Docker Compose version v2\\n'
        exit 0
        ;;
      up)
        if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
          exit 0
        fi
        /bin/sleep 300 >/dev/null 2>&1 &
        echo $! > "$pid_file"
        exit 0
        ;;
      ps)
        if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
          printf '[{"Name":"lawallet-web","Service":"web","State":"running"},{"Name":"lawallet-docs","Service":"docs","State":"running"},{"Name":"lawallet-openapi","Service":"openapi","State":"running"},{"Name":"lawallet-postgres","Service":"postgres","State":"running"}]\\n'
        else
          printf '[]\\n'
        fi
        exit 0
        ;;
      stop)
        if [[ -f "$pid_file" ]]; then
          kill "$(cat "$pid_file")" 2>/dev/null || true
          rm -f "$pid_file"
        fi
        exit 0
        ;;
    esac
    ;;
esac

echo "unsupported fake docker invocation: $*" >&2
exit 1
`
    )
  }

  if (options.includeNpm) {
    await createExecutable(
      path.join(fakeBinDir, 'npm'),
      `#!/usr/bin/env bash
set -euo pipefail

if [[ "\${1:-}" == "install" && "\${2:-}" == "--global" ]]; then
  prefix_dir=''
  shift 2

  while [[ "$#" -gt 0 ]]; do
    case "\${1:-}" in
      --prefix)
        prefix_dir="\${2:?}"
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done

  if [[ -z "$prefix_dir" ]]; then
    echo "fake npm expected --prefix" >&2
    exit 1
  fi

  mkdir -p "$prefix_dir/bin"

  cat > "$prefix_dir/bin/lawallet" <<'EOF'
#!/usr/bin/env bash
exec "$LAWALLET_TEST_NODE_BIN" "$LAWALLET_TEST_CLI_SRC" "$@"
EOF
  chmod +x "$prefix_dir/bin/lawallet"
  exit 0
fi

echo "unsupported fake npm invocation: $*" >&2
exit 1
`
    )
  }

  return {
    fakeBinDir,
    homeDir,
    toolStateDir
  }
}

function buildTestEnv(fakeTools) {
  return {
    HOME: fakeTools.homeDir,
    PATH: `${fakeTools.fakeBinDir}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    LAWALLET_TEST_NODE_BIN: process.execPath,
    LAWALLET_TEST_CLI_SRC: cliEntry,
    LAWALLET_SKIP_HTTP_WAIT: 'true'
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

test(
  'CLI install exercises the Docker flow and service lifecycle',
  { timeout: 30_000 },
  async t => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), 'lawallet-cli-docker-')
    )
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true })
    })

    const fixtureRoot = path.join(tempRoot, 'fixture')
    await mkdir(fixtureRoot, { recursive: true })
    const fixtureRepo = await createFixtureRepo(fixtureRoot)
    const fakeTools = await createFakeTools(tempRoot, { includeDocker: true })
    const env = buildTestEnv(fakeTools)
    const appPort = 38181
    const docsPort = 33101
    const openapiPort = 35101
    const postgresPort = 45432

    const install = await runProcess(
      process.execPath,
      [
        cliEntry,
        'install',
        '--mode',
        'docker',
        '--yes',
        '--dir',
        './installs',
        '--repo',
        fixtureRepo,
        '--app-port',
        String(appPort),
        '--docs-port',
        String(docsPort),
        '--openapi-port',
        String(openapiPort),
        '--postgres-port',
        String(postgresPort)
      ],
      {
        cwd: tempRoot,
        env
      }
    )

    assert.match(install.stdout, /Mode: docker/)
    assert.match(
      install.stdout,
      new RegExp(`web: http://127\\.0\\.0\\.1:${appPort}`)
    )
    assert.match(
      install.stdout,
      new RegExp(`docs: http://127\\.0\\.0\\.1:${docsPort}`)
    )
    assert.match(
      install.stdout,
      new RegExp(`openapi: http://127\\.0\\.0\\.1:${openapiPort}`)
    )

    const installedRepo = path.join(tempRoot, 'installs', 'lawallet-nwc')
    const state = await readJson(
      path.join(installedRepo, '.lawallet', 'install-state.json')
    )
    const rootEnv = await readFile(path.join(installedRepo, '.env'), 'utf8')
    const webEnv = await readFile(
      path.join(installedRepo, 'apps/web/.env'),
      'utf8'
    )

    assert.equal(state.mode, 'docker')
    assert.equal(state.app.port, appPort)
    assert.equal(state.services.docs.port, docsPort)
    assert.equal(state.services.openapi.port, openapiPort)
    assert.equal(state.postgres.port, postgresPort)
    assert.match(rootEnv, new RegExp(`^PORT=${appPort}$`, 'm'))
    assert.match(rootEnv, new RegExp(`^DOCS_PORT=${docsPort}$`, 'm'))
    assert.match(rootEnv, new RegExp(`^OPENAPI_PORT=${openapiPort}$`, 'm'))
    assert.match(rootEnv, new RegExp(`^POSTGRES_PORT=${postgresPort}$`, 'm'))
    assert.match(rootEnv, /^NWC_VAULT_SECRET=.{32,}$/m)
    // Sign-in is accepted on the one address the install was given, and
    // LAN-looking request hosts are not trusted wholesale.
    assert.match(
      rootEnv,
      new RegExp(`^PUBLIC_URL=http://127\\.0\\.0\\.1:${appPort}$`, 'm')
    )
    assert.doesNotMatch(rootEnv, /NIP98_ALLOW_LAN_ORIGINS/)
    assert.match(webEnv, new RegExp(`^PORT="${appPort}"$`, 'm'))
    assert.match(
      webEnv,
      new RegExp(`^PUBLIC_URL="http://127\\.0\\.0\\.1:${appPort}"$`, 'm')
    )
    assert.match(webEnv, /^NWC_VAULT_SECRET=".{32,}"$/m)
    assert.equal(state.nwcVaultSecret.length >= 32, true)

    const serviceStatus = await runProcess(
      process.execPath,
      [
        cliEntry,
        'service',
        'status',
        '--cwd',
        path.join(installedRepo, 'apps/web')
      ],
      {
        env
      }
    )
    assert.match(serviceStatus.stdout, /Mode: docker/)
    assert.match(serviceStatus.stdout, /Containers:/)
    assert.match(serviceStatus.stdout, /docs:/)
    assert.match(serviceStatus.stdout, /openapi:/)

    const stop = await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )
    assert.match(stop.stdout, /Mode: docker/)
    assert.equal(
      await pathExists(
        path.join(installedRepo, '.lawallet', 'fake-docker.pid')
      ),
      false
    )

    const restart = await runProcess(
      process.execPath,
      [cliEntry, 'service', 'restart', '--cwd', installedRepo],
      {
        env
      }
    )
    assert.match(restart.stdout, /lawallet-openapi/)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )
  }
)

test('CLI install refuses a public URL it could not write to .env as it is', async t => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-url-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  for (const [url, message] of [
    ['wallet.example.com', /must be an http\(s\) address/],
    ['https://a$HOME.example.com', /may only have letters/],
    ['https://a`id`.example.com', /may only have letters/]
  ]) {
    const install = await runProcess(
      process.execPath,
      [cliEntry, 'install', '--yes', '--public-url', url],
      // No git, docker or pnpm to find: if the check is ever missing, this must
      // not turn into a real install.
      { cwd: tempRoot, allowFailure: true, env: { PATH: tempRoot } }
    )
    assert.notEqual(install.code, 0, url)
    assert.match(install.stderr + install.stdout, message)
  }
  assert.deepEqual(await readdir(tempRoot), [])
})

test(
  'CLI install exercises the native Postgres flow and service lifecycle',
  { timeout: 30_000 },
  async t => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), 'lawallet-cli-native-')
    )
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true })
    })

    const fixtureRoot = path.join(tempRoot, 'fixture')
    await mkdir(fixtureRoot, { recursive: true })
    const fixtureRepo = await createFixtureRepo(fixtureRoot)
    const fakeTools = await createFakeTools(tempRoot)
    const env = buildTestEnv(fakeTools)
    const appPort = 38182
    const docsPort = 33102
    const openapiPort = 35102

    const install = await runProcess(
      process.execPath,
      [
        cliEntry,
        'install',
        '--mode',
        'native',
        '--yes',
        '--dir',
        './native-installs',
        '--repo',
        fixtureRepo,
        '--app-port',
        String(appPort),
        '--docs-port',
        String(docsPort),
        '--openapi-port',
        String(openapiPort)
      ],
      {
        cwd: tempRoot,
        env
      }
    )

    assert.match(install.stdout, /Mode: native/)
    assert.match(install.stdout, /Services:/)

    const installedRepo = path.join(tempRoot, 'native-installs', 'lawallet-nwc')
    const state = await readJson(
      path.join(installedRepo, '.lawallet', 'install-state.json')
    )
    const webPidFile = path.join(installedRepo, '.lawallet', 'lawallet-web.pid')
    const docsPidFile = path.join(
      installedRepo,
      '.lawallet',
      'lawallet-docs.pid'
    )
    const openapiPidFile = path.join(
      installedRepo,
      '.lawallet',
      'lawallet-openapi.pid'
    )
    const webEnv = await readFile(
      path.join(installedRepo, 'apps/web/.env'),
      'utf8'
    )

    assert.equal(state.mode, 'native')
    assert.equal(state.app.port, appPort)
    assert.equal(state.services.docs.port, docsPort)
    assert.equal(state.services.openapi.port, openapiPort)
    assert.equal(await pathExists(webPidFile), true)
    assert.equal(await pathExists(docsPidFile), true)
    assert.equal(await pathExists(openapiPidFile), true)
    assert.match(webEnv, /^NODE_ENV="production"$/m)
    assert.match(webEnv, /^NWC_VAULT_SECRET=".{32,}"$/m)
    assert.equal(state.nwcVaultSecret.length >= 32, true)

    const status = await runProcess(
      process.execPath,
      [
        cliEntry,
        'service',
        'status',
        '--cwd',
        path.join(installedRepo, 'apps/web')
      ],
      {
        env
      }
    )
    assert.match(status.stdout, /Mode: native/)
    assert.match(status.stdout, /Database ready: yes/)
    assert.match(status.stdout, /docs: running/)
    assert.match(status.stdout, /openapi: running/)

    const restart = await runProcess(
      process.execPath,
      [cliEntry, 'service', 'restart', '--cwd', installedRepo],
      {
        env
      }
    )
    assert.match(restart.stdout, /web: running/)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )

    const stopped = await runProcess(
      process.execPath,
      [cliEntry, 'service', 'status', '--cwd', installedRepo],
      {
        env
      }
    )
    assert.match(stopped.stdout, /web: stopped/)
    assert.equal(await pathExists(webPidFile), false)
    assert.equal(await pathExists(docsPidFile), false)
    assert.equal(await pathExists(openapiPidFile), false)
  }
)

test(
  'standalone install.sh installs the CLI and defaults install location to the current directory',
  { timeout: 30_000 },
  async t => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), 'lawallet-cli-bootstrap-')
    )
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true })
    })

    const fixtureRoot = path.join(tempRoot, 'fixture')
    await mkdir(fixtureRoot, { recursive: true })
    const fixtureRepo = await createFixtureRepo(fixtureRoot)
    const fakeTools = await createFakeTools(tempRoot, {
      includeDocker: true,
      includeNpm: true
    })
    const env = {
      ...buildTestEnv(fakeTools),
      LAWALLET_CLI_NPM_SPEC: path.join(repoRoot, 'apps/cli'),
      LAWALLET_REPO_URL: fixtureRepo,
      LAWALLET_INSTALL_SKIP_PROFILE: 'true'
    }
    const appPort = 38183
    const docsPort = 33103
    const openapiPort = 35103
    const postgresPort = 45433

    const bootstrap = await runProcess(
      'bash',
      [
        bootstrapScript,
        '--mode',
        'docker',
        '--yes',
        '--app-port',
        String(appPort),
        '--docs-port',
        String(docsPort),
        '--openapi-port',
        String(openapiPort),
        '--postgres-port',
        String(postgresPort)
      ],
      {
        cwd: tempRoot,
        env
      }
    )

    const installedRepo = path.join(tempRoot, 'lawallet-nwc')
    const installedCliPath = path.join(
      fakeTools.homeDir,
      '.lawallet',
      'bin',
      'lawallet'
    )
    const state = await readJson(
      path.join(installedRepo, '.lawallet', 'install-state.json')
    )

    assert.match(bootstrap.stdout, /Installing LaWallet CLI package/)
    assert.match(bootstrap.stdout, /Running `lawallet install`\./)
    assert.match(bootstrap.stdout, /Mode: docker/)
    assert.equal(await pathExists(installedCliPath), true)
    assert.equal(state.mode, 'docker')
    assert.equal(state.app.port, appPort)
    assert.equal(state.services.docs.port, docsPort)
    assert.equal(state.services.openapi.port, openapiPort)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )
  }
)
