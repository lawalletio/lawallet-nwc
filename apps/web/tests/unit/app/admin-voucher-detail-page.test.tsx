import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
}))
vi.mock('sonner', () => ({ toast }))

// Children with their own tests: they show what the page handed them.
vi.mock('@/components/wallet/shared/qr-display', () => ({
  QrDisplay: ({ value }: { value: string }) => (
    <div role="img" aria-label={`QR code for ${value}`} />
  )
}))
vi.mock('@/components/admin/vouchers/npub-identity', () => ({
  NpubIdentity: ({ pubkey, role }: { pubkey: string; role: string }) => (
    <p>
      {role}: {pubkey}
    </p>
  )
}))
vi.mock('@/components/admin/vouchers/send-voucher-dialog', () => ({
  SendVoucherDialog: ({ voucher }: { voucher: { id: string } }) => (
    <button>Send {voucher.id}</button>
  )
}))

import VoucherDetailPage from '@/app/admin/vouchers/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ID = 'v_1'
const PATH = `/api/wallet/vouchers/${ID}`
const REFRESH = `${PATH}/refresh`
const NONCE = 'nonce-4f2a9c'

function voucher(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    nonce: NONCE,
    couponId: 'coupon-77',
    name: 'Free espresso',
    description: 'One espresso on the house',
    imageUrl: null,
    url: 'https://www.cafe.example/offers/espresso',
    merchantPubkey: 'merchant-pk',
    servicePubkey: 'service-pk',
    claimUrl: 'https://coupons.example/claim',
    mintUrl: null,
    refreshUrl: 'https://coupons.example/refresh',
    metadata: { coupon: { type: 'percent', percent: 20 } },
    voucherEvent: null,
    status: 'MINTED',
    expiresAt: null,
    claimedAt: null,
    statusCheckedAt: null,
    depositedBy:
      'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4',
    transferredTo: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    ...overrides
  }
}

async function showVoucher(overrides: Record<string, unknown> = {}) {
  const gets = respond('get', PATH, voucher(overrides))
  render(<VoucherDetailPage />)
  await screen.findByRole('heading', { name: 'Free espresso' })
  return gets
}

