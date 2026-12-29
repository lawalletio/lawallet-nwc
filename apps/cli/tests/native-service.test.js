import test, { beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fsPromises, {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'
import {
  assertNoNativeDatabase,
  createNativeDatabase,
  prepareNativePostgres,
  printStatusSummary,
  restartNativeRuntime,
  startNativeRuntime,
  stopNativeRuntime
} from '../src/lib/native-service.js'

// ---------------------------------------------------------------------------
// Fake machine. native-service.js reaches the outside through child_process
// (spawn / `which` via spawnSync), process.kill, process.getuid, fetch and two
// absolute /var/lib probes. Every one of those seams is replaced here, for the
// whole file, before any test runs — nothing in this file can start a real
// process, signal a real pid or read the host's PostgreSQL data directory.
// ---------------------------------------------------------------------------

const system = {}

function resetSystem() {
  Object.assign(system, {
    // Commands the fake `which` finds.
    available: new Set(),
    // (call) => ({ code, stdout, stderr, error }) for a spawned command.
    respond: () => ({}),
    uid: 501,
    // Pids that `process.kill(pid, 0)` reports as running.
    alive: new Set(),
    onSignal: pid => {
      system.alive.delete(pid)
    },
    fetch: async () => ({ ok: true }),
    // /var/lib/... paths that "exist".
    pgData: new Set(),
    spawns: [],
    signals: [],
    // One ordered timeline of everything that left the process.
    events: [],
    nextPid: 700_001
  })
}

resetSystem()
beforeEach(resetSystem)

// The health wait is exercised through the fetch seam, not skipped.
delete process.env.LAWALLET_SKIP_HTTP_WAIT

function missing(code, message) {
  return Object.assign(new Error(message), { code })
}

mock.method(childProcess, 'spawnSync', (command, args) => {
  assert.equal(command, 'which', `unexpected spawnSync(${command})`)
  return { status: system.available.has(args[0]) ? 0 : 1 }
})

mock.method(childProcess, 'spawn', (command, args, options = {}) => {
  const call = { command, args, ...options }
  const child = new EventEmitter()

  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.pid = system.nextPid++
  child.unref = () => {}
  call.pid = child.pid
  system.spawns.push(call)
  system.events.push(`$ ${[command, ...args].join(' ')}`)

  if (options.detached) {
    system.alive.add(child.pid)
  }

  const { code = 0, stdout = '', stderr = '', error } = system.respond(call)

  setImmediate(() => {
    if (error) {
      child.emit('error', error)
      return
    }

    if (stdout) child.stdout.emit('data', Buffer.from(stdout))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', code)
  })

  return child
})

mock.method(process, 'kill', (pid, signal = 'SIGTERM') => {
  const target = Math.abs(pid)

  if (signal === 0) {
    if (!system.alive.has(target)) throw missing('ESRCH', 'kill ESRCH')
    return true
  }

  system.signals.push({ pid, signal, at: Date.now() })
  system.events.push(`kill ${pid} ${signal}`)
  system.onSignal(target, signal)
  return true
})

mock.method(process, 'getuid', () => system.uid)

mock.method(globalThis, 'fetch', async url => {
  system.events.push(`fetch ${url}`)
  return system.fetch(String(url))
})

const realAccess = fsPromises.access

mock.method(fsPromises, 'access', async (target, ...rest) => {
  if (String(target).startsWith('/var/lib/')) {
    if (system.pgData.has(target)) return undefined
    throw missing('ENOENT', `ENOENT: ${target}`)
  }

  return realAccess(target, ...rest)
})

syncBuiltinESMExports()

// ---------------------------------------------------------------------------

function commands() {
  return system.spawns.map(call => [call.command, ...call.args].join(' '))
}

function fail(code = 1, stderr = '') {
  return { code, stderr }
}

async function makeRepo(t, { nodeModules = true } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-ns-'))
  t.after(() => rm(repoRoot, { recursive: true, force: true }))

  if (nodeModules) {
    await mkdir(path.join(repoRoot, 'node_modules'))
  }

  return repoRoot
}

function makeState(repoRoot, overrides = {}) {
  return {
    mode: 'native',
    repoRoot,
    jwtSecret: 'jwt-secret-value',
    keyVaultSecret: 'key-vault-secret-value',
    nwcVaultSecret: 'nwc-vault-secret-value',
    postgres: {
      host: '127.0.0.1',
      port: 5433,
      user: 'lawallet_role',
      password: 'db-password-value',
      database: 'lawallet_db'
    },
    services: {
      web: {
        port: 2288,
        url: 'http://127.0.0.1:2288',
        healthUrl: 'http://127.0.0.1:2288/api/health'
      },
      docs: {
        port: 3000,
        url: 'http://127.0.0.1:3000',
        healthUrl: 'http://127.0.0.1:3000/api/health'
      },
      openapi: {
        port: 4500,
        url: 'http://127.0.0.1:4500',
        healthUrl: 'http://127.0.0.1:4500/health'
      }
    },
    ...overrides
  }
}

function pidFile(repoRoot, name) {
  return path.join(repoRoot, '.lawallet', `lawallet-${name}.pid`)
}

function logFile(repoRoot, name) {
  return path.join(repoRoot, '.lawallet', `lawallet-${name}.log`)
}

async function writePidFile(repoRoot, name, contents) {
  await mkdir(path.join(repoRoot, '.lawallet'), { recursive: true })
  await writeFile(pidFile(repoRoot, name), contents, 'utf8')
}

async function exists(target) {
  try {
    await realAccess(target)
    return true
  } catch {
    return false
  }
}

// Runs `run()` under a fake clock, advancing it until the promise settles, so
// the 60 s / 15 s waits in the module take milliseconds.
async function withFakeClock(t, run) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })

  let settled = false
  const outcome = run().then(
    value => {
      settled = true
      return { value }
    },
    error => {
      settled = true
      return { error }
    }
  )

  while (!settled) {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(250)
  }

  const elapsedMs = Date.now()
  t.mock.timers.reset()

  return { ...(await outcome), elapsedMs }
}

