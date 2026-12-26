import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { signedInvoice } from '@/tests/helpers/bolt11'
import type { CardPaymentAttempt } from '@/lib/generated/prisma'

/**
 * Outcome paths of the BoltCard spend that `card-payment-action.test.ts` does
 * not reach. The attempt lifecycle and the invoice parser are the real ones:
 * the attempt lives in a one-row store behind the Prisma mock, so every test
 * reads the state the row ends up in rather than which helper was called.
 */

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  driverForWallet: vi.fn(),
  driverPay: vi.fn(),
  getInFlight: vi.fn(),
  lookupDirect: vi.fn(),
  resolveListener: vi.fn(),
  prepareListener: vi.fn(),
  readJournal: vi.fn(),
  submitListenerPayment: vi.fn(),
  canSend: vi.fn(),
  activity: vi.fn(),
  emit: vi.fn(),
  reportError: vi.fn(),
  probeBalance: vi.fn(),
  after: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

vi.mock('next/server', async importOriginal => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after
}))

vi.mock('@/lib/card-payments/balance-probe', () => ({
  probeCardBalanceMsats: mocks.probeBalance
}))

vi.mock('@/lib/observability/report', () => ({
  reportError: mocks.reportError
}))

vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  nwcWalletCanSend: mocks.canSend
}))

// The claim is one raw SQL statement (covered against Postgres in
// tests/database/card-payment-attempts.postgres.test.ts); here it only decides
// which branch of the action runs.
vi.mock('@/lib/card-payments/attempts', () => ({
  claimCardPaymentAttempt: mocks.claim
}))

vi.mock('@/lib/wallet/drivers', async () => ({
  // The real error classes: the action classifies outcomes with `instanceof`.
  ...(await vi.importActual<typeof import('@/lib/wallet/drivers/errors')>(
    '@/lib/wallet/drivers/errors'
  )),
  driverForWallet: mocks.driverForWallet,
  getInFlightDirectPayment: mocks.getInFlight,
  lookupDirectNwcPayment: mocks.lookupDirect
}))

vi.mock('@/lib/wallet/drivers/listener-transport', () => ({
  resolveListenerBridge: mocks.resolveListener,
  prepareListenerPaymentFastPath: mocks.prepareListener,
  readListenerJournal: mocks.readJournal,
  listenerNwcPayment: mocks.submitListenerPayment
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: { CARD_PAYMENT: 'card.payment' },
  logActivity: { fireAndForget: mocks.activity }
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: mocks.emit }
}))

import pay, {
  type CardPaymentActionCard
} from '@/app/api/cards/[id]/scan/cb/actions/pay'
import {
  DriverConfigError,
  PaymentOutcomeUnknownError,
  PaymentRejectedError
} from '@/lib/wallet/drivers/errors'

const STILL_RESOLVING = {
  status: 'ERROR',
  reason: 'Payment outcome is still being resolved'
}
const REJECTED = {
  status: 'ERROR',
  reason: 'Payment was rejected'
}

const walletConfig = {
  connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
  mode: 'SEND_RECEIVE'
}

const card: CardPaymentActionCard = {
  id: 'card-1',
  userId: 'user-1',
  ntag424Cid: 'ntag-cid-1',
  remoteWallet: {
    id: 'wallet-1',
    type: 'NWC',
    status: 'ACTIVE',
    config: walletConfig
  },
  user: null
}

const listenerOff = {
  enabled: false,
  url: null,
  secret: null,
  webhookSecret: null,
  requestTimeoutMs: 10_000,
  urlSource: 'none',
  secretSource: 'none',
  enabledSource: 'none'
}
const listenerOn = {
  ...listenerOff,
  enabled: true,
  url: 'http://listener.internal:4100',
  secret: 's'.repeat(32),
  webhookSecret: 'w'.repeat(32),
  urlSource: 'settings',
  secretSource: 'settings',
  enabledSource: 'settings'
}

