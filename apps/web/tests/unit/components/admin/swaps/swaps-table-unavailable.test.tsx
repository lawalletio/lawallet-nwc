import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { SwapsTable } from '@/components/admin/swaps/swaps-table'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const SWAPS = '/api/wallet/swaps'
const IN_PROGRESS = {
  id: 'swap-1',
  provider: 'wapu',
  destination: 'mi.alias.mp',
  holderName: 'Juan Perez',
  amountArs: 10_000,
  amountSats: 12_500,
  amountUsdt: null,
  network: 'lightning',
  status: 'PENDING',
  paidAt: '2026-08-10T11:01:00.000Z',
  createdAt: '2026-08-10T11:00:00.000Z'
}

/** The table as the page renders it with no provider on: without `onNew`. */
function renderTable() {
  const onOpen = vi.fn()
  render(<SwapsTable page={1} onPageChange={() => {}} onOpen={onOpen} />)
  return onOpen
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
})

describe('SwapsTable with no provider on', () => {
  it('still lists a swap in progress and opens it', async () => {
    respond('get', SWAPS, {
      items: [IN_PROGRESS],
      total: 1,
      page: 1,
      pageSize: 10
    })
    const onOpen = renderTable()

    await userEvent.click(
      await screen.findByRole('button', { name: /Juan Perez/ })
    )
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('swap-1')
    expect(screen.queryByText('Swaps are not available.')).toBeNull()
  })

  it('says swaps are not available to a user who has none', async () => {
    respond('get', SWAPS, { items: [], total: 0, page: 1, pageSize: 10 })
    renderTable()

    expect(
      await screen.findByText('Swaps are not available.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New swap' })).toBeNull()
  })

  it('shows a failed load with a retry, not an empty table', async () => {
    respondError('get', SWAPS, 500, 'database unavailable')
    renderTable()

    expect(await screen.findByText('database unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('table')).toBeNull()

    respond('get', SWAPS, {
      items: [IN_PROGRESS],
      total: 1,
      page: 1,
      pageSize: 10
    })
    await userEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(await screen.findByRole('table')).toHaveTextContent('Juan Perez')
  })
})
