import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesiredWallet } from '../src/db'

const control = vi.hoisted(() => ({
  /** Set to make `getInfo()` (the warm-up round-trip) fail. */
  warmupError: null as Error | null,
  connects: 0,
  connected: true
}))

vi.mock('@getalby/sdk', () => {
  class Nip47Error extends Error {
    code: string
    constructor(message: string, code = 'ERR') {
      super(message)
      this.code = code
    }
  }
  class Nip47WalletError extends Nip47Error {}
  class Nip47TimeoutError extends Nip47Error {}

  class NWCClient {
    relayUrls = ['wss://relay.test']
    pool = {
      listConnectionStatus: () => new Map([['wss://relay.test/', true]])
    }
    get connected() {
      return control.connected
    }
    constructor(_options: unknown) {
      control.connects++
    }
    async subscribeNotifications() {
      return () => {}
    }
    async getInfo() {
      if (control.warmupError) throw control.warmupError
      return { methods: ['pay_invoice'] }
    }
    close() {}
  }

  return { NWCClient, Nip47Error, Nip47WalletError, Nip47TimeoutError }
})

import { RelayRefusedError } from '../src/nwc/private-relay'
import { NwcPool } from '../src/nwc/pool'

const log = pino({ level: 'silent' })

const wallet: DesiredWallet = {
  id: 'wallet-1',
  name: 'Warmup-stuck wallet',
  userId: 'user-1',
  connectionString: 'nostr+walletconnect://pk?relay=wss://relay.test&secret=s'
}

/** Warm-up failures classified as retryable — the LAWALLET-LISTENER-1/2 shape. */
const WARMUP_FAILURE = new Error(
  'no info event (kind 13194) returned from relay'
)

describe('NwcPool — warmup-stuck wallets reach the archive path', () => {
  beforeEach(() => {
    control.warmupError = null
    control.connects = 0
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes a never-ready wallet in livenessSnapshot (deadCandidates cannot)', async () => {
    control.warmupError = WARMUP_FAILURE
    const pool = new NwcPool({ log, onNotification: vi.fn() })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    // The probe path only ever sees `ready` wallets, which is exactly why
    // warmup failures used to be unreachable from archival.
    expect(pool.deadCandidates(0)).toHaveLength(0)

    const snapshot = pool.livenessSnapshot()
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      state: 'error',
      everReady: false,
      lastResponsiveAt: null,
      parked: false
    })

    await pool.closeAll()
  })

  it('retries a failing warm-up until parked, then only once per archive window', async () => {
    control.warmupError = WARMUP_FAILURE
    const PARK_MS = 6 * 60 * 60 * 1000
    const pool = new NwcPool({ log, onNotification: vi.fn() })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    // Backoff climbs to a 60s ceiling: a stuck wallet reconnects forever.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const beforePark = control.connects
    expect(beforePark).toBeGreaterThan(3)

    pool.parkWallet('wallet-1', PARK_MS)
    expect(pool.livenessSnapshot()[0].parked).toBe(true)

    // Nothing at all for the whole window — no relay traffic, no Sentry churn.
    await vi.advanceTimersByTimeAsync(PARK_MS - 1000)
    expect(control.connects).toBe(beforePark)

    // Exactly one attempt when the window elapses.
    await vi.advanceTimersByTimeAsync(2000)
    expect(control.connects).toBe(beforePark + 1)

    // That attempt fails too, and the backoff resumes at its 60s ceiling
    // instead of restarting from 1s — the pre-park storm must not come back.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(control.connects).toBe(beforePark + 1)

    await pool.closeAll()
  })

  it('keeps warm-up errors out of Sentry once web was told the wallet is dead', async () => {
    control.warmupError = WARMUP_FAILURE
    const onWalletError = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletError,
      // Backed by the persisted archive_reported_at flag, so this holds after a
      // restart too — the report cannot storm Sentry a second time.
      isArchiveReported: () => true
    })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(onWalletError).not.toHaveBeenCalled()

    await pool.closeAll()
  })

  it('still reports warm-up failures for a wallet that was never declared dead', async () => {
    control.warmupError = WARMUP_FAILURE
    const onWalletError = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletError,
      isArchiveReported: () => false
    })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(onWalletError).toHaveBeenCalledTimes(1)

    await pool.closeAll()
  })

  it('mirrors proof of life to the durable clock, flagging warm-up completion', async () => {
    const onLiveness = vi.fn()
    const pool = new NwcPool({ log, onNotification: vi.fn(), onLiveness })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    expect(onLiveness).toHaveBeenCalledWith('wallet-1', expect.any(Date), true)
    expect(pool.livenessSnapshot()[0]).toMatchObject({
      state: 'ready',
      everReady: true
    })

    onLiveness.mockClear()
    pool.markResponsive('wallet-1')
    expect(onLiveness).toHaveBeenCalledWith('wallet-1', expect.any(Date), false)

    await pool.closeAll()
  })

  /**
   * A wallet web brought back (DEAD → ACTIVE, rotated credential, un-archived
   * proxy) must not inherit the age that got it archived. Targeted reconciles
   * only: resetting the whole pool at boot is exactly what must never happen.
   */
  it('flags a re-added wallet so its archive clock can be reset', async () => {
    const onWalletRestored = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletRestored
    })

    // Boot: the bulk reconcile must NOT look like a restore.
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)
    expect(onWalletRestored).not.toHaveBeenCalled()

    // Wallet archived → dropped from the pool.
    await pool.reconcileOne('wallet-1', null)
    expect(onWalletRestored).not.toHaveBeenCalled()

    // Restored: it comes back through the targeted path.
    await pool.reconcileOne('wallet-1', wallet)
    await vi.advanceTimersByTimeAsync(0)
    expect(onWalletRestored).toHaveBeenCalledWith('wallet-1', { readded: true })

    await pool.closeAll()
  })

  it('flags a rotated credential as a re-add', async () => {
    const onWalletRestored = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletRestored
    })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    await pool.reconcileOne('wallet-1', {
      ...wallet,
      connectionString:
        'nostr+walletconnect://pk2?relay=wss://relay.test&secret=s2'
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(onWalletRestored).toHaveBeenCalledWith('wallet-1', { readded: true })

    await pool.closeAll()
  })

  it('reports a plain metadata refresh as NOT a re-add', async () => {
    // The LUD-16 proxy never leaves the pool while settlements are in flight, so
    // a re-enable arrives as a refresh. That may only clear an existing archive
    // report — it must not hand every unrelated config write a fresh 48h.
    const onWalletRestored = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletRestored
    })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    await pool.reconcileOne('wallet-1', { ...wallet, name: 'Renamed' })
    expect(onWalletRestored).toHaveBeenCalledWith('wallet-1', {
      readded: false
    })

    await pool.closeAll()
  })

  it('un-parks on a foreground demand for the wallet', async () => {
    control.warmupError = WARMUP_FAILURE
    const pool = new NwcPool({ log, onNotification: vi.fn() })
    await pool.reconcile([wallet])
    await vi.advanceTimersByTimeAsync(0)

    pool.parkWallet('wallet-1', 6 * 60 * 60 * 1000)
    const parkedAt = control.connects

    // A card payment needs this wallet now — the archive backoff must yield.
    pool.prioritizeWallet('wallet-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(control.connects).toBe(parkedAt + 1)
    expect(pool.livenessSnapshot()[0].parked).toBe(false)

    await pool.closeAll()
  })
})

