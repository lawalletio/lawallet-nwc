import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Nip47Notification } from '@getalby/sdk'
import type { DesiredWallet } from '../src/db'

interface FakeClient {
  url: string
  up: boolean
  closed: boolean
  notify: (n: unknown) => void
}

const sdk = vi.hoisted(() => ({
  clients: [] as FakeClient[],
  /** Every NIP-47 call: `[method, params]`. */
  call: vi.fn(),
  /** Hooks a test can hold open or make fail. */
  subscribe: vi.fn(),
  getInfo: vi.fn(),
  close: vi.fn()
}))

vi.mock('@getalby/sdk', () => {
  class Nip47Error extends Error {
    constructor(
      message: string,
      public code = 'ERR'
    ) {
      super(message)
    }
  }
  class Nip47WalletError extends Nip47Error {}
  class Nip47TimeoutError extends Nip47Error {}
  class NWCClient {
    url: string
    up = true
    closed = false
    notify: (n: unknown) => void = () => {}
    relayUrls = ['wss://relay.test']
    pool = {
      listConnectionStatus: () => new Map([['wss://relay.test/', this.up]])
    }
    constructor(options: { nostrWalletConnectUrl: string }) {
      this.url = options.nostrWalletConnectUrl
      sdk.clients.push(this)
    }
    get connected() {
      return this.up
    }
    async subscribeNotifications(notify: (n: unknown) => void) {
      this.notify = notify
      return (await sdk.subscribe()) ?? (() => {})
    }
    getInfo = () => sdk.getInfo()
    getBalance = () => sdk.call('get_balance')
    payInvoice = (params: unknown) => sdk.call('pay_invoice', params)
    makeInvoice = (params: unknown) => sdk.call('make_invoice', params)
    lookupInvoice = (params: unknown) => sdk.call('lookup_invoice', params)
    listTransactions = (params: unknown) =>
      sdk.call('list_transactions', params)
    close() {
      this.closed = true
      return sdk.close()
    }
  }
  return { NWCClient, Nip47Error, Nip47WalletError, Nip47TimeoutError }
})

import { Nip47Error, Nip47TimeoutError, Nip47WalletError } from '@getalby/sdk'
import { NwcPool, type NwcPoolDeps } from '../src/nwc/pool'

const uri = (key: string) =>
  `nostr+walletconnect://${key}?relay=wss://relay.test&secret=s`
const wallet: DesiredWallet = {
  id: 'w1',
  name: 'Till',
  userId: 'user-1',
  connectionString: uri('pk1')
}
const received = {
  notification_type: 'payment_received',
  notification: { payment_hash: 'h' }
} as unknown as Nip47Notification

let pool: NwcPool
const settle = () => vi.advanceTimersByTimeAsync(0)

/** A pool that has finished connecting `wallets` (by default, one). */
async function connected(
  deps: Partial<NwcPoolDeps> = {},
  wallets: DesiredWallet[] = [wallet]
) {
  pool = new NwcPool({
    log: pino({ level: 'silent' }),
    onNotification: vi.fn(),
    ...deps
  })
  await pool.reconcile(wallets)
  await settle()
  return pool
}

const stateOf = (id: string) =>
  pool.snapshot().find(entry => entry.walletId === id)?.state

beforeEach(() => {
  sdk.clients = []
  sdk.call.mockReset().mockResolvedValue({})
  sdk.subscribe.mockReset().mockResolvedValue(undefined)
  sdk.getInfo.mockReset().mockResolvedValue({})
  sdk.close.mockReset()
  vi.useFakeTimers()
})
afterEach(async () => {
  await pool.closeAll()
  vi.useRealTimers()
})

