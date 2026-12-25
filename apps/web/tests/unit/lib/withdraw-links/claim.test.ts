import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const afterMock = vi.hoisted(() => vi.fn())
vi.mock('next/server', async importOriginal => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: afterMock
}))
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

import { claimWithdrawLink, PAY_WAIT_MS } from '@/lib/withdraw-links/claim'
import { markPaid, releaseClaim } from '@/lib/withdraw-links/lifecycle'
import { ClaimRejection } from '@/lib/withdraw-links/invoice'
import { RECONCILE_AFTER_MS } from '@/lib/withdraw-links/reconcile'
import { loadSourceWallet } from '@/lib/withdraw-links/source-wallet'
import { PaymentRejectedError } from '@/lib/wallet/drivers/errors'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { withdrawLinkStore } from '@/tests/helpers/withdraw-link-store'

const driver = { payInvoice: vi.fn(), lookupPayment: vi.fn() }

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  afterMock.mockReset()
  vi.mocked(loadSourceWallet).mockResolvedValue({
    wallet: { id: 'source-wallet', type: 'NWC', status: 'ACTIVE' },
    driver,
    config: {}
  } as never)
})

afterEach(() => {
  vi.useRealTimers()
})

async function reason(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    e => e
  )
  if (!(err instanceof ClaimRejection)) throw err ?? new Error('no rejection')
  return err.reason
}

/**
 * The next gate statement commits, but its reply reaches the request `ms`
 * after the claim's own timestamp. The clock is frozen, so the gap is exact.
 * Call it after `withdrawLinkStore()`, whose gate it wraps.
 */
function gateRepliesAfter(ms: number) {
  vi.useFakeTimers()
  const gate = vi.mocked(prismaMock.$queryRaw).getMockImplementation()!
  vi.mocked(prismaMock.$queryRaw).mockImplementationOnce(((
    ...args: never[]
  ) => {
    const rows = (gate as (...a: never[]) => unknown)(...args)
    vi.setSystemTime(Date.now() + ms)
    return rows
  }) as never)
}

