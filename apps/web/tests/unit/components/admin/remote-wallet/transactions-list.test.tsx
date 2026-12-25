import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import {
  WalletTransactionDetail,
  ZapEventJson,
  type WalletTransactionZap
} from '@/components/admin/remote-wallet/transactions-list'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import type { NwcTransaction } from '@/lib/client/nwc'

// The zap request / receipt modals are covered by
// `admin/remote-wallet-transactions-list.test.tsx`; this file covers the
// payment itself, the receipt's other states and the copy actions.

const PAYMENT_HASH =
  '067e85bceebb1b471ba51f6d4a51a4b1f1d1c8942f23054444d178eafc0bf9dc'
const PREIMAGE =
  '9f2c1d7a3b5e4f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8'

function tx(overrides: Partial<NwcTransaction> = {}): NwcTransaction {
  return {
    type: 'incoming',
    amountSats: 2100,
    feesPaidSats: 0,
    description: 'Coffee',
    paymentHash: PAYMENT_HASH,
    preimage: null,
    settledAt: Date.parse('2026-08-02T12:00:00.000Z'),
    createdAt: Date.parse('2026-08-02T11:59:00.000Z'),
    ...overrides
  }
}

function zap(
  overrides: Partial<WalletTransactionZap> = {}
): WalletTransactionZap {
  return {
    request: { kind: 9734 },
    requestJson: '{"kind":9734}',
    receipt: null,
    receiptJson: null,
    receiptEventId: null,
    receiptPublishedAt: null,
    error: null,
    nextRetryAt: null,
    ...overrides
  }
}

function renderDetail(
  props: Partial<React.ComponentProps<typeof WalletTransactionDetail>> = {}
) {
  render(
    <Dialog open>
      <DialogContent>
        <WalletTransactionDetail tx={tx()} {...props} />
      </DialogContent>
    </Dialog>
  )
}

/** The value shown next to a label in the detail list. */
const detail = (label: string) =>
  within(screen.getByText(label).parentElement as HTMLElement)

