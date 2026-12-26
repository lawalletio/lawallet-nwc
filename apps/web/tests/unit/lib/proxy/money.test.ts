import { describe, expect, it } from 'vitest'
import { MAX_PROXY_FEE_BPS } from '@/lib/proxy/constants'
import {
  calculateProxyAmounts,
  grossRangeForDestination,
  isDestinationInvoiceAmountAcceptable
} from '@/lib/proxy/money'

describe('proxy fee split', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'refuses a gross amount of %d msats',
    gross => {
      expect(() => calculateProxyAmounts(gross, 50)).toThrow(
        'grossAmountMsats must be a positive safe integer'
      )
    }
  )

  it.each([-1, 0.5, MAX_PROXY_FEE_BPS + 1, Number.NaN])(
    'refuses a fee of %d basis points',
    feeBps => {
      expect(() => calculateProxyAmounts(100_000, feeBps)).toThrow(
        `feeBps must be an integer between 0 and ${MAX_PROXY_FEE_BPS}`
      )
      expect(() => grossRangeForDestination(1_000, 2_000, feeBps)).toThrow(
        `feeBps must be an integer between 0 and ${MAX_PROXY_FEE_BPS}`
      )
    }
  )

  it('keeps nothing when the fee is zero and a tenth at the maximum fee', () => {
    expect(calculateProxyAmounts(100_001, 0)).toEqual({
      grossAmountMsats: 100_001,
      serviceFeeMsats: 0,
      destinationAmountMsats: 100_001
    })
    expect(calculateProxyAmounts(100_000, MAX_PROXY_FEE_BPS)).toEqual({
      grossAmountMsats: 100_000,
      serviceFeeMsats: 10_000,
      destinationAmountMsats: 90_000
    })
  })

  it('refuses an amount the rounded-up fee would consume entirely, and forwards the smallest one above it', () => {
    // 0.5% of 1 msat rounds up to the whole millisatoshi.
    expect(() => calculateProxyAmounts(1, 50)).toThrow(
      'Proxy fee leaves no destination amount'
    )
    expect(calculateProxyAmounts(2, 50)).toEqual({
      grossAmountMsats: 2,
      serviceFeeMsats: 1,
      destinationAmountMsats: 1
    })
  })

  it.each([999, 1_001, 100_999, 21_000_000_123, Number.MAX_SAFE_INTEGER])(
    'splits %d msats so that fee plus forward is the whole payment',
    gross => {
      const { serviceFeeMsats, destinationAmountMsats } = calculateProxyAmounts(
        gross,
        50
      )

      expect(BigInt(serviceFeeMsats) + BigInt(destinationAmountMsats)).toBe(
        BigInt(gross)
      )
      // Rounded up to the next msat, never by more than one.
      const scaledFee = BigInt(serviceFeeMsats) * BigInt(10_000)
      const exactScaled = BigInt(gross) * BigInt(50)
      expect(scaledFee >= exactScaled).toBe(true)
      expect(scaledFee - exactScaled < BigInt(10_000)).toBe(true)
    }
  )
})

describe('payer-facing range for a destination', () => {
  it.each([
    ['a zero minimum', 0, 1_000],
    ['a maximum below the minimum', 2_000, 1_999],
    ['a fractional bound', 1_000.5, 2_000],
    ['a maximum at the safe-integer limit', 1_000, Number.MAX_SAFE_INTEGER]
  ])('refuses %s', (_case, min, max) => {
    expect(() => grossRangeForDestination(min, max, 50)).toThrow(
      'Destination amount range is invalid'
    )
  })

  it('refuses a destination maximum whose gross amount cannot be represented exactly', () => {
    expect(() =>
      grossRangeForDestination(
        1_000,
        Number.MAX_SAFE_INTEGER - 1,
        MAX_PROXY_FEE_BPS
      )
    ).toThrow('Gross proxy amount exceeds safe integer range')
  })

  it('advertises the destination range unchanged when no fee is charged', () => {
    expect(grossRangeForDestination(1_000, 2_000, 0)).toEqual({
      minSendable: 1_000,
      maxSendable: 2_000
    })
  })

  it.each([
    [1, 1],
    [1_000, 1_000],
    [1_000, 1_000_000],
    [999, 100_001]
  ])(
    'at the maximum fee, every bound of the range for %d..%d msats lands inside the destination range',
    (min, max) => {
      const { minSendable, maxSendable } = grossRangeForDestination(
        min,
        max,
        MAX_PROXY_FEE_BPS
      )
      const net = (gross: number) =>
        calculateProxyAmounts(gross, MAX_PROXY_FEE_BPS).destinationAmountMsats

      expect(net(minSendable)).toBeGreaterThanOrEqual(min)
      expect(net(maxSendable)).toBeLessThanOrEqual(max)
      // One msat outside either bound is no longer deliverable.
      expect(net(maxSendable + 1)).toBeGreaterThan(max)
      if (minSendable > 2) expect(net(minSendable - 1)).toBeLessThan(min)
    }
  )
})

describe('destination invoice amount check', () => {
  it.each([
    ['a zero-amount invoice', 99_500, 0],
    ['a negative invoice amount', 99_500, -1],
    ['a fractional invoice amount', 99_500, 99_499.5],
    ['an invoice amount beyond exact integers', 99_500, 2 ** 53],
    ['a requested amount that is not a number', Number.NaN, 99_500]
  ])('rejects %s', (_case, requested, invoiced) => {
    expect(isDestinationInvoiceAmountAcceptable(requested, invoiced)).toBe(
      false
    )
  })

  it('compares database bigints against numbers at the boundary', () => {
    // A tenth of the request: 9,950 msats.
    expect(isDestinationInvoiceAmountAcceptable(BigInt(99_500), 89_550)).toBe(
      true
    )
    expect(isDestinationInvoiceAmountAcceptable(99_500, BigInt(89_549))).toBe(
      false
    )
    expect(isDestinationInvoiceAmountAcceptable(BigInt(99_500), 99_501)).toBe(
      false
    )
  })
})
