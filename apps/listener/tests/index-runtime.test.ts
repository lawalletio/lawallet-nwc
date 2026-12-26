import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Nip47Notification } from '@getalby/sdk'

/**
 * Runs the real `src/index.ts` with its collaborators replaced and checks what
 * the service does with what they report: which event wakes what, what survives
 * a failure, and the order of a shutdown.
 */
const boot = vi.hoisted(() => {
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
  return {
    env: {} as Record<string, unknown>,
    log,
    /** The server's own 'error' handlers, and what `listen` does. */
    server: {
      once: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
      listen: vi.fn(),
      close: vi.fn()
    }
  }
})

vi.mock('../src/env', () => ({ getEnv: () => boot.env }))
vi.mock('../src/logger', () => ({
  initLogger: () => boot.log,
  createLogger: () => boot.log,
  patchConsole: () => {}
}))
vi.mock('../src/http/server', () => ({
  createHttpServer: vi.fn(() => boot.server)
}))
vi.mock('../src/db')
vi.mock('../src/webhook')
vi.mock('../src/store')
vi.mock('../src/notification')
vi.mock('../src/nwc/pool')
vi.mock('../src/nwc/catchup')
vi.mock('../src/nwc/dead-prober')
vi.mock('../src/proxy-reconcile')
vi.mock('../src/zap-settle')
vi.mock('../src/swap-reconcile')
vi.mock('../src/sentry')

const HOUR = 60 * 60 * 1000
const EVENTS = [
  'unhandledRejection',
  'uncaughtException',
  'SIGTERM',
  'SIGINT'
] as NodeJS.Signals[]
const wallet = {
  id: 'w1',
  name: 'Till',
  userId: 'u1',
  connectionString: 'nostr+walletconnect://pk1'
}
const received = {
  notification_type: 'payment_received',
  notification: { payment_hash: 'h' }
} as unknown as Nip47Notification
const client = {} as never

const exit = vi
  .spyOn(process, 'exit')
  .mockImplementation((() => undefined) as never)
const before = new Map(EVENTS.map(event => [event, process.listeners(event)]))
/** The handler boot installed for a process event. */
const installed = (event: NodeJS.Signals) =>
  process
    .listeners(event)
    .filter(listener => !before.get(event)!.includes(listener)) as ((
    arg?: unknown
  ) => void)[]
const flush = () => vi.advanceTimersByTimeAsync(0)

/** Fresh module instances with the defaults every test starts from. */
async function load() {
  vi.resetModules()
  const [db, store, http, sentry, zap, proxy, notification] = await Promise.all(
    [
      import('../src/db'),
      import('../src/store'),
      import('../src/http/server'),
      import('../src/sentry'),
      import('../src/zap-settle'),
      import('../src/proxy-reconcile'),
      import('../src/notification')
    ]
  )
  const { NwcPool } = await import('../src/nwc/pool')
  const { CatchupRunner } = await import('../src/nwc/catchup')
  const { DeadWalletProber } = await import('../src/nwc/dead-prober')
  const { WebhookDispatcher } = await import('../src/webhook')
  const mocks = {
    db: vi.mocked(db),
    store: vi.mocked(store),
    http: vi.mocked(http),
    sentry: vi.mocked(sentry),
    zap: vi.mocked(zap),
    Scheduler: vi.mocked(zap.ZapSettleScheduler),
    proxy: vi.mocked(proxy),
    handle: vi.fn(async (..._args: unknown[]) => true),
    Pool: vi.mocked(NwcPool),
    Catchup: vi.mocked(CatchupRunner),
    Prober: vi.mocked(DeadWalletProber),
    Dispatcher: vi.mocked(WebhookDispatcher),
    pgPool: { end: vi.fn(async () => {}) },
    changes: { stop: vi.fn(async () => {}) }
  }
  mocks.Dispatcher.prototype.sweep = vi.fn(async () => {})
  mocks.Pool.prototype.subscribedClients = vi.fn(() => [])
  mocks.db.createPgPool.mockReturnValue(mocks.pgPool as never)
  mocks.db.startWalletChangeListener.mockReturnValue(mocks.changes)
  mocks.db.loadActiveNwcWallets.mockResolvedValue([wallet])
  mocks.db.loadActiveWalletById.mockResolvedValue(wallet)
  mocks.store.recoverInterruptedNwcRequests.mockResolvedValue(0)
  mocks.store.loadListenerLastAliveAt.mockResolvedValue(new Date())
  mocks.store.loadArchiveReportedWalletIds.mockResolvedValue([] as never)
  mocks.store.lastEventAtByWallet.mockResolvedValue(new Map())
  mocks.store.pruneEvents.mockResolvedValue(0)
  mocks.store.pruneNwcRequests.mockResolvedValue(0)
  mocks.store.recordWalletActivity.mockResolvedValue(undefined as never)
  mocks.store.resetWalletArchiveClock.mockResolvedValue(true)
  vi.mocked(notification).createNotificationHandler.mockReturnValue(
    mocks.handle as never
  )
  return mocks
}