/** The merchant's invoice for this test, with its real preimage. */
let invoice: ReturnType<typeof signedInvoice>
/** The one CardPaymentAttempt row "in the database". */
let row: CardPaymentAttempt | null

/** Stores the attempt and returns the copy a claim would hand to the action. */
function storeAttempt(
  overrides: Partial<CardPaymentAttempt> = {}
): CardPaymentAttempt {
  row = {
    id: 'attempt-1',
    requestId: 'request-1',
    cardId: card.id,
    counter: 7,
    walletId: 'wallet-1',
    paymentHash: invoice.paymentHash,
    bolt11: invoice.bolt11,
    amountMsats: BigInt(21_000),
    transport: 'DIRECT',
    status: 'PENDING',
    preimage: null,
    feesPaidMsats: null,
    errorCode: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    resolvedAt: null,
    ...overrides
  }
  return { ...row }
}

function tap(pr = invoice.bolt11) {
  const url = new URL('http://localhost/api/cards/card-1/scan/cb')
  url.searchParams.set('pr', pr)
  return pay(new NextRequest(url), card, 7)
}

function paid(transport?: 'DIRECT' | 'LISTENER') {
  return {
    preimage: invoice.preimage,
    feesPaidSats: 0,
    feesPaidMsats: 0,
    ...(transport ? { transport } : {})
  }
}

