import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetHarness, respond, settle } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import { BackupTab } from '@/components/admin/settings/backup-tab'
import { clearApiCache } from '@/lib/client/hooks/use-api'

beforeEach(() => {
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

describe('BackupTab', () => {
  it('offers both actions and touches no backup endpoint until one is chosen', async () => {
    const exported = respond('post', '/api/admin/backup/export', {})
    const analyzed = respond('post', '/api/admin/backup/analyze', {})
    const imported = respond('post', '/api/admin/backup/import', {})
    render(<BackupTab />)

    expect(
      screen.getByRole('heading', { name: 'Backup & restore' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Create backup' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Restore backup' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    await settle()
    expect([...exported, ...analyzed, ...imported]).toHaveLength(0)
  })

  it('opens the export wizard and returns to the tab when it is closed', async () => {
    const user = userEvent.setup()
    render(<BackupTab />)

    await user.click(screen.getByRole('button', { name: 'Create backup' }))

    expect(
      await screen.findByRole('heading', { name: 'Create a backup.' })
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('opens the restore wizard and returns to the tab when it is closed', async () => {
    const user = userEvent.setup()
    render(<BackupTab />)

    await user.click(screen.getByRole('button', { name: 'Restore backup' }))

    expect(
      await screen.findByRole('heading', { name: 'Restore a backup.' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Create a backup.')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
