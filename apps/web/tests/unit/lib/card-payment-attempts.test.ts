import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CardPaymentAttempt } from '@/lib/generated/prisma'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  claimCardPaymentAttempt,
  claimCardTap,
  createCardPaymentRequestId,
  type ClaimCardPaymentAttemptInput
} from '@/lib/card-payments/attempts'

const input: ClaimCardPaymentAttemptInput = {
  cardId: 'card-1',
  ntag424Cid: '01020304050607',
  counter: 9,
  walletId: 'wallet-1',
  paymentHash: 'ab'.repeat(32),
  bolt11: 'lnbc1invoice',
  amountMsats: 21_000,
  transport: 'DIRECT'
}

function attempt(
  overrides: Partial<CardPaymentAttempt> = {}
): CardPaymentAttempt {
  return {
    id: 'attempt-1',
    requestId: createCardPaymentRequestId(input.walletId, input.paymentHash),
    cardId: input.cardId,
    counter: input.counter,
    walletId: input.walletId,
    paymentHash: input.paymentHash,
    bolt11: input.bolt11,
    amountMsats: BigInt(input.amountMsats),
    transport: input.transport,
    status: 'PENDING',
    preimage: null,
    feesPaidMsats: null,
    errorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
    ...overrides
  }
}

beforeEach(() => {
  resetPrismaMock()
})

describe('atomic card payment attempt claim', () => {
  it('returns the row created by the counter-claim CTE', async () => {
    const created = attempt()
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([created] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'CREATED',
      attempt: created
    })
    expect(prismaMock.cardPaymentAttempt.findMany).not.toHaveBeenCalled()
  })

  it('reattaches an exact callback retry without advancing anything again', async () => {
    const existing = attempt()
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([
      existing
    ] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'EXISTING',
      attempt: existing
    })
  })

  it('rejects the same counter carrying a different invoice as a replay', async () => {
    const existing = attempt({ bolt11: 'lnbc1different' })
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([
      existing
    ] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'REPLAY',
      attempt: existing
    })
  })

  it('treats a different amount on the same counter as a replay', async () => {
    const existing = attempt({ amountMsats: BigInt(1) })
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([
      existing
    ] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'REPLAY',
      attempt: existing
    })
  })

  it('accepts an amount above the old 32-bit integer ceiling', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      ntag424: { ctr: 12 }
    } as never)

    await expect(
      claimCardPaymentAttempt({ ...input, amountMsats: 3_000_000_000 })
    ).resolves.toEqual({
      outcome: 'STALE_COUNTER',
      storedCounter: 12
    })
  })

  it('rejects an amount that is not a positive safe integer', async () => {
    await expect(
      claimCardPaymentAttempt({ ...input, amountMsats: 0 })
    ).rejects.toThrow('amountMsats must be a positive safe integer')
    await expect(
      claimCardPaymentAttempt({ ...input, amountMsats: -1 })
    ).rejects.toThrow('amountMsats must be a positive safe integer')
    await expect(
      claimCardPaymentAttempt({
        ...input,
        amountMsats: Number.MAX_SAFE_INTEGER + 1
      })
    ).rejects.toThrow('amountMsats must be a positive safe integer')
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it('keeps a newer tap unconsumed while an earlier payment is unresolved', async () => {
    const otherHash = 'cd'.repeat(32)
    const unresolved = attempt({
      counter: 8,
      paymentHash: otherHash,
      requestId: createCardPaymentRequestId(input.walletId, otherHash)
    })
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([
      unresolved
    ] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'BUSY',
      attempt: unresolved
    })
  })

  it('says nothing was claimed when neither the counter nor a payment explains it', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      ntag424: { ctr: input.counter - 1 }
    } as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'NOT_CLAIMED'
    })
  })

  it('refuses an invoice that the wallet is already paying for another card', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    const elsewhere = attempt({
      cardId: 'card-2',
      requestId: 'claimed-before-this-id-existed',
      status: 'SUCCEEDED'
    })
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([
      elsewhere
    ] as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'CONFLICT',
      attempt: elsewhere
    })
  })

  it('says when the card does not carry the chip that was read', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue(null)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'CARD_NOT_FOUND'
    })
  })

  it('classifies a lower or equal counter as stale when there is no matching attempt', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([] as never)
    vi.mocked(prismaMock.cardPaymentAttempt.findMany).mockResolvedValue([])
    vi.mocked(prismaMock.card.findFirst).mockResolvedValue({
      ntag424: { ctr: 12 }
    } as never)

    await expect(claimCardPaymentAttempt(input)).resolves.toEqual({
      outcome: 'STALE_COUNTER',
      storedCounter: 12
    })
  })
})

describe('what a claim refuses before it reaches the database', () => {
  it.each([
    ['no card', { cardId: '' }],
    ['no chip', { ntag424Cid: '' }],
    ['no invoice', { bolt11: '' }],
    ['a negative counter', { counter: -1 }],
    ['a counter over 24 bits', { counter: 0x1000000 }],
    ['a counter that is not whole', { counter: 1.5 }]
  ])('%s', async (_, wrong) => {
    await expect(
      claimCardPaymentAttempt({ ...input, ...wrong })
    ).rejects.toBeInstanceOf(TypeError)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('createCardPaymentRequestId', () => {
  it('is the same for a payment hash in either case, and changes with the wallet', () => {
    const id = createCardPaymentRequestId('wallet-1', 'ab'.repeat(32))

    expect(createCardPaymentRequestId('wallet-1', 'AB'.repeat(32))).toBe(id)
    expect(createCardPaymentRequestId('wallet-2', 'ab'.repeat(32))).not.toBe(id)
  })

  it.each([
    ['', 'ab'.repeat(32)],
    ['wallet-1', 'ab'.repeat(31)],
    ['wallet-1', 'zz'.repeat(32)]
  ])('refuses wallet "%s" with hash %s', (wallet, hash) => {
    expect(() => createCardPaymentRequestId(wallet, hash)).toThrow(TypeError)
  })
})

describe('claimCardTap', () => {
  it('says whether this tap moved the counter', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValueOnce([
      { id: 'card-1' }
    ] as never)
    await expect(claimCardTap('card-1', input.ntag424Cid, 9)).resolves.toBe(
      true
    )

    // The counter was already there: a replayed tap.
    vi.mocked(prismaMock.$queryRaw).mockResolvedValueOnce([] as never)
    await expect(claimCardTap('card-1', input.ntag424Cid, 9)).resolves.toBe(
      false
    )
  })

  it.each([-1, 0x1000000, 1.5])('refuses the counter %s', async counter => {
    await expect(
      claimCardTap('card-1', input.ntag424Cid, counter)
    ).rejects.toBeInstanceOf(TypeError)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})