beforeEach(() => {
  resetPrismaMock()
  for (const mock of Object.values(mocks)) mock.mockReset()
  invoice = signedInvoice({ sats: 21 })
  row = null

  vi.mocked(prismaMock.cardPaymentAttempt.findUnique).mockImplementation(
    (async () => (row ? { ...row } : null)) as never
  )
  // Applies the lifecycle's own guard: a write lands only on the stored row, in
  // a state, on a transport and with an error code the writer asks for.
  vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockImplementation(
    (async ({
      where,
      data
    }: {
      where: {
        id: string
        transport?: string
        status: string | { in: string[] }
        OR?: { errorCode: null | { not: string } }[]
      }
      data: Partial<CardPaymentAttempt>
    }) => {
      if (!row || where.id !== row.id) return { count: 0 }
      const { errorCode, status, transport } = row
      const statuses =
        typeof where.status === 'string' ? [where.status] : where.status.in
      if (
        !statuses.includes(status) ||
        (where.transport && where.transport !== transport) ||
        // As in SQL: `not` alone never matches a NULL column.
        (where.OR &&
          !where.OR.some(({ errorCode: wanted }) =>
            wanted === null
              ? errorCode === null
              : errorCode !== null && errorCode !== wanted.not
          ))
      ) {
        return { count: 0 }
      }
      Object.assign(row, data)
      return { count: 1 }
    }) as never
  )
  vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue({
    id: 'wallet-1',
    type: 'NWC',
    config: walletConfig
  } as never)

  mocks.canSend.mockResolvedValue(true)
  mocks.driverForWallet.mockReturnValue({
    driver: { payInvoice: mocks.driverPay },
    config: walletConfig
  })
  mocks.resolveListener.mockResolvedValue(listenerOff)
  mocks.prepareListener.mockResolvedValue(true)
  mocks.getInFlight.mockReturnValue(null)
  mocks.readJournal.mockResolvedValue('no_record')
  mocks.lookupDirect.mockResolvedValue(null)
  mocks.probeBalance.mockResolvedValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a new card payment whose wallet answer cannot be trusted', () => {
  beforeEach(() => {
    mocks.claim.mockImplementation(async () => ({
      outcome: 'CREATED',
      attempt: storeAttempt()
    }))
  })

  it('does not report a payment as paid when the preimage does not hash to the invoice', async () => {
    mocks.driverPay.mockResolvedValue({
      preimage: 'ff'.repeat(32),
      feesPaidSats: 0
    })

    const response = await tap()

    expect(await response.json()).toEqual(STILL_RESOLVING)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'PREIMAGE_HASH_MISMATCH',
      preimage: null,
      resolvedAt: null
    })
    expect(mocks.activity).not.toHaveBeenCalled()
  })

  it.each([
    { stored: 'SUCCEEDED', body: { status: 'OK' }, retry: null },
    { stored: 'REJECTED', body: REJECTED, retry: null },
    { stored: 'gone', body: STILL_RESOLVING, retry: '1' }
  ] as const)(
    'answers a wallet timeout from the recorded outcome when the attempt is already $stored',
    async ({ stored, body, retry }) => {
      mocks.driverPay.mockImplementation(async () => {
        // Another request (listener webhook, concurrent retry) resolved the
        // attempt while this one was still waiting for the wallet.
        if (stored === 'gone') row = null
        else Object.assign(row!, { status: stored, errorCode: null })
        throw new PaymentOutcomeUnknownError('reply timed out', 'DIRECT')
      })

      const response = await tap()

      expect(await response.json()).toEqual(body)
      expect(response.headers.get('Retry-After')).toBe(retry)
      // The late timeout never overwrites a resolved attempt.
      if (stored !== 'gone') {
        expect(row).toMatchObject({ status: stored, errorCode: null })
      }
      expect(mocks.driverPay).toHaveBeenCalledTimes(1)
    }
  )

  // None of these codes proves that nothing left the wallet.
  it.each(['PAYMENT_FAILED', 'INTERNAL', 'OTHER', undefined])(
    'keeps the attempt open when a payment sent through the listener fails with code %s, and a repeated tap only asks the wallet',
    async code => {
      mocks.resolveListener.mockResolvedValue(listenerOn)
      mocks.claim.mockImplementationOnce(async () => ({
        outcome: 'CREATED',
        attempt: storeAttempt({ transport: 'LISTENER' })
      }))
      mocks.driverPay.mockRejectedValue(
        new PaymentRejectedError('NWC wallet rejected payment', {
          code,
          transport: 'LISTENER'
        })
      )

      const first = await tap()
      // The lookup behind the answer finds nothing.
      await mocks.after.mock.calls[0][0]

      expect(await first.json()).toEqual(STILL_RESOLVING)
      expect(first.headers.get('Retry-After')).toBe('1')
      expect(row).toMatchObject({
        status: 'UNKNOWN',
        errorCode: 'WALLET_ERROR_UNPROVEN',
        transport: 'LISTENER',
        resolvedAt: null
      })

      mocks.claim.mockImplementationOnce(async () => ({
        outcome: 'EXISTING',
        attempt: { ...row }
      }))
      mocks.lookupDirect.mockResolvedValue(paid('DIRECT'))

      expect(await (await tap()).json()).toEqual({ status: 'OK' })
      expect(row).toMatchObject({
        status: 'SUCCEEDED',
        preimage: invoice.preimage,
        transport: 'LISTENER'
      })
      expect(mocks.driverPay).toHaveBeenCalledTimes(1)
      expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
    }
  )

  it('keeps a settled attempt settled when a wallet rejection arrives late', async () => {
    mocks.driverPay.mockImplementation(async () => {
      Object.assign(row!, { status: 'SUCCEEDED', preimage: invoice.preimage })
      throw new PaymentRejectedError('insufficient balance', {
        code: 'INSUFFICIENT_BALANCE',
        transport: 'DIRECT'
      })
    })

    const response = await tap()

    expect(await response.json()).toEqual({ status: 'OK' })
    expect(row).toMatchObject({
      status: 'SUCCEEDED',
      preimage: invoice.preimage,
      errorCode: null
    })
    // No "card payment failed" entry for a payment that went through.
    expect(mocks.activity).not.toHaveBeenCalled()
  })

  it('logs a payment once when another request recorded the same success first', async () => {
    mocks.driverPay.mockImplementation(async () => {
      Object.assign(row!, { status: 'SUCCEEDED', preimage: invoice.preimage })
      return paid('DIRECT')
    })

    const response = await tap()

    expect(await response.json()).toEqual({ status: 'OK' })
    expect(mocks.activity).not.toHaveBeenCalled()
    expect(mocks.emit).not.toHaveBeenCalled()
  })
})

