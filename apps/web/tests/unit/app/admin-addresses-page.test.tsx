import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type PageParams = { limit: number; cursor: string | null; q: string }
type Page = { items: unknown[]; nextCursor: string | null }

const mocks = vi.hoisted(() => ({
  role: 'USER' as 'ADMIN' | 'USER',
  mine: {
    data: [] as unknown[],
    loading: false,
    refetch: vi.fn()
  },
  all: {
    data: { items: [], nextCursor: null } as Page | undefined,
    loading: false,
    error: null as Error | null,
    refetch: vi.fn()
  },
  pageCalls: [] as { params: PageParams; enabled: boolean }[],
  /** When set, the admin list answers per request instead of with `all`. */
  page: null as ((params: PageParams) => Page) | null
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    replace: vi.fn(),
    push: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn()
  }),
  useSearchParams: () => new URLSearchParams()
}))

vi.mock('next/image', () => ({ __esModule: true, default: () => null }))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { domain: 'lawallet.io' }, loading: false })
}))

vi.mock('@/lib/client/hooks/use-wallet-addresses', () => ({
  useMyAddresses: () => mocks.mine,
  useAddressMutations: () => ({
    setAsPrimary: vi.fn(),
    settingPrimary: false
  })
}))

vi.mock('@/lib/client/hooks/use-addresses', () => ({
  useAddressesPage: (params: PageParams, enabled = true) => {
    mocks.pageCalls.push({ params, enabled })
    return mocks.page ? { ...mocks.all, data: mocks.page(params) } : mocks.all
  }
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    status: 'authenticated',
    role: mocks.role,
    apiClient: { post: vi.fn(), get: vi.fn() }
  })
}))

vi.mock('@/components/ui/sidebar', () => ({
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() })
}))

vi.mock('@/components/wallet/new-address-dialog', () => ({
  NewAddressDialog: () => null
}))

import AdminAddressesPage from '@/app/admin/addresses/page'

function headerColumnCount(container: HTMLElement) {
  return container.querySelectorAll('thead th').length
}

function fillerColSpan(container: HTMLElement) {
  return container.querySelector('tbody td')?.getAttribute('colspan')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.role = 'USER'
  mocks.mine = { data: [], loading: false, refetch: vi.fn() }
  mocks.all = {
    data: { items: [], nextCursor: null },
    loading: false,
    error: null,
    refetch: vi.fn()
  }
  mocks.pageCalls.length = 0
  mocks.page = null
})

describe('AdminAddressesPage filler rows', () => {
  it('spans the empty-state cell across all 4 columns', () => {
    const { container } = render(<AdminAddressesPage />)

    expect(screen.getByText(/have any addresses yet/)).toBeTruthy()
    expect(headerColumnCount(container)).toBe(4)
    expect(fillerColSpan(container)).toBe('4')
  })

  it('spans the loading-state cell across all 4 columns', () => {
    mocks.mine.loading = true

    const { container } = render(<AdminAddressesPage />)

    expect(container.querySelector('.animate-spin')).toBeTruthy()
    expect(headerColumnCount(container)).toBe(4)
    expect(fillerColSpan(container)).toBe('4')
  })

  it('spans the empty-state cell across all 5 columns in admin view', async () => {
    mocks.role = 'ADMIN'

    const { container } = render(<AdminAddressesPage />)

    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    expect(screen.getByText('No Lightning addresses exist yet.')).toBeTruthy()
    expect(headerColumnCount(container)).toBe(5)
    expect(fillerColSpan(container)).toBe('5')
  })

  it('spans the loading-state cell across all 5 columns in admin view', async () => {
    mocks.role = 'ADMIN'
    mocks.all.loading = true

    const { container } = render(<AdminAddressesPage />)

    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    expect(container.querySelector('.animate-spin')).toBeTruthy()
    expect(headerColumnCount(container)).toBe(5)
    expect(fillerColSpan(container)).toBe('5')
  })
})

