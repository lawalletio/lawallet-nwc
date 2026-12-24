import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { CardPaymentAttempt } from '@/lib/generated/prisma'

const mocks = vi.hoisted(() => ({
  decode: vi.fn(),
  claim: vi.fn(),
  driverForWallet: vi.fn(),
  driverPay: vi.fn(),
  getInFlight: vi.fn(),
  reconcileDirect: vi.fn(),
  resolveListener: vi.fn(),
  prepareListener: vi.fn(),
  getListenerPayment: vi.fn(),
  submitListenerPayment: vi.fn(),
  succeed: vi.fn(),
  reject: vi.fn(),
  markUnknown: vi.fn(),
  switchToDirect: vi.fn(),
  preimageMatches: vi.fn(),
  findAttempt: vi.fn(),
  findWallet: vi.fn(),
  canSend: vi.fn(),
  activity: vi.fn(),
  emit: vi.fn(),
  reportError: vi.fn(),
  probeBalance: vi.fn(),
  after: vi.fn()
}))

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

vi.mock('light-bolt11-decoder', () => ({ decode: mocks.decode }))

// Keeps the send gate off the relay: the capability probe itself is covered in
// tests/unit/lib/wallet/nwc-send-capability.test.ts.
vi.mock('@/lib/wallet/nwc-send-capability', () => ({
  nwcWalletCanSend: mocks.canSend
}))

vi.mock('@/lib/card-payments/attempts', () => ({
  claimCardPaymentAttempt: mocks.claim
}))

vi.mock('@/lib/card-payments/lifecycle', () => ({
  succeedCardPaymentAttempt: mocks.succeed,
  rejectCardPaymentAttempt: mocks.reject,
  markCardPaymentUnknown: mocks.markUnknown,
  switchCardPaymentAttemptToDirect: mocks.switchToDirect,
  preimageMatchesPaymentHash: mocks.preimageMatches,
  NOT_STARTED: 'NOT_STARTED',
  WALLET_ERROR_UNPROVEN: 'WALLET_ERROR_UNPROVEN'
}))

vi.mock('@/lib/wallet/drivers', async () => {
  // The real class: the handler classifies rejections with `instanceof`.
  const { PaymentRejectedError } = await vi.importActual<
    typeof import('@/lib/wallet/drivers/errors')
  >('@/lib/wallet/drivers/errors')

  class PaymentOutcomeUnknownError extends Error {
    constructor(
      message: string,
      readonly transport: 'DIRECT' | 'LISTENER'
    ) {
      super(message)
      this.name = 'PaymentOutcomeUnknownError'
    }
  }

  return {
    driverForWallet: mocks.driverForWallet,
    getInFlightDirectPayment: mocks.getInFlight,
    lookupDirectNwcPayment: mocks.reconcileDirect,
    PaymentRejectedError,
    PaymentOutcomeUnknownError
  }
})

vi.mock('@/lib/wallet/drivers/listener-transport', () => ({
  resolveListenerBridge: mocks.resolveListener,
  prepareListenerPaymentFastPath: mocks.prepareListener,
  readListenerJournal: mocks.getListenerPayment,
  listenerNwcPayment: mocks.submitListenerPayment
}))

vi.mock('@/lib/prisma', () => ({
  prisma: {
    cardPaymentAttempt: { findUnique: mocks.findAttempt },
    remoteWallet: { findUnique: mocks.findWallet }
  }
}))

vi.mock('@/lib/activity-log', () => ({
  ActivityEvent: { CARD_PAYMENT: 'card.payment' },
  logActivity: { fireAndForget: mocks.activity }
}))

vi.mock('@/lib/events/event-bus', () => ({
  eventBus: { emit: mocks.emit }
}))

