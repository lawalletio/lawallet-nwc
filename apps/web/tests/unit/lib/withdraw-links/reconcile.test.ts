import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))
vi.mock('@/lib/observability/report', () => ({ reportError: vi.fn() }))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))
vi.mock('@/lib/activity-log', () => ({
  logActivity: { fireAndForget: vi.fn() },
  ActivityEvent: new Proxy({}, { get: (_, key) => key })
}))
vi.mock('@/lib/withdraw-links/source-wallet', () => ({
  loadSourceWallet: vi.fn()
}))

import {
  reconcileDueWithdrawLinks,
  reconcilePending,
  reconcileWithdrawLink
} from '@/lib/withdraw-links/reconcile'
import { loadSourceWallet } from '@/lib/withdraw-links/source-wallet'
import { logger } from '@/lib/logger'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { withdrawLinkStore } from '@/tests/helpers/withdraw-link-store'

const driver = { payInvoice: vi.fn(), lookupPayment: vi.fn() }
const inv = signedInvoice()
const recent = signedInvoice({ ageSeconds: 3600 + 5 * 60 })

function pendingStore(overrides: Record<string, unknown> = {}) {
  return withdrawLinkStore({
    status: 'PENDING',
    paymentHash: inv.paymentHash,
    bolt11: inv.bolt11,
    attempt: 1,
    ...overrides
  })
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(loadSourceWallet).mockResolvedValue({
    wallet: { id: 'source-wallet', type: 'NWC', status: 'ACTIVE' },
    driver,
    config: {}
  } as never)
})