describe('a replayed tap of a payment pinned to the listener', () => {
  beforeEach(() => {
    mocks.resolveListener.mockResolvedValue(listenerOn)
    mocks.claim.mockImplementation(async () => ({
      outcome: 'EXISTING',
      attempt: storeAttempt({ transport: 'LISTENER' })
    }))
  })

  it('releases the attempt when the listener reports the wallet rejected it', async () => {
    mocks.readJournal.mockResolvedValue({
      ok: false,
      status: 'rejected',
      requestId: 'request-1',
      error: {
        code: 'wallet_error',
        message: 'not enough sats',
        walletErrorCode: 'insufficient_balance'
      }
    })

    const response = await tap()

    expect(await response.json()).toEqual(REJECTED)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(row).toMatchObject({
      status: 'REJECTED',
      errorCode: 'INSUFFICIENT_BALANCE',
      transport: 'LISTENER'
    })
    expect(row!.resolvedAt).toBeInstanceOf(Date)
    expect(mocks.activity).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'ERROR',
        metadata: expect.objectContaining({
          status: 'failed',
          error: 'not enough sats',
          amountSats: 21,
          paymentHash: invoice.paymentHash
        })
      })
    )
    // A rejection is final: nothing is submitted or paid again.
    expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it.each(['PAYMENT_FAILED', 'INTERNAL', 'OTHER', undefined])(
    'keeps the attempt open when the listener reports a rejection with code %s, until the wallet itself rules it out',
    async walletErrorCode => {
      mocks.readJournal.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: 'request-1',
        ...(walletErrorCode && {
          error: { code: 'wallet_error', message: 'failed', walletErrorCode }
        })
      })

      const response = await tap()

      expect(await response.json()).toEqual(STILL_RESOLVING)
      expect(response.headers.get('Retry-After')).toBe('1')
      expect(row).toMatchObject({
        status: 'UNKNOWN',
        errorCode: 'WALLET_ERROR_UNPROVEN',
        resolvedAt: null
      })
      expect(mocks.activity).not.toHaveBeenCalled()

      mocks.claim.mockImplementationOnce(async () => ({
        outcome: 'EXISTING',
        attempt: { ...row }
      }))
      mocks.lookupDirect.mockResolvedValue('rejected')

      expect(await (await tap()).json()).toEqual(REJECTED)
      expect(row).toMatchObject({
        status: 'REJECTED',
        errorCode: 'LOOKUP_REJECTED'
      })
      // The listener has nothing to add after its first answer.
      expect(mocks.readJournal).toHaveBeenCalledTimes(1)
      expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
      expect(mocks.driverPay).not.toHaveBeenCalled()
    }
  )

  it('never downgrades a settled attempt when the listener reports a rejection', async () => {
    mocks.readJournal.mockImplementation(async () => {
      Object.assign(row!, { status: 'SUCCEEDED', preimage: invoice.preimage })
      return { ok: false, status: 'rejected', requestId: 'request-1' }
    })

    const response = await tap()

    expect(await response.json()).toEqual({ status: 'OK' })
    expect(row).toMatchObject({ status: 'SUCCEEDED', errorCode: null })
    expect(mocks.activity).not.toHaveBeenCalled()
  })

  it.each(['pending', 'unknown'] as const)(
    'rejoins the same request while the listener reports it %s and keeps the attempt unresolved',
    async status => {
      mocks.readJournal.mockResolvedValue({
        ok: false,
        status,
        requestId: 'request-1'
      })
      mocks.submitListenerPayment.mockResolvedValue({
        ok: false,
        status: 'pending',
        requestId: 'request-1'
      })

      const response = await tap()

      expect(await response.json()).toEqual(STILL_RESOLVING)
      expect(response.headers.get('Retry-After')).toBe('1')
      expect(row).toMatchObject({
        status: 'UNKNOWN',
        errorCode: 'LISTENER_PAYMENT_PENDING',
        transport: 'LISTENER',
        resolvedAt: null
      })
      // Joined by request id, for the same invoice: not a second payment.
      expect(mocks.submitListenerPayment).toHaveBeenCalledTimes(1)
      expect(mocks.submitListenerPayment.mock.calls[0][1]).toMatchObject({
        requestId: 'request-1',
        invoice: invoice.bolt11,
        paymentHash: invoice.paymentHash
      })
      expect(mocks.driverPay).not.toHaveBeenCalled()
      expect(mocks.activity).not.toHaveBeenCalled()
    }
  )

  it('never falls back to a direct payment when the listener lost the journal of a pinned attempt', async () => {
    mocks.readJournal.mockResolvedValue('no_record')
    mocks.submitListenerPayment.mockResolvedValue({
      ok: false,
      status: 'not_started',
      requestId: 'request-1',
      error: { code: 'wallet_not_ready', message: 'Listener circuit is open' }
    })

    const response = await tap()

    expect(await response.json()).toEqual(STILL_RESOLVING)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'WALLET_NOT_READY',
      transport: 'LISTENER'
    })
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.lookupDirect).not.toHaveBeenCalled()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'fails', fails: true },
    { name: 'still reports pending', fails: false }
  ])(
    'answers OK when the resubmission $name after the attempt was settled elsewhere',
    async ({ fails }) => {
      mocks.submitListenerPayment.mockImplementation(async () => {
        // The listener webhook landed while this retry was in the air.
        Object.assign(row!, {
          status: 'SUCCEEDED',
          preimage: invoice.preimage,
          errorCode: null
        })
        if (fails) throw new Error('connection reset after POST')
        return { ok: false, status: 'pending', requestId: 'request-1' }
      })

      const response = await tap()

      expect(await response.json()).toEqual({ status: 'OK' })
      expect(response.headers.get('Retry-After')).toBeNull()
      expect(row).toMatchObject({ status: 'SUCCEEDED', errorCode: null })
    }
  )
})

