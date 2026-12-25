import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')
const cliEntry = path.join(repoRoot, 'apps/cli/src/index.js')
const bootstrapScript = path.join(repoRoot, 'install.sh')
const cliVersion = JSON.parse(
  await readFile(path.join(repoRoot, 'apps/cli/package.json'), 'utf8')
).version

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
  echo "$*" >> "${toolStateDir}/git.log"
  src="\${@: -2:1}"
  dest="\${@: -1}"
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
echo "$sql" >> "${toolStateDir}/psql.log"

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
  manifest)
    if [[ -f "${toolStateDir}/unpublished" ]]; then
      echo "no such manifest: docker.io/\${3}" >&2
      exit 1
    fi
    exit 0
    ;;
  volume)
    cat "${toolStateDir}/volumes" 2>/dev/null || true
    exit 0
    ;;
  compose)
    echo "$*" >> "${toolStateDir}/docker.log"
    if [[ "\${2:-}" == "-f" ]]; then
      set -- compose "\${@:4}"
    fi
    case "\${2:-}" in
      version)
        printf 'Docker Compose version v2\\n'
        exit 0
        ;;
      up)
        if [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
          exit 0
        fi
        project="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$PWD/.env")"
        echo "\${project}_lawallet_hub_pgdata" >> "${toolStateDir}/volumes"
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
    // Docker mode runs the published images: web and Postgres only.
    assert.doesNotMatch(install.stdout, /docs: http|openapi: http/)
    assert.match(install.stdout, new RegExp(`Release: ${cliVersion}`))

    const gitLog = await readFile(
      path.join(fakeTools.toolStateDir, 'git.log'),
      'utf8'
    )
    // The release the CLI belongs to, not whatever main holds.
    assert.match(
      gitLog,
      new RegExp(`^clone --depth 1 --branch v${cliVersion} `, 'm')
    )

    const dockerLogPath = path.join(fakeTools.toolStateDir, 'docker.log')
    assert.match(
      await readFile(dockerLogPath, 'utf8'),
      /^compose -f docker-compose\.hub\.yml up -d$/m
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
    assert.deepEqual(Object.keys(state.services), ['web'])
    assert.equal(state.composeFile, 'docker-compose.hub.yml')
    assert.equal(state.imageTag, cliVersion)
    assert.equal(state.postgres.port, postgresPort)
    assert.match(rootEnv, new RegExp(`^PORT=${appPort}$`, 'm'))
    assert.match(rootEnv, new RegExp(`^LAWALLET_TAG=${cliVersion}$`, 'm'))
    // A plain `docker compose up` in there must not pick docker-compose.yml.
    assert.match(rootEnv, /^COMPOSE_FILE=docker-compose\.hub\.yml$/m)
    // Every file holding the database password and the keys is owner-only.
    for (const secretFile of [
      '.lawallet/install-state.json',
      '.env',
      'apps/web/.env'
    ]) {
      const { mode } = await stat(path.join(installedRepo, secretFile))
      assert.equal(mode & 0o777, 0o600, secretFile)
    }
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
    assert.match(serviceStatus.stdout, /not published/)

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
    assert.match(restart.stdout, /lawallet-web/)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )

    // An install made before images were pinned has no `composeFile` in its
    // state. It must keep docker-compose.yml: switching it to the published
    // file would start it on a new, empty Postgres volume.
    const statePath = path.join(
      installedRepo,
      '.lawallet',
      'install-state.json'
    )
    const {
      composeFile: _composeFile,
      imageTag: _imageTag,
      ...legacyState
    } = await readJson(statePath)
    await writeFile(statePath, JSON.stringify(legacyState), 'utf8')
    await writeFile(dockerLogPath, '', 'utf8')

    const legacyStart = await runProcess(
      process.execPath,
      [cliEntry, 'service', 'start', '--cwd', installedRepo],
      { env }
    )
    assert.match(legacyStart.stdout, /docs: http/)
    const legacyLog = await readFile(dockerLogPath, 'utf8')
    assert.match(legacyLog, /^compose up -d --build$/m)
    assert.doesNotMatch(legacyLog, /docker-compose\.hub\.yml/)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      { env }
    )
  }
)

/** A throwaway install root with fake tools and no pnpm to find. */
async function createInstallFixture(t, name, { mode }) {
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), `lawallet-cli-${name}-`)
  )
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  const fixtureRoot = path.join(tempRoot, 'fixture')
  await mkdir(fixtureRoot)
  const fixtureRepo = await createFixtureRepo(fixtureRoot)
  const fakeTools = await createFakeTools(tempRoot, {
    includeDocker: mode === 'docker'
  })
  const env = buildTestEnv(fakeTools)
  const installedRepo = path.join(tempRoot, 'installs', 'lawallet-nwc')

  return {
    env,
    fakeTools,
    installedRepo,
    install: () =>
      runProcess(
        process.execPath,
        [
          cliEntry,
          'install',
          '--mode',
          mode,
          '--yes',
          '--dir',
          './installs',
          '--repo',
          fixtureRepo
        ],
        { cwd: tempRoot, env, allowFailure: true }
      ),
    stop: () =>
      runProcess(
        process.execPath,
        [cliEntry, 'service', 'stop', '--cwd', installedRepo],
        { env }
      )
  }
}

