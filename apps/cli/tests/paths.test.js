import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureCloneTargetAvailable,
  findRepoRoot,
  getDocsDir,
  getInstallStatePath,
  getLawalletStateDir,
  getLogFilePath,
  getOpenapiDir,
  getPidFilePath,
  getServiceLogFilePath,
  getServicePidFilePath,
  getWebDir,
  resolveInstallTarget
} from '../src/lib/paths.js'

// This checkout is itself a pnpm workspace: a lookup that leaked to the real
// cwd would find *it*. Tests pin cwd here to prove the answer does not.
const thisCheckout = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)

async function makeTempDir(t) {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'lawallet-cli-paths-'))
  )
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function pinCwd(t, cwd) {
  t.mock.method(process, 'cwd', () => cwd)
}

// ---------------------------------------------------------------------------
// resolveInstallTarget
// ---------------------------------------------------------------------------

test('resolveInstallTarget: a relative base is resolved against the current directory and the repo name appended', t => {
  pinCwd(t, '/work/here')

  assert.deepEqual(
    resolveInstallTarget(
      './installs',
      'https://github.com/lawalletio/lawallet-nwc.git'
    ),
    {
      baseDir: '/work/here/installs',
      repoDirName: 'lawallet-nwc',
      targetDir: '/work/here/installs/lawallet-nwc'
    }
  )
})

test('resolveInstallTarget: no base (undefined or empty) means the current directory, as the help text documents', t => {
  pinCwd(t, '/work/here')

  for (const base of [undefined, '', '.']) {
    assert.equal(
      resolveInstallTarget(base, '/src/custom-fork').targetDir,
      '/work/here/custom-fork'
    )
  }
})

test('resolveInstallTarget: an absolute base ignores the current directory entirely', t => {
  pinCwd(t, '/work/here')

  assert.deepEqual(resolveInstallTarget('/opt/apps', '/src/lawallet-nwc/'), {
    baseDir: '/opt/apps',
    repoDirName: 'lawallet-nwc',
    targetDir: '/opt/apps/lawallet-nwc'
  })
})

// ---------------------------------------------------------------------------
// ensureCloneTargetAvailable
// ---------------------------------------------------------------------------

test('ensureCloneTargetAvailable: accepts a target that does not exist yet or is an empty directory', async t => {
  const dir = await makeTempDir(t)

  await ensureCloneTargetAvailable(path.join(dir, 'missing'))
  await ensureCloneTargetAvailable(dir)
})

test('ensureCloneTargetAvailable: refuses a non-empty directory, naming it, so a clone never lands on existing files', async t => {
  const dir = await makeTempDir(t)
  await writeFile(path.join(dir, '.hidden'), '', 'utf8')

  await assert.rejects(ensureCloneTargetAvailable(dir), {
    message: new RegExp(
      `^The target directory already exists and is not empty: ${RegExp.escape(dir)}\n`
    )
  })
})

// ---------------------------------------------------------------------------
// findRepoRoot
// ---------------------------------------------------------------------------

test('findRepoRoot: walks up from a nested directory to the nearest pnpm-workspace.yaml, whatever the current directory is', async t => {
  const dir = await makeTempDir(t)
  const nested = path.join(dir, 'apps', 'web', 'app')

  await mkdir(nested, { recursive: true })
  await writeFile(path.join(dir, 'pnpm-workspace.yaml'), '', 'utf8')
  pinCwd(t, thisCheckout)

  assert.equal(findRepoRoot(nested), dir)
  assert.equal(findRepoRoot(dir), dir)
})

test('findRepoRoot: the nearest workspace wins over an outer one', async t => {
  const dir = await makeTempDir(t)
  const inner = path.join(dir, 'vendor', 'lawallet-nwc')

  await mkdir(path.join(inner, 'apps'), { recursive: true })
  await writeFile(path.join(dir, 'pnpm-workspace.yaml'), '', 'utf8')
  await writeFile(path.join(inner, 'pnpm-workspace.yaml'), '', 'utf8')

  assert.equal(findRepoRoot(path.join(inner, 'apps')), inner)
})

test('findRepoRoot: a relative start directory is resolved against the current directory', async t => {
  const dir = await makeTempDir(t)

  await mkdir(path.join(dir, 'apps', 'web'), { recursive: true })
  await writeFile(path.join(dir, 'pnpm-workspace.yaml'), '', 'utf8')
  pinCwd(t, path.join(dir, 'apps'))

  assert.equal(findRepoRoot('web'), dir)
})

test('findRepoRoot: outside any workspace it fails instead of falling back to the current directory', async t => {
  const dir = await makeTempDir(t)

  pinCwd(t, thisCheckout)

  assert.throws(() => findRepoRoot(dir), {
    message:
      'Could not find the LaWallet repository root from the current directory.'
  })
})

// ---------------------------------------------------------------------------
// derived paths
// ---------------------------------------------------------------------------

test('derived paths: state, pid and log files all live under <repo>/.lawallet and nowhere else', t => {
  pinCwd(t, thisCheckout)

  const repo = '/srv/lawallet-nwc'

  assert.equal(getLawalletStateDir(repo), '/srv/lawallet-nwc/.lawallet')
  assert.equal(
    getInstallStatePath(repo),
    '/srv/lawallet-nwc/.lawallet/install-state.json'
  )
  assert.equal(
    getServicePidFilePath(repo, 'docs'),
    '/srv/lawallet-nwc/.lawallet/lawallet-docs.pid'
  )
  assert.equal(
    getServiceLogFilePath(repo, 'openapi'),
    '/srv/lawallet-nwc/.lawallet/lawallet-openapi.log'
  )
})

test('derived paths: the unqualified pid and log paths are the web service ones', () => {
  const repo = '/srv/lawallet-nwc'

  assert.equal(getPidFilePath(repo), getServicePidFilePath(repo, 'web'))
  assert.equal(getLogFilePath(repo), getServiceLogFilePath(repo, 'web'))
  assert.equal(getPidFilePath(repo), `${repo}/.lawallet/lawallet-web.pid`)
  assert.equal(getLogFilePath(repo), `${repo}/.lawallet/lawallet-web.log`)
})

test('derived paths: the three managed services map to apps/web, apps/docs and packages/openapi of the given repo', t => {
  pinCwd(t, thisCheckout)

  const repo = '/srv/lawallet-nwc'

  assert.equal(getWebDir(repo), '/srv/lawallet-nwc/apps/web')
  assert.equal(getDocsDir(repo), '/srv/lawallet-nwc/apps/docs')
  assert.equal(getOpenapiDir(repo), '/srv/lawallet-nwc/packages/openapi')
})

test('derived paths: a relative repo root stays relative — the current directory is never baked in', t => {
  pinCwd(t, thisCheckout)

  assert.equal(getInstallStatePath('repo'), 'repo/.lawallet/install-state.json')
  assert.equal(getWebDir('repo'), 'repo/apps/web')
  assert.equal(
    getServicePidFilePath('repo', 'web'),
    'repo/.lawallet/lawallet-web.pid'
  )
})
