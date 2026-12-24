import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import {
  mockRawQueryRows,
  prismaMock,
  resetPrismaMock
} from '@/tests/helpers/prisma-mock'

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  fetchDestinationMetadata: vi.fn(),
  reconcileProxyPayments: vi.fn(),
  resolvePublicEndpoint: vi.fn(),
  emit: vi.fn(),
  fireAndForget: vi.fn()
}))

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({ maintenance: { enabled: false } }))
}))

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))

vi.mock('@/lib/middleware/maintenance', () => ({
  checkMaintenance: vi.fn()
}))

vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))

vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: mocks.authenticate
}))

vi.mock('@/lib/proxy/lnurl', () => ({
  fetchDestinationMetadata: mocks.fetchDestinationMetadata
}))

vi.mock('@/lib/proxy/reconcile', () => ({
  reconcileProxyPayments: mocks.reconcileProxyPayments
}))

vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint: mocks.resolvePublicEndpoint,
  resolveApiUrl: async () => 'https://lawallet.example',
  resolveAddressDomain: async () => 'lawallet.example'
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: mocks.emit }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: {
    PROXY_DESTINATION_CHANGED: 'proxy.destination_changed',
    PROXY_FORWARD_RETRY_REQUESTED: 'proxy.forward_retry_requested'
  },
  logActivity: { fireAndForget: mocks.fireAndForget }
}))

import { POST } from '@/app/api/wallet/addresses/[username]/invoices/[invoiceId]/forwarding/route'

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

const rejected = {
  id: 'attempt-1',
  attemptNo: 1,
  status: 'REJECTED',
  resolvedAt: null
}

const newDestination = {
  callback: 'https://new.example.org/.well-known/lnurlp/bob',
  minSendable: 1,
  maxSendable: 100_000_000,
  commentAllowed: 0,
  metadata: '[]'
}

/** What `change_destination` reads again once it holds the row lock. */
function lockedState(
  row: { status: string; leaseExpiresAt: Date | null } | null,
  attempts: unknown[] = []
) {
  mockRawQueryRows(row ? [row] : [])
  vi.mocked(prismaMock.proxyForwardAttempt.findMany).mockResolvedValue(
    attempts as never
  )
}

function changeDestination() {
  return request({
    action: 'change_destination',
    destination: 'bob@new.example.org'
  })
}

/** A refusal that wrote nothing, and the reason the owner is given. */
async function expectRefusal(
  response: Response,
  status: number,
  reason: string
) {
  expect(response.status).toBe(status)
  expect(JSON.stringify(await response.json())).toContain(reason)
  expect(prismaMock.proxyForwardAttempt.update).not.toHaveBeenCalled()
  expect(prismaMock.proxyPayment.update).not.toHaveBeenCalled()
}

function request(body: unknown) {
  return POST(
    createNextRequest(
      '/api/wallet/addresses/proxy/invoices/invoice-1/forwarding',
      { method: 'POST', body }
    ),
    createParamsPromise({ username: 'proxy', invoiceId: 'invoice-1' })
  )
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  mocks.authenticate.mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: 'USER',
    method: 'jwt'
  })
  vi.mocked(prismaMock.user.findUnique).mockResolvedValue({
    id: 'user-1'
  } as never)
  vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
    userId: 'user-1'
  } as never)
  mocks.resolvePublicEndpoint.mockResolvedValue({
    host: 'wallet.example.com',
    url: 'https://wallet.example.com'
  })
})

