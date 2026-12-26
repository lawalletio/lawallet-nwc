import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError } from '@/tests/helpers/client-hooks'
import { resetPage } from '@/tests/helpers/admin-page'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

import ActivityPage from '@/app/admin/activity/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ACTIVITY = '/api/activity'

const entry = (overrides: object = {}) => ({
  id: 'log-1',
  createdAt: '2026-06-01T12:00:00.000Z',
  category: 'INVOICE',
  level: 'INFO',
  event: 'invoice.paid',
  message: 'Invoice paid',
  reqId: null,
  userId: null,
  metadata: null,
  ...overrides
})

const query = (path: string) =>
  Object.fromEntries(new URL(path, 'http://localhost').searchParams)

async function pick(
  user: ReturnType<typeof userEvent.setup>,
  filter: string,
  option: string
) {
  await user.click(screen.getByRole('combobox', { name: filter }))
  await user.click(await screen.findByRole('option', { name: option }))
}

beforeEach(() => {
  clearApiCache()
  resetPage()
})

describe('/admin/activity', () => {
  it('names the kind and the level of each entry', async () => {
    respond('get', ACTIVITY, {
      items: [
        entry(),
        entry({
          id: 'log-2',
          category: 'NWC',
          level: 'ERROR',
          message: 'Wallet refused'
        })
      ],
      nextCursor: null
    })
    render(<ActivityPage />)

    const row = async (message: string) =>
      within((await screen.findByText(message)).closest('tr')!)
    expect((await row('Invoice paid')).getByText('Invoice')).toBeVisible()
    expect((await row('Invoice paid')).getByText('Info')).toBeVisible()
    expect((await row('Wallet refused')).getByText('NWC')).toBeVisible()
    expect((await row('Wallet refused')).getByText('Error')).toBeVisible()
  })

  it('asks the server for what the filters say, and drops them together', async () => {
    const reads = respond('get', ACTIVITY, { items: [], nextCursor: null })
    const user = userEvent.setup()
    render(<ActivityPage />)
    await screen.findByText('No activity logs available')
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()

    await pick(user, 'Category', 'Card')
    await pick(user, 'Level', 'Warn')
    await user.type(
      screen.getByRole('textbox', { name: 'Search logs' }),
      ' tap '
    )

    await waitFor(() =>
      expect(query(reads.at(-1)!.path)).toMatchObject({
        category: 'CARD',
        level: 'WARN',
        q: 'tap'
      })
    )
    // Typing asks once it stops, not once per letter.
    expect(reads.filter(read => query(read.path).q)).toHaveLength(1)

    await user.click(
      await screen.findByRole('button', { name: 'Clear filters' })
    )
    await waitFor(() =>
      expect(query(reads.at(-1)!.path)).toEqual({ limit: '20' })
    )
    expect(screen.getByRole('textbox', { name: 'Search logs' })).toHaveValue('')
  })

  it('loads older entries below until there are none', async () => {
    const reads = respond('get', ACTIVITY, seen =>
      query(seen.at(-1)!.path).cursor
        ? {
            items: [entry({ id: 'log-0', message: 'Older' })],
            nextCursor: null
          }
        : { items: [entry({ message: 'Newer' })], nextCursor: 'c1' }
    )
    const user = userEvent.setup()
    render(<ActivityPage />)

    await user.click(await screen.findByRole('button', { name: 'Load older' }))

    expect(await screen.findByText('Older')).toBeVisible()
    expect(screen.getByText('Newer')).toBeVisible()
    expect(query(reads.at(-1)!.path).cursor).toBe('c1')
    expect(
      screen.getByRole('button', { name: 'No more entries' })
    ).toBeDisabled()
  })

  it('says why the entries could not be loaded', async () => {
    respondError('get', ACTIVITY, 500, 'Database is down')
    render(<ActivityPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Failed to load activity: Database is down'
    )
  })

  it('opens the whole entry, with the way to the account it is about', async () => {
    respond('get', ACTIVITY, {
      items: [
        entry({
          reqId: 'req-9',
          userId: 'user-7',
          metadata: { amountSats: 21000 }
        })
      ],
      nextCursor: null
    })
    const user = userEvent.setup()
    render(<ActivityPage />)
    await user.click(await screen.findByText('Invoice paid'))

    const details = within(await screen.findByRole('dialog'))
    for (const shown of ['invoice.paid', '21,000 sats', 'log-1', 'req-9'])
      expect(details.getByText(shown)).toBeVisible()
    expect(details.getByText(/"amountSats": 21000/)).toBeVisible()
    expect(details.getByRole('link', { name: 'user-7' })).toHaveAttribute(
      'href',
      '/admin/users/user-7'
    )

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('leaves out of an entry what it does not carry', async () => {
    respond('get', ACTIVITY, {
      items: [entry({ category: 'SERVER', metadata: {} })],
      nextCursor: null
    })
    const user = userEvent.setup()
    render(<ActivityPage />)
    await user.click(await screen.findByText('Invoice paid'))

    const details = within(await screen.findByRole('dialog'))
    for (const label of ['Amount', 'Request ID', 'User ID', 'Metadata'])
      expect(details.queryByText(label)).toBeNull()
  })
})
