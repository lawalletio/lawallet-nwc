import type { Instrumentation } from 'next'

/**
 * Runs data migrations that require application-owned secrets. SQL migrations
 * remain secret-free; the server does not accept traffic until this completes.
 *
 * Also initializes Sentry when SENTRY_DSN is set — with no DSN, nothing
 * Sentry-related is even imported.
 */
export async function register() {
  if (
    process.env.NEXT_RUNTIME === 'edge' ||
    process.env.NEXT_PHASE === 'phase-production-build'
  ) {
    return
  }

  if (process.env.SENTRY_DSN) {
    const Sentry = await import('@sentry/nextjs')
    const { scrubEvent, scrubLog } = await import('@/lib/observability/pii')
    const { sampleServerTrace } =
      await import('@/lib/observability/traces-sampler')
    const { SENTRY_DATA_COLLECTION, SENTRY_TRACE_LIFECYCLE } =
      await import('@/lib/observability/sentry-options')
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment:
        process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
      tracesSampler: sampleServerTrace,
      traceLifecycle: SENTRY_TRACE_LIFECYCLE,
      dataCollection: SENTRY_DATA_COLLECTION,
      beforeSend: event => scrubEvent(event),
      beforeSendTransaction: event => scrubEvent(event),
      // pino warn+ lines go to Sentry Logs (not issues: reportError owns those).
      integrations: [
        Sentry.pinoIntegration({ log: { levels: ['warn', 'error', 'fatal'] } })
      ],
      beforeSendLog: log => scrubLog(log)
    })
  }

  try {
    const { migrateRemoteWalletNwcConfigs } =
      await import('@/lib/wallet/migrate-remote-wallet-vault')
    await migrateRemoteWalletNwcConfigs()
    const { migrateProxyNwcVault } =
      await import('@/lib/proxy/migrate-nwc-vault')
    await migrateProxyNwcVault()
  } catch (error) {
    const { createLogger } = await import('@/lib/logger')
    const log = createLogger({ module: 'instrumentation' })
    log.error({ err: error }, 'instrumentation.migration_failed')

    if (process.env.SENTRY_DSN) {
      try {
        const Sentry = await import('@sentry/nextjs')
        Sentry.captureException(error, {
          tags: { phase: 'instrumentation', migration: 'nwc-vault' }
        })
      } catch {
        // Sentry failure must not block startup
      }
    }

    throw error
  }

  try {
    const { ensureZapReceiptSigner } =
      await import('@/lib/proxy/initialize-receipt-signer')
    await ensureZapReceiptSigner()
  } catch (error) {
    const { createLogger } = await import('@/lib/logger')
    const log = createLogger({ module: 'instrumentation' })
    log.error({ err: error }, 'instrumentation.proxy_signer_init_failed')

    if (process.env.SENTRY_DSN) {
      try {
        const Sentry = await import('@sentry/nextjs')
        Sentry.captureException(error, {
          tags: { phase: 'instrumentation', init: 'proxy-receipt-signer' }
        })
      } catch {
        // Sentry failure must not block startup
      }
    }

    throw error
  }

  // Not awaited: they only log, and must not hold the first request back.
  void import('@/lib/public-url').then(m => m.warnIfNoPublicAddress())
  void import('@/lib/auth/managed-key').then(m => m.reportManagedKeys())

  // Cash-out swap status cron. Only where a server process lives on;
  // serverless (Vercel) relies on the NWC listener's swap tick instead.
  if (!process.env.VERCEL) {
    const { startSwapCron } = await import('@/lib/integrations/swap-cron')
    startSwapCron()
  }
}

export const onRequestError: Instrumentation.onRequestError = async (
  ...args
) => {
  if (!process.env.SENTRY_DSN || process.env.NEXT_RUNTIME === 'edge') return
  const Sentry = await import('@sentry/nextjs')
  return Sentry.captureRequestError(...args)
}