describe('a notification from the wallet', () => {
  it('is handed on with its wallet and counts as proof of life', async () => {
    const onNotification = vi.fn()
    const onLiveness = vi.fn()
    await connected({ onNotification, onLiveness })
    onLiveness.mockClear()
    await vi.advanceTimersByTimeAsync(5_000)

    sdk.clients[0].notify(received)

    expect(onNotification.mock.calls).toEqual([[wallet, received]])
    expect(onLiveness.mock.calls).toEqual([['w1', new Date(), false]])
    expect(pool.snapshot()[0].lastEventAt).toBe(new Date().toISOString())
  })

  it('cannot break the subscription when its handler throws', async () => {
    const onNotification = vi.fn(() => {
      throw new Error('handler bug')
    })
    await connected({ onNotification })

    expect(() => sdk.clients[0].notify(received)).not.toThrow()
    expect(pool.isReady('w1')).toBe(true)
  })
})

describe('a request through the pool', () => {
  it.each([
    ['get_info', () => sdk.getInfo],
    ['get_balance', () => sdk.call],
    ['lookup_invoice', () => sdk.call],
    ['list_transactions', () => sdk.call]
  ] as const)('%s returns what the wallet answers', async (method, spy) => {
    await connected()
    const answer = { from: method }
    spy().mockResolvedValue(answer)

    await expect(
      pool.request(wallet.connectionString, method, { limit: 1 }, 1000)
    ).resolves.toBe(answer)
    if (spy() === sdk.call) expect(sdk.call.mock.calls[0][0]).toBe(method)
  })

  it.each([
    [new Nip47TimeoutError('reply timeout', 'X'), 'timeout'],
    [new Nip47Error('bad response', 'X'), 'relay_error'],
    ['closed', 'relay_error']
  ])('maps an SDK failure (%s) to %s', async (failure, code) => {
    await connected()
    sdk.call.mockRejectedValue(failure)

    await expect(
      pool.request(wallet.connectionString, 'get_balance', {}, 1000)
    ).rejects.toMatchObject({ name: 'NwcPoolError', code })
    expect(pool.snapshot()[0].lastError).toBe(
      failure instanceof Error ? failure.message : failure
    )
  })

  it('reports the relays as down when the SDK cannot say', async () => {
    await connected()
    Object.defineProperty(sdk.clients[0], 'connected', {
      get: () => {
        throw new Error('no pool')
      }
    })

    await expect(
      pool.request(wallet.connectionString, 'get_balance', {}, 1000)
    ).rejects.toMatchObject({ code: 'wallet_not_connected' })
    expect(pool.relaysConnected('w1')).toBe(false)
  })
})