// Makes prompt.js believe a human is at the terminal and answers for them.
function answerPrompt(t, answer) {
  const original = process.stdin.isTTY
  const questions = []

  process.stdin.isTTY = true
  t.after(() => {
    process.stdin.isTTY = original
  })
  t.mock.method(readline, 'createInterface', () => ({
    question: async question => {
      questions.push(question)
      return answer
    },
    close() {}
  }))

  return questions
}

const brew = { manager: 'brew', platform: 'darwin', distro: 'macos' }
const linux = manager => ({ manager, platform: 'linux', distro: 'testos' })

function postgresInstalled() {
  system.available.add('psql').add('pg_isready')
}

// The package-manager install "puts" psql and pg_isready on the PATH.
function installsPostgresOn(match) {
  return call => {
    if (match(call)) postgresInstalled()
    return {}
  }
}

// The order `lawallet install` runs them in.
async function ready(state, packageManager, autoApprove = true) {
  await prepareNativePostgres({ packageManager, autoApprove })
  await assertNoNativeDatabase(state.postgres.database, state.repoRoot)
  await createNativeDatabase(state)
}

// ---------------------------------------------------------------------------
// prepareNativePostgres, assertNoNativeDatabase, createNativeDatabase
// ---------------------------------------------------------------------------

test('postgres setup: with PostgreSQL already installed it installs nothing and starts, probes and provisions in that order', async () => {
  postgresInstalled()
  const state = makeState('/repo')

  await ready(state, brew)

  assert.deepEqual(commands().slice(0, 2), [
    'brew services start postgresql@16',
    'pg_isready -h 127.0.0.1 -p 5432'
  ])
  assert.deepEqual(
    system.spawns
      .slice(2)
      .map(call => [call.command, ...call.args.slice(0, 3)]),
    [
      ['psql', '-d', 'postgres', '-tAc'],
      ['psql', '-d', 'postgres', '-tAc'],
      ['psql', '-d', 'postgres', '-tAc']
    ]
  )

  const [existsSql, roleSql, createSql] = system.spawns
    .slice(2)
    .map(call => call.args[3])

  assert.match(
    roleSql,
    /CREATE ROLE "lawallet_role" LOGIN PASSWORD 'db-password-value';/
  )
  assert.match(
    roleSql,
    /ALTER ROLE "lawallet_role" WITH LOGIN PASSWORD 'db-password-value';/
  )
  assert.equal(
    existsSql,
    "SELECT 1 FROM pg_database WHERE datname = 'lawallet_db'"
  )
  assert.equal(createSql, 'CREATE DATABASE "lawallet_db" OWNER "lawallet_role"')
})

test('postgres setup: a database left by an earlier install is refused, and nothing in it is changed', async () => {
  postgresInstalled()
  system.respond = call =>
    call.args.at(-1).startsWith('SELECT 1 FROM pg_database')
      ? { stdout: '1\n' }
      : {}

  await assert.rejects(
    ready(makeState('/repo'), brew),
    /left its data behind: the PostgreSQL database lawallet_db\./
  )

  // Not even the role: a new password would lock the earlier install out.
  assert.equal(
    commands().some(command => /(CREATE|ALTER) /.test(command)),
    false
  )
})

test('postgres setup: a quote in the database password is doubled so it cannot end the SQL literal', async () => {
  postgresInstalled()
  const state = makeState('/repo')
  state.postgres.password = "pa'ss'; DROP ROLE x; --"

  await ready(state, brew)

  const roleSql = system.spawns
    .map(call => call.args.at(-1))
    .find(sql => sql.includes('LOGIN PASSWORD'))

  assert.match(roleSql, /LOGIN PASSWORD 'pa''ss''; DROP ROLE x; --';/)
  assert.doesNotMatch(roleSql, /PASSWORD 'pa'ss/)
})

