import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError } from '@/tests/helpers/client-hooks'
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

// The tracker loads the swap and holds its pay/cancel actions; it has its
// own tests. Here it shows which swap the page asked it to track.
vi.mock('@/components/admin/swaps/swap-tracker', () => ({
  SwapTracker: ({ swapId, onNew }: { swapId: string; onNew: () => void }) => (
    <section aria-label={`Tracker of ${swapId}`}>
      <button onClick={onNew}>Swap again</button>
    </section>
  )
}))

import SwapDetailPage from '@/app/admin/swaps/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const SETTINGS = '/api/settings'

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.params = { id: 'swap-7' }
})

describe('/admin/swaps/[id]', () => {
  it('does not start tracking before it knows whether swaps are enabled', () => {
    server.use(http.get(`*${SETTINGS}`, () => new Promise(() => {})))
    render(<SwapDetailPage />)

    expect(screen.queryByRole('region')).toBeNull()
    expect(screen.queryByText('Swaps are not available.')).toBeNull()
  })

  // The setting says whether a new swap can be started; the page also uses it
  // to hide one that exists, which may be paid and on its way to the bank.
  it.fails(
    'keeps tracking a swap after the providers were switched off',
    async () => {
      respond('get', SETTINGS, {})
      render(<SwapDetailPage />)

      expect(
        await screen.findByRole('region', { name: 'Tracker of swap-7' })
      ).toBeInTheDocument()
    }
  )

  // Same cause: without the settings the page takes swaps for disabled.
  it.fails('keeps tracking a swap when the settings fail to load', async () => {
    respondError('get', SETTINGS, 500, 'database unavailable')
    render(<SwapDetailPage />)

    expect(
      await screen.findByRole('region', { name: 'Tracker of swap-7' })
    ).toBeInTheDocument()
  })

  it('tracks the swap named in the URL and links back to the list', async () => {
    respond('get', SETTINGS, { integration_wapu: 'true' })
    render(<SwapDetailPage />)

    expect(
      await screen.findByRole('region', { name: 'Tracker of swap-7' })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Swaps' })).toHaveAttribute(
      'href',
      '/admin/swaps'
    )
  })

  it('starts a new swap from the tracker by opening the wizard on the list', async () => {
    respond('get', SETTINGS, { integration_bullbitcoin: 'true' })
    const user = userEvent.setup()
    render(<SwapDetailPage />)

    await user.click(await screen.findByRole('button', { name: 'Swap again' }))

    expect(nav.router.push).toHaveBeenCalledWith('/admin/swaps?new=1')
  })

  it('goes back to the list from the phone top bar', async () => {
    nav.isMobile = true
    respond('get', SETTINGS, { integration_wapu: 'true' })
    const user = userEvent.setup()
    render(<SwapDetailPage />)

    await user.click(screen.getByRole('button', { name: /back/i }))

    expect(nav.router.push).toHaveBeenCalledWith('/admin/swaps')
  })
})
