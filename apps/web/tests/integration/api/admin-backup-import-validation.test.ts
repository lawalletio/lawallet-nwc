import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, backupZip, row, uploadForm } from '@/tests/helpers/backup-db'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

// What these tests protect: nothing is written unless an ADMIN sent a readable
// archive with valid options, and a restore that did not happen is neither
// audited nor broadcast as one. The rollback contract of a restore that starts
// and then fails is in admin-backup-import.test.ts.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false },
    nwcVault: {
      secret: 'test-nwc-vault-secret-0123456789abcdef',
      enabled: true
    }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/auth/unified-auth', () => ({ authenticateWithRole: vi.fn() }))
vi.mock('@/lib/activity-log', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/activity-log')>()),
  logActivity: Object.assign(vi.fn(), { fireAndForget: vi.fn() })
}))
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit: vi.fn() } }))

import { POST } from '@/app/api/admin/backup/import/route'
import { authenticateWithRole } from '@/lib/auth/unified-auth'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { eventBus } from '@/lib/events/event-bus'
import { encryptArchive } from '@/lib/backup/crypto'
import { BACKUP_SCHEMA_VERSION } from '@/lib/validation/schemas'

type ErrorBody = { error: { message: string; code?: string } }

const audit = vi.mocked(logActivity.fireAndForget)
const imported = () =>
  audit.mock.calls
    .map(([entry]) => entry)
    .filter(entry => entry.event === ActivityEvent.SERVER_BACKUP_IMPORTED)

function post(form: FormData) {
  return POST(
    new NextRequest('http://localhost:3000/api/admin/backup/import', {
      method: 'POST',
      body: form
    })
  )
}

const archive = () =>
  backupZip(['settings'], {
    settings: [row.setting('title', 'Backup'), row.setting('fresh', 'value')]
  })
const LIVE = [row.setting('title', 'Live')]

let db: ReturnType<typeof backupDb>

/** The restore did not start, and nothing claims that it did. */
function expectNothingRestored() {
  expect(db.transactions).toBe(0)
  expect(db.rows.settings).toEqual(LIVE)
  expect(imported()).toEqual([])
  expect(eventBus.emit).not.toHaveBeenCalled()
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  db = backupDb({ settings: LIVE })
  vi.mocked(authenticateWithRole).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
})

describe('POST /api/admin/backup/import — who may call it', () => {
  it('answers 401 to an unauthenticated caller and restores nothing', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await post(
      uploadForm(archive(), { resolution: '{"mode":"replace"}' })
    )

    expect(res.status).toBe(401)
    expectNothingRestored()
  })

  it('answers 403 to an authenticated non-admin, gates on the ADMIN role, and restores nothing', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await post(
      uploadForm(archive(), { resolution: '{"mode":"replace"}' })
    )

    expect(res.status).toBe(403)
    expect(vi.mocked(authenticateWithRole).mock.calls[0][1]).toBe(Role.ADMIN)
    expectNothingRestored()
  })
})