test('postgres setup: apt installs through sudo for a non-root user, update before install', async () => {
  system.available.add('sudo').add('systemctl')
  system.respond = installsPostgresOn(call => call.args.includes('install'))

  await ready(makeState('/repo'), linux('apt'))

  assert.deepEqual(commands().slice(0, 4), [
    'sudo apt-get update',
    'sudo apt-get install -y postgresql postgresql-contrib',
    'sudo systemctl enable --now postgresql',
    'pg_isready -h 127.0.0.1 -p 5432'
  ])
})

test('postgres setup: root runs the package manager directly, without sudo', async () => {
  system.uid = 0
  system.available.add('sudo').add('systemctl')
  system.respond = installsPostgresOn(call => call.args.includes('install'))

  await ready(makeState('/repo'), linux('apt'))

  assert.deepEqual(commands().slice(0, 3), [
    'apt-get update',
    'apt-get install -y postgresql postgresql-contrib',
    'systemctl enable --now postgresql'
  ])
})

test('postgres setup: a non-root user without sudo falls back to the bare command', async () => {
  system.available.add('service')
  system.respond = installsPostgresOn(call => call.command === 'apk')

  await ready(makeState('/repo'), linux('apk'))

  assert.deepEqual(commands().slice(0, 4), [
    'apk add postgresql postgresql-client',
    'mkdir -p /var/lib/postgresql/data',
    'chown -R postgres:postgres /var/lib/postgresql',
    // No sudo and no runuser: initdb as the postgres user is skipped.
    'service postgresql start'
  ])
})

for (const manager of ['dnf', 'yum']) {
  test(`postgres setup: ${manager} installs the server package and initialises the cluster with postgresql-setup`, async () => {
    system.available.add('sudo').add('systemctl')
    system.respond = installsPostgresOn(call => call.args.includes('install'))

    await ready(makeState('/repo'), linux(manager))

    assert.deepEqual(commands().slice(0, 3), [
      `sudo ${manager} install -y postgresql-server postgresql-contrib`,
      'sudo postgresql-setup --initdb',
      'sudo systemctl enable --now postgresql'
    ])
  })
}

test('postgres setup: dnf retries initdb with the unit form and carries on when both forms fail', async () => {
  system.available.add('sudo').add('systemctl')
  system.respond = call => {
    if (call.args.includes('install')) postgresInstalled()
    return call.args.includes('postgresql-setup') ? fail(1) : {}
  }

  await ready(makeState('/repo'), linux('dnf'))

  assert.deepEqual(commands().slice(1, 4), [
    'sudo postgresql-setup --initdb',
    'sudo postgresql-setup --initdb --unit postgresql',
    'sudo systemctl enable --now postgresql'
  ])
})

test('postgres setup: pacman initialises the data directory as the postgres user when it is empty', async () => {
  system.available.add('sudo').add('systemctl')
  system.respond = installsPostgresOn(call => call.args.includes('pacman'))

  await ready(makeState('/repo'), linux('pacman'))

  assert.deepEqual(commands().slice(0, 3), [
    'sudo pacman -Sy --noconfirm postgresql',
    'sudo -u postgres initdb -D /var/lib/postgres/data',
    'sudo systemctl enable --now postgresql'
  ])
})

test('postgres setup: pacman never re-initialises a data directory that already holds a cluster', async () => {
  postgresInstalled()
  system.available.add('sudo').add('systemctl')
  system.pgData.add('/var/lib/postgres/data/PG_VERSION')

  await ready(makeState('/repo'), linux('pacman'))

  assert.equal(
    commands().some(command => command.includes('initdb')),
    false
  )
})

test('postgres setup: pacman without sudo uses runuser to become postgres', async () => {
  postgresInstalled()
  system.uid = 0
  system.available.add('runuser').add('systemctl')

  await ready(makeState('/repo'), linux('pacman'))

  assert.equal(
    commands()[0],
    'runuser -u postgres -- initdb -D /var/lib/postgres/data'
  )
})

test('postgres setup: pacman skips initdb when it has no way to become postgres', async () => {
  postgresInstalled()
  system.available.add('systemctl')

  await ready(makeState('/repo'), linux('pacman'))

  assert.equal(commands()[0], 'systemctl enable --now postgresql')
})