test(
  'CLI install in Docker mode stops when an earlier database volume is still there',
  { timeout: 30_000 },
  async t => {
    const { env, fakeTools, installedRepo, install, stop } =
      await createInstallFixture(t, 'revolume', { mode: 'docker' })
    // Docker mode runs images: it must not need pnpm, nor install it globally.
    await rm(path.join(fakeTools.fakeBinDir, 'pnpm'))
    for (const command of ['corepack', 'npm']) {
      await createExecutable(
        path.join(fakeTools.fakeBinDir, command),
        '#!/usr/bin/env bash\nexit 1\n'
      )
    }
    env.PATH = `${fakeTools.fakeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`

    const first = await install()
    assert.equal(first.code, 0, first.stderr)
    const { composeProjectName } = await readJson(
      path.join(installedRepo, '.lawallet', 'install-state.json')
    )
    const volume = `${composeProjectName}_lawallet_hub_pgdata`
    await stop()

    // The directory is still there: say what it holds, do not suggest deleting.
    const again = await install()
    assert.equal(again.code, 1)
    assert.match(again.stderr, /Do not delete it/)

    await rm(installedRepo, { recursive: true })
    const refused = await install()
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, new RegExp(`the Docker volume ${volume}`))
    assert.match(refused.stderr, new RegExp(`docker volume rm ${volume}`))
    // Nothing was cloned, so nothing blocks the next try.
    assert.equal(await pathExists(installedRepo), false)

    // Another project's volume whose name contains this one is not a match.
    await writeFile(
      path.join(fakeTools.toolStateDir, 'volumes'),
      `other_${volume}\n`
    )
    const fresh = await install()
    assert.equal(fresh.code, 0, fresh.stderr)
    await stop()
  }
)

test(
  'CLI install in native mode stops when an earlier database is still there',
  { timeout: 30_000 },
  async t => {
    const { fakeTools, installedRepo, install, stop } =
      await createInstallFixture(t, 'redatabase', { mode: 'native' })
    const first = await install()
    assert.equal(first.code, 0, first.stderr)
    await stop()
    await rm(installedRepo, { recursive: true })

    const psqlLog = path.join(fakeTools.toolStateDir, 'psql.log')
    await writeFile(psqlLog, '')
    const refused = await install()
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /the PostgreSQL database lawallet_/)
    assert.match(refused.stderr, /dropdb lawallet_/)
    assert.equal(await pathExists(installedRepo), false)
    // The role keeps the password the old install knows.
    assert.doesNotMatch(await readFile(psqlLog, 'utf8'), /ALTER ROLE/)
  }
)

test('CLI install in Docker mode stops while the release images are missing', async t => {
  const { fakeTools, installedRepo, install } = await createInstallFixture(
    t,
    'unpublished',
    { mode: 'docker' }
  )
  await writeFile(path.join(fakeTools.toolStateDir, 'unpublished'), '')

  const refused = await install()
  assert.equal(refused.code, 1)
  assert.match(
    refused.stderr,
    new RegExp(
      `images for v${cliVersion} are still being published.*--mode native`
    )
  )
  assert.equal(await pathExists(installedRepo), false)
})

test('release-local.sh commits every package.json that release.mjs bumps', async () => {
  const read = file => readFile(path.join(repoRoot, 'scripts', file), 'utf8')
  const [, list] = (await read('release.mjs')).match(
    /LOCKSTEP_PACKAGES = \[(.*?)\]/s
  )
  const packages = [...list.matchAll(/'([^']+package\.json)'/g)].map(m => m[1])
  const [staged] = (await read('release-local.sh')).match(/^git add .*$/m)

  assert.equal(packages.length > 1, true)
  assert.deepEqual(
    packages.filter(file => !staged.split(' ').includes(file)),
    []
  )
})

test('install.sh leaves no temporary files behind when a download fails', async t => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-tmp-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const fakeTools = await createFakeTools(tempRoot)
  const scratch = path.join(tempRoot, 'scratch')
  await mkdir(scratch)

  const bootstrap = await runProcess('bash', [bootstrapScript], {
    cwd: tempRoot,
    allowFailure: true,
    env: {
      ...buildTestEnv(fakeTools),
      TMPDIR: scratch,
      LAWALLET_CLI_ARCHIVE_URL: `file://${tempRoot}/missing.tar.gz`,
      LAWALLET_INSTALL_SKIP_PROFILE: 'true',
      LAWALLET_INSTALL_SKIP_RUN: 'true'
    }
  })
  assert.notEqual(bootstrap.code, 0)
  assert.deepEqual(await readdir(scratch), [])
})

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
    const fakeTools = await createFakeTools(tempRoot, { includeDocker: true })
    const env = {
      ...buildTestEnv(fakeTools),
      LAWALLET_CLI_DIR: path.join(repoRoot, 'apps/cli'),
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

    assert.match(bootstrap.stdout, /Using the LaWallet CLI at/)
    assert.match(bootstrap.stdout, /Running `lawallet install`\./)
    assert.match(bootstrap.stdout, /Mode: docker/)
    assert.equal(await pathExists(installedCliPath), true)
    assert.equal(state.mode, 'docker')
    assert.equal(state.app.port, appPort)
    assert.equal(state.imageTag, cliVersion)

    await runProcess(
      process.execPath,
      [cliEntry, 'service', 'stop', '--cwd', installedRepo],
      {
        env
      }
    )
  }
)

