import test, { beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { runServiceCommand } from '../src/commands/service.js'

// ---------------------------------------------------------------------------
// Fake machine (same seams as native-service.test.js): every child process,
// `which` lookup, signal and HTTP request the command would issue is recorded
// here instead of happening. Installed once, before any test runs.
// ---------------------------------------------------------------------------

const system = {}

function resetSystem() {
  Object.assign(system, {
    available: new Set(),
    respond: () => ({}),
    alive: new Set(),
    spawns: [],
    lookups: [],
    events: [],
    nextPid: 800_001
  })
}

resetSystem()
beforeEach(resetSystem)
delete process.env.LAWALLET_SKIP_HTTP_WAIT

mock.method(childProcess, 'spawnSync', (command, args) => {
  assert.equal(command, 'which', `unexpected spawnSync(${command})`)
  system.lookups.push(args[0])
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

  const { code = 0, stdout = '', stderr = '' } = system.respond(call)

  setImmediate(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout))
    if (stderr) child.stderr.emit('data', Buffer.from(stderr))
    child.emit('close', code)
  })

  return child
})

mock.method(process, 'kill', (pid, signal = 'SIGTERM') => {
  const target = Math.abs(pid)

  if (signal === 0) {
    if (!system.alive.has(target)) {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    }

    return true
  }

  system.events.push(`kill ${pid} ${signal}`)
  system.alive.delete(target)
  return true
})

mock.method(globalThis, 'fetch', async () => ({ ok: true }))

syncBuiltinESMExports()

// ---------------------------------------------------------------------------

function commands() {
  return system.spawns.map(call => [call.command, ...call.args].join(' '))
}

function dockerAvailable() {
  system.available.add('docker')
}

async function makeTempDir(t) {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-svc-'))
  )
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// A directory that looks like an installed checkout: workspace marker, a
// nested app directory, node_modules, and (unless mode is null) install state.
async function makeInstall(t, mode) {
  const repoRoot = await makeTempDir(t)

  await mkdir(path.join(repoRoot, 'apps', 'web'), { recursive: true })
  await mkdir(path.join(repoRoot, 'node_modules'))
  await writeFile(path.join(repoRoot, 'pnpm-workspace.yaml'), '', 'utf8')

  if (mode) {
    await mkdir(path.join(repoRoot, '.lawallet'))
    await writeFile(
      path.join(repoRoot, '.lawallet', 'install-state.json'),
      JSON.stringify({
        version: 3,
        repoRoot,
        mode,
        composeProjectName: 'lawallet_test',
        services: {
          web: { port: 2288 },
          docs: { port: 3000 },
          openapi: { port: 4500 }
        },
        postgres: {
          host: '127.0.0.1',
          port: 5432,
          user: 'lawallet_role',
          password: 'db-password-value',
          database: 'lawallet_db'
        },
        jwtSecret: 'jwt-secret-value'
      }),
      'utf8'
    )
  }

  return repoRoot
}

async function writePid(repoRoot, name, pid) {
  await mkdir(path.join(repoRoot, '.lawallet'), { recursive: true })
  await writeFile(
    path.join(repoRoot, '.lawallet', `lawallet-${name}.pid`),
    `${pid}\n`,
    'utf8'
  )
  system.alive.add(pid)
}

function captureOutput(t) {
  const lines = []

  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')))

  return () => lines.join('\n')
}

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

for (const flag of ['--help', '-h']) {
  test(`service ${flag}: prints the service usage and does nothing else, even outside an install`, async t => {
    const output = captureOutput(t)
    const outside = await makeTempDir(t)

    await runServiceCommand([flag, 'stop', '--cwd', outside])

    assert.match(output(), /^lawallet service\n/)
    assert.match(
      output(),
      /Usage:\n {2}lawallet service <start\|status\|stop\|restart>/
    )
    assert.deepEqual(system.events, [])
    assert.deepEqual(system.lookups, [])
  })
}

test('service: an unknown action is rejected by name before any install is looked up or command run', async t => {
  const repoRoot = await makeInstall(t, 'native')

  await assert.rejects(runServiceCommand(['destroy', '--cwd', repoRoot]), {
    message: 'Unsupported service action: destroy'
  })
  assert.deepEqual(system.events, [])
})

test('service: an unknown flag, or --cwd without a value, is a parse error and nothing runs', async t => {
  const repoRoot = await makeInstall(t, 'native')

  await assert.rejects(
    runServiceCommand(['stop', '--force', '--cwd', repoRoot]),
    { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' }
  )
  await assert.rejects(runServiceCommand(['stop', '--cwd']), {
    code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
  })
  assert.deepEqual(system.events, [])
})

// ---------------------------------------------------------------------------
// locating the install
// ---------------------------------------------------------------------------

test('service --cwd: the install is found by walking up from the given directory, not from where the CLI was started', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const elsewhere = await makeTempDir(t)
  const output = captureOutput(t)

  t.mock.method(process, 'cwd', () => elsewhere)

  await runServiceCommand([
    'status',
    '--cwd',
    path.join(repoRoot, 'apps', 'web')
  ])

  assert.ok(output().includes(`\nInstall path: ${repoRoot}\n`))
})

test('service: without --cwd the current directory is the starting point', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  t.mock.method(process, 'cwd', () => path.join(repoRoot, 'apps', 'web'))

  await runServiceCommand(['status'])

  assert.ok(output().includes(`\nInstall path: ${repoRoot}\n`))
})

