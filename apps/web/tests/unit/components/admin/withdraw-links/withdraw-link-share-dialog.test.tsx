import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

// The QR loads on demand and draws only modules; show what it encodes.
vi.mock('@/components/wallet/shared/qr-display', () => ({
  QrDisplay: ({ value }: { value: string }) => <p>QR of {value}</p>
}))
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { WithdrawLinkShareDialog } from '@/components/admin/withdraw-links/withdraw-link-share-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { WithdrawLinkDetail } from '@/lib/client/hooks/use-withdraw-links'

const DETAIL: WithdrawLinkDetail = {
  id: 'wl_1',
  walletId: 'w-main',
  amountSats: 21000,
  description: null,
  status: 'ACTIVE',
  expiresAt: '2026-08-11T12:00:00.000Z',
  createdAt: '2026-08-10T12:00:00.000Z',
  claimedAt: null,
  paidAt: null,
  revokedAt: null,
  paymentHash: null,
  feesPaidSats: null,
  lastError: null,
  landingUrl: 'https://sats.example/w/abc',
  lnurl: 'lnurl1dp68gurn8ghj7share',
  shareUrl: 'https://sats.example/w/abc?lightning=lnurl1dp68gurn8ghj7share'
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('WithdrawLinkShareDialog', () => {
  it('shows a freshly created link without asking the server for it again', async () => {
    const reads = respond('get', '/api/withdraw-links/wl_1', DETAIL)
    render(
      <WithdrawLinkShareDialog
        linkId="wl_1"
        initial={DETAIL}
        open
        onOpenChange={vi.fn()}
      />
    )

    const dialog = screen.getByRole('dialog', { name: 'Share withdraw link' })
    expect(dialog).toHaveTextContent('21,000sats')
    expect(screen.getByText('Live')).toBeInTheDocument()
    expect(screen.getByText('https://sats.example/w/abc')).toBeInTheDocument()
    expect(screen.getByText('lnurl1dp68gurn8ghj7share')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open claim page' })
    ).toHaveAttribute('href', 'https://sats.example/w/abc')
    expect(dialog).toHaveTextContent(
      `Whoever has this link or QR can claim the sats — share it only with the person it’s meant for. Expires ${new Date(DETAIL.expiresAt).toLocaleString()}.`
    )
    await settle()
    expect(reads).toHaveLength(0)
  })

  it('encodes the link wallets and cameras can both read, and copies what each row shows', async () => {
    const user = userEvent.setup()
    render(
      <WithdrawLinkShareDialog
        linkId="wl_1"
        initial={DETAIL}
        open
        onOpenChange={vi.fn()}
      />
    )

    expect(screen.getByText(`QR of ${DETAIL.shareUrl}`)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Copy claim page' }))
    expect(await navigator.clipboard.readText()).toBe(DETAIL.landingUrl)
    await user.click(screen.getByRole('button', { name: 'Copy lnurl' }))
    expect(await navigator.clipboard.readText()).toBe(DETAIL.lnurl)
  })

  it('loads a link opened from the list by its id', async () => {
    const reads = respond('get', '/api/withdraw-links/wl_1', {
      ...DETAIL,
      status: 'PENDING'
    })
    render(
      <WithdrawLinkShareDialog linkId="wl_1" open onOpenChange={vi.fn()} />
    )

    // Nothing of the link is shown before it arrives.
    expect(screen.queryByRole('link', { name: 'Open claim page' })).toBeNull()

    expect(
      await screen.findByText('https://sats.example/w/abc')
    ).toBeInTheDocument()
    expect(screen.getByText('Paying')).toBeInTheDocument()
    expect(reads).toHaveLength(1)
  })

  it('says why the link could not be loaded instead of showing a QR', async () => {
    respondError(
      'get',
      '/api/withdraw-links/wl_1',
      404,
      'Withdraw link not found',
      'NOT_FOUND'
    )
    render(
      <WithdrawLinkShareDialog linkId="wl_1" open onOpenChange={vi.fn()} />
    )

    expect(
      await screen.findByText(
        'Couldn’t load this link: Withdraw link not found'
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open claim page' })).toBeNull()
  })

  it('asks for nothing while it is closed', async () => {
    const reads = respond('get', '/api/withdraw-links/wl_1', DETAIL)
    render(
      <WithdrawLinkShareDialog
        linkId="wl_1"
        open={false}
        onOpenChange={vi.fn()}
      />
    )

    await settle()
    expect(reads).toHaveLength(0)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('reports being closed to the page', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    render(
      <WithdrawLinkShareDialog
        linkId="wl_1"
        initial={DETAIL}
        open
        onOpenChange={onOpenChange}
      />
    )

    await user.keyboard('{Escape}')

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