describe('claimWithdrawLink', () => {
  it('pays once through the gate and records the proof', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValue({
      preimage: inv.preimage,
      feesPaidSats: 2
    })

    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe('PAID')

    expect(driver.payInvoice).toHaveBeenCalledWith(
      {},
      { bolt11: inv.bolt11 },
      {
        walletId: 'source-wallet',
        requestId: `${store.row.id}:1`,
        paymentHash: inv.paymentHash
      }
    )
    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: inv.paymentHash,
      preimage: inv.preimage,
      feesPaidSats: 2,
      attempt: 1
    })
  })

  it('wins the gate in one statement, in a transaction, and pays without reading the row back', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValue({ preimage: inv.preimage })

    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe('PAID')

    expect(prismaMock.$queryRaw).toHaveBeenCalledOnce()
    // One for the gate, one for the PAID write after the wallet answered.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    const [gate, paid] = vi.mocked(prismaMock.$transaction).mock
      .invocationCallOrder
    const [asked] = driver.payInvoice.mock.invocationCallOrder
    expect(gate).toBeLessThan(asked)
    expect(asked).toBeLessThan(paid)
    expect(prismaMock.withdrawLink.findUnique).not.toHaveBeenCalled()

    // The store's fake applies the guard itself, so the statement's own
    // predicates are checked here: dropping one would reopen a closed link.
    const [strings] = vi.mocked(prismaMock.$queryRaw).mock
      .calls[0] as unknown as [TemplateStringsArray]
    const sql = strings.join('?').replace(/\s+/g, ' ')
    expect(sql).toContain(
      `WHERE "id" = ? AND "status" = 'ACTIVE' AND "revokedAt" IS NULL AND "expiresAt" > ? AND EXISTS (SELECT 1 FROM source)`
    )
    expect(sql).toContain(
      `source AS ( SELECT "id" FROM "RemoteWallet" WHERE "id" = ? AND "status" = 'ACTIVE' FOR SHARE )`
    )
    expect(sql).toContain(
      `AND NOT EXISTS ( SELECT 1 FROM "WithdrawLinkAttempt" a WHERE a."linkId" = "WithdrawLink"."id" AND a."preimage" IS NOT NULL )`
    )
  })

  it('releases the claim without dispatching when the gate answers too late', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    gateRepliesAfter(RECONCILE_AFTER_MS)

    expect(await reason(claimWithdrawLink(store.row, inv.bolt11))).toBe(
      'UNAVAILABLE'
    )

    expect(driver.payInvoice).not.toHaveBeenCalled()
    // Nothing was sent, so the link is claimable again.
    expect(store.row).toMatchObject({
      status: 'ACTIVE',
      paymentHash: null,
      bolt11: null,
      claimedAt: null,
      attempt: 1,
      lastError: 'GATE_TIMEOUT'
    })
  })

  it('pays a gate reply just under the cut-off and refuses one at it', async () => {
    const cutOff = RECONCILE_AFTER_MS - PAY_WAIT_MS
    const paid = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValue({ preimage: inv.preimage })
    gateRepliesAfter(cutOff - 1)
    await expect(claimWithdrawLink(paid.row, inv.bolt11)).resolves.toBe('PAID')
    expect(driver.payInvoice).toHaveBeenCalledOnce()

    const refused = withdrawLinkStore()
    gateRepliesAfter(cutOff)
    expect(
      await reason(claimWithdrawLink(refused.row, signedInvoice().bolt11))
    ).toBe('UNAVAILABLE')
    expect(driver.payInvoice).toHaveBeenCalledOnce()
    expect(refused.row).toMatchObject({
      status: 'ACTIVE',
      lastError: 'GATE_TIMEOUT'
    })
  })

  it('releases a pre-flight rejection so the link can be claimed again', async () => {
    const store = withdrawLinkStore()
    driver.payInvoice.mockRejectedValueOnce(
      new PaymentRejectedError('empty', { code: 'INSUFFICIENT_BALANCE' })
    )
    expect(
      await reason(claimWithdrawLink(store.row, signedInvoice().bolt11))
    ).toBe('UNAVAILABLE')
    expect(store.row).toMatchObject({
      status: 'ACTIVE',
      paymentHash: null,
      lastError: 'INSUFFICIENT_BALANCE'
    })

    // A fresh attempt gets a fresh requestId, so no stale in-flight join.
    const retry = signedInvoice()
    driver.payInvoice.mockResolvedValueOnce({ preimage: retry.preimage })
    await expect(claimWithdrawLink(store.row, retry.bolt11)).resolves.toBe(
      'PAID'
    )
    expect(driver.payInvoice.mock.calls[1][2].requestId).toBe(
      `${store.row.id}:2`
    )
  })

  it.each([
    [
      'PAYMENT_FAILED',
      new PaymentRejectedError('failed', { code: 'PAYMENT_FAILED' })
    ],
    ['an unknown error', new Error('relay dropped')]
  ])('keeps the claim PENDING after %s', async (_label, error) => {
    const store = withdrawLinkStore()
    driver.payInvoice.mockRejectedValue(error)
    await expect(
      claimWithdrawLink(store.row, signedInvoice().bolt11)
    ).resolves.toBe('PENDING')
    expect(store.row).toMatchObject({
      status: 'PENDING',
      lastError: 'OUTCOME_UNKNOWN'
    })
  })

  it('answers PENDING on timeout and still records the late result', async () => {
    vi.useFakeTimers()
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    let resolvePay!: (value: { preimage: string }) => void
    driver.payInvoice.mockReturnValue(new Promise(r => (resolvePay = r)))

    const claim = claimWithdrawLink(store.row, inv.bolt11)
    await vi.advanceTimersByTimeAsync(PAY_WAIT_MS)
    await expect(claim).resolves.toBe('PENDING')
    expect(store.row.status).toBe('PENDING')
    // The late answer is handed to after() so serverless waits for it.
    expect(afterMock).toHaveBeenCalledOnce()

    resolvePay({ preimage: inv.preimage })
    await afterMock.mock.calls[0][0]
    expect(store.row.status).toBe('PAID')
  })

  it('settles the link when the wallet pays after the claim was released', async () => {
    vi.useFakeTimers()
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    let resolvePay!: (value: { preimage: string }) => void
    driver.payInvoice.mockReturnValue(new Promise(r => (resolvePay = r)))

    const claim = claimWithdrawLink(store.row, inv.bolt11)
    await vi.advanceTimersByTimeAsync(PAY_WAIT_MS)
    await expect(claim).resolves.toBe('PENDING')
    // A lookup believed the wallet's "failed" and freed the link…
    await expect(releaseClaim(store.row, 'PAYMENT_FAILED')).resolves.toBe(true)
    expect(store.row.status).toBe('ACTIVE')

    // …and then the same payment comes back paid.
    resolvePay({ preimage: inv.preimage })
    await afterMock.mock.calls[0][0]
    expect(store.row).toMatchObject({
      status: 'PAID',
      paymentHash: inv.paymentHash,
      preimage: inv.preimage
    })
  })

  it('answers PENDING on timeout outside a request scope too', async () => {
    vi.useFakeTimers()
    afterMock.mockImplementation(() => {
      throw new Error('`after` was called outside a request scope')
    })
    driver.payInvoice.mockReturnValue(new Promise(() => {}))

    const claim = claimWithdrawLink(
      withdrawLinkStore().row,
      signedInvoice().bolt11
    )
    await vi.advanceTimersByTimeAsync(PAY_WAIT_MS)
    await expect(claim).resolves.toBe('PENDING')
  })

  it('does not involve after() when the wallet answers in time', async () => {
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValue({ preimage: inv.preimage })

    await claimWithdrawLink(withdrawLinkStore().row, inv.bolt11)

    expect(afterMock).not.toHaveBeenCalled()
  })

  it('never marks PAID on a preimage that does not prove the hash', async () => {
    const store = withdrawLinkStore()
    driver.payInvoice.mockResolvedValue({ preimage: 'ab'.repeat(32) })
    await expect(
      claimWithdrawLink(store.row, signedInvoice().bolt11)
    ).resolves.toBe('PENDING')
    expect(store.row.status).toBe('PENDING')
  })

  it('answers a repeat of the same invoice from the row, never paying twice', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockRejectedValue(new Error('timeout'))
    await claimWithdrawLink(store.row, inv.bolt11)

    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe(
      'PENDING'
    )
    // A stale snapshot from before the gate takes the lost-gate path to the same answer.
    const stale = { ...store.row, status: 'ACTIVE' as const, paymentHash: null }
    await expect(claimWithdrawLink(stale, inv.bolt11)).resolves.toBe('PENDING')
    expect(driver.payInvoice).toHaveBeenCalledTimes(1)
    // Once, right after the wallet's error; the repeats wait their turn.
    expect(driver.lookupPayment).toHaveBeenCalledTimes(1)
  })

  it('asks the wallet right after an uncertain error, before a short invoice expires', async () => {
    const store = withdrawLinkStore()
    driver.payInvoice.mockRejectedValue(new Error('PAYMENT_FAILED'))
    driver.lookupPayment.mockResolvedValue({ state: 'failed' })

    await expect(
      claimWithdrawLink(store.row, signedInvoice({ expirySeconds: 60 }).bolt11)
    ).resolves.toBe('PENDING')

    // Remembered for when the claim is old enough to act on it.
    expect(store.row).toMatchObject({
      status: 'PENDING',
      lastError: 'WALLET_REPORTS_FAILED'
    })
  })

  it('does not forget a reported failure when the wallet call ends in an error later', async () => {
    const { noteUnresolved } = await import('@/lib/withdraw-links/lifecycle')
    const store = withdrawLinkStore({
      status: 'PENDING',
      paymentHash: 'h',
      attempt: 1,
      lastError: 'WALLET_REPORTS_FAILED'
    })
    await noteUnresolved(store.row, {
      reason: 'OUTCOME_UNKNOWN',
      replaces: null
    })
    expect(store.row.lastError).toBe('WALLET_REPORTS_FAILED')
  })

  it('answers a retry from the row after its invoice ran out, PAID or PENDING', async () => {
    // The first attempt was made while the invoice was alive; the wallet
    // retries the same callback after it expired.
    const inv = signedInvoice({ expirySeconds: 60, ageSeconds: 120 })
    const paid = withdrawLinkStore({
      status: 'PAID',
      paymentHash: inv.paymentHash,
      bolt11: inv.bolt11,
      preimage: inv.preimage,
      attempt: 1
    })
    await expect(claimWithdrawLink(paid.row, inv.bolt11)).resolves.toBe('PAID')

    const pending = withdrawLinkStore({
      status: 'PENDING',
      paymentHash: inv.paymentHash,
      bolt11: inv.bolt11,
      attempt: 1,
      nextReconcileAt: new Date(Date.now() + 60_000)
    })
    await expect(claimWithdrawLink(pending.row, inv.bolt11)).resolves.toBe(
      'PENDING'
    )

    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('still refuses an expired invoice on a link with no claim on the row', async () => {
    const inv = signedInvoice({ expirySeconds: 60, ageSeconds: 120 })
    // A released claim keeps no hash, but even a stale one must not exempt
    // an invoice that would go through the gate.
    const store = withdrawLinkStore({ paymentHash: inv.paymentHash })

    expect(await reason(claimWithdrawLink(store.row, inv.bolt11))).toBe(
      'INVOICE_EXPIRED'
    )
    expect(store.row.status).toBe('ACTIVE')
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('refuses a different invoice while a claim is in flight or paid', async () => {
    const pending = withdrawLinkStore({
      status: 'PENDING',
      paymentHash: 'a'.repeat(64)
    })
    expect(
      await reason(claimWithdrawLink(pending.row, signedInvoice().bolt11))
    ).toBe('ALREADY_CLAIMED')
    // Lost the gate to a concurrent winner (stale ACTIVE snapshot).
    const stale = {
      ...pending.row,
      status: 'ACTIVE' as const,
      paymentHash: null
    }
    expect(await reason(claimWithdrawLink(stale, signedInvoice().bolt11))).toBe(
      'ALREADY_CLAIMED'
    )
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('refuses expired and revoked links without paying', async () => {
    const expired = withdrawLinkStore({ expiresAt: new Date(Date.now() - 1) })
    expect(
      await reason(claimWithdrawLink(expired.row, signedInvoice().bolt11))
    ).toBe('EXPIRED')
    // Expiring between the read and the gate: the gate itself refuses.
    const fresh = { ...expired.row, expiresAt: new Date(Date.now() + 60_000) }
    expect(await reason(claimWithdrawLink(fresh, signedInvoice().bolt11))).toBe(
      'EXPIRED'
    )
    const revoked = withdrawLinkStore({
      status: 'REVOKED',
      revokedAt: new Date()
    })
    expect(
      await reason(claimWithdrawLink(revoked.row, signedInvoice().bolt11))
    ).toBe('REVOKED')
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('consumes nothing when the invoice or the paying wallet is unusable', async () => {
    const store = withdrawLinkStore()
    expect(
      await reason(
        claimWithdrawLink(store.row, signedInvoice({ sats: 999 }).bolt11)
      )
    ).toBe('WRONG_AMOUNT')
    vi.mocked(loadSourceWallet).mockResolvedValueOnce(null)
    expect(
      await reason(claimWithdrawLink(store.row, signedInvoice().bolt11))
    ).toBe('UNAVAILABLE')
    expect(store.row).toMatchObject({ status: 'ACTIVE', attempt: 0 })
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('never pays an invoice it already tried, even after the claim was released', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockRejectedValueOnce(
      new PaymentRejectedError('empty', { code: 'INSUFFICIENT_BALANCE' })
    )
    expect(await reason(claimWithdrawLink(store.row, inv.bolt11))).toBe(
      'UNAVAILABLE'
    )
    expect(store.row).toMatchObject({ status: 'ACTIVE', attempt: 1 })

    // Same invoice again: a lookup by its hash could report the first
    // attempt's outcome for the second, so it is refused and the gate rolls
    // back.
    expect(await reason(claimWithdrawLink(store.row, inv.bolt11))).toBe(
      'INVOICE_ALREADY_USED'
    )
    expect(store.row).toMatchObject({
      status: 'ACTIVE',
      attempt: 1,
      paymentHash: null
    })
    expect(driver.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('refuses a hash another link already tried, leaving this link untouched', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    store.attemptedHashes.add(inv.paymentHash)
    expect(await reason(claimWithdrawLink(store.row, inv.bolt11))).toBe(
      'INVOICE_ALREADY_USED'
    )
    expect(store.row).toMatchObject({ status: 'ACTIVE', attempt: 0 })
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('refuses a link one of whose earlier claims is known to be paid', async () => {
    const store = withdrawLinkStore()
    store.paidAttempts.set('earlier-hash', {
      preimage: 'earlier-preimage',
      paidAt: new Date()
    })
    expect(
      await reason(claimWithdrawLink(store.row, signedInvoice().bolt11))
    ).toBe('ALREADY_CLAIMED')
    expect(store.row).toMatchObject({ status: 'ACTIVE', attempt: 0 })
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it("an old attempt's late result can't settle or release a newer attempt", async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockRejectedValueOnce(new Error('relay dropped'))
    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe(
      'PENDING'
    )
    const oldAttempt = { ...store.row }
    // A newer attempt in flight on the same row (forced to share the hash,
    // which the ledger otherwise prevents): the attempt guard alone holds.
    store.row = { ...store.row, attempt: oldAttempt.attempt + 1 }

    await expect(releaseClaim(oldAttempt, 'PAYMENT_FAILED')).resolves.toBe(
      false
    )
    await expect(
      markPaid(oldAttempt, { preimage: inv.preimage })
    ).resolves.toBe(false)
    expect(store.row).toMatchObject({ status: 'PENDING', attempt: 2 })
  })

  it('answers a concurrent retry of the winning invoice from the row', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    // Another request with this invoice won the gate between our read and
    // ours: our stale snapshot still says ACTIVE.
    const stale = { ...store.row }
    store.row = {
      ...store.row,
      status: 'PENDING',
      paymentHash: inv.paymentHash,
      attempt: 1,
      nextReconcileAt: new Date(Date.now() + 60_000)
    }
    await expect(claimWithdrawLink(stale, inv.bolt11)).resolves.toBe('PENDING')
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('records nothing when the wallet stopped being active after it was checked', async () => {
    const store = withdrawLinkStore()
    const before = { ...store.row }
    store.walletActive = false
    const error = await claimWithdrawLink(
      store.row,
      signedInvoice().bolt11
    ).catch((err: unknown) => err)

    // The same answer as for a wallet that could not pay to begin with.
    vi.mocked(loadSourceWallet).mockResolvedValueOnce(null)
    const known = await claimWithdrawLink(
      store.row,
      signedInvoice().bolt11
    ).catch((err: unknown) => err)
    expect(known).toMatchObject({ reason: 'UNAVAILABLE' })
    expect(error).toEqual(known)

    expect(store.row).toEqual(before)
    expect(store.attemptedHashes.size).toBe(0)
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('says a link was claimed even when its wallet is gone too', async () => {
    const store = withdrawLinkStore()
    const stale = { ...store.row }
    store.row = { ...store.row, status: 'PAID', paymentHash: 'a'.repeat(64) }
    store.walletActive = false
    expect(await reason(claimWithdrawLink(stale, signedInvoice().bolt11))).toBe(
      'ALREADY_CLAIMED'
    )
  })

  it('refuses an unknown link', async () => {
    const { assertClaimable } = await import('@/lib/withdraw-links/claim')
    expect(() => assertClaimable(null)).toThrow(ClaimRejection)
  })

  it('stays PENDING when recording the wallet result itself fails', async () => {
    const store = withdrawLinkStore()
    const inv = signedInvoice()
    driver.payInvoice.mockResolvedValue({ preimage: inv.preimage })
    // The gate succeeds; the PAID write after the wallet answered throws.
    vi.mocked(prismaMock.withdrawLink.updateMany).mockRejectedValueOnce(
      new Error('db')
    )
    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe(
      'PENDING'
    )
    expect(store.row.status).toBe('PENDING')
  })
})

describe('claimWithdrawLink, infrastructure failures', () => {
  it('surfaces an unexpected database error at the gate without paying', async () => {
    const store = withdrawLinkStore()
    vi.mocked(prismaMock.$queryRaw).mockRejectedValueOnce(
      new Error('connection reset')
    )
    await expect(
      claimWithdrawLink(store.row, signedInvoice().bolt11)
    ).rejects.toThrow('connection reset')
    expect(store.row.status).toBe('ACTIVE')
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })

  it('answers a repeat while the claim is still in flight', async () => {
    const inv = signedInvoice()
    const store = withdrawLinkStore({
      status: 'PENDING',
      paymentHash: inv.paymentHash,
      attempt: 1,
      nextReconcileAt: new Date(Date.now() + 60_000)
    })
    await expect(claimWithdrawLink(store.row, inv.bolt11)).resolves.toBe(
      'PENDING'
    )
    expect(driver.payInvoice).not.toHaveBeenCalled()
  })
})

describe('lifecycle without a claim', () => {
  it('releases and notes nothing when the row carries no payment hash', async () => {
    const { noteUnresolved } = await import('@/lib/withdraw-links/lifecycle')
    const idle = { id: 'l', userId: 'u', paymentHash: null, attempt: 0 }
    await expect(releaseClaim(idle, 'X')).resolves.toBe(false)
    await expect(
      noteUnresolved(idle, { reason: 'X', replaces: null })
    ).resolves.toBeUndefined()
    expect(prismaMock.withdrawLink.updateMany).not.toHaveBeenCalled()
  })

  it('swallows a failed note: it is advisory, never a reason to fail a claim', async () => {
    const { noteUnresolved } = await import('@/lib/withdraw-links/lifecycle')
    vi.mocked(prismaMock.withdrawLink.updateMany).mockRejectedValueOnce(
      new Error('db')
    )
    await expect(
      noteUnresolved(
        { id: 'l', userId: 'u', paymentHash: 'h', attempt: 1 },
        { reason: 'OUTCOME_UNKNOWN', replaces: null }
      )
    ).resolves.toBeUndefined()
  })
})
