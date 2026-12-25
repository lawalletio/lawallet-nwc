import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock
} from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const {
  listenerNwcRequest,
  resolveListenerBridge,
  getServerNwcClient,
  captureForwardingReceipt
} = vi.hoisted(() => ({
  listenerNwcRequest: vi.fn(),
  resolveListenerBridge: vi.fn(),
  getServerNwcClient: vi.fn(),
  captureForwardingReceipt: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  listenerNwcRequest,
  resolveListenerBridge
}))
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({ getServerNwcClient }))
vi.mock('@/lib/wallet/remote-wallet-vault', () => ({
  decryptRemoteWalletConfig: vi.fn(() => ({
    connectionString: 'nostr+walletconnect://test'
  }))
}))
vi.mock('@/lib/remote-wallet-forwarding/service', () => ({
  captureForwardingReceipt
}))

import { sweepMissedPayments } from '@/lib/remote-wallet-forwarding/capture-sweep'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'

// Window arithmetic, de-duplication and the listener-unavailable fallback are
// covered in tests/unit/lib/remote-wallet-forwarding-capture-sweep.test.ts.

const receiveAction = prismaMock.remoteWalletReceiveAction as unknown as {
  findMany: Mock
  update: Mock
  updateMany: Mock
}

const HOUR = 60 * 60 * 1000

function action(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    remoteWalletId: 'wallet-1',
    enabledAt: new Date(Date.now() - 2 * HOUR),
    lastSweepAt: null as Date | null,
    sweptThroughAt: null as Date | null,
    remoteWallet: {
      id: 'wallet-1',
      type: 'NWC',
      config: { connectionString: 'sealed' }
    },
    ...overrides
  }
}

function settled(overrides: Record<string, unknown> = {}) {
  return {
    type: 'incoming',
    amount: 100_000,
    payment_hash: 'a'.repeat(64),
    invoice: 'lnbc1source',
    settled_at: Math.floor((Date.now() - HOUR) / 1000),
    ...overrides
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  resolveListenerBridge.mockResolvedValue({
    enabled: true,
    url: 'http://listener'
  })
  listenerNwcRequest.mockResolvedValue({ transactions: [] })
  captureForwardingReceipt.mockResolvedValue('receipt-1')
  receiveAction.findMany.mockResolvedValue([action()])
  receiveAction.update.mockResolvedValue({})
  receiveAction.updateMany.mockResolvedValue({ count: 1 })
})

describe('sweepMissedPayments', () => {
  it('asks the wallet over the direct relay when the listener bridge is disabled', async () => {
    resolveListenerBridge.mockResolvedValue({ enabled: false })
    const listTransactions = vi
      .fn()
      .mockResolvedValue({ transactions: [settled()] })
    getServerNwcClient.mockResolvedValue({ listTransactions })

    await expect(sweepMissedPayments()).resolves.toBe(1)

    expect(listenerNwcRequest).not.toHaveBeenCalled()
    expect(captureForwardingReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        walletId: 'wallet-1',
        payment: expect.objectContaining({ paymentHash: 'a'.repeat(64) })
      })
    )
  })

  describe.each([
    ['the listener', true],
    ['the direct relay', false]
  ])('when %s answers without a transaction list', (_label, bridgeEnabled) => {
    beforeEach(() => {
      resolveListenerBridge.mockResolvedValue({ enabled: bridgeEnabled })
      listenerNwcRequest.mockResolvedValue({})
      getServerNwcClient.mockResolvedValue({
        listTransactions: vi.fn().mockResolvedValue({})
      })
    })

    it('recovers nothing', async () => {
      await expect(sweepMissedPayments()).resolves.toBe(0)

      expect(captureForwardingReceipt).not.toHaveBeenCalled()
    })

    it('keeps its cursor, so the window is swept again', async () => {
      await sweepMissedPayments()

      expect(receiveAction.update).not.toHaveBeenCalled()
    })
  })

  it('does not go around a wallet that answered with an error, and keeps its cursor for the next sweep', async () => {
    listenerNwcRequest.mockRejectedValue(
      new DriverRemoteError('NWC wallet error (INTERNAL): busy', {
        code: 'INTERNAL'
      })
    )

    await expect(sweepMissedPayments()).resolves.toBe(0)

    expect(getServerNwcClient).not.toHaveBeenCalled()
    expect(receiveAction.update).not.toHaveBeenCalled()
  })

  it('keeps the cursor behind a payment it failed to capture, so the next sweep sees it again', async () => {
    listenerNwcRequest.mockResolvedValue({ transactions: [settled()] })
    captureForwardingReceipt.mockRejectedValue(new Error('db unavailable'))

    await expect(sweepMissedPayments()).resolves.toBe(0)

    expect(receiveAction.update).not.toHaveBeenCalled()
  })
})

