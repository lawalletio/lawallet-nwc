import { beforeEach, describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  receiveActions,
  resetAllFlows,
  sendActions,
  useReceiveFlow,
  useSendFlow,
  useWithdrawFlow,
  withdrawActions,
  type ResolvedRecipient
} from '@/lib/client/wallet-flow-store'

const recipient = (address: string): ResolvedRecipient => ({
  raw: address,
  destination: {
    kind: 'lnurl-pay',
    address,
    username: address.split('@')[0],
    host: 'example.com',
    lnurlpUrl: `https://example.com/.well-known/lnurlp/${address.split('@')[0]}`
  }
})

const RESULT = {
  preimage: 'aa',
  feesPaidSats: 1,
  amountSats: 100,
  recipient: 'satoshi@example.com',
  paymentHash: 'hash',
  destination: 'satoshi@example.com',
  comment: null,
  settledAt: 1
}

const VOUCHER = {
  callback: 'https://voucher.example/cb',
  k1: 'k1',
  defaultDescription: 'Voucher',
  minWithdrawableSats: 10,
  maxWithdrawableSats: 500,
  host: 'voucher.example'
}

beforeEach(() => {
  act(() => resetAllFlows())
})

describe('send flow', () => {
  it('starts empty', () => {
    expect(renderHook(() => useSendFlow()).result.current).toEqual({
      recipient: null,
      amountSats: null,
      comment: '',
      result: null,
      error: null
    })
  })

  it('drops the note written for the previous payee when the recipient changes', () => {
    const { result } = renderHook(() => useSendFlow())
    act(() => {
      sendActions.setRecipient(recipient('alice@example.com'))
      sendActions.setComment('happy birthday Alice')
      sendActions.setError('previous failure')
    })

    act(() => sendActions.setRecipient(recipient('bob@example.com')))

    expect(result.current.recipient?.raw).toBe('bob@example.com')
    expect(result.current.comment).toBe('')
    expect(result.current.error).toBeNull()
  })

  it('clears a previous error when the amount changes or the payment succeeds', () => {
    const { result } = renderHook(() => useSendFlow())

    act(() => sendActions.setError('Payment failed'))
    expect(result.current.error).toBe('Payment failed')

    act(() => sendActions.setAmount(100))
    expect(result.current).toMatchObject({ amountSats: 100, error: null })

    act(() => sendActions.setError('Payment failed'))
    act(() => sendActions.setResult(RESULT))
    expect(result.current).toMatchObject({ result: RESULT, error: null })
  })

  it('keeps the recipient and amount when a payment fails, so the screen can show what was attempted', () => {
    const { result } = renderHook(() => useSendFlow())
    act(() => {
      sendActions.setRecipient(recipient('alice@example.com'))
      sendActions.setAmount(100)
      sendActions.setError('Payment failed')
    })

    expect(result.current.recipient?.raw).toBe('alice@example.com')
    expect(result.current.amountSats).toBe(100)
  })

  it('forgets the paid invoice and its result on reset, leaving the other flows alone', () => {
    const send = renderHook(() => useSendFlow())
    const receive = renderHook(() => useReceiveFlow())
    act(() => {
      sendActions.setRecipient(recipient('alice@example.com'))
      sendActions.setResult(RESULT)
      receiveActions.setAmount(50)
    })

    act(() => sendActions.reset())

    expect(send.result.current.recipient).toBeNull()
    expect(send.result.current.result).toBeNull()
    expect(receive.result.current.amountSats).toBe(50)
  })
})