describe('POST /api/admin/backup/import — requests it refuses before touching the database', () => {
  it('answers 400 when no file is attached', async () => {
    const res = await post(uploadForm(null, { resolution: '{}' }))

    expect(res.status).toBe(400)
    expectNothingRestored()
  })

  it('answers 400 to a body that is not a multipart form', async () => {
    const res = await POST(
      new NextRequest('http://localhost:3000/api/admin/backup/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      })
    )

    expect(res.status).toBe(400)
    expectNothingRestored()
  })

  it('answers 400 when the resolution is not valid JSON', async () => {
    const res = await post(uploadForm(archive(), { resolution: '{"mode":' }))

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.message).toBe(
      'The resolution payload is not valid JSON.'
    )
    expectNothingRestored()
  })

  it.each([
    ['an unknown mode', { mode: 'wipe' }],
    [
      'a default strategy that cannot apply to every clash',
      { defaultStrategy: 'rename' }
    ],
    ['a non-boolean atomic flag', { atomic: 'no' }],
    [
      'a per-conflict entry without a strategy',
      { perConflict: [{ id: 'settings:title' }] }
    ]
  ])(
    'answers 400 to %s instead of falling back to a default',
    async (_label, resolution) => {
      const res = await post(
        uploadForm(archive(), { resolution: JSON.stringify(resolution) })
      )

      expect(res.status).toBe(400)
      expect(((await res.json()) as ErrorBody).error.message).toBe(
        'Invalid restore options.'
      )
      expectNothingRestored()
    }
  )

  it.each([
    ['bytes that are not a zip', () => new Uint8Array([1, 2, 3, 4, 5])],
    ['an archive cut off mid-upload', () => archive().slice(0, 60)],
    [
      'an archive from a newer format version',
      () =>
        backupZip(
          ['settings'],
          { settings: [] },
          { schemaVersion: BACKUP_SCHEMA_VERSION + 1 }
        )
    ],
    [
      'an archive whose table file does not match its checksum',
      () =>
        backupZip(
          ['settings'],
          { settings: [row.setting('title', 'Backup')] },
          { tables: { settings: { count: 1, sha256: '0'.repeat(64) } } }
        )
    ]
  ])('answers 400 to %s, even in replace mode', async (_label, bytes) => {
    const res = await post(
      uploadForm(bytes(), { resolution: '{"mode":"replace"}' })
    )

    expect(res.status).toBe(400)
    expectNothingRestored()
  })

  it('answers 400 with BACKUP_PASSWORD_REQUIRED to an encrypted archive sent without its password', async () => {
    const res = await post(
      uploadForm(encryptArchive(Buffer.from(archive()), 'hunter2'), {
        password: ''
      })
    )

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.code).toBe(
      'BACKUP_PASSWORD_REQUIRED'
    )
    expectNothingRestored()
  })

  it('answers 413 when more than one file is uploaded', async () => {
    const form = uploadForm(archive())
    form.append('extra', new File([new Uint8Array(archive())], 'second.zip'))

    const res = await post(form)

    expect(res.status).toBe(413)
    expectNothingRestored()
  })
})

describe('POST /api/admin/backup/import — defaults and outcomes', () => {
  it.each([
    ['no resolution field', {}],
    ['a blank resolution field', { resolution: '  ' }]
  ])(
    'with %s, merges and keeps the live row on a clash',
    async (_label, fields) => {
      const res = await post(uploadForm(archive(), fields))
      const body = (await res.json()) as { mode: string; hadErrors: boolean }

      expect(res.status).toBe(200)
      expect(body.mode).toBe('merge')
      expect(body.hadErrors).toBe(false)
      expect(db.rows.settings.map(r => [r.name, r.value])).toEqual([
        ['title', 'Live'],
        ['fresh', 'value']
      ])
      expect(db.transactions).toBe(1)
    }
  )

  it('restores a password-protected archive when the password is right', async () => {
    const res = await post(
      uploadForm(encryptArchive(Buffer.from(archive()), 'hunter2'), {
        password: 'hunter2',
        resolution: '{"defaultStrategy":"overwrite"}'
      })
    )

    expect(res.status).toBe(200)
    expect(db.rows.settings.map(r => [r.name, r.value])).toEqual([
      ['title', 'Backup'],
      ['fresh', 'value']
    ])
  })

  it('audits a restore that skipped unreadable rows at WARN, with the actor and the per-table summary', async () => {
    const res = await post(
      uploadForm(
        backupZip(['settings'], {
          settings: [row.setting('fresh', 'value'), { name: 'broken' }]
        })
      )
    )

    expect(res.status).toBe(200)
    expect(((await res.json()) as { hadErrors: boolean }).hadErrors).toBe(true)
    expect(imported()).toEqual([
      expect.objectContaining({
        level: 'WARN',
        metadata: expect.objectContaining({
          actorPubkey: 'a'.repeat(64),
          mode: 'merge',
          hadErrors: true,
          summary: {
            settings: expect.objectContaining({ imported: 1, failed: 1 })
          }
        })
      })
    ])
  })

  it('answers 500, commits nothing, and neither audits nor broadcasts a restore, when a write fails mid-way', async () => {
    db.tx.settings.create.mockRejectedValueOnce(new Error('disk full'))

    const res = await post(
      uploadForm(archive(), { resolution: '{"mode":"replace"}' })
    )

    expect(res.status).toBe(500)
    expect(((await res.json()) as ErrorBody).error.message).not.toContain(
      'disk full'
    )
    expect(db.rows.settings).toEqual(LIVE)
    expect(imported()).toEqual([])
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('does not broadcast a refresh when the restore changed nothing', async () => {
    const res = await post(
      uploadForm(backupZip(['settings'], { settings: LIVE }))
    )

    expect(res.status).toBe(200)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })
})
