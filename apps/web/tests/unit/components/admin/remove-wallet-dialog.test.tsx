import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { resetHarness } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { RemoveWalletDialog } from '@/components/admin/remove-wallet-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'

const wallet = {
  id: 'w1',
  name: 'Alby Hub',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false,
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
  diedAt: null
} as RemoteWalletData

/** Answers each DELETE with the next balance to confirm, or 204 for `done`. */
function answerWith(...answers: Array<number | null | 'done'>) {
  const seen: Array<{ url: string; confirmed: string | null }> = []
  server.use(
    http.delete('*/api/remote-wallets/w1', ({ request }) => {
      const answer = answers[seen.length]
      seen.push({
        url: new URL(request.url).search,
        confirmed: request.headers.get('x-confirm-balance')
      })
      if (answer === 'done') return new HttpResponse(null, { status: 204 })
      return HttpResponse.json(
        {
          success: false,
          error: {
            message: 'Refused',
            code: 'CONFLICT',
            details: { reason: 'BALANCE_NOT_CONFIRMED', balanceSats: answer }
          }
        },
        { status: 409 }
      )
    })
  )
  return seen
}

function open(permanent = false) {
  const onRemoved = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <RemoveWalletDialog
      wallet={wallet}
      permanent={permanent}
      open
      onOpenChange={onOpenChange}
      onRemoved={onRemoved}
    />
  )
  return { user: userEvent.setup(), onRemoved, onOpenChange }
}

const button = (name: string) => screen.findByRole('button', { name })

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('RemoveWalletDialog', () => {
  it('says what the wallet holds before removing it anyway', async () => {
    const seen = answerWith(1234, 'done')
    const { user, onRemoved } = open()

    await user.click(await button('Delete'))
    expect(await screen.findByText(/still holds 1,234 sats/)).toBeVisible()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(await button('Remove anyway'))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(seen.map(s => s.confirmed)).toEqual([null, '1234'])
  })

  it('says when the balance is unknown', async () => {
    const seen = answerWith(null, 'done')
    const { user, onRemoved } = open(true)

    await user.click(await button('Remove permanently'))
    expect(await screen.findByText(/did not answer/)).toBeVisible()

    await user.click(await button('Remove anyway'))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(seen).toEqual([
      { url: '?permanent=true', confirmed: null },
      { url: '?permanent=true', confirmed: 'unknown' }
    ])
  })

  it('asks again when the balance changed meanwhile', async () => {
    answerWith(1234, 5000)
    const { user, onRemoved } = open()

    await user.click(await button('Delete'))
    await user.click(await button('Remove anyway'))

    expect(await screen.findByText(/still holds 5,000 sats/)).toBeVisible()
    expect(onRemoved).not.toHaveBeenCalled()
  })

  it('shows any other refusal as it comes', async () => {
    server.use(
      http.delete('*/api/remote-wallets/w1', () =>
        HttpResponse.json(
          { error: { message: 'A card payment has no final result yet' } },
          { status: 409 }
        )
      )
    )
    const { user, onOpenChange } = open()

    await user.click(await button('Delete'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A card payment has no final result yet'
      )
    )
    expect(await button('Delete')).toBeEnabled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
