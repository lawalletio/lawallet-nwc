import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  CursorPagination,
  useCursorPagination,
  useLocalPagination
} from '@/components/wallet/shared/cursor-pagination'

type Props = Parameters<typeof CursorPagination>[0]

function show(overrides: Partial<Props> = {}) {
  const props: Props = {
    label: 'payments',
    page: 2,
    hasNext: true,
    loading: false,
    onPrevious: vi.fn(),
    onNext: vi.fn(),
    ...overrides
  }
  render(<CursorPagination {...props} />)
  return props
}

const previous = () =>
  screen.getByRole('button', { name: 'Previous payments page' })
const next = () => screen.getByRole('button', { name: 'Next payments page' })

describe('CursorPagination', () => {
  it('stays out of the way when everything fits on one page', () => {
    show({ page: 1, hasNext: false })

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText('Page 1')).toBeNull()
  })

  it('shows the page number and moves both ways from a middle page', async () => {
    const user = userEvent.setup()
    const props = show()

    expect(screen.getByText('Page 2')).toBeInTheDocument()
    await user.click(next())
    await user.click(previous())

    expect(props.onNext).toHaveBeenCalledTimes(1)
    expect(props.onPrevious).toHaveBeenCalledTimes(1)
  })

  it('cannot go back from the first page', () => {
    show({ page: 1 })

    expect(previous()).toBeDisabled()
    expect(next()).toBeEnabled()
  })

  it('cannot go past the last page', () => {
    show({ hasNext: false })

    expect(previous()).toBeEnabled()
    expect(next()).toBeDisabled()
  })

  it('locks both directions while a page is loading', async () => {
    const user = userEvent.setup()
    const props = show({ loading: true })

    expect(previous()).toBeDisabled()
    expect(next()).toBeDisabled()
    await user.click(next())

    expect(props.onNext).not.toHaveBeenCalled()
  })
})

/** A list paged by the server: each page names the cursor of the next. */
function ServerPaged({ pages }: { pages: Record<string, string | null> }) {
  const paging = useCursorPagination()
  const key = paging.cursor ?? 'first'
  return (
    <>
      <p>
        cursor {key}, page {paging.page}
      </p>
      <button onClick={() => paging.next(pages[key])}>next</button>
      <button onClick={paging.previous}>previous</button>
      <button onClick={paging.reset}>reset</button>
    </>
  )
}

describe('useCursorPagination', () => {
  const PAGES = { first: 'c2', c2: 'c3', c3: null }

  it('walks forward on the server’s cursors and back over the ones it visited', async () => {
    const user = userEvent.setup()
    render(<ServerPaged pages={PAGES} />)
    expect(screen.getByText('cursor first, page 1')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'next' }))
    await user.click(screen.getByRole('button', { name: 'next' }))
    expect(screen.getByText('cursor c3, page 3')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'previous' }))
    expect(screen.getByText('cursor c2, page 2')).toBeInTheDocument()
  })

  it('stays on the last page when the server names no further cursor', async () => {
    const user = userEvent.setup()
    render(<ServerPaged pages={{ first: null }} />)

    await user.click(screen.getByRole('button', { name: 'next' }))

    expect(screen.getByText('cursor first, page 1')).toBeInTheDocument()
  })

  it('stays on the first page when asked to go back from it', async () => {
    const user = userEvent.setup()
    render(<ServerPaged pages={PAGES} />)

    await user.click(screen.getByRole('button', { name: 'previous' }))

    expect(screen.getByText('cursor first, page 1')).toBeInTheDocument()
  })

  it('returns to the first page on reset', async () => {
    const user = userEvent.setup()
    render(<ServerPaged pages={PAGES} />)
    await user.click(screen.getByRole('button', { name: 'next' }))
    await user.click(screen.getByRole('button', { name: 'next' }))

    await user.click(screen.getByRole('button', { name: 'reset' }))

    expect(screen.getByText('cursor first, page 1')).toBeInTheDocument()
  })
})

function LocalPaged({ items }: { items: string[] }) {
  const paging = useLocalPagination(items, 2)
  return (
    <>
      <p>
        page {paging.page} of {paging.pageCount}: {paging.items.join(' ')}
      </p>
      <button onClick={paging.next} disabled={!paging.hasNext}>
        next
      </button>
      <button onClick={paging.previous}>previous</button>
      <button
        onClick={() => {
          paging.next()
          paging.next()
        }}
      >
        skip two
      </button>
    </>
  )
}

describe('useLocalPagination', () => {
  const FIVE = ['a', 'b', 'c', 'd', 'e']

  it('slices the list into pages and stops at both ends', async () => {
    const user = userEvent.setup()
    render(<LocalPaged items={FIVE} />)
    expect(screen.getByText('page 1 of 3: a b')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'previous' }))
    expect(screen.getByText('page 1 of 3: a b')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'next' }))
    await user.click(screen.getByRole('button', { name: 'next' }))
    expect(screen.getByText('page 3 of 3: e')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'skip two' }))
    expect(screen.getByText('page 3 of 3: e')).toBeInTheDocument()
  })

  it('advances two pages for two presses that land together', async () => {
    const user = userEvent.setup()
    render(<LocalPaged items={FIVE} />)

    await user.click(screen.getByRole('button', { name: 'skip two' }))

    expect(screen.getByText('page 3 of 3: e')).toBeInTheDocument()
  })

  it('shows one empty page for an empty list', () => {
    render(<LocalPaged items={[]} />)

    expect(screen.getByText(/page 1 of 1:/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'next' })).toBeDisabled()
  })

  it('falls back to the new last page when the list shrinks, so Previous works at once', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<LocalPaged items={FIVE} />)
    await user.click(screen.getByRole('button', { name: 'skip two' }))

    rerender(<LocalPaged items={['a', 'b', 'c']} />)
    expect(screen.getByText('page 2 of 2: c')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'previous' }))
    expect(screen.getByText('page 1 of 2: a b')).toBeInTheDocument()
  })
})
