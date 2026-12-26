import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'

/** Two pages. Each one has no data, so no cursor either, until it loads. */
function harness() {
  let load!: () => void
  function List() {
    const pagination = useCursorPagination()
    const [loaded, setLoaded] = useState<number | null>(1)
    const loading = loaded !== pagination.page
    load = () => setLoaded(pagination.page)
    return (
      <CursorPagination
        label="users"
        page={pagination.page}
        hasNext={!loading && pagination.page === 1}
        loading={loading}
        onPrevious={pagination.previous}
        onNext={() => pagination.next('cursor')}
      />
    )
  }
  render(<List />)
  return { finishLoading: () => act(() => load()) }
}

const next = () => screen.getByRole('button', { name: /next/i })
const previous = () => screen.getByRole('button', { name: /previous/i })
const page = () => screen.getByText(/page \d/i).textContent

describe('CursorPagination', () => {
  it('keeps keyboard focus through every page load', async () => {
    const { finishLoading } = harness()
    next().focus()
    await userEvent.keyboard('{Enter}')
    expect(page()).toMatch(/2/)
    expect(next()).toHaveFocus()
    finishLoading()
    // The last page: off, and still where the focus is.
    expect(next()).toHaveFocus()
    expect(next()).toHaveAttribute('aria-disabled', 'true')

    previous().focus()
    await userEvent.keyboard('{Enter}')
    // Page 1 while it loads: it cannot know yet that there is a next one.
    expect(page()).toMatch(/1/)
    expect(previous()).toHaveFocus()
    finishLoading()
    expect(previous()).toHaveFocus()
  })

  it('ignores the keyboard on a button that is off', async () => {
    harness()
    previous().focus()
    await userEvent.keyboard('{Enter}')
    expect(page()).toMatch(/1/)

    next().focus()
    // The second press lands while page 2 is loading.
    await userEvent.keyboard('{Enter}{Enter}')
    expect(page()).toMatch(/2/)
  })

  it('shows nothing for a list of one page, loading or not', () => {
    const pager = (loading: boolean) => (
      <CursorPagination
        label="users"
        page={1}
        hasNext={false}
        loading={loading}
        onPrevious={() => {}}
        onNext={() => {}}
      />
    )
    const { rerender } = render(pager(true))
    expect(screen.queryByRole('button')).toBeNull()
    rerender(pager(false))
    expect(screen.queryByRole('button')).toBeNull()
  })
})
