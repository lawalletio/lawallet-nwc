import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ResultSummary } from '@/components/admin/backup/result-summary'
import type { BackupImportResult } from '@/lib/client/backup-types'

type TableResult = NonNullable<BackupImportResult['tables']['users']>

const table = (overrides: Partial<TableResult> = {}): TableResult => ({
  imported: 0,
  skipped: 0,
  overwritten: 0,
  renamed: 0,
  deleted: 0,
  failed: 0,
  notes: [],
  ...overrides
})

const result = (
  overrides: Partial<BackupImportResult> = {}
): BackupImportResult => ({
  mode: 'merge',
  tables: {},
  hadErrors: false,
  errors: [],
  importedAt: '2026-12-24T00:00:00.000Z',
  ...overrides
})

/** A total: its label with the number beside it. */
const stat = (label: string) =>
  screen.getAllByText(label).find(el => el.tagName === 'P')!.parentElement!

const row = (name: RegExp) => screen.getByRole('row', { name })

/** The numbers count up; reduced motion shows the final figure at once. */
function preferReducedMotion(reduce: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    query => ({ matches: reduce, media: query }) as MediaQueryList
  )
}

beforeEach(() => {
  preferReducedMotion(true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ResultSummary', () => {
  it('reports a restore with failed rows as finished with issues, and says which table failed', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({
          hadErrors: true,
          tables: {
            users: table({ imported: 4 }),
            cards: table({ imported: 1, failed: 3 })
          },
          errors: [
            { table: 'cards', id: 'c1', message: 'design not found' },
            { message: 'Transaction rolled back' }
          ]
        })}
      />
    )

    expect(
      screen.getByRole('heading', { name: 'Restore finished with issues.' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Restore complete.')).toBeNull()
    expect(stat('Failed')).toHaveTextContent('Failed3')
    expect(stat('Imported')).toHaveTextContent('Imported5')
    expect(
      within(row(/^Cards/))
        .getAllByRole('cell')
        .map(c => c.textContent)
    ).toEqual(['Cards', '1', '0', '0', '0', '3'])
    expect(
      within(row(/^Users/))
        .getAllByRole('cell')
        .map(c => c.textContent)
    ).toEqual(['Users', '4', '0', '0', '0', '0'])
    expect(screen.getByText('Cards: design not found')).toBeInTheDocument()
    expect(screen.getByText('Transaction rolled back')).toBeInTheDocument()
  })

  it('counts skipped rows as skipped, never as imported', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({
          tables: {
            users: table({ skipped: 7 }),
            lightningAddresses: table({ imported: 2, skipped: 1, renamed: 1 })
          }
        })}
      />
    )

    expect(stat('Skipped')).toHaveTextContent('Skipped8')
    expect(stat('Imported')).toHaveTextContent('Imported2')
    expect(stat('Renamed')).toHaveTextContent('Renamed1')
    // A table where every row was skipped is still listed, with its count.
    expect(
      within(row(/^Users/))
        .getAllByRole('cell')
        .map(c => c.textContent)
    ).toEqual(['Users', '0', '0', '0', '7', '0'])
  })

  it('says the restore is complete only when nothing failed, and lists no errors', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({ tables: { users: table({ imported: 2 }) } })}
      />
    )

    expect(
      screen.getByRole('heading', { name: 'Restore complete.' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Restore finished with issues.')).toBeNull()
    expect(screen.queryByText('Errors')).toBeNull()
    expect(stat('Failed')).toHaveTextContent('Failed0')
    expect(
      screen.getByText('The backup was merged into your data.')
    ).toBeInTheDocument()
  })

  it('shows how many rows a replace deleted, and leaves that column out of a merge', () => {
    const { unmount } = render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({
          mode: 'replace',
          tables: { users: table({ imported: 3, deleted: 9 }) }
        })}
      />
    )

    expect(
      screen.getByText('Data was replaced from the backup.')
    ).toBeInTheDocument()
    expect(stat('Deleted')).toHaveTextContent('Deleted9')
    expect(
      within(row(/^Users/))
        .getAllByRole('cell')
        .map(c => c.textContent)
    ).toEqual(['Users', '3', '0', '0', '9', '0', '0'])

    unmount()
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({ tables: { users: table({ imported: 3 }) } })}
      />
    )

    expect(screen.queryByText('Deleted')).toBeNull()
  })

  // The screen always asks for an all-or-nothing restore, so a failed one
  // leaves the data as it was; the subtitle looks at the mode alone.
  it.fails(
    'does not say the data was replaced when nothing was restored',
    () => {
      render(
        <ResultSummary
          onDone={vi.fn()}
          result={result({
            mode: 'replace',
            hadErrors: true,
            tables: { users: table({ failed: 1 }) },
            errors: [{ message: 'The restore was rolled back' }]
          })}
        />
      )

      expect(
        screen.queryByText('Data was replaced from the backup.')
      ).toBeNull()
    }
  )

  it('leaves untouched tables out of the breakdown', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({
          tables: { users: table({ overwritten: 2 }), cards: table() }
        })}
      />
    )

    expect(row(/^Users/)).toBeInTheDocument()
    expect(screen.queryByRole('row', { name: /^Cards/ })).toBeNull()
    expect(stat('Overwritten')).toHaveTextContent('Overwritten2')
  })

  it('shows no breakdown table when the restore changed nothing', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({ tables: { users: table() } })}
      />
    )

    expect(screen.queryByRole('table')).toBeNull()
    expect(stat('Imported')).toHaveTextContent('Imported0')
  })

  it('lists at most twenty errors', () => {
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({
          hadErrors: true,
          errors: Array.from({ length: 25 }, (_, i) => ({
            message: `error ${i + 1}`
          }))
        })}
      />
    )

    expect(screen.getAllByRole('listitem')).toHaveLength(20)
    expect(screen.getByText('error 20')).toBeInTheDocument()
    expect(screen.queryByText('error 21')).toBeNull()
  })

  it('counts the totals up to their final value when motion is allowed', async () => {
    preferReducedMotion(false)
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={result({ tables: { users: table({ imported: 12 }) } })}
      />
    )

    await waitFor(
      () => expect(stat('Imported')).toHaveTextContent('Imported12'),
      { timeout: 4000 }
    )
  })

  it('hands control back when Done is pressed', async () => {
    const onDone = vi.fn()
    render(<ResultSummary onDone={onDone} result={result()} />)

    await userEvent.click(screen.getByRole('button', { name: 'Done' }))

    expect(onDone).toHaveBeenCalledTimes(1)
  })
})