test('postgres setup: apk creates and chowns the data directory before initdb, and uses rc-service', async () => {
  system.available.add('sudo').add('rc-service')
  system.respond = installsPostgresOn(call => call.args.includes('apk'))

  await ready(makeState('/repo'), linux('apk'))

  assert.deepEqual(commands().slice(0, 5), [
    'sudo apk add postgresql postgresql-client',
    'sudo mkdir -p /var/lib/postgresql/data',
    'sudo chown -R postgres:postgres /var/lib/postgresql',
    'sudo -u postgres initdb -D /var/lib/postgresql/data',
    'sudo rc-service postgresql start'
  ])
})

test('postgres setup: apk leaves an initialised data directory alone', async () => {
  postgresInstalled()
  system.available.add('sudo').add('rc-service')
  system.pgData.add('/var/lib/postgresql/data/PG_VERSION')

  await ready(makeState('/repo'), linux('apk'))

  assert.equal(commands()[0], 'sudo rc-service postgresql start')
})

test('postgres setup: apk stops at a failed chown instead of running initdb on a directory it does not own', async () => {
  postgresInstalled()
  system.available.add('sudo').add('rc-service')
  system.respond = call => (call.args.includes('chown') ? fail(1) : {})

  await assert.rejects(
    ready(makeState('/repo'), linux('apk')),
    /Command failed \(sudo chown -R postgres:postgres \/var\/lib\/postgresql\): exit code 1/
  )
  assert.deepEqual(commands(), [
    'sudo mkdir -p /var/lib/postgresql/data',
    'sudo chown -R postgres:postgres /var/lib/postgresql'
  ])
})

test('postgres setup: an unsupported platform is refused by name and nothing is run', async () => {
  await assert.rejects(
    ready(makeState('/repo'), {
      manager: null,
      platform: 'freebsd',
      distro: 'freebsd'
    }),
    {
      message:
        'Automatic PostgreSQL installation is not supported on freebsd/freebsd.'
    }
  )
  assert.deepEqual(commands(), [])
})

test('postgres setup: declining the install prompt cancels before any command runs', async t => {
  const questions = answerPrompt(t, 'n')

  await assert.rejects(ready(makeState('/repo'), brew, false), {
    message: 'PostgreSQL installation was cancelled.'
  })
  assert.deepEqual(questions, [
    'PostgreSQL is not installed locally. Install it now? [Y/n]: '
  ])
  assert.deepEqual(commands(), [])
})

test('postgres setup: --yes installs without asking', async t => {
  const questions = answerPrompt(t, 'n')
  system.respond = installsPostgresOn(call => call.args.includes('install'))

  await ready(makeState('/repo'), brew, true)

  assert.deepEqual(questions, [])
  assert.equal(commands()[0], 'brew install postgresql@16')
})

test('postgres setup: brew falls back to the unversioned formula when postgresql@16 is unavailable', async () => {
  system.respond = call => {
    if (call.args.join(' ') === 'install postgresql@16') return fail(1)
    if (call.args.join(' ') === 'install postgresql') postgresInstalled()
    return {}
  }

  await ready(makeState('/repo'), brew)

  assert.deepEqual(commands().slice(0, 3), [
    'brew install postgresql@16',
    'brew install postgresql',
    'brew services start postgresql@16'
  ])
})

test('postgres setup: when every install plan fails the last error is surfaced and nothing is started', async () => {
  system.respond = () => fail(1)

  await assert.rejects(ready(makeState('/repo'), brew), {
    message: 'Command failed (brew install postgresql): exit code 1'
  })
  assert.deepEqual(commands(), [
    'brew install postgresql@16',
    'brew install postgresql'
  ])
})

test('postgres setup: a failed apt-get update stops the plan before the install step', async () => {
  system.available.add('sudo')
  system.respond = () => fail(100)

  await assert.rejects(ready(makeState('/repo'), linux('apt')), {
    message: 'Command failed (sudo apt-get update): exit code 100'
  })
  assert.deepEqual(commands(), ['sudo apt-get update'])
})

test('postgres setup: a package manager binary that cannot be spawned is reported, not swallowed', async () => {
  system.respond = () => ({ error: missing('ENOENT', 'spawn brew ENOENT') })

  await assert.rejects(ready(makeState('/repo'), brew), { code: 'ENOENT' })
})

test('postgres setup: brew starts the unversioned service when the versioned one will not start', async () => {
  postgresInstalled()
  system.respond = call =>
    call.args.join(' ') === 'services start postgresql@16' ? fail(1) : {}

  await ready(makeState('/repo'), brew)

  assert.deepEqual(commands().slice(0, 3), [
    'brew services start postgresql@16',
    'brew services start postgresql',
    'pg_isready -h 127.0.0.1 -p 5432'
  ])
})

test('postgres setup: systemd tries enable --now, then start, then the .service unit', async () => {
  postgresInstalled()
  system.available.add('sudo').add('systemctl').add('service')
  system.respond = call => (call.args.includes('systemctl') ? fail(5) : {})

  await ready(makeState('/repo'), linux('apt'))

  assert.deepEqual(commands().slice(0, 4), [
    'sudo systemctl enable --now postgresql',
    'sudo systemctl start postgresql',
    'sudo systemctl start postgresql.service',
    // systemctl wins over `service`: the SysV fallback is never mixed in.
    'pg_isready -h 127.0.0.1 -p 5432'
  ])
})

