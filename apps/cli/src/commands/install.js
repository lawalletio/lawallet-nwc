import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  ensureCloneTargetAvailable,
  getWebDir,
  resolveInstallTarget
} from '../lib/paths.js'
import {
  DEFAULT_APP_PORT,
  DEFAULT_DOCS_PORT,
  DEFAULT_DOCKER_POSTGRES_PORT,
  DEFAULT_MODE,
  DEFAULT_OPENAPI_PORT,
  DEFAULT_REPO_URL,
  DEFAULT_WEB_PORT,
  CLI_VERSION,
  createComposeProjectName,
  createDatabaseName,
  createDatabasePassword,
  createDatabaseUser,
  createInstanceId,
  createJwtSecret
} from '../lib/shared.js'
import {
  findAvailablePort,
  isPortAvailable,
  runCommand
} from '../lib/process.js'
import { promptConfirm, promptText } from '../lib/prompt.js'
import {
  buildInstallState,
  writeInstallState,
  writeNativeEnvFile,
  writeRootEnvFile
} from '../lib/state.js'
import {
  cloneRepository,
  detectPackageManager,
  detectRequestedMode,
  ensureGitInstalled,
  ensurePnpmInstalled,
  ensureWorkspaceInstalled
} from '../lib/system.js'
import {
  assertImagePublished,
  assertNoDatabaseVolume,
  detectDockerEnvironment,
  printDockerStatus,
  startDockerStack
} from '../lib/docker.js'
import {
  assertNoNativeDatabase,
  createNativeDatabase,
  prepareNativePostgres,
  printStatusSummary,
  startNativeRuntime
} from '../lib/native-service.js'

function parsePort(value, label) {
  const port = Number.parseInt(String(value), 10)

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`${label} must be a valid TCP port.`)
  }

  return port
}

async function findAvailableDistinctPort(
  startPort,
  reservedPorts,
  attempts = 50
) {
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = startPort + offset

    if (reservedPorts.has(port)) {
      continue
    }

    if (await isPortAvailable(port)) {
      return port
    }
  }

  throw new Error(`Could not find an available port starting at ${startPort}.`)
}

function parsePublicUrl(value) {
  let url

  try {
    url = new URL(value)
  } catch {
    url = null
  }

  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error(
      'The public URL must be an http(s) address, e.g. https://wallet.example.com.'
    )
  }

  // It is written to .env files as it is, where `$`, quotes and backticks mean
  // something.
  if (!/^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/i.test(url.hostname)) {
    throw new Error(
      'The host of the public URL may only have letters, digits, dots and hyphens.'
    )
  }

  return url.origin
}

function assertDistinctPorts(entries) {
  const seen = new Map()

  for (const [label, port] of entries) {
    if (port === undefined) {
      continue
    }

    const existing = seen.get(port)

    if (existing) {
      throw new Error(
        `${label} must not reuse port ${port}; it is already assigned to ${existing}.`
      )
    }

    seen.set(port, label)
  }
}

function parseInstallArguments(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: 'string', short: 'd' },
      mode: { type: 'string' },
      repo: { type: 'string' },
      ref: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      'app-port': { type: 'string' },
      'docs-port': { type: 'string' },
      'openapi-port': { type: 'string' },
      'postgres-port': { type: 'string' },
      'public-url': { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  })

  if (values.help) {
    return { help: true }
  }

  if (positionals.length > 1) {
    throw new Error(
      'Expected at most one positional argument for the install directory.'
    )
  }

  const mode = values.mode || DEFAULT_MODE

  if (!['auto', 'docker', 'native'].includes(mode)) {
    throw new Error('Install mode must be one of: auto, docker, native.')
  }

  return {
    help: false,
    dir: values.dir || positionals[0],
    mode,
    repo: values.repo || process.env.LAWALLET_REPO_URL || DEFAULT_REPO_URL,
    // The release this CLI was cut from, never whatever `main` holds today.
    // An empty LAWALLET_REPO_REF clones the default branch (CLI development).
    ref: values.ref ?? process.env.LAWALLET_REPO_REF ?? `v${CLI_VERSION}`,
    yes: values.yes ?? false,
    appPort: values['app-port']
      ? parsePort(values['app-port'], 'The app port')
      : undefined,
    docsPort: values['docs-port']
      ? parsePort(values['docs-port'], 'The docs port')
      : undefined,
    openapiPort: values['openapi-port']
      ? parsePort(values['openapi-port'], 'The OpenAPI port')
      : undefined,
    postgresPort: values['postgres-port']
      ? parsePort(values['postgres-port'], 'The Postgres port')
      : undefined,
    publicUrl: values['public-url']
      ? parsePublicUrl(values['public-url'])
      : undefined
  }
}

function printInstallHelp() {
  console.log(`lawallet install

Usage:
  lawallet install [--dir <path>] [--mode auto|docker|native] [--repo <url>] [--ref <tag|branch>] [--yes]
    [--app-port <port>] [--docs-port <port>] [--openapi-port <port>] [--postgres-port <port>]
    [--public-url <url>]

Installs release v${CLI_VERSION}. Docker mode runs the published images (web and
PostgreSQL); native mode also builds and runs the docs and OpenAPI servers.

--public-url is the address people will open this instance at. Nostr sign-in is
only accepted there until an admin sets the endpoint setting. It defaults to
http://127.0.0.1:<app-port>, which works from this machine only.
`)
}

