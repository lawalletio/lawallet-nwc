import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  voucher: {} as Record<string, unknown>,
  others: [] as Record<string, unknown>[],
  error: null as Error | null,
  refreshVoucher: vi.fn(),
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() }
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'voucher-1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/components/admin/admin-topbar', () => ({
  AdminTopbar: () => null
}))
vi.mock('@/components/admin/vouchers/voucher-settings-dialog', () => ({
  VoucherSettingsDialog: () => null
}))
vi.mock('@/components/admin/vouchers/npub-identity', () => ({
  NpubIdentity: () => null
}))
vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null })
}))
vi.mock('@/lib/client/hooks/use-vouchers', () => ({
  useVoucher: () => ({ data: mocks.voucher, loading: false, refetch: vi.fn() }),
  useVouchers: () => ({
    data: [mocks.voucher, ...mocks.others],
    loading: false,
    error: mocks.error,
    refetch: vi.fn()
  }),
  useVoucherMutations: () => ({
    refreshVoucher: mocks.refreshVoucher,
    deleteVoucher: vi.fn(),
    sendVoucher: vi.fn()
  })
}))

import VouchersPage from '@/app/admin/vouchers/page'
import VoucherDetailPage from '@/app/admin/vouchers/[id]/page'

const voucher = (status: string) => ({
  id: 'voucher-1',
  nonce: 'hcLPDzERvvHzS4Vn0OLbAQ',
  name: 'Coffee',
  merchantPubkey: 'c'.repeat(64),
  servicePubkey: 'd'.repeat(64),
  depositedBy: 'd'.repeat(64),
  claimUrl: 'https://cms.test/claim',
  refreshUrl: 'https://cms.test/refresh',
  status,
  createdAt: '2026-01-01T00:00:00Z'
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.voucher = voucher('TRANSFER_PENDING')
  mocks.others = []
  mocks.error = null
  // The server skips the check while the send may still land.
  mocks.refreshVoucher.mockImplementation(async () => ({
    voucher: mocks.voucher,
    checked: false
  }))
})

describe('a voucher that is being sent', () => {
  it.each([
    ['its card', VouchersPage, 'Refresh status of Coffee'],
    ['its page', VoucherDetailPage, 'Refresh status']
  ])(
    'can be refreshed from %s, which says it is still being sent',
    async (_label, Page, button) => {
      render(<Page />)
      await userEvent.click(screen.getByRole('button', { name: button }))

      expect(mocks.refreshVoucher).toHaveBeenCalledWith('voucher-1')
      expect(mocks.toast.info).toHaveBeenCalledWith(
        'Still being sent. Check again in a minute.'
      )
    }
  )

  it('is included in "Refresh all"', async () => {
    render(<VouchersPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Refresh all' }))

    expect(mocks.refreshVoucher).toHaveBeenCalledWith('voucher-1')
    expect(mocks.toast.success).not.toHaveBeenCalled()
    expect(mocks.toast.info).toHaveBeenCalledWith(
      '1 still being sent and not checked. Try again in a minute.'
    )
  })

  it('counts as refreshed in "Refresh all" once the service was asked', async () => {
    mocks.refreshVoucher.mockResolvedValue({
      voucher: mocks.voucher,
      checked: true
    })
    render(<VouchersPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Refresh all' }))

    expect(mocks.toast.success).toHaveBeenCalledWith('Statuses refreshed')
  })

  it('hides its code and cannot be sent again', () => {
    render(<VoucherDetailPage />)

    expect(screen.getByText(/This coupon is being sent/)).toBeTruthy()
    expect(screen.queryByText('Show code')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
  })
})

describe('a voucher that can be sent', () => {
  beforeEach(() => {
    mocks.voucher = voucher('MINTED')
  })

  it.each([
    ['its card', VouchersPage, 'Refresh status of Coffee'],
    ['its page', VoucherDetailPage, 'Refresh status']
  ])(
    'is reported as up to date from %s when the check was skipped',
    async (_label, Page, button) => {
      render(<Page />)
      await userEvent.click(screen.getByRole('button', { name: button }))

      expect(mocks.toast.info).toHaveBeenCalledWith('Already up to date')
    }
  )

  it('is not reported as refreshed by "Refresh all" when its service did not answer', async () => {
    mocks.others = [{ ...voucher('MINTED'), id: 'voucher-2', name: 'Tea' }]
    mocks.refreshVoucher.mockImplementation(async (id: string) => {
      if (id === 'voucher-1') throw new Error('Could not reach the service')
      return { voucher: mocks.others[0], checked: true }
    })
    render(<VouchersPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Refresh all' }))

    // The other one is still asked.
    expect(mocks.refreshVoucher).toHaveBeenCalledWith('voucher-2')
    expect(mocks.toast.error).toHaveBeenCalledWith(
      '1 of 2 could not be checked. Try again later.'
    )
    expect(mocks.toast.success).not.toHaveBeenCalled()
  })

  it('is reported as refreshed when the service was asked', async () => {
    mocks.refreshVoucher.mockResolvedValue({
      voucher: mocks.voucher,
      checked: true
    })
    render(<VoucherDetailPage />)
    await userEvent.click(
      screen.getByRole('button', { name: 'Refresh status' })
    )

    expect(mocks.toast.success).toHaveBeenCalledWith('Status refreshed')
  })
})

it('says what happened to a voucher that was redeemed', () => {
  mocks.voucher = voucher('CLAIMED')
  render(<VoucherDetailPage />)

  expect(screen.getByText(/This coupon has been claimed/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Refresh status' })).toBeNull()
})

it('offers no refresh once a voucher was sent', () => {
  mocks.voucher = voucher('TRANSFERRED')
  render(<VouchersPage />)

  expect(screen.queryByRole('button', { name: /Refresh/ })).toBeNull()
})

it('keeps the vouchers on screen when a later read fails', () => {
  mocks.error = new Error('Database unavailable')
  render(<VouchersPage />)

  expect(
    screen.getByRole('button', { name: 'Refresh status of Coffee' })
  ).toBeInTheDocument()
  expect(screen.queryByText('Database unavailable')).toBeNull()
})
