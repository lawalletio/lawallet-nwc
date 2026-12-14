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
vi.mock('@/lib/withdraw-links/source-wallet', () => ({
  loadSourceWallet: vi.fn()
}))

import {
  reconcilePending,
  reconcileWithdrawLink
} from '@/lib/withdraw-links/reconcile'
import { loadSourceWallet } from '@/lib/withdraw-links/source-wallet'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { withdrawLinkStore } from '@/tests/helpers/withdraw-link-store'

const driver = { payInvoice: vi.fn(), lookupPayment: vi.fn() }
const inv = signedInvoice()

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

  it('releases a proven failure back to claimable', async () => {
    const store = pendingStore()
    driver.lookupPayment.mockResolvedValue({ state: 'failed' })
    expect(await reconcileWithdrawLink(store.row)).toMatchObject({
      status: 'ACTIVE',
      paymentHash: null,
      lastError: 'PAYMENT_FAILED'
    })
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
