import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cliEntry = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/index.js'
)

async function makeTempDir(t) {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-index-'))
  )
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// index.js runs `main()` on import and calls process.exit, so it is driven as
// a child process. The child gets an empty directory as its whole PATH, a
// throwaway HOME and cwd: no tool it could shell out to is reachable.
async function runCli(t, args, { env = {}, nodeVersion } = {}) {
  const sandbox = await makeTempDir(t)
  const emptyBin = path.join(sandbox, 'bin')
  const home = path.join(sandbox, 'home')

  await mkdir(emptyBin)
  await mkdir(home)

  const preload = nodeVersion
    ? [
        '--import',
        `data:text/javascript,Object.defineProperty(process.versions,"node",{value:${JSON.stringify(nodeVersion)}})`
      ]
    : []

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...preload, cliEntry, ...args], {
      cwd: sandbox,
      env: {
        PATH: emptyBin,
        HOME: home,
        // Lets `test:coverage` see the lines the child executed.
        ...(process.env.NODE_V8_COVERAGE
          ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }
          : {}),
        ...env
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''

    child.stdout.on('data', chunk => {
      stdout += chunk
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

// ---------------------------------------------------------------------------
// help
// ---------------------------------------------------------------------------

for (const args of [[], ['help'], ['--help'], ['-h']]) {
  test(
    `lawallet ${args[0] ?? '(no arguments)'}: prints the usage for both commands and exits 0`,
    { timeout: 20_000 },
    async t => {
      const { code, stdout, stderr } = await runCli(t, args)

      assert.equal(code, 0)
      assert.equal(stderr, '')
      assert.match(stdout, /^LaWallet CLI\n\nUsage:\n/)
      assert.match(stdout, /^ {2}lawallet install \[options\]$/m)
      assert.match(
        stdout,
        /^ {2}lawallet service <start\|status\|stop\|restart> \[options\]$/m
      )

      for (const option of [
        '--dir, -d <path>',
        '--mode <auto|docker|native>',
        '--repo <git-url-or-path>',
        '--app-port <port>',
        '--docs-port <port>',
        '--openapi-port <port>',
        '--postgres-port <port>',
        '--yes, -y',
        '--cwd <path>'
      ]) {
        assert.ok(stdout.includes(option), `usage does not mention ${option}`)
      }
    }
  )
}

// ---------------------------------------------------------------------------
// unknown input
// ---------------------------------------------------------------------------

test(
  'an unknown command exits 1 and names it on stderr, with nothing on stdout',
  { timeout: 20_000 },
  async t => {
    const { code, stdout, stderr } = await runCli(t, ['uninstall', '--yes'])

    assert.equal(code, 1)
    assert.equal(stdout, '')
    assert.equal(stderr, '\nLaWallet CLI error: Unknown command: uninstall\n')
  }
)

test(
  'an unknown command also shows the usage',
  {
    timeout: 20_000,
    todo: 'gap: only "Unknown command: …" is printed; the user is not told which commands exist'
  },
  async t => {
    const { stdout, stderr } = await runCli(t, ['uninstall'])

    assert.match(stdout + stderr, /Usage:/)
  }
)

test(
  'command names are matched exactly: a flag-like or differently-cased first argument is not a command',
  { timeout: 20_000 },
  async t => {
    for (const first of ['Install', '--yes', 'services']) {
      const { code, stderr } = await runCli(t, [first])

      assert.equal(code, 1)
      assert.match(stderr, new RegExp(`Unknown command: ${first}\n$`))
    }
  }
)

test(
  'an unknown flag on either subcommand exits 1 with the parser error and runs nothing',
  { timeout: 20_000 },
  async t => {
    for (const command of ['install', 'service']) {
      const { code, stdout, stderr } = await runCli(t, [
        command,
        '--frobnicate'
      ])

      assert.equal(code, 1)
      assert.equal(stdout, '')
      assert.match(
        stderr,
        /^\nLaWallet CLI error: Unknown option '--frobnicate'/
      )
    }
  }
)

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

test(
  '`install` hands the remaining arguments to the install command',
  { timeout: 20_000 },
  async t => {
    const { code, stdout, stderr } = await runCli(t, ['install', '--help'])

    assert.equal(code, 0)
    assert.equal(stderr, '')
    assert.match(stdout, /^lawallet install\n\nUsage:\n {2}lawallet install \[/)
    assert.doesNotMatch(stdout, /lawallet service/)
  }
)

test(
  '`service` hands the remaining arguments to the service command',
  { timeout: 20_000 },
  async t => {
    const help = await runCli(t, ['service', '-h'])

    assert.equal(help.code, 0)
    assert.match(help.stdout, /^lawallet service\n\nUsage:\n/)
    assert.doesNotMatch(help.stdout, /lawallet install/)

    const badAction = await runCli(t, ['service', 'destroy'])

    assert.equal(badAction.code, 1)
    assert.equal(
      badAction.stderr,
      '\nLaWallet CLI error: Unsupported service action: destroy\n'
    )
  }
)

test(
  '`service <action> --cwd <dir>` reaches the service command with both the action and the directory',
  { timeout: 20_000 },
  async t => {
    const checkout = await makeTempDir(t)

    await mkdir(path.join(checkout, 'apps', 'web'), { recursive: true })
    await writeFile(path.join(checkout, 'pnpm-workspace.yaml'), '', 'utf8')

    const { code, stdout, stderr } = await runCli(t, [
      'service',
      'restart',
      '--cwd',
      path.join(checkout, 'apps', 'web')
    ])

    assert.equal(code, 1)
    assert.equal(stdout, '')
    assert.equal(
      stderr,
      `\nLaWallet CLI error: No LaWallet install metadata was found under ${checkout}. Run "lawallet install" first.\n`
    )
  }
)

// ---------------------------------------------------------------------------
// error reporting
// ---------------------------------------------------------------------------

test(
  'errors are one line by default; LAWALLET_DEBUG=true adds the stack trace',
  { timeout: 20_000 },
  async t => {
    const quiet = await runCli(t, ['nope'])
    const debug = await runCli(t, ['nope'], {
      env: { LAWALLET_DEBUG: 'true' }
    })
    const notTrue = await runCli(t, ['nope'], { env: { LAWALLET_DEBUG: '1' } })

    assert.doesNotMatch(quiet.stderr, /\n\s+at /)
    assert.doesNotMatch(notTrue.stderr, /\n\s+at /)
    assert.equal(debug.code, 1)
    assert.match(
      debug.stderr,
      /^\nLaWallet CLI error: Unknown command: nope\nError: Unknown command: nope\n\s+at main /
    )
  }
)

// ---------------------------------------------------------------------------
// Node version gate
// ---------------------------------------------------------------------------

const pinNote = /Note: the LaWallet repo is pinned to Node\.js 24\.22\.1/

for (const version of ['20.12.9', '18.20.4']) {
  test(
    `Node ${version} is refused before any command runs`,
    { timeout: 20_000 },
    async t => {
      const { code, stdout, stderr } = await runCli(t, ['help'], {
        nodeVersion: version
      })

      assert.equal(code, 1)
      assert.equal(stdout, '')
      assert.equal(
        stderr,
        '\nLaWallet CLI error: LaWallet CLI requires Node.js 20.13.0 or newer.\n'
      )
    }
  )
}

for (const version of ['20.13.0', '22.11.0', '24.20.9']) {
  test(
    `Node ${version} is accepted with a note about the repo's pinned version`,
    { timeout: 20_000 },
    async t => {
      const { code, stdout, stderr } = await runCli(t, ['help'], {
        nodeVersion: version
      })

      assert.equal(code, 0)
      assert.match(stderr, pinNote)
      assert.match(stdout, /^LaWallet CLI\n/)
    }
  )
}

for (const version of ['24.21.0', '24.22.1', '25.0.0']) {
  test(
    `Node ${version} runs without the pinned-version note`,
    { timeout: 20_000 },
    async t => {
      const { code, stderr } = await runCli(t, ['help'], {
        nodeVersion: version
      })

      assert.equal(code, 0)
      assert.equal(stderr, '')
    }
  )
}
