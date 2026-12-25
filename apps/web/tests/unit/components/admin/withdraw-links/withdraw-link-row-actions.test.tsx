import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { WithdrawLinkRowActions } from '@/components/admin/withdraw-links/withdraw-link-row-actions'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { WithdrawLinkData } from '@/lib/client/hooks/use-withdraw-links'

const RECLAIM_PATH = '/api/withdraw-links/wl_1/reclaim'

function link(status: WithdrawLinkData['status']): WithdrawLinkData {
  return {
    id: 'wl_1',
    walletId: 'w-main',
    amountSats: 2100,
    description: null,
    status,
    expiresAt: '2026-08-11T12:00:00.000Z',
    createdAt: '2026-08-10T12:00:00.000Z',
    claimedAt: null,
    paidAt: null,
    revokedAt: null,
    paymentHash: null,
    feesPaidSats: null,
    lastError: null
  }
}

async function openMenu(
  user: ReturnType<typeof userEvent.setup>,
  status: WithdrawLinkData['status']
) {
  const onShowQr = vi.fn()
  render(<WithdrawLinkRowActions link={link(status)} onShowQr={onShowQr} />)
  await user.click(screen.getByRole('button', { name: 'Link actions' }))
  await screen.findByRole('menu')
  return { onShowQr }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('WithdrawLinkRowActions', () => {
  it('opens the QR of a live link', async () => {
    const user = userEvent.setup()
    const { onShowQr } = await openMenu(user, 'ACTIVE')

    await user.click(screen.getByRole('menuitem', { name: 'Show QR & link' }))

    expect(onShowQr).toHaveBeenCalledTimes(1)
  })

  it('reclaims a live link only after the confirmation', async () => {
    const user = userEvent.setup()
    const posts = respond('post', RECLAIM_PATH, {
      id: 'wl_1',
      status: 'REVOKED'
    })
    await openMenu(user, 'ACTIVE')

    await user.click(screen.getByRole('menuitem', { name: 'Reclaim' }))

    const dialog = await screen.findByRole('alertdialog', {
      name: 'Reclaim this link?'
    })
    expect(dialog).toHaveTextContent('The 2,100 sats stay in your wallet')
    expect(dialog).toHaveTextContent('This can’t be undone.')
    await settle()
    expect(posts).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Reclaim' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Link reclaimed — it can no longer be claimed'
      )
    )
    expect(posts).toHaveLength(1)
    expect(posts[0].method).toBe('POST')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('leaves the link alone when the confirmation is declined', async () => {
    const user = userEvent.setup()
    const posts = respond('post', RECLAIM_PATH, { id: 'wl_1' })
    await openMenu(user, 'ACTIVE')

    await user.click(screen.getByRole('menuitem', { name: 'Reclaim' }))
    await user.click(await screen.findByRole('button', { name: 'Keep it' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(posts).toHaveLength(0)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('does not let a link with a claim in progress be reclaimed, but still shows its QR', async () => {
    const user = userEvent.setup()
    const posts = respond('post', RECLAIM_PATH, { id: 'wl_1' })
    const { onShowQr } = await openMenu(user, 'PENDING')

    // The payment may already be on its way: reclaiming now would be a lie.
    const reclaim = screen.getByRole('menuitem', { name: 'Claim in progress' })
    expect(reclaim).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('menuitem', { name: 'Reclaim' })).toBeNull()
    await user.click(reclaim)
    expect(screen.queryByRole('alertdialog')).toBeNull()

    await user.click(screen.getByRole('menuitem', { name: 'Show QR & link' }))
    expect(onShowQr).toHaveBeenCalledTimes(1)
    await settle()
    expect(posts).toHaveLength(0)
  })

  it('lets an expired link be reclaimed but not shared', async () => {
    const user = userEvent.setup()
    await openMenu(user, 'EXPIRED')

    expect(
      screen.getByRole('menuitem', { name: 'Show QR & link' })
    ).toHaveAttribute('aria-disabled', 'true')
    expect(
      screen.getByRole('menuitem', { name: 'Reclaim' })
    ).not.toHaveAttribute('aria-disabled')
  })

  it.each(['PAID', 'REVOKED'] as const)(
    'offers nothing to do with a %s link',
    async status => {
      const user = userEvent.setup()
      await openMenu(user, status)

      expect(
        screen.getByRole('menuitem', { name: 'Show QR & link' })
      ).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('menuitem', { name: 'Reclaim' })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    }
  )

  it('reports why a reclaim was refused and closes the confirmation', async () => {
    const user = userEvent.setup()
    respondError(
      'post',
      RECLAIM_PATH,
      409,
      'A claim is in progress for this link',
      'CLAIM_IN_PROGRESS'
    )
    await openMenu(user, 'ACTIVE')

    await user.click(screen.getByRole('menuitem', { name: 'Reclaim' }))
    await user.click(await screen.findByRole('button', { name: 'Reclaim' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A claim is in progress for this link'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('disables both answers while the reclaim is in flight so it is sent once', async () => {
    const user = userEvent.setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.post(`*${RECLAIM_PATH}`, async () => {
        received += 1
        await gate
        return HttpResponse.json({ id: 'wl_1', status: 'REVOKED' })
      })
    )
    await openMenu(user, 'ACTIVE')

    await user.click(screen.getByRole('menuitem', { name: 'Reclaim' }))
    const confirm = await screen.findByRole('button', { name: 'Reclaim' })
    await user.click(confirm)

    await waitFor(() => expect(confirm).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Keep it' })).toBeDisabled()
    await user.click(confirm)
    await settle()
    expect(received).toBe(1)

    release()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(received).toBe(1)
  })
})
