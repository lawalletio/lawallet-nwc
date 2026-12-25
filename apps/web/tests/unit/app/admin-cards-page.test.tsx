import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = {
  limit: number
  cursor: string | null
  q: string
  designId?: string
}

const mocks = vi.hoisted(() => ({
  pageCalls: [] as { params: PageParams; enabled: boolean }[],
  page: (_: PageParams): { items: unknown[]; nextCursor: string | null } => ({
    items: [],
    nextCursor: null
  }),
  /** Cursors whose page is still on its way. */
  pending: new Set<string | null>(),
  own: [] as unknown[],
  designs: [] as unknown[],
  error: null as Error | null,
  /** What the hook still holds when a request fails. */
  kept: null as { items: unknown[]; nextCursor: null } | null,
  refetch: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ role: 'ADMIN', isAuthorized: () => true })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: null })
}))

vi.mock('@/lib/client/hooks/use-cards', () => ({
  useCardsPage: (params: PageParams, options?: { enabled?: boolean }) => {
    const enabled = options?.enabled ?? true
    mocks.pageCalls.push({ params, enabled })
    const loading = enabled && mocks.pending.has(params.cursor)
    const failed = enabled ? mocks.error : null
    return {
      data: failed
        ? mocks.kept
        : enabled && !loading
          ? mocks.page(params)
          : null,
      loading,
      error: failed,
      refetch: mocks.refetch
    }
  },
  useMyCards: (options?: { enabled?: boolean }) => ({
    data: (options?.enabled ?? true) ? mocks.own : null,
    loading: false,
    refetch: vi.fn()
  }),
  useCardCounts: () => ({
    data: { total: 41, paired: 17, blocked: 3 },
    loading: false,
    refetch: vi.fn()
  }),
  useCardMutations: () => ({ setCardKind: vi.fn() }),
  useMyCardMutations: () => ({ setCardKind: vi.fn() })
}))

vi.mock('@/lib/client/hooks/use-designs', () => ({
  useDesigns: () => ({
    data: mocks.designs,
    loading: false,
    refetch: vi.fn()
  }),
  useDesignMutations: () => ({})
}))

// Radix Select does not open in happy-dom; a native select drives the same
// `onValueChange`.
vi.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    children
  }: {
    value: string
    onValueChange: (value: string) => void
    children: React.ReactNode
  }) => (
    <select
      aria-label="Design filter"
      value={value}
      onChange={e => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  SelectItem: ({
    value,
    children
  }: {
    value: string
    children: React.ReactNode
  }) => <option value={value}>{children}</option>
}))

vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))
vi.mock('@/components/admin/create-card-dialog', () => ({
  CreateCardDialog: () => null
}))
vi.mock('@/components/admin/bulk-card-guide-dialog', () => ({
  BulkCardGuideDialog: () => null
}))
vi.mock('@/components/admin/dev-remove-all-cards', () => ({
  DevRemoveAllCards: () => null
}))
vi.mock('@/components/admin/upload-design-dialog', () => ({
  UploadDesignDialog: () => null
}))
vi.mock('@/components/admin/design-image', () => ({ DesignImage: () => null }))
vi.mock('@/components/admin/permission-guard', () => ({
  PermissionGuard: () => null
}))
vi.mock('@/components/admin/master-card-toggle', () => ({
  CardRowActions: () => null,
  MasterCardIcon: () => null
}))

import CardsPage from '@/app/admin/cards/page'

function card(id: string) {
  return {
    id,
    title: null,
    designId: 'design-1',
    design: null,
    ntag424: null,
    lightningAddress: null,
    remoteWalletId: null,
    defaultRemoteWalletId: null,
    blocked: false,
    disabled: false,
    kind: 'SIMPLE',
    masterCardId: null,
    createdAt: '2026-01-02T03:04:05.000Z',
    updatedAt: '2026-01-02T03:04:05.000Z'
  }
}

function design(n: number, archivedAt: string | null = null) {
  return {
    id: `design-${n}`,
    description: n === 1 ? 'Blue' : `Design ${n}`,
    image: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    archivedAt
  }
}

const lastCall = () => mocks.pageCalls.at(-1)!
const shown = (id: string) =>
  document.querySelector(`a[href="/admin/cards/${id}"]`) !== null

async function showAllCards() {
  await userEvent.click(screen.getByRole('switch', { name: 'Show all cards' }))
}

beforeEach(() => {
  mocks.pageCalls.length = 0
  mocks.pending.clear()
  mocks.error = null
  mocks.kept = null
  mocks.refetch.mockClear()
  mocks.page = ({ cursor }) =>
    cursor === 'card-a'
      ? { items: [card('card-b')], nextCursor: null }
      : { items: [card('card-a')], nextCursor: 'card-a' }
  mocks.own = Array.from({ length: 25 }, (_, n) => card(`own-${n}`))
  mocks.designs = [design(1)]
})

