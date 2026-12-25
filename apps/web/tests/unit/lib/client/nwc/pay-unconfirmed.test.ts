import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Nip47NetworkError,
  Nip47PublishError,
  Nip47ReplyTimeoutError,
  Nip47UnsupportedEncryptionError,
  Nip47WalletError
} from '@getalby/sdk'
import { blockStorage } from '@/tests/helpers/blocked-storage'
import { signedInvoice } from '@/tests/helpers/bolt11'

const wallet = vi.hoisted(() => ({
  payInvoice: vi.fn(),
  lookupInvoice: vi.fn()
}))
const getNwcClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/nwc/nwc-client', () => ({ getNwcClient }))

import { clearSessionCaches } from '@/lib/client/cache/session-cache'
import { checkPayment, payInvoice, payWithWebLn } from '@/lib/client/nwc/pay'
import {
  destinationDigest,
  dismissPayment,
  paymentMade,
  saveUnresolvedPayment,
  unresolvedPayments,
  wasInvoicePaid,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'

const NWC = 'nostr+walletconnect://payer'
const timeout = () => new Nip47ReplyTimeoutError('reply timeout: x', 'INTERNAL')
const refusal = (code: string) => new Nip47WalletError(`wallet: ${code}`, code)
const failedRecently = (
  message = 'this payment failed recently, please try again in a few seconds',
  code = 'INTERNAL'
) => new Nip47WalletError(message, code)
const UNCONFIRMED = { name: 'PaymentUnconfirmedError' }
const ALREADY_PAID = { name: 'InvoicePaidError' }

const HOUR = 3600_000

let invoice: ReturnType<typeof signedInvoice>
const preimages = new Map<string, string>()
/** An invoice that `pays` can settle. */
function issue(options?: Parameters<typeof signedInvoice>[0]) {
  const made = signedInvoice(options)
  preimages.set(made.bolt11, made.preimage)
  return made
}
/** The wallet's answer to pay_invoice once it paid. */
const pays = async (request: { invoice: string }) => ({
  preimage: preimages.get(request.invoice)
})
const lookedUp = (over: object) => ({
  type: 'outgoing',
  payment_hash: invoice.paymentHash,
  created_at: 1,
  ...over
})
const pay = (nwc = NWC) => payInvoice(nwc, invoice.bolt11)
/** The user was warned of every open payment, or of none. */
const warnedOf = (all: boolean) =>
  all ? unresolvedPayments('ana').flatMap(p => p.attempts) : []
/** A payment to an address by a signed-in account. */
const send = (again = false, made = issue()) =>
  payInvoice(NWC, made.bolt11, undefined, {
    account: 'ana',
    destination: 'bob@example.com',
    walletId: 'w1',
    again: warnedOf(again)
  })
/** What an earlier page left in storage. */
function stored(over: Partial<UnresolvedPayment> = {}): UnresolvedPayment {
  const payment = {
    id: invoice.paymentHash,
    account: 'ana',
    to: 'digest',
    walletId: 'w1',
    amountSats: 1000,
    expiresAt: Date.now() + HOUR,
    sentAt: Date.now(),
    attempts: ['1'],
    rejected: [],
    failures: [],
    ...over
  }
  saveUnresolvedPayment(payment)
  return payment
}

beforeEach(() => {
  window.localStorage.clear()
  invoice = issue()
  wallet.payInvoice.mockReset()
  wallet.lookupInvoice.mockReset()
  getNwcClient.mockReset().mockResolvedValue(wallet)
})
afterEach(() => vi.unstubAllGlobals())

describe('payInvoice', () => {
  it('returns what the wallet answered, without a lookup', async () => {
    const { preimage } = invoice
    wallet.payInvoice.mockResolvedValue({ preimage, fees_paid: 2500 })

    await expect(pay()).resolves.toEqual({ preimage, feesPaidSats: 2 })
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
  })

  it.each([
    [
      'no relay was reached',
      new Nip47NetworkError('Failed to connect to wss://r', 'OTHER')
    ],
    ['the balance is too low', refusal('INSUFFICIENT_BALANCE')],
    ['the wallet sent no info event', new Error('no info event')],
    [
      'no encryption is shared',
      new Nip47UnsupportedEncryptionError('none', 'UNSUPPORTED_ENCRYPTION')
    ]
  ])('reports a payment that never left when %s', async (_, error) => {
    wallet.payInvoice.mockRejectedValue(error)

    await expect(pay()).rejects.toBe(error)
    await expect(pay()).rejects.toBe(error)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
    expect(unresolvedPayments('')).toEqual([])
  })

  it('finds a payment that settled without an answer', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'settled',
      preimage: invoice.preimage,
      fees_paid: 3000
    })

    await expect(pay()).resolves.toEqual({
      preimage: invoice.preimage,
      feesPaidSats: 3
    })
    expect(wallet.lookupInvoice).toHaveBeenCalledWith({
      payment_hash: invoice.paymentHash
    })
  })

  it.each([
    ['is in flight', { type: 'outgoing', state: 'pending' }],
    ['outlived its invoice', { type: 'outgoing', state: 'expired' }],
    ['comes without a preimage', { type: 'outgoing', state: 'settled' }],
    [
      'comes with a preimage of something else',
      { type: 'outgoing', state: 'settled', preimage: 'ab'.repeat(32) }
    ],
    ['holds the funds', { type: 'incoming', state: 'accepted' }],
    ['is only the invoice', { type: 'incoming', state: 'pending' }]
  ])('leaves an unanswered payment open when it %s', async (_, tx) => {
    wallet.payInvoice.mockRejectedValue(timeout())
    // The wallet that issued the invoice knows its preimage before it is paid.
    const issued = tx.type === 'incoming' && { preimage: invoice.preimage }
    wallet.lookupInvoice.mockResolvedValue({ ...tx, ...issued })

    await expect(pay()).rejects.toMatchObject({
      ...UNCONFIRMED,
      paymentId: invoice.paymentHash
    })
  })

  it.each([
    ['does not answer', timeout()],
    ['does not know it yet', refusal('NOT_FOUND')],
    ['is busy', refusal('RATE_LIMITED')],
    ['cannot look payments up', refusal('NOT_IMPLEMENTED')]
  ])(
    'leaves an unanswered payment open when the wallet %s',
    async (_, error) => {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockRejectedValue(error)

      await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    }
  )

  it.each(['lnbc1invoice', 'ana@example.com'])(
    'leaves an unanswered payment open when %s has no hash to look up',
    async bolt11 => {
      wallet.payInvoice.mockRejectedValue(timeout())

      await expect(payInvoice(NWC, bolt11, 5)).rejects.toMatchObject(
        UNCONFIRMED
      )
      await expect(payInvoice(NWC, bolt11, 5)).rejects.toMatchObject(
        UNCONFIRMED
      )
      expect(wallet.payInvoice).toHaveBeenCalledExactlyOnceWith({
        invoice: bolt11,
        amount: 5000
      })
    }
  )

  it('looks the invoice up instead of sending it again', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({ state: 'pending' })
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)

    await expect(
      payInvoice(NWC, invoice.bolt11.toUpperCase())
    ).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    expect(wallet.lookupInvoice).toHaveBeenCalledTimes(2)
    expect(unresolvedPayments('')).toHaveLength(1)
  })

  it('sends the invoice again once the wallet says the payment failed', async () => {
    const error = timeout()
    wallet.payInvoice.mockRejectedValue(error)
    // Whatever the wallet's clock says: its date is far in the past.
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(pay()).rejects.toBe(error)

    // The same record says nothing about the second attempt, nor does it
    // after a reload.
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
    vi.resetModules()
    const reloaded = await import('@/lib/client/nwc/pay')
    await expect(
      reloaded.checkPayment(unresolvedPayments('')[0], async () => NWC)
    ).rejects.toMatchObject(UNCONFIRMED)

    // The one of the second attempt does.
    wallet.lookupInvoice.mockResolvedValue(
      lookedUp({ state: 'failed', created_at: 2 })
    )
    await expect(
      checkPayment(unresolvedPayments('')[0], async () => NWC)
    ).resolves.toBeNull()
  })

  it.each([undefined, 'ab'.repeat(32)])(
    'does not take the failure of the payment %s for this one',
    async payment_hash => {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockResolvedValue(
        lookedUp({ state: 'failed', payment_hash })
      )
      await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    }
  )

  it.each([undefined, {}, { preimage: '' }, { preimage: 'ab'.repeat(32) }])(
    'does not take the answer %j for a payment',
    async answer => {
      wallet.payInvoice.mockResolvedValue(answer)
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
      await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
      expect(unresolvedPayments('')).toHaveLength(1)
    }
  )

  it('leaves a payment open that no relay acknowledged', async () => {
    wallet.payInvoice.mockRejectedValue(
      new Nip47PublishError('failed to publish', 'INTERNAL')
    )
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('')).toHaveLength(1)
  })

  it('believes a wallet that rejected the payment only when its records agree', async () => {
    const error = refusal('PAYMENT_FAILED')
    wallet.payInvoice.mockRejectedValue(error)
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(pay()).rejects.toBe(error)

    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_IMPLEMENTED'))
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
  })

  it('believes Alby Hub when it refuses a repeat as too soon', async () => {
    const error = refusal('INTERNAL')
    wallet.payInvoice.mockRejectedValueOnce(error)
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(pay()).rejects.toBe(error)

    const tooSoon = failedRecently()
    wallet.payInvoice.mockRejectedValueOnce(tooSoon)
    await expect(pay()).rejects.toBe(tooSoon)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
    expect(wallet.lookupInvoice).toHaveBeenCalledOnce()
    expect(unresolvedPayments('')).toEqual([])
  })

  it.each([
    ['other words', failedRecently('this payment failed recently')],
    ['another code', failedRecently(undefined, 'OTHER')]
  ])('leaves a repeat open that was refused with %s', async (_, refused) => {
    stored({ account: '', walletId: null, attempts: [], failures: [1] })
    wallet.payInvoice.mockRejectedValue(refused)
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('')).toHaveLength(1)
  })

  it.each([
    ['the same wallet', 'w1'],
    ['another wallet', 'w2']
  ])(
    'ends only the attempt refused as too soon, not one that %s has in flight',
    async (_, walletId) => {
      stored({ walletId, to: destinationDigest('bob@example.com') })
      // One more goes out from another tab while the wallet answers this one.
      wallet.payInvoice.mockImplementationOnce(async () => {
        const open = unresolvedPayments('ana').find(p =>
          p.attempts.includes('1')
        )!
        saveUnresolvedPayment({ ...open, attempts: [...open.attempts, 'tab'] })
        throw failedRecently()
      })
      await expect(send(true, invoice)).rejects.toMatchObject(UNCONFIRMED)
      expect(unresolvedPayments('ana')).toMatchObject([
        { walletId, attempts: ['1', 'tab'] }
      ])
    }
  )

  it('does not take the failure of a refused repeat for an attempt in flight', async () => {
    // The wallet called the first one failed, and still has it in flight.
    stored({ attempts: ['1', '2'], rejected: ['1', '2'] })
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(
      checkPayment(unresolvedPayments('ana')[0], async () => NWC)
    ).rejects.toMatchObject(UNCONFIRMED)
  })

  it.each([
    ['of the same time', [1], 1],
    ['without a date', [null], undefined],
    ['without a date after the word of the user', [1, null], undefined]
  ])(
    'does not take a failure %s for an attempt in flight',
    async (_, failures, created_at) => {
      // The wallet called the first one failed, refused the second and lists it.
      stored({ attempts: ['1', '2'], rejected: ['1', '2'], failures })
      wallet.lookupInvoice.mockResolvedValue(
        lookedUp({ state: 'failed', created_at })
      )
      await expect(
        checkPayment(unresolvedPayments('ana')[0], async () => NWC)
      ).rejects.toMatchObject(UNCONFIRMED)
      expect(unresolvedPayments('ana')).toHaveLength(1)
    }
  )

  it.each([1, undefined])(
    'does not take a failure with the date %s, after one with a date, for the end of an unanswered one',
    async created_at => {
      stored({ attempts: ['1'], failures: [1] })
      wallet.lookupInvoice.mockResolvedValue(
        lookedUp({ state: 'failed', created_at })
      )
      await expect(
        checkPayment(unresolvedPayments('ana')[0], async () => NWC)
      ).rejects.toMatchObject(UNCONFIRMED)
    }
  )

  it('stops waiting for a lookup that never ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockReturnValue(new Promise(() => undefined))
      const result = expect(pay()).rejects.toMatchObject(UNCONFIRMED)
      await vi.waitFor(() => expect(wallet.lookupInvoice).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(10_000)
      await result
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends one payment for two calls with the same invoice', async () => {
    let answer = (_: object) => {}
    wallet.payInvoice.mockReturnValue(
      new Promise(resolve => {
        answer = resolve
      })
    )
    const { preimage } = invoice
    const [first, second] = [pay(), pay('nostr+walletconnect://other')]
    await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
    answer({ preimage })

    await expect(first).resolves.toMatchObject({ preimage })
    await expect(second).resolves.toMatchObject({ preimage })
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })

  it('does not answer for one amount with the payment of another', async () => {
    invoice = signedInvoice({ sats: null })
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'settled',
      preimage: invoice.preimage
    })
    const first = payInvoice(NWC, invoice.bolt11, 100)
    await expect(payInvoice(NWC, invoice.bolt11, 200)).rejects.toMatchObject(
      UNCONFIRMED
    )
    await expect(first).resolves.toMatchObject({ preimage: invoice.preimage })

    invoice = signedInvoice({ sats: null })
    stored({ account: '', walletId: null, amountSats: 100 })
    await expect(payInvoice(NWC, invoice.bolt11, 200)).rejects.toMatchObject(
      UNCONFIRMED
    )
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
  })
})

