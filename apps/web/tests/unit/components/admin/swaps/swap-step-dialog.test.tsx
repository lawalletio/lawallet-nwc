import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import { ACCOUNT, BOLT11, CBU, swapDto } from '@/tests/helpers/swap-ui-fixtures'

vi.mock('@/components/admin/swaps/bull-receipt', () => ({
  BullReceipt: ({ swapId }: { swapId: string }) => <p>Receipt of {swapId}</p>
}))
vi.mock('@/components/admin/swaps/onchain-pay', async original => ({
  ...(await original<object>()),
  SwapDeposit: () => <p>Deposit form</p>
}))

import {
  SwapStepDialog,
  type StepState,
  type TimelineStep
} from '@/components/admin/swaps/swap-step-dialog'
import {
  swapPhase,
  type BankAccount,
  type Swap
} from '@/components/admin/swaps/swap-shared'

const RECEIPT = 'https://wapu.test/receipts/1.png'

function open(
  step: TimelineStep,
  overrides: Partial<Swap> = {},
  props: { state?: StepState; account?: BankAccount | null } = {}
) {
  const swap = swapDto(overrides)
  const onClose = vi.fn()
  render(
    <SwapStepDialog
      step={step}
      state={props.state ?? 'active'}
      swap={swap}
      phase={swapPhase(swap)}
      account={props.account ?? null}
      onClose={onClose}
    />
  )
  return { onClose, user: userEvent.setup() }
}
/** What stands beside `label` in the details. */
const row = (label: string) =>
  screen.queryByText(label, { selector: 'dt' })?.nextElementSibling?.textContent

afterEach(() => vi.restoreAllMocks())

describe('SwapStepDialog', () => {
  it.each([
    ['done', 'Done'],
    ['active', 'In progress'],
    ['pending', 'Not yet'],
    ['failed', 'Did not happen']
  ] as const)('says that a step is %s', (state, label) => {
    open('order', {}, { state })
    expect(screen.getByText(label)).toBeVisible()
  })

  it('closes', async () => {
    const { user, onClose } = open('order')
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })

  it.each([
    ['wapu', 'dep-1', 'https://wapu.app'],
    ['bullbitcoin', 'bull-9', 'https://www.bullbitcoin.com']
  ] as const)(
    'names the order of %s and its provider',
    (provider, externalId, site) => {
      open('order', { provider, externalId })
      expect(row('Provider order')).toBe(externalId)
      expect(row('LaWallet order')).toBe('swap-1')
      expect(row('Amount')).toMatch(/10[.,]000/)
      expect(screen.getByRole('link', { name: /Website/ })).toHaveAttribute(
        'href',
        site
      )
    }
  )
})

describe('SwapStepDialog: the payment', () => {
  const qr = () =>
    screen.queryByRole('link', { name: 'Open invoice in a Lightning wallet' })

  it('can still be made while the order waits for it', () => {
    open('payment', { paymentHash: 'f'.repeat(64) })
    expect(qr()).toHaveAttribute('href', `lightning:${BOLT11}`)
    expect(row('Status')).toBe('Waiting for payment')
    expect(row('Payment hash')).toBe('f'.repeat(64))
    expect(row('Expires')).toBeUndefined()
  })

  it.each([
    ['paid', { paidAt: '2026-08-10T11:02:00.000Z' }, /^Paid .+/],
    ['delivered', { status: 'COMPLETED' as const }, /^Paid$/],
    ['expired', { status: 'EXPIRED' as const }, /^No payment seen$/],
    ['canceled', { status: 'CANCELED' as const }, /^No payment seen$/]
  ])('cannot be made again when the order is %s', (_, overrides, status) => {
    open('payment', overrides)
    expect(qr()).toBeNull()
    expect(row('Status')).toMatch(status)
  })

  const onchain = {
    network: 'bitcoin' as const,
    bolt11: null,
    payinAddress: 'bc1qdeposit'
  }
  it('gives the address of an on-chain order, with the way to pay it', () => {
    open('payment', {
      ...onchain,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    })
    expect(screen.getByText('Deposit form')).toBeVisible()
    expect(row('Address')).toBe('bc1qdeposit')
    expect(row('Status')).toBe('Waiting for the transaction')
    expect(row('Send before')).toBeTruthy()
  })

  it('does not ask for a second deposit once it was sent', () => {
    open('payment', { ...onchain, paidAt: '2026-08-10T11:02:00.000Z' })
    expect(screen.queryByText('Deposit form')).toBeNull()
    expect(row('Status')).toMatch(/^Sent .+/)
  })
})