test('postgres setup: with no service manager at all it starts nothing and goes straight to the readiness probe', async () => {
  postgresInstalled()

  await ready(makeState('/repo'), linux('apt'))

  assert.equal(commands()[0], 'pg_isready -h 127.0.0.1 -p 5432')
})

test('postgres setup: it keeps probing until pg_isready succeeds before touching the database', async t => {
  postgresInstalled()
  let probes = 0
  system.respond = call =>
    call.command === 'pg_isready' && ++probes < 3 ? fail(2) : {}

  const { error } = await withFakeClock(t, () =>
    ready(makeState('/repo'), brew)
  )

  assert.equal(error, undefined)
  assert.deepEqual(
    system.spawns.slice(1, 5).map(call => call.command),
    ['pg_isready', 'pg_isready', 'pg_isready', 'psql']
  )
})

test('postgres setup: it gives up after 60 seconds of an unready server and creates no role or database', async t => {
  postgresInstalled()
  system.respond = call => (call.command === 'pg_isready' ? fail(2) : {})

  const { error, elapsedMs } = await withFakeClock(t, () =>
    ready(makeState('/repo'), brew)
  )

  assert.equal(
    error?.message,
    'Timed out waiting for PostgreSQL to become ready.'
  )
  assert.ok(elapsedMs >= 60_000 && elapsedMs < 65_000, `took ${elapsedMs}ms`)
  assert.equal(
    system.spawns.some(call => call.command === 'psql'),
    false
  )
})

test('postgres setup: peer-auth failures fall back to running psql as the postgres user via sudo', async () => {
  postgresInstalled()
  system.available.add('sudo').add('runuser')
  system.respond = call =>
    call.command === 'psql'
      ? fail(2, 'FATAL: role "tester" does not exist')
      : {}

  await ready(makeState('/repo'), brew)

  const admin = system.spawns.slice(2)

  assert.deepEqual(
    admin.map(call => call.command),
    ['psql', 'sudo', 'psql', 'sudo', 'psql', 'sudo']
  )
  assert.deepEqual(admin[1].args.slice(0, 6), [
    '-u',
    'postgres',
    'psql',
    '-d',
    'postgres',
    '-tAc'
  ])
  // Same statement, only the wrapper differs.
  assert.equal(admin[1].args.at(-1), admin[0].args.at(-1))
})

test('postgres setup: when sudo also fails, runuser is the last resort and its error is the one surfaced', async () => {
  postgresInstalled()
  system.available.add('sudo').add('runuser')
  system.respond = call => {
    if (call.command === 'runuser') return fail(1, 'runuser: not permitted')
    if (call.command === 'psql' || call.command === 'sudo') return fail(2, 'no')
    return {}
  }

  await assert.rejects(
    ready(makeState('/repo'), brew),
    /^Error: Command failed \(runuser -u postgres -- psql -d postgres -tAc[\s\S]*\): runuser: not permitted$/
  )
  assert.deepEqual(
    system.spawns.slice(2).map(call => call.command),
    ['psql', 'sudo', 'runuser']
  )
})

// ---------------------------------------------------------------------------
// startNativeRuntime
// ---------------------------------------------------------------------------

test('start: installs nothing when node_modules exists, builds web and docs only, then starts web, docs, openapi each from its own directory', async t => {
  const repoRoot = await makeRepo(t)

  await startNativeRuntime(makeState(repoRoot))

  assert.deepEqual(
    system.spawns.map(call => [call.command, ...call.args, call.cwd]),
    [
      ['pnpm', 'build', path.join(repoRoot, 'apps', 'web')],
      ['pnpm', 'build', path.join(repoRoot, 'apps', 'docs')],
      ['pnpm', 'start', path.join(repoRoot, 'apps', 'web')],
      ['pnpm', 'start', path.join(repoRoot, 'apps', 'docs')],
      ['pnpm', 'start', path.join(repoRoot, 'packages', 'openapi')]
    ]
  )
})

test('start: a fresh checkout runs pnpm install at the repo root before building', async t => {
  const repoRoot = await makeRepo(t, { nodeModules: false })

  await startNativeRuntime(makeState(repoRoot))

  assert.deepEqual(
    [system.spawns[0].command, ...system.spawns[0].args, system.spawns[0].cwd],
    ['pnpm', 'install', repoRoot]
  )
  assert.equal(commands()[1], 'pnpm build')
})