describe('a payment to a destination with one that has no outcome', () => {
  it('is on record while the wallet pays, without a secret', async () => {
    let seen = ''
    wallet.payInvoice.mockImplementation(request => {
      seen = JSON.stringify({ ...window.localStorage })
      return pays(request)
    })
    const made = issue()
    await send(false, made)

    expect(seen).toContain(made.paymentHash)
    expect(seen).toContain('w1')
    for (const secret of [NWC, made.preimage, made.bolt11, 'bob@']) {
      expect(seen).not.toContain(secret)
    }
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it('is not sent, whatever its invoice, until the user says so', async () => {
    wallet.payInvoice.mockRejectedValueOnce(timeout())
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    const first = issue()
    await expect(send(false, first)).rejects.toMatchObject(UNCONFIRMED)

    wallet.payInvoice.mockImplementation(pays)
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)

    // On purpose; then the first one stops warning, but it is not unpaid.
    await send(true)
    await send()
    expect(wallet.payInvoice).toHaveBeenCalledTimes(3)
    await expect(send(false, first)).rejects.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toMatchObject([
      { id: first.paymentHash, passed: true }
    ])
  })

  it('does not hold back another account or another destination', async () => {
    wallet.payInvoice.mockRejectedValueOnce(timeout())
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)

    wallet.payInvoice.mockImplementation(pays)
    await payInvoice(NWC, issue().bolt11, undefined, {
      account: 'eva',
      destination: 'bob@example.com'
    })
    await payInvoice(NWC, issue().bolt11, undefined, {
      account: 'ana',
      destination: 'carol@example.com'
    })
    expect(wallet.payInvoice).toHaveBeenCalledTimes(3)
    // Nor do those payments close the warning.
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)
  })

  it.each([
    ['refused', refusal('INSUFFICIENT_BALANCE')],
    ['never sent', new Nip47NetworkError('offline', 'OTHER')]
  ])(
    'keeps the first attempt on record when a second is %s',
    async (_label, error) => {
      wallet.payInvoice.mockRejectedValueOnce(timeout())
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
      await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)
      const [{ sentAt: _, ...before }] = unresolvedPayments('ana')

      wallet.payInvoice.mockRejectedValue(error)
      await expect(send(true, invoice)).rejects.toBe(error)
      expect(unresolvedPayments('ana')).toMatchObject([before])
    }
  )

  it('does not let one failure speak for two attempts', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValueOnce({ state: 'pending' })
    await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)

    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(send(true, invoice)).rejects.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toMatchObject([
      { attempts: [expect.any(String), expect.any(String)] }
    ])
  })

  it('needs an answer to both attempts when the wallet knows neither', async () => {
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    wallet.payInvoice.mockRejectedValueOnce(timeout())
    await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)

    const error = refusal('PAYMENT_FAILED')
    wallet.payInvoice.mockRejectedValue(error)
    await expect(send(true, invoice)).rejects.toMatchObject(UNCONFIRMED)
    dismissPayment(unresolvedPayments('ana')[0])
    await expect(send(false, invoice)).rejects.toBe(error)
  })

  it('keeps the payment that another tab sent again meanwhile', async () => {
    const tab = async () => {
      vi.resetModules()
      const { payInvoice: payThere } = await import('@/lib/client/nwc/pay')
      return (again: boolean) =>
        payThere(NWC, invoice.bolt11, undefined, {
          account: 'ana',
          destination: 'bob@example.com',
          walletId: 'w1',
          again: warnedOf(again)
        })
    }
    const [here, there] = [await tab(), await tab()]
    const answers: ((error: Error) => void)[] = []
    wallet.payInvoice.mockImplementation(
      () => new Promise((_, reject) => answers.push(reject))
    )
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    const first = here(false).catch(error => error)
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    const second = there(true).catch(error => error)
    await vi.waitFor(() => expect(answers).toHaveLength(2))

    answers[0](refusal('PAYMENT_FAILED'))
    await expect(first).resolves.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toHaveLength(1)

    // One that was never sent takes back only itself.
    const offline = new Nip47NetworkError('offline', 'OTHER')
    answers[1](offline)
    await expect(second).resolves.toBe(offline)
    expect(unresolvedPayments('ana')).toMatchObject([
      { attempts: [expect.any(String)] }
    ])
  })

  it('takes a new warning when another was sent since the first', async () => {
    const shown = stored({ to: destinationDigest('bob@example.com') })
    wallet.payInvoice.mockImplementation(pays)
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'pending' }))
    const go = (bolt11: string) =>
      payInvoice(NWC, bolt11, undefined, {
        account: 'ana',
        destination: 'bob@example.com',
        walletId: 'w1',
        again: shown.attempts
      })
    // The same invoice from another tab, and then another invoice.
    saveUnresolvedPayment({ ...shown, attempts: ['1', '2'] })
    await expect(go(invoice.bolt11)).rejects.toMatchObject(UNCONFIRMED)
    await expect(go(issue().bolt11)).rejects.toMatchObject(UNCONFIRMED)
    saveUnresolvedPayment(shown)
    const other = stored({ id: 'other', to: shown.to, attempts: ['3'] })
    await expect(go(issue().bolt11)).rejects.toMatchObject(UNCONFIRMED)
    await expect(
      payWithWebLn({ sendPayment: vi.fn() }, issue().bolt11, {
        account: 'ana',
        destination: 'bob@example.com',
        again: shown.attempts
      })
    ).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).not.toHaveBeenCalled()

    dismissPayment(other)
    await go(issue().bolt11)
    expect(wallet.payInvoice).toHaveBeenCalledOnce()
  })

  it('is found after a reload, by the wallet that was asked', async () => {
    stored()
    for (const broken of ['{broken', 'null', '{}']) {
      window.localStorage.setItem(
        `lawallet-unresolved-payment:ana:${broken}`,
        broken
      )
    }
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'settled',
      preimage: invoice.preimage
    })
    const from = (walletId: string) =>
      payInvoice(NWC, invoice.bolt11, undefined, { account: 'ana', walletId })

    await expect(from('w2')).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.lookupInvoice).not.toHaveBeenCalled()
    await expect(from('w1')).resolves.toMatchObject({
      preimage: invoice.preimage
    })
    expect(wallet.payInvoice).not.toHaveBeenCalled()
  })

  it('is still on record after signing out', async () => {
    stored()
    await clearSessionCaches()
    expect(unresolvedPayments('ana')).toHaveLength(1)
  })

  it('is recorded when storage is not available', async () => {
    blockStorage('localStorage', ['getItem', 'setItem', 'removeItem', 'key'])
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    unresolvedPayments('ana').forEach(dismissPayment)
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it('keeps what a full storage refused over what it has', async () => {
    const payment = stored()
    blockStorage('localStorage', ['setItem'])
    saveUnresolvedPayment({ ...payment, attempts: ['1', '2'] })
    expect(unresolvedPayments('ana')).toMatchObject([{ attempts: ['1', '2'] }])
    unresolvedPayments('ana').forEach(dismissPayment)
  })

  it('is forgotten a month after it warns of nothing and cannot be paid', () => {
    const old = { expiresAt: Date.now() - 31 * 24 * HOUR, sentAt: 1 }
    const others = ['closed', 'passed', 'open', 'valid', 'recent', 'lately']
    others.forEach(id =>
      stored({
        id,
        ...(id === 'valid' ? { sentAt: 1 } : old),
        ...(id === 'recent' && { sentAt: Date.now() }),
        ...(id === 'lately' && { expiresAt: Date.now() - 29 * 24 * HOUR }),
        ...(id === 'open' ? {} : { attempts: [], failures: [1] }),
        ...(id === 'passed' && { attempts: ['1'], passed: true })
      })
    )
    stored()
    const left = Object.keys({ ...window.localStorage }).join()
    expect(others.filter(id => left.includes(id))).toEqual([
      'open',
      'valid',
      'recent',
      'lately'
    ])
  })
})

