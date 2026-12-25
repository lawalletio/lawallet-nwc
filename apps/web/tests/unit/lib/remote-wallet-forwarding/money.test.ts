import { describe, expect, it } from 'vitest'
import {
  allocateForwardingAmounts,
  calculateForwardingAmounts,
  calculateRoutingReserve,
  largestRemainderShares,
  validateDestinations
} from '@/lib/remote-wallet-forwarding/money'
import { MAX_PROXY_FEE_BPS } from '@/lib/proxy/constants'

// Edges of the forwarding arithmetic. The happy paths live in
// tests/unit/lib/remote-wallet-forwarding-money.test.ts.

const sum = (values: bigint[]) =>
  values.reduce((total, value) => total + value, BigInt(0))

describe('calculateForwardingAmounts', () => {
  it('rounds a sub-msat percentage fee up, never down to zero', () => {
    // 1 msat at 50 bps is 0.005 msat of fee: the service keeps the whole msat.
    expect(calculateForwardingAmounts(BigInt(1), 50, BigInt(0))).toEqual({
      grossAmountMsats: BigInt(1),
      retainedFeeMsats: BigInt(1),
      targetAmountMsats: BigInt(0)
    })
  })

  it('forwards everything when no fee is configured', () => {
    expect(
      calculateForwardingAmounts(BigInt(123_456), 0, BigInt(0))
    ).toMatchObject({
      retainedFeeMsats: BigInt(0),
      targetAmountMsats: BigInt(123_456)
    })
  })

  it('never retains more than the payment, even when the fee exceeds it', () => {
    const amounts = calculateForwardingAmounts(
      BigInt(500),
      MAX_PROXY_FEE_BPS,
      BigInt(10_000)
    )

    expect(amounts.retainedFeeMsats).toBe(BigInt(500))
    expect(amounts.targetAmountMsats).toBe(BigInt(0))
  })

  it('forwards one msat when the fee is one msat short of the payment', () => {
    // 1% of 100_000 is 1_000, plus a 98_999 base fee.
    expect(
      calculateForwardingAmounts(BigInt(100_000), 100, BigInt(98_999))
    ).toMatchObject({
      retainedFeeMsats: BigInt(99_999),
      targetAmountMsats: BigInt(1)
    })
  })

  it('caps the percentage fee at the configured maximum', () => {
    expect(
      calculateForwardingAmounts(BigInt(100_000), MAX_PROXY_FEE_BPS, BigInt(0))
        .retainedFeeMsats
    ).toBe(BigInt(10_000))
    expect(() =>
      calculateForwardingAmounts(
        BigInt(100_000),
        MAX_PROXY_FEE_BPS + 1,
        BigInt(0)
      )
    ).toThrow(`feeBps must be between 0 and ${MAX_PROXY_FEE_BPS}`)
  })

  it.each([
    ['a zero gross amount', BigInt(0), 50, BigInt(0), 'grossAmountMsats'],
    ['a negative gross amount', BigInt(-1), 50, BigInt(0), 'grossAmountMsats'],
    ['a negative fee', BigInt(1_000), -1, BigInt(0), 'feeBps'],
    ['a fractional fee', BigInt(1_000), 0.5, BigInt(0), 'feeBps'],
    ['a negative base fee', BigInt(1_000), 50, BigInt(-1), 'baseFeeMsats']
  ])(
    'refuses %s instead of computing an amount',
    (_label, gross, bps, base, field) => {
      expect(() => calculateForwardingAmounts(gross, bps, base)).toThrow(field)
    }
  )
})

describe('calculateRoutingReserve', () => {
  it.each([
    [1, 1],
    [1_000, 1_000],
    [2_000, 2_000],
    // One msat over the two-sat reserve is still not a whole sat to invoice.
    [2_001, 2_001],
    [2_999, 2_999]
  ])(
    'leaves nothing to invoice for %i msats, which the reserve consumes',
    (requested, reserve) => {
      expect(calculateRoutingReserve(BigInt(requested))).toEqual({
        requestedAmountMsats: BigInt(requested),
        routingReserveMsats: BigInt(reserve),
        invoiceAmountMsats: BigInt(0)
      })
    }
  )

  it('invoices the first whole sat once the amount clears the reserve', () => {
    expect(calculateRoutingReserve(BigInt(3_000))).toEqual({
      requestedAmountMsats: BigInt(3_000),
      routingReserveMsats: BigInt(2_000),
      invoiceAmountMsats: BigInt(1_000)
    })
  })

  it('steps the percentage reserve up a whole sat right after a 100-sat boundary', () => {
    // 1% of 100_000 msats is exactly 1 sat; one msat more rounds up to 2.
    expect(calculateRoutingReserve(BigInt(100_000)).routingReserveMsats).toBe(
      BigInt(2_000)
    )
    expect(calculateRoutingReserve(BigInt(100_001))).toEqual({
      requestedAmountMsats: BigInt(100_001),
      routingReserveMsats: BigInt(3_001),
      invoiceAmountMsats: BigInt(97_000)
    })
  })

  it.each([BigInt(0), BigInt(-1_000)])(
    'refuses a requested amount of %s msats',
    requested => {
      expect(() => calculateRoutingReserve(requested)).toThrow(
        'requestedAmountMsats must be positive'
      )
    }
  )
})