describe('CardsPage', () => {
  it('keeps the own-cards view on the whole list with numbered pages', async () => {
    render(<CardsPage />)

    // The admin list is not asked for until the toggle is on.
    expect(mocks.pageCalls.every(call => !call.enabled)).toBe(true)
    expect(screen.getByText('Showing 1–10 of 25')).toBeInTheDocument()
    expect(shown('own-0')).toBe(true)

    await userEvent.click(screen.getByRole('button', { name: '3' }))
    expect(screen.getByText('Showing 21–25 of 25')).toBeInTheDocument()
    expect(shown('own-24')).toBe(true)
  })

  it('goes back a page when the last design of a page is archived', async () => {
    const designShown = (n: number) =>
      document.querySelector(`a[href="/admin/card-designs/design-${n}"]`) !==
      null
    mocks.designs = [1, 2, 3, 4, 5, 6, 7].map(n => design(n))
    const { rerender } = render(<CardsPage />)
    await showAllCards()
    await userEvent.click(screen.getByRole('button', { name: '2' }))
    expect(designShown(7)).toBe(true)
    expect(designShown(1)).toBe(false)

    mocks.designs = [1, 2, 3, 4, 5, 6].map(n => design(n))
    rerender(<CardsPage />)
    expect(designShown(1)).toBe(true)
  })

  it('asks the server for one page of all cards and shows the global totals', async () => {
    render(<CardsPage />)
    await showAllCards()

    expect(lastCall()).toEqual({
      params: { limit: 10, cursor: null, q: '', designId: undefined },
      enabled: true
    })
    // One row is loaded; the stat cards still show every card.
    expect(shown('card-a')).toBe(true)
    expect(screen.getByText('41')).toBeInTheDocument()
    expect(screen.getByText('17')).toBeInTheDocument()
    expect(screen.queryByText(/^Showing/)).not.toBeInTheDocument()
  })

  it('shows a failed request as an error, not as an empty list', async () => {
    mocks.error = new Error('Database unavailable')
    render(<CardsPage />)
    await showAllCards()

    expect(screen.getByText('Couldn’t load the cards')).toBeInTheDocument()
    expect(screen.getByText('Database unavailable')).toBeInTheDocument()
    expect(screen.queryByText('No cards found')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the rows on screen when a page or a search fails', async () => {
    mocks.error = new Error('Database unavailable')
    mocks.kept = { items: [card('card-a')], nextCursor: null }
    render(<CardsPage />)
    await showAllCards()

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn’t load the cards. These are the last ones that loaded.'
    )
    expect(shown('card-a')).toBe(true)
  })

  it('does not call a failed search empty when the one before it was', async () => {
    mocks.error = new Error('Database unavailable')
    mocks.kept = { items: [], nextCursor: null }
    render(<CardsPage />)
    await showAllCards()

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText(/No cards/)).not.toBeInTheDocument()
  })

  it('does not let the search grow past what the server accepts', () => {
    render(<CardsPage />)
    expect(
      screen.getByPlaceholderText('Search cards by ID, pubkey or address...')
    ).toHaveAttribute('maxlength', '200')
  })

  it('moves to the next page by cursor and comes back', async () => {
    render(<CardsPage />)
    await showAllCards()

    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().params.cursor).toBe('card-a')
    expect(shown('card-b')).toBe(true)
    expect(shown('card-a')).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: /previous/i }))
    expect(lastCall().params.cursor).toBeNull()
    expect(shown('card-a')).toBe(true)
  })

  it('sends the search to the server and restarts from the first page', async () => {
    render(<CardsPage />)
    await showAllCards()
    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().params.cursor).toBe('card-a')

    await userEvent.type(
      screen.getByPlaceholderText('Search cards by ID, pubkey or address...'),
      'ali'
    )

    // The cursor of the old search is dropped at once; the query follows
    // after the typing pause.
    expect(lastCall().params.cursor).toBeNull()
    await waitFor(() => expect(lastCall().params.q).toBe('ali'))
    expect(lastCall().params.cursor).toBeNull()
  })

  it('sends the design filter to the server and restarts from the first page', async () => {
    render(<CardsPage />)
    await showAllCards()
    await userEvent.click(screen.getByRole('button', { name: /next/i }))

    await userEvent.selectOptions(
      screen.getByLabelText('Design filter'),
      'design-1'
    )

    expect(lastCall().params).toMatchObject({
      cursor: null,
      designId: 'design-1'
    })
  })

  it('keeps the pager, and the focus on Next, while the next page loads', async () => {
    render(<CardsPage />)
    await showAllCards()
    mocks.pending.add('card-a')

    const next = screen.getByRole('button', { name: /next/i })
    await userEvent.click(next)

    expect(lastCall().params.cursor).toBe('card-a')
    expect(shown('card-a')).toBe(false)
    expect(next).toBeInTheDocument()
    expect(next).toHaveFocus()
    expect(next).toHaveAttribute('aria-disabled', 'true')
  })

  it('keeps Next off until the typed search is the one on screen', async () => {
    render(<CardsPage />)
    await showAllCards()
    const next = () => screen.getByRole('button', { name: /next/i })
    expect(next()).toHaveAttribute('aria-disabled', 'false')

    await userEvent.type(
      screen.getByPlaceholderText('Search cards by ID, pubkey or address...'),
      'ali'
    )

    // The list and its cursor still belong to the previous search.
    expect(lastCall().params.q).toBe('')
    expect(next()).toHaveAttribute('aria-disabled', 'true')
    await waitFor(() =>
      expect(next()).toHaveAttribute('aria-disabled', 'false')
    )
    expect(lastCall().params.q).toBe('ali')
  })
})
