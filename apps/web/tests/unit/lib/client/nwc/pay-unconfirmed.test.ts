import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Nip47NetworkError,
  Nip47ReplyTimeoutError,
  Nip47UnsupportedEncryptionError,
  Nip47WalletError
} from '@getalby/sdk'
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
  saveUnresolvedPayment,
  unresolvedPayments,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'

const NWC = 'nostr+walletconnect://payer'
const timeout = () => new Nip47ReplyTimeoutError('reply timeout: x', 'INTERNAL')
const refusal = (code: string) => new Nip47WalletError(`wallet: ${code}`, code)
const UNCONFIRMED = { name: 'PaymentUnconfirmedError' }

const HOUR = 3600_000

let invoice: ReturnType<typeof signedInvoice>
const pay = (nwc = NWC) => payInvoice(nwc, invoice.bolt11)
/** A payment to an address by a signed-in account. */
const send = (again = false, made = signedInvoice()) =>
  payInvoice(NWC, made.bolt11, undefined, {
    account: 'ana',
    destination: 'bob@example.com',
    walletId: 'w1',
    again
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
    ...over
  }
  saveUnresolvedPayment(payment)
  return payment
}

beforeEach(() => {
  window.localStorage.clear()
  invoice = signedInvoice()
  wallet.payInvoice.mockReset()
  wallet.lookupInvoice.mockReset()
  getNwcClient.mockReset().mockResolvedValue(wallet)
})

describe('payInvoice', () => {
  it('returns what the wallet answered, without a lookup', async () => {
    wallet.payInvoice.mockResolvedValue({ preimage: 'ab', fees_paid: 2500 })

    await expect(pay()).resolves.toEqual({ preimage: 'ab', feesPaidSats: 2 })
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
    wallet.lookupInvoice.mockResolvedValue(tx)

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
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'failed',
      created_at: Math.floor(Date.now() / 1000)
    })
    await expect(pay()).rejects.toBe(error)

    // The same record says nothing about the second attempt.
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(2)
  })

  it('does not take the failure of an older attempt for this one', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValue({
      type: 'outgoing',
      state: 'failed',
      created_at: Math.floor(Date.now() / 1000) - 120
    })
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
  })

  it('believes a wallet that rejected the payment only when its records agree', async () => {
    const error = refusal('PAYMENT_FAILED')
    wallet.payInvoice.mockRejectedValue(error)
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(pay()).rejects.toBe(error)

    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_IMPLEMENTED'))
    await expect(pay()).rejects.toMatchObject(UNCONFIRMED)
  })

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
    const [first, second] = [pay(), pay('nostr+walletconnect://other')]
    await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
    answer({ preimage: 'ab' })

    await expect(first).resolves.toMatchObject({ preimage: 'ab' })
    await expect(second).resolves.toMatchObject({ preimage: 'ab' })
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
    wallet.payInvoice.mockImplementation(async () => {
      seen = JSON.stringify({ ...window.localStorage })
      return { preimage: 'ab' }
    })
    const made = signedInvoice()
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
    const first = signedInvoice()
    await expect(send(false, first)).rejects.toMatchObject(UNCONFIRMED)

    wallet.payInvoice.mockResolvedValue({ preimage: 'ab' })
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)
    expect(wallet.payInvoice).toHaveBeenCalledTimes(1)

    // On purpose; the first one still has no outcome.
    await expect(send(true)).resolves.toMatchObject({ preimage: 'ab' })
    expect(unresolvedPayments('ana').map(p => p.id)).toEqual([
      first.paymentHash
    ])
  })

  it('does not hold back another account or another destination', async () => {
    wallet.payInvoice.mockRejectedValueOnce(timeout())
    wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
    await expect(send()).rejects.toMatchObject(UNCONFIRMED)

    wallet.payInvoice.mockResolvedValue({ preimage: 'ab' })
    const { bolt11 } = signedInvoice()
    await payInvoice(NWC, bolt11, undefined, {
      account: 'eva',
      destination: 'bob@example.com'
    })
    await payInvoice(NWC, signedInvoice().bolt11, undefined, {
      account: 'ana',
      destination: 'carol@example.com'
    })
    expect(wallet.payInvoice).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['refused', refusal('INSUFFICIENT_BALANCE')],
    ['never sent', new Nip47NetworkError('offline', 'OTHER')]
  ])(
    'keeps the first attempt on record when a second is %s',
    async (_, error) => {
      wallet.payInvoice.mockRejectedValueOnce(timeout())
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
      await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)
      const before = unresolvedPayments('ana')

      wallet.payInvoice.mockRejectedValue(error)
      await expect(send(true, invoice)).rejects.toBe(error)
      expect(unresolvedPayments('ana')).toEqual(before)
    }
  )

  it('does not let one failure speak for two attempts', async () => {
    wallet.payInvoice.mockRejectedValue(timeout())
    wallet.lookupInvoice.mockResolvedValueOnce({ state: 'pending' })
    await expect(send(false, invoice)).rejects.toMatchObject(UNCONFIRMED)

    wallet.lookupInvoice.mockResolvedValue({ state: 'failed' })
    await expect(send(true, invoice)).rejects.toMatchObject(UNCONFIRMED)
    expect(unresolvedPayments('ana')).toMatchObject([{ repeated: true }])
  })

  it('is found after a reload, by the wallet that was asked', async () => {
    stored()
    window.localStorage.setItem('lawallet-unresolved-payment:ana:x', '{broken')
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
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError')
      })
    try {
      wallet.payInvoice.mockRejectedValue(timeout())
      wallet.lookupInvoice.mockRejectedValue(refusal('NOT_FOUND'))
      await expect(send()).rejects.toMatchObject(UNCONFIRMED)
      await expect(send()).rejects.toMatchObject(UNCONFIRMED)
      expect(wallet.payInvoice).toHaveBeenCalledTimes(1)
    } finally {
      setItem.mockRestore()
    }
  })
})

