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
})