describe('POST proxy forwarding recovery', () => {
  it('releases a blocked payment and reconciles it immediately', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique)
      .mockResolvedValueOnce(payment() as never)
      .mockResolvedValueOnce({
        id: 'proxy-1',
        status: 'COMPLETED',
        destination: 'alice@example.com',
        lastError: null
      } as never)
    vi.mocked(prismaMock.proxyPayment.updateMany).mockResolvedValue({
      count: 1
    })
    mocks.reconcileProxyPayments.mockResolvedValue({
      claimed: 1,
      completed: 1,
      failed: 0
    })

    const response = await request({ action: 'retry' })
    const body = (await assertResponse(response, 200)) as any

    expect(body.payment.status).toBe('COMPLETED')
    expect(prismaMock.proxyPayment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'proxy-1', status: 'BLOCKED' }),
        data: expect.objectContaining({
          status: 'READY_TO_FORWARD',
          lastError: null
        })
      })
    )
    expect(mocks.reconcileProxyPayments).toHaveBeenCalledWith({
      ids: ['proxy-1'],
      limit: 1
    })
  })

  it('changes only the failed settlement destination and retires its rejected invoice', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({ attempts: [rejected] }) as never
    )
    mocks.fetchDestinationMetadata.mockResolvedValue(newDestination)
    lockedState({ status: 'BLOCKED', leaseExpiresAt: null }, [rejected])

    const response = await request({
      action: 'change_destination',
      destination: 'Bob@New.Example.org'
    })
    const body = (await assertResponse(response, 200)) as any

    expect(body.payment).toMatchObject({
      status: 'BLOCKED',
      destination: 'bob@new.example.org'
    })
    expect(prismaMock.proxyForwardAttempt.update).toHaveBeenCalledWith({
      where: { id: 'attempt-1' },
      data: expect.objectContaining({
        errorCode: 'destination_changed',
        errorMessage: 'Superseded by bob@new.example.org'
      })
    })
    expect(prismaMock.proxyPayment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'proxy-1' },
        data: expect.objectContaining({ destination: 'bob@new.example.org' })
      })
    )
    expect(mocks.reconcileProxyPayments).not.toHaveBeenCalled()
  })

  // The wallet may stop saying the payment failed once its invoice expires, so
  // what is known about it has to survive the new destination.
  it.each([
    ['stored', { unpaidProof: 'CONFIRMED_FAILED' }, 'CONFIRMED_FAILED'],
    [
      'only in its code',
      { errorCode: 'INSUFFICIENT_BALANCE', unpaidProof: null },
      'REJECTED_BEFORE_SENDING'
    ]
  ])(
    'keeps the proof of an attempt, %s, when the destination changes',
    async (_case, evidence, unpaidProof) => {
      const proven = { ...rejected, ...evidence }
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [proven] }) as never
      )
      mocks.fetchDestinationMetadata.mockResolvedValue(newDestination)
      lockedState({ status: 'BLOCKED', leaseExpiresAt: null }, [proven])

      await assertResponse(await changeDestination(), 200)

      expect(prismaMock.proxyForwardAttempt.update).toHaveBeenCalledWith({
        where: { id: 'attempt-1' },
        data: expect.objectContaining({
          errorCode: 'destination_changed',
          unpaidProof
        })
      })
      expect(
        vi.mocked(prismaMock.proxyForwardAttempt.findMany).mock.calls[0][0]
          ?.select
      ).toMatchObject({ errorCode: true, unpaidProof: true })
    }
  )

  describe('destination change against a running reconciler', () => {
    const live = () => new Date(Date.now() + 60_000)
    const expired = () => new Date(Date.now() - 60_000)

    beforeEach(() => {
      vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
        payment({ attempts: [rejected] }) as never
      )
      mocks.fetchDestinationMetadata.mockResolvedValue(newDestination)
    })

    it('refuses while a worker holds the lease and writes nothing', async () => {
      // The owner's read saw no lease: the worker claimed the payment while
      // the new destination was being resolved.
      lockedState({ status: 'BLOCKED', leaseExpiresAt: live() }, [rejected])

      await expectRefusal(
        await changeDestination(),
        409,
        'Forwarding is being retried'
      )
      expect(prismaMock.proxyPayment.updateMany).not.toHaveBeenCalled()
      // The owner is not told the destination changed.
      expect(mocks.emit).not.toHaveBeenCalled()
    })

    it('locks the payment row before it reads the lease', async () => {
      lockedState({ status: 'BLOCKED', leaseExpiresAt: null }, [rejected])

      await assertResponse(await changeDestination(), 200)

      // The sign-in lookup is a raw query too: pick the lock by what it reads.
      const raw = vi.mocked(prismaMock.$queryRaw).mock
      const lock = raw.calls.findIndex(([sql]) =>
        /FROM "ProxyPayment"[\s\S]*FOR UPDATE/.test(
          (sql as unknown as string[]).join('?')
        )
      )
      expect(lock).toBeGreaterThanOrEqual(0)
      expect(raw.calls[lock][1]).toBe('proxy-1')
      const order = (fn: unknown) =>
        vi.mocked(fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
      expect(raw.invocationCallOrder[lock]).toBeLessThan(
        order(prismaMock.proxyForwardAttempt.findMany)
      )
      expect(order(prismaMock.proxyForwardAttempt.findMany)).toBeLessThan(
        order(prismaMock.proxyPayment.update)
      )
    })

    it('proceeds past an expired lease without touching it', async () => {
      lockedState({ status: 'BLOCKED', leaseExpiresAt: expired() })

      await assertResponse(await changeDestination(), 200)

      const { data } = vi.mocked(prismaMock.proxyPayment.update).mock
        .calls[0][0] as { data: Record<string, unknown> }
      expect(data.destination).toBe('bob@new.example.org')
      expect(data).not.toHaveProperty('leaseOwner')
      expect(data).not.toHaveProperty('leaseExpiresAt')
      // No rejected attempt is left under the lock, so none is retired.
      expect(prismaMock.proxyForwardAttempt.update).not.toHaveBeenCalled()
    })

    it.each(['FORWARDING', 'COMPLETED'])(
      'says a payment that became %s is no longer blocked',
      async status => {
        lockedState({ status, leaseExpiresAt: null }, [rejected])

        await expectRefusal(
          await changeDestination(),
          409,
          'Only blocked forwarding can be recovered'
        )
      }
    )

    it('answers 404 when the payment is gone', async () => {
      lockedState(null, [rejected])

      await expectRefusal(
        await changeDestination(),
        404,
        'Proxy payment not found'
      )
    })

    it.each([
      ['PENDING', 'The previous outgoing payment must be resolved'],
      ['UNKNOWN', 'The previous outgoing payment must be resolved'],
      ['SUCCEEDED', 'This payment has already been forwarded']
    ])(
      'refuses when a worker left a %s attempt since the first read',
      async (status, reason) => {
        lockedState({ status: 'BLOCKED', leaseExpiresAt: null }, [
          { id: 'attempt-2', attemptNo: 2, status, resolvedAt: null },
          rejected
        ])

        await expectRefusal(await changeDestination(), 409, reason)
      }
    )

    it('retires the rejected attempt it finds under the lock', async () => {
      lockedState({ status: 'BLOCKED', leaseExpiresAt: null }, [
        { ...rejected, id: 'attempt-2', attemptNo: 2 },
        rejected
      ])

      await assertResponse(await changeDestination(), 200)

      expect(prismaMock.proxyForwardAttempt.update).toHaveBeenCalledTimes(1)
      expect(prismaMock.proxyForwardAttempt.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'attempt-2' } })
      )
    })
  })

  it('refuses a destination change while an outgoing payment is ambiguous', async () => {
    vi.mocked(prismaMock.proxyPayment.findUnique).mockResolvedValue(
      payment({
        attempts: [
          {
            id: 'attempt-1',
            attemptNo: 1,
            status: 'UNKNOWN',
            resolvedAt: null
          }
        ]
      }) as never
    )

    const response = await request({
      action: 'change_destination',
      destination: 'bob@new.example.org'
    })

    expect(response.status).toBe(409)
    expect(mocks.fetchDestinationMetadata).not.toHaveBeenCalled()
    expect(prismaMock.proxyPayment.update).not.toHaveBeenCalled()
  })

  it("does not expose another owner's payment", async () => {
    vi.mocked(prismaMock.lightningAddress.findUnique).mockResolvedValue({
      userId: 'user-2'
    } as never)

    const response = await request({ action: 'retry' })

    expect(response.status).toBe(404)
    expect(prismaMock.proxyPayment.findUnique).not.toHaveBeenCalled()
    expect(mocks.reconcileProxyPayments).not.toHaveBeenCalled()
  })
})