describe('payWithWebLn', () => {
  const extension = { sendPayment: vi.fn() }
  const paid = { preimage: 'ab' }
  const order = {
    account: 'ana',
    destination: 'bob@example.com',
    orderId: 'swap-1'
  }
  const push = (again = false, made = invoice) =>
    payWithWebLn(extension, made.bolt11, { ...order, again })
  beforeEach(() => {
    extension.sendPayment.mockReset()
  })

  it('returns the preimage and leaves nothing on record', async () => {
    extension.sendPayment.mockImplementation(async () => {
      expect(unresolvedPayments('ana')).toMatchObject([
        { id: invoice.paymentHash, walletId: null, orderId: 'swap-1' }
      ])
      return paid
    })
    await expect(push()).resolves.toEqual({ ...paid, feesPaidSats: 0 })
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it.each([
    ['times out', async () => Promise.reject(new Error('timeout'))],
    [
      'had its prompt closed',
      async () => Promise.reject(new Error('Prompt was closed'))
    ],
    ['gives no preimage', async () => ({})],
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

  it.each([
    new Error('User rejected'),
    Object.assign(new Error('no'), { name: 'RejectionError' })
  ])('is ruled out when the user rejects it: %s', async rejection => {
    extension.sendPayment.mockRejectedValueOnce(rejection)
    await expect(push()).rejects.toBe(rejection)
    expect(unresolvedPayments('ana')).toEqual([])
  })

  it('keeps an earlier attempt on record when the next is rejected', async () => {
    extension.sendPayment.mockRejectedValueOnce(new Error('timeout'))
    await expect(push()).rejects.toMatchObject(UNCONFIRMED)
    const [first] = unresolvedPayments('ana')

    extension.sendPayment.mockRejectedValueOnce(new Error('User rejected'))
    await expect(push(true)).rejects.toThrow('User rejected')
    expect(unresolvedPayments('ana')).toEqual([first])
  })

  it('is one payment for two calls at once', async () => {
    extension.sendPayment.mockResolvedValue(paid)
    await Promise.all([push(), push()])
    expect(extension.sendPayment).toHaveBeenCalledOnce()
  })
})

describe('checkPayment', () => {
  const connection = vi.fn(async () => NWC)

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
    ['before the invoice expires', HOUR, false],
    ['less than an hour after it expired', -HOUR + 60_000, false],
    ['more than an hour after it expired', -HOUR - 60_000, true]
  ])(
    'weighs a payment the wallet does not know %s',
    async (_, expiresIn, ruledOut) => {
      const payment = stored({ expiresAt: Date.now() + expiresIn })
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
    ['pays', { preimage: 'ab' }, { preimage: 'ab', feesPaidSats: 0 }],
    ['refuses', refusal('INSUFFICIENT_BALANCE'), null]
  ])(
    'waits for the running payment, which the wallet %s',
    async (_, answer, outcome) => {
      let settle = () => {}
      wallet.payInvoice.mockReturnValue(
        new Promise((resolve, reject) => {
          settle = () =>
            answer instanceof Error ? reject(answer) : resolve(answer)
        })
      )
      const sent = send().catch(() => null)
      await vi.waitFor(() => expect(wallet.payInvoice).toHaveBeenCalled())
      const checked = checkPayment(unresolvedPayments('ana')[0], connection)
      settle()

      await expect(checked).resolves.toEqual(outcome)
      await sent
      expect(wallet.lookupInvoice).not.toHaveBeenCalled()
    }
  )
})
