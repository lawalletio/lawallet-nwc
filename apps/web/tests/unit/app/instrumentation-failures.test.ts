import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  migrateRemoteWalletNwcConfigs: vi.fn(),
  migrateProxyNwcVault: vi.fn(),
  ensureZapReceiptSigner: vi.fn(),
  startSwapCron: vi.fn(),
  sentry: {
    init: vi.fn(),
    captureException: vi.fn(),
    captureRequestError: vi.fn(),
    pinoIntegration: vi.fn(() => ({ name: 'Pino' }))
  }
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/wallet/migrate-remote-wallet-vault', () => ({
  migrateRemoteWalletNwcConfigs: mocks.migrateRemoteWalletNwcConfigs
}))
vi.mock('@/lib/proxy/migrate-nwc-vault', () => ({
  migrateProxyNwcVault: mocks.migrateProxyNwcVault
}))
vi.mock('@/lib/proxy/initialize-receipt-signer', () => ({
  ensureZapReceiptSigner: mocks.ensureZapReceiptSigner
}))
vi.mock('@/lib/integrations/swap-cron', () => ({
  startSwapCron: mocks.startSwapCron
}))
vi.mock('@/lib/public-url', () => ({ warnIfNoPublicAddress: vi.fn() }))
vi.mock('@/lib/auth/managed-key', () => ({ reportManagedKeys: vi.fn() }))
vi.mock('@sentry/nextjs', () => mocks.sentry)

import { onRequestError, register } from '@/instrumentation'
import { logger } from '@/lib/logger'

const DSN = 'https://key@o1.ingest.sentry.io/1'
const NPUB = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqdl7y9r'

type RequestErrorArgs = Parameters<typeof onRequestError>
const REQUEST_ERROR = [
  new Error('render failed'),
  { path: '/wallet', method: 'GET', headers: {} },
  { routerKind: 'App Router', routePath: '/wallet', routeType: 'render' }
] as unknown as RequestErrorArgs

beforeEach(() => {
  vi.clearAllMocks()
  for (const name of [
    'NEXT_RUNTIME',
    'NEXT_PHASE',
    'SENTRY_DSN',
    'VERCEL',
    'VERCEL_ENV'
  ]) {
    vi.stubEnv(name, undefined)
  }
  mocks.migrateRemoteWalletNwcConfigs.mockResolvedValue(0)
  mocks.migrateProxyNwcVault.mockResolvedValue(undefined)
  mocks.ensureZapReceiptSigner.mockResolvedValue(false)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('server start-up', () => {
  it('runs nothing on the edge runtime, which has neither the database nor the secrets', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    vi.stubEnv('SENTRY_DSN', DSN)

    await register()

    expect(mocks.sentry.init).not.toHaveBeenCalled()
    expect(mocks.migrateRemoteWalletNwcConfigs).not.toHaveBeenCalled()
    expect(mocks.ensureZapReceiptSigner).not.toHaveBeenCalled()
    expect(mocks.startSwapCron).not.toHaveBeenCalled()
  })

  it('refuses to start when the wallet vault migration fails, and does not go on to the later steps', async () => {
    const failure = new Error(
      'NWC_VAULT_SECRET does not decrypt stored wallets'
    )
    mocks.migrateRemoteWalletNwcConfigs.mockRejectedValue(failure)

    await expect(register()).rejects.toBe(failure)

    expect(mocks.migrateProxyNwcVault).not.toHaveBeenCalled()
    expect(mocks.ensureZapReceiptSigner).not.toHaveBeenCalled()
    expect(mocks.startSwapCron).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure },
      'instrumentation.migration_failed'
    )
    // No DSN: Sentry is never touched.
    expect(mocks.sentry.captureException).not.toHaveBeenCalled()
  })

  it('refuses to start when the proxy vault migration fails', async () => {
    const failure = new Error('proxy vault locked')
    mocks.migrateProxyNwcVault.mockRejectedValue(failure)

    await expect(register()).rejects.toBe(failure)

    expect(mocks.ensureZapReceiptSigner).not.toHaveBeenCalled()
    expect(mocks.startSwapCron).not.toHaveBeenCalled()
  })

  it('reports a failed migration to Sentry when it is configured', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    const failure = new Error('migration failed')
    mocks.migrateRemoteWalletNwcConfigs.mockRejectedValue(failure)

    await expect(register()).rejects.toBe(failure)

    expect(mocks.sentry.captureException).toHaveBeenCalledWith(failure, {
      tags: { phase: 'instrumentation', migration: 'nwc-vault' }
    })
  })

  it('still fails with the migration error when reporting it to Sentry fails too', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    const failure = new Error('migration failed')
    mocks.migrateRemoteWalletNwcConfigs.mockRejectedValue(failure)
    mocks.sentry.captureException.mockImplementation(() => {
      throw new Error('sentry transport down')
    })

    await expect(register()).rejects.toBe(failure)
  })

  it('refuses to start when the zap receipt signer cannot be prepared, after the migrations ran', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    const failure = new Error('cannot encrypt receipt key')
    mocks.ensureZapReceiptSigner.mockRejectedValue(failure)

    await expect(register()).rejects.toBe(failure)

    expect(mocks.migrateProxyNwcVault).toHaveBeenCalledOnce()
    expect(mocks.startSwapCron).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure },
      'instrumentation.proxy_signer_init_failed'
    )
    expect(mocks.sentry.captureException).toHaveBeenCalledWith(failure, {
      tags: { phase: 'instrumentation', init: 'proxy-receipt-signer' }
    })
  })

  it('still fails with the signer error when reporting it to Sentry fails too', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    const failure = new Error('cannot encrypt receipt key')
    mocks.ensureZapReceiptSigner.mockRejectedValue(failure)
    mocks.sentry.captureException.mockImplementation(() => {
      throw new Error('sentry transport down')
    })

    await expect(register()).rejects.toBe(failure)
  })

  it('starts the swap cron on a long-lived server and not on Vercel', async () => {
    await register()
    expect(mocks.startSwapCron).toHaveBeenCalledOnce()

    mocks.startSwapCron.mockClear()
    vi.stubEnv('VERCEL', '1')
    await register()
    expect(mocks.startSwapCron).not.toHaveBeenCalled()
  })
})