async function start(
  env: Record<string, unknown> = {},
  prepare: (mocks: Awaited<ReturnType<typeof load>>) => void = () => {}
) {
  Object.assign(boot.env, env)
  const mocks = await load()
  prepare(mocks)
  await import('../src/index')
  // Every collaborator answers at once, so boot is over in one turn.
  await flush()
  expect(boot.server.listen.mock.calls.length || exit.mock.calls.length).toBe(1)
  return {
    ...mocks,
    deps: mocks.Pool.mock.calls[0]?.[0],
    pool: mocks.Pool.mock.instances[0],
    catchup: mocks.Catchup.mock.instances[0],
    prober: mocks.Prober.mock.instances[0],
    dispatcher: mocks.Dispatcher.mock.instances[0],
    change: mocks.db.startWalletChangeListener.mock.calls[0]?.[0].onChange
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  // The automocks outlive `vi.resetModules()`, with whatever a test made of them.
  vi.resetAllMocks()
  exit.mockImplementation((() => undefined) as never)
  boot.server.listen.mockImplementation((_port, _host, done) => done())
  boot.server.close.mockImplementation(done => done())
  boot.env = {
    LISTENER_PORT: 4100,
    RECONCILE_INTERVAL_MS: 5 * 60_000,
    PROXY_RECONCILE_INTERVAL_MS: 10 * 60_000,
    EVENT_RETENTION_DAYS: 30,
    ZAP_SETTLE_INTERVAL_MS: 15_000,
    ZAP_SETTLE_MAX_INTERVAL_MS: 60_000,
    SWAP_RECONCILE_INTERVAL_MS: 0,
    CATCHUP_ENABLED: true,
    CATCHUP_INTERVAL_MS: 30 * 60_000,
    DEAD_WALLET_DETECTION_ENABLED: true,
    DEAD_PROBE_INTERVAL_MS: 20 * 60_000
  }
})
afterEach(() => {
  vi.useRealTimers()
  for (const event of EVENTS) {
    for (const listener of installed(event)) {
      process.removeListener(event, listener)
    }
  }
})