describe('a replayed tap of a payment sent directly to the wallet', () => {
  beforeEach(() => {
    mocks.claim.mockImplementation(async () => ({
      outcome: 'EXISTING',
      attempt: storeAttempt()
    }))
  })

  it.each([
    { name: 'the wallet rules the payment out', settledFirst: false },
    { name: 'the attempt was settled meanwhile', settledFirst: true }
  ])(
    'resolves a wallet lookup that says "rejected" when $name',
    async ({ settledFirst }) => {
      mocks.lookupDirect.mockImplementation(async () => {
        if (settledFirst) Object.assign(row!, { status: 'SUCCEEDED' })
        return 'rejected'
      })

      const response = await tap()

      if (settledFirst) {
        expect(await response.json()).toEqual({ status: 'OK' })
        expect(row).toMatchObject({ status: 'SUCCEEDED', errorCode: null })
        expect(mocks.activity).not.toHaveBeenCalled()
      } else {
        expect(await response.json()).toEqual(REJECTED)
        expect(row).toMatchObject({
          status: 'REJECTED',
          errorCode: 'LOOKUP_REJECTED'
        })
        expect(mocks.activity).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'ERROR',
            metadata: expect.objectContaining({
              status: 'failed',
              error: 'Wallet lookup rejected payment'
            })
          })
        )
      }
      expect(mocks.lookupDirect).toHaveBeenCalledWith(
        walletConfig.connectionString,
        invoice.paymentHash
      )
      expect(mocks.driverPay).not.toHaveBeenCalled()
    }
  )

  it.each([
    { name: 'neither finds nor rules out the payment', fails: false },
    { name: 'cannot be reached', fails: true }
  ])('keeps waiting when the wallet lookup $name', async ({ fails }) => {
    if (fails) mocks.lookupDirect.mockRejectedValue(new Error('relay down'))

    const response = await tap()

    expect(await response.json()).toEqual(STILL_RESOLVING)
    expect(response.headers.get('Retry-After')).toBe('1')
    // Not released: the same counter and invoice stay bound to this attempt.
    expect(row).toMatchObject({ status: 'PENDING', errorCode: null })
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.activity).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'was deleted', wallet: null },
    {
      name: 'is no longer an NWC wallet',
      wallet: { id: 'wallet-1', type: 'LND' }
    }
  ])(
    'keeps waiting without paying again when the wallet that paid $name',
    async ({ wallet }) => {
      vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
        wallet as never
      )

      const response = await tap()

      expect(await response.json()).toEqual(STILL_RESOLVING)
      expect(response.headers.get('Retry-After')).toBe('1')
      expect(row).toMatchObject({ status: 'PENDING' })
      expect(mocks.lookupDirect).not.toHaveBeenCalled()
      expect(mocks.driverPay).not.toHaveBeenCalled()
    }
  )

  it('marks the attempt unknown when the payment still in flight times out', async () => {
    mocks.getInFlight.mockImplementation(() =>
      Promise.reject(
        new PaymentOutcomeUnknownError('reply timed out', 'DIRECT')
      )
    )

    const response = await tap()

    expect(await response.json()).toEqual(STILL_RESOLVING)
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(row).toMatchObject({
      status: 'UNKNOWN',
      errorCode: 'PAYMENT_OUTCOME_UNKNOWN',
      resolvedAt: null
    })
    // The retry waited on the running payment instead of looking up or paying.
    expect(mocks.lookupDirect).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it('repeats the rejection of an already rejected payment without asking the wallet', async () => {
    mocks.claim.mockImplementation(async () => ({
      outcome: 'EXISTING',
      attempt: storeAttempt({
        status: 'REJECTED',
        errorCode: 'INSUFFICIENT_BALANCE'
      })
    }))

    const response = await tap()

    expect(await response.json()).toEqual(REJECTED)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(mocks.lookupDirect).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })
})

