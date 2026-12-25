import { beforeEach, describe, expect, it, vi } from 'vitest'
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

import { logActivity } from '@/lib/activity-log'
import { reportError } from '@/lib/observability/report'
import { markPaid, releaseClaim } from '@/lib/withdraw-links/lifecycle'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { withdrawLinkStore } from '@/tests/helpers/withdraw-link-store'

const first = signedInvoice()
const second = signedInvoice()

/** A link whose first claim is in flight. */
function claimed() {
  const store = withdrawLinkStore({
    status: 'PENDING',
    paymentHash: first.paymentHash,
    bolt11: first.bolt11,
    attempt: 1
  })
  store.attemptedHashes.add(first.paymentHash)
  return store
}

/** The same link claimed again with another invoice, after a release. */
function claimAgain(store: ReturnType<typeof withdrawLinkStore>) {
  store.row = {
    ...store.row,
    status: 'PENDING',
    paymentHash: second.paymentHash,
    bolt11: second.bolt11,
    attempt: 2
  }
  store.attemptedHashes.add(second.paymentHash)
}

const proof = (inv: typeof first) => ({ preimage: inv.preimage })

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('proof of payment for a claim that was released', () => {
  it('marks the link PAID for that claim when nobody claimed it again', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    // A lookup "proved" the payment failed: the link is claimable again.
    expect(await releaseClaim(firstClaim, 'PAYMENT_FAILED')).toBe(true)
    expect(store.row).toMatchObject({ status: 'ACTIVE', paymentHash: null })

    // The wallet settled it after all.
    expect(await markPaid(firstClaim, proof(first))).toBe(true)

    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: first.paymentHash,
      preimage: first.preimage
    })
    expect(store.paidAttempts.get(first.paymentHash)).toMatchObject({
      preimage: first.preimage
    })
    expect(logActivity.fireAndForget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'WARN',
        metadata: expect.objectContaining({ paidAfterRelease: true })
      })
    )
  })

  it('also settles a link its owner revoked after the release', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    store.row = { ...store.row, status: 'REVOKED', revokedAt: new Date() }

    expect(await markPaid(firstClaim, proof(first))).toBe(true)
    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: first.paymentHash
    })
  })

  it('records and raises it when the link was claimed again, and leaves that claim alone', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    claimAgain(store)

    expect(await markPaid(firstClaim, proof(first))).toBe(false)

    // The second payment is still in flight and still tracked by the row.
    expect(store.row).toMatchObject({
      status: 'PENDING',
      paymentHash: second.paymentHash
    })
    // The first one is on record as paid, and somebody is told.
    expect(store.paidAttempts.has(first.paymentHash)).toBe(true)
    expect(reportError).toHaveBeenCalledWith(
      'withdraw_link.paid_after_reclaim',
      'withdraw-link'
    )
    expect(logActivity.fireAndForget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'ERROR',
        metadata: expect.objectContaining({
          paymentHash: first.paymentHash,
          amountSats: store.row.amountSats,
          linkStatus: 'PENDING'
        })
      })
    )

    // A second delivery of the same proof is not raised again.
    vi.mocked(reportError).mockClear()
    expect(await markPaid(firstClaim, proof(first))).toBe(false)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('says it was paid twice when the second claim settles after the first proof', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    claimAgain(store)
    await markPaid(firstClaim, proof(first))
    vi.mocked(logActivity.fireAndForget).mockClear()

    expect(await markPaid({ ...store.row }, proof(second))).toBe(true)

    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: second.paymentHash
    })
    expect(logActivity.fireAndForget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'ERROR',
        message: expect.stringContaining('paid twice'),
        metadata: expect.objectContaining({
          paymentHash: first.paymentHash,
          amountSats: store.row.amountSats,
          linkStatus: 'PAID'
        })
      })
    )
  })

  it('raises it on the next delivery when the first one fails halfway', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    claimAgain(store)
    // The first write of the link is the guarded one on its own claim; the
    // second is the one that follows the ledger.
    const updateMany = vi.mocked(prismaMock.withdrawLink.updateMany)
    const real = updateMany.getMockImplementation()!
    updateMany
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('db away'))

    await expect(markPaid(firstClaim, proof(first))).rejects.toThrow('db away')
    expect(store.paidAttempts.size).toBe(0)
    expect(reportError).not.toHaveBeenCalled()

    await markPaid(firstClaim, proof(first))
    expect(reportError).toHaveBeenCalledWith(
      'withdraw_link.paid_after_reclaim',
      'withdraw-link'
    )
  })

  it('never lets the link become claimable again once one of its claims is known to be paid', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    claimAgain(store)
    const secondClaim = { ...store.row }
    await markPaid(firstClaim, proof(first))

    // The second payment provably failed. Releasing would offer the money a
    // third time; the link is settled by the first claim instead.
    expect(await releaseClaim(secondClaim, 'PAYMENT_FAILED')).toBe(false)
    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: first.paymentHash,
      preimage: first.preimage
    })
  })

  it('records a double payment when the second claim had already been paid', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    await releaseClaim(firstClaim, 'PAYMENT_FAILED')
    claimAgain(store)
    expect(await markPaid({ ...store.row }, proof(second))).toBe(true)

    expect(await markPaid(firstClaim, proof(first))).toBe(false)

    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: second.paymentHash
    })
    expect(store.paidAttempts.has(first.paymentHash)).toBe(true)
    expect(logActivity.fireAndForget).toHaveBeenLastCalledWith(
      expect.objectContaining({
        level: 'ERROR',
        metadata: expect.objectContaining({ linkStatus: 'PAID' })
      })
    )
  })

  it('is a no-op for proof already applied to the link', async () => {
    const store = claimed()
    const firstClaim = { ...store.row }
    expect(await markPaid(firstClaim, proof(first))).toBe(true)
    vi.mocked(logActivity.fireAndForget).mockClear()

    expect(await markPaid(firstClaim, proof(first))).toBe(false)
    expect(store.paidAttempts.size).toBe(0)
    expect(logActivity.fireAndForget).not.toHaveBeenCalled()
    expect(prismaMock.withdrawLinkAttempt.updateMany).not.toHaveBeenCalled()
  })
})