/**
 * A wallet that lists as NWC-05 says: newest first, `from` and `until`
 * inclusive, `offset` into that list. `at` is the timestamp it filters on, in
 * seconds, with a fraction if the wallet keeps one.
 */
function fakeWallet(
  options: {
    pageCap?: number
    totalCount?: boolean
    ignoresOffset?: boolean
  } = {}
) {
  const rows: { hash: string; at: number }[] = []
  const wallet = {
    rows,
    requests: 0,
    afterRequest: undefined as (() => void) | undefined,
    receive(at: number) {
      rows.push({ hash: rows.length.toString(16).padStart(64, '0'), at })
    },
    list(params: {
      from: number
      until: number
      limit: number
      offset: number
    }) {
      wallet.requests++
      const matching = rows
        .filter(row => row.at >= params.from && row.at <= params.until)
        .sort((a, b) => b.at - a.at)
      const offset = options.ignoresOffset ? 0 : params.offset
      const limit = Math.min(params.limit, options.pageCap ?? 50)
      const page = matching
        .slice(offset, offset + limit)
        .map(row =>
          settled({ payment_hash: row.hash, settled_at: Math.floor(row.at) })
        )
      wallet.afterRequest?.()
      return {
        transactions: page,
        ...(options.totalCount ? { total_count: matching.length } : {})
      }
    }
  }
  listenerNwcRequest.mockImplementation(async (_bridge, input) =>
    wallet.list(input.params)
  )
  return wallet
}