describe('a tap the claim refuses', () => {
  it.each([
    {
      outcome: 'REPLAY',
      reason: 'Card tap was already used for a different payment'
    },
    {
      outcome: 'CONFLICT',
      reason: 'Payment was already claimed by another card tap'
    },
    { outcome: 'STALE_COUNTER', reason: 'Card tap counter is stale' },
    { outcome: 'CARD_NOT_FOUND', reason: 'Card is not paired' },
    {
      outcome: 'NOT_CLAIMED',
      reason: 'The payment could not start. Tap the card again'
    }
  ])('answers "$reason" on $outcome and pays nothing', async testCase => {
    const other = storeAttempt({ status: 'SUCCEEDED' })
    mocks.claim.mockResolvedValue({
      outcome: testCase.outcome,
      attempt: other,
      storedCounter: 9
    })

    const response = await tap()

    expect(await response.json()).toEqual({
      status: 'ERROR',
      reason: testCase.reason
    })
    // Final for this tap: the terminal is not told to retry.
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(row).toMatchObject({ status: 'SUCCEEDED' })
  })

  it('runs one reconciliation for two taps that find the same payment busy', async () => {
    let settle!: (value: ReturnType<typeof paid>) => void
    mocks.claim.mockImplementation(async () => ({
      outcome: 'BUSY',
      attempt: storeAttempt({ requestId: 'request-busy-twice' })
    }))
    mocks.getInFlight.mockReturnValue(
      new Promise(resolve => {
        settle = resolve
      })
    )

    const [first, second] = await Promise.all([tap(), tap()])

    for (const response of [first, second]) {
      expect(await response.json()).toEqual({
        status: 'ERROR',
        reason: 'A previous card payment is still being resolved'
      })
      expect(response.headers.get('Retry-After')).toBe('1')
    }
    expect(mocks.after).toHaveBeenCalledTimes(1)
    expect(mocks.getInFlight).toHaveBeenCalledTimes(1)
    expect(mocks.driverPay).not.toHaveBeenCalled()

    settle(paid('DIRECT'))
    await mocks.after.mock.calls[0][0]
    expect(row).toMatchObject({
      status: 'SUCCEEDED',
      preimage: invoice.preimage
    })
  })

  it('contains a failed background reconciliation and lets the next tap start another', async () => {
    mocks.claim.mockImplementation(async () => ({
      outcome: 'BUSY',
      attempt: storeAttempt({ requestId: 'request-busy-db-down' })
    }))
    vi.mocked(prismaMock.remoteWallet.findUnique).mockRejectedValue(
      new Error('db down')
    )

    const response = await tap()

    expect(await response.json()).toMatchObject({ status: 'ERROR' })
    await expect(mocks.after.mock.calls[0][0]).resolves.toBeUndefined()
    expect(row).toMatchObject({ status: 'PENDING' })

    await tap()
    expect(mocks.after).toHaveBeenCalledTimes(2)
    await mocks.after.mock.calls[1][0]
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })
})

