import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ResultSummary } from '@/components/admin/backup/result-summary'
import type { BackupImportResult } from '@/lib/client/backup-types'

// What this protects: a merge that kept the admin's new account and left the
// old one out must not end in a plain "Restore complete.".

const summary = (notes: { id: string; reason: string }[]) => {
  const result: BackupImportResult = {
    mode: 'merge',
    tables: {
      users: {
        imported: 3,
        skipped: notes.length,
        overwritten: 0,
        renamed: 0,
        deleted: 0,
        failed: 0,
        notes
      }
    },
    hadErrors: false,
    errors: [],
    importedAt: '2026-01-01T00:00:00.000Z'
  }
  render(<ResultSummary result={result} onDone={vi.fn()} />)
}

describe('restore result', () => {
  it('says once that an account was left out, and how to bring it back', () => {
    summary([
      { id: 'users:u1', reason: 'account-already-here' },
      { id: 'users:u2', reason: 'account-already-here' }
    ])

    expect(screen.getByText('Not restored')).toBeInTheDocument()
    expect(screen.getAllByText(/restore in replace mode/)).toHaveLength(1)
  })

  it('shows no such section when nothing was left out', () => {
    summary([])

    expect(screen.queryByText('Not restored')).not.toBeInTheDocument()
  })

  const users = (over: object) => ({
    users: {
      imported: 0,
      skipped: 0,
      overwritten: 0,
      renamed: 0,
      deleted: 0,
      failed: 0,
      notes: [],
      ...over
    }
  })
  const show = (over: Partial<BackupImportResult>) =>
    render(
      <ResultSummary
        onDone={vi.fn()}
        result={{
          mode: 'replace',
          tables: users({ imported: 3, deleted: 9 }),
          hadErrors: false,
          errors: [],
          importedAt: '2026-01-01T00:00:00.000Z',
          ...over
        }}
      />
    )

  it('says the data was replaced only when it was', () => {
    show({})

    expect(
      screen.getByText('Data was replaced from the backup.')
    ).toBeInTheDocument()
  })

  it.each([
    ['replace', 'Data was replaced from the backup.'],
    ['merge', 'The backup was merged into your data.']
  ] as const)(
    'says nothing was changed when a %s rolled back',
    (mode, success) => {
      show({
        mode,
        tables: users({ failed: 1 }),
        hadErrors: true,
        errors: [{ message: 'Database operation failed: timeout' }]
      })

      expect(
        screen.getByText('Nothing was changed. Your data is as it was.')
      ).toBeInTheDocument()
      expect(screen.queryByText(success)).toBeNull()
    }
  )

  it('claims neither outcome when the commit was never confirmed', () => {
    show({
      hadErrors: true,
      errors: [{ message: 'the commit timed out; outcome unknown' }]
    })

    expect(screen.getByText(/could not be confirmed/)).toBeInTheDocument()
    expect(screen.queryByText(/Data was replaced/)).toBeNull()
    expect(screen.queryByText(/Nothing was changed/)).toBeNull()
  })
})
