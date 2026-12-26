import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = { limit: number; cursor: string | null }

const mocks = vi.hoisted(() => ({
  pageCalls: [] as PageParams[],
  page: (_: PageParams): { items: unknown[]; nextCursor: string | null } => ({
    items: [],
    nextCursor: null
  }),
  /** What the page after the first is doing instead of arriving. */
  secondPage: null as null | 'loading' | 'error',
  /** What the hook still holds when that page fails. */
  kept: null as { items: unknown[]; nextCursor: null } | null
}))

vi.mock('@/lib/client/hooks/use-withdraw-links', () => ({
  useWithdrawLinksPage: (params: PageParams) => {
    mocks.pageCalls.push(params)
    const stuck = params.cursor ? mocks.secondPage : null
    return {
      data: stuck ? mocks.kept : mocks.page(params),
      loading: stuck === 'loading',
      error: stuck === 'error' ? new Error('boom') : null,
      refetch: vi.fn()
    }
  }
}))
vi.mock('@/lib/client/hooks/use-remote-wallets', () => ({
  useRemoteWallets: () => ({ data: [] })
}))
vi.mock('@/components/admin/admin-topbar', () => ({ AdminTopbar: () => null }))
vi.mock(
  '@/components/admin/withdraw-links/create-withdraw-link-dialog',
  () => ({ CreateWithdrawLinkDialog: () => null })
)
vi.mock('@/components/admin/withdraw-links/withdraw-link-row-actions', () => ({
  WithdrawLinkRowActions: () => null
}))
vi.mock('@/components/admin/withdraw-links/withdraw-link-share-dialog', () => ({
  WithdrawLinkShareDialog: () => null
}))

import WithdrawLinksPage from '@/app/admin/withdraw-links/page'

function link(note: string) {
  return {
    id: note,
    walletId: 'w1',
    amountSats: 1000,
    description: note,
    status: 'ACTIVE',
    expiresAt: '2030-01-01T00:00:00.000Z',
    createdAt: '2026-01-02T03:04:05.000Z',
    claimedAt: null,
    paidAt: null,
    revokedAt: null,
    paymentHash: null,
    feesPaidSats: null,
    lastError: null
  }
}

const lastCall = () => mocks.pageCalls.at(-1)!
/** The note is rendered twice: under the amount on a phone, and in its column. */
const shown = (note: string) => screen.queryAllByText(note).length > 0
const next = () => screen.getByRole('button', { name: 'Next links page' })
const previous = () =>
  screen.getByRole('button', { name: 'Previous links page' })

beforeEach(() => {
  mocks.pageCalls.length = 0
  mocks.secondPage = null
  mocks.kept = null
  mocks.page = ({ cursor }) =>
    cursor === 'c1'
      ? { items: [link('second-page')], nextCursor: null }
      : { items: [link('first-page')], nextCursor: 'c1' }
})

describe('WithdrawLinksPage', () => {
  it('asks the server for one page and walks it by cursor', async () => {
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)

    expect(lastCall()).toEqual({ limit: 10, cursor: null })
    expect(shown('first-page')).toBe(true)
    expect(previous()).toHaveAttribute('aria-disabled', 'true')

    await user.click(next())
    expect(lastCall()).toEqual({ limit: 10, cursor: 'c1' })
    expect(shown('second-page')).toBe(true)
    expect(shown('first-page')).toBe(false)
    expect(next()).toHaveAttribute('aria-disabled', 'true')

    await user.click(previous())
    expect(lastCall()).toEqual({ limit: 10, cursor: null })
    expect(shown('first-page')).toBe(true)
  })

  it('shows the empty state, and no pager, when there are no links', () => {
    mocks.page = () => ({ items: [], nextCursor: null })
    render(<WithdrawLinksPage />)

    expect(screen.getByText('No withdraw links yet.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /links page/ })).toBeNull()
  })

  it('keeps Previous reachable on a later page that came back empty', async () => {
    mocks.page = ({ cursor }) =>
      cursor === 'c1'
        ? { items: [], nextCursor: null }
        : { items: [link('first-page')], nextCursor: 'c1' }
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)

    await user.click(next())
    expect(screen.queryByText('No withdraw links yet.')).toBeNull()
    expect(screen.getByText('No more links.')).toBeInTheDocument()

    await user.click(previous())
    expect(shown('first-page')).toBe(true)
  })

  it('keeps the Next button in place, off and focused, while the next page loads', async () => {
    mocks.secondPage = 'loading'
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)
    const button = next()

    await user.click(button)

    expect(shown('first-page')).toBe(false)
    expect(next()).toBe(button)
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(previous()).toHaveAttribute('aria-disabled', 'true')
  })

  it('keeps Previous usable when a later page fails to load', async () => {
    mocks.secondPage = 'error'
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)

    await user.click(next())
    expect(screen.getByText('Couldn’t load your links')).toBeInTheDocument()
    expect(previous()).toHaveAttribute('aria-disabled', 'false')

    await user.click(previous())
    expect(shown('first-page')).toBe(true)
    expect(screen.queryByText('Couldn’t load your links')).toBeNull()
  })

  it('keeps the rows on screen when the next page fails', async () => {
    mocks.secondPage = 'error'
    mocks.kept = { items: [link('first-page')], nextCursor: null }
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)

    await user.click(next())
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn’t load your links. These are the last ones that loaded.'
    )
    expect(shown('first-page')).toBe(true)
  })

  it('does not call a failed page empty when the one before it was', async () => {
    mocks.secondPage = 'error'
    mocks.kept = { items: [], nextCursor: null }
    const user = userEvent.setup()
    render(<WithdrawLinksPage />)

    await user.click(next())
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText(/No withdraw links yet|No more links/)).toBeNull()
  })
})
