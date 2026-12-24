import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = { limit: number; cursor: string | null }

const mocks = vi.hoisted(() => ({
  pageCalls: [] as PageParams[],
  page: (_: PageParams): { items: unknown[]; nextCursor: string | null } => ({
    items: [],
    nextCursor: null
  })
}))

vi.mock('@/lib/client/hooks/use-withdraw-links', () => ({
  useWithdrawLinksPage: (params: PageParams) => {
    mocks.pageCalls.push(params)
    return {
      data: mocks.page(params),
      loading: false,
      error: null,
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
    expect(previous()).toBeDisabled()

    await user.click(next())
    expect(lastCall()).toEqual({ limit: 10, cursor: 'c1' })
    expect(shown('second-page')).toBe(true)
    expect(shown('first-page')).toBe(false)
    expect(next()).toBeDisabled()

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

    await user.click(previous())
    expect(shown('first-page')).toBe(true)
  })
})
