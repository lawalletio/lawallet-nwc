import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  commandExists,
  findAvailablePort,
  isPortAvailable,
  isProcessRunning,
  runCommand,
  sleep,
  waitForHttp
} from '../src/lib/process.js'

// The only real children started here are this same Node binary running a
// one-line script, plus `which` for commandExists. Nothing else is spawned.
const node = process.execPath

function script(source) {
  return ['-e', source]
}

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-proc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// Advances a fake clock until `run()` settles.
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

function withoutHttpSkip(t) {
  const saved = process.env.LAWALLET_SKIP_HTTP_WAIT

  delete process.env.LAWALLET_SKIP_HTTP_WAIT
  t.after(() => {
    if (saved !== undefined) process.env.LAWALLET_SKIP_HTTP_WAIT = saved
  })
}

// ---------------------------------------------------------------------------
// runCommand
// ---------------------------------------------------------------------------

test('runCommand: a successful captured command resolves with code 0 and trimmed stdout/stderr', async () => {
  const result = await runCommand(
    node,
    script('console.log("  out  "); console.error("  err  ")'),
    { capture: true }
  )

  assert.deepEqual(result, { code: 0, stdout: 'out', stderr: 'err' })
})

test('runCommand: a non-zero exit rejects, naming the command, its arguments and its stderr', async () => {
  await assert.rejects(
    runCommand(node, script('console.error("boom"); process.exit(3)'), {
      capture: true
    }),
    {
      message: `Command failed (${node} -e console.error("boom"); process.exit(3)): boom`
    }
  )
})

test('runCommand: a non-zero exit with nothing on stderr reports the exit code instead', async () => {
  await assert.rejects(
    runCommand(node, script('process.exit(7)'), { capture: true }),
    { message: `Command failed (${node} -e process.exit(7)): exit code 7` }
  )
})

test('runCommand: without capture the output is not collected and a failure still reports the exit code', async () => {
  const ok = await runCommand(node, script('console.log("ignored")'), {
    stdio: 'ignore'
  })

  assert.deepEqual(ok, { code: 0, stdout: '', stderr: '' })
  await assert.rejects(
    runCommand(node, script('console.error("lost"); process.exit(2)'), {
      stdio: 'ignore'
    }),
    /exit code 2$/
  )
})

test('runCommand: allowFailure turns a non-zero exit into a result carrying the code and the output', async () => {
  const result = await runCommand(
    node,
    script('console.log("partial"); console.error("why"); process.exit(4)'),
    { capture: true, allowFailure: true }
  )

  assert.deepEqual(result, { code: 4, stdout: 'partial', stderr: 'why' })
})

test('runCommand: a child killed by a signal is a failure', async () => {
  await assert.rejects(
    runCommand(node, script('process.kill(process.pid, "SIGKILL")'), {
      capture: true
    }),
    /^Error: Command failed \(.* -e process\.kill\(process\.pid, "SIGKILL"\)\): exit code null$/
  )
})

test(
  'runCommand: with allowFailure a child killed by a signal is still not reported as exit code 0',
  {
    todo: 'bug: `code ?? 0` maps a signal death (code null) to 0, so isPostgresReady() reads a killed pg_isready as "ready"'
  },
  async () => {
    const result = await runCommand(
      node,
      script('process.kill(process.pid, "SIGKILL")'),
      { capture: true, allowFailure: true }
    )

    assert.notEqual(result.code, 0)
  }
)

test('runCommand: a command that cannot be spawned rejects with the spawn error, even under allowFailure', async t => {
  const dir = await makeTempDir(t)
  const missing = path.join(dir, 'no-such-binary')

  for (const allowFailure of [false, true]) {
    await assert.rejects(
      runCommand(missing, ['--version'], { capture: true, allowFailure }),
      { code: 'ENOENT', syscall: `spawn ${missing}` }
    )
  }
})

test('runCommand: runs in the given cwd with the given variables layered over the parent environment', async t => {
  const dir = await realpath(await makeTempDir(t))

  process.env.LAWALLET_TEST_INHERITED = 'from-parent'
  process.env.LAWALLET_TEST_OVERRIDDEN = 'from-parent'
  t.after(() => {
    delete process.env.LAWALLET_TEST_INHERITED
    delete process.env.LAWALLET_TEST_OVERRIDDEN
  })

  const { stdout } = await runCommand(
    node,
    script(
      'console.log(JSON.stringify([process.cwd(), process.env.LAWALLET_TEST_INHERITED, process.env.LAWALLET_TEST_OVERRIDDEN, process.env.LAWALLET_TEST_ADDED]))'
    ),
    {
      capture: true,
      cwd: dir,
      env: {
        LAWALLET_TEST_OVERRIDDEN: 'from-option',
        LAWALLET_TEST_ADDED: 'added'
      }
    }
  )

  assert.deepEqual(JSON.parse(stdout), [
    dir,
    'from-parent',
    'from-option',
    'added'
  ])
})

test('runCommand: captured stdin is closed, so a child that reads it does not hang', async () => {
  const { stdout } = await runCommand(
    node,
    script(
      'let n = 0; process.stdin.on("data", c => (n += c.length)).on("end", () => console.log("eof", n))'
    ),
    { capture: true }
  )

  assert.equal(stdout, 'eof 0')
})

// ---------------------------------------------------------------------------
// commandExists
// ---------------------------------------------------------------------------