describe('sweepMissedPayments with more payments than fit in one answer', () => {
  const NOW = new Date('2026-06-10T12:00:00.000Z')
  const nowSec = NOW.getTime() / 1000
  const DAY = 24 * HOUR
  /** The receipts table: its unique key makes a second capture a no-op. */
  let captured: Set<string>
  /** The receive actions table, answered the way the queries ask for it. */
  let actions: ReturnType<typeof action>[]
  let current: ReturnType<typeof action>
  const sweepNow = () => sweepMissedPayments({ force: true })

  /** Payments the cursor has passed, so no later sweep will look at them. */
  function skipped(wallet: ReturnType<typeof fakeWallet>) {
    const covered = current.sweptThroughAt?.getTime() ?? 0
    return wallet.rows.filter(
      row => row.at * 1000 < covered - HOUR && !captured.has(row.hash)
    )
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    captured = new Set()
    captureForwardingReceipt.mockImplementation(async event => {
      const { paymentHash } = event.payment
      if (captured.has(paymentHash)) return null
      captured.add(paymentHash)
      return `receipt-${captured.size}`
    })
    current = action({ enabledAt: new Date(NOW.getTime() - 5 * DAY) })
    actions = [current]
    const waited = (row: (typeof actions)[number]) =>
      row.lastSweepAt?.getTime() ?? 0
    receiveAction.findMany.mockImplementation(async ({ where, take }) => {
      const due = where.OR?.[1].lastSweepAt.lte.getTime() ?? Infinity
      return actions
        .filter(row => waited(row) <= due)
        .sort((a, b) => waited(a) - waited(b))
        .slice(0, take)
        .map(row => ({ ...row }))
    })
    receiveAction.updateMany.mockImplementation(async ({ where, data }) => {
      const rows = actions.filter(
        row =>
          row.id === where.id &&
          (!('lastSweepAt' in where) ||
            row.lastSweepAt?.getTime() === where.lastSweepAt?.getTime())
      )
      rows.forEach(row => Object.assign(row, data))
      return { count: rows.length }
    })
    receiveAction.update.mockImplementation(async ({ where, data }) =>
      Object.assign(
        actions.find(row => row.id === where.id)!,
        data
      )
    )
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['fills its pages', {}],
    ['fills its pages and counts the total', { totalCount: true }],
    ['answers with ten at a time', { pageCap: 10 }],
    [
      'answers with ten at a time and counts the total',
      { pageCap: 10, totalCount: true }
    ]
  ])('captures every one when the wallet %s', async (_label, options) => {
    const wallet = fakeWallet(options)
    for (let i = 0; i < 130; i++) wallet.receive(nowSec - 60 - i * 3_000)

    // A wallet with short pages needs more than one sweep.
    let recovered = 0
    for (let i = 0; i < 4; i++) {
      recovered += await sweepNow()
      expect(skipped(wallet)).toEqual([])
    }

    expect(captured.size).toBe(130)
    expect(recovered).toBe(130)
    expect(current.sweptThroughAt).toEqual(NOW)
  })

  it('captures payments that share one second, more of them than fit in a page', async () => {
    const wallet = fakeWallet()
    for (let i = 0; i < 120; i++) wallet.receive(nowSec - 40_000)
    wallet.receive(nowSec - 80_000)
    wallet.receive(nowSec - 60)

    for (let i = 0; i < 3; i++) {
      await sweepNow()
      expect(skipped(wallet)).toEqual([])
    }

    expect(captured.size).toBe(122)
    expect(current.sweptThroughAt).toEqual(NOW)
  })

  it('captures payments that fall within a second on the edge of two windows', async () => {
    const wallet = fakeWallet({ totalCount: true })
    for (let i = 0; i < 300; i++) wallet.receive(nowSec - 4_000 - i + 0.5)

    for (let i = 0; i < 3; i++) await sweepNow()

    expect(captured.size).toBe(300)
  })

  it('does not pass a second it had no requests left to read whole', async () => {
    const wallet = fakeWallet({ pageCap: 10 })
    for (let i = 0; i < 400; i++) wallet.receive(nowSec - 40_000)

    for (let i = 0; i < 3; i++) {
      await sweepNow()
      expect(captured.size).toBeLessThan(400)
      expect(skipped(wallet)).toEqual([])
    }
  })

  it('stops after 30 requests, and later sweeps go on from there without skipping any', async () => {
    const wallet = fakeWallet({ totalCount: true })
    for (let i = 0; i < 3_000; i++) wallet.receive(nowSec - 60 - i * 100)

    await expect(sweepNow()).resolves.toBeGreaterThan(50)

    expect(wallet.requests).toBe(30)
    const cursor = current.sweptThroughAt
    expect(cursor!.getTime()).toBeLessThan(NOW.getTime())
    expect(skipped(wallet)).toEqual([])

    for (let sweep = 0; sweep < 20 && captured.size < 3_000; sweep++) {
      const before = current.sweptThroughAt!.getTime()
      await sweepNow()
      expect(current.sweptThroughAt!.getTime()).toBeGreaterThan(before)
      expect(skipped(wallet)).toEqual([])
    }
    expect(captured.size).toBe(3_000)
  })

  /** Wallets with a long history, all asked through the same slow relay. */
  function slowWallets(count: number, msPerRequest: number) {
    const wallet = fakeWallet({ totalCount: true })
    for (let i = 0; i < 3_000; i++) wallet.receive(nowSec - 60 - i * 100)
    wallet.afterRequest = () => {
      vi.setSystemTime(Date.now() + msPerRequest)
    }
    const enabledAt = new Date(NOW.getTime() - 5 * DAY)
    actions = Array.from({ length: count }, (_, i) =>
      action({ id: `action-${i}`, remoteWalletId: `wallet-${i}`, enabledAt })
    )
    captured = new Set()
    captureForwardingReceipt.mockImplementation(async event => {
      captured.add(event.walletId)
      return 'receipt'
    })
    return { wallet, enabledAt }
  }

  it('gives a wallet 8 seconds and a run 20, and keeps what each one read', async () => {
    const { wallet, enabledAt } = slowWallets(5, 1_500)

    await sweepMissedPayments()

    // Six requests for a wallet, at 0 to 7.5 s: two wallets take 18 s, and the
    // third asks at 18 and 19.5 s.
    expect(wallet.requests).toBe(6 + 6 + 2)
    expect(Date.now() - NOW.getTime()).toBe(21_000)
    const [first, second, third, ...rest] = actions
    for (const swept of [first, second, third]) {
      expect(swept.sweptThroughAt!.getTime()).toBeGreaterThan(
        enabledAt.getTime() + HOUR
      )
    }
    expect(rest.map(row => row.lastSweepAt)).toEqual([null, null])
  })

  it('takes the wallets a run did not get to first in the next one', async () => {
    slowWallets(5, 1_500)
    await sweepMissedPayments()
    captured.clear()

    await sweepMissedPayments()

    expect([...captured]).toEqual(['wallet-3', 'wallet-4'])
  })

  it('makes progress on a wallet that answers only two requests in its time', async () => {
    const wallet = fakeWallet()
    for (let i = 0; i < 200; i++) wallet.receive(nowSec - 60 - i * 1_000)
    wallet.afterRequest = () => {
      vi.setSystemTime(Date.now() + 4_000)
    }

    for (let sweep = 0; sweep < 5; sweep++) {
      const before = current.sweptThroughAt?.getTime() ?? 0
      wallet.requests = 0
      await sweepNow()
      expect(wallet.requests).toBe(2)
      expect(current.sweptThroughAt!.getTime()).toBeGreaterThan(before)
      expect(skipped(wallet)).toEqual([])
    }
  })

  it('sweeps a wallet once when two runs find it at the same time', async () => {
    const wallet = fakeWallet({ totalCount: true })
    wallet.receive(nowSec - 5 * 24 * 3_600 + 60)

    const recovered = await Promise.all([sweepNow(), sweepNow()])

    expect(recovered.sort()).toEqual([0, 1])
    const windows = listenerNwcRequest.mock.calls.map(
      ([, input]) => input.params.from
    )
    expect(new Set(windows).size).toBe(windows.length)
  })

  it.each([
    [
      'fails',
      () =>
        listenerNwcRequest.mockRejectedValueOnce(
          new DriverRemoteError('NWC wallet error (INTERNAL): busy', {
            code: 'INTERNAL'
          })
        )
    ],
    [
      'does not finish',
      () =>
        listenerNwcRequest.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 8_000)
          return {
            transactions: Array.from({ length: 50 }, (_, i) =>
              settled({ payment_hash: i.toString(16).padStart(64, 'f') })
            )
          }
        })
    ]
  ])(
    'a wallet that %s waits ten minutes behind the others, and then starts where it was',
    async (_label, misbehave) => {
      const wallet = fakeWallet({ totalCount: true })
      wallet.receive(nowSec - 5 * 24 * 3_600 + 60)
      misbehave()

      await sweepMissedPayments()
      expect(listenerNwcRequest).toHaveBeenCalledTimes(1)
      await sweepMissedPayments()
      expect(listenerNwcRequest).toHaveBeenCalledTimes(1)

      vi.setSystemTime(NOW.getTime() + 10 * 60_000 + 8_000)
      actions.push(
        action({
          id: 'action-2',
          remoteWalletId: 'wallet-2',
          enabledAt: new Date(Date.now() - HOUR),
          lastSweepAt: new Date(NOW.getTime() - HOUR)
        })
      )
      await sweepMissedPayments()

      const from = listenerNwcRequest.mock.calls.map(
        ([, input]) => input.params.from
      )
      expect(from[1]).toBe(Math.floor((Date.now() - HOUR) / 1000))
      expect(from[2]).toBe(from[0])
      expect(captured.has(wallet.rows[0].hash)).toBe(true)
    }
  )

  it('misses none when payments arrive and rows move to the top while it reads', async () => {
    const wallet = fakeWallet({ pageCap: 10 })
    for (let i = 0; i < 100; i++) wallet.receive(nowSec - 60 - i * 600)
    let changes = 0
    wallet.afterRequest = () => {
      if (++changes > 40) return
      vi.setSystemTime(Date.now() + 1_000)
      const at = Math.ceil(Date.now() / 1000)
      wallet.receive(at)
      // Some wallets list by last change: an edited row leaves its place.
      wallet.rows[(changes * 7) % 100].at = at
    }

    for (let sweep = 0; sweep < 12; sweep++) {
      await sweepNow()
      expect(skipped(wallet)).toEqual([])
      vi.setSystemTime(Date.now() + 10 * 60 * 1_000)
    }

    expect(captured.size).toBe(140)
  })

  it('leaves the cursor at the last window it read whole when a later one fails', async () => {
    const wallet = fakeWallet({ totalCount: true })
    for (let i = 0; i < 130; i++) wallet.receive(nowSec - 60 - i * 3_000)
    wallet.afterRequest = () => {
      if (wallet.requests === 6) throw new Error('relay timeout')
    }

    await sweepNow()

    const cursor = current.sweptThroughAt!
    expect(cursor.getTime()).toBeLessThan(NOW.getTime())
    expect(skipped(wallet)).toEqual([])

    await sweepNow()
    expect(captured.size).toBe(130)
  })

  it.each([
    ['nothing was received', 0, {}, 1],
    ['the wallet counts what it sent', 3, { totalCount: true }, 1],
    ['the wallet gives no count, so the end is asked for', 3, {}, 2],
    ['the wallet repeats its page', 3, { ignoresOffset: true }, 2]
  ])(
    'reads the time since a recent sweep in one window when %s',
    async (_label, payments, options, requests) => {
      current.sweptThroughAt = new Date(NOW.getTime() - 10 * 60_000)
      const wallet = fakeWallet(options)
      for (let i = 0; i < payments; i++) wallet.receive(nowSec - 60 - i)

      await expect(sweepNow()).resolves.toBe(payments)

      expect(wallet.requests).toBe(requests)
      expect(current.sweptThroughAt).toEqual(NOW)
    }
  )
})