describe('SwapStepDialog: the bank transfer', () => {
  it('names the account when it is known', () => {
    open('transfer', {}, { account: ACCOUNT })
    expect(screen.getByText(/Mercado Pago/)).toBeVisible()
    expect(row('Recipient')).toBeUndefined()
  })

  it('else says where the pesos go', () => {
    open('transfer', {
      holderName: null,
      destination: CBU,
      providerStatus: 'processing'
    })
    expect(row('Recipient')).toBe('—')
    expect(row('Destination')).toBe(CBU)
    expect(row('Provider status')).toBe('processing')
  })
})

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*'
}

describe('SwapStepDialog: the delivery', () => {
  const delivered = { status: 'COMPLETED' as const, receiptUrl: RECEIPT }

  it('says that the pesos did not arrive yet', () => {
    open('delivered', { paidAt: '2026-08-10T11:02:00.000Z' })
    expect(screen.getByText(/^Not delivered yet\. Transfers/)).toBeVisible()
    expect(row('Delivered')).toBeUndefined()
  })

  it.each([
    ['its own receipt', 'bullbitcoin', 'Receipt of swap-1'],
    ['that there is none', 'wapu', /didn’t send a bank receipt/]
  ] as const)('without a file, shows %s', (_, provider, text) => {
    open('delivered', { status: 'COMPLETED', provider })
    expect(screen.getByText(text)).toBeVisible()
    expect(row('To')).toBe('Juan Perez')
  })

  it('hides a receipt whose picture does not load, not the way to it', () => {
    open('delivered', delivered)
    fireEvent.error(screen.getByAltText('Bank transfer receipt'))
    expect(screen.queryByAltText('Bank transfer receipt')).toBeNull()
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      RECEIPT
    )
  })

  describe('saving the receipt', () => {
    let saved: { name: string; href: string }[]
    beforeEach(() => {
      saved = []
      // Another origin: the browser asks first.
      server.use(
        http.options(
          RECEIPT,
          () => new HttpResponse(null, { status: 204, headers: CORS })
        )
      )
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
        function (this: HTMLAnchorElement) {
          saved.push({ name: this.download, href: this.href })
        }
      )
      Object.assign(URL, {
        createObjectURL: () => 'blob:receipt',
        revokeObjectURL: () => {}
      })
    })

    it('names the file after the order and its kind', async () => {
      server.use(
        http.get(RECEIPT, () =>
          HttpResponse.arrayBuffer(new Uint8Array([1]).buffer, {
            headers: {
              'Content-Type': 'image/jpeg',
              ...CORS
            }
          })
        )
      )
      const { user } = open('delivered', delivered)
      await user.click(screen.getByRole('button', { name: 'Download receipt' }))
      await waitFor(() =>
        expect(saved).toEqual([
          { name: 'bank-receipt-swap-1.jpeg', href: 'blob:receipt' }
        ])
      )
    })

    it('opens it instead when it cannot be read from here', async () => {
      server.use(
        http.get(
          RECEIPT,
          () => new HttpResponse(null, { status: 403, headers: CORS })
        )
      )
      const opened = vi.spyOn(window, 'open').mockReturnValue(null)
      const { user } = open('delivered', delivered)
      await user.click(screen.getByRole('button', { name: 'Download receipt' }))
      await waitFor(() =>
        expect(opened).toHaveBeenCalledWith(RECEIPT, '_blank', 'noopener')
      )
      expect(saved).toEqual([])
    })
  })
})