describe('receive flow', () => {
  const INVOICE = {
    bolt11: 'lnbc1invoice',
    paymentHash: 'hash',
    amountSats: 50,
    description: 'coffee',
    expiresAt: null
  }

  it('holds the amount, memo and minted invoice, clearing an error when the input changes', () => {
    const { result } = renderHook(() => useReceiveFlow())

    act(() => {
      receiveActions.setError('Wallet offline')
      receiveActions.setDescription('coffee')
    })
    expect(result.current).toMatchObject({
      description: 'coffee',
      error: 'Wallet offline'
    })

    act(() => receiveActions.setAmount(50))
    expect(result.current.error).toBeNull()

    act(() => {
      receiveActions.setError('Wallet offline')
      receiveActions.setInvoice(INVOICE)
    })
    expect(result.current).toMatchObject({ invoice: INVOICE, error: null })
  })

  it('records the preimage and time when the invoice is paid', () => {
    const { result } = renderHook(() => useReceiveFlow())
    act(() => receiveActions.setInvoice(INVOICE))

    act(() => receiveActions.markSettled('ff', 1_700_000_000_000))
    expect(result.current).toMatchObject({
      settledPreimage: 'ff',
      settledAt: 1_700_000_000_000,
      invoice: INVOICE
    })

    const before = Date.now()
    act(() => receiveActions.markSettled('ee'))
    expect(result.current.settledAt).toBeGreaterThanOrEqual(before)
  })

  it('forgets a paid invoice on reset so it cannot be shown as a new one', () => {
    const { result } = renderHook(() => useReceiveFlow())
    act(() => {
      receiveActions.setInvoice(INVOICE)
      receiveActions.markSettled('ff')
    })

    act(() => receiveActions.reset())

    expect(result.current).toEqual({
      amountSats: null,
      description: '',
      invoice: null,
      settledPreimage: null,
      settledAt: null,
      error: null
    })
  })
})

describe('withdraw flow', () => {
  it('defaults the amount to the voucher maximum', () => {
    const { result } = renderHook(() => useWithdrawFlow())

    act(() => withdrawActions.setParams(VOUCHER))

    expect(result.current).toEqual({
      params: VOUCHER,
      amountSats: 500,
      result: null,
      error: null
    })
  })

  it('starts a scanned voucher clean: no result or error from the previous claim', () => {
    const { result } = renderHook(() => useWithdrawFlow())
    act(() => {
      withdrawActions.setParams(VOUCHER)
      withdrawActions.setResult({ amountSats: 500, settled: true })
      withdrawActions.setError('Voucher already used')
    })

    act(() =>
      withdrawActions.setParams({ ...VOUCHER, maxWithdrawableSats: 80 })
    )

    expect(result.current).toMatchObject({
      amountSats: 80,
      result: null,
      error: null
    })

    act(() => withdrawActions.setParams(null))
    expect(result.current.amountSats).toBeNull()
  })

  it('distinguishes an accepted claim from a settled one', () => {
    const { result } = renderHook(() => useWithdrawFlow())
    act(() => {
      withdrawActions.setParams(VOUCHER)
      withdrawActions.setAmount(120)
      withdrawActions.setError('slow')
    })

    act(() => withdrawActions.setResult({ amountSats: 120, settled: false }))

    expect(result.current).toMatchObject({
      amountSats: 120,
      result: { amountSats: 120, settled: false },
      error: null
    })

    act(() => withdrawActions.reset())
    expect(result.current.params).toBeNull()
  })
})

describe('resetAllFlows', () => {
  it('wipes every flow at once', () => {
    const send = renderHook(() => useSendFlow())
    const receive = renderHook(() => useReceiveFlow())
    const withdraw = renderHook(() => useWithdrawFlow())
    act(() => {
      sendActions.setRecipient(recipient('alice@example.com'))
      receiveActions.setAmount(50)
      withdrawActions.setParams(VOUCHER)
    })

    act(() => resetAllFlows())

    expect(send.result.current.recipient).toBeNull()
    expect(receive.result.current.amountSats).toBeNull()
    expect(withdraw.result.current.params).toBeNull()
  })

  it('stops updating a screen that has unmounted', () => {
    const { result, unmount } = renderHook(() => useSendFlow())
    unmount()

    act(() => sendActions.setAmount(999))

    expect(result.current.amountSats).toBeNull()
  })
})
