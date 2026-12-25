import { describe, expect, it } from 'vitest'
import {
  forwardReceiptToDto,
  type ForwardReceiptRow
} from '@/lib/remote-wallet-forwarding/dto'

// Legacy-reason reconstruction and the shared batch attempt are covered in
// tests/unit/lib/remote-wallet-forwarding-dto.test.ts.

const at = new Date('2026-08-04T00:00:00.000Z')
const later = new Date('2026-08-04T00:05:00.000Z')
const TOO_SMALL =
  'Pending amount is too small to forward. It will be retried when more funds arrive.'

type Leg = ForwardReceiptRow['legs'][number]
type Attempt = NonNullable<Leg['attempts']>[number]

function attempt(overrides: Partial<Attempt> = {}): Attempt {
  return {
    id: 'attempt-1',
    attemptNo: 1,
    bolt11: 'lnbc1destination',
    paymentHash: 'bb'.repeat(32),
    amountMsats: BigInt(96_000),
    requestId: 'request-1',
    status: 'PENDING',
    preimage: null,
    routingFeeMsats: null,
    routingReserveMsats: BigInt(2_500),
    errorCode: null,
    errorMessage: null,
    expiresAt: later,
    createdAt: at,
    resolvedAt: null,
    ...overrides
  }
}

function leg(overrides: Partial<Leg> = {}): Leg {
  return {
    id: 'leg-1',
    position: 0,
    destination: 'alice@example.com',
    allocationBps: 10_000,
    requestedAmountMsats: BigInt(98_500),
    forwardedAmountMsats: null,
    routingFeeMsats: null,
    routingReserveMsats: BigInt(0),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    destinationShortfallMsats: BigInt(0),
    status: 'READY',
    retryCount: 0,
    nextRetryAt: at,
    lastError: null,
    createdAt: at,
    completedAt: null,
    ...overrides
  }
}

function receipt(
  overrides: Partial<ForwardReceiptRow> = {}
): ForwardReceiptRow {
  return {
    id: 'receipt-1',
    walletId: 'wallet-1',
    eventKey: 'event-1',
    sourcePaymentHash: 'aa'.repeat(32),
    sourceInvoice: null,
    grossAmountMsats: BigInt(100_000),
    retainedFeeMsats: BigInt(1_500),
    targetAmountMsats: BigInt(98_500),
    forwardedAmountMsats: BigInt(0),
    routingFeeMsats: BigInt(0),
    routingReserveMsats: BigInt(0),
    unusedRoutingReserveMsats: BigInt(0),
    routingFeeOverageMsats: BigInt(0),
    shortfallMsats: BigInt(0),
    configRevision: 2,
    status: 'BLOCKED',
    recovered: false,
    sourceSettledAt: at,
    lastError: null,
    nextRetryAt: at,
    completedAt: null,
    createdAt: at,
    updatedAt: at,
    legs: [],
    ...overrides
  }
}