describe('Sentry', () => {
  it('is not initialised without a DSN', async () => {
    await register()

    expect(mocks.sentry.init).not.toHaveBeenCalled()
  })

  it('is initialised for the deployment environment, before the migrations run', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    vi.stubEnv('VERCEL_ENV', 'preview')

    await register()

    expect(mocks.sentry.init).toHaveBeenCalledOnce()
    expect(mocks.sentry.init.mock.calls[0][0]).toMatchObject({
      dsn: DSN,
      environment: 'preview'
    })
    expect(mocks.sentry.init.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.migrateRemoteWalletNwcConfigs.mock.invocationCallOrder[0]
    )
  })

  it('scrubs identifiers out of events, transactions and logs before they leave', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    await register()
    const options = mocks.sentry.init.mock.calls[0][0]

    const event = options.beforeSend({ message: `login failed for ${NPUB}` })
    const transaction = options.beforeSendTransaction({
      transaction: `GET /api/users/${NPUB}`
    })
    const log = options.beforeSendLog({
      level: 'warn',
      message: `no wallet for ${NPUB}`
    })

    expect(JSON.stringify([event, transaction, log])).not.toContain(NPUB)
    expect(event.message).toContain('login failed for')
  })

  it('forwards only warnings and worse from the logger', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    await register()

    expect(mocks.sentry.pinoIntegration).toHaveBeenCalledWith({
      log: { levels: ['warn', 'error', 'fatal'] }
    })
  })
})

describe('onRequestError', () => {
  it('reports a request error to Sentry when it is configured', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)

    await onRequestError(...REQUEST_ERROR)

    expect(mocks.sentry.captureRequestError).toHaveBeenCalledWith(
      ...REQUEST_ERROR
    )
  })

  it('does nothing without a DSN', async () => {
    await onRequestError(...REQUEST_ERROR)

    expect(mocks.sentry.captureRequestError).not.toHaveBeenCalled()
  })

  it('does nothing on the edge runtime', async () => {
    vi.stubEnv('SENTRY_DSN', DSN)
    vi.stubEnv('NEXT_RUNTIME', 'edge')

    await onRequestError(...REQUEST_ERROR)

    expect(mocks.sentry.captureRequestError).not.toHaveBeenCalled()
  })
})