describe('reconcileWithdrawLink', () => {
  it('settles PAID from a lookup, even after expiry', async () => {
    const store = pendingStore({ expiresAt: new Date(Date.now() - 60_000) })
    driver.lookupPayment.mockResolvedValue({
      state: 'settled',
      preimage: inv.preimage,
      feesPaidSats: 1
    })
    const fresh = await reconcileWithdrawLink(store.row)
    expect(fresh).toMatchObject({ status: 'PAID', preimage: inv.preimage })
    expect(driver.lookupPayment).toHaveBeenCalledWith(
      {},
      { paymentHash: inv.paymentHash }
    )
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('releases a reported failure once the invoice can no longer be paid', async () => {
    // Expired eleven minutes ago: past the expiry and its margin.
    const dead = signedInvoice({ ageSeconds: 3600 + 11 * 60 })
    const store = pendingStore({
      paymentHash: dead.paymentHash,
      bolt11: dead.bolt11
    })
    driver.lookupPayment.mockResolvedValue({ state: 'failed' })
    expect(await reconcileWithdrawLink(store.row)).toMatchObject({
      status: 'ACTIVE',
      paymentHash: null,
      lastError: 'PAYMENT_FAILED'
    })
  })

  it.each([
    ['is still payable', () => inv.bolt11, inv.paymentHash],
    [
      'expired inside the margin',
      () => recent.bolt11,
      // Five minutes past its expiry.
      recent.paymentHash
    ],
    ['cannot be read', () => 'lnbc-not-an-invoice', inv.paymentHash],
    ['is missing', () => null, inv.paymentHash]
  ])(
    'keeps a reported failure PENDING while the invoice %s',
    async (_case, bolt11, paymentHash) => {
      // A wallet can report `failed` and settle afterwards: until the invoice
      // is dead, freeing the link could pay it twice.
      const store = pendingStore({ paymentHash, bolt11: bolt11() })
      driver.lookupPayment.mockResolvedValue({ state: 'failed' })
      expect(await reconcileWithdrawLink(store.row)).toMatchObject({
        status: 'PENDING',
        paymentHash,
        lastError: 'FAILED_UNTIL_INVOICE_EXPIRES'
      })
    }
  )

  it('returns the claim as it was when the final read fails', async () => {
    const store = pendingStore()
    driver.lookupPayment.mockResolvedValue({
      state: 'settled',
      preimage: inv.preimage
    })
    vi.mocked(prismaMock.withdrawLink.findUnique).mockRejectedValueOnce(
      new Error('db down')
    )
    await expect(reconcileWithdrawLink(store.row)).resolves.toMatchObject({
      id: store.row.id
    })
    expect(store.row.status).toBe('PAID')
  })

  it('leaves an unresolved payment PENDING and throttles the next lookup', async () => {
    const store = pendingStore()
    driver.lookupPayment.mockResolvedValue({ state: 'pending' })
    await reconcileWithdrawLink(store.row)
    expect(store.row.status).toBe('PENDING')
    expect(store.row.nextReconcileAt!.getTime()).toBeGreaterThan(Date.now())

    await reconcileWithdrawLink(store.row)
    expect(driver.lookupPayment).toHaveBeenCalledTimes(1)
  })

  it('does nothing for a row that is not a claim in flight', async () => {
    for (const status of ['ACTIVE', 'PAID', 'REVOKED'] as const) {
      const store = withdrawLinkStore({ status })
      expect(await reconcileWithdrawLink(store.row)).toBe(store.row)
    }
    expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
    expect(driver.lookupPayment).not.toHaveBeenCalled()
  })

  it('keeps PENDING when the wallet is gone or the lookup throws', async () => {
    const store = pendingStore()
    vi.mocked(loadSourceWallet).mockResolvedValueOnce(null)
    await reconcileWithdrawLink(store.row)
    store.row = { ...store.row, nextReconcileAt: null }
    driver.lookupPayment.mockRejectedValueOnce(new Error('relay down'))
    await reconcileWithdrawLink(store.row)
    expect(store.row.status).toBe('PENDING')
  })
})

describe('reconcilePending', () => {
  it('looks up only the PENDING rows of a list and returns it fresh', async () => {
    const store = pendingStore()
    const idle = { ...store.row, id: 'idle', status: 'ACTIVE' as const }
    driver.lookupPayment.mockResolvedValue({
      state: 'settled',
      preimage: inv.preimage
    })
    const out = await reconcilePending([idle, store.row])
    expect(out.map(l => [l.id, l.status])).toEqual([
      ['idle', 'ACTIVE'],
      [store.row.id, 'PAID']
    ])
    expect(driver.lookupPayment).toHaveBeenCalledTimes(1)
  })

  it('returns the same list untouched when nothing is in flight', async () => {
    const list = [withdrawLinkStore().row]
    expect(await reconcilePending(list)).toBe(list)
    expect(loadSourceWallet).not.toHaveBeenCalled()
  })
})

describe('reconcileDueWithdrawLinks', () => {
  it('settles a due PENDING claim nobody read again', async () => {
    const store = pendingStore({ nextReconcileAt: new Date(Date.now() - 1) })
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([
      store.row
    ] as never)
    driver.lookupPayment.mockResolvedValue({
      state: 'settled',
      preimage: inv.preimage
    })

    await expect(reconcileDueWithdrawLinks()).resolves.toBe(1)

    expect(store.row.status).toBe('PAID')
    expect(driver.payInvoice).not.toHaveBeenCalled()
    expect(logger.info).toHaveBeenCalledWith(
      { looked: 1, paid: 1, released: 0, unresolved: 0 },
      'withdraw_link.sweep'
    )
  })

  describe('with a wallet that takes six seconds to answer', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      driver.lookupPayment.mockImplementation(
        () =>
          new Promise(resolve =>
            setTimeout(
              () => resolve({ state: 'settled', preimage: inv.preimage }),
              6_000
            )
          )
      )
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('the sweep waits for it', async () => {
      const store = pendingStore({ nextReconcileAt: null })
      vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([
        store.row
      ] as never)

      const sweep = reconcileDueWithdrawLinks()
      await vi.advanceTimersByTimeAsync(6_000)
      await sweep

      expect(store.row.status).toBe('PAID')
    })

    it('a read does not', async () => {
      const store = pendingStore({ nextReconcileAt: null })

      const read = reconcileWithdrawLink(store.row)
      await vi.advanceTimersByTimeAsync(5_000)

      expect(await read).toMatchObject({ status: 'PENDING' })
    })
  })

  it('asks for due PENDING claims only, least recently checked first', async () => {
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([])
    const now = new Date('2026-12-24T12:00:00Z')

    await expect(reconcileDueWithdrawLinks(now)).resolves.toBe(0)

    expect(prismaMock.withdrawLink.findMany).toHaveBeenCalledWith({
      where: {
        status: 'PENDING',
        paymentHash: { not: null },
        OR: [{ nextReconcileAt: null }, { nextReconcileAt: { lte: now } }]
      },
      orderBy: { nextReconcileAt: { sort: 'asc', nulls: 'first' } },
      take: 20
    })
    expect(loadSourceWallet).not.toHaveBeenCalled()
  })

  it('leaves a claim PENDING when the wallet cannot say, and never pays', async () => {
    const store = pendingStore({ nextReconcileAt: new Date(Date.now() - 1) })
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue([
      store.row
    ] as never)
    driver.lookupPayment.mockRejectedValue(new Error('relay down'))

    await reconcileDueWithdrawLinks()

    expect(store.row.status).toBe('PENDING')
    // Pushed forward, so the next sweep starts with claims not yet checked.
    expect(store.row.nextReconcileAt!.getTime()).toBeGreaterThan(Date.now())
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('never runs more than five lookups at once', async () => {
    const store = pendingStore({ nextReconcileAt: new Date(Date.now() - 1) })
    // Twelve due rows. The one-row store only backs the first; the others
    // lose the throttle marker, which is all this test needs from them.
    vi.mocked(prismaMock.withdrawLink.findMany).mockResolvedValue(
      Array.from({ length: 12 }, (_, i) => ({
        ...store.row,
        id: i === 0 ? store.row.id : `other-${i}`
      })) as never
    )
    let inFlight = 0
    let peak = 0
    const updateMany = vi.mocked(prismaMock.withdrawLink.updateMany)
    const original = updateMany.getMockImplementation()!
    updateMany.mockImplementation((async (args: never) => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(resolve => setTimeout(resolve, 1))
      inFlight--
      return original(args)
    }) as never)
    driver.lookupPayment.mockResolvedValue({ state: 'pending' })

    await expect(reconcileDueWithdrawLinks()).resolves.toBe(12)

    expect(peak).toBe(5)
  })
})
