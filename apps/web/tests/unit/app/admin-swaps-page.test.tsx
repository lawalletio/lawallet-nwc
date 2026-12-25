import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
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

// The table and the wizard load and move money themselves, and are tested on
// their own: here they show what the page handed them.
vi.mock('@/components/admin/swaps/swaps-table', () => ({
  SwapsTable: ({
    page,
    onPageChange,
    onOpen,
    onNew
  }: {
    page: number
    onPageChange: (page: number) => void
    onOpen: (id: string) => void
    onNew?: () => void
  }) => (
    <section aria-label="Swaps table">
      Page {page}
      <button onClick={() => onPageChange(page + 1)}>Next page</button>
      <button onClick={() => onPageChange(1)}>First page</button>
      <button onClick={() => onOpen('swap/1')}>Open a swap</button>
      {onNew && <button onClick={onNew}>Start a swap</button>}
    </section>
  )
}))
vi.mock('@/components/admin/swaps/new-swap-dialog', () => ({
  NewSwapDialog: ({
    open,
    onOpenChange,
    onCreated
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onCreated: (id: string) => void
  }) =>
    open ? (
      <div role="dialog" aria-label="New swap wizard">
        <button onClick={() => onOpenChange(false)}>Close wizard</button>
        <button onClick={() => onCreated('swap/9')}>Swap created</button>
      </div>
    ) : null
}))

import SwapsPage from '@/app/admin/swaps/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const SETTINGS = '/api/settings'

async function showSwaps(search = '') {
  nav.search = search
  respond('get', SETTINGS, { integration_wapu: 'true' })
  render(<SwapsPage />)
  return within(await screen.findByRole('region', { name: 'Swaps table' }))
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  nav.pathname = '/admin/swaps'
})

describe('/admin/swaps', () => {
  describe('whether swaps are offered', () => {
    it('offers nothing until it knows whether a swap provider is enabled', () => {
      server.use(http.get(`*${SETTINGS}`, () => new Promise(() => {})))
      render(<SwapsPage />)

      expect(screen.queryByRole('region', { name: 'Swaps table' })).toBeNull()
      expect(screen.queryByText('Swaps are not available.')).toBeNull()
      expect(screen.queryByRole('button', { name: 'New swap' })).toBeNull()
    })

    it.each([
      [
        'no provider is enabled',
        () =>
          respond('get', SETTINGS, {
            integration_wapu: 'false',
            integration_bullbitcoin: 'false'
          })
      ],
      [
        'the settings fail to load',
        () => respondError('get', SETTINGS, 500, 'database unavailable')
      ]
    ])(
      'lists the swaps already made but starts none when %s',
      async (_, settings) => {
        nav.search = 'new=1'
        settings()
        render(<SwapsPage />)

        expect(
          await screen.findByRole('region', { name: 'Swaps table' })
        ).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'New swap' })).toBeNull()
        expect(
          screen.queryByRole('button', { name: 'Start a swap' })
        ).toBeNull()
        expect(screen.queryByRole('dialog')).toBeNull()
      }
    )

    it('offers swaps when only Bull Bitcoin is enabled', async () => {
      respond('get', SETTINGS, { integration_bullbitcoin: 'true' })
      render(<SwapsPage />)

      expect(
        await screen.findByRole('region', { name: 'Swaps table' })
      ).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'New swap' })
      ).toBeInTheDocument()
    })
  })

  describe('the page and the wizard live in the URL', () => {
    it('shows the page named in the URL', async () => {
      const table = await showSwaps('page=3')
      expect(table.getByText(/Page 3/)).toBeInTheDocument()
    })

    it.each(['page=abc', 'page=-4', 'page=0', ''])(
      'shows the first page for "%s"',
      async search => {
        const table = await showSwaps(search)
        expect(table.getByText(/Page 1/)).toBeInTheDocument()
      }
    )

    it('moves to another page without scrolling and drops the parameter on page one', async () => {
      const user = userEvent.setup()
      const table = await showSwaps('page=2')

      await user.click(table.getByRole('button', { name: 'Next page' }))
      await user.click(table.getByRole('button', { name: 'First page' }))

      expect(nav.router.push.mock.calls).toEqual([
        ['/admin/swaps?page=3', { scroll: false }],
        ['/admin/swaps', { scroll: false }]
      ])
    })

    it('opens the wizard from the top bar or the table, keeping the current page', async () => {
      const user = userEvent.setup()
      const table = await showSwaps('page=2')
      expect(screen.queryByRole('dialog')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'New swap' }))
      await user.click(table.getByRole('button', { name: 'Start a swap' }))

      expect(nav.router.push.mock.calls).toEqual([
        ['/admin/swaps?page=2&new=1', { scroll: false }],
        ['/admin/swaps?page=2&new=1', { scroll: false }]
      ])
    })

    it('shows the wizard when the URL asks for it and removes it from the URL on close', async () => {
      const user = userEvent.setup()
      await showSwaps('new=1')

      await user.click(
        within(
          screen.getByRole('dialog', { name: 'New swap wizard' })
        ).getByRole('button', { name: 'Close wizard' })
      )

      expect(nav.router.push).toHaveBeenCalledWith('/admin/swaps', {
        scroll: false
      })
    })

    it('replaces the wizard with the new swap so Back does not reopen it', async () => {
      const user = userEvent.setup()
      await showSwaps('new=1')

      await user.click(screen.getByRole('button', { name: 'Swap created' }))

      expect(nav.router.replace).toHaveBeenCalledWith('/admin/swaps/swap%2F9')
      expect(nav.router.push).not.toHaveBeenCalled()
    })

    it('opens a swap from the table at its own address', async () => {
      const user = userEvent.setup()
      const table = await showSwaps()

      await user.click(table.getByRole('button', { name: 'Open a swap' }))

      expect(nav.router.push).toHaveBeenCalledWith('/admin/swaps/swap%2F1')
    })
  })
})