describe('payInvoiceByWalletId', () => {
  it('keeps maintenance away from the wallet until the payment ends', async () => {
    await connected()
    let answer!: (value: unknown) => void
    sdk.call.mockReturnValue(new Promise(resolve => (answer = resolve)))

    const payment = pool.payInvoiceByWalletId('w1', 'lnbc1')
    expect(pool.hasForegroundPayment('w1')).toBe(true)
    expect(pool.subscribedClients()).toEqual([])
    expect(pool.deadCandidates(0)).toEqual([])

    answer({ preimage: 'p' })
    await expect(payment).resolves.toEqual({ preimage: 'p' })
    expect(sdk.call).toHaveBeenCalledWith('pay_invoice', { invoice: 'lnbc1' })
    expect(pool.hasForegroundPayment('w1')).toBe(false)
    expect(pool.subscribedClients()).toHaveLength(1)
    expect(pool.deadCandidates(0)).toHaveLength(1)
  })

  it('never gives up on the wallet by itself', async () => {
    await connected()
    sdk.call.mockReturnValue(new Promise(() => {}))
    const settled = vi.fn()

    void pool.payInvoiceByWalletId('w1', 'lnbc1').then(settled, settled)
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(settled).not.toHaveBeenCalled()
  })

  it("carries the wallet's refusal and frees the wallet again", async () => {
    await connected()
    sdk.call.mockRejectedValue(
      new Nip47WalletError('no funds', 'INSUFFICIENT_BALANCE')
    )

    await expect(
      pool.payInvoiceByWalletId('w1', 'lnbc1')
    ).rejects.toMatchObject({
      code: 'wallet_error',
      walletErrorCode: 'INSUFFICIENT_BALANCE'
    })
    expect(pool.hasForegroundPayment('w1')).toBe(false)
  })

  // The invoice may be paid already, so none of these may read as "not sent":
  // the caller would pay it a second time.
  it.each([
    ['a timeout', new Nip47TimeoutError('reply timeout', 'X'), 'timeout'],
    ['an unreadable reply', new Nip47Error('bad reply', 'X'), 'relay_error'],
    ['a refused relay', new Error('Failed to connect: 429'), 'relay_error'],
    ['a closed socket', 'relay connection closed', 'relay_error']
  ])('leaves the outcome open after %s', async (_name, failure, code) => {
    await connected()
    sdk.call.mockImplementation(async () => {
      sdk.clients[0].up = false
      throw failure
    })

    await expect(
      pool.payInvoiceByWalletId('w1', 'lnbc1')
    ).rejects.toMatchObject({ name: 'NwcPoolError', code })
    expect(sdk.call).toHaveBeenCalledTimes(1)
  })

  // Both codes mean "not sent": the caller may pay another way.
  it('sends nothing for an unknown or disconnected wallet', async () => {
    await connected()
    await expect(
      pool.payInvoiceByWalletId('other', 'lnbc1')
    ).rejects.toMatchObject({ code: 'wallet_not_found' })

    sdk.clients[0].up = false
    await expect(
      pool.payInvoiceByWalletId('w1', 'lnbc1')
    ).rejects.toMatchObject({ code: 'wallet_not_connected' })
    expect(stateOf('w1')).toBe('disconnected')
    expect(sdk.call).not.toHaveBeenCalled()
  })
})

describe('lookupInvoiceByWalletId', () => {
  it('asks by payment hash and maps failures like any request', async () => {
    await connected()
    sdk.call.mockResolvedValueOnce({ state: 'settled' })
    await expect(pool.lookupInvoiceByWalletId('w1', 'hash')).resolves.toEqual({
      state: 'settled'
    })
    expect(sdk.call).toHaveBeenCalledWith('lookup_invoice', {
      payment_hash: 'hash'
    })

    sdk.call.mockRejectedValueOnce(new Nip47TimeoutError('late', 'X'))
    await expect(
      pool.lookupInvoiceByWalletId('w1', 'hash')
    ).rejects.toMatchObject({ code: 'timeout' })
  })
})

describe('waitUntilReady', () => {
  /** Holds the warm-up open until the returned function is called. */
  function holdWarmup() {
    let finish!: () => void
    sdk.getInfo.mockReturnValue(
      new Promise(resolve => (finish = () => resolve({})))
    )
    return () => finish()
  }

  it('resolves every waiter the moment the wallet is ready', async () => {
    const finish = holdWarmup()
    await connected()
    const waiters = [
      pool.waitUntilReady('w1', 10_000),
      pool.waitUntilReady('w1', 10_000)
    ]

    finish()
    await settle()

    await expect(Promise.all(waiters)).resolves.toEqual([true, true])
    await expect(pool.waitUntilReady('w1', 0)).resolves.toBe(true)
  })

  it('answers false when the time runs out', async () => {
    holdWarmup()
    await connected()

    const waiter = pool.waitUntilReady('w1', 750)
    await vi.advanceTimersByTimeAsync(750)

    await expect(waiter).resolves.toBe(false)
  })

  it.each([
    ['is removed', () => pool.reconcileOne('w1', null)],
    ['is parked', async () => pool.parkWallet('w1', 60_000)],
    ['goes down with the pool', () => pool.closeAll()]
  ])('answers false at once when the wallet %s', async (_name, act) => {
    holdWarmup()
    await connected()
    const answered = vi.fn()
    void pool.waitUntilReady('w1', 60_000).then(answered)

    await act()
    await settle()

    expect(answered).toHaveBeenCalledWith(false)
  })

  it('does not wait on a closed pool', async () => {
    await connected()
    await pool.closeAll()

    await expect(pool.waitUntilReady('w1', 60_000)).resolves.toBe(false)
  })
})