test('install.sh pins the release the CLI package belongs to', async () => {
  const script = await readFile(bootstrapScript, 'utf8')
  assert.match(
    script,
    new RegExp(
      `^LAWALLET_VERSION="\\$\\{LAWALLET_VERSION:-${cliVersion.replaceAll('.', '\\.')}\\}"$`,
      'm'
    )
  )
})

test(
  'install.sh unpacks the CLI from the release archive, without a package registry',
  { timeout: 30_000 },
  async t => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), 'lawallet-cli-archive-')
    )
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true })
    })

    // Shaped like GitHub's tag archive: lawallet-nwc-<version>/apps/cli/...
    const archiveRoot = path.join(tempRoot, 'archive', 'lawallet-nwc-9.9.9')
    await mkdir(path.join(archiveRoot, 'apps/cli/src'), { recursive: true })
    await mkdir(path.join(archiveRoot, 'apps/web'), { recursive: true })
    await writeFile(
      path.join(archiveRoot, 'apps/cli/src/index.js'),
      "console.log('cli from archive ' + process.argv.slice(2).join(' '))\n",
      'utf8'
    )
    await writeFile(path.join(archiveRoot, 'apps/web/unrelated.txt'), 'x')
    const archivePath = path.join(tempRoot, 'source.tar.gz')
    await runProcess('tar', [
      '-czf',
      archivePath,
      '-C',
      path.join(tempRoot, 'archive'),
      'lawallet-nwc-9.9.9'
    ])

    const fakeTools = await createFakeTools(tempRoot)
    const bootstrap = await runProcess('bash', [bootstrapScript, 'ping'], {
      cwd: tempRoot,
      env: {
        ...buildTestEnv(fakeTools),
        LAWALLET_VERSION: '9.9.9',
        LAWALLET_CLI_ARCHIVE_URL: `file://${archivePath}`,
        LAWALLET_INSTALL_SKIP_PROFILE: 'true'
      }
    })

    assert.match(bootstrap.stdout, /Installing LaWallet CLI v9\.9\.9/)
    // install.sh ends by exec-ing `lawallet install "$@"` through the wrapper.
    assert.match(bootstrap.stdout, /cli from archive install ping/)
    const cliDir = path.join(fakeTools.homeDir, '.lawallet/cli/v9.9.9')
    assert.equal(await pathExists(path.join(cliDir, 'src/index.js')), true)
    assert.equal(await pathExists(path.join(cliDir, 'unrelated.txt')), false)
  }
)

test('install.sh refuses a Node.js archive whose checksum does not match', async t => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-sum-'))
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  const archivePath = path.join(tempRoot, 'node.tar.xz')
  await writeFile(archivePath, 'not the real tarball')
  const sha256 = createHash('sha256')
    .update('not the real tarball')
    .digest('hex')
  const sums = path.join(tempRoot, 'SHASUMS256.txt')

  // Source the script without running it, then call the one function. The
  // download is replaced so the test never leaves the machine.
  const verify = (runtimeName, listed) =>
    runProcess(
      'bash',
      [
        '-c',
        `source "${bootstrapScript}"
download_to_file() { cp "${sums}" "$2"; }
verify_node_archive "${archivePath}" "${runtimeName}"`
      ],
      {
        allowFailure: true,
        env: {
          LAWALLET_INSTALL_SOURCE_ONLY: 'true',
          LAWALLET_INSTALL_NODE_VERSION: listed.version
        }
      }
    )

  // The pinned version is checked against the hashes inside the script.
  const pinned = await verify('node-v24.22.1-linux-x64', {
    version: '24.22.1'
  })
  assert.equal(pinned.code, 1)
  assert.match(pinned.stderr, /Checksum mismatch for node-v24\.22\.1-linux-x64/)

  // Any other version is checked against the list published next to it.
  await writeFile(sums, `${sha256}  node-v99.0.0-linux-x64.tar.xz\n`)
  const listed = await verify('node-v99.0.0-linux-x64', { version: '99.0.0' })
  assert.equal(listed.code, 0, listed.stderr)

  await writeFile(sums, `${'0'.repeat(64)}  node-v99.0.0-linux-x64.tar.xz\n`)
  const tampered = await verify('node-v99.0.0-linux-x64', {
    version: '99.0.0'
  })
  assert.equal(tampered.code, 1)
  assert.match(tampered.stderr, /Checksum mismatch/)

  await writeFile(sums, 'unrelated  other-file.tar.xz\n')
  const unlisted = await verify('node-v99.0.0-linux-x64', {
    version: '99.0.0'
  })
  assert.equal(unlisted.code, 1)
  assert.match(unlisted.stderr, /expected none/)
})
