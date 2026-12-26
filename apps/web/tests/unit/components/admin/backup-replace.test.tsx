import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import { resetHarness, respond } from '@/tests/helpers/client-hooks'
import type { BackupAnalyzeResponse } from '@/lib/client/backup-types'

// What this protects: replace deletes live data, so the admin must see every
// table it empties, and must not lose anything to an archive that is empty.

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { RestoreWizard } from '@/components/admin/backup/restore-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const table = (total: number) => ({
  counts: { total, new: total, identical: 0, conflicting: 0, invalid: 0 },
  conflicts: []
})

const plan = (
  tables: BackupAnalyzeResponse['tables']
): BackupAnalyzeResponse => ({
  manifest: {
    schemaVersion: 1,
    appVersion: '2.5.0',
    prismaMigration: null,
    exportedAt: '2026-12-01T00:00:00.000Z',
    encrypted: false,
    categories: ['core'],
    tables: {}
  },
  tables,
  warnings: [],
  analyzedAt: '2026-12-24T00:00:00.000Z'
})

async function reachReview(
  tables: BackupAnalyzeResponse['tables'],
  mode: 'merge' | 'replace'
) {
  server.use(
    http.post('*/api/admin/backup/analyze', () =>
      HttpResponse.json(plan(tables))
    )
  )
  const onClose = vi.fn()
  const user = userEvent.setup()
  render(<RestoreWizard onClose={onClose} />)
  fireEvent.drop(screen.getByText('Drag & drop your backup here'), {
    dataTransfer: { files: [new File(['zip'], 'community.zip')] }
  })
  await user.click(screen.getByRole('button', { name: 'Continue' }))
  if (mode === 'replace') {
    await user.click(screen.getByRole('button', { name: /Replace everything/ }))
  }
  await user.click(screen.getByRole('button', { name: 'Analyze backup' }))
  await screen.findByRole('heading', { name: 'Review' })
  return { user, onClose }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

describe('restore review', () => {
  it('names a table that replace empties although the backup has no rows for it', async () => {
    await reachReview({ users: table(3), cards: table(0) }, 'replace')

    const cards = screen.getByText('Cards').closest<HTMLElement>('.lw-card')!
    expect(within(cards).getByText('Will be emptied')).toBeInTheDocument()
    expect(screen.getAllByText('Will be emptied')).toHaveLength(1)
  })

  it('does not mention that table in a merge, which leaves it alone', async () => {
    await reachReview({ users: table(3), cards: table(0) }, 'merge')

    expect(screen.getByText('Users')).toBeInTheDocument()
    expect(screen.queryByText('Cards')).toBeNull()
  })

  it.each([
    ['replace', 'Replace & restore'],
    ['merge', 'Restore']
  ] as const)(
    'cannot start a %s from a backup without records',
    async (mode, button) => {
      await reachReview({ users: table(0), cards: table(0) }, mode)

      expect(
        screen.getByText('This backup contains no records to restore.')
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: button })).toBeDisabled()
    }
  )

  it('closes only the last confirmation on Escape, then the wizard on the next one', async () => {
    const { user, onClose } = await reachReview({ users: table(3) }, 'replace')
    await user.click(screen.getByRole('button', { name: 'Replace & restore' }))
    await screen.findByRole('alertdialog')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Review' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledOnce()
  })
})
