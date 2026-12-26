// @lawallet-nwc/listener — transport-only NWC relay bridge.
// Reads ACTIVE NWC RemoteWallets from the shared Postgres, keeps live relay
// connections in a pool, forwards NIP-47 notifications to apps/web as
// HMAC-signed webhooks, and proxies NWC requests over the open connections.
// All business logic (payment matching, receipts) stays in apps/web.
import type { NWCClient, Nip47Notification } from '@getalby/sdk'
import { getEnv } from './env'
import { createHttpServer } from './http/server'
import { createLogger, initLogger, patchConsole } from './logger'
import { metrics } from './metrics'
import { createNotificationHandler } from './notification'
import {
  createPgPool,
  loadActiveNwcWallets,
  loadActiveWalletById,
  startWalletChangeListener,
  waitForDb,
  waitForSchema,
  type DesiredWallet
} from './db'
import { NwcPool } from './nwc/pool'
import { CatchupRunner } from './nwc/catchup'
import { DeadWalletProber, type ListenerDowntime } from './nwc/dead-prober'
import {
  bootstrapStore,
  lastEventAtByWallet,
  loadArchiveReportedWalletIds,
  loadListenerLastAliveAt,
  pruneEvents,
  pruneNwcRequests,
  recordWalletActivity,
  recoverInterruptedNwcRequests,
  resetWalletArchiveClock
} from './store'
import { WebhookDispatcher } from './webhook'
import { requestProxyReconcile } from './proxy-reconcile'
import { requestZapSettlement, ZapSettleScheduler } from './zap-settle'
import { requestSwapReconcile } from './swap-reconcile'
import { createProcessErrorReporter } from './process-errors'
import { assertPublicRelays, PublicOnlyWebSocket } from './nwc/private-relay'
import {
  captureException,
  reportError,
  endSentrySession,
  flushSentry,
  initSentry
} from './sentry'

/** Minimum gap between durable liveness writes for the same wallet. */
const LIVENESS_WRITE_INTERVAL_MS = 60_000
/** Grace period after boot before the first archive sweep runs. */
const FIRST_ARCHIVE_SWEEP_DELAY_MS = 60_000

/**
 * How long the service was down, from the ledger's `updated_at` watermark. Must
 * run before the pool starts, since every liveness write moves that watermark.
 *
 * On a read failure we assume the WHOLE pre-boot stretch was unobserved
 * (`lastAliveAt` at the epoch): the wallets then have to accumulate the archive
 * window in observed uptime. Delaying an archive is recoverable; mass-archiving
 * a pool because one query failed is not.
 */
async function loadListenerDowntime(
  pool: Parameters<typeof loadListenerLastAliveAt>[0],
  log: ReturnType<typeof createLogger>
): Promise<ListenerDowntime> {
  const bootedAt = new Date()
  try {
    return { bootedAt, lastAliveAt: await loadListenerLastAliveAt(pool) }
  } catch (err) {
    log.warn({ err }, 'archive.downtime_unknown')
    return { bootedAt, lastAliveAt: new Date(0) }
  }
}

