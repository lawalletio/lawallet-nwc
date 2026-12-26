import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = { limit: number; cursor: string | null; q: string }

const mocks = vi.hoisted(() => ({
  pageCalls: [] as PageParams[],
  page: (_: PageParams): { items: unknown[]; nextCursor: string | null } => ({
    items: [],
    nextCursor: null
  }),
  error: null as Error | null,
  /** Whether a failed request still has the rows of the last good one. */
  kept: false,
  totals: null as Record<string, number> | null,
  refetch: vi.fn(),
  push: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push })
}))

vi.mock('@/lib/client/hooks/use-users', () => ({
  useUsersPage: (params: PageParams) => {
    mocks.pageCalls.push(params)
    return {
      data: mocks.error && !mocks.kept ? null : mocks.page(params),
      loading: false,
      error: mocks.error,
      refetch: mocks.refetch
    }
  },
  useUserCounts: () => ({ data: mocks.totals, loading: false })
}))

vi.mock('@/lib/client/nostr-profile', () => ({
  useNostrProfile: () => ({ profile: null })
}))

vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))
vi.mock('@/components/admin/impersonate-user-button', () => ({
  ImpersonateUserButton: () => null
}))

import UsersPage from '@/app/admin/users/page'

function user(id: string, primaryAddress: string) {
  return {
    id,
    pubkey: id.repeat(64).slice(0, 64),
    role: 'USER',
    createdAt: '2026-01-02T03:04:05.000Z',
    primaryAddress,
    addressCount: 1,
    hasNwc: false
  }
}

const lastCall = () => mocks.pageCalls.at(-1)!
/** A row names its user twice: as display name and as primary address. */
const shown = (name: string) => screen.queryAllByText(name).length > 0

beforeEach(() => {
  mocks.pageCalls.length = 0
  mocks.error = null
  mocks.kept = false
  mocks.totals = { total: 41, admins: 2, withAddress: 30, withNwc: 17 }
  mocks.refetch.mockClear()
  mocks.push.mockClear()
  mocks.page = ({ cursor }) =>
    cursor === 'a'
      ? { items: [user('b', 'bob')], nextCursor: null }
      : { items: [user('a', 'alice')], nextCursor: 'a' }
})

describe('UsersPage', () => {
  it('shows totals from the counts endpoint, not from the loaded page', () => {
    render(<UsersPage />)
    expect(screen.getByText('41')).toBeInTheDocument()
    expect(screen.getByText('17')).toBeInTheDocument()
    expect(shown('alice')).toBe(true)
  })

  it('opens a user from a link in the row, or from anywhere else in it', async () => {
    render(<UsersPage />)
    const link = screen.getByRole('link', { name: 'alice' })
    expect(link).toHaveAttribute('href', '/admin/users/a')

    // The link navigates on its own; the row must not do it again.
    link.addEventListener('click', e => e.preventDefault())
    await userEvent.click(link)
    expect(mocks.push).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('cell', { name: 'User' }))
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/admin/users/a')
  })

  it('asks the server for the next page by cursor and comes back', async () => {
    render(<UsersPage />)
    expect(lastCall()).toEqual({ limit: 10, cursor: null, q: '' })

    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().cursor).toBe('a')
    expect(shown('bob')).toBe(true)
    expect(shown('alice')).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: /previous/i }))
    expect(lastCall().cursor).toBeNull()
  })

  it('sends the search to the server and restarts from the first page', async () => {
    render(<UsersPage />)
    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().cursor).toBe('a')

    await userEvent.type(screen.getByLabelText('Search users'), 'ali')

    // The cursor of the old search is dropped at once; the query follows
    // after the typing pause.
    expect(lastCall().cursor).toBeNull()
    await waitFor(() => expect(lastCall().q).toBe('ali'))
    expect(lastCall().cursor).toBeNull()
  })

  it('shows a failed request as an error, not as an empty list', async () => {
    mocks.error = new Error('Database unavailable')
    render(<UsersPage />)

    expect(screen.getByText('Couldn’t load the users')).toBeInTheDocument()
    expect(screen.getByText('Database unavailable')).toBeInTheDocument()
    expect(screen.queryByText('No users found.')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the rows on screen when a page or a search fails', () => {
    mocks.error = new Error('Database unavailable')
    mocks.kept = true
    mocks.page = () => ({ items: [user('a', 'alice')], nextCursor: null })
    render(<UsersPage />)

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn’t load the users. These are the last ones that loaded.'
    )
    expect(shown('alice')).toBe(true)
  })

  it('does not call a failed search empty when the one before it was', () => {
    mocks.error = new Error('Database unavailable')
    mocks.kept = true
    mocks.page = () => ({ items: [], nextCursor: null })
    render(<UsersPage />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('No users found.')).not.toBeInTheDocument()
  })

  it('shows totals that could not be read as unread, not as zero', () => {
    mocks.totals = null
    render(<UsersPage />)
    expect(screen.getAllByText('—')).toHaveLength(4)
    expect(screen.queryByText('0')).not.toBeInTheDocument()
  })

  it('does not let the search grow past what the server accepts', () => {
    render(<UsersPage />)
    expect(screen.getByLabelText('Search users')).toHaveAttribute(
      'maxlength',
      '200'
    )
  })

  it('keeps Next off until the typed search is the one on screen', async () => {
    render(<UsersPage />)
    const next = () => screen.getByRole('button', { name: /next/i })
    expect(next()).toHaveAttribute('aria-disabled', 'false')

    await userEvent.type(screen.getByLabelText('Search users'), 'ali')

    // The list and its cursor still belong to the previous search.
    expect(lastCall().q).toBe('')
    expect(next()).toHaveAttribute('aria-disabled', 'true')
    await waitFor(() =>
      expect(next()).toHaveAttribute('aria-disabled', 'false')
    )
    expect(lastCall().q).toBe('ali')
  })
})