test('service: outside a LaWallet checkout it fails with the repository-root message', async t => {
  const outside = await makeTempDir(t)

  await assert.rejects(runServiceCommand(['status', '--cwd', outside]), {
    message:
      'Could not find the LaWallet repository root from the current directory.'
  })
  assert.deepEqual(system.events, [])
})

test('service: a checkout that was never installed is refused, naming the path and the fix', async t => {
  const repoRoot = await makeInstall(t, null)

  await assert.rejects(runServiceCommand(['start', '--cwd', repoRoot]), {
    message: `No LaWallet install metadata was found under ${repoRoot}. Run "lawallet install" first.`
  })
  assert.deepEqual(system.events, [])
})

// ---------------------------------------------------------------------------
// docker installs
// ---------------------------------------------------------------------------

const probe = ['docker info', 'docker compose version']
const ps = 'docker compose ps --format json'

for (const [args, expected] of [
  [['status'], [ps]],
  [[], [ps]],
  [['start'], ['docker compose up -d --build', ps]],
  [['stop'], ['docker compose stop', ps]],
  [['restart'], ['docker compose stop', 'docker compose up -d --build', ps]]
]) {
  test(`service ${args[0] ?? '(no action)'} on a docker install: runs exactly [${expected.join(' → ')}] in the install directory`, async t => {
    const repoRoot = await makeInstall(t, 'docker')
    const output = captureOutput(t)

    dockerAvailable()
    system.respond = call =>
      call.args.includes('ps')
        ? { stdout: '[{"Name":"lawallet-web","State":"running"}]' }
        : {}

    await runServiceCommand([...args, '--cwd', repoRoot])

    assert.deepEqual(commands(), [...probe, ...expected])
    assert.deepEqual(
      system.spawns.slice(probe.length).map(call => call.cwd),
      expected.map(() => repoRoot)
    )
    assert.match(output(), /^Mode: docker$/m)
    assert.match(output(), /- lawallet-web: running/)
    // The native runtime is never touched for a docker install.
    assert.equal(
      system.events.some(event => /pnpm|^kill/.test(event)),
      false
    )
  })
}

test('service on a docker install without Docker: refused with a clear message, no compose command attempted', async t => {
  const repoRoot = await makeInstall(t, 'docker')

  await assert.rejects(runServiceCommand(['start', '--cwd', repoRoot]), {
    message:
      'Docker mode is configured for this install, but Docker is not available.'
  })
  assert.deepEqual(commands(), [])
})

test('service restart on a docker install: a failed stop is surfaced and the stack is not started on top of it', async t => {
  const repoRoot = await makeInstall(t, 'docker')
  const output = captureOutput(t)

  dockerAvailable()
  system.respond = call => (call.args.includes('stop') ? { code: 1 } : {})

  await assert.rejects(runServiceCommand(['restart', '--cwd', repoRoot]), {
    message: 'Command failed (docker compose stop): exit code 1'
  })
  assert.deepEqual(commands(), [...probe, 'docker compose stop'])
  assert.equal(output(), '')
})

// ---------------------------------------------------------------------------
// native installs
// ---------------------------------------------------------------------------

test('service status on a native install: prints the summary and starts, stops or probes Docker for nothing', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  await writePid(repoRoot, 'web', 6001)

  await runServiceCommand(['status', '--cwd', repoRoot])

  assert.match(output(), /^Mode: native$/m)
  assert.match(output(), /- web: running \(pid 6001\) \[healthy\]/)
  assert.match(output(), /- docs: stopped /)
  assert.deepEqual(system.events, [])
  assert.equal(system.lookups.includes('docker'), false)
})

test('service start on a native install: builds, launches web, docs and openapi, then reports them running', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  await runServiceCommand(['start', '--cwd', repoRoot])

  assert.deepEqual(
    system.spawns.map(call => [
      call.args[0],
      path.relative(repoRoot, call.cwd)
    ]),
    [
      ['build', path.join('apps', 'web')],
      ['build', path.join('apps', 'docs')],
      ['start', path.join('apps', 'web')],
      ['start', path.join('apps', 'docs')],
      ['start', path.join('packages', 'openapi')]
    ]
  )
  assert.match(output(), /- web: running/)
  assert.match(output(), /- docs: running/)
  assert.match(output(), /- openapi: running/)
})

test('service stop on a native install: signals the recorded process groups and then reports them stopped', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  await writePid(repoRoot, 'web', 6001)
  await writePid(repoRoot, 'openapi', 6003)

  await runServiceCommand(['stop', '--cwd', repoRoot])

  assert.deepEqual(system.events, ['kill -6003 SIGTERM', 'kill -6001 SIGTERM'])
  assert.match(output(), /- web: stopped /)
  assert.match(output(), /- openapi: stopped /)
})

test('service restart on a native install: stops the old processes before starting new ones', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  await writePid(repoRoot, 'web', 6001)

  await runServiceCommand(['restart', '--cwd', repoRoot])

  assert.deepEqual(system.events, [
    'kill -6001 SIGTERM',
    '$ pnpm build',
    '$ pnpm build',
    '$ pnpm start',
    '$ pnpm start',
    '$ pnpm start'
  ])
  assert.doesNotMatch(output(), /pid 6001/)
  assert.match(output(), /- web: running/)
})

test('service start on a native install: a failed build is surfaced and no misleading status is printed', async t => {
  const repoRoot = await makeInstall(t, 'native')
  const output = captureOutput(t)

  system.respond = () => ({ code: 2 })

  await assert.rejects(runServiceCommand(['start', '--cwd', repoRoot]), {
    message: 'Command failed (pnpm build): exit code 2'
  })
  assert.equal(output(), '')
})