describe('boot', () => {
  it('waits for the database, then the schema, then connects the wallets', async () => {
    const { db, store, pool } = await start()

    const order = [
      db.waitForDb,
      db.waitForSchema,
      store.bootstrapStore,
      store.recoverInterruptedNwcRequests,
      store.loadListenerLastAliveAt,
      vi.mocked(pool.reconcile),
      boot.server.listen
    ].map(spy => spy.mock.invocationCallOrder[0])
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(pool.reconcile).toHaveBeenCalledWith([wallet])
    expect(exit).not.toHaveBeenCalled()
  })

  it('exits when a step it cannot do without fails', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})

    await start({}, ({ db }) =>
      db.waitForSchema.mockRejectedValue(new Error('no RemoteWallet table'))
    )

    expect(printed).toHaveBeenCalledWith('no RemoteWallet table')
    expect(exit).toHaveBeenCalledWith(1)
    expect(boot.server.listen).not.toHaveBeenCalled()
    printed.mockRestore()
  })

  it('exits when the port is taken', async () => {
    const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
    boot.server.listen.mockImplementation(() =>
      boot.server.once.mock.calls[0][1](new Error('EADDRINUSE'))
    )
    await start()

    expect(printed).toHaveBeenCalledWith('EADDRINUSE')
    expect(exit).toHaveBeenCalledWith(1)
    printed.mockRestore()
  })

  it('stays up through a socket error once it is listening', async () => {
    await start()
    const [, bindFailed] = boot.server.once.mock.calls[0]
    expect(boot.server.removeListener).toHaveBeenCalledWith('error', bindFailed)
    const [, onError] = boot.server.on.mock.calls.find(
      ([event]) => event === 'error'
    )!
    onError(new Error('ECONNRESET'))
    expect(exit).not.toHaveBeenCalled()
  })

  it('assumes it was down for ever when it cannot tell for how long', async () => {
    // Otherwise every wallet would look idle and be archived at once.
    const { Prober } = await start({}, ({ store }) =>
      store.loadListenerLastAliveAt.mockRejectedValue(new Error('timeout'))
    )

    expect(Prober.mock.calls[0][0].downtime).toMatchObject({
      lastAliveAt: new Date(0)
    })
  })

  it('stays up through a stray rejection or exception', async () => {
    const { sentry } = await start()
    const failure = new Error('relay churn')

    installed('unhandledRejection' as NodeJS.Signals)[0](failure)
    installed('uncaughtException' as NodeJS.Signals)[0](failure)

    expect(sentry.captureException.mock.calls).toEqual([
      [failure, { tags: { kind: 'unhandled_rejection' } }],
      [failure, { tags: { kind: 'uncaught_exception' } }]
    ])
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('notifications', () => {
  it('stores every one, and wakes the zap settlement for a received payment', async () => {
    const { deps, handle, Scheduler } = await start()
    const { wake } = Scheduler.mock.instances[0]
    const sent = { ...received, notification_type: 'payment_sent' } as never

    deps.onNotification(wallet, sent)
    expect(wake).not.toHaveBeenCalled()
    deps.onNotification(wallet, received)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(handle.mock.calls).toEqual([
      [wallet, sent],
      [wallet, received]
    ])
  })

  it('reports one that could not be stored and keeps running', async () => {
    const { deps, handle, sentry } = await start()
    const failure = new Error('insert failed')
    handle.mockRejectedValue(failure)

    deps.onNotification(wallet, received)
    await flush()

    expect(sentry.reportError).toHaveBeenCalledWith(
      failure,
      'notification.handler_error'
    )
  })

  it('wakes the zap settlement for a new invoice too', async () => {
    const { http, Scheduler } = await start()

    http.createHttpServer.mock.calls[0][0].onInvoiceMinted?.()

    expect(Scheduler.mock.instances[0].wake).toHaveBeenCalledTimes(1)
  })
})

describe('catch-up', () => {
  it('runs when a wallet connects or reconnects, and records when it ended', async () => {
    const { deps, catchup, pool } = await start()
    const at = new Date('2026-12-01T10:00:00Z')
    vi.mocked(catchup.runForWallet).mockResolvedValue(undefined)
    vi.mocked(catchup.getLastCatchupAt).mockReturnValue(at)

    deps.onSubscribed?.(wallet, client)
    deps.onReconnected?.(wallet, client)
    await flush()

    expect(catchup.runForWallet).toHaveBeenCalledTimes(2)
    expect(pool.noteCatchup).toHaveBeenCalledWith('w1', at)
  })

  it('stays out of the way of a payment and of a relay cooling down', async () => {
    const { deps, catchup, pool } = await start()

    vi.mocked(pool.hasForegroundPayment).mockReturnValueOnce(true)
    deps.onSubscribed?.(wallet, client)
    vi.mocked(pool.isRelayCoolingDown).mockReturnValueOnce(true)
    deps.onSubscribed?.(wallet, client)

    expect(catchup.runForWallet).not.toHaveBeenCalled()
  })

  it('goes over every subscribed wallet on its own interval', async () => {
    const { catchup, pool } = await start()
    vi.mocked(catchup.runForWallet).mockResolvedValue(undefined)
    vi.mocked(pool.subscribedClients).mockReturnValue([{ wallet, client }])

    await vi.advanceTimersByTimeAsync(30 * 60_000)

    expect(vi.mocked(catchup.runForWallet).mock.calls).toEqual([
      [wallet, client]
    ])
  })

  it('stores what it recovers as recovered, and counts an answer as life', async () => {
    const { Catchup, handle, pool } = await start()
    const { process: recover, onResponsive } = Catchup.mock.calls[0][0]

    await recover(wallet, received)
    onResponsive?.('w1')

    expect(handle).toHaveBeenCalledWith(wallet, received, true)
    expect(pool.markResponsive).toHaveBeenCalledWith('w1')
  })

  it('is not wired at all when it is off', async () => {
    const { deps, pool } = await start({ CATCHUP_ENABLED: false })
    expect(deps.onSubscribed).toBeUndefined()
    expect(deps.onReconnected).toBeUndefined()

    await vi.advanceTimersByTimeAsync(HOUR)
    expect(pool.subscribedClients).not.toHaveBeenCalled()
  })
})

describe('a change in the wallets table', () => {
  it('reconciles only the wallet it names', async () => {
    const { change, db, pool } = await start()
    db.loadActiveNwcWallets.mockClear()

    change({ id: 'w1', op: 'UPDATE' })
    await flush()

    expect(pool.reconcileOne).toHaveBeenCalledWith('w1', wallet)
    expect(db.loadActiveNwcWallets).not.toHaveBeenCalled()
  })

  it('reconciles all of them when it names none', async () => {
    const { change, pool } = await start()
    vi.mocked(pool.reconcile).mockClear()

    change(null)
    await flush()

    expect(pool.reconcile).toHaveBeenCalledWith([wallet])
  })

  it('leaves the pool as it is when the database does not answer', async () => {
    const { change, db, pool, sentry } = await start()
    vi.mocked(pool.reconcile).mockClear()
    const failure = new Error('timeout')
    db.loadActiveNwcWallets.mockRejectedValue(failure)
    db.loadActiveWalletById.mockRejectedValue(failure)

    change(null)
    change({ id: 'w1', op: 'UPDATE' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(pool.reconcile).not.toHaveBeenCalled()
    expect(pool.reconcileOne).not.toHaveBeenCalled()
    expect(sentry.reportError.mock.calls.map(([, event]) => event)).toEqual([
      'reconcile.full_failed',
      'reconcile.one_failed',
      'reconcile.periodic_failed'
    ])
  })
})

describe('proof of life', () => {
  it('is written at most once a minute per wallet', async () => {
    const { deps, store } = await start()
    const seen = (id: string) => deps.onLiveness?.(id, new Date(), false)

    seen('w1')
    seen('w1')
    seen('w2')
    expect(store.recordWalletActivity).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(60_000)
    seen('w1')
    expect(store.recordWalletActivity).toHaveBeenCalledTimes(3)
  })

  it('is written at once when a wallet finishes connecting', async () => {
    const { deps, store, pgPool } = await start()
    const at = new Date()

    deps.onLiveness?.('w1', at, false)
    deps.onLiveness?.('w1', at, true)

    expect(store.recordWalletActivity.mock.calls).toEqual([
      [pgPool, 'w1', at, false],
      [pgPool, 'w1', at, true]
    ])
  })

  it.each([
    ['one change', { id: 'w1', op: 'DELETE' }],
    ['a full reload', null]
  ])(
    'is written at once for a wallet that left and came back by %s',
    async (_name, payload) => {
      const { deps, store, change, db } = await start()
      deps.onLiveness?.('w1', new Date(), false)
      db.loadActiveWalletById.mockResolvedValueOnce(null)
      db.loadActiveNwcWallets.mockResolvedValueOnce([])

      change(payload)
      await flush()
      deps.onLiveness?.('w1', new Date(), false)

      expect(store.recordWalletActivity).toHaveBeenCalledTimes(2)
    }
  )
})

describe('a wallet already reported dead', () => {
  const reported = ({ store }: Awaited<ReturnType<typeof load>>) =>
    store.loadArchiveReportedWalletIds.mockResolvedValue(['w1'] as never)

  it('stays quiet after a restart, until it connects again', async () => {
    const { deps, pool, store, pgPool } = await start({}, reported)
    expect(deps.isArchiveReported?.('w1')).toBe(true)

    deps.onLiveness?.('w1', new Date(), true)
    await flush()

    expect(store.resetWalletArchiveClock).toHaveBeenCalledWith(
      pgPool,
      'w1',
      expect.any(Date),
      { onlyIfReported: true }
    )
    expect(deps.isArchiveReported?.('w1')).toBe(false)
    expect(pool.prioritizeWallet).toHaveBeenCalledWith('w1')
  })

  it('stays reported when the database has nothing to reset, or fails', async () => {
    const { deps, pool, store } = await start({}, reported)

    store.resetWalletArchiveClock.mockResolvedValueOnce(false)
    deps.onWalletRestored?.('w1', { readded: false })
    await flush()
    store.resetWalletArchiveClock.mockRejectedValueOnce(new Error('timeout'))
    deps.onWalletRestored?.('w1', { readded: false })
    await flush()

    expect(deps.isArchiveReported?.('w1')).toBe(true)
    expect(pool.prioritizeWallet).not.toHaveBeenCalled()
  })

  it('gets a new archive window when web adds it again', async () => {
    const { deps, store } = await start()

    deps.onWalletRestored?.('w1', { readded: true })
    deps.onWalletRestored?.('w1', { readded: false })

    // A plain refresh may only reset a wallet that was reported.
    expect(
      store.resetWalletArchiveClock.mock.calls.map(([, , , opts]) => opts)
    ).toEqual([{ onlyIfReported: false }, { onlyIfReported: true }])
  })

  it('is remembered from the moment the prober reports it', async () => {
    const { deps, Prober } = await start()
    expect(deps.isArchiveReported?.('w1')).toBe(false)

    Prober.mock.calls[0][0].onArchiveReported?.('w1')

    expect(deps.isArchiveReported?.('w1')).toBe(true)
  })
})

it('tells web and Sentry about a wallet that cannot connect', async () => {
  const { deps, dispatcher, sentry } = await start()
  vi.mocked(dispatcher.sendListenerError).mockRejectedValue(new Error('down'))
  const failure = new Error('relay refused')

  deps.onWalletError?.(wallet, failure)
  await flush()

  expect(sentry.captureException).toHaveBeenCalledWith(failure, {
    tags: { walletId: 'w1' }
  })
  expect(dispatcher.sendListenerError).toHaveBeenCalledWith(
    'w1',
    'connection_failed',
    'relay refused'
  )
})

describe('timers', () => {
  it('sweep undelivered webhooks every five minutes, whatever happens to one sweep', async () => {
    const { dispatcher, sentry } = await start()
    const failure = new Error('timeout')
    vi.mocked(dispatcher.sweep)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined)

    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(dispatcher.sweep).toHaveBeenCalledTimes(2)
    expect(sentry.reportError).toHaveBeenCalledWith(
      failure,
      'webhook.sweep_failed'
    )
  })

  it('prune the two tables every hour, each on its own', async () => {
    const { store, pgPool } = await start()
    store.pruneEvents.mockRejectedValueOnce(new Error('timeout'))
    store.pruneNwcRequests.mockRejectedValueOnce(new Error('timeout'))

    await vi.advanceTimersByTimeAsync(HOUR)
    store.pruneEvents.mockResolvedValueOnce(3)
    store.pruneNwcRequests.mockResolvedValueOnce(4)
    await vi.advanceTimersByTimeAsync(HOUR)

    expect(store.pruneEvents.mock.calls).toEqual([
      [pgPool, 30],
      [pgPool, 30]
    ])
    expect(store.pruneNwcRequests).toHaveBeenCalledTimes(2)
    expect(boot.log.info).toHaveBeenCalledWith(
      { eventCount: 3 },
      'store.pruned'
    )
    expect(boot.log.info).toHaveBeenCalledWith(
      { requestCount: 4 },
      'store.nwc_requests_pruned'
    )
  })

  it('wake the proxy settlement at boot and on its interval', async () => {
    const { proxy } = await start()
    expect(proxy.requestProxyReconcile).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(proxy.requestProxyReconcile).toHaveBeenCalledTimes(2)
  })

  it('look for dead wallets a minute after boot, then on the interval', async () => {
    const { prober } = await start()

    await vi.advanceTimersByTimeAsync(59_999)
    expect(prober.evaluate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(prober.evaluate).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(19 * 60_000)
    expect(prober.evaluate).toHaveBeenCalledTimes(2)
  })

  it('run the zap and the swap scheduler, each with its own request', async () => {
    const on = await start({
      SWAP_RECONCILE_INTERVAL_MS: 30_000,
      SWAP_RECONCILE_MAX_INTERVAL_MS: 90_000
    })
    const { requestSwapReconcile } = await import('../src/swap-reconcile')
    const calls = on.Scheduler.mock.calls
    expect(calls.map(([, limits]) => limits)).toEqual([
      { fastMs: 15_000, maxMs: 60_000 },
      { fastMs: 30_000, maxMs: 90_000 }
    ])
    for (const scheduler of on.Scheduler.mock.instances) {
      expect(scheduler.start).toHaveBeenCalledTimes(1)
    }
    calls[0][0]()
    expect(on.zap.requestZapSettlement).toHaveBeenCalledTimes(1)
    expect(requestSwapReconcile).not.toHaveBeenCalled()
    calls[1][0]()
    expect(requestSwapReconcile).toHaveBeenCalledTimes(1)
  })

  it('run neither scheduler when both are off', async () => {
    const { deps, handle, Scheduler } = await start({
      ZAP_SETTLE_INTERVAL_MS: 0
    })
    expect(Scheduler).not.toHaveBeenCalled()

    deps.onNotification(wallet, received)
    expect(handle).toHaveBeenCalledTimes(1)
  })
})

describe('shutdown', () => {
  it('stops the work, then the connections, then the database', async () => {
    const { pool, changes, pgPool, sentry, Scheduler, dispatcher } =
      await start({
        SWAP_RECONCILE_INTERVAL_MS: 30_000
      })
    installed('SIGTERM')[0]()
    // A second signal does not start a second shutdown.
    installed('SIGINT')[0]()
    await flush()

    const order = [
      boot.server.close,
      changes.stop,
      vi.mocked(pool.closeAll),
      pgPool.end,
      sentry.flushSentry
    ].map(spy => {
      expect(spy).toHaveBeenCalledTimes(1)
      return spy.mock.invocationCallOrder[0]
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(exit.mock.calls).toEqual([[0]])
    for (const scheduler of Scheduler.mock.instances) {
      expect(scheduler.stop).toHaveBeenCalledTimes(1)
    }
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(dispatcher.sweep).not.toHaveBeenCalled()
  })

  it('exits with an error when a step fails', async () => {
    const { pool } = await start()
    vi.mocked(pool.closeAll).mockRejectedValue(new Error('relay stuck'))

    installed('SIGINT')[0]()
    await flush()

    expect(exit.mock.calls).toEqual([[1]])
  })

  it('does not wait more than ten seconds', async () => {
    boot.server.close.mockImplementation(() => {})
    await start()

    installed('SIGTERM')[0]()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(exit.mock.calls).toEqual([[1]])
  })
})
