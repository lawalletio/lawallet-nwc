import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

// GET /api/remote-wallets/[id]/forwarding-receipts/[receiptId] with the real
// ownership rules of `loadViewableRemoteWallet`: the wallet owner and an admin
// holding REMOTE_WALLETS_READ see the receipt, everyone else sees a 404 and
// nothing of it.

const { authenticate, authHasPermission, resolveAccountId } = vi.hoisted(
  () => ({
    authenticate: vi.fn(),
    authHasPermission: vi.fn(),
    resolveAccountId: vi.fn()
  })
)

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate, authHasPermission }))
vi.mock('@/lib/auth/account', () => ({ resolveAccountId }))
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))

import { GET } from '@/app/api/remote-wallets/[id]/forwarding-receipts/[receiptId]/route'
import { AuthenticationError } from '@/types/server/errors'

const at = new Date('2026-08-03T12:00:00.000Z')
const SOURCE_HASH = 'aa'.repeat(32)

function receiptRow() {
  return {
    id: 'receipt-1',
    actionId: 'action-1',
    revisionId: 'revision-1',
    walletId: 'wallet-1',
    userId: 'owner-1',
    eventKey: 'event-1',
    sourcePaymentHash: SOURCE_HASH,
    sourceInvoice: 'lnbc1source',
    grossAmountMsats: BigInt(100_000),
    retainedFeeMsats: BigInt(1_500),
    targetAmountMsats: BigInt(98_500),
    forwardedAmountMsats: BigInt(0),
    routingFeeMsats: BigInt(0),
    routingReserveMsats: BigInt(2_500),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    shortfallMsats: BigInt(0),
    configRevision: 1,
    status: 'FORWARDING',
    recovered: false,
    sourceSettledAt: at,
    lastError: null,
    nextRetryAt: at,
    leaseOwner: 'worker-1',
    leaseExpiresAt: at,
    completedAt: null,
    createdAt: at,
    updatedAt: at,
    revision: {
      feeBps: 50,
      baseFeeMsats: BigInt(1_000),
      destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
    },
    legs: [
      {
        id: 'leg-1',
        receiptId: 'receipt-1',
        position: 0,
        destination: 'alice@example.com',
        allocationBps: 10_000,
        requestedAmountMsats: BigInt(98_500),
        forwardedAmountMsats: null,
        routingFeeMsats: null,
        routingReserveMsats: BigInt(2_500),
        unusedRoutingReserveMsats: BigInt(0),
        routingFeeOverageMsats: BigInt(0),
        destinationShortfallMsats: BigInt(0),
        status: 'UNKNOWN',
        retryCount: 0,
        nextRetryAt: at,
        lastError: 'Forwarding outcome is still unknown',
        createdAt: at,
        completedAt: null,
        batchAnchorId: 'leg-1',
        batchAnchor: null,
        attempts: [
          {
            id: 'attempt-1',
            legId: 'leg-1',
            attemptNo: 1,
            bolt11: 'lnbc1destination',
            paymentHash: 'bb'.repeat(32),
            amountMsats: BigInt(96_000),
            requestId: 'request-1',
            status: 'UNKNOWN',
            preimage: null,
            routingFeeMsats: null,
            routingReserveMsats: BigInt(2_500),
            errorCode: 'transport_unknown',
            errorMessage: 'Listener payment request outcome is unknown',
            expiresAt: at,
            createdAt: at,
            resolvedAt: null
          }
        ]
      }
    ]
  }
}

function get(params = { id: 'wallet-1', receiptId: 'receipt-1' }) {
  return GET(
    createNextRequest(
      `/api/remote-wallets/${params.id}/forwarding-receipts/${params.receiptId}`
    ),
    createParamsPromise(params)
  )
}

/** The only receipt in the table; found only by a `where` it satisfies. */
function stored(overrides: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { ...receiptRow(), ...overrides }
  vi.mocked(prismaMock.remoteWalletForwardReceipt.findFirst).mockImplementation(
    (async (args: { where: Record<string, unknown> }) =>
      Object.entries(args.where).every(([key, value]) => row[key] === value)
        ? row
        : null) as never
  )
}

async function expectRefusal(response: Response, status: number) {
  expect(response.status).toBe(status)
  const text = await response.text()
  expect(text).not.toContain(SOURCE_HASH)
  expect(text).not.toContain('lnbc1')
}