const confirm = vi.fn<(message?: string) => boolean>()

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.params = { id: ID }
  toast.success.mockReset()
  toast.error.mockReset()
  toast.info.mockReset()
  confirm.mockReset()
  confirm.mockReturnValue(true)
  vi.stubGlobal('confirm', confirm)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/admin/vouchers/[id]', () => {
  describe('loading the voucher', () => {
    it("shows the server's not-found message instead of an empty voucher for an id that does not exist", async () => {
      respondError('get', PATH, 404, 'Voucher not found')
      render(<VoucherDetailPage />)

      expect(
        await screen.findByText('Couldn’t load this voucher')
      ).toBeInTheDocument()
      expect(screen.getByText('Voucher not found')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Show code' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    })

    it('keeps the voucher, and a send being written, when a later read fails', async () => {
      await showVoucher()
      const send = screen.getByRole('button', { name: `Send ${ID}` })

      const failed = respondError('get', PATH, 500, 'database unavailable')
      window.dispatchEvent(new Event('online'))
      await waitFor(() => expect(failed).toHaveLength(1))
      await settle()
      expect(send).toBeInTheDocument()
      expect(screen.queryByText('database unavailable')).toBeNull()

      respondError('get', PATH, 404, 'Voucher not found')
      window.dispatchEvent(new Event('online'))
      expect(await screen.findByText('Voucher not found')).toBeInTheDocument()
    })

    it('shows the failure with a retry, and the voucher once the retry succeeds', async () => {
      respondError('get', PATH, 500, 'database unavailable')
      const user = userEvent.setup()
      render(<VoucherDetailPage />)

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.queryByText('Free espresso')).toBeNull()

      respond('get', PATH, voucher())
      await user.click(screen.getByRole('button', { name: 'Retry' }))

      expect(
        await screen.findByRole('heading', { name: 'Free espresso' })
      ).toBeInTheDocument()
      expect(screen.queryByText('database unavailable')).toBeNull()
    })

    it('summarises the benefit and names the host the offer link leads to', async () => {
      await showVoucher({
        metadata: {
          coupon: {
            type: 'percent',
            percent: 20,
            cap: { amount: 5000, currency: 'SAT' }
          }
        }
      })

      expect(screen.getByText('Available')).toBeInTheDocument()
      expect(screen.getByText(/20% off/)).toBeInTheDocument()
      expect(screen.getByText(/up to 5,000 sats/)).toBeInTheDocument()
      const offer = screen.getByRole('link', { name: 'cafe.example' })
      expect(offer).toHaveAttribute(
        'href',
        'https://www.cafe.example/offers/espresso'
      )
      expect(offer).toHaveAttribute('rel', 'noopener noreferrer')
      expect(screen.getByText('Merchant: merchant-pk')).toBeInTheDocument()
      expect(screen.getByText('Coupon service: service-pk')).toBeInTheDocument()
    })

    it('shows the raw terms when the benefit type is one it cannot summarise', async () => {
      await showVoucher({
        url: 'not a url',
        metadata: { coupon: { type: 'loyaltyPoints', points: 3 } }
      })

      expect(
        screen.getByText(/uses terms this version doesn’t summarize yet/)
      ).toBeInTheDocument()
      expect(screen.getByText(/"loyaltyPoints"/)).toBeInTheDocument()
      expect(
        screen.getByRole('link', { name: 'View offer' })
      ).toBeInTheDocument()
    })

    it('says whether the coupon is still valid or already expired', async () => {
      const past = new Date(Date.now() - 86_400_000).toISOString()
      await showVoucher({ expiresAt: past, metadata: null })

      expect(screen.getByText(/^Expired on/)).toBeInTheDocument()
      expect(screen.queryByText('Conditions')).toBeNull()
    })

    it('tells a signed voucher from one that only the depositing service vouches for', async () => {
      const user = userEvent.setup()
      await showVoucher({
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      })

      expect(screen.getByText(/^Valid until/)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: /Deposit details/ }))

      expect(
        await screen.findByText(/arrived without a signed event/)
      ).toBeInTheDocument()
      expect(screen.getByText('Never')).toBeInTheDocument()
      expect(screen.getByText('coupon-77')).toBeInTheDocument()
    })

    it('shows the stored signed event as proof of origin', async () => {
      const user = userEvent.setup()
      await showVoucher({
        voucherEvent: { kind: 20402, id: 'event-abc' },
        statusCheckedAt: '2026-10-02T10:00:00.000Z',
        couponId: null
      })

      await user.click(
        screen.getByRole('button', { name: /Signed by the coupon service/ })
      )

      expect(await screen.findByText(/"event-abc"/)).toBeInTheDocument()
      expect(screen.queryByText('Never')).toBeNull()
      expect(screen.queryByText('Coupon ID')).toBeNull()
    })
  })

  describe('the coupon code', () => {
    it('keeps the code hidden until asked, and hides it again on request', async () => {
      const user = userEvent.setup()
      await showVoucher()

      expect(screen.getByText('Code hidden')).toBeInTheDocument()
      expect(screen.queryByText(NONCE)).toBeNull()
      expect(screen.queryByRole('img', { name: /QR code/ })).toBeNull()

      await user.click(screen.getByRole('button', { name: 'Show code' }))
      expect(screen.getByText(NONCE)).toBeInTheDocument()
      expect(
        screen.getByRole('img', { name: `QR code for ${NONCE}` })
      ).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Hide code' }))
      expect(screen.queryByText(NONCE)).toBeNull()
    })

    it('copies the whole code', async () => {
      const user = userEvent.setup()
      await showVoucher()

      await user.click(screen.getByRole('button', { name: 'Show code' }))
      await user.click(screen.getByRole('button', { name: 'Copy coupon code' }))

      expect(await navigator.clipboard.readText()).toBe(NONCE)
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        'Coupon code copied'
      )
    })

    it('never offers the code, a send or a status refresh for a redeemed coupon', async () => {
      await showVoucher({
        status: 'CLAIMED',
        claimedAt: '2026-10-03T10:00:00.000Z'
      })

      expect(
        screen.getByText(/has been claimed, so its code is no\s+longer shown/)
      ).toBeInTheDocument()
      expect(screen.getByText(/^Redeemed on/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Show code' })).toBeNull()
      expect(screen.queryByRole('button', { name: `Send ${ID}` })).toBeNull()
      expect(
        screen.queryByRole('button', { name: 'Refresh status' })
      ).toBeNull()
      expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
    })

    it.each(['EXPIRED', 'VOIDED'])(
      'hides the code of an %s coupon',
      async status => {
        await showVoucher({ status })

        expect(
          screen.getByText(/so its code is no\s+longer shown/)
        ).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Show code' })).toBeNull()
        expect(screen.queryByRole('button', { name: `Send ${ID}` })).toBeNull()
      }
    )

    it('says who a sent coupon went to and that its old code is dead', async () => {
      await showVoucher({
        status: 'TRANSFERRED',
        transferredTo: 'bob@wallet.example'
      })

      expect(screen.getByText('Sent to bob@wallet.example')).toBeInTheDocument()
      expect(
        screen.getByText(/You sent this coupon\s+to bob@wallet\.example/)
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Show code' })).toBeNull()
    })

    it('offers Send only when the issuing service supports transfers', async () => {
      await showVoucher({ refreshUrl: null })

      expect(screen.queryByRole('button', { name: `Send ${ID}` })).toBeNull()
      expect(
        screen.getByRole('button', { name: 'Refresh status' })
      ).toBeInTheDocument()
    })
  })

  describe('refreshing the status', () => {
    it('asks the service once, blocks a second click while it runs and shows the new status', async () => {
      await showVoucher()
      let release!: () => void
      const posts: string[] = []
      server.use(
        http.post(`*${REFRESH}`, async ({ request }) => {
          posts.push(request.method)
          await new Promise<void>(resolve => (release = resolve))
          return HttpResponse.json({ voucher: voucher(), checked: true })
        })
      )
      const reloads = respond('get', PATH, voucher({ status: 'CLAIMED' }))
      const user = userEvent.setup()

      const button = screen.getByRole('button', { name: 'Refresh status' })
      await user.click(button)
      await waitFor(() => expect(button).toBeDisabled())
      await user.click(button)
      release()

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('Status refreshed')
      )
      expect(posts).toHaveLength(1)
      expect(reloads).toHaveLength(1)
      expect(await screen.findByText('Redeemed')).toBeInTheDocument()
    })

    it('does not claim the status was refreshed when the service was not asked', async () => {
      await showVoucher()
      respond('post', REFRESH, { voucher: voucher(), checked: false })
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Refresh status' }))

      await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
      expect(toast.success).not.toHaveBeenCalled()
    })

    it("shows the service's error and leaves the voucher as it was", async () => {
      await showVoucher()
      respondError('post', REFRESH, 502, 'Coupon service did not answer')
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Refresh status' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          'Coupon service did not answer'
        )
      )
      expect(screen.getByText('Available')).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Refresh status' })
      ).toBeEnabled()
    })
  })

  describe('removing the voucher', () => {
    it('removes nothing when the confirmation is declined', async () => {
      await showVoucher()
      const deletes = respond('delete', PATH, { deleted: true })
      confirm.mockReturnValue(false)
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Remove' }))

      expect(confirm).toHaveBeenCalledWith(
        'Remove “Free espresso” from your vouchers? This only removes your copy — the coupon itself stays valid at the merchant.'
      )
      await settle()
      expect(deletes).toHaveLength(0)
      expect(nav.router.replace).not.toHaveBeenCalled()
    })

    it('sends one delete once confirmed and returns to the vouchers list', async () => {
      await showVoucher()
      const deletes = respond('delete', PATH, { deleted: true })
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Remove' }))

      await waitFor(() =>
        expect(nav.router.replace).toHaveBeenCalledWith('/admin/vouchers')
      )
      expect(deletes).toHaveLength(1)
      expect(deletes[0].method).toBe('DELETE')
      expect(toast.success).toHaveBeenCalledWith('Voucher removed')
    })

    // While a send is in flight this row is the only copy of the code: if the
    // send turns out to have failed, the coupon would be gone.
    it('does not offer to remove a coupon that is still being sent', async () => {
      await showVoucher({ status: 'TRANSFER_PENDING' })

      expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    })

    it("shows the server's message when the removal is refused and stays on the voucher", async () => {
      await showVoucher()
      const deletes = respondError('delete', PATH, 404, 'Voucher not found')
      const user = userEvent.setup()

      await user.click(screen.getByRole('button', { name: 'Remove' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Voucher not found')
      )
      expect(deletes).toHaveLength(1)
      expect(nav.router.replace).not.toHaveBeenCalled()
      expect(
        screen.getByRole('heading', { name: 'Free espresso' })
      ).toBeInTheDocument()
    })
  })
})
