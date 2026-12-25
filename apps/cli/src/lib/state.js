import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  getDocsDir,
  getInstallStatePath,
  getLawalletStateDir,
  getOpenapiDir,
  getWebDir
} from './paths.js'
import {
  DEFAULT_DOCS_PORT,
  DEFAULT_OPENAPI_PORT,
  DEFAULT_WEB_PORT,
  PUBLISHED_COMPOSE_FILE,
  buildAppHealthUrl,
  buildAppUrl,
  buildDatabaseUrl,
  buildDocsHealthUrl,
  buildOpenApiHealthUrl
} from './shared.js'

function buildServiceRecord(port, buildHealthUrl) {
  return {
    port,
    url: buildAppUrl(port),
    healthUrl: buildHealthUrl(port)
  }
}

/**
 * These files hold the database password and the signing and vault keys.
 * `mode` only applies when the file is created, hence the chmod.
 */
async function writeSecretFile(filePath, contents) {
  await writeFile(filePath, contents, { encoding: 'utf8', mode: 0o600 })
  await chmod(filePath, 0o600)
}

function buildServiceMap({ webPort, docsPort, openapiPort, composeFile }) {
  // The published images are web (and Postgres) only.
  if (composeFile) {
    return { web: buildServiceRecord(webPort, buildAppHealthUrl) }
  }

  return {
    web: buildServiceRecord(webPort, buildAppHealthUrl),
    docs: buildServiceRecord(docsPort, buildDocsHealthUrl),
    openapi: buildServiceRecord(openapiPort, buildOpenApiHealthUrl)
  }
}

function normalizeInstallState(repoRoot, rawState) {
  const webPort =
    rawState?.services?.web?.port ?? rawState?.app?.port ?? DEFAULT_WEB_PORT
  const docsPort = rawState?.services?.docs?.port ?? DEFAULT_DOCS_PORT
  const openapiPort = rawState?.services?.openapi?.port ?? DEFAULT_OPENAPI_PORT
  const services = buildServiceMap({
    webPort,
    docsPort,
    openapiPort,
    composeFile: rawState?.composeFile
  })

  return {
    ...rawState,
    app: services.web,
    services,
    paths: {
      ...rawState?.paths,
      webDir: getWebDir(repoRoot),
      docsDir: getDocsDir(repoRoot),
      openapiDir: getOpenapiDir(repoRoot)
    }
  }
}

export function buildInstallState({
  repoRoot,
  mode,
  appPort,
  docsPort,
  openapiPort,
  postgresPort,
  postgresUser,
  postgresPassword,
  postgresDatabase,
  jwtSecret,
  keyVaultSecret,
  nwcVaultSecret,
  imageTag,
  publicUrl,
  composeProjectName
}) {
  // Docker installs run the published images at this release's tag. A state
  // file without `composeFile` is an older install that built from source: it
  // keeps docker-compose.yml, and with it its existing Postgres volume.
  const published =
    mode === 'docker' ? { composeFile: PUBLISHED_COMPOSE_FILE, imageTag } : {}
  const services = buildServiceMap({
    webPort: appPort,
    docsPort,
    openapiPort,
    ...published
  })

  return {
    version: 3,
    installedAt: new Date().toISOString(),
    repoRoot,
    mode,
    composeProjectName,
    ...published,
    app: services.web,
    services,
    postgres: {
      host: '127.0.0.1',
      port: postgresPort,
      user: postgresUser,
      password: postgresPassword,
      database: postgresDatabase,
      adminDatabase: 'postgres'
    },
    jwtSecret,
    keyVaultSecret,
    nwcVaultSecret,
    publicUrl,
    paths: {
      webDir: getWebDir(repoRoot),
      docsDir: getDocsDir(repoRoot),
      openapiDir: getOpenapiDir(repoRoot)
    }
  }
}

export async function readInstallState(repoRoot) {
  try {
    const file = await readFile(getInstallStatePath(repoRoot), 'utf8')
    return normalizeInstallState(repoRoot, JSON.parse(file))
  } catch {
    return null
  }
}

export async function writeInstallState(repoRoot, state) {
  await mkdir(getLawalletStateDir(repoRoot), { recursive: true })
  await writeSecretFile(
    getInstallStatePath(repoRoot),
    `${JSON.stringify(state, null, 2)}\n`
  )
}

export async function writeRootEnvFile(repoRoot, state) {
  const contents = [
    `COMPOSE_PROJECT_NAME=${state.composeProjectName}`,
    `POSTGRES_DB=${state.postgres.database}`,
    `POSTGRES_USER=${state.postgres.user}`,
    `POSTGRES_PASSWORD=${state.postgres.password}`,
    `POSTGRES_PORT=${state.postgres.port}`,
    `PORT=${state.app.port}`,
    // So a plain `docker compose` here acts on this install. Without it Compose
    // picks docker-compose.yml: same services, another database volume.
    ...(state.composeFile ? [`COMPOSE_FILE=${state.composeFile}`] : []),
    ...(state.imageTag ? [`LAWALLET_TAG=${state.imageTag}`] : []),
    ...(state.services.docs
      ? [
          `DOCS_PORT=${state.services.docs.port}`,
          `OPENAPI_PORT=${state.services.openapi.port}`
        ]
      : []),
    `OPENAPI_SERVER_URL=${state.app.url}`,
    `NODE_ENV=production`,
    // The one address Nostr sign-in is accepted on until an admin sets the
    // `endpoint` setting. Install states from before this was asked have none.
    ...(state.publicUrl ? [`PUBLIC_URL=${state.publicUrl}`] : []),
    `JWT_SECRET=${state.jwtSecret}`,
    // Older install states predate the key vault; omit rather than write an
    // empty value so passkey signup reports "not configured" cleanly.
    ...(state.keyVaultSecret
      ? [`KEY_VAULT_SECRET=${state.keyVaultSecret}`]
      : []),
    ...(state.nwcVaultSecret
      ? [`NWC_VAULT_SECRET=${state.nwcVaultSecret}`]
      : [])
  ].join('\n')

  await writeSecretFile(path.join(repoRoot, '.env'), `${contents}\n`)
}

export async function writeNativeEnvFile(repoRoot, state) {
  const contents = [
    '# Generated by the LaWallet CLI',
    `DATABASE_URL="${buildDatabaseUrl(state)}"`,
    `JWT_SECRET="${state.jwtSecret}"`,
    ...(state.keyVaultSecret
      ? [`KEY_VAULT_SECRET="${state.keyVaultSecret}"`]
      : []),
    ...(state.nwcVaultSecret
      ? [`NWC_VAULT_SECRET="${state.nwcVaultSecret}"`]
      : []),
    'NODE_ENV="production"',
    ...(state.publicUrl ? [`PUBLIC_URL="${state.publicUrl}"`] : []),
    `PORT="${state.app.port}"`
  ].join('\n')

  await writeSecretFile(path.join(getWebDir(repoRoot), '.env'), `${contents}\n`)
}