/** A refusal that never read the receipt and leaks none of it. */
async function expectNoReceipt(response: Response, status: number) {
  await expectRefusal(response, status)
  expect(prismaMock.remoteWalletForwardReceipt.findFirst).not.toHaveBeenCalled()
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  authenticate.mockResolvedValue({ pubkey: 'a'.repeat(64), role: 'USER' })
  authHasPermission.mockReturnValue(false)
  resolveAccountId.mockResolvedValue('owner-1')
  vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
    id: 'wallet-1',
    userId: 'owner-1'
  } as never)
  stored()
  vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([])
})

describe('GET /api/remote-wallets/[id]/forwarding-receipts/[receiptId]', () => {
  it('returns the owner their receipt with its legs, attempts and payer comment, and no internal columns', async () => {
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      { paymentHash: SOURCE_HASH, metadata: { comment: 'gracias' } }
    ] as never)

    const response = await get()

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      id: 'receipt-1',
      walletId: 'wallet-1',
      sourcePaymentHash: SOURCE_HASH,
      comment: 'gracias',
      grossAmountMsats: 100_000,
      retainedFeeMsats: 1_500,
      targetAmountMsats: 98_500,
      forwardedAmountMsats: 0,
      status: 'FORWARDING',
      sourceSettledAt: at.toISOString(),
      completedAt: null,
      revision: {
        feeBps: 50,
        baseFeeSats: 1,
        destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
      },
      legs: [
        {
          id: 'leg-1',
          destination: 'alice@example.com',
          requestedAmountMsats: 98_500,
          forwardedAmountMsats: null,
          status: 'UNKNOWN',
          lastError: 'Forwarding outcome is still unknown',
          attempts: [
            {
              id: 'attempt-1',
              attemptNo: 1,
              amountMsats: 96_000,
              status: 'UNKNOWN',
              errorCode: 'transport_unknown',
              preimage: null,
              resolvedAt: null
            }
          ]
        }
      ]
    })
    for (const internal of [
      'userId',
      'actionId',
      'leaseOwner',
      'leaseExpiresAt'
    ]) {
      expect(body).not.toHaveProperty(internal)
    }
  })

  it.each([
    ['the payment did not come through one of our invoices', []],
    ['the comment lookup fails', new Error('connection reset')]
  ])(
    'still returns the receipt, without a comment, when %s',
    async (_label, invoices) => {
      if (invoices instanceof Error) {
        vi.mocked(prismaMock.invoice.findMany).mockRejectedValue(invoices)
      }

      const response = await get()

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        id: 'receipt-1',
        comment: null
      })
    }
  )

  it("lets an admin holding the read permission see the wallet owner's receipt", async () => {
    resolveAccountId.mockResolvedValue('admin-1')
    authHasPermission.mockReturnValue(true)

    const response = await get()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ id: 'receipt-1' })
  })

  it('answers 401 to an unauthenticated caller', async () => {
    authenticate.mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    await expectNoReceipt(await get(), 401)
  })

  it.each([
    ['another user', { accountId: 'user-2', auth: {} }],
    ['a caller with no account', { accountId: null, auth: {} }],
    [
      "the owner's paired device without the read scope",
      { accountId: 'owner-1', auth: { deviceToken: true, scopes: [] } }
    ]
  ])('answers 404, never the receipt, to %s', async (_label, caller) => {
    authenticate.mockResolvedValue({
      pubkey: 'c'.repeat(64),
      role: 'USER',
      ...caller.auth
    })
    resolveAccountId.mockResolvedValue(caller.accountId)

    await expectNoReceipt(await get(), 404)
  })

  it('answers 404 for a wallet that does not exist, even to an admin', async () => {
    authHasPermission.mockReturnValue(true)
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(null)

    await expectNoReceipt(await get(), 404)
  })

  it.each([
    ['of another wallet', { walletId: 'wallet-2' }],
    ['captured for another owner of this wallet', { userId: 'user-2' }],
    ['with another id', { id: 'receipt-2' }]
  ])(
    'answers 404, never the receipt, for one %s, even to an admin',
    async (_label, columns) => {
      authHasPermission.mockReturnValue(true)
      stored(columns)

      await expectRefusal(await get(), 404)
    }
  )

  it('answers 400 to an empty receipt id', async () => {
    await expectNoReceipt(await get({ id: 'wallet-1', receiptId: '' }), 400)
  })
})
