import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

// POST /api/wallet/addresses/[username]/invoices/[invoiceId]/forwarding: the
// refusals. A recovery command may only ever act on the caller's own BLOCKED
// payment, and a retry must never start while a worker may still be paying.
// The successful retry / destination change and the row-lock checks are in
// tests/integration/api/proxy-forwarding-recovery.test.ts.

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  resolveAccountByPubkey: vi.fn(),
  assertNoForwardingCycle: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  reconcileProxyPayments: vi.fn(),
  emit: vi.fn(),
  fireAndForget: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: mocks.authenticate
}))
vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: mocks.resolveAccountByPubkey
}))
vi.mock('@/lib/proxy/forwarding-graph', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxy/forwarding-graph')>()),
  assertNoForwardingCycle: mocks.assertNoForwardingCycle
}))
vi.mock('@/lib/proxy/lnurl', () => ({
  fetchDestinationMetadata: mocks.fetchDestinationMetadata
}))
vi.mock('@/lib/proxy/reconcile', () => ({
  reconcileProxyPayments: mocks.reconcileProxyPayments
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: mocks.emit } }))
vi.mock('@/lib/activity-log', async importActual => ({
  ...(await importActual<typeof import('@/lib/activity-log')>()),
  logActivity: { fireAndForget: mocks.fireAndForget }
}))

import { POST } from '@/app/api/wallet/addresses/[username]/invoices/[invoiceId]/forwarding/route'
import { ActivityEvent } from '@/lib/activity-log'
import { AuthenticationError, ValidationError } from '@/types/server/errors'

function payment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'proxy-1',
    invoiceId: 'invoice-1',
    username: 'proxy',
    destination: 'alice@example.com',
    destinationAmountMsats: BigInt(9_950),
    blockedHosts: [],
    status: 'BLOCKED',
    leaseOwner: null,
    leaseExpiresAt: null,
    invoice: { userId: 'user-1', purpose: 'LUD16_PAYMENT' },
    attempts: [],
    ...overrides
  }
}

const retry = { action: 'retry' }
const changeDestination = {
  action: 'change_destination',
  destination: 'bob@new.example.org'
}

function post(body: unknown) {
  return POST(
    createNextRequest(
      '/api/wallet/addresses/proxy/invoices/invoice-1/forwarding',
      { method: 'POST', body }
    ),
    createParamsPromise({ username: 'proxy', invoiceId: 'invoice-1' })
  )
}

/** A refusal: the given status, nothing written and no payment set in motion. */
async function expectRefusal(
  response: Response,
  status: number,
  reason?: string
) {
  expect(response.status).toBe(status)
  const text = await response.text()
  if (reason) expect(text).toContain(reason)
  expect(text).not.toContain('proxy-1')
  expect(prismaMock.proxyPayment.update).not.toHaveBeenCalled()
  expect(prismaMock.proxyForwardAttempt.update).not.toHaveBeenCalled()
  expect(mocks.reconcileProxyPayments).not.toHaveBeenCalled()
  expect(mocks.emit).not.toHaveBeenCalled()
}

/** The same, for a command refused before it could even claim the payment. */
async function expectUntouched(
  response: Response,
  status: number,
  reason?: string
) {
  await expectRefusal(response, status, reason)
  expect(prismaMock.proxyPayment.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.$transaction).not.toHaveBeenCalled()
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  mocks.authenticate.mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  })
  mocks.resolveAccountByPubkey.mockResolvedValue({ id: 'user-1' })
  mocks.assertNoForwardingCycle.mockResolvedValue(undefined)
  mocks.fetchDestinationMetadata.mockResolvedValue({
    callback: 'https://new.example.org/.well-known/lnurlp/bob',
    minSendable: 1,
    maxSendable: 100_000_000,
    commentAllowed: 0,
    metadata: '[]'
  })
  vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
    userId: 'user-1'
  } as never)
  vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
    payment() as never
  )
  vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({ count: 1 })
  vi.mocked(prismaMock.$queryRaw).mockResolvedValue([
    { status: 'BLOCKED', leaseExpiresAt: null }
  ] as never)
  vi.mocked(prismaMock.proxyForwardAttempt.findMany).mockResolvedValue([])
})

describe('POST proxy forwarding recovery: who may act', () => {
  it('answers 401 to an unauthenticated caller', async () => {
    mocks.authenticate.mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    await expectUntouched(await post(retry), 401)
  })

  it('answers 401 to a session whose account no longer exists', async () => {
    mocks.resolveAccountByPubkey.mockResolvedValue(null)

    await expectUntouched(await post(retry), 401, 'User not found')
  })

  it('answers 404 for an address that does not exist', async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue(null)

    await expectUntouched(await post(retry), 404, 'Address not found')
  })

  it.each([
    ['does not exist', null],
    ['was received on another address', payment({ username: 'other' })],
    [
      "was funded by another user's invoice",
      payment({ invoice: { userId: 'user-2', purpose: 'LUD16_PAYMENT' } })
    ],
    [
      'is not a Lightning Address payment',
      payment({ invoice: { userId: 'user-1', purpose: 'CARD_TOPUP' } })
    ]
  ])(
    'answers 404, and retries nothing, for a payment that %s',
    async (_label, row) => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        row as never
      )

      await expectUntouched(await post(retry), 404, 'Proxy payment not found')
      await expectUntouched(
        await post(changeDestination),
        404,
        'Proxy payment not found'
      )
      expect(mocks.fetchDestinationMetadata).not.toHaveBeenCalled()
    }
  )

  it.each([
    [{ action: 'refund' }],
    [{ action: 'change_destination', destination: 'not-an-address' }],
    [{ action: 'change_destination' }]
  ])('answers 400 to the unknown command %o', async body => {
    await expectUntouched(await post(body), 400)
  })
})