beforeEach(() => {
  toast.success.mockReset()
  toast.error.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('WalletTransactionDetail', () => {
  describe('the payment', () => {
    it('shows a received payment as a credit with its memo', () => {
      renderDetail()

      expect(
        screen.getByRole('heading', { name: 'Received' })
      ).toBeInTheDocument()
      expect(
        screen.getByText(`+${(2100).toLocaleString()}`)
      ).toBeInTheDocument()
      expect(detail('Status').getByText('Settled')).toBeInTheDocument()
      expect(detail('Description').getByText('Coffee')).toBeInTheDocument()
    })

    it('shows a sent payment as a debit with the fee it cost', () => {
      renderDetail({
        tx: tx({ type: 'outgoing', amountSats: 5000, feesPaidSats: 12 })
      })

      expect(screen.getByRole('heading', { name: 'Sent' })).toBeInTheDocument()
      expect(
        screen.getByText(`−${(5000).toLocaleString()}`)
      ).toBeInTheDocument()
      expect(detail('Fee paid').getByText('12 sats')).toBeInTheDocument()
    })

    it('shows no fee line for a sent payment that cost none', () => {
      renderDetail({ tx: tx({ type: 'outgoing', feesPaidSats: 0 }) })

      expect(screen.queryByText('Fee paid')).toBeNull()
    })

    it('does not charge the receiver for the sender’s routing fee', () => {
      renderDetail({ tx: tx({ type: 'incoming', feesPaidSats: 7 }) })

      expect(screen.queryByText('Fee paid')).toBeNull()
    })

    it('marks an unsettled payment as pending', () => {
      renderDetail({ tx: tx({ settledAt: null }) })

      expect(detail('Status').getByText('Pending')).toBeInTheDocument()
      expect(screen.queryByText('Settled')).toBeNull()
    })

    it('leaves out the lines a payment has no value for', () => {
      renderDetail({
        tx: tx({ description: '', paymentHash: '', preimage: null })
      })

      expect(screen.queryByText('Description')).toBeNull()
      expect(screen.queryByText('Payment hash')).toBeNull()
      expect(screen.queryByText('Preimage')).toBeNull()
    })

    it('has no zap section for a payment that is not a zap', () => {
      renderDetail()

      expect(screen.queryByText('NIP-57 zap audit')).toBeNull()
    })
  })

  describe('copying proof of payment', () => {
    it('copies the payment hash and confirms it', async () => {
      const user = userEvent.setup()
      renderDetail()

      await user.click(
        screen.getByRole('button', { name: 'Copy Payment hash' })
      )

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Payment hash copied')
      )
      expect(await navigator.clipboard.readText()).toBe(PAYMENT_HASH)
    })

    it('copies the preimage, not the hash, from the preimage line', async () => {
      const user = userEvent.setup()
      renderDetail({ tx: tx({ preimage: PREIMAGE }) })

      await user.click(screen.getByRole('button', { name: 'Copy Preimage' }))

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Preimage copied')
      )
      expect(await navigator.clipboard.readText()).toBe(PREIMAGE)
    })

    it('says the copy failed when the clipboard is refused', async () => {
      const user = userEvent.setup()
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
        new DOMException('Write permission denied.', 'NotAllowedError')
      )
      renderDetail()

      await user.click(
        screen.getByRole('button', { name: 'Copy Payment hash' })
      )

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Copy failed')
      )
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  describe('the zap receipt', () => {
    it('says the artefacts are loading before they arrive', () => {
      renderDetail({ zapLoading: true })

      expect(screen.getByText('NIP-57 zap audit')).toBeInTheDocument()
      expect(screen.getByText('Loading zap artefacts…')).toBeInTheDocument()
      expect(screen.queryByText('Zap request')).toBeNull()
    })

    it('waits for settlement before a receipt exists, and offers nothing to open', () => {
      renderDetail({ zap: zap() })

      expect(
        screen.getByText('Awaiting listener-confirmed settlement')
      ).toBeInTheDocument()
      expect(screen.getByText('Pending')).toBeInTheDocument()
      expect(screen.queryByText('Published')).toBeNull()
      // The captured request can be opened; the missing receipt cannot.
      expect(
        screen.getByRole('button', { name: /Zap request/ })
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Zap receipt/ })).toBeNull()
    })

    it('shows why publishing the receipt failed', () => {
      renderDetail({ zap: zap({ error: 'relay rejected: rate-limited' }) })

      expect(
        screen.getByText('relay rejected: rate-limited')
      ).toBeInTheDocument()
      expect(screen.getByText('Pending')).toBeInTheDocument()
    })

    it('says a failed receipt will be retried, with the reason', () => {
      renderDetail({
        zap: zap({
          error: 'relay rejected: rate-limited',
          nextRetryAt: '2026-08-03T12:00:00.000Z'
        })
      })

      expect(
        screen.getByText(/^Retrying after .+: relay rejected: rate-limited$/)
      ).toBeInTheDocument()
    })

    it('reports a published receipt even when its publish time was not recorded', () => {
      renderDetail({
        zap: zap({
          receipt: { kind: 9735 },
          receiptJson: '{"kind":9735}',
          receiptEventId: 'receipt-event'
        })
      })

      expect(
        screen.getByText('Kind 9735 · published to requested relays')
      ).toBeInTheDocument()
      expect(screen.getByText('Published')).toBeInTheDocument()
    })

    it('opens the signed receipt as readable JSON', async () => {
      const user = userEvent.setup()
      renderDetail({
        zap: zap({
          receipt: { kind: 9735 },
          receiptJson: JSON.stringify({
            kind: 9735,
            tags: [['description', JSON.stringify({ kind: 9734 })]]
          }),
          receiptEventId: 'receipt-event'
        })
      })

      await user.click(screen.getByRole('button', { name: /Zap receipt/ }))

      const modal = await screen.findByRole('dialog', { name: 'Zap receipt' })
      expect(within(modal).getByText('Kind 9735 event')).toBeInTheDocument()
      // The zap request embedded as a JSON string is unfolded, not escaped.
      const json = within(modal).getByText(/"kind": 9735/).textContent ?? ''
      expect(JSON.parse(json)).toEqual({
        kind: 9735,
        tags: [['description', { kind: 9734 }]]
      })
      expect(json).not.toContain('\\"')
    })
  })
})

describe('ZapEventJson', () => {
  it('copies the event exactly as signed and confirms it for a moment', async () => {
    const user = userEvent.setup()
    const signed = '{"kind":9734,"content":""}'
    render(<ZapEventJson label="Kind 9734 event" value={signed} />)

    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))

    expect(
      await screen.findByRole('button', { name: 'Copied' })
    ).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Kind 9734 event copied')
    // What goes to the clipboard is the signed bytes, not the pretty print.
    expect(await navigator.clipboard.readText()).toBe(signed)
    expect(
      await screen.findByRole(
        'button',
        { name: 'Copy JSON' },
        { timeout: 3000 }
      )
    ).toBeInTheDocument()
  })

  it('says the copy failed when the clipboard is refused', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError')
    )
    render(<ZapEventJson label="Kind 9734 event" value="{}" />)

    await user.click(screen.getByRole('button', { name: 'Copy JSON' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed'))
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
  })

  it('shows a stored value that is not JSON as it is', () => {
    render(<ZapEventJson label="Kind 9735 event" value="not json {" />)

    expect(screen.getByText('not json {')).toBeInTheDocument()
  })

  it('leaves text that only looks like JSON untouched', () => {
    render(
      <ZapEventJson
        label="Kind 9734 event"
        value={JSON.stringify({ content: '{broken', list: '[1,2]' })}
      />
    )

    const shown = screen.getByText(/"content"/).textContent ?? ''
    expect(JSON.parse(shown)).toEqual({ content: '{broken', list: [1, 2] })
  })
})
