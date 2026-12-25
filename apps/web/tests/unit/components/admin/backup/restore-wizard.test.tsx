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
import {
  JWT,
  resetHarness,
  respond,
  settle
} from '@/tests/helpers/client-hooks'
import type {
  BackupAnalyzeResponse,
  BackupImportRequest,
  BackupImportResult
} from '@/lib/client/backup-types'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { RestoreWizard } from '@/components/admin/backup/restore-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ANALYZE = '*/api/admin/backup/analyze'
const IMPORT = '*/api/admin/backup/import'

const counts = (
  total: number,
  fresh: number,
  identical: number,
  conflicting: number,
  invalid = 0
) => ({ total, new: fresh, identical, conflicting, invalid })

const ANALYSIS: BackupAnalyzeResponse = {
  manifest: {
    schemaVersion: 1,
    appVersion: '2.5.0',
    prismaMigration: null,
    exportedAt: '2026-12-01T00:00:00.000Z',
    encrypted: false,
    categories: ['core'],
    tables: {}
  },
  tables: {
    users: {
      counts: counts(3, 1, 1, 1),
      conflicts: [
        {
          id: 'users:u1',
          table: 'users',
          kind: 'pk',
          rowKey: 'u1',
          message: 'User alice already exists with different details.',
          suggestedStrategy: 'skip',
          allowedStrategies: ['skip', 'overwrite']
        }
      ]
    },
    cards: { counts: counts(2, 2, 0, 0), conflicts: [] },
    lightningAddresses: {
      counts: counts(2, 0, 0, 1, 1),
      conflicts: [
        {
          id: 'lightningAddresses:bob',
          table: 'lightningAddresses',
          kind: 'partial-unique',
          rowKey: 'bob',
          field: 'isPrimary',
          message: 'bob already has a primary address.',
          suggestedStrategy: 'skip',
          allowedStrategies: ['skip', 'overwrite'],
          importsEvenOnSkip: true
        },
        {
          id: 'lightningAddresses:row-1',
          table: 'lightningAddresses',
          kind: 'invalid-row',
          rowKey: 'row-1',
          message: 'Row 1 is malformed.',
          suggestedStrategy: 'skip',
          allowedStrategies: ['skip']
        }
      ]
    }
  },
  warnings: ['This backup was created by a newer version of LaWallet.'],
  analyzedAt: '2026-12-24T00:00:00.000Z'
}

const RESULT: BackupImportResult = {
  mode: 'merge',
  tables: {
    users: {
      imported: 1,
      skipped: 1,
      overwritten: 0,
      renamed: 0,
      deleted: 0,
      failed: 0,
      notes: []
    }
  },
  hadErrors: false,
  errors: [],
  importedAt: '2026-12-24T00:00:01.000Z'
}

interface Upload {
  authorization: string | null
  fileName: string | null
  password: string | null
  resolution: BackupImportRequest | null
}

async function readUpload(request: Request): Promise<Upload> {
  const form = await request.formData()
  const uploaded = form.get('file')
  const resolution = form.get('resolution')
  const password = form.get('password')
  return {
    authorization: request.headers.get('authorization'),
    fileName: uploaded instanceof File ? uploaded.name : null,
    password: typeof password === 'string' ? password : null,
    resolution:
      typeof resolution === 'string'
        ? (JSON.parse(resolution) as BackupImportRequest)
        : null
  }
}

const errorBody = (message: string, code = 'ERROR') => ({
  error: { message, code }
})

/** Answers analyze with the given plan and records what was uploaded. */
function analyzeAnswers(plan: BackupAnalyzeResponse = ANALYSIS): Upload[] {
  const uploads: Upload[] = []
  server.use(
    http.post(ANALYZE, async ({ request }) => {
      uploads.push(await readUpload(request))
      return HttpResponse.json(plan)
    })
  )
  return uploads
}

function importAnswers(result: BackupImportResult = RESULT): Upload[] {
  const uploads: Upload[] = []
  server.use(
    http.post(IMPORT, async ({ request }) => {
      uploads.push(await readUpload(request))
      return HttpResponse.json(result)
    })
  )
  return uploads
}

const backupFile = () =>
  new File(['zip-bytes'], 'community.zip', { type: 'application/zip' })

function mount() {
  const onClose = vi.fn()
  render(<RestoreWizard onClose={onClose} />)
  return { onClose, user: userEvent.setup() }
}

function dropBackup(file: File = backupFile()) {
  fireEvent.drop(screen.getByText('Drag & drop your backup here'), {
    dataTransfer: { files: [file] }
  })
}

type User = ReturnType<typeof userEvent.setup>