test('commandExists: true only for an executable on PATH', async t => {
  const dir = await makeTempDir(t)
  const savedPath = process.env.PATH

  await writeFile(path.join(dir, 'lawallet-fake-tool'), '#!/bin/sh\n')
  await chmod(path.join(dir, 'lawallet-fake-tool'), 0o755)
  await writeFile(path.join(dir, 'lawallet-not-executable'), '#!/bin/sh\n')
  await chmod(path.join(dir, 'lawallet-not-executable'), 0o644)

  // `which` itself has to be reachable; everything else comes from `dir`.
  process.env.PATH = `${dir}:/usr/bin:/bin`
  t.after(() => {
    process.env.PATH = savedPath
  })

  assert.equal(commandExists('lawallet-fake-tool'), true)
  assert.equal(commandExists('lawallet-not-executable'), false)
  assert.equal(commandExists('lawallet-definitely-missing'), false)
})

// ---------------------------------------------------------------------------
// ports
// ---------------------------------------------------------------------------

async function occupyPort(t) {
  const server = net.createServer()

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))

  const { port } = server.address()

  // Keep the 20-port search window below 65535; this one stays occupied.
  return port > 65_500 ? occupyPort(t) : { port, server }
}

test('isPortAvailable: false while something listens on the loopback port, true once it is released', async t => {
  const { port, server } = await occupyPort(t)

  assert.equal(await isPortAvailable(port), false)

  await new Promise(resolve => server.close(resolve))

  assert.equal(await isPortAvailable(port), true)
})

test('findAvailablePort: skips an occupied start port and returns a later free one within the window', async t => {
  const { port } = await occupyPort(t)
  const found = await findAvailablePort(port)

  assert.ok(found > port && found < port + 20, `got ${found} from ${port}`)
  assert.equal(await isPortAvailable(found), true)
})

test('findAvailablePort: returns the start port itself when it is free', async t => {
  const { port, server } = await occupyPort(t)

  await new Promise(resolve => server.close(resolve))

  assert.equal(await findAvailablePort(port), port)
})

test('findAvailablePort: fails with the start port in the message once the attempts are used up', async t => {
  const { port } = await occupyPort(t)

  await assert.rejects(findAvailablePort(port, 1), {
    message: `Could not find an available port starting at ${port}.`
  })
})

// ---------------------------------------------------------------------------
// isProcessRunning / sleep
// ---------------------------------------------------------------------------

test('isProcessRunning: true for a live pid, false once the process has exited', async () => {
  assert.equal(isProcessRunning(process.pid), true)

  const { stdout } = await runCommand(
    node,
    script('console.log(process.pid)'),
    {
      capture: true
    }
  )

  assert.equal(isProcessRunning(Number(stdout)), false)
})

test('sleep: resolves only after the requested delay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let done = false
  const pending = sleep(1_000).then(() => {
    done = true
  })

  t.mock.timers.tick(999)
  await Promise.resolve()
  assert.equal(done, false)

  t.mock.timers.tick(1)
  await pending
  assert.equal(done, true)
})

// ---------------------------------------------------------------------------
// waitForHttp
// ---------------------------------------------------------------------------

test('waitForHttp: LAWALLET_SKIP_HTTP_WAIT=true returns at once without any request', async t => {
  const saved = process.env.LAWALLET_SKIP_HTTP_WAIT
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('must not be called')
  })

  process.env.LAWALLET_SKIP_HTTP_WAIT = 'true'
  t.after(() => {
    if (saved === undefined) delete process.env.LAWALLET_SKIP_HTTP_WAIT
    else process.env.LAWALLET_SKIP_HTTP_WAIT = saved
  })

  assert.equal(await waitForHttp('http://127.0.0.1:1/health'), true)
  assert.equal(fetchMock.mock.callCount(), 0)
})

test('waitForHttp: any other value of the variable does not skip the wait', async t => {
  const saved = process.env.LAWALLET_SKIP_HTTP_WAIT
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true
  }))

  process.env.LAWALLET_SKIP_HTTP_WAIT = '1'
  t.after(() => {
    if (saved === undefined) delete process.env.LAWALLET_SKIP_HTTP_WAIT
    else process.env.LAWALLET_SKIP_HTTP_WAIT = saved
  })

  assert.equal(await waitForHttp('http://127.0.0.1:1/health'), true)
  assert.equal(fetchMock.mock.callCount(), 1)
})

test('waitForHttp: keeps polling the same URL through refused connections and error statuses until it answers ok', async t => {
  withoutHttpSkip(t)

  const answers = [
    () => {
      throw new TypeError('fetch failed')
    },
    () => ({ ok: false, status: 503 }),
    () => ({ ok: true, status: 200 })
  ]
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    answers.shift()()
  )

  const { value, error } = await withFakeClock(t, () =>
    waitForHttp('http://127.0.0.1:1/health')
  )

  assert.equal(error, undefined)
  assert.equal(value, true)
  assert.deepEqual(
    fetchMock.mock.calls.map(call => call.arguments[0]),
    [
      'http://127.0.0.1:1/health',
      'http://127.0.0.1:1/health',
      'http://127.0.0.1:1/health'
    ]
  )
})

test('waitForHttp: gives up with the URL in the message once the timeout has elapsed', async t => {
  withoutHttpSkip(t)
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 502 }))

  const { error, elapsedMs } = await withFakeClock(t, () =>
    waitForHttp('http://127.0.0.1:1/health', 10_000)
  )

  assert.equal(
    error?.message,
    'Timed out waiting for http://127.0.0.1:1/health to respond.'
  )
  assert.ok(elapsedMs >= 10_000 && elapsedMs < 13_000, `took ${elapsedMs}ms`)
})

test('waitForHttp: the default timeout is 90 seconds', async t => {
  withoutHttpSkip(t)
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed')
  })

  const { error, elapsedMs } = await withFakeClock(t, () =>
    waitForHttp('http://127.0.0.1:1/health')
  )

  assert.match(error?.message ?? '', /^Timed out waiting for /)
  assert.ok(elapsedMs >= 90_000 && elapsedMs < 93_000, `took ${elapsedMs}ms`)
})