describe('POST proxy forwarding recovery: when it may act', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(['FORWARDING', 'READY_TO_FORWARD', 'COMPLETED'])(
    'refuses to retry or re-point a payment that is %s rather than blocked',
    async status => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ status }) as never
      )

      await expectUntouched(
        await post(retry),
        409,
        'Only blocked forwarding can be recovered'
      )
      await expectUntouched(
        await post(changeDestination),
        409,
        'Only blocked forwarding can be recovered'
      )
      expect(mocks.fetchDestinationMetadata).not.toHaveBeenCalled()
    }
  )

  it('refuses a retry while a worker still holds the payment, and starts no second reconcile', async () => {
    const now = new Date('2026-08-03T12:00:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
      count: 0
    })

    await expectRefusal(
      await post(retry),
      409,
      'Forwarding is already being retried'
    )
    // Released only while blocked and with its lease free or run out.
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: 'proxy-1',
        status: 'BLOCKED',
        OR: [{ leaseOwner: null }, { leaseExpiresAt: { lt: now } }]
      },
      data: expect.objectContaining({ status: 'READY_TO_FORWARD' })
    })
    // The audit trail must not claim a retry that never started.
    expect(mocks.fireAndForget).not.toHaveBeenCalledWith(
      expect.objectContaining({
        event: ActivityEvent.PROXY_FORWARD_RETRY_REQUESTED
      })
    )
  })

  it('surfaces a reconcile failure after releasing the payment, instead of reporting a retry that did not run', async () => {
    mocks.reconcileProxyPayments.mockRejectedValue(new Error('db unavailable'))

    const response = await post(retry)

    expect(response.status).toBe(500)
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'READY_TO_FORWARD' })
      })
    )
  })
})

describe('POST proxy forwarding recovery: changing the destination', () => {
  it.each([
    ['requires more than the forwarded amount', { minSendable: 9_951 }],
    ['accepts less than the forwarded amount', { maxSendable: 9_949 }]
  ])('refuses a new destination that %s', async (_label, limits) => {
    mocks.fetchDestinationMetadata.mockResolvedValue({
      callback: 'https://new.example.org/.well-known/lnurlp/bob',
      minSendable: 1,
      maxSendable: 100_000_000,
      ...limits
    })

    await expectUntouched(
      await post(changeDestination),
      400,
      'The new destination does not accept the forwarded amount'
    )
  })

  it('accepts a new destination whose limits are exactly the forwarded amount, without paying it yet', async () => {
    mocks.fetchDestinationMetadata.mockResolvedValue({
      callback: 'https://new.example.org/.well-known/lnurlp/bob',
      minSendable: 9_950,
      maxSendable: 9_950
    })

    const response = await post(changeDestination)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: true,
      action: 'change_destination',
      payment: {
        id: 'proxy-1',
        status: 'BLOCKED',
        destination: 'bob@new.example.org',
        lastError: 'Destination updated. Retry forwarding when ready.'
      }
    })
    expect(prismaMock.proxyPayment.update).toHaveBeenCalledWith({
      where: { id: 'proxy-1' },
      data: expect.objectContaining({
        destination: 'bob@new.example.org',
        nextRetryAt: expect.any(Date)
      })
    })
    // Re-pointing is separate from retrying: no payment is set in motion.
    expect(mocks.reconcileProxyPayments).not.toHaveBeenCalled()
  })

  it('refuses a destination that would pay this address again, before contacting it', async () => {
    mocks.assertNoForwardingCycle.mockRejectedValue(
      new ValidationError('Forwarding destination would create a payment loop')
    )

    await expectUntouched(await post(changeDestination), 400, 'payment loop')
    expect(mocks.assertNoForwardingCycle).toHaveBeenCalledWith(
      { kind: 'address', username: 'proxy' },
      'bob@new.example.org'
    )
    expect(mocks.fetchDestinationMetadata).not.toHaveBeenCalled()
  })

  describe('when the new destination cannot be resolved over LNURL', () => {
    beforeEach(() => {
      mocks.fetchDestinationMetadata.mockRejectedValue(
        new Error('Destination LNURL returned HTTP 500')
      )
    })

    it('keeps the old destination', async () => {
      const response = await post(changeDestination)

      expect(response.ok).toBe(false)
      await expectUntouched(response, response.status)
    })

    it('answers 503, not an internal error', async () => {
      const response = await post(changeDestination)

      expect(response.status).toBe(503)
      // What the lookup found stays in the log.
      expect(await response.text()).not.toContain('HTTP 500')
    })
  })
})