describe('forwardReceiptToDto', () => {
  it('serialises a completed forward with every amount as a plain number', () => {
    const dto = forwardReceiptToDto(
      receipt({
        status: 'COMPLETED',
        sourceInvoice: 'lnbc1source',
        forwardedAmountMsats: BigInt(96_000),
        routingFeeMsats: BigInt(25),
        routingReserveMsats: BigInt(2_500),
        unusedRoutingReserveMsats: BigInt(2_475),
        recovered: true,
        completedAt: later,
        updatedAt: later,
        revision: {
          feeBps: 50,
          baseFeeMsats: BigInt(1_000),
          destinations: [
            { address: 'alice@example.com', allocationBps: 10_000 }
          ]
        },
        legs: [
          leg({
            status: 'SUCCEEDED',
            forwardedAmountMsats: BigInt(96_000),
            routingFeeMsats: BigInt(25),
            routingReserveMsats: BigInt(2_500),
            unusedRoutingReserveMsats: BigInt(2_475),
            completedAt: later,
            attempts: [
              attempt({
                status: 'SUCCEEDED',
                preimage: '33'.repeat(32),
                routingFeeMsats: BigInt(25),
                resolvedAt: later
              })
            ]
          })
        ]
      }),
      'gracias'
    )

    expect(dto).toEqual({
      id: 'receipt-1',
      walletId: 'wallet-1',
      eventKey: 'event-1',
      sourcePaymentHash: 'aa'.repeat(32),
      comment: 'gracias',
      sourceInvoice: 'lnbc1source',
      grossAmountMsats: 100_000,
      retainedFeeMsats: 1_500,
      targetAmountMsats: 98_500,
      forwardedAmountMsats: 96_000,
      routingFeeMsats: 25,
      routingReserveMsats: 2_500,
      unusedRoutingReserveMsats: 2_475,
      routingFeeOverageMsats: 0,
      shortfallMsats: 0,
      configRevision: 2,
      status: 'COMPLETED',
      recovered: true,
      sourceSettledAt: at.toISOString(),
      lastError: null,
      nextRetryAt: at.toISOString(),
      completedAt: later.toISOString(),
      createdAt: at.toISOString(),
      updatedAt: later.toISOString(),
      revision: {
        feeBps: 50,
        baseFeeSats: 1,
        destinations: [{ address: 'alice@example.com', allocationBps: 10_000 }]
      },
      legs: [
        {
          id: 'leg-1',
          position: 0,
          destination: 'alice@example.com',
          allocationBps: 10_000,
          requestedAmountMsats: 98_500,
          forwardedAmountMsats: 96_000,
          routingFeeMsats: 25,
          routingReserveMsats: 2_500,
          unusedRoutingReserveMsats: 2_475,
          routingFeeOverageMsats: 0,
          destinationShortfallMsats: 0,
          status: 'SUCCEEDED',
          retryCount: 0,
          nextRetryAt: at.toISOString(),
          lastError: null,
          createdAt: at.toISOString(),
          completedAt: later.toISOString(),
          batchAnchorId: null,
          attempts: [
            {
              id: 'attempt-1',
              attemptNo: 1,
              bolt11: 'lnbc1destination',
              paymentHash: 'bb'.repeat(32),
              amountMsats: 96_000,
              requestId: 'request-1',
              status: 'SUCCEEDED',
              preimage: '33'.repeat(32),
              routingFeeMsats: 25,
              routingReserveMsats: 2_500,
              errorCode: null,
              errorMessage: null,
              expiresAt: later.toISOString(),
              createdAt: at.toISOString(),
              resolvedAt: later.toISOString()
            }
          ]
        }
      ]
    })
  })

  it('reports an unpaid leg as not forwarded rather than as zero msats', () => {
    const dto = forwardReceiptToDto(
      receipt({ status: 'FORWARDING', legs: [leg({ attempts: [attempt()] })] })
    )

    expect(dto.legs[0].forwardedAmountMsats).toBeNull()
    expect(dto.legs[0].routingFeeMsats).toBeNull()
    expect(dto.legs[0].attempts?.[0]).toMatchObject({
      status: 'PENDING',
      routingFeeMsats: null,
      resolvedAt: null
    })
    expect(dto.comment).toBeNull()
    expect(dto.revision).toBeUndefined()
  })

  it("shows a leg's own attempts in preference to its batch anchor's", () => {
    const dto = forwardReceiptToDto(
      receipt({
        legs: [
          leg({
            batchAnchorId: 'leg-1',
            attempts: [attempt({ id: 'own' })],
            batchAnchor: { attempts: [attempt({ id: 'anchor' })] }
          })
        ]
      })
    )

    expect(dto.legs[0].attempts?.map(row => row.id)).toEqual(['own'])
  })

  it('lists no attempts for a leg that has never been paid from', () => {
    const dto = forwardReceiptToDto(
      receipt({ legs: [leg({ attempts: [], batchAnchor: null })] })
    )

    expect(dto.legs[0].attempts).toBeUndefined()
  })

  it('does not blame the amount for a blocked receipt that still has a live leg', () => {
    const dto = forwardReceiptToDto(
      receipt({ legs: [leg({ status: 'REJECTED' })] })
    )

    expect(dto.lastError).toBeNull()
  })

  it('explains a blocked receipt whose legs were all superseded as too small', () => {
    const dto = forwardReceiptToDto(
      receipt({ legs: [leg({ status: 'SUPERSEDED' })] })
    )

    expect(dto.lastError).toBe(TOO_SMALL)
  })

  it.each([
    ['is blocked with nothing to forward', { targetAmountMsats: BigInt(0) }],
    ['is not blocked', { status: 'RECEIVED' }]
  ])('gives no reason for a receipt without legs that %s', (_label, row) => {
    expect(forwardReceiptToDto(receipt(row)).lastError).toBeNull()
  })
})