test('start: each service is confirmed healthy before the next one is launched', async t => {
  const repoRoot = await makeRepo(t)

  await startNativeRuntime(makeState(repoRoot))

  assert.deepEqual(system.events.slice(2), [
    '$ pnpm start',
    'fetch http://127.0.0.1:2288/api/health',
    '$ pnpm start',
    'fetch http://127.0.0.1:3000/api/health',
    '$ pnpm start',
    'fetch http://127.0.0.1:4500/health'
  ])
})

test('start: the web service gets its port and all three secrets; docs and openapi get their own settings and no secret', async t => {
  const repoRoot = await makeRepo(t)
  const secretNames = ['JWT_SECRET', 'KEY_VAULT_SECRET', 'NWC_VAULT_SECRET']
  const saved = Object.fromEntries(
    secretNames.map(name => [name, process.env[name]])
  )

  for (const name of secretNames) delete process.env[name]
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value !== undefined) process.env[name] = value
    }
  })

  await startNativeRuntime(makeState(repoRoot))

  const [web, docs, openapi] = system.spawns
    .filter(call => call.args[0] === 'start')
    .map(call => call.env)
  const pick = (env, names) =>
    Object.fromEntries(names.map(name => [name, env[name]]))

  assert.deepEqual(pick(web, ['NODE_ENV', 'PORT', ...secretNames]), {
    NODE_ENV: 'production',
    PORT: '2288',
    JWT_SECRET: 'jwt-secret-value',
    KEY_VAULT_SECRET: 'key-vault-secret-value',
    NWC_VAULT_SECRET: 'nwc-vault-secret-value'
  })
  assert.deepEqual(pick(docs, ['NODE_ENV', 'PORT', 'DOCS_HOST']), {
    NODE_ENV: 'production',
    PORT: '3000',
    DOCS_HOST: '127.0.0.1'
  })
  assert.deepEqual(
    pick(openapi, [
      'NODE_ENV',
      'OPENAPI_HOST',
      'OPENAPI_PORT',
      'OPENAPI_SERVER_URL'
    ]),
    {
      NODE_ENV: 'production',
      OPENAPI_HOST: '127.0.0.1',
      OPENAPI_PORT: '4500',
      OPENAPI_SERVER_URL: 'http://127.0.0.1:2288'
    }
  )

  for (const env of [docs, openapi]) {
    for (const name of secretNames) {
      assert.equal(name in env, false, `${name} leaked to a non-web service`)
    }
  }

  // The build step is given no service environment at all.
  for (const build of system.spawns.filter(call => call.args[0] === 'build')) {
    for (const name of secretNames) assert.equal(name in build.env, false)
  }
})

test('start: an install state without vault secrets omits those variables rather than passing "undefined"', async t => {
  const repoRoot = await makeRepo(t)
  const state = makeState(repoRoot, {
    keyVaultSecret: undefined,
    nwcVaultSecret: ''
  })
  const before = {
    key: process.env.KEY_VAULT_SECRET,
    nwc: process.env.NWC_VAULT_SECRET
  }

  delete process.env.KEY_VAULT_SECRET
  delete process.env.NWC_VAULT_SECRET
  t.after(() => {
    if (before.key !== undefined) process.env.KEY_VAULT_SECRET = before.key
    if (before.nwc !== undefined) process.env.NWC_VAULT_SECRET = before.nwc
  })

  await startNativeRuntime(state)

  const web = system.spawns.find(call => call.args[0] === 'start').env

  assert.equal(web.JWT_SECRET, 'jwt-secret-value')
  assert.equal('KEY_VAULT_SECRET' in web, false)
  assert.equal('NWC_VAULT_SECRET' in web, false)
})

test('start: services are detached from the CLI, write to their own log file and leave a pid file', async t => {
  const repoRoot = await makeRepo(t)

  await startNativeRuntime(makeState(repoRoot))

  const starts = system.spawns.filter(call => call.args[0] === 'start')

  for (const [index, name] of ['web', 'docs', 'openapi'].entries()) {
    const call = starts[index]

    assert.equal(call.detached, true)
    assert.equal(call.stdio[0], 'ignore')
    assert.equal(typeof call.stdio[1], 'number')
    assert.equal(call.stdio[1], call.stdio[2])
    assert.equal(
      await readFile(pidFile(repoRoot, name), 'utf8'),
      `${call.pid}\n`
    )
    assert.equal(await exists(logFile(repoRoot, name)), true)
  }
})

test('start: an existing service log is appended to, never truncated', async t => {
  const repoRoot = await makeRepo(t)
  await mkdir(path.join(repoRoot, '.lawallet'))
  await writeFile(logFile(repoRoot, 'web'), 'previous run\n', 'utf8')

  await startNativeRuntime(makeState(repoRoot))

  assert.equal(
    await readFile(logFile(repoRoot, 'web'), 'utf8'),
    'previous run\n'
  )
})

