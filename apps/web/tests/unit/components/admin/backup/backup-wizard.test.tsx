import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { BackupWizard } from '@/components/admin/backup/backup-wizard'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const EXPORT = '*/api/admin/backup/export'

interface ExportRequest {
  body: { categories: string[]; password?: string }
  authorization: string | null
}

/** Answers the export with an archive and records what was asked for. */
function exportAnswers(): ExportRequest[] {
  const seen: ExportRequest[] = []
  server.use(
    http.post(EXPORT, async ({ request }) => {
      seen.push({
        body: (await request.json()) as ExportRequest['body'],
        authorization: request.headers.get('authorization')
      })
      return new HttpResponse('zip-bytes', {
        headers: {
          'content-type': 'application/zip',
          'content-disposition':
            'attachment; filename="lawallet-2026-12-24.zip"'
        }
      })
    })
  )
  return seen
}

/** The files the browser was asked to save. */
function captureDownloads(): string[] {
  const saved: string[] = []
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup')
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    saved.push(this.download)
  })
  return saved
}

function mount() {
  const onClose = vi.fn()
  render(<BackupWizard onClose={onClose} />)
  return { onClose, user: userEvent.setup() }
}

const create = () => screen.getByRole('button', { name: 'Create backup' })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  respond('get', '/api/settings', {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BackupWizard', () => {
  it('warns that the archive holds secrets before anything is exported', () => {
    mount()

    expect(
      screen.getByText(/This archive contains sensitive secrets/)
    ).toBeInTheDocument()
  })

  it('exports the default categories unencrypted and saves the archive under the name the server gives', async () => {
    const seen = exportAnswers()
    const saved = captureDownloads()
    const { user } = mount()

    expect(screen.getByRole('checkbox', { name: /Core data/ })).toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: /Activity logs/ })
    ).not.toBeChecked()
    await user.click(create())

    expect(
      await screen.findByRole('heading', { name: 'Backup ready.' })
    ).toBeInTheDocument()
    expect(seen).toEqual([
      {
        body: { categories: ['core', 'settings', 'plugins'] },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(saved).toEqual(['lawallet-2026-12-24.zip'])
    expect(screen.getByText('lawallet-2026-12-24.zip')).toBeInTheDocument()
  })

  it('exports exactly the categories the admin ticked', async () => {
    const seen = exportAnswers()
    captureDownloads()
    const { user } = mount()

    await user.click(screen.getByRole('checkbox', { name: /Plugins/ }))
    await user.click(screen.getByRole('checkbox', { name: /System settings/ }))
    await user.click(screen.getByRole('checkbox', { name: /Invoices/ }))
    await user.click(create())

    await screen.findByRole('heading', { name: 'Backup ready.' })
    expect(seen[0].body).toEqual({ categories: ['core', 'invoices'] })
  })

  it('has nothing to export when every category is unticked', async () => {
    const seen = exportAnswers()
    const { user } = mount()

    for (const name of [/Core data/, /System settings/, /Plugins/]) {
      await user.click(screen.getByRole('checkbox', { name }))
    }

    expect(create()).toBeDisabled()
    expect(seen).toHaveLength(0)
  })

  it('refuses a short or mismatched encryption password and says which', async () => {
    const seen = exportAnswers()
    const { user } = mount()

    await user.click(
      screen.getByRole('switch', { name: 'Encrypt with a password' })
    )
    expect(create()).toBeDisabled()

    const password = screen.getByLabelText('Password')
    const confirm = screen.getByLabelText('Confirm')
    expect(password).toHaveAttribute('type', 'password')
    expect(confirm).toHaveAttribute('type', 'password')

    await user.type(password, 'short')
    expect(
      screen.getByText('Password must be at least 8 characters.')
    ).toBeInTheDocument()
    expect(create()).toBeDisabled()

    await user.type(password, '-but-long-enough')
    await user.type(confirm, 'something else')
    expect(screen.getByText('Passwords don’t match.')).toBeInTheDocument()
    expect(
      screen.queryByText('Password must be at least 8 characters.')
    ).toBeNull()
    expect(create()).toBeDisabled()
    expect(seen).toHaveLength(0)
  })

  it('sends the password with the export once both entries match', async () => {
    const seen = exportAnswers()
    captureDownloads()
    const { user } = mount()

    await user.click(
      screen.getByRole('switch', { name: 'Encrypt with a password' })
    )
    await user.type(screen.getByLabelText('Password'), 'correct horse')
    await user.type(screen.getByLabelText('Confirm'), 'correct horse')
    await user.click(create())

    await screen.findByRole('heading', { name: 'Backup ready.' })
    expect(seen[0].body).toEqual({
      categories: ['core', 'settings', 'plugins'],
      password: 'correct horse'
    })
  })

  it('does not send a typed password once encryption is switched back off', async () => {
    const seen = exportAnswers()
    captureDownloads()
    const { user } = mount()
    const encrypt = screen.getByRole('switch', {
      name: 'Encrypt with a password'
    })

    await user.click(encrypt)
    await user.type(screen.getByLabelText('Password'), 'correct horse')
    await user.click(encrypt)
    await user.click(create())

    await screen.findByRole('heading', { name: 'Backup ready.' })
    expect(seen[0].body).not.toHaveProperty('password')
  })

  it("shows the server's error when the export fails, saves no file and returns to the selection", async () => {
    server.use(
      http.post(EXPORT, () =>
        HttpResponse.json(
          { error: { message: 'Admins only', code: 'FORBIDDEN' } },
          { status: 403 }
        )
      )
    )
    const saved = captureDownloads()
    const { user } = mount()

    await user.click(create())

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admins only'))
    expect(saved).toEqual([])
    expect(screen.queryByText('Backup ready.')).toBeNull()
    expect(
      await screen.findByRole('heading', { name: 'Create a backup.' })
    ).toBeInTheDocument()
    expect(create()).toBeEnabled()
  })

  it('cannot be closed or started twice while the archive is being generated', async () => {
    let release = () => {}
    let received = 0
    server.use(
      http.post(EXPORT, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return new HttpResponse('zip-bytes')
      })
    )
    const saved = captureDownloads()
    const { user, onClose } = mount()

    await user.dblClick(create())

    expect(
      await screen.findByRole('heading', { name: 'Creating your backup' })
    ).toBeInTheDocument()
    await waitFor(() => expect(received).toBe(1))
    expect(screen.queryByRole('button', { name: 'Create backup' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()

    release()
    await screen.findByRole('heading', { name: 'Backup ready.' })
    await settle()
    expect(received).toBe(1)
    // No name from the server: the archive still gets one.
    expect(saved).toEqual(['lawallet-backup.zip'])
  })

  it('saves the same archive again on request without exporting twice', async () => {
    const seen = exportAnswers()
    const saved = captureDownloads()
    const { user, onClose } = mount()
    await user.click(create())
    await screen.findByRole('heading', { name: 'Backup ready.' })

    await user.click(screen.getByRole('button', { name: 'Download again' }))

    expect(saved).toEqual([
      'lawallet-2026-12-24.zip',
      'lawallet-2026-12-24.zip'
    ])
    expect(seen).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes without exporting when cancelled', async () => {
    const seen = exportAnswers()
    const { user, onClose } = mount()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(0)
  })
})