vi.mock('@/lib/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}))

import pay, {
  type CardPaymentActionCard
} from '@/app/api/cards/[id]/scan/cb/actions/pay'
import {
  PaymentOutcomeUnknownError,
  PaymentRejectedError
} from '@/lib/wallet/drivers'

const PAYMENT_HASH = 'ab'.repeat(32)
const INVOICE = 'lnbc-card-payment'
const NOW_SECONDS = 2_000_000_000

const card: CardPaymentActionCard = {
  id: 'card-1',
  userId: 'user-1',
  ntag424Cid: 'ntag-cid-1',
  remoteWallet: {
    id: 'wallet-1',
    type: 'NWC',
    status: 'ACTIVE',
    config: {
      connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
      mode: 'SEND_RECEIVE'
    }
  },
  user: null
}

function decodedInvoice(overrides?: {
  amountMsats?: number
  timestamp?: number
  expiry?: number
}) {
  return {
    sections: [
      { name: 'amount', value: String(overrides?.amountMsats ?? 1_000) },
      { name: 'payment_hash', value: PAYMENT_HASH },
      { name: 'timestamp', value: overrides?.timestamp ?? NOW_SECONDS }
    ],
    // light-bolt11-decoder's getter returns the expiry tag's DURATION in
    // seconds, relative to the invoice timestamp — not an absolute Unix time.
    expiry: overrides?.expiry ?? 3_600
  }
}

function request(invoice = INVOICE): NextRequest {
  const url = new URL('http://localhost/api/cards/card-1/scan/cb')
  url.searchParams.set('pr', invoice)
  return new NextRequest(url)
}

function attempt(
  overrides: Partial<CardPaymentAttempt> = {}
): CardPaymentAttempt {
  return {
    id: 'attempt-1',
    requestId: 'request-1',
    cardId: card.id,
    counter: 7,
    walletId: 'wallet-1',
    paymentHash: PAYMENT_HASH,
    bolt11: INVOICE,
    amountMsats: BigInt(1_000),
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
}

async function responseBody(response: Response) {
  return response.json() as Promise<{
    status: string
    reason?: string
    balance?: number
  }>
}

describe('card payment callback action', () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset()
    vi.spyOn(Date, 'now').mockReturnValue(NOW_SECONDS * 1_000)
    mocks.decode.mockReturnValue(decodedInvoice())
    mocks.canSend.mockResolvedValue(true)
    mocks.driverForWallet.mockReturnValue({
      driver: { payInvoice: mocks.driverPay },
      config: {
        connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
        mode: 'SEND_RECEIVE'
      }
    })
    mocks.resolveListener.mockResolvedValue({
      enabled: false,
      url: null,
      secret: null,
      webhookSecret: null,
      requestTimeoutMs: 10_000,
      urlSource: 'none',
      secretSource: 'none',
      enabledSource: 'none'
    })
    mocks.prepareListener.mockResolvedValue(true)
    mocks.succeed.mockResolvedValue(true)
    mocks.reject.mockResolvedValue(true)
    mocks.markUnknown.mockResolvedValue(true)
    mocks.switchToDirect.mockResolvedValue(true)
    mocks.preimageMatches.mockReturnValue(true)
    mocks.findAttempt.mockResolvedValue(null)
    mocks.findWallet.mockResolvedValue(null)
    mocks.getInFlight.mockReturnValue(null)
    mocks.getListenerPayment.mockResolvedValue(null)
    mocks.reconcileDirect.mockResolvedValue(null)
    mocks.probeBalance.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reattaches a duplicate direct callback to its existing in-flight attempt without republishing', async () => {
    const existing = attempt()
    const sharedPayment = Promise.resolve({
      preimage: '01'.repeat(32),
      feesPaidSats: 0,
      feesPaidMsats: 0,
      transport: 'DIRECT' as const
    })
    mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
    mocks.getInFlight.mockReturnValue(sharedPayment)

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.claim).toHaveBeenCalledTimes(1)
    expect(mocks.getInFlight).toHaveBeenCalledWith(existing.requestId)
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.reconcileDirect).not.toHaveBeenCalled()
    expect(mocks.succeed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['', async () => ({ errorCode: 'LOOKUP_REJECTED' }), 'LOOKUP_REJECTED'],
    [
      ' even when its error code cannot be read',
      async () => {
        throw new Error('connection lost')
      },
      null
    ]
  ])(
    'raises a payment that lands on an attempt already rejected%s, and answers OK',
    async (_, read, rejectedAs) => {
      // A lookup rejected the attempt while this payment was still in flight.
      const existing = attempt()
      mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
      // Read again when it is raised: `existing` predates the rejection.
      mocks.findAttempt.mockImplementation(read)
      mocks.getInFlight.mockReturnValue(
        Promise.resolve({
          preimage: '01'.repeat(32),
          feesPaidSats: 0,
          feesPaidMsats: 0,
          transport: 'DIRECT' as const
        })
      )
      mocks.succeed.mockResolvedValue('after_rejection')

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({ status: 'OK' })
      expect(mocks.reportError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Card payment settled after it was reported rejected'
        }),
        'card-pay'
      )
      expect(mocks.activity).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'ERROR',
          metadata: expect.objectContaining({
            requestId: existing.requestId,
            rejectedAs,
            source: 'card_tap'
          })
        })
      )
    }
  )

  it('answers a busy tap at once and keeps its reconciliation alive with after()', async () => {
    const busy = attempt({ requestId: 'request-busy' })
    let finish!: (value: unknown) => void
    mocks.claim.mockResolvedValue({ outcome: 'BUSY', attempt: busy })
    mocks.getInFlight.mockReturnValue(
      new Promise(resolve => (finish = resolve))
    )

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toMatchObject({
      status: 'ERROR',
      reason: 'A previous card payment is still being resolved'
    })
    expect(mocks.after).toHaveBeenCalledOnce()
    expect(mocks.succeed).not.toHaveBeenCalled()

    // The promise handed to after() is the one that resolves the attempt.
    finish({
      preimage: '01'.repeat(32),
      feesPaidSats: 0,
      feesPaidMsats: 0,
      transport: 'DIRECT'
    })
    await mocks.after.mock.calls[0][0]
    expect(mocks.succeed).toHaveBeenCalledTimes(1)
  })

  it('resumes a pending LISTENER attempt through the status endpoint without publishing again', async () => {
    const existing = attempt({ transport: 'LISTENER' })
    const bridge = {
      enabled: true,
      url: 'http://listener.internal:4100',
      secret: 's'.repeat(32),
      webhookSecret: 'w'.repeat(32),
      requestTimeoutMs: 9_000,
      urlSource: 'settings',
      secretSource: 'settings',
      enabledSource: 'settings'
    }
    mocks.resolveListener.mockResolvedValue(bridge)
    mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
    mocks.getListenerPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: existing.requestId,
      preimage: '02'.repeat(32),
      feesPaidMsats: 750
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.getListenerPayment).toHaveBeenCalledTimes(1)
    expect(mocks.getListenerPayment).toHaveBeenCalledWith(
      bridge,
      existing.requestId
    )
    expect(mocks.succeed).toHaveBeenCalledWith(
      existing,
      expect.objectContaining({
        preimage: '02'.repeat(32),
        feesPaidMsats: 750,
        transport: 'LISTENER'
      }),
      'LISTENER'
    )
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(mocks.reconcileDirect).not.toHaveBeenCalled()
  })

  it('resubmits the same idempotent LISTENER operation after a crash before the first POST', async () => {
    const existing = attempt({
      requestId: '11'.repeat(32),
      transport: 'LISTENER'
    })
    const bridge = {
      enabled: true,
      url: 'http://listener.internal:4100',
      secret: 's'.repeat(32),
      webhookSecret: 'w'.repeat(32),
      requestTimeoutMs: 9_000,
      urlSource: 'settings',
      secretSource: 'settings',
      enabledSource: 'settings'
    }
    mocks.resolveListener.mockResolvedValue(bridge)
    mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
    // No listener journal row: web stopped after committing its attempt and
    // before making the original POST.
    mocks.getListenerPayment.mockResolvedValue(null)
    mocks.submitListenerPayment.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId: existing.requestId,
      preimage: '04'.repeat(32),
      feesPaidMsats: 500
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.getListenerPayment).toHaveBeenCalledWith(
      bridge,
      existing.requestId
    )
    expect(mocks.submitListenerPayment).toHaveBeenCalledWith(bridge, {
      requestId: existing.requestId,
      walletId: existing.walletId,
      invoice: existing.bolt11,
      paymentHash: existing.paymentHash,
      waitMs: 8_000
    })
    expect(mocks.succeed).toHaveBeenCalledWith(
      existing,
      expect.objectContaining({
        preimage: '04'.repeat(32),
        feesPaidMsats: 500,
        transport: 'LISTENER'
      }),
      'LISTENER'
    )
    expect(mocks.switchToDirect).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(mocks.reconcileDirect).not.toHaveBeenCalled()
  })

  it('submits to the listener only an attempt that is still assigned to it', async () => {
    mocks.claim.mockResolvedValue({
      outcome: 'EXISTING',
      attempt: attempt({ transport: 'LISTENER' })
    })
    mocks.getListenerPayment.mockResolvedValue(null)
    mocks.markUnknown.mockResolvedValue(false)
    mocks.findAttempt.mockResolvedValue(attempt({ transport: 'DIRECT' }))

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toMatchObject({ status: 'ERROR' })
    expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
  })

  it('keeps a resumed LISTENER attempt pinned when the idempotent POST is ambiguous', async () => {
    const existing = attempt({
      requestId: '22'.repeat(32),
      transport: 'LISTENER'
    })
    mocks.resolveListener.mockResolvedValue({
      enabled: true,
      url: 'http://listener.internal:4100',
      secret: 's'.repeat(32),
      webhookSecret: 'w'.repeat(32),
      requestTimeoutMs: 9_000,
      urlSource: 'settings',
      secretSource: 'settings',
      enabledSource: 'settings'
    })
    mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
    mocks.getListenerPayment.mockResolvedValue(null)
    mocks.submitListenerPayment.mockRejectedValue(
      new Error('connection reset after POST')
    )

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: 'Payment outcome is still being resolved'
    })
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(mocks.markUnknown).toHaveBeenCalledWith(
      existing.id,
      'LISTENER_PAYMENT_PENDING',
      'LISTENER'
    )
    expect(mocks.switchToDirect).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(mocks.reconcileDirect).not.toHaveBeenCalled()
  })

  describe('an attempt the listener keeps as rejected', () => {
    const existing = attempt({ transport: 'LISTENER', status: 'UNKNOWN' })
    const journalSays = (walletErrorCode?: string) =>
      mocks.getListenerPayment.mockResolvedValue({
        ok: false,
        status: 'rejected',
        requestId: existing.requestId,
        error: {
          code: 'wallet_error',
          message: 'wallet said no',
          walletErrorCode
        }
      })

    beforeEach(() => {
      mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
      mocks.findWallet.mockResolvedValue({
        id: 'wallet-1',
        type: 'NWC',
        config: {}
      })
    })

    it('rejects on a pre-flight code without asking the wallet', async () => {
      journalSays('INSUFFICIENT_BALANCE')

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment was rejected'
      })
      expect(mocks.reject).toHaveBeenCalledWith(
        existing.id,
        'INSUFFICIENT_BALANCE',
        'LISTENER'
      )
      expect(mocks.reconcileDirect).not.toHaveBeenCalled()
    })

    it.each(['PAYMENT_FAILED', 'INTERNAL', 'OTHER', undefined])(
      'keeps waiting on %s while the wallet cannot say what happened',
      async code => {
        journalSays(code)

        const response = await pay(request(), card, 7)

        expect(await responseBody(response)).toMatchObject({
          reason: 'Payment outcome is still being resolved'
        })
        expect(response.headers.get('Retry-After')).toBe('1')
        expect(mocks.markUnknown).toHaveBeenCalledWith(
          existing.id,
          'WALLET_ERROR_UNPROVEN',
          'LISTENER'
        )
        expect(mocks.reconcileDirect).toHaveBeenCalledOnce()
        expect(mocks.reject).not.toHaveBeenCalled()
        expect(mocks.driverPay).not.toHaveBeenCalled()
        expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
      }
    )

    it('rejects once the wallet lookup says the payment failed', async () => {
      journalSays('PAYMENT_FAILED')
      mocks.reconcileDirect.mockResolvedValue('rejected')

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment was rejected'
      })
      expect(mocks.reject).toHaveBeenCalledWith(
        existing.id,
        'LOOKUP_REJECTED',
        'LISTENER'
      )
    })

    it('settles once the wallet lookup proves the payment went through', async () => {
      journalSays('PAYMENT_FAILED')
      mocks.reconcileDirect.mockResolvedValue({
        preimage: '03'.repeat(32),
        feesPaidSats: 0,
        feesPaidMsats: 0,
        transport: 'DIRECT'
      })

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({ status: 'OK' })
      // The row is matched by transport: the lookup's own would match nothing.
      expect(mocks.succeed).toHaveBeenCalledWith(
        existing,
        expect.objectContaining({
          preimage: '03'.repeat(32),
          transport: 'LISTENER'
        }),
        'LISTENER'
      )
    })

    it('answers from the row when another request settled it first', async () => {
      journalSays('PAYMENT_FAILED')
      mocks.markUnknown.mockResolvedValue(false)
      mocks.findAttempt.mockResolvedValue({ status: 'SUCCEEDED' })

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({ status: 'OK' })
      expect(mocks.reconcileDirect).not.toHaveBeenCalled()
    })
  })

  describe('an attempt only the wallet can resolve', () => {
    const answered = attempt({
      transport: 'LISTENER',
      status: 'UNKNOWN',
      errorCode: 'WALLET_ERROR_UNPROVEN'
    })

    beforeEach(() => {
      mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: answered })
      mocks.findWallet.mockResolvedValue({
        id: 'wallet-1',
        type: 'NWC',
        config: {}
      })
    })

    it.each([
      ['is down or gone', null],
      [
        'still answers pending',
        { ok: false, status: 'pending', requestId: answered.requestId }
      ]
    ])(
      'goes to the wallet without the listener, which %s',
      async (_, journal) => {
        mocks.getListenerPayment.mockResolvedValue(journal)
        mocks.reconcileDirect.mockResolvedValue('rejected')

        const response = await pay(request(), card, 7)

        expect(await responseBody(response)).toMatchObject({
          reason: 'Payment was rejected'
        })
        expect(mocks.reject).toHaveBeenCalledWith(
          answered.id,
          'LOOKUP_REJECTED',
          'LISTENER'
        )
        expect(mocks.getListenerPayment).not.toHaveBeenCalled()
        expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
      }
    )

    it('never submits an expired invoice again', async () => {
      const lost = attempt({ transport: 'LISTENER', status: 'UNKNOWN' })
      mocks.claim.mockResolvedValue({ outcome: 'BUSY', attempt: lost })
      // The new tap brings a fresh invoice; the old attempt's has expired.
      mocks.decode.mockImplementation(bolt11 =>
        decodedInvoice(
          bolt11 === INVOICE ? { timestamp: NOW_SECONDS - 7_200 } : {}
        )
      )

      await pay(request('lnbc-another-invoice'), card, 8)
      await mocks.after.mock.calls[0][0]

      expect(mocks.getListenerPayment).toHaveBeenCalledOnce()
      expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
      expect(mocks.reconcileDirect).toHaveBeenCalledOnce()
      expect(mocks.reject).not.toHaveBeenCalled()
    })

    it('answers after four seconds and still settles on the slow lookup', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let answer!: (value: unknown) => void
        mocks.reconcileDirect.mockReturnValue(
          new Promise(resolve => (answer = resolve))
        )
        const pending = pay(request(), card, 7)
        await vi.advanceTimersByTimeAsync(4_000)
        const response = await pending

        expect(await responseBody(response)).toMatchObject({
          reason: 'Payment outcome is still being resolved'
        })
        expect(response.headers.get('Retry-After')).toBe('1')
        expect(mocks.reject).not.toHaveBeenCalled()

        answer('rejected')
        await mocks.after.mock.calls[0][0]
        expect(mocks.reject).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe('a submit to the listener that got lost', () => {
    const MINUTE = 60_000
    const lost = (overrides: Partial<CardPaymentAttempt> = {}) =>
      attempt({
        transport: 'LISTENER',
        status: 'UNKNOWN',
        createdAt: new Date(NOW_SECONDS * 1_000 - 70 * MINUTE),
        ...overrides
      })
    const retry = (existing: CardPaymentAttempt, expiredFor = 6 * MINUTE) => {
      mocks.decode.mockReturnValue(
        decodedInvoice({
          timestamp: NOW_SECONDS - expiredFor / 1_000 - 3_600
        })
      )
      mocks.findAttempt.mockResolvedValue(existing)
      return pay(request(), card, 7)
    }

    beforeEach(() => {
      mocks.getListenerPayment.mockResolvedValue('no_record')
      mocks.reconcileDirect.mockResolvedValue(null)
      mocks.findWallet.mockResolvedValue({
        id: 'wallet-1',
        type: 'NWC',
        config: {}
      })
    })
    afterEach(() => {
      expect(mocks.submitListenerPayment).not.toHaveBeenCalled()
      expect(mocks.driverPay).not.toHaveBeenCalled()
    })

    it.each([
      ['the wallet does not know it', undefined],
      ['the wallet is gone', null]
    ])('is closed once the invoice ran out, when %s', async (_, wallet) => {
      if (wallet === null) mocks.findWallet.mockResolvedValue(null)
      const response = await retry(lost())

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment was not sent'
      })
      expect(response.headers.get('Retry-After')).toBeNull()
      expect(mocks.reject).toHaveBeenCalledWith(
        'attempt-1',
        'NOT_STARTED',
        'LISTENER'
      )
    })

    it.each([
      [
        'the listener gives no journal answer',
        () => {
          mocks.getListenerPayment.mockResolvedValue(null)
          return retry(lost())
        }
      ],
      [
        'the wallet has a record of it',
        () => {
          mocks.reconcileDirect.mockResolvedValue('recorded')
          return retry(lost())
        }
      ],
      [
        'the invoice ran out less than five minutes ago',
        () => retry(lost(), 4 * MINUTE)
      ],
      [
        'the journal may have been pruned',
        () =>
          retry(
            lost({
              createdAt: new Date(NOW_SECONDS * 1_000 - 30 * 24 * 60 * MINUTE)
            })
          )
      ]
    ])('stays open when %s', async (_, run) => {
      const response = await run()

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment outcome is still being resolved'
      })
      expect(mocks.reconcileDirect).toHaveBeenCalledOnce()
      expect(mocks.reject).not.toHaveBeenCalled()
    })

    it('settles when the wallet proves it went through after all', async () => {
      mocks.reconcileDirect.mockResolvedValue({
        preimage: '03'.repeat(32),
        feesPaidSats: 0,
        feesPaidMsats: 0,
        transport: 'DIRECT'
      })
      expect(await responseBody(await retry(lost()))).toEqual({ status: 'OK' })
      expect(mocks.reject).not.toHaveBeenCalled()
    })

    it('leaves the wallet alone while the listener is still waiting for it', async () => {
      mocks.getListenerPayment.mockResolvedValue({
        ok: false,
        status: 'pending',
        requestId: 'request-1'
      })
      mocks.reconcileDirect.mockResolvedValue('rejected')

      const response = await retry(lost())

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment outcome is still being resolved'
      })
      expect(response.headers.get('Retry-After')).toBe('1')
      expect(mocks.reconcileDirect).not.toHaveBeenCalled()
      expect(mocks.reject).not.toHaveBeenCalled()
    })
  })

  it('asks the wallet instead of joining a payment that ended in a wallet error', async () => {
    mocks.claim.mockResolvedValue({
      outcome: 'EXISTING',
      attempt: attempt({
        status: 'UNKNOWN',
        errorCode: 'WALLET_ERROR_UNPROVEN'
      })
    })
    const finished = Promise.reject(
      new PaymentRejectedError('wallet said no', { transport: 'DIRECT' })
    )
    finished.catch(() => {})
    mocks.getInFlight.mockReturnValue(finished)
    mocks.findWallet.mockResolvedValue({
      id: 'wallet-1',
      type: 'NWC',
      config: {}
    })
    mocks.reconcileDirect.mockResolvedValue('rejected')

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toMatchObject({
      reason: 'Payment was rejected'
    })
    expect(mocks.reject).toHaveBeenCalledWith(
      'attempt-1',
      'LOOKUP_REJECTED',
      'DIRECT'
    )
  })

  it.each([
    ['an unresolved payment of this card', {}, 1],
    ['a payment of another card', { cardId: 'card-2' }, 0],
    ['a payment that is settled', { status: 'SUCCEEDED' as const }, 0]
  ])(
    'a new tap for the same invoice as %s',
    async (_, overrides, reconciliations) => {
      const claimed = attempt({ requestId: 'request-same', ...overrides })
      mocks.claim.mockResolvedValue({ outcome: 'CONFLICT', attempt: claimed })
      mocks.findWallet.mockResolvedValue({
        id: 'wallet-1',
        type: 'NWC',
        config: {}
      })

      const response = await pay(request(), card, 8)
      await mocks.after.mock.calls[0]?.[0]

      expect(await responseBody(response)).toMatchObject({
        reason: 'Payment was already claimed by another card tap'
      })
      expect(mocks.reconcileDirect).toHaveBeenCalledTimes(reconciliations)
      expect(mocks.driverPay).not.toHaveBeenCalled()
    }
  )

  it('resumes a pending DIRECT attempt through lookup_invoice without publishing again', async () => {
    const existing = attempt({ transport: 'DIRECT' })
    mocks.claim.mockResolvedValue({ outcome: 'EXISTING', attempt: existing })
    mocks.findWallet.mockResolvedValue({
      type: 'NWC',
      config: {
        connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
        mode: 'SEND_RECEIVE'
      }
    })
    mocks.reconcileDirect.mockResolvedValue({
      preimage: '03'.repeat(32),
      feesPaidSats: 1,
      feesPaidMsats: 1_250,
      transport: 'DIRECT'
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.getInFlight).toHaveBeenCalledWith(existing.requestId)
    expect(mocks.findWallet).toHaveBeenCalledWith({
      where: { id: existing.walletId },
      select: { id: true, userId: true, type: true, config: true }
    })
    expect(mocks.reconcileDirect).toHaveBeenCalledWith(
      (card.remoteWallet!.config as { connectionString: string })
        .connectionString,
      existing.paymentHash
    )
    expect(mocks.succeed).toHaveBeenCalledWith(
      existing,
      expect.objectContaining({ transport: 'DIRECT' }),
      'DIRECT'
    )
    expect(mocks.driverPay).not.toHaveBeenCalled()
    expect(mocks.getListenerPayment).not.toHaveBeenCalled()
  })

  it('durably switches the attempt to DIRECT before a safe listener fallback dispatch', async () => {
    const created = attempt({ transport: 'LISTENER' })
    mocks.resolveListener.mockResolvedValue({
      enabled: true,
      url: 'http://listener.internal:4100',
      secret: 's'.repeat(32),
      webhookSecret: 'w'.repeat(32),
      requestTimeoutMs: 9_000,
      urlSource: 'settings',
      secretSource: 'settings',
      enabledSource: 'settings'
    })
    mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
    mocks.driverPay.mockImplementation(
      async (
        _config,
        _input,
        context: { beforeDirectFallback: () => Promise<boolean> }
      ) => {
        expect(await context.beforeDirectFallback()).toBe(true)
        return {
          preimage: '01'.repeat(32),
          feesPaidSats: 0,
          feesPaidMsats: 0,
          transport: 'DIRECT'
        }
      }
    )

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.switchToDirect).toHaveBeenCalledWith(created.id)
    expect(mocks.succeed).toHaveBeenCalledWith(
      created,
      expect.objectContaining({ transport: 'DIRECT' }),
      'LISTENER'
    )
  })

  it('reconciles an exact retry after its invoice expires without claiming or republishing', async () => {
    const existing = attempt({ status: 'SUCCEEDED' })
    mocks.decode.mockReturnValueOnce(
      decodedInvoice({
        // Issued 3601s ago with a 3600s lifetime => expired one second ago.
        timestamp: NOW_SECONDS - 3_601,
        expiry: 3_600
      })
    )
    mocks.findAttempt.mockResolvedValue(existing)

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.findAttempt).toHaveBeenCalledWith({
      where: { cardId_counter: { cardId: card.id, counter: 7 } }
    })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.resolveListener).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it('pays through a stale RECEIVE mode once the wallet is re-verified', async () => {
    // Regression: `mode` is a capability cache written by a browser probe that
    // silently defaults to RECEIVE, so it cannot be the last word on whether a
    // spend is allowed — nwcWalletCanSend re-checks and repairs it.
    const created = attempt({ transport: 'DIRECT' })
    mocks.canSend.mockResolvedValueOnce(true)
    mocks.driverForWallet.mockReturnValueOnce({
      driver: { payInvoice: mocks.driverPay },
      config: {
        connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
        mode: 'RECEIVE'
      }
    })
    mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
    mocks.driverPay.mockResolvedValue({
      preimage: '01'.repeat(32),
      feesPaidSats: 0,
      feesPaidMsats: 0,
      transport: 'DIRECT'
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.driverPay).toHaveBeenCalledTimes(1)
  })

  it('pays an invoice above the old 10000 sat cap', async () => {
    const amountMsats = 15_000_000
    mocks.decode.mockReturnValueOnce(decodedInvoice({ amountMsats }))
    const created = attempt({ amountMsats: BigInt(amountMsats) })
    mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
    mocks.driverPay.mockResolvedValue({
      preimage: '01'.repeat(32),
      feesPaidSats: 0,
      feesPaidMsats: 0,
      transport: 'DIRECT'
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({ status: 'OK' })
    expect(mocks.claim).toHaveBeenCalledWith(
      expect.objectContaining({ amountMsats })
    )
    expect(mocks.driverPay).toHaveBeenCalledTimes(1)
  })

  describe('owner fallback wallet (card has no bound wallet)', () => {
    const ownerCard = (
      mode: 'IDLE' | 'ALIAS' | 'PROXY_ALIAS' | 'CUSTOM_NWC'
    ): CardPaymentActionCard => ({
      ...card,
      remoteWallet: null,
      user: {
        cardBalanceShared: true,
        lightningAddresses: [
          {
            mode,
            remoteWalletId: 'wallet-2',
            remoteWallet: { ...card.remoteWallet!, id: 'wallet-2' }
          }
        ]
      }
    })

    // The scan advertises 0–0 for these (derivePrimaryWallet), so the spend
    // must agree. A stale wallet id can arrive via backup restore.
    it.each(['IDLE', 'ALIAS', 'PROXY_ALIAS'] as const)(
      'refuses a %s primary address that still carries a wallet',
      async mode => {
        const response = await pay(request(), ownerCard(mode), 7)

        expect(await responseBody(response)).toEqual({
          status: 'ERROR',
          reason: 'Card is not configured for payments'
        })
        expect(mocks.driverForWallet).not.toHaveBeenCalled()
        expect(mocks.claim).not.toHaveBeenCalled()
        expect(mocks.driverPay).not.toHaveBeenCalled()
      }
    )

    it('pays from a CUSTOM_NWC primary address', async () => {
      mocks.claim.mockResolvedValue({
        outcome: 'CREATED',
        attempt: attempt({ walletId: 'wallet-2' })
      })
      mocks.driverPay.mockResolvedValue({
        preimage: '01'.repeat(32),
        feesPaidSats: 0,
        feesPaidMsats: 0,
        transport: 'DIRECT'
      })

      const response = await pay(request(), ownerCard('CUSTOM_NWC'), 7)

      expect(await responseBody(response)).toEqual({ status: 'OK' })
      expect(mocks.claim).toHaveBeenCalledWith(
        expect.objectContaining({ walletId: 'wallet-2' })
      )
      expect(mocks.driverPay).toHaveBeenCalledTimes(1)
    })
  })

  it("counts the wallet's relay lookups for the card's user", async () => {
    mocks.claim.mockResolvedValue({ outcome: 'STALE_COUNTER' })
    await pay(request(), card, 7)
    expect(mocks.driverForWallet).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'wallet-1', userId: 'user-1' })
    )
  })

  it('rejects a receive-only wallet before consuming the tap', async () => {
    mocks.canSend.mockResolvedValueOnce(false)
    mocks.driverForWallet.mockReturnValueOnce({
      driver: { payInvoice: mocks.driverPay },
      config: {
        connectionString: `nostr+walletconnect://${'a'.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`,
        mode: 'RECEIVE'
      }
    })

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: 'Card wallet is not enabled for outgoing payments'
    })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })

  it('rechecks expiry after pre-claim setup without decoding twice', async () => {
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValueOnce(NOW_SECONDS * 1_000)
    now.mockReturnValue(NOW_SECONDS * 1_000 + 3_600_001)

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: 'Lightning invoice has expired'
    })
    expect(mocks.decode).toHaveBeenCalledTimes(1)
    expect(mocks.claim).not.toHaveBeenCalled()
  })

  it('persists an ambiguous listener timeout as UNKNOWN without trying another transport', async () => {
    const created = attempt({ transport: 'LISTENER' })
    mocks.resolveListener.mockResolvedValue({
      enabled: true,
      url: 'http://listener.internal:4100',
      secret: 's'.repeat(32),
      webhookSecret: 'w'.repeat(32),
      requestTimeoutMs: 9_000,
      urlSource: 'settings',
      secretSource: 'settings',
      enabledSource: 'settings'
    })
    mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
    mocks.driverPay.mockRejectedValue(
      new PaymentOutcomeUnknownError('listener connection reset', 'LISTENER')
    )

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: 'Payment outcome is still being resolved'
    })
    expect(response.headers.get('Retry-After')).toBe('1')
    expect(mocks.markUnknown).toHaveBeenCalledWith(
      created.id,
      'PAYMENT_OUTCOME_UNKNOWN',
      'LISTENER'
    )
    expect(mocks.driverPay).toHaveBeenCalledTimes(1)
    expect(mocks.getInFlight).not.toHaveBeenCalled()
    expect(mocks.reconcileDirect).not.toHaveBeenCalled()
    expect(mocks.reportError).not.toHaveBeenCalled()
  })

  it('reports a non-ambiguous dispatch error as PAYMENT_DISPATCH_ERROR', async () => {
    const created = attempt()
    mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
    const crash = new Error('driver exploded')
    mocks.driverPay.mockRejectedValue(crash)

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: 'Payment outcome is still being resolved'
    })
    expect(mocks.markUnknown).toHaveBeenCalledWith(
      created.id,
      'PAYMENT_DISPATCH_ERROR',
      created.transport
    )
    expect(mocks.reportError).toHaveBeenCalledWith(crash, 'card-pay', 'warning')
  })

  // The wallet's own error reply only proves nothing left it for the
  // pre-flight codes; anything else is not proof of failure.
  it.each(
    (['DIRECT', 'LISTENER'] as const).flatMap(transport =>
      ['PAYMENT_FAILED', 'INTERNAL', 'OTHER', undefined].map(
        code => [transport, code] as const
      )
    )
  )(
    'keeps a %s wallet error %s unknown and asks the wallet in the background',
    async (transport, code) => {
      const created = attempt({ transport })
      mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
      mocks.findWallet.mockResolvedValue({
        id: 'wallet-1',
        type: 'NWC',
        config: {}
      })
      let answer!: (value: unknown) => void
      mocks.reconcileDirect.mockReturnValue(
        new Promise(resolve => (answer = resolve))
      )
      mocks.driverPay.mockRejectedValue(
        new PaymentRejectedError('NWC wallet rejected payment', {
          code,
          transport
        })
      )

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({
        status: 'ERROR',
        reason: 'Payment outcome is still being resolved'
      })
      expect(mocks.reject).not.toHaveBeenCalled()
      expect(mocks.markUnknown).toHaveBeenCalledWith(
        created.id,
        'WALLET_ERROR_UNPROVEN',
        transport
      )
      expect(mocks.reportError).not.toHaveBeenCalled()

      answer('rejected')
      await mocks.after.mock.calls[0][0]
      expect(mocks.reject).toHaveBeenCalledWith(
        created.id,
        'LOOKUP_REJECTED',
        transport
      )
    }
  )

  it.each(['DIRECT', 'LISTENER'] as const)(
    'rejects the attempt on a %s pre-flight error',
    async transport => {
      const created = attempt({ transport })
      mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: created })
      mocks.driverPay.mockRejectedValue(
        new PaymentRejectedError('NWC wallet rejected payment', {
          code: 'INSUFFICIENT_BALANCE',
          transport
        })
      )

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toMatchObject({
        status: 'ERROR',
        reason: 'Payment was rejected'
      })
      expect(mocks.reject).toHaveBeenCalledWith(
        created.id,
        'INSUFFICIENT_BALANCE',
        transport
      )
      expect(mocks.markUnknown).not.toHaveBeenCalled()
    }
  )

  describe('balance read alongside the payment', () => {
    const paid = {
      preimage: '01'.repeat(32),
      feesPaidSats: 0,
      feesPaidMsats: 0,
      transport: 'DIRECT' as const
    }
    const sharing = (cardBalanceShared: boolean): CardPaymentActionCard => ({
      ...card,
      user: { cardBalanceShared, lightningAddresses: [] }
    })

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(r => {
        resolve = r
      })
      return { promise, resolve }
    }

    beforeEach(() => {
      mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: attempt() })
    })

    it('answers OK with the balance before a slow payment settles', async () => {
      const settle = deferred<typeof paid>()
      mocks.driverPay.mockReturnValue(settle.promise)
      mocks.probeBalance.mockResolvedValue(5_000)

      const response = await pay(request(), sharing(true), 7)

      expect(await responseBody(response)).toEqual({
        status: 'OK',
        balance: 5_000
      })
      expect(mocks.succeed).not.toHaveBeenCalled()
      expect(mocks.after).toHaveBeenCalledTimes(1)

      // The payment keeps running under after() and still resolves the attempt.
      settle.resolve(paid)
      await mocks.after.mock.calls[0][0]
      expect(mocks.succeed).toHaveBeenCalledTimes(1)
    })

    it('reports a background payment that fails after the early OK', async () => {
      const settle = deferred<typeof paid>()
      const dbDown = new Error('db down')
      mocks.driverPay.mockReturnValue(settle.promise)
      mocks.probeBalance.mockResolvedValue(5_000)
      // Invalid preimage + failing UNKNOWN write is the one way handleSuccess rejects.
      mocks.preimageMatches.mockReturnValue(false)
      mocks.markUnknown.mockRejectedValue(dbDown)

      const response = await pay(request(), sharing(true), 7)
      expect((await responseBody(response)).status).toBe('OK')

      settle.resolve(paid)
      await mocks.after.mock.calls[0][0]
      expect(mocks.reportError).toHaveBeenCalledWith(dbDown, 'card-pay')
    })

    it('hides the balance when the owner does not share it', async () => {
      mocks.driverPay.mockReturnValue(new Promise(() => {}))
      mocks.probeBalance.mockResolvedValue(5_000)

      const response = await pay(request(), sharing(false), 7)

      expect(await responseBody(response)).toEqual({ status: 'OK' })
      expect(mocks.after).toHaveBeenCalledTimes(1)
    })

    it('returns the real result when the payment beats the balance', async () => {
      const balance = deferred<number | null>()
      mocks.driverPay.mockResolvedValue(paid)
      mocks.probeBalance.mockReturnValue(balance.promise)

      const pending = pay(request(), sharing(true), 7)
      await vi.waitFor(() => expect(mocks.succeed).toHaveBeenCalled())
      balance.resolve(4_000)

      expect(await responseBody(await pending)).toEqual({
        status: 'OK',
        balance: 4_000
      })
      expect(mocks.after).not.toHaveBeenCalled()
    })

    it.each([
      ['equals', 1_000],
      ['is below', 999],
      ['is unknown', null]
    ])(
      'waits for the wallet when the balance %s the invoice',
      async (_label, balanceMsats) => {
        const rejection = new PaymentRejectedError('insufficient balance', {
          code: 'INSUFFICIENT_BALANCE'
        })
        mocks.driverPay.mockRejectedValue(rejection)
        mocks.probeBalance.mockResolvedValue(balanceMsats)

        const response = await pay(request(), sharing(true), 7)

        expect(await responseBody(response)).toEqual({
          status: 'ERROR',
          reason: 'Payment was rejected',
          ...(balanceMsats === null ? {} : { balance: balanceMsats })
        })
        expect(mocks.after).not.toHaveBeenCalled()
      }
    )
  })

  describe('when the paid result cannot be persisted', () => {
    const persistError = new Error('ledger write failed')

    beforeEach(() => {
      mocks.claim.mockResolvedValue({ outcome: 'CREATED', attempt: attempt() })
      mocks.driverPay.mockResolvedValue({
        preimage: '01'.repeat(32),
        feesPaidSats: 0,
        feesPaidMsats: 0,
        transport: 'DIRECT'
      })
      mocks.succeed.mockRejectedValue(persistError)
    })

    it('reports the failure and marks the attempt UNKNOWN', async () => {
      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({
        status: 'ERROR',
        reason: 'Payment outcome is still being resolved'
      })
      expect(mocks.markUnknown).toHaveBeenCalledWith(
        'attempt-1',
        'PAYMENT_PERSISTENCE_ERROR',
        'DIRECT'
      )
      expect(mocks.reportError).toHaveBeenCalledTimes(1)
      expect(mocks.reportError).toHaveBeenCalledWith(persistError, 'card-pay')
    })

    it('also reports when marking the attempt UNKNOWN fails', async () => {
      const markError = new Error('db down')
      mocks.markUnknown.mockRejectedValue(markError)

      const response = await pay(request(), card, 7)

      expect(await responseBody(response)).toEqual({
        status: 'ERROR',
        reason: 'Payment outcome is still being resolved'
      })
      expect(mocks.reportError).toHaveBeenNthCalledWith(
        1,
        persistError,
        'card-pay'
      )
      expect(mocks.reportError).toHaveBeenNthCalledWith(
        2,
        markError,
        'card-pay'
      )
    })
  })

  it.each([
    {
      name: 'malformed',
      arrange: () =>
        mocks.decode.mockImplementationOnce(() => {
          throw new Error('bad checksum')
        }),
      reason: 'Invalid Lightning invoice'
    },
    {
      name: 'expired',
      arrange: () =>
        mocks.decode.mockReturnValueOnce(
          decodedInvoice({
            // Issued 3601s ago with a 3600s lifetime => expired one second ago.
            timestamp: NOW_SECONDS - 3_601,
            expiry: 3_600
          })
        ),
      reason: 'Lightning invoice has expired'
    },
    {
      name: 'non-positive',
      arrange: () =>
        mocks.decode.mockReturnValueOnce(decodedInvoice({ amountMsats: 0 })),
      reason: 'Invoice amount must be a positive integer of at least 1 msat'
    }
  ])('rejects a $name invoice before claiming the card tap', async testCase => {
    testCase.arrange()

    const response = await pay(request(), card, 7)

    expect(await responseBody(response)).toEqual({
      status: 'ERROR',
      reason: testCase.reason
    })
    expect(mocks.claim).not.toHaveBeenCalled()
    expect(mocks.resolveListener).not.toHaveBeenCalled()
    expect(mocks.driverPay).not.toHaveBeenCalled()
  })
})