describe('an invoice that is already paid', () => {
  const order = { destination: 'bob@example.com', orderId: 'swap-1' }
  /** Another tab pays the invoice while this one waits for its wallet. */
  const paidElsewhere = (error: Error) => async () => {
    paymentMade(stored({ account: 'eve', walletId: 'w2' }))
    throw error
  }

  it('is not sent again, by any wallet or account', async () => {
    wallet.payInvoice.mockImplementation(pays)
    await send(false, invoice)

    await expect(send(true, invoice)).rejects.toMatchObject(ALREADY_PAID)
    await expect(pay('nostr+walletconnect://other')).rejects.toMatchObject(
      ALREADY_PAID
    )
    const extension = { sendPayment: vi.fn() }
    await expect(
      payWithWebLn(extension, invoice.bolt11, {})
    ).rejects.toMatchObject(ALREADY_PAID)
    await expect(
      payWithWebLn(extension, invoice.bolt11, order)
    ).rejects.toMatchObject(ALREADY_PAID)
    expect(extension.sendPayment).not.toHaveBeenCalled()
    expect(wallet.payInvoice).toHaveBeenCalledOnce()
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it.each([
    ['does not know it', 'PAYMENT_FAILED', null],
    ['has no balance left for it', 'INSUFFICIENT_BALANCE', null],
    ['lists the refusal as failed', 'PAYMENT_FAILED', { state: 'failed' }]
  ])('is not called unpaid by a wallet that %s', async (_, code, listed) => {
    if (listed) wallet.lookupInvoice.mockResolvedValue(lookedUp(listed))
    else wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    wallet.payInvoice.mockImplementation(paidElsewhere(refusal(code)))
    await expect(send(false, invoice)).rejects.toMatchObject(ALREADY_PAID)
  })

  it('gives the proof for its order again when the wallet has it', async () => {
    paymentMade(stored())
    const { preimage } = invoice
    wallet.lookupInvoice.mockResolvedValue(
      lookedUp({ state: 'settled', preimage, fees_paid: 3000 })
    )
    await expect(
      payInvoice(NWC, invoice.bolt11, undefined, order)
    ).resolves.toEqual({ preimage, feesPaidSats: 3 })
    // Without an order nobody waits for it, and nothing is paid now.
    await expect(pay()).rejects.toMatchObject(ALREADY_PAID)
    expect(wallet.payInvoice).not.toHaveBeenCalled()

    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(
      payInvoice(NWC, invoice.bolt11, undefined, order)
    ).rejects.toMatchObject(ALREADY_PAID)
    expect(wallet.payInvoice).not.toHaveBeenCalled()
  })

  it.each([
    ['rules the payment out', 'NOT_FOUND'],
    ['cannot tell', 'NOT_IMPLEMENTED']
  ])('ends a check, also when the wallet %s', async (_, code) => {
    paymentMade(stored({ account: 'eve' }))
    const expiresAt = Date.now() - 2 * HOUR
    const open = stored({ expiresAt, sentAt: expiresAt })
    wallet.lookupInvoice.mockRejectedValue(refusal(code))
    await expect(checkPayment(open, async () => NWC)).resolves.toEqual({
      preimage: '',
      feesPaidSats: 0
    })
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it('ends what other wallets left open on it, and passes the rest', () => {
    stored({ walletId: 'w2' })
    stored({ id: 'other' })
    paymentMade(stored())
    expect(unresolvedPayments('ana')).toMatchObject([
      { id: 'other', passed: true }
    ])
  })

  it('is remembered by its hash and a date only, until a month later', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const expiresAt = Date.now() + HOUR
      paymentMade(stored({ expiresAt }))
      const until = expiresAt + 30 * 24 * HOUR
      expect({ ...window.localStorage }).toEqual({
        [`lawallet-paid-invoice:${invoice.paymentHash}`]: String(until)
      })
      // Whatever is paid later clears what is old.
      vi.setSystemTime(until - 1)
      paymentMade(stored({ id: 'ab'.repeat(32) }))
      expect(wasInvoicePaid(invoice.paymentHash)).toBe(true)
      vi.setSystemTime(until)
      paymentMade(stored({ id: 'ab'.repeat(32) }))
      expect(wasInvoicePaid(invoice.paymentHash)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is remembered after signing out, and not when it could not be read', async () => {
    paymentMade(stored())
    paymentMade(stored({ id: 'lnbc1unreadable' }))
    await clearSessionCaches()
    expect(Object.keys({ ...window.localStorage })).toEqual([
      `lawallet-paid-invoice:${invoice.paymentHash}`
    ])
  })
})

describe('the word of the user', () => {
  it('ends the attempts they were shown, and makes failures no proof', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'pending' }))
    await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)
    dismissPayment(unresolvedPayments('ana')[0])
    expect(unresolvedPayments('ana')).toEqual([])

    // The wallet may be speaking of the first attempt.
    wallet.lookupInvoice.mockResolvedValue(lookedUp({ state: 'failed' }))
    await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  })

  it('does not reach an attempt sent since, nor one that is over', () => {
    const shown = stored()
    saveUnresolvedPayment({ ...shown, attempts: ['1', '2'] })
    dismissPayment(shown)
    expect(unresolvedPayments('ana')).toMatchObject([{ attempts: ['2'] }])
    dismissPayment({ ...shown, id: 'gone' })
    expect(unresolvedPayments('ana')).toHaveLength(1)
  })
})

