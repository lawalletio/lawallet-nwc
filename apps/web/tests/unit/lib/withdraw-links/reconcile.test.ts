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
  lookUpWithdrawLink,
  reconcileDueWithdrawLinks,
  reconcilePending,
  reconcileWithdrawLink
} from '@/lib/withdraw-links/reconcile'
import { loadSourceWallet } from '@/lib/withdraw-links/source-wallet'
import { logActivity } from '@/lib/activity-log'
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

describe('lookUpWithdrawLink', () => {
  const later = new Date(Date.now() + 60_000)

  it.each([
    ['another lookup has the turn', { nextReconcileAt: later }],
    ['there is no payment to ask about', { paymentHash: null }]
  ])('says it was skipped when %s', async (_case, overrides) => {
    const store = pendingStore(overrides)
    expect(await lookUpWithdrawLink(store.row)).toEqual({
      link: store.row,
      skipped: true
    })
    expect(driver.lookupPayment).not.toHaveBeenCalled()
  })

  it('says it was skipped when the answer could not be recorded', async () => {
    const store = pendingStore()
    driver.lookupPayment.mockResolvedValue({
      state: 'settled',
      preimage: inv.preimage
    })
    vi.mocked(prismaMock.$transaction).mockRejectedValueOnce(new Error('down'))
    expect((await lookUpWithdrawLink(store.row)).skipped).toBe(true)
    expect(store.row.status).toBe('PENDING')
  })

  it.each([
    ['gives no verdict', async () => ({ state: 'unknown' })],
    [
      'cannot be reached',
      async () => {
        throw new Error('relay down')
      }
    ]
  ])('was asked when the wallet %s', async (_case, answer) => {
    const store = pendingStore({ nextReconcileAt: later })
    driver.lookupPayment.mockImplementation(answer)
    expect(
      await lookUpWithdrawLink(store.row, { evenIfNotDue: true })
    ).toMatchObject({ skipped: false, link: { status: 'PENDING' } })
    expect(driver.lookupPayment).toHaveBeenCalledOnce()
  })

  it('counts as asked a wallet whose connection cannot be used, and releases nothing', async () => {
    // Everything else a release needs is there: only the answer is missing.
    const dead = signedInvoice({ ageSeconds: 30 * 3600 })
    const store = pendingStore({
      paymentHash: dead.paymentHash,
      bolt11: dead.bolt11,
      claimedAt: new Date(Date.now() - 31 * 24 * 3_600_000),
      lastError: 'WALLET_REPORTS_FAILED'
    })
    vi.mocked(loadSourceWallet).mockResolvedValue(null)

    const { link, skipped } = await lookUpWithdrawLink(store.row, {
      evenIfNotDue: true
    })

    expect(skipped).toBe(false)
    expect(link.status).toBe('PENDING')
    expect(store.row).toMatchObject({
      status: 'PENDING',
      paymentHash: dead.paymentHash,
      lastError: 'WALLET_REPORTS_FAILED'
    })
  })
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
    // A wallet that may no longer pay can still say what became of a payment.
    expect(loadSourceWallet).toHaveBeenCalledWith(store.row.walletId, {
      requireSend: false
    })
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  describe('a reported failure', () => {
    const HOUR = 3_600_000
    const ago = (ms: number) => new Date(Date.now() - ms)
    // Expired hours ago: past the expiry and its margin.
    const dead = signedInvoice({ ageSeconds: 30 * 3600 })
    const oldClaim = (overrides: Record<string, unknown> = {}) =>
      pendingStore({
        paymentHash: dead.paymentHash,
        bolt11: dead.bolt11,
        claimedAt: ago(24 * HOUR + 1_000),
        ...overrides
      })
    const lookups = async (
      store: ReturnType<typeof pendingStore>,
      ...states: string[]
    ) => {
      for (const state of states) {
        store.row = { ...store.row, nextReconcileAt: null }
        driver.lookupPayment.mockResolvedValueOnce({ state })
        await reconcileWithdrawLink(store.row)
      }
    }

    it('releases the link once the invoice is dead and the claim is a day old', async () => {
      const store = oldClaim()
      await lookups(store, 'failed')
      expect(store.row).toMatchObject({
        status: 'ACTIVE',
        paymentHash: null,
        lastError: 'PAYMENT_FAILED'
      })
    })

    it.each([
      ['its invoice is still payable', { bolt11: inv.bolt11 }],
      ['its invoice expired minutes ago', { bolt11: recent.bolt11 }],
      ['its invoice cannot be read', { bolt11: 'lnbc-not-an-invoice' }],
      ['its invoice is missing', { bolt11: null }],
      // The payee picks the expiry: a one-minute invoice must not shorten it.
      ['it was claimed 23 hours ago', { claimedAt: ago(23 * HOUR) }],
      ['nobody knows when it was claimed', { claimedAt: null }]
    ])('is only noted while %s', async (_case, overrides) => {
      const store = oldClaim(overrides)
      await lookups(store, 'failed')
      expect(store.row).toMatchObject({
        status: 'PENDING',
        paymentHash: dead.paymentHash,
        lastError: 'WALLET_REPORTS_FAILED'
      })
    })

    it('still counts when the wallet later answers only that the invoice expired', async () => {
      const store = oldClaim({ claimedAt: ago(HOUR) })
      await lookups(store, 'failed', 'expired', 'unknown', 'expired')
      expect(store.row).toMatchObject({
        status: 'PENDING',
        lastError: 'WALLET_REPORTS_FAILED'
      })

      store.row = { ...store.row, claimedAt: ago(25 * HOUR) }
      // No answer is not an answer.
      await lookups(store, 'unknown')
      expect(store.row.status).toBe('PENDING')
      await lookups(store, 'expired')
      expect(store.row).toMatchObject({ status: 'ACTIVE', paymentHash: null })
    })

    it.each([
      [80, 24],
      [144, 36],
      [288, 72],
      // Wallets disagree on which of several counts.
      [[288, 18], 72],
      [[18, 288], 72]
    ])(
      'waits for the %s blocks its invoice asks for: %s hours',
      async (finalCltvBlocks: number | number[], hours: number) => {
        const slow = signedInvoice({ ageSeconds: 90 * 3600, finalCltvBlocks })
        const store = oldClaim({
          paymentHash: slow.paymentHash,
          bolt11: slow.bolt11,
          claimedAt: ago(hours * HOUR - 60_000)
        })
        await lookups(store, 'failed')
        expect(store.row.status).toBe('PENDING')

        store.row = { ...store.row, claimedAt: ago(hours * HOUR + 1_000) }
        await lookups(store, 'failed')
        expect(store.row.status).toBe('ACTIVE')
      }
    )

    it.each([
      ['release', {}, 'ACTIVE'],
      ['note', { claimedAt: ago(HOUR) }, 'PENDING']
    ])(
      'cannot %s once a later lookup of the same claim has started',
      async (_what, overrides, alone) => {
        const store = oldClaim(overrides)
        let answer!: (found: { state: string }) => void
        driver.lookupPayment.mockReturnValueOnce(
          new Promise(resolve => {
            answer = resolve
          })
        )
        const first = reconcileWithdrawLink(store.row)
        await vi.waitFor(() =>
          expect(driver.lookupPayment).toHaveBeenCalledTimes(1)
        )
        // The mark is a time in milliseconds.
        await new Promise(resolve => setTimeout(resolve, 2))
        driver.lookupPayment.mockResolvedValueOnce({ state: 'pending' })
        await reconcileWithdrawLink(store.row, { evenIfNotDue: true })
        answer({ state: 'failed' })
        await first
        expect(store.row).toMatchObject({
          status: 'PENDING',
          paymentHash: dead.paymentHash,
          lastError: null
        })

        // The same answer counts when no other lookup overlaps it.
        await lookups(store, 'failed')
        expect(store.row.status).toBe(alone)
        expect(store.row.lastError).toBe(
          alone === 'ACTIVE' ? 'PAYMENT_FAILED' : 'WALLET_REPORTS_FAILED'
        )
      }
    )

    it('is not acted on when another lookup sees the payment in flight just before', async () => {
      const store = oldClaim({ lastError: 'WALLET_REPORTS_FAILED' })
      // The other lookup writes its note while this release waits for the row.
      vi.mocked(prismaMock.$queryRaw).mockImplementationOnce((async () => {
        store.row = { ...store.row, lastError: 'PAYMENT_PENDING' }
        return []
      }) as never)
      await lookups(store, 'expired')
      expect(store.row).toMatchObject({
        status: 'PENDING',
        lastError: 'PAYMENT_PENDING'
      })
    })

    it('frees nothing when the note that the payment is in flight cannot be stored', async () => {
      const store = oldClaim({ lastError: 'WALLET_REPORTS_FAILED' })
      const updateMany = vi.mocked(prismaMock.withdrawLink.updateMany)
      updateMany
        .mockImplementationOnce(updateMany.getMockImplementation()!)
        .mockRejectedValueOnce(new Error('db away'))
      await lookups(store, 'pending')
      expect(store.row.status).toBe('PENDING')
      expect(logger.error).toHaveBeenCalledWith(
        expect.anything(),
        'withdraw_link.note_failed'
      )
    })

    it.each([
      ['is claimable again', {}],
      ['has expired meanwhile', { expiresAt: ago(HOUR) }],
      ['stays closed', { revokedAt: ago(HOUR), expiresAt: ago(HOUR) }]
    ])('tells the owner that the link %s', async (words, overrides) => {
      const store = oldClaim(overrides)
      await lookups(store, 'failed')
      expect(store.row.status).toBe('ACTIVE')
      expect(logActivity.fireAndForget).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `Withdraw link payment failed (PAYMENT_FAILED); the link ${words}`
        })
      )
    })

    it('is never assumed from an expired invoice alone', async () => {
      const store = oldClaim({ lastError: 'OUTCOME_UNKNOWN' })
      await lookups(store, 'expired', 'expired')
      expect(store.row.status).toBe('PENDING')
    })

    it('is dropped when the payment turns out to be in flight', async () => {
      const store = oldClaim({ claimedAt: ago(HOUR) })
      await lookups(store, 'failed', 'pending')
      expect(store.row.lastError).toBe('PAYMENT_PENDING')

      store.row = { ...store.row, claimedAt: ago(25 * HOUR) }
      await lookups(store, 'expired')
      expect(store.row.status).toBe('PENDING')
    })
  })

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
    const before = Date.now()
    await reconcileWithdrawLink(store.row, { lookupWaitMs: 20_000 })
    expect(store.row.status).toBe('PENDING')
    // Not while this lookup can still answer, and 15 seconds more.
    expect(store.row.nextReconcileAt!.getTime()).toBeGreaterThanOrEqual(
      before + 35_000
    )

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
