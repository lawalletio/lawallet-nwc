import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ListenerEnv } from '../src/env'

/**
 * Boots the real `src/index.ts` with every collaborator replaced, to check
 * the one thing no unit test of those collaborators can: that `main()` hands
 * the health check the clocks it stamps. A health check reading a clock
 * nobody feeds would answer 200 for ever.
 */
const boot = vi.hoisted(() => ({
  env: {
    LISTENER_PORT: 0,
    RECONCILE_INTERVAL_MS: 300_000,
    PROXY_RECONCILE_INTERVAL_MS: 600_000,
    EVENT_RETENTION_DAYS: 30,
    // Everything optional off: this test is about the health wiring.
    ZAP_SETTLE_INTERVAL_MS: 0,
    SWAP_RECONCILE_INTERVAL_MS: 0,
    CATCHUP_ENABLED: false,
    DEAD_WALLET_DETECTION_ENABLED: false
  },
  logger: {
    info() {},
    warn() {},
    error() {},
    debug() {}
  }
}))

vi.mock('../src/env', () => ({ getEnv: () => boot.env }))
vi.mock('../src/logger', () => ({
  initLogger: () => boot.logger,
  createLogger: () => boot.logger,
  patchConsole: () => {}
}))
// The three modules whose behaviour boot depends on get explicit stand-ins;
// the rest are automocked (every export a no-op).
vi.mock('../src/db', () => ({
  createPgPool: vi.fn(),
  waitForDb: vi.fn(),
  waitForSchema: vi.fn(),
  loadActiveNwcWallets: vi.fn(async () => []),
  loadActiveWalletById: vi.fn(async () => null),
  startWalletChangeListener: vi.fn(() => ({ stop: async () => {} }))
}))
vi.mock('../src/http/server', () => ({
  createHttpServer: vi.fn(() => ({
    once() {},
    on() {},
    removeListener() {},
    listen: (_port: number, _host: string, done: () => void) => done()
  }))
}))
vi.mock('../src/webhook', () => ({
  WebhookDispatcher: class {
    async sweep() {}
    async sendListenerError() {}
  }
}))
vi.mock('../src/store')
vi.mock('../src/nwc/pool')
vi.mock('../src/nwc/catchup')
vi.mock('../src/nwc/dead-prober')
vi.mock('../src/proxy-reconcile')
vi.mock('../src/zap-settle')
vi.mock('../src/swap-reconcile')
vi.mock('../src/sentry')

import { startWalletChangeListener } from '../src/db'
import { createHttpServer } from '../src/http/server'
import { requestProxyReconcile } from '../src/proxy-reconcile'

const env = boot.env as unknown as ListenerEnv
// Typed as signals only to satisfy `process.listeners`: boot also hooks the
// two error events, and all four must be unhooked again.
const PROCESS_EVENTS = [
  'unhandledRejection',
  'uncaughtException',
  'SIGTERM',
  'SIGINT'
] as NodeJS.Signals[]

describe('listener boot wiring', () => {
  const listenersBefore = new Map(
    PROCESS_EVENTS.map(event => [event, process.listeners(event)])
  )
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never)
  let health: Parameters<typeof createHttpServer>[0]
  let onHeartbeat: (() => void) | undefined
  let exited = true

  beforeAll(async () => {
    vi.useFakeTimers()
    // The other boot in this file may have run first.
    vi.resetModules()
    vi.clearAllMocks()
    await import('../src/index')
    // The last thing boot does before it starts its timers.
    await vi.waitFor(() => expect(requestProxyReconcile).toHaveBeenCalled())
    // Captured here: call records do not outlive the hook.
    health = vi.mocked(createHttpServer).mock.calls[0][0]
    onHeartbeat = vi.mocked(startWalletChangeListener).mock.calls[0][0]
      .onHeartbeat
    exited = exit.mock.calls.length > 0
  })

  afterAll(() => {
    vi.useRealTimers()
    for (const event of PROCESS_EVENTS) {
      for (const listener of process.listeners(event)) {
        if (!listenersBefore.get(event)?.includes(listener)) {
          process.removeListener(event, listener)
        }
      }
    }
    exit.mockRestore()
  })

  it('boots without exiting', () => {
    expect(exited).toBe(false)
  })

  it('feeds the health check the time of every full reconcile', async () => {
    const atBoot = health.lastReconcileAt?.().getTime() ?? NaN
    expect(atBoot).toBeLessThanOrEqual(Date.now())

    await vi.advanceTimersByTimeAsync(env.RECONCILE_INTERVAL_MS)

    const reconciledAt = health.lastReconcileAt?.().getTime()
    expect(reconciledAt).toBeGreaterThanOrEqual(
      atBoot + env.RECONCILE_INTERVAL_MS
    )
    // The reconcile read Postgres, so it is also proof the database answers.
    expect(health.dbAnsweredAt?.().getTime()).toBe(reconciledAt)
  })

  it('feeds the health check every answered LISTEN heartbeat', async () => {
    const reconciledAt = health.lastReconcileAt?.().getTime()

    await vi.advanceTimersByTimeAsync(30_000)
    onHeartbeat?.()

    expect(health.dbAnsweredAt?.().getTime()).toBe(Date.now())
    // A heartbeat is not a reconcile.
    expect(health.lastReconcileAt?.().getTime()).toBe(reconciledAt)
  })
})

describe('relay guard wiring', () => {
  const bootWith = async (allowed: boolean) => {
    vi.resetModules()
    Object.assign(boot.env, { NWC_ALLOW_PRIVATE_RELAYS: allowed })
    const { NwcPool } = await import('../src/nwc/pool')
    vi.mocked(NwcPool).mockClear()
    await import('../src/index')
    await vi.waitFor(() => expect(NwcPool).toHaveBeenCalled())
    return vi.mocked(NwcPool).mock.calls[0][0]
  }
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as never)
  const listenersBefore = new Map(
    PROCESS_EVENTS.map(event => [event, process.listeners(event)])
  )
  afterAll(() => {
    for (const event of PROCESS_EVENTS) {
      for (const listener of process.listeners(event)) {
        if (!listenersBefore.get(event)?.includes(listener)) {
          process.removeListener(event, listener)
        }
      }
    }
    exit.mockRestore()
  })

  it('checks relays and pins their sockets unless the operator opts out', async () => {
    const { assertPublicRelays, PublicOnlyWebSocket } = await vi.importActual<
      typeof import('../src/nwc/private-relay')
    >('../src/nwc/private-relay')
    const guarded = await bootWith(false)
    expect(guarded.relayGuard?.check.name).toBe(assertPublicRelays.name)
    expect(guarded.relayGuard?.webSocket.name).toBe(PublicOnlyWebSocket.name)

    expect((await bootWith(true)).relayGuard).toBeUndefined()
  })
})
