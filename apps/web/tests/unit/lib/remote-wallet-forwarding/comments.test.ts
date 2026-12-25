import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { commentsByPaymentHash } from '@/lib/remote-wallet-forwarding/comments'
import { logger } from '@/lib/logger'

const HASH_A = 'aa'.repeat(32)
const HASH_B = 'bb'.repeat(32)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('commentsByPaymentHash', () => {
  it('answers with no comments, and no query, when there are no payments', async () => {
    const comments = await commentsByPaymentHash([])

    expect(comments.size).toBe(0)
    expect(prismaMock.invoice.findMany).not.toHaveBeenCalled()
  })

  it('returns the payer comment keyed by lowercase payment hash', async () => {
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      { paymentHash: HASH_A.toUpperCase(), metadata: { comment: ' gracias ' } }
    ] as never)

    const comments = await commentsByPaymentHash([HASH_A.toUpperCase()])

    expect([...comments]).toEqual([[HASH_A, 'gracias']])
  })

  it('leaves out payments whose invoice carries no usable comment', async () => {
    vi.mocked(prismaMock.invoice.findMany).mockResolvedValue([
      { paymentHash: HASH_A, metadata: { comment: '   ' } },
      { paymentHash: HASH_B, metadata: null },
      { paymentHash: 'cc'.repeat(32), metadata: { comment: 42 } }
    ] as never)

    const comments = await commentsByPaymentHash([HASH_A, HASH_B])

    expect(comments.size).toBe(0)
  })

  it('returns no comments instead of failing when the lookup throws', async () => {
    const error = new Error('connection reset')
    vi.mocked(prismaMock.invoice.findMany).mockRejectedValue(error)

    const comments = await commentsByPaymentHash([HASH_A])

    expect(comments.size).toBe(0)
    expect(logger.warn).toHaveBeenCalledWith(
      { err: error },
      'forwarding receipt comments lookup failed'
    )
  })
})