describe('AdminAddressesPage all-users paging', () => {
  function address(username: string) {
    return {
      username,
      pubkey: 'a'.repeat(64),
      mode: 'IDLE',
      redirect: null,
      remoteWalletId: null,
      remoteWalletName: null,
      isPrimary: false,
      nwcMode: 'NONE',
      bip353: false,
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-02T03:04:05.000Z'
    }
  }

  const lastCall = () => mocks.pageCalls.at(-1)!
  const shown = (username: string) =>
    document.querySelector(`a[href="/admin/addresses/${username}"]`) !== null

  beforeEach(() => {
    mocks.role = 'ADMIN'
    mocks.page = ({ cursor }) =>
      cursor === 'alice'
        ? { items: [address('bob')], nextCursor: null }
        : { items: [address('alice')], nextCursor: 'alice' }
  })

  it('never asks for the admin list as a plain user', () => {
    mocks.role = 'USER'
    render(<AdminAddressesPage />)

    expect(mocks.pageCalls.length).toBeGreaterThan(0)
    expect(mocks.pageCalls.every(call => !call.enabled)).toBe(true)
    expect(screen.queryByLabelText('Search addresses')).toBeNull()
  })

  it('asks the server for one page, moves by cursor and comes back', async () => {
    render(<AdminAddressesPage />)
    expect(lastCall()).toEqual({
      params: { limit: 10, cursor: null, q: '' },
      enabled: true
    })

    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))
    expect(shown('alice')).toBe(true)

    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().params.cursor).toBe('alice')
    expect(shown('bob')).toBe(true)
    expect(shown('alice')).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: /previous/i }))
    expect(lastCall().params.cursor).toBeNull()
    expect(shown('alice')).toBe(true)
  })

  it('sends the search to the server and restarts from the first page', async () => {
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))
    await userEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(lastCall().params.cursor).toBe('alice')

    await userEvent.type(screen.getByLabelText('Search addresses'), 'ali')

    // The cursor of the old search is dropped at once; the query follows
    // after the typing pause.
    expect(lastCall().params.cursor).toBeNull()
    await waitFor(() => expect(lastCall().params.q).toBe('ali'))
    expect(lastCall().params.cursor).toBeNull()
  })

  it('says so when a search matches nothing', async () => {
    mocks.page = () => ({ items: [], nextCursor: null })
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    await userEvent.type(screen.getByLabelText('Search addresses'), 'zzz')

    await waitFor(() =>
      expect(screen.getByText('No addresses match your search.')).toBeTruthy()
    )
  })

  it('says there are no more addresses on a later page that came back empty', async () => {
    mocks.page = ({ cursor }) =>
      cursor === 'alice'
        ? { items: [], nextCursor: null }
        : { items: [address('alice')], nextCursor: 'alice' }
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    await userEvent.click(screen.getByRole('button', { name: /next/i }))

    expect(screen.getByText('No more addresses.')).toBeTruthy()
    expect(screen.queryByText('No Lightning addresses exist yet.')).toBeNull()
    // The way back stays on screen.
    expect(screen.getByRole('button', { name: /previous/i })).toHaveAttribute(
      'aria-disabled',
      'false'
    )
  })

  it.each(['', 'zzz'])(
    'shows a failed request as an error with a retry (search "%s")',
    async search => {
      mocks.page = null
      mocks.all = { ...mocks.all, data: undefined, error: new Error('500') }
      render(<AdminAddressesPage />)
      await userEvent.click(screen.getByRole('switch', { name: 'All users' }))
      if (search) {
        await userEvent.type(screen.getByLabelText('Search addresses'), search)
        await waitFor(() => expect(lastCall().params.q).toBe(search))
      }

      expect(screen.getByText('Couldn’t load the addresses')).toBeTruthy()
      expect(screen.queryByText(/No addresses match|exist yet/)).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: /retry/i }))
      expect(mocks.all.refetch).toHaveBeenCalledOnce()
    }
  )

  it('keeps the rows on screen when a page or a search fails', async () => {
    mocks.all.error = new Error('500')
    mocks.page = () => ({ items: [address('alice')], nextCursor: null })
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Couldn’t load the addresses. These are the last ones that loaded.'
    )
    expect(shown('alice')).toBe(true)
  })

  it('does not call a failed search empty when the one before it was', async () => {
    mocks.all.error = new Error('500')
    mocks.page = () => ({ items: [], nextCursor: null })
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByText(/No addresses match|exist yet/)).toBeNull()
  })

  it('keeps Next off until the typed search is the one on screen', async () => {
    render(<AdminAddressesPage />)
    await userEvent.click(screen.getByRole('switch', { name: 'All users' }))
    const next = () => screen.getByRole('button', { name: /next/i })
    expect(next()).toHaveAttribute('aria-disabled', 'false')

    await userEvent.type(screen.getByLabelText('Search addresses'), 'ali')

    // The list and its cursor still belong to the previous search.
    expect(lastCall().params.q).toBe('')
    expect(next()).toHaveAttribute('aria-disabled', 'true')
    await waitFor(() =>
      expect(next()).toHaveAttribute('aria-disabled', 'false')
    )
    expect(lastCall().params.q).toBe('ali')
  })
})
