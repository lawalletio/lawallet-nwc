import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = { limit: number; cursor: string | null; q: string }

const mocks = vi.hoisted(() => ({
  pageCalls: [] as PageParams[],
  page: (_: PageParams): { items: unknown[]; nextCursor: string | null } => ({
    items: [],
    nextCursor: null
  })
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() })
}))

vi.mock('@/lib/client/hooks/use-users', () => ({
  useUsersPage: (params: PageParams) => {
    mocks.pageCalls.push(params)
    return { data: mocks.page(params), loading: false }
  },
  useUserCounts: () => ({
    data: { total: 41, admins: 2, withAddress: 30, withNwc: 17 },
    loading: false
  })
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

  it('keeps Next off until the typed search is the one on screen', async () => {
    render(<UsersPage />)
    const next = () => screen.getByRole('button', { name: /next/i })
    expect(next()).toBeEnabled()

    await userEvent.type(screen.getByLabelText('Search users'), 'ali')

    // The list and its cursor still belong to the previous search.
    expect(lastCall().q).toBe('')
    expect(next()).toBeDisabled()
    await waitFor(() => expect(next()).toBeEnabled())
    expect(lastCall().q).toBe('ali')
  })
})
