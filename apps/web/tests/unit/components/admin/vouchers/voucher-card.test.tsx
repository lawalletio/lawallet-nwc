import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const profile = vi.hoisted(() => ({
  current: null as { name?: string; displayName?: string } | null
}))

vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: profile.current, loading: false })
}))

import { VoucherCard } from '@/components/admin/vouchers/voucher-card'
import { truncateNpub } from '@/lib/client/format'
import type { Voucher } from '@/lib/client/hooks/use-vouchers'

const NOW = new Date('2026-08-10T12:00:00.000Z')
const DAY = 86_400_000
const MERCHANT = 'a'.repeat(64)

function voucher(overrides: Partial<Voucher> = {}): Voucher {
  return {
    id: 'v_1',
    nonce: 'nonce',
    couponId: null,
    name: 'Free espresso',
    description: 'One espresso at the bar',
    imageUrl: null,
    url: null,
    merchantPubkey: MERCHANT,
    servicePubkey: 'b'.repeat(64),
    claimUrl: 'https://coupons.example/claim',
    mintUrl: null,
    refreshUrl: 'https://coupons.example/refresh',
    metadata: {
      coupon: {
        type: 'percent',
        percent: 20,
        cap: { amount: 5000, currency: 'SAT' }
      }
    },
    voucherEvent: null,
    status: 'MINTED',
    expiresAt: null,
    claimedAt: null,
    statusCheckedAt: null,
    depositedBy: 'c'.repeat(64),
    transferredTo: null,
    createdAt: NOW.toISOString(),
    ...overrides
  }
}

function renderCard(overrides: Partial<Voucher> = {}, refreshing = false) {
  const onRefresh = vi.fn()
  render(
    <VoucherCard
      voucher={voucher(overrides)}
      onRefresh={onRefresh}
      refreshing={refreshing}
    />
  )
  return { onRefresh }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  profile.current = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe('VoucherCard', () => {
  it('shows what the voucher is worth, who issued it and links to its page', () => {
    profile.current = { displayName: 'Café Satoshi' }
    renderCard()

    expect(screen.getByRole('link', { name: 'Free espresso' })).toHaveAttribute(
      'href',
      '/admin/vouchers/v_1'
    )
    expect(screen.getByText('Café Satoshi')).toBeInTheDocument()
    expect(screen.getByText('20% off')).toBeInTheDocument()
    expect(screen.getByText('up to 5,000 sats')).toBeInTheDocument()
    expect(screen.getByText('One espresso at the bar')).toBeInTheDocument()
    expect(screen.getByText('Available')).toBeInTheDocument()
  })

  it('falls back to the merchant’s key when the relays know no name', () => {
    renderCard()

    expect(screen.getByText(truncateNpub(MERCHANT, 6))).toBeInTheDocument()
  })

  it('shows no benefit line for a coupon type it does not understand', () => {
    renderCard({
      metadata: { coupon: { type: 'mystery' } as never },
      description: null
    })

    expect(screen.queryByText(/off$/)).toBeNull()
    expect(screen.queryByText(/^up to/)).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Free espresso' })
    ).toBeInTheDocument()
  })

  it('asks for a status refresh of an unspent voucher', async () => {
    const user = userEvent.setup()
    const { onRefresh } = renderCard()

    await user.click(
      screen.getByRole('button', { name: 'Refresh status of Free espresso' })
    )

    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('disables the refresh while one is already running', async () => {
    const user = userEvent.setup()
    const { onRefresh } = renderCard({}, true)

    const button = screen.getByRole('button', {
      name: 'Refresh status of Free espresso'
    })
    expect(button).toBeDisabled()
    await user.click(button)

    expect(onRefresh).not.toHaveBeenCalled()
  })

  it.each([
    ['in ten days', NOW.getTime() + 10 * DAY, 'Expires in 10 days'],
    ['within a day', NOW.getTime() + DAY / 2, 'Expires tomorrow'],
    [
      'in the past',
      NOW.getTime() - 2 * DAY,
      `Expired ${new Date(NOW.getTime() - 2 * DAY).toLocaleDateString()}`
    ]
  ])('says when a voucher expiring %s runs out', (_label, at, text) => {
    renderCard({ expiresAt: new Date(at).toISOString() })

    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('says where a sent voucher went and offers no refresh', () => {
    renderCard({ status: 'TRANSFERRED', transferredTo: 'alice@wallet.example' })

    expect(screen.getByText('Sent to alice@wallet.example')).toBeInTheDocument()
    expect(screen.getByText('Sent')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Refresh/ })).toBeNull()
  })

  it('says only "Sent" when the destination of a sent voucher is unknown', () => {
    renderCard({ status: 'TRANSFERRED', transferredTo: null })

    expect(screen.getAllByText('Sent')).toHaveLength(2)
    expect(screen.queryByText(/Sent to/)).toBeNull()
  })

  it('says when a redeemed voucher was used and offers no refresh', () => {
    const claimedAt = '2026-08-01T09:00:00.000Z'
    renderCard({ status: 'CLAIMED', claimedAt })

    expect(
      screen.getByText(`Redeemed ${new Date(claimedAt).toLocaleDateString()}`)
    ).toBeInTheDocument()
    expect(screen.getByText('Redeemed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Refresh/ })).toBeNull()
  })

  it('offers a refresh while a send is in flight, since that is what settles it', async () => {
    const user = userEvent.setup()
    const { onRefresh } = renderCard({ status: 'TRANSFER_PENDING' })

    expect(screen.getByText('Sending…')).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: 'Refresh status of Free espresso' })
    )
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })
})