describe('payWithWebLn', () => {
  const extension = { sendPayment: vi.fn() }
  const order = {
    account: 'ana',
    destination: 'bob@example.com',
    orderId: 'swap-1'
  }
  const push = (again = false, made = invoice) =>
    payWithWebLn(extension, made.bolt11, { ...order, again: warnedOf(again) })
  beforeEach(() => {
    extension.sendPayment.mockReset()
  })

  it('returns the preimage and leaves nothing on record', async () => {
    extension.sendPayment.mockImplementation(async () => {
      expect(unresolvedPayments('ana')).toMatchObject([
        { id: invoice.paymentHash, walletId: null, orderId: 'swap-1' }
      ])
      return { preimage: invoice.preimage }
    })
    await expect(push()).resolves.toEqual({
      preimage: invoice.preimage,
      feesPaidSats: 0
    })
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it.each([
    ['times out', async () => Promise.reject(new Error('timeout'))],
    [
      'had its prompt closed',
      async () => Promise.reject(new Error('Prompt was closed'))
    ],
    // Alby's text, also when its prompt is canceled after a payment failed.
    [
      'says that the user rejected it',
      async () => Promise.reject(new Error('User rejected'))
    ],
    ['gives no preimage', async () => ({})],
    ['gives another preimage', async () => ({ preimage: 'ab'.repeat(32) })],
    ['gives nothing', async () => undefined]
  ])('stays unconfirmed when the extension %s', async (_, answer) => {
    extension.sendPayment.mockImplementation(answer)
    await expect(push()).rejects.toMatchObject(UNCONFIRMED)
    await expect(push(false, signedInvoice())).rejects.toMatchObject(
      UNCONFIRMED
    )
    expect(extension.sendPayment).toHaveBeenCalledOnce()

    // Nor from a wallet, and nobody can be asked about it.
    await expect(
      payInvoice(NWC, invoice.bolt11, undefined, { ...order, walletId: 'w1' })
    ).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).not.toHaveBeenCalled()
    await expect(
      checkPayment(unresolvedPayments('ana')[0], async () => NWC)
    ).rejects.toMatchObject(UNCONFIRMED)
  })

  it('is one payment for two calls at once', async () => {
    extension.sendPayment.mockResolvedValue({ preimage: invoice.preimage })
    await Promise.all([push(), push()])
    expect(extension.sendPayment).toHaveBeenCalledOnce()
  })
})

describe('checkPayment', () => {
  const connection = vi.fn(async () => NWC)

  it('does not take an answer from before the payment reached the wallet', async () => {
    // This tab asks while the request of the other is on its way.
    let answer!: (error: Error) => void
    wallet.lookupInvoice
      .mockReturnValueOnce(new Promise((_, reject) => (answer = reject)))
      .mockResolvedValue(lookedUp({ state: 'pending' }))
    let refuse!: (error: Error) => void
    wallet.payInvoice.mockReturnValue(
      new Promise((_, reject) => (refuse = reject))
    )
    const sent = send(false, invoice).catch(error => error)
    await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
    vi.resetModules()
    const elsewhere = await import('@/lib/client/nwc/pay')
    const checked = elsewhere
      .checkPayment(unresolvedPayments('ana')[0], connection)
      .catch(error => error)
    await vi.waitFor(() => expect(wallet.lookupInvoice).toHaveBeenCalled())

    // The wallet calls it failed and still has it in flight.
    refuse(refusal('PAYMENT_FAILED'))
    await expect(sent).resolves.toMatchObject(UNCONFIRMED)
    answer(refusal('NOT_FOUND'))
    await expect(checked).resolves.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toHaveLength(1)
  })

  it('dates an attempt when it is sent, not when it was asked for', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const over = Date.now() - 2 * HOUR
      stored({ expiresAt: over, sentAt: over })
      // The device sleeps during the lookup that comes before paying.
      wallet.lookupInvoice.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 2 * HOUR)
        throw refusal('NOT_FOUND')
      })
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
      await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)
      expect(wallet.payInvoice).toHaveBeenCalledOnce()
      expect(unresolvedPayments('ana')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not take an answer from before the latest attempt', async () => {
    const payment = stored()
    let answer!: (tx: object) => void
    wallet.lookupInvoice.mockReturnValue(
      new Promise(resolve => (answer = resolve))
    )
    const checked = checkPayment(payment, connection).catch(error => error)
    await vi.waitFor(() => expect(wallet.lookupInvoice).toHaveBeenCalled())
    stored({ attempts: ['2'] })
    answer(lookedUp({ state: 'failed' }))
    await expect(checked).resolves.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toHaveLength(1)
  })

  it('does not take a refused repeat for the end of the first attempt', async () => {
    const before = stored({ to: destinationDigest('bob@example.com') })
    let refuse!: (error: Error) => void
    wallet.payInvoice.mockReturnValue(
      new Promise((_, reject) => (refuse = reject))
    )
    const sent = send(true, invoice).catch(error => error)
    await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
    const checked = checkPayment(before, connection).catch(error => error)
    refuse(refusal('INSUFFICIENT_BALANCE'))
    await expect(checked).resolves.toMatchObject(UNCONFIRMED)
    await sent
    expect(unresolvedPayments('ana')).toMatchObject([{ attempts: ['1'] }])
  })

  it('asks the wallet on record after a reload, and never pays', async () => {
    const payment = stored()
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'settled',
      preimage: invoice.preimage
    })
    await expect(checkPayment(payment, connection)).resolves.toMatchObject({
      preimage: invoice.preimage
    })
    expect(connection).toHaveBeenCalledWith('w1')
    expect(wallet.payInvoice).not.toHaveBeenCalled()
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it.each([
    ['before the invoice expires', HOUR, -2 * HOUR, false],
    ['less than an hour after it expired', -HOUR + 60_000, -2 * HOUR, false],
    ['more than an hour after it expired', -HOUR - 60_000, -2 * HOUR, true],
    // The invoice only looks expired: this device's clock is ahead.
    ['less than an hour after sending it', -3 * HOUR, -HOUR + 60_000, false]
  ])(
    'weighs a payment the wallet does not know %s',
    async (_, expiresIn, sentIn, ruledOut) => {
      const payment = stored({
        expiresAt: Date.now() + expiresIn,
        sentAt: Date.now() + sentIn
      })
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))

      const result = checkPayment(payment, connection)
      if (ruledOut) await expect(result).resolves.toBeNull()
      else await expect(result).rejects.toMatchObject(UNCONFIRMED)
      expect(unresolvedPayments('ana')).toHaveLength(ruledOut ? 0 : 1)
    }
  )

  it('keeps the record when no wallet can be asked', async () => {
    await expect(
      checkPayment(stored({ walletId: null }), connection)
    ).rejects.toMatchObject(UNCONFIRMED)
    await expect(
      checkPayment(stored(), async () => Promise.reject(new Error('offline')))
    ).rejects.toThrow('offline')
    expect(unresolvedPayments('ana')).toHaveLength(2)
  })

  it.each([
    ['pays', null],
    ['refuses', refusal('INSUFFICIENT_BALANCE')]
  ])(
    'waits for the running payment, which the wallet %s',
    async (_, refused) => {
      const { preimage } = invoice
      let settle = () => {}
      wallet.payInvoice.mockReturnValue(
        new Promise((resolve, reject) => {
          settle = () => (refused ? reject(refused) : resolve({ preimage }))
        })
      )
      const sent = send(false, invoice).catch(() => null)
      await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
      const checked = checkPayment(unresolvedPayments('ana')[0], connection)
      settle()

      await expect(checked).resolves.toEqual(
        refused ? null : { preimage, feesPaidSats: 0 }
      )
      await sent
      expect(wallet.lookupInvoice).not.toHaveBeenCalled()
    }
  )
})
