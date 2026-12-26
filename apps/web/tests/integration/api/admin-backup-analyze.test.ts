import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { zipSync } from 'fflate'
import { resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, backupZip, row, uploadForm } from '@/tests/helpers/backup-db'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

// What these tests protect: the dry run is ADMIN-only, rejects anything that is
// not a readable archive with a 400, and never writes.

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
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

import { POST } from '@/app/api/admin/backup/analyze/route'
import { authenticateWithRole } from '@/lib/auth/unified-auth'
import { encryptArchive } from '@/lib/backup/crypto'
import { BACKUP_SCHEMA_VERSION } from '@/lib/validation/schemas'

type ErrorBody = { error: { message: string; code?: string } }

function post(body: BodyInit, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest('http://localhost:3000/api/admin/backup/analyze', {
      method: 'POST',
      body,
      headers
    })
  )
}

const archive = () =>
  backupZip(['settings'], {
    settings: [row.setting('title', 'Backup'), row.setting('fresh', 'value')]
  })

let db: ReturnType<typeof backupDb>

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  db = backupDb({ settings: [row.setting('title', 'Live')] })
  vi.mocked(authenticateWithRole).mockResolvedValue({
    pubkey: 'a'.repeat(64),
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
})

describe('POST /api/admin/backup/analyze — who may call it', () => {
  it('answers 401 to an unauthenticated caller without reading the archive', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await post(uploadForm(new Uint8Array([1, 2, 3])))

    // Garbage bytes would be a 400: the 401 shows auth runs first.
    expect(res.status).toBe(401)
  })

  it('answers 403 to an authenticated non-admin and gates on the ADMIN role', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await post(uploadForm(new Uint8Array([1, 2, 3])))

    expect(res.status).toBe(403)
    expect(vi.mocked(authenticateWithRole).mock.calls[0][1]).toBe(Role.ADMIN)
  })
})

describe('POST /api/admin/backup/analyze — bad uploads', () => {
  it('answers 400 when no file is attached', async () => {
    const res = await post(uploadForm(null, { password: 'x' }))

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.message).toBe(
      'A backup file is required.'
    )
  })

  it('answers 400 when "file" is a text field instead of an upload', async () => {
    const res = await post(uploadForm(null, { file: 'not a file' }))

    expect(res.status).toBe(400)
  })

  // BUG: a body that is not multipart makes `request.formData()` throw a
  // TypeError, which surfaces as a 500. It is a client error: 400.
  it.fails('answers 400 to a body that is not a multipart form', async () => {
    const res = await post(JSON.stringify({ file: 'x' }), {
      'content-type': 'application/json'
    })

    expect(res.status).toBe(400)
  })

  it.each([
    ['bytes that are not a zip', () => new Uint8Array([1, 2, 3, 4, 5])],
    ['an archive cut off mid-upload', () => archive().slice(0, 60)],
    ['an empty file', () => new Uint8Array()],
    [
      'a zip with no manifest',
      () => zipSync({ 'notes.txt': new Uint8Array(1) })
    ]
  ])('answers 400 to %s', async (_label, bytes) => {
    const res = await post(uploadForm(bytes()))

    expect(res.status).toBe(400)
    expect(db.transactions).toBe(0)
  })

  it('answers 400, asking for an update, to an archive from a newer format version', async () => {
    const res = await post(
      uploadForm(
        backupZip(
          ['settings'],
          { settings: [] },
          { schemaVersion: BACKUP_SCHEMA_VERSION + 1 }
        )
      )
    )

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.message).toMatch(
      /newer version/
    )
  })

  it('answers 400 when a table file does not match its checksum', async () => {
    const res = await post(
      uploadForm(
        backupZip(
          ['settings'],
          { settings: [row.setting('a', '1')] },
          { tables: { settings: { count: 1, sha256: '0'.repeat(64) } } }
        )
      )
    )

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.message).toMatch(
      /Integrity check failed/
    )
  })

  it('answers 413 when more than one file is uploaded', async () => {
    const form = uploadForm(archive())
    form.append('extra', new File([new Uint8Array(archive())], 'second.zip'))

    const res = await post(form)

    expect(res.status).toBe(413)
  })

  it('answers 413 to a body announced as larger than the upload ceiling', async () => {
    const res = await post(uploadForm(archive()), {
      'content-length': String(101 * 1024 * 1024)
    })

    expect(res.status).toBe(413)
  })
})

describe('POST /api/admin/backup/analyze — password-protected archives', () => {
  const encrypted = () => encryptArchive(Buffer.from(archive()), 'hunter2')

  it('answers 400 with BACKUP_PASSWORD_REQUIRED when no password is sent', async () => {
    const res = await post(uploadForm(encrypted()))

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.code).toBe(
      'BACKUP_PASSWORD_REQUIRED'
    )
  })

  it('treats an empty password field as no password', async () => {
    const res = await post(uploadForm(encrypted(), { password: '' }))

    expect(((await res.json()) as ErrorBody).error.code).toBe(
      'BACKUP_PASSWORD_REQUIRED'
    )
  })

  it('answers 400 with BACKUP_PASSWORD_INVALID to a wrong password', async () => {
    const res = await post(uploadForm(encrypted(), { password: 'wrong' }))

    expect(res.status).toBe(400)
    expect(((await res.json()) as ErrorBody).error.code).toBe(
      'BACKUP_PASSWORD_INVALID'
    )
  })

  it('analyzes the archive when the password is right', async () => {
    const res = await post(uploadForm(encrypted(), { password: 'hunter2' }))

    expect(res.status).toBe(200)
  })
})

describe('POST /api/admin/backup/analyze — the plan', () => {
  it('returns the conflict plan and writes nothing', async () => {
    const before = structuredClone(db.rows)

    const res = await post(uploadForm(archive()))
    const plan = (await res.json()) as {
      tables: {
        settings: { counts: object; conflicts: { id: string; kind: string }[] }
      }
    }

    expect(res.status).toBe(200)
    expect(plan.tables.settings.counts).toEqual({
      total: 2,
      new: 1,
      identical: 0,
      conflicting: 1,
      invalid: 0
    })
    expect(plan.tables.settings.conflicts).toEqual([
      expect.objectContaining({ id: 'settings:title', kind: 'pk' })
    ])
    expect(db.transactions).toBe(0)
    expect(db.writes).toEqual([])
    expect(db.writesOutsideTx()).toBe(0)
    expect(db.rows).toEqual(before)
  })
})
