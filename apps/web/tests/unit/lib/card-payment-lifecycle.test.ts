import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import {
  markCardPaymentUnknown,
  rejectCardPaymentAttempt,
  succeedCardPaymentAttempt
} from '@/lib/card-payments/lifecycle'

const paymentHash =
  '02d449a31fbb267c8f352e9968a79e3e5fc95c1bbeaa502fd6454ebde5a4bedc'

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockResolvedValue({
    count: 1
  })
})

describe('card payment lifecycle transport guards', () => {
  it('cannot move a durable DIRECT hand-off back to LISTENER while marking unknown', async () => {
    await markCardPaymentUnknown('attempt-1', 'LISTENER_PENDING', 'LISTENER')

    expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'attempt-1',
          transport: 'LISTENER'
        })
      })
    )
  })

  it('applies the same compare-and-set guard to terminal rejection', async () => {
    await rejectCardPaymentAttempt('attempt-1', 'WALLET_REJECTED', 'LISTENER')

    expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ transport: 'LISTENER' })
      })
    )
  })

  it('persists success only on the transport that produced the preimage', async () => {
    await succeedCardPaymentAttempt(
      { id: 'attempt-1', paymentHash },
      {
        preimage: '11'.repeat(32),
        feesPaidSats: 0,
        feesPaidMsats: 0,
        transport: 'DIRECT'
      },
      'LISTENER'
    )

    expect(prismaMock.cardPaymentAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ transport: 'DIRECT' }),
        data: expect.objectContaining({
          status: 'SUCCEEDED',
          transport: 'DIRECT'
        })
      })
    )
  })
})

describe('proof of payment on an attempt that is no longer unresolved', () => {
  const settle = () =>
    succeedCardPaymentAttempt(
      { id: 'attempt-1', paymentHash },
      { preimage: '11'.repeat(32), feesPaidSats: 0, feesPaidMsats: 0 },
      'LISTENER'
    )

  it('settles a REJECTED attempt, keeps its error code and says so', async () => {
    vi.mocked(prismaMock.cardPaymentAttempt.updateMany)
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })

    expect(await settle()).toBe('after_rejection')

    const [unresolved, rejected] = vi.mocked(
      prismaMock.cardPaymentAttempt.updateMany
    ).mock.calls
    expect(unresolved[0].data).toMatchObject({ errorCode: null })
    expect(rejected[0].where).toEqual({
      id: 'attempt-1',
      transport: 'LISTENER',
      status: 'REJECTED'
    })
    expect(rejected[0].data).toMatchObject({
      status: 'SUCCEEDED',
      preimage: '11'.repeat(32)
    })
    expect(rejected[0].data).not.toHaveProperty('errorCode')
  })

  it.each([
    [2_147_483_648, 2_147_483_647],
    [1_500.9, 1_500],
    [-1, 0]
  ])('stores a fee of %s msats as %s', async (reported, stored) => {
    await succeedCardPaymentAttempt(
      { id: 'attempt-1', paymentHash },
      { preimage: '11'.repeat(32), feesPaidSats: 0, feesPaidMsats: reported },
      'LISTENER'
    )
    expect(
      vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mock.lastCall?.[0]
        .data
    ).toMatchObject({ status: 'SUCCEEDED', feesPaidMsats: stored })
  })

  it('reports no transition when the attempt had already succeeded', async () => {
    vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockResolvedValue({
      count: 0
    })
    expect(await settle()).toBe(false)
  })

  it('never settles any status on a preimage that does not prove the hash', async () => {
    await expect(
      succeedCardPaymentAttempt(
        { id: 'attempt-1', paymentHash },
        { preimage: '22'.repeat(32), feesPaidSats: 0, feesPaidMsats: 0 },
        'LISTENER'
      )
    ).rejects.toThrow('does not match')
    expect(prismaMock.cardPaymentAttempt.updateMany).not.toHaveBeenCalled()
  })
})
