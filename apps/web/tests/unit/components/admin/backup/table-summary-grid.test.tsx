import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TableSummaryGrid } from '@/components/admin/backup/table-summary-grid'

const counts = (
  total: number,
  fresh: number,
  identical: number,
  conflicting: number,
  invalid: number
) => ({ total, new: fresh, identical, conflicting, invalid })

describe('TableSummaryGrid', () => {
  it('says so when a merge finds no records in the backup', () => {
    render(
      <TableSummaryGrid
        tables={{ users: { counts: counts(0, 0, 0, 0, 0), conflicts: [] } }}
      />
    )

    expect(
      screen.getByText('This backup contains no records to restore.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Users')).toBeNull()
  })

  it('breaks each table down into new, conflicting, unchanged and invalid rows', () => {
    render(
      <TableSummaryGrid
        tables={{
          lightningAddresses: {
            counts: counts(10, 4, 3, 2, 1),
            conflicts: []
          }
        }}
      />
    )

    expect(screen.getByText('Lightning addresses')).toBeInTheDocument()
    expect(screen.getByText('10')).toBeInTheDocument()
    expect(screen.getByText('+4 new')).toBeInTheDocument()
    expect(screen.getByText('2 conflicts')).toBeInTheDocument()
    expect(screen.getByText('3 unchanged')).toBeInTheDocument()
    expect(screen.getByText('1 invalid')).toBeInTheDocument()
  })

  it('flags invalid rows even when every other row is new', () => {
    render(
      <TableSummaryGrid
        tables={{ cards: { counts: counts(3, 2, 0, 0, 1), conflicts: [] } }}
      />
    )

    expect(screen.getByText('1 invalid')).toBeInTheDocument()
    expect(screen.queryByText(/conflict/)).toBeNull()
    expect(screen.queryByText(/unchanged/)).toBeNull()
  })

  it('writes a single conflict in the singular', () => {
    render(
      <TableSummaryGrid
        tables={{ users: { counts: counts(1, 0, 0, 1, 0), conflicts: [] } }}
      />
    )

    expect(screen.getByText('1 conflict')).toBeInTheDocument()
    expect(screen.queryByText(/new/)).toBeNull()
  })

  it('lists only the tables that hold records when merging', () => {
    render(
      <TableSummaryGrid
        tables={{
          users: { counts: counts(2, 2, 0, 0, 0), conflicts: [] },
          cards: { counts: counts(0, 0, 0, 0, 0), conflicts: [] }
        }}
      />
    )

    expect(screen.getByText('Users')).toBeInTheDocument()
    expect(screen.queryByText('Cards')).toBeNull()
  })
})
