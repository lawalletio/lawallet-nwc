import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'
import { swapDto } from '@/tests/helpers/swap-ui-fixtures'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { SwapsTable } from '@/components/admin/swaps/swaps-table'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const PAGE_PATH = '/api/wallet/swaps'

function setup(page = 1) {
  const handlers = {
    onPageChange: vi.fn(),
    onOpen: vi.fn(),
    onNew: vi.fn()
  }
  render(<SwapsTable page={page} {...handlers} />)
  return handlers
}

const page = (items: ReturnType<typeof swapDto>[], total = items.length) => ({
  items,
  total,
  page: 1,
  pageSize: 10
})

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('SwapsTable', () => {
  it('asks the server for the requested page, ten swaps at a time', async () => {
    const seen = respond('get', PAGE_PATH, page([swapDto()], 25))
    setup(2)

    await screen.findByRole('table')
    expect(seen[0].path).toBe('/api/wallet/swaps?page=2&pageSize=10')
  })

  it('offers a first swap when the user has none', async () => {
    respond('get', PAGE_PATH, page([]))
    const { onNew } = setup()

    expect(await screen.findByText('No swaps yet.')).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'New swap' }))
    expect(onNew).toHaveBeenCalledOnce()
  })

  it('lists each swap with its recipient, provider, amounts and status', async () => {
    respond(
      'get',
      PAGE_PATH,
      page([
        swapDto({ id: 'paid', paidAt: '2026-08-10T11:01:00.000Z' }),
        swapDto({
          id: 'usdt',
          provider: 'bullbitcoin',
          holderName: null,
          destination: '0000003100010000000001',
          amountArs: 50_000,
          amountSats: 0,
          amountUsdt: 35.2,
          status: 'COMPLETED'
        })
      ])
    )
    setup()

    const [, paid, usdt] = within(
      await screen.findByRole('table')
    ).getAllByRole('row')
    expect(paid).toHaveTextContent('Juan Perez')
    expect(paid).toHaveTextContent('mi.alias.mp')
    expect(paid).toHaveTextContent('Wapu')
    expect(paid).toHaveTextContent('10.000 ARS')
    expect(paid).toHaveTextContent('12,500 sats')
    expect(paid).toHaveTextContent('Transfer in progress')

    // No holder on record: the row still names who it went to.
    expect(usdt).toHaveTextContent('Recipient')
    expect(usdt).toHaveTextContent('0000003100010000000001')
    expect(usdt).toHaveTextContent('Bull Bitcoin')
    expect(usdt).toHaveTextContent('50.000 ARS')
    expect(usdt).toHaveTextContent('35.2 USDT')
    expect(usdt).toHaveTextContent('Delivered')
  })

  it('opens the swap whose row is clicked', async () => {
    respond(
      'get',
      PAGE_PATH,
      page([swapDto({ id: 'a' }), swapDto({ id: 'b' })])
    )
    const { onOpen } = setup()

    const rows = within(await screen.findByRole('table')).getAllByRole('row')
    await userEvent.click(rows[2])

    expect(onOpen).toHaveBeenCalledExactlyOnceWith('b')
  })

  it('opens a swap from the mobile list, named by its destination when the holder is unknown', async () => {
    respond(
      'get',
      PAGE_PATH,
      page([swapDto({ id: 'a', holderName: null, status: 'FAILED' })])
    )
    const { onOpen } = setup()

    const card = await screen.findByRole('button', { name: /mi\.alias\.mp/ })
    expect(card).toHaveTextContent('Failed')
    await userEvent.click(card)

    expect(onOpen).toHaveBeenCalledExactlyOnceWith('a')
  })

  it('pages through the list only when there is more than one page', async () => {
    respond('get', PAGE_PATH, page([swapDto()], 25))
    const { onPageChange } = setup(2)

    const nav = await screen.findByRole('navigation', { name: 'Pagination' })
    await userEvent.click(within(nav).getByRole('button', { name: '3' }))
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith(3)
  })

  it('shows no pagination for a single page of swaps', async () => {
    respond('get', PAGE_PATH, page([swapDto()]))
    setup()

    await screen.findByRole('table')
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull()
  })
})