describe('NwcPool — relay check', () => {
  beforeEach(() => {
    control.warmupError = null
    control.connected = true
    control.connects = 0
  })

  it('never opens a client for a wallet whose relays are refused', async () => {
    const check = vi.fn(async () => {
      throw new RelayRefusedError('private', 'on a private network')
    })
    const onWalletError = vi.fn()
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      onWalletError,
      relayGuard: { check, webSocket: WebSocket }
    })
    await pool.reconcile([wallet])
    await vi.waitFor(() => expect(onWalletError).toHaveBeenCalled())

    expect(check).toHaveBeenCalledWith(wallet)
    expect(control.connects).toBe(0)
    expect(pool.livenessSnapshot()[0]).toMatchObject({ state: 'error' })
    await expect(pool.relayVerdict(wallet)).resolves.toBe('refused')

    // Nor does silence say anything while no relay name resolves.
    check.mockRejectedValueOnce(
      new RelayRefusedError('unresolved', 'no answer')
    )
    await expect(pool.relayVerdict(wallet)).resolves.toBe('refused')

    // They can be used again, but the last attempt was the refused one.
    check.mockResolvedValue(undefined as never)
    await expect(pool.relayVerdict(wallet)).resolves.toBe('untried')
    control.warmupError = WARMUP_FAILURE
    pool.prioritizeWallet('wallet-1')
    await vi.waitFor(() => expect(control.connects).toBe(1))
    await expect(pool.relayVerdict(wallet)).resolves.toBe('failed')

    await pool.closeAll()
  })

  it('redials a wallet that waits out its own reconnect delay', async () => {
    const pool = new NwcPool({ log, onNotification: vi.fn() })
    control.warmupError = WARMUP_FAILURE
    await pool.reconcile([wallet])
    await vi.waitFor(() =>
      expect(pool.livenessSnapshot()[0].state).toBe('error')
    )
    control.warmupError = null
    pool.prioritizeWallet('wallet-1')
    await vi.waitFor(() => expect(pool.isReady('wallet-1')).toBe(true))
    control.connected = false
    expect(pool.isReady('wallet-1')).toBe(false)

    // The failure from before it was ready does not count.
    control.warmupError = WARMUP_FAILURE
    await expect(pool.relayVerdict(wallet)).resolves.toBe('untried')
    await vi.waitFor(() => expect(control.connects).toBe(3))
    await expect(pool.relayVerdict(wallet)).resolves.toBe('failed')

    await pool.closeAll()
  })

  it("takes another wallet's failed connection to the same relay for its own", async () => {
    const pool = new NwcPool({ log, onNotification: vi.fn() })
    await pool.reconcile([wallet])
    await vi.waitFor(() => expect(pool.isReady('wallet-1')).toBe(true))
    control.connected = false
    expect(pool.isReady('wallet-1')).toBe(false)

    control.warmupError = new Error('Failed to connect to wss://relay.test')
    const other = {
      ...wallet,
      id: 'wallet-2',
      connectionString: wallet.connectionString.replace('pk?', 'pk2?')
    }
    await pool.reconcile([wallet, other])
    await vi.waitFor(() =>
      expect(pool.isRelayCoolingDown('wallet-1')).toBe(true)
    )
    expect(control.connects).toBe(2) // it waits out the cooldown
    await expect(pool.relayVerdict(wallet)).resolves.toBe('failed')

    await pool.closeAll()
  })

  it('connects once the check passes', async () => {
    const pool = new NwcPool({
      log,
      onNotification: vi.fn(),
      relayGuard: { check: vi.fn(async () => {}), webSocket: WebSocket }
    })
    await pool.reconcile([wallet])
    await vi.waitFor(() => expect(control.connects).toBe(1))
    await pool.closeAll()
  })
})