describe('a relay connection that drops and comes back', () => {
  it('is noticed by the next readiness check, without waiting for the watcher', async () => {
    const onReconnected = vi.fn()
    await connected({ onReconnected })

    sdk.clients[0].up = false
    expect(pool.isReady('w1')).toBe(false)
    expect(stateOf('w1')).toBe('disconnected')
    const waiter = pool.waitUntilReady('w1', 10_000)

    sdk.clients[0].up = true
    expect(pool.isReady('w1')).toBe(true)
    await expect(waiter).resolves.toBe(true)
    // What arrived meanwhile was missed: this is what triggers the catch-up.
    expect(onReconnected).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onReconnected).toHaveBeenCalledTimes(1)
  })
})

describe('prioritizeWallet', () => {
  it('retries a failing wallet now instead of after its backoff', async () => {
    sdk.getInfo.mockRejectedValue(new Error('no info event'))
    await connected()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const attempts = sdk.clients.length

    sdk.getInfo.mockResolvedValue({})
    pool.prioritizeWallet('w1')
    await settle()

    expect(sdk.clients).toHaveLength(attempts + 1)
    expect(pool.isReady('w1')).toBe(true)
  })

  it('brings a parked wallet back at once', async () => {
    sdk.getInfo.mockRejectedValue(new Error('no info event'))
    await connected()
    pool.parkWallet('w1', 6 * 60 * 60_000)
    sdk.getInfo.mockResolvedValue({})

    pool.prioritizeWallet('w1')
    await settle()

    expect(pool.isReady('w1')).toBe(true)
    expect(pool.livenessSnapshot()[0].parked).toBe(false)
  })

  it('moves a queued wallet to the front of the line', async () => {
    const wallets = ['a', 'b', 'c'].map(id => ({
      ...wallet,
      id,
      connectionString: uri(id)
    }))
    await connected({ connectStaggerMs: 1000 }, wallets)
    pool.prioritizeWallet('c')
    await vi.advanceTimersByTimeAsync(2000)

    expect(sdk.clients.map(client => client.url)).toEqual(
      ['a', 'c', 'b'].map(uri)
    )
  })

  it('leaves a ready wallet alone', async () => {
    await connected()
    pool.prioritizeWallet('w1')
    pool.prioritizeWallet('gone')
    await settle()

    expect(sdk.clients).toHaveLength(1)
  })
})

describe('reconcileOne', () => {
  it('connects with the new credential and closes the old connection', async () => {
    const onWalletRestored = vi.fn()
    await connected({ onWalletRestored })
    const rotated = { ...wallet, connectionString: uri('pk2') }

    await pool.reconcileOne('w1', rotated)
    await settle()

    expect(sdk.clients.map(({ url, closed }) => [url, closed])).toEqual([
      [uri('pk1'), true],
      [uri('pk2'), false]
    ])
    await expect(
      pool.request(wallet.connectionString, 'get_balance', {}, 1000)
    ).rejects.toMatchObject({ code: 'wallet_not_found' })
    expect(onWalletRestored).toHaveBeenCalledWith('w1', { readded: true })
  })

  it('renames a wallet without touching its connection', async () => {
    const onWalletRestored = vi.fn()
    await connected({ onWalletRestored })

    await pool.reconcileOne('w1', { ...wallet, name: 'Bar' })

    expect(pool.snapshot()[0]).toMatchObject({ walletName: 'Bar' })
    expect(sdk.clients).toHaveLength(1)
    expect(onWalletRestored).toHaveBeenCalledWith('w1', { readded: false })
  })

  it('does nothing once the pool is closed', async () => {
    await connected()
    await pool.closeAll()

    await pool.reconcileOne('w2', { ...wallet, id: 'w2' })
    await pool.reconcile([wallet])
    await settle()

    expect(pool.hasWallet('w2')).toBe(false)
    expect(sdk.clients).toHaveLength(1)
  })
})