async function main(): Promise<void> {
  // @getalby/sdk's relay layer needs the global WebSocket (Node >= 22).
  // Fail loudly at startup instead of silently never connecting.
  if (typeof globalThis.WebSocket === 'undefined') {
    throw new Error(
      `Node ${process.version} has no global WebSocket — the listener requires Node >= 22 (see .nvmrc).`
    )
  }
  const env = getEnv()
  initSentry(env)
  const logger = initLogger(env)
  patchConsole(logger)
  const log = createLogger({ module: 'main' })

  // Keep-alive backstops. The @getalby/sdk relay layer rejects with bare
  // strings during reconnect churn, and a dying wallet's teardown can float a
  // rejection — none of that should take the daemon down. We deliberately log
  // and keep serving rather than exit: this is a transport daemon whose
  // durable state lives in Postgres and whose relay connections auto-reconnect,
  // so dropping every live connection on one stray async error is worse than
  // continuing. (The /health endpoint still exposes real trouble.)
  const reportProcessError = createProcessErrorReporter(log, {
    onReport: (kind, error) => captureException(error, { tags: { kind } })
  })
  process.on('unhandledRejection', reason =>
    reportProcessError('unhandled_rejection', reason)
  )
  process.on('uncaughtException', err =>
    reportProcessError('uncaught_exception', err)
  )

  const pgPool = createPgPool(env, createLogger({ module: 'db' }))
  await waitForDb(pgPool, log)
  // Fresh installs boot web + listener together — hold until web's
  // `prisma migrate deploy` has created the tables we query.
  await waitForSchema(pgPool, log)
  await bootstrapStore(pgPool)
  const interrupted = await recoverInterruptedNwcRequests(pgPool)
  if (interrupted > 0) {
    log.warn({ count: interrupted }, 'nwc_payment.interrupted_recovered')
  }
  log.info('store.bootstrapped')

  // How long this service was down, read BEFORE the pool writes anything to the
  // ledger (every liveness write moves the same `updated_at` watermark). The
  // idle rule discounts it: wallets cannot be observed idle while nothing is
  // watching, and after a multi-day outage the entire pool looks silent.
  const downtime = await loadListenerDowntime(pgPool, log)

  // The archive policy is the one piece of config an operator is most likely
  // to be surprised by, so state the effective values rather than making them
  // infer the defaults from an absent variable.
  log.info(
    {
      enabled: env.DEAD_WALLET_DETECTION_ENABLED,
      idleHours: env.WALLET_ARCHIVE_IDLE_HOURS,
      deadThresholdHours: env.DEAD_THRESHOLD_HOURS,
      retryMs: env.WALLET_ARCHIVE_RETRY_MS,
      downtimeSeconds: downtime.lastAliveAt
        ? Math.floor(
            (downtime.bootedAt.getTime() - downtime.lastAliveAt.getTime()) /
              1000
          )
        : null
    },
    'archive.policy'
  )

  const dispatcher = new WebhookDispatcher({
    env,
    log: createLogger({ module: 'webhook' }),
    pool: pgPool,
    metrics
  })

  // Zap receipts are only useful while the sender is still looking, so this
  // ticks far more often than the proxy reconciler while web reports open zap
  // invoices, and backs off while it reports none. Web bounds the actual relay
  // traffic with its own per-invoice backoff. Built before the pool so the
  // notification handler can wake it from the very first event.
  const zapScheduler =
    env.ZAP_SETTLE_INTERVAL_MS > 0
      ? new ZapSettleScheduler(
          () =>
            requestZapSettlement(env, createLogger({ module: 'zap-settle' })),
          {
            fastMs: env.ZAP_SETTLE_INTERVAL_MS,
            maxMs: env.ZAP_SETTLE_MAX_INTERVAL_MS
          }
        )
      : null

  // Cash-out swap cron: web refreshes in-flight swaps from their provider.
  // Ticks every SWAP_RECONCILE_INTERVAL_MS while web reports one in flight,
  // backing off to SWAP_RECONCILE_MAX_INTERVAL_MS while none is.
  const swapScheduler =
    env.SWAP_RECONCILE_INTERVAL_MS > 0
      ? new ZapSettleScheduler(
          () =>
            requestSwapReconcile(
              env,
              createLogger({ module: 'swap-reconcile' })
            ),
          {
            fastMs: env.SWAP_RECONCILE_INTERVAL_MS,
            maxMs: env.SWAP_RECONCILE_MAX_INTERVAL_MS
          }
        )
      : null

  // Notifications older than the retention window minus a day are dropped
  // before storage — pruning must never reopen the dedup window.
  const maxAgeMs = (env.EVENT_RETENTION_DAYS - 1) * 24 * 60 * 60 * 1000

  const onNotification = (
    wallet: DesiredWallet,
    n: Nip47Notification
  ): void => {
    // A received payment is the moment a zap may be waiting on its receipt.
    if (n.notification_type === 'payment_received') zapScheduler?.wake()
    void handleNotification(wallet, n).catch(err => {
      log.error({ err, walletId: wallet.id }, 'notification.handler_error')
      reportError(err, 'notification.handler_error')
    })
  }

  // Shared by the live stream (recovered=false) and downtime catch-up
  // (recovered=true).
  const handleNotification = createNotificationHandler({
    pool: pgPool,
    log,
    metrics,
    dispatcher,
    maxAgeMs
  })

  const catchup = new CatchupRunner({
    env,
    log: createLogger({ module: 'catchup' }),
    pool: pgPool,
    metrics,
    process: (wallet, notification) =>
      handleNotification(wallet, notification, true),
    // A wallet that answered list_transactions is alive — keep dead-wallet
    // detection from flagging it.
    onResponsive: walletId => nwcPool.markResponsive(walletId)
  })

  // Fired on subscribe (startup / wallet added / rotation) and on relay
  // reconnects detected by the pool watcher. runForWallet never throws
  // (it catches internally), the .catch is belt-and-suspenders.
  const runCatchup = (wallet: DesiredWallet, client: NWCClient): void => {
    if (nwcPool.hasForegroundPayment(wallet.id)) return
    // list_transactions on a disconnected client re-handshakes the relay.
    if (nwcPool.isRelayCoolingDown(wallet.id)) return
    void catchup
      .runForWallet(wallet, client)
      .then(() => {
        const at = catchup.getLastCatchupAt(wallet.id)
        if (at) nwcPool.noteCatchup(wallet.id, at)
      })
      .catch(err => {
        log.error({ err, walletId: wallet.id }, 'catchup.run_error')
        reportError(err, 'catchup.run_error')
      })
  }

  // Wallets already reported dead in an earlier process lifetime. Loaded from
  // Postgres so a restart cannot re-storm Sentry with warmup failures we have
  // already declared terminal (LAWALLET-LISTENER-1/2).
  const archiveReported = new Set(await loadArchiveReportedWalletIds(pgPool))

  /**
   * Clears the durable "web knows this wallet is dead" mark and gives the wallet
   * a fresh idle window. `onlyIfReported` keeps it a no-op for wallets that were
   * never reported, so it is safe to call on any targeted reconcile.
   */
  const resetArchiveClock = (
    walletId: string,
    opts: { onlyIfReported?: boolean } = {}
  ) => {
    void resetWalletArchiveClock(pgPool, walletId, new Date(), opts)
      .then(reset => {
        if (!reset) return
        archiveReported.delete(walletId)
        // A wallet parked at the 6h archive backoff must not wait it out after
        // being brought back — reconnect it now.
        nwcPool.prioritizeWallet(walletId)
        log.info({ walletId }, 'archive.clock_reset')
      })
      .catch(err => log.warn({ err, walletId }, 'archive.clock_reset_failed'))
  }

  // Proof of life is mirrored to Postgres so the 48h archive clock survives
  // restarts. Throttled per wallet: a busy wallet proves itself constantly and
  // the clock only needs to be roughly right.
  const livenessWrittenAt = new Map<string, number>()
  const persistLiveness = (walletId: string, at: Date, ready: boolean) => {
    // A wallet that completes warmup after being reported dead is demonstrably
    // back: drop the report so its next failure reaches Sentry again instead of
    // being muted forever (the mute is what makes a restart quiet).
    if (ready && archiveReported.has(walletId)) {
      resetArchiveClock(walletId, { onlyIfReported: true })
    }
    const last = livenessWrittenAt.get(walletId) ?? 0
    if (!ready && Date.now() - last < LIVENESS_WRITE_INTERVAL_MS) return
    livenessWrittenAt.set(walletId, Date.now())
    void recordWalletActivity(pgPool, walletId, at, ready).catch(err =>
      log.debug({ err, walletId }, 'liveness.persist_failed')
    )
  }
  // Removed wallets must not keep their throttle entry for the process' life.
  const forgetRemovedWallets = (desired: DesiredWallet[]) => {
    const keep = new Set(desired.map(wallet => wallet.id))
    for (const walletId of livenessWrittenAt.keys()) {
      if (!keep.has(walletId)) livenessWrittenAt.delete(walletId)
    }
  }
  // Stamped once the desired set has been read from Postgres — the part of a
  // reconcile that can stop working. /health reads it.
  let lastReconcileAt = new Date()
  // The last answer from Postgres outside /health's own probe: a reconcile
  // read or a LISTEN heartbeat. /health counts it as the database answering.
  let dbAnsweredAt = lastReconcileAt
  const reconcileAll = (desired: DesiredWallet[]) => {
    lastReconcileAt = dbAnsweredAt = new Date()
    forgetRemovedWallets(desired)
    return nwcPool.reconcile(desired)
  }

  const nwcPool = new NwcPool({
    log: createLogger({ module: 'pool' }),
    relayCooldownBaseMs: env.RELAY_COOLDOWN_BASE_MS,
    relayCooldownMaxMs: env.RELAY_COOLDOWN_MAX_MS,
    connectStaggerMs: env.CONNECT_STAGGER_MS,
    relayMaxSubsPerSocket: env.RELAY_MAX_SUBS_PER_SOCKET,
    ...(env.NWC_ALLOW_PRIVATE_RELAYS
      ? {}
      : {
          relayGuard: {
            check: assertPublicRelays,
            webSocket: PublicOnlyWebSocket
          }
        }),
    onNotification,
    onWalletError: (wallet, error) => {
      captureException(error, { tags: { walletId: wallet.id } })
      void dispatcher
        .sendListenerError(wallet.id, 'connection_failed', error.message)
        .catch(() => {})
    },
    isArchiveReported: walletId => archiveReported.has(walletId),
    onLiveness: persistLiveness,
    // A wallet web brought back (DEAD → ACTIVE, a rotated credential, an
    // un-archived proxy) must not inherit the age that got it archived — nor the
    // Sentry mute. Targeted reconciles only; never the bulk boot reconcile.
    onWalletRestored: (walletId, { readded }) =>
      resetArchiveClock(walletId, { onlyIfReported: !readded }),
    // With catch-up disabled no recovery hooks are registered; the pool still
    // watches relay connectivity because payment readiness depends on it.
    ...(env.CATCHUP_ENABLED
      ? { onSubscribed: runCatchup, onReconnected: runCatchup }
      : {})
  })

  // Reports wallets web should archive: probe-confirmed dead disposable
  // (LNCurl) wallets, and any wallet idle past WALLET_ARCHIVE_IDLE_HOURS —
  // including ones that never completed warmup and can't be probed at all.
  const deadProber = env.DEAD_WALLET_DETECTION_ENABLED
    ? new DeadWalletProber({
        env,
        log: createLogger({ module: 'dead-prober' }),
        pool: nwcPool,
        dispatcher,
        metrics,
        db: pgPool,
        onArchiveReported: walletId => archiveReported.add(walletId),
        downtime
      })
    : null

  nwcPool.seedLastEventAt(await lastEventAtByWallet(pgPool))
  const wallets = await loadActiveNwcWallets(pgPool, log, env)
  log.info({ count: wallets.length }, 'wallets.loaded')
  await reconcileAll(wallets)
  // Re-seed: reconcile created the connections the seed applies to.
  nwcPool.seedLastEventAt(await lastEventAtByWallet(pgPool))

  const changeListener = startWalletChangeListener({
    env,
    log: createLogger({ module: 'listen' }),
    onHeartbeat: () => {
      dbAnsweredAt = new Date()
    },
    onChange: payload => {
      metrics.notifiesReceived++
      if (!payload) {
        metrics.reconciles++
        void loadActiveNwcWallets(pgPool, log, env)
          .then(reconcileAll)
          .catch(err => {
            log.error({ err }, 'reconcile.full_failed')
            reportError(err, 'reconcile.full_failed')
          })
        return
      }
      void loadActiveWalletById(pgPool, payload.id, log, env)
        .then(row => {
          if (!row) livenessWrittenAt.delete(payload.id)
          return nwcPool.reconcileOne(payload.id, row)
        })
        .catch(err => {
          log.error({ err, walletId: payload.id }, 'reconcile.one_failed')
          reportError(err, 'reconcile.one_failed')
        })
    }
  })

  const server = createHttpServer({
    env,
    log: createLogger({ module: 'http' }),
    metrics,
    pgPool,
    nwcPool,
    lastReconcileAt: () => lastReconcileAt,
    dbAnsweredAt: () => dbAnsweredAt,
    // A fresh invoice may be a zap from a wallet that never notifies.
    onInvoiceMinted: () => zapScheduler?.wake()
  })
  await new Promise<void>((resolve, reject) => {
    // Bind failures (EADDRINUSE/EACCES) stay fatal — the service can't serve.
    // After a successful listen, socket 'error' events must only log, never
    // crash the daemon.
    server.once('error', reject)
    server.listen(env.LISTENER_PORT, '0.0.0.0', () => {
      server.removeListener('error', reject)
      server.on('error', err => log.error({ err }, 'http.server_error'))
      resolve()
    })
  })
  log.info({ port: env.LISTENER_PORT }, 'http.listening')

  // Recover due settlements immediately after startup; the interval below is
  // the durable ten-minute safety net rather than a startup delay.
  void requestProxyReconcile(env, createLogger({ module: 'proxy-reconcile' }))

  const timers: NodeJS.Timeout[] = [
    setInterval(() => {
      metrics.reconciles++
      // Wallets may gain list_transactions support over time — let the next
      // catch-up retry them.
      catchup.resetUnsupported()
      void loadActiveNwcWallets(pgPool, log, env)
        .then(reconcileAll)
        .catch(err => {
          log.error({ err }, 'reconcile.periodic_failed')
          reportError(err, 'reconcile.periodic_failed')
        })
    }, env.RECONCILE_INTERVAL_MS),
    setInterval(
      () => {
        void pruneEvents(pgPool, env.EVENT_RETENTION_DAYS)
          .then(eventCount => {
            if (eventCount > 0) log.info({ eventCount }, 'store.pruned')
          })
          .catch(err => log.error({ err }, 'store.prune_failed'))
        void pruneNwcRequests(pgPool)
          .then(requestCount => {
            if (requestCount > 0) {
              log.info({ requestCount }, 'store.nwc_requests_pruned')
            }
          })
          .catch(err => log.error({ err }, 'store.nwc_requests_prune_failed'))
      },
      60 * 60 * 1000
    ),
    setInterval(
      () => {
        void dispatcher.sweep().catch(err => {
          log.error({ err }, 'webhook.sweep_failed')
          reportError(err, 'webhook.sweep_failed')
        })
      },
      5 * 60 * 1000
    ),
    setInterval(() => {
      void requestProxyReconcile(
        env,
        createLogger({ module: 'proxy-reconcile' })
      )
    }, env.PROXY_RECONCILE_INTERVAL_MS)
  ]
  zapScheduler?.start()
  swapScheduler?.start()
  if (env.CATCHUP_ENABLED && env.CATCHUP_INTERVAL_MS > 0) {
    // Safety net for gaps neither the subscribe hook nor the reconnect
    // watcher caught (e.g. silent SDK resubscribes between watcher samples).
    timers.push(
      setInterval(() => {
        for (const { wallet, client } of nwcPool.subscribedClients()) {
          runCatchup(wallet, client)
        }
      }, env.CATCHUP_INTERVAL_MS)
    )
  }
  if (deadProber) {
    // evaluate() never throws (it catches internally) and self-guards against
    // overlapping sweeps.
    timers.push(
      setInterval(() => {
        void deadProber.evaluate()
      }, env.DEAD_PROBE_INTERVAL_MS)
    )
    // One early sweep so wallets already reported dead are parked (and their
    // reconnect backoff widened) shortly after a restart, instead of retrying
    // every 60s until the first interval lands. Long enough for the startup
    // warm-ups to settle out of `connecting`.
    timers.push(
      setTimeout(() => {
        void deadProber.evaluate()
      }, FIRST_ARCHIVE_SWEEP_DELAY_MS)
    )
  }
  for (const timer of timers) timer.unref()

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    log.info({ signal }, 'shutdown.start')
    const forceExit = setTimeout(() => {
      log.warn('shutdown.forced')
      process.exit(1)
    }, 10000)
    forceExit.unref()

    void (async () => {
      for (const timer of timers) clearInterval(timer)
      zapScheduler?.stop()
      swapScheduler?.stop()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await changeListener.stop()
      await nwcPool.closeAll()
      await pgPool.end()
      endSentrySession()
      await flushSentry(2000)
      log.info('shutdown.complete')
      process.exit(0)
    })().catch(err => {
      log.error({ err }, 'shutdown.error')
      process.exit(1)
    })
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch(err => {
  // Logger may not exist yet (env validation failures) — raw stderr is right.
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