describe('largestRemainderShares', () => {
  it('gives the indivisible msat to the earlier of two equal weights', () => {
    expect(largestRemainderShares(BigInt(1), [BigInt(1), BigInt(1)])).toEqual([
      BigInt(1),
      BigInt(0)
    ])
  })

  it('gives the leftover msat to the largest remainder, not the largest weight', () => {
    // 10 over 3:8 floors to 2 and 7, with remainders 8/11 and 3/11.
    expect(largestRemainderShares(BigInt(10), [BigInt(3), BigInt(8)])).toEqual([
      BigInt(3),
      BigInt(7)
    ])
  })

  it('always hands out exactly the total', () => {
    for (const total of [1, 7, 999, 1_000, 98_499, 123_456_789]) {
      const shares = largestRemainderShares(BigInt(total), [
        BigInt(3_333),
        BigInt(3_333),
        BigInt(3_334)
      ])
      expect(sum(shares)).toBe(BigInt(total))
      expect(shares.every(share => share >= BigInt(0))).toBe(true)
    }
  })

  it('shares out nothing when there is nothing to share', () => {
    expect(largestRemainderShares(BigInt(0), [BigInt(1), BigInt(2)])).toEqual([
      BigInt(0),
      BigInt(0)
    ])
    expect(largestRemainderShares(BigInt(5_000), [])).toEqual([])
  })

  it('refuses to divide money over weights that sum to zero', () => {
    expect(() =>
      largestRemainderShares(BigInt(1_000), [BigInt(0), BigInt(0)])
    ).toThrow('Allocation weights must sum to a positive value')
  })
})

describe('allocateForwardingAmounts', () => {
  const split = [
    { address: 'alice@example.com', allocationBps: 9_999 },
    { address: 'bob@example.com', allocationBps: 1 }
  ]

  it('can leave a tiny share with zero msats without losing any of the total', () => {
    const allocations = allocateForwardingAmounts(BigInt(1_000), split)

    expect(allocations.map(allocation => allocation.amountMsats)).toEqual([
      BigInt(1_000),
      BigInt(0)
    ])
    expect(allocations.map(allocation => allocation.position)).toEqual([0, 1])
  })

  it('allocates zero to every destination for a zero target', () => {
    expect(
      allocateForwardingAmounts(BigInt(0), split).map(
        allocation => allocation.amountMsats
      )
    ).toEqual([BigInt(0), BigInt(0)])
  })

  it('refuses a negative target', () => {
    expect(() => allocateForwardingAmounts(BigInt(-1), split)).toThrow(
      'targetAmountMsats must be nonnegative'
    )
  })
})

describe('validateDestinations', () => {
  it('refuses an empty destination list', () => {
    expect(() => validateDestinations([])).toThrow(
      'At least one destination is required'
    )
  })

  it('refuses a blank address', () => {
    expect(() =>
      validateDestinations([{ address: '   ', allocationBps: 10_000 }])
    ).toThrow('Forwarding destinations must be unique')
  })

  it.each([0, -1, 10_001, 2_500.5])(
    'refuses an allocation of %s bps',
    allocationBps => {
      expect(() =>
        validateDestinations([
          { address: 'alice@example.com', allocationBps },
          { address: 'bob@example.com', allocationBps: 5_000 }
        ])
      ).toThrow('allocationBps must be between 1 and 10000')
    }
  )

  it('refuses allocations that add up to more than the whole payment', () => {
    expect(() =>
      validateDestinations([
        { address: 'alice@example.com', allocationBps: 6_000 },
        { address: 'bob@example.com', allocationBps: 6_000 }
      ])
    ).toThrow('Forwarding allocations must total 10000 bps')
  })
})