/** File → mode → analyze, landing on the review step. */
async function reachReview(user: User, mode: 'merge' | 'replace' = 'merge') {
  dropBackup()
  await user.click(screen.getByRole('button', { name: 'Continue' }))
  if (mode === 'replace') {
    await user.click(screen.getByRole('button', { name: /Replace everything/ }))
  }
  await user.click(screen.getByRole('button', { name: 'Analyze backup' }))
  await screen.findByRole('heading', { name: 'Review' })
}

const tally = () => screen.getByText(/to import/)

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

describe('RestoreWizard', () => {
  it('cannot continue until a backup file is chosen', async () => {
    const { user } = mount()

    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()

    dropBackup()

    expect(screen.getByText('community.zip')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('defaults to merging and lets the admin go back to change the file', async () => {
    const { user } = mount()
    dropBackup()
    await user.click(screen.getByRole('button', { name: 'Continue' }))

    expect(
      screen.getByRole('button', { name: /Merge into current data/ })
    ).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', { name: /Replace everything/ })
    ).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(screen.getByText('community.zip')).toBeInTheDocument()
  })

  it('reviews what the backup holds, its warnings and the conflicts before anything is written', async () => {
    const analyzed = analyzeAnswers()
    const imported = importAnswers()
    const { user } = mount()

    await reachReview(user)

    expect(analyzed).toEqual([
      {
        authorization: `Bearer ${JWT}`,
        fileName: 'community.zip',
        password: null,
        resolution: null
      }
    ])
    expect(
      screen.getByText(
        'This backup was created by a newer version of LaWallet.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('+2 new')).toBeInTheDocument()
    expect(screen.getByText('1 invalid')).toBeInTheDocument()
    expect(
      screen.getByText('User alice already exists with different details.')
    ).toBeInTheDocument()
    // An invalid row cannot be resolved, so it is not offered as a conflict.
    await user.click(
      screen.getByRole('button', { name: /Lightning addresses/ })
    )
    expect(
      screen.getByText('bob already has a primary address.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Row 1 is malformed.')).toBeNull()
    expect(imported).toHaveLength(0)
  })

  it('previews how many rows will be imported and skipped as the admin resolves conflicts', async () => {
    analyzeAnswers()
    const { user } = mount()
    await reachReview(user)

    // 3 new rows + bob's address (imported demoted even on skip); alice skipped.
    expect(tally()).toHaveTextContent('4 to import · 1 skipped · 1 unchanged')

    await user.click(screen.getByRole('radio', { name: /^Overwrite/ }))

    expect(tally()).toHaveTextContent('5 to import · 0 skipped · 1 unchanged')
  })

  it('restores in merge mode with exactly the resolution the admin chose for each conflict', async () => {
    analyzeAnswers()
    const imported = importAnswers()
    const { user, onClose } = mount()
    await reachReview(user)
    await user.click(screen.getByRole('radio', { name: /^Overwrite/ }))

    await user.click(screen.getByRole('button', { name: 'Restore' }))
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Restore this backup?'
    })
    expect(confirm).toHaveTextContent(
      'This writes to the live database and may overwrite existing records based on your choices.'
    )
    expect(imported).toHaveLength(0)
    await user.click(within(confirm).getByRole('button', { name: 'Restore' }))

    await screen.findByRole('heading', { name: 'Restore complete.' })
    expect(imported).toHaveLength(1)
    expect(imported[0]).toMatchObject({
      authorization: `Bearer ${JWT}`,
      fileName: 'community.zip',
      password: null
    })
    expect(imported[0].resolution).toEqual({
      mode: 'merge',
      defaultStrategy: 'skip',
      perConflict: [
        { id: 'users:u1', strategy: 'overwrite' },
        { id: 'lightningAddresses:bob', strategy: 'skip' }
      ],
      preferBackupPrimary: false,
      atomic: true
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('applies the chosen default to every conflict that allows it', async () => {
    analyzeAnswers({
      ...ANALYSIS,
      tables: {
        users: {
          counts: counts(2, 0, 0, 2),
          conflicts: [
            ANALYSIS.tables.users!.conflicts[0],
            {
              id: 'users:u2',
              table: 'users',
              kind: 'pk',
              rowKey: 'u2',
              message: 'User carol can only be imported as a copy.',
              suggestedStrategy: 'rename',
              allowedStrategies: ['skip', 'rename']
            }
          ]
        }
      }
    })
    const imported = importAnswers()
    const { user } = mount()
    await reachReview(user)

    await user.click(screen.getByRole('combobox'))
    await user.click(await screen.findByRole('option', { name: 'Overwrite' }))
    await user.click(screen.getByRole('button', { name: 'Apply to all' }))
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Restore'
      })
    )

    await waitFor(() => expect(imported).toHaveLength(1))
    // carol's conflict does not allow "overwrite" and keeps its own suggestion.
    expect(imported[0].resolution?.defaultStrategy).toBe('overwrite')
    expect(imported[0].resolution?.perConflict).toEqual([
      { id: 'users:u1', strategy: 'overwrite' },
      { id: 'users:u2', strategy: 'rename' }
    ])
  })

  it('sends nothing in replace mode until the admin confirms that current data is permanently deleted', async () => {
    analyzeAnswers()
    const imported = importAnswers({ ...RESULT, mode: 'replace' })
    const { user } = mount()
    await reachReview(user, 'replace')

    // Replace mode has no conflicts to resolve: it shows what it will destroy.
    expect(screen.getByText('Replace mode')).toBeInTheDocument()
    expect(screen.getByText('Users')).toBeInTheDocument()
    expect(screen.getByText('Cards')).toBeInTheDocument()
    expect(screen.getByText('permanently deleted')).toBeInTheDocument()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(
      screen.getByText('Ready to replace and restore.')
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Replace & restore' }))
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Replace all data?'
    })
    expect(confirm).toHaveTextContent(
      'This permanently deletes the current data in the backed-up tables and replaces it with the backup. This cannot be undone.'
    )

    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(imported).toHaveLength(0)
    expect(screen.getByRole('heading', { name: 'Review' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Replace & restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Delete & restore'
      })
    )

    await screen.findByRole('heading', { name: 'Restore complete.' })
    expect(imported).toHaveLength(1)
    expect(imported[0].resolution).toMatchObject({
      mode: 'replace',
      atomic: true
    })
    expect(
      screen.getByText('Data was replaced from the backup.')
    ).toBeInTheDocument()
  })

  // Correct behaviour: replace mode deletes every table the backup covers
  // (lib/backup/import.ts runReplace), so a table the backup holds no rows for
  // must be named in the review too; today it is hidden and silently wiped.
  it.fails(
    'names every table replace mode will wipe, including one the backup holds no rows for',
    async () => {
      analyzeAnswers({
        ...ANALYSIS,
        tables: {
          users: { counts: counts(3, 3, 0, 0), conflicts: [] },
          cards: { counts: counts(0, 0, 0, 0), conflicts: [] }
        }
      })
      const { user } = mount()

      await reachReview(user, 'replace')

      expect(screen.getByText('Cards')).toBeInTheDocument()
    }
  )

  // Both the confirmation and the wizard under it listen for Escape, so the
  // wizard goes with it and the choices made so far are lost.
  it.fails('stays open when Escape closes the final confirmation', async () => {
    analyzeAnswers()
    const { user, onClose } = mount()
    await reachReview(user)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await screen.findByRole('alertdialog')

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('starts one restore when the final confirmation is double-clicked, and cannot be closed while it runs', async () => {
    analyzeAnswers()
    let release = () => {}
    let received = 0
    server.use(
      http.post(IMPORT, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json({ ...RESULT, mode: 'replace' })
      })
    )
    const { user, onClose } = mount()
    await reachReview(user, 'replace')
    await user.click(screen.getByRole('button', { name: 'Replace & restore' }))

    await user.dblClick(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Delete & restore'
      })
    )

    await screen.findByRole('heading', { name: 'Restoring your backup' })
    await waitFor(() => expect(received).toBe(1))
    // Nothing left on screen can start a second restore or abandon this one.
    expect(screen.queryByRole('button', { name: /restore/i })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()

    release()
    await screen.findByRole('heading', { name: 'Restore complete.' })
    await settle()
    expect(received).toBe(1)
  })

  it('asks for the password of an encrypted backup, says when it is wrong, and sends it with the restore', async () => {
    const analyzed: Upload[] = []
    server.use(
      http.post(ANALYZE, async ({ request }) => {
        const upload = await readUpload(request)
        analyzed.push(upload)
        if (upload.password === null) {
          return HttpResponse.json(
            errorBody('Password required', 'BACKUP_PASSWORD_REQUIRED'),
            { status: 400 }
          )
        }
        if (upload.password !== 'correct horse') {
          return HttpResponse.json(
            errorBody('Wrong password', 'BACKUP_PASSWORD_INVALID'),
            { status: 400 }
          )
        }
        return HttpResponse.json(ANALYSIS)
      })
    )
    const imported = importAnswers()
    const { user } = mount()
    dropBackup()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Analyze backup' }))

    expect(
      await screen.findByText('This backup is password-protected.')
    ).toBeInTheDocument()
    const password = screen.getByLabelText('Backup password')
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    expect(toast.error).not.toHaveBeenCalled()

    await user.type(password, 'wrong')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Analyze backup' }))
    expect(
      await screen.findByText('Incorrect password. Try again.')
    ).toBeInTheDocument()

    await user.clear(screen.getByLabelText('Backup password'))
    await user.type(screen.getByLabelText('Backup password'), 'correct horse')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Analyze backup' }))
    await screen.findByRole('heading', { name: 'Review' })
    expect(analyzed.map(upload => upload.password)).toEqual([
      null,
      'wrong',
      'correct horse'
    ])

    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Restore'
      })
    )
    await waitFor(() => expect(imported).toHaveLength(1))
    expect(imported[0].password).toBe('correct horse')
  })

  it('forgets the password prompt when a different file is chosen', async () => {
    server.use(
      http.post(ANALYZE, () =>
        HttpResponse.json(
          errorBody('Password required', 'BACKUP_PASSWORD_REQUIRED'),
          { status: 400 }
        )
      )
    )
    const { user } = mount()
    dropBackup()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Analyze backup' }))
    await user.type(await screen.findByLabelText('Backup password'), 'secret')

    await user.click(screen.getByRole('button', { name: 'Remove file' }))
    dropBackup(new File(['other'], 'other.zip', { type: 'application/zip' }))

    expect(screen.queryByLabelText('Backup password')).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
  })

  it("shows the server's reason when the backup cannot be read and returns to the file step", async () => {
    server.use(
      http.post(ANALYZE, () =>
        HttpResponse.json(errorBody('Archive checksum mismatch'), {
          status: 400
        })
      )
    )
    const { user } = mount()
    dropBackup()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await user.click(screen.getByRole('button', { name: 'Analyze backup' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Archive checksum mismatch')
    )
    expect(
      await screen.findByRole('heading', { name: 'Restore a backup.' })
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('Backup password')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Review' })).toBeNull()
  })

  it("shows the server's error when the restore fails and stays on the review instead of reporting a result", async () => {
    analyzeAnswers()
    let attempts = 0
    server.use(
      http.post(IMPORT, () => {
        attempts += 1
        return HttpResponse.json(
          errorBody('Restore rolled back: users.pubkey must be unique'),
          { status: 409 }
        )
      })
    )
    const { user } = mount()
    await reachReview(user)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Restore'
      })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Restore rolled back: users.pubkey must be unique'
      )
    )
    expect(
      await screen.findByRole('heading', { name: 'Review' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Restore complete.')).toBeNull()
    expect(screen.queryByText('Restore finished with issues.')).toBeNull()
    expect(attempts).toBe(1)
    // The admin can try again from the same review.
    expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled()
  })

  it('reports a restore that finished with failed rows as such', async () => {
    analyzeAnswers()
    importAnswers({
      ...RESULT,
      hadErrors: true,
      tables: {
        users: { ...RESULT.tables.users!, imported: 0, failed: 2 }
      },
      errors: [{ table: 'users', message: 'pubkey is not valid hex' }]
    })
    const { user } = mount()
    await reachReview(user)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Restore'
      })
    )

    expect(
      await screen.findByRole('heading', {
        name: 'Restore finished with issues.'
      })
    ).toBeInTheDocument()
    expect(screen.queryByText('Restore complete.')).toBeNull()
    expect(
      screen.getByText('Users: pubkey is not valid hex')
    ).toBeInTheDocument()
  })

  it('drops cached data and closes when the admin leaves the result', async () => {
    analyzeAnswers()
    importAnswers()
    window.localStorage.setItem('lawallet-api-cache', '{"stale":true}')
    const { user, onClose } = mount()
    await reachReview(user)
    await user.click(screen.getByRole('button', { name: 'Restore' }))
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Restore'
      })
    )
    await screen.findByRole('heading', { name: 'Restore complete.' })

    await user.click(screen.getByRole('button', { name: 'Done' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem('lawallet-api-cache')).toBeNull()
  })

  it('goes back from the review to change the restore mode without restoring', async () => {
    analyzeAnswers()
    const imported = importAnswers()
    const { user } = mount()
    await reachReview(user)

    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(
      screen.getByRole('heading', { name: 'How should we restore?' })
    ).toBeInTheDocument()
    expect(imported).toHaveLength(0)
  })

  it('closes from the file step without uploading anything', async () => {
    const analyzed = analyzeAnswers()
    const { user, onClose } = mount()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(analyzed).toHaveLength(0)
  })
})
