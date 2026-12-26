import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { DataTablePagination } from '@/components/admin/data-table-pagination'

function renderPagination(page: number, totalPages: number) {
  const onPageChange = vi.fn()
  render(
    <DataTablePagination
      page={page}
      totalPages={totalPages}
      onPageChange={onPageChange}
    />
  )
  return onPageChange
}

/** The numbered page buttons, in order, as the user reads them. */
function pageButtons() {
  return within(screen.getByRole('navigation', { name: 'Pagination' }))
    .getAllByRole('button')
    .map(button => button.textContent)
    .filter(label => label !== 'Previous' && label !== 'Next')
}

describe('DataTablePagination', () => {
  it.each([0, 1])('is not shown for a list of %i page(s)', totalPages => {
    renderPagination(1, totalPages)

    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('lists every page when there are five or fewer', () => {
    renderPagination(2, 5)

    expect(pageButtons()).toEqual(['1', '2', '3', '4', '5'])
    expect(screen.getByRole('button', { name: '2' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByRole('button', { name: '3' })).not.toHaveAttribute(
      'aria-current'
    )
  })

  it.each([
    ['near the start', 2, ['1', '2', '3', '4', '10']],
    ['in the middle', 5, ['1', '4', '5', '6', '10']],
    ['near the end', 9, ['1', '7', '8', '9', '10']]
  ])(
    'keeps the first, last and neighbouring pages of a long list %s',
    (_label, page, expected) => {
      renderPagination(page, 10)

      expect(pageButtons()).toEqual(expected)
      expect(
        screen.getByRole('button', { name: String(page) })
      ).toHaveAttribute('aria-current', 'page')
    }
  )

  it('asks for the clicked page', async () => {
    const user = userEvent.setup()
    const onPageChange = renderPagination(5, 10)

    await user.click(screen.getByRole('button', { name: '6' }))
    await user.click(screen.getByRole('button', { name: '10' }))

    expect(onPageChange.mock.calls).toEqual([[6], [10]])
  })

  it('steps one page back and forward', async () => {
    const user = userEvent.setup()
    const onPageChange = renderPagination(5, 10)

    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(onPageChange.mock.calls).toEqual([[4], [6]])
  })

  it('cannot step before the first page', async () => {
    const user = userEvent.setup()
    const onPageChange = renderPagination(1, 3)

    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Previous' }))

    expect(onPageChange).not.toHaveBeenCalled()
  })

  it('cannot step past the last page', async () => {
    const user = userEvent.setup()
    const onPageChange = renderPagination(3, 3)

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(onPageChange).not.toHaveBeenCalled()
  })
})