describe('a tap refused before the counter is claimed', () => {
  function unreadableWallet() {
    mocks.driverForWallet.mockImplementation(() => {
      throw new DriverConfigError('NWC', [])
    })
  }

  it('refuses an unpaired card without claiming or paying', async () => {
    const url = new URL('http://localhost/api/cards/card-1/scan/cb')
    url.searchParams.set('pr', invoice.bolt11)

    const response = await pay(
      new NextRequest(url),
      { ...card, ntag424Cid: null },
      7
    )

    expect(await response.json()).toEqual({
      status: 'ERROR',
      reason: 'Card is not paired'
    })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it('refuses a card whose wallet configuration cannot be read', async () => {
    unreadableWallet()

    const response = await tap()

    expect(await response.json()).toEqual({
      status: 'ERROR',
      reason: 'Card wallet configuration is invalid'
    })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'the wallet configuration became unreadable',
      arrange: unreadableWallet
    },
    {
      name: 'the wallet became receive-only',
      arrange: () => mocks.canSend.mockResolvedValue(false)
    },
    {
      name: 'the invoice expired while the tap was being set up',
      arrange: () => {
        const now = Date.now()
        vi.spyOn(Date, 'now')
          .mockReturnValueOnce(now)
          .mockReturnValue(now + 2 * 3_600_000)
      }
    }
  ])(
    'answers an exact retry of a paid tap with OK although $name',
    async ({ arrange }) => {
      storeAttempt({ status: 'SUCCEEDED', preimage: invoice.preimage })
      arrange()

      const response = await tap()

      expect(await response.json()).toEqual({ status: 'OK' })
      expect(mocks.claim).not.toHaveBeenCalled()
      expect(mocks.driverPay).not.toHaveBeenCalled()
    }
  )

  it('answers an exact retry of a paid tap with OK after the wallet was unbound from the card', async () => {
    storeAttempt({ status: 'SUCCEEDED', preimage: invoice.preimage })
    const url = new URL('http://localhost/api/cards/card-1/scan/cb')
    url.searchParams.set('pr', invoice.bolt11)

    const response = await pay(
      new NextRequest(url),
      { ...card, remoteWallet: null },
      7
    )

    expect(await response.json()).toEqual({ status: 'OK' })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it('does not answer for another invoice paid under the same counter', async () => {
    // The stored attempt is a paid tap for a different invoice: presenting a
    // new invoice with that counter must not inherit its OK.
    const paidElsewhere = signedInvoice({ sats: 21 })
    storeAttempt({
      status: 'SUCCEEDED',
      bolt11: paidElsewhere.bolt11,
      paymentHash: paidElsewhere.paymentHash
    })
    unreadableWallet()

    const response = await tap()

    expect(await response.json()).toEqual({
      status: 'ERROR',
      reason: 'Card wallet configuration is invalid'
    })
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })
})