describe('a bulk reconcile', () => {
  it('replaces the connection of a wallet whose credential changed', async () => {
    const onWalletRestored = vi.fn()
    await connected({ onWalletRestored })

    await pool.reconcile([{ ...wallet, connectionString: uri('pk2') }])
    await settle()

    expect(sdk.clients.map(client => client.closed)).toEqual([true, false])
    // Only a targeted change may reset the archive clock.
    expect(onWalletRestored).not.toHaveBeenCalled()
  })
})

describe('removing a wallet', () => {
  it('closes a connection that was still being opened', async () => {
    let finish!: (unsub: () => void) => void
    const unsub = vi.fn(() => {
      throw new Error('already gone')
    })
    sdk.subscribe.mockReturnValue(new Promise(resolve => (finish = resolve)))
    await connected()

    await pool.reconcileOne('w1', null)
    finish(unsub)
    await settle()

    expect(unsub).toHaveBeenCalled()
    expect(sdk.clients[0].closed).toBe(true)
    expect(pool.hasWallet('w1')).toBe(false)
  })

  it('does not advertise a wallet removed during its warm-up', async () => {
    let finish!: (value: unknown) => void
    sdk.getInfo.mockReturnValue(new Promise(resolve => (finish = resolve)))
    const onSubscribed = vi.fn()
    await connected({ onSubscribed })

    await pool.reconcileOne('w1', null)
    finish({})
    await settle()

    expect(onSubscribed).not.toHaveBeenCalled()
    expect(sdk.clients[0].closed).toBe(true)
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('socket gone')
      }
    ],
    ['rejects', () => Promise.reject(new Error('socket gone'))]
  ])('survives a client whose teardown %s', async (_name, teardown) => {
    sdk.subscribe.mockResolvedValue(teardown)
    sdk.close.mockImplementation(teardown)
    await connected()

    await expect(pool.reconcileOne('w1', null)).resolves.toBeUndefined()
    await settle()
    expect(pool.hasWallet('w1')).toBe(false)
  })

  it('cancels the retry of a failing wallet', async () => {
    sdk.getInfo.mockRejectedValue(new Error('no info event'))
    await connected()

    await pool.reconcileOne('w1', null)
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(sdk.clients).toHaveLength(1)
  })
})

describe('what /status shows', () => {
  it('keeps the last event and catch-up of each wallet', async () => {
    await connected()
    const stored = new Date('2026-12-01T10:00:00Z')
    pool.seedLastEventAt(
      new Map([
        ['w1', stored],
        ['gone', stored]
      ])
    )
    pool.noteCatchup('w1', stored)
    pool.noteCatchup('gone', stored)

    expect(pool.snapshot()).toMatchObject([
      {
        lastEventAt: stored.toISOString(),
        lastCatchupAt: stored.toISOString()
      }
    ])

    // A stored time never replaces a newer live one.
    sdk.clients[0].notify(received)
    pool.seedLastEventAt(new Map([['w1', stored]]))
    expect(pool.snapshot()[0].lastEventAt).toBe(new Date().toISOString())
  })

  it('counts the wallets of each relay, and skips those without a client', async () => {
    sdk.getInfo.mockResolvedValueOnce({}).mockRejectedValue(new Error('no'))
    await connected({}, [
      wallet,
      { ...wallet, id: 'w2', connectionString: uri('pk2') }
    ])

    expect(pool.relaySummary()).toEqual([
      { url: 'wss://relay.test/', connected: true, walletCount: 1 }
    ])
    expect(pool.readinessSummary()).toEqual({ total: 2, ready: 1, notReady: 1 })
  })
})