test('start: a service whose pid is still alive is not launched twice, only health-checked', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '4242\n')
  system.alive.add(4242)

  await startNativeRuntime(makeState(repoRoot))

  assert.deepEqual(
    system.spawns
      .filter(call => call.args[0] === 'start')
      .map(call => path.relative(repoRoot, call.cwd)),
    [path.join('apps', 'docs'), path.join('packages', 'openapi')]
  )
  assert.equal(await readFile(pidFile(repoRoot, 'web'), 'utf8'), '4242\n')
  assert.ok(system.events.includes('fetch http://127.0.0.1:2288/api/health'))
})

test('start: a stale or unreadable pid file does not block a relaunch and is replaced', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '4242\n') // process is gone
  await writePidFile(repoRoot, 'docs', 'not-a-pid\n')

  await startNativeRuntime(makeState(repoRoot))

  const starts = system.spawns.filter(call => call.args[0] === 'start')

  assert.equal(starts.length, 3)
  assert.equal(
    await readFile(pidFile(repoRoot, 'web'), 'utf8'),
    `${starts[0].pid}\n`
  )
  assert.equal(
    await readFile(pidFile(repoRoot, 'docs'), 'utf8'),
    `${starts[1].pid}\n`
  )
})

test('start: a failed build stops everything — no later build, no service launched, no pid file', async t => {
  const repoRoot = await makeRepo(t)
  system.respond = call => (call.args[0] === 'build' ? fail(1) : {})

  await assert.rejects(startNativeRuntime(makeState(repoRoot)), {
    message: 'Command failed (pnpm build): exit code 1'
  })
  assert.deepEqual(commands(), ['pnpm build'])
  assert.equal(await exists(path.join(repoRoot, '.lawallet')), false)
})

test('start: a failed pnpm install is surfaced before any build', async t => {
  const repoRoot = await makeRepo(t, { nodeModules: false })
  system.respond = () => fail(1)

  await assert.rejects(startNativeRuntime(makeState(repoRoot)), {
    message: 'Command failed (pnpm install): exit code 1'
  })
  assert.deepEqual(commands(), ['pnpm install'])
})

// ---------------------------------------------------------------------------
// stopNativeRuntime / restartNativeRuntime
// ---------------------------------------------------------------------------

async function runningStack(repoRoot) {
  const pids = { web: 5001, docs: 5002, openapi: 5003 }

  for (const [name, pid] of Object.entries(pids)) {
    await writePidFile(repoRoot, name, `${pid}\n`)
    system.alive.add(pid)
  }

  return pids
}

test('stop: with no pid files it signals nothing', async t => {
  const repoRoot = await makeRepo(t)

  await stopNativeRuntime(makeState(repoRoot))

  assert.deepEqual(system.signals, [])
  assert.deepEqual(commands(), [])
})

test('stop: SIGTERMs each process group in reverse start order and removes the pid files', async t => {
  const repoRoot = await makeRepo(t)
  await runningStack(repoRoot)

  await stopNativeRuntime(makeState(repoRoot))

  assert.deepEqual(
    system.signals.map(({ pid, signal }) => [pid, signal]),
    [
      [-5003, 'SIGTERM'],
      [-5002, 'SIGTERM'],
      [-5001, 'SIGTERM']
    ]
  )

  for (const name of ['web', 'docs', 'openapi']) {
    assert.equal(await exists(pidFile(repoRoot, name)), false)
  }
})

test('stop: a pid file whose process is already gone is cleaned up without signalling anyone', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '5001\n')

  await stopNativeRuntime(makeState(repoRoot))

  assert.deepEqual(system.signals, [])
  assert.equal(await exists(pidFile(repoRoot, 'web')), false)
})

test('stop: a group that cannot be signalled is forgotten and the remaining services are still stopped', async t => {
  const repoRoot = await makeRepo(t)
  await runningStack(repoRoot)
  system.onSignal = pid => {
    if (pid === 5003) throw missing('EPERM', 'kill EPERM')
    system.alive.delete(pid)
  }

  await stopNativeRuntime(makeState(repoRoot))

  assert.deepEqual(
    system.signals.map(({ pid }) => pid),
    [-5003, -5002, -5001]
  )
  assert.equal(await exists(pidFile(repoRoot, 'openapi')), false)
  assert.equal(await exists(pidFile(repoRoot, 'web')), false)
})

test('stop: a service that ignores SIGTERM is SIGKILLed after 15 seconds and its pid file removed', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '5001\n')
  system.alive.add(5001)
  system.onSignal = (pid, signal) => {
    if (signal === 'SIGKILL') system.alive.delete(pid)
  }

  const { error } = await withFakeClock(t, () =>
    stopNativeRuntime(makeState(repoRoot))
  )

  assert.equal(error, undefined)
  assert.deepEqual(
    system.signals.map(({ pid, signal }) => [pid, signal]),
    [
      [-5001, 'SIGTERM'],
      [-5001, 'SIGKILL']
    ]
  )
  assert.ok(system.signals[1].at - system.signals[0].at >= 15_000)
  assert.equal(await exists(pidFile(repoRoot, 'web')), false)
})