export async function runInstallCommand(args) {
  const options = parseInstallArguments(args)

  if (options.help) {
    printInstallHelp()
    return
  }

  const repoName = path
    .basename(options.repo.replace(/\/+$/, ''))
    .replace(/\.git$/, '')
  const baseDirInput =
    options.dir ||
    (await promptText({
      message: `Base directory for the ${repoName} install`,
      defaultValue: '.',
      skipPrompt: options.yes
    }))

  const target = resolveInstallTarget(baseDirInput, options.repo)
  const packageManager = await detectPackageManager()

  console.log(`\nPreparing LaWallet in ${target.targetDir}`)

  const dockerEnvironment =
    options.mode === 'native' ? null : await detectDockerEnvironment()
  const installMode = detectRequestedMode(options.mode, dockerEnvironment)
  const appPort =
    options.appPort ||
    (await findAvailablePort(
      installMode === 'docker' ? DEFAULT_APP_PORT : DEFAULT_WEB_PORT
    ))

  // Asked and checked before anything is cloned: a mistyped address must not
  // leave a half-made install behind.
  const localUrl = `http://127.0.0.1:${appPort}`
  const publicUrl =
    options.publicUrl ||
    parsePublicUrl(
      await promptText({
        message:
          'Address this instance will be opened at (sign-in is only accepted there)',
        defaultValue: localUrl,
        skipPrompt: options.yes
      })
    )

  await ensureGitInstalled({ packageManager, autoApprove: options.yes })
  await ensureCloneTargetAvailable(target.targetDir)

  if (installMode === 'native' && options.mode === 'auto' && !options.yes) {
    const confirmed = await promptConfirm({
      message:
        'Docker was not available, so LaWallet will install PostgreSQL natively. Continue?',
      defaultValue: true
    })

    if (!confirmed) {
      throw new Error('Install cancelled by user.')
    }
  }

  // The names come from the path, the password and keys are new each time. So a
  // database that survived an earlier install here must stop this one before
  // anything is cloned or generated.
  const instanceId = createInstanceId(target.targetDir)
  const composeProjectName = createComposeProjectName(instanceId)

  if (installMode === 'docker') {
    await assertImagePublished(CLI_VERSION)
    await assertNoDatabaseVolume(composeProjectName, target.targetDir)
  } else {
    await prepareNativePostgres({ packageManager, autoApprove: options.yes })
    await assertNoNativeDatabase(
      createDatabaseName(instanceId),
      target.targetDir
    )
  }

  await mkdir(target.baseDir, { recursive: true })
  await cloneRepository(options.repo, target.targetDir, options.ref)

  if (installMode === 'native') {
    await ensurePnpmInstalled()
    await ensureWorkspaceInstalled(target.targetDir)
  }

  const reservedPorts = new Set([appPort])
  const docsPort =
    options.docsPort ||
    (await findAvailableDistinctPort(DEFAULT_DOCS_PORT, reservedPorts))
  reservedPorts.add(docsPort)
  const openapiPort =
    options.openapiPort ||
    (await findAvailableDistinctPort(DEFAULT_OPENAPI_PORT, reservedPorts))
  reservedPorts.add(openapiPort)
  const postgresPort =
    installMode === 'docker'
      ? options.postgresPort ||
        (await findAvailableDistinctPort(
          DEFAULT_DOCKER_POSTGRES_PORT,
          reservedPorts
        ))
      : DEFAULT_DOCKER_POSTGRES_PORT

  assertDistinctPorts([
    ['The web app port', appPort],
    ['The docs port', docsPort],
    ['The OpenAPI port', openapiPort],
    ['The Postgres port', postgresPort]
  ])

  const state = buildInstallState({
    repoRoot: target.targetDir,
    mode: installMode,
    appPort,
    docsPort,
    openapiPort,
    postgresPort,
    postgresUser: createDatabaseUser(instanceId),
    postgresPassword: createDatabasePassword(),
    postgresDatabase: createDatabaseName(instanceId),
    jwtSecret: createJwtSecret(),
    keyVaultSecret: createJwtSecret(),
    nwcVaultSecret: createJwtSecret(),
    imageTag: CLI_VERSION,
    publicUrl,
    composeProjectName
  })

  await writeInstallState(target.targetDir, state)
  await writeNativeEnvFile(target.targetDir, state)

  if (installMode === 'docker') {
    await writeRootEnvFile(target.targetDir, state)
    await startDockerStack(state, dockerEnvironment)
  } else {
    await createNativeDatabase(state)

    await runCommand('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
      cwd: getWebDir(target.targetDir)
    })
    await startNativeRuntime(state)
  }

  console.log('\nLaWallet is installed and starting up.\n')

  if (installMode === 'docker') {
    await printDockerStatus(state, dockerEnvironment)
  } else {
    await printStatusSummary(state)
  }

  console.log(`\nNext steps:
  cd ${target.targetDir}
  lawallet service status`)
}