test('stop: a service that exits a few seconds after SIGTERM is not SIGKILLed', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '5001\n')
  system.alive.add(5001)
  system.onSignal = pid => {
    setTimeout(() => system.alive.delete(pid), 3_000)
  }

  await withFakeClock(t, () => stopNativeRuntime(makeState(repoRoot)))

  assert.deepEqual(
    system.signals.map(({ signal }) => signal),
    ['SIGTERM']
  )
  assert.equal(await exists(pidFile(repoRoot, 'web')), false)
})

test('restart: every old process is stopped before anything is rebuilt or started', async t => {
  const repoRoot = await makeRepo(t)
  await runningStack(repoRoot)

  await restartNativeRuntime(makeState(repoRoot))

  assert.deepEqual(system.events.slice(0, 5), [
    'kill -5003 SIGTERM',
    'kill -5002 SIGTERM',
    'kill -5001 SIGTERM',
    '$ pnpm build',
    '$ pnpm build'
  ])
  assert.equal(system.spawns.filter(call => call.args[0] === 'start').length, 3)
  assert.notEqual(await readFile(pidFile(repoRoot, 'web'), 'utf8'), '5001\n')
})

// ---------------------------------------------------------------------------
// printStatusSummary
// ---------------------------------------------------------------------------

async function statusOutput(t, state) {
  const lines = []

  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')))
  await printStatusSummary(state)

  return lines.join('\n')
}

test('status: reports each service as running+healthy, running+unhealthy or stopped, with its pid, URL and log file', async t => {
  const repoRoot = await makeRepo(t)
  postgresInstalled()
  await writePidFile(repoRoot, 'web', '5001\n')
  await writePidFile(repoRoot, 'docs', '5002\n')
  system.alive.add(5001).add(5002)
  system.fetch = async url => ({ ok: url.includes(':2288') })

  const output = await statusOutput(t, makeState(repoRoot))

  assert.match(output, /^Mode: native$/m)
  assert.ok(output.includes(`\nInstall path: ${repoRoot}\n`))
  assert.match(output, /^Database ready: yes$/m)
  assert.ok(
    output.includes(
      '  - web: running (pid 5001) [healthy] http://127.0.0.1:2288 (health: http://127.0.0.1:2288/api/health)'
    )
  )
  assert.ok(
    output.includes(
      '  - docs: running (pid 5002) [unhealthy] http://127.0.0.1:3000 (health: http://127.0.0.1:3000/api/health)'
    )
  )
  assert.ok(
    output.includes(
      '  - openapi: stopped http://127.0.0.1:4500 (health: http://127.0.0.1:4500/health)'
    )
  )

  for (const name of ['web', 'docs', 'openapi']) {
    assert.ok(output.includes(`  - ${name}: ${logFile(repoRoot, name)}`))
  }
})

test('status: is read-only — it only probes, never starts, builds or signals', async t => {
  const repoRoot = await makeRepo(t)
  postgresInstalled()
  await runningStack(repoRoot)

  await statusOutput(t, makeState(repoRoot))

  assert.deepEqual(commands(), ['pg_isready -h 127.0.0.1 -p 5433'])
  assert.deepEqual(system.signals, [])

  for (const name of ['web', 'docs', 'openapi']) {
    assert.equal(await exists(pidFile(repoRoot, name)), true)
  }
})

test('status: a stopped service is not health-checked, and a stale pid counts as stopped', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '5001\n')

  const output = await statusOutput(t, makeState(repoRoot))

  assert.match(output, /- web: stopped /)
  assert.deepEqual(
    system.events.filter(event => event.startsWith('fetch')),
    []
  )
})

test('status: a health endpoint that refuses the connection means unhealthy, not a crash', async t => {
  const repoRoot = await makeRepo(t)
  await writePidFile(repoRoot, 'web', '5001\n')
  system.alive.add(5001)
  system.fetch = async () => {
    throw new TypeError('fetch failed')
  }

  const output = await statusOutput(t, makeState(repoRoot))

  assert.match(output, /- web: running \(pid 5001\) \[unhealthy\]/)
})

test('status: the database is "not ready" when pg_isready is missing (not probed) or exits non-zero', async t => {
  const repoRoot = await makeRepo(t)

  assert.match(
    await statusOutput(t, makeState(repoRoot)),
    /^Database ready: no$/m
  )
  assert.deepEqual(commands(), [])

  postgresInstalled()
  system.respond = () => fail(2)

  assert.match(
    await statusOutput(t, makeState(repoRoot)),
    /^Database ready: no$/m
  )
})
