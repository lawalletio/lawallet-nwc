import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { backupDb, row } from '@/tests/helpers/backup-db'
import { AuthenticationError, AuthorizationError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

// What these tests protect: the export hands out every secret of the instance.
// Only an ADMIN gets it, it is never cached, and the audit trail records that
// it happened without recording the secrets.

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

import { POST } from '@/app/api/admin/backup/export/route'
import { authenticateWithRole } from '@/lib/auth/unified-auth'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { parseBackupFile } from '@/lib/backup/archive'

const ADMIN = 'a'.repeat(64)
const audit = vi.mocked(logActivity.fireAndForget)

function post(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new NextRequest('http://localhost:3000/api/admin/backup/export', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers }
    })
  )
}

async function archiveOf(res: Response, password?: string) {
  return parseBackupFile(
    new File([new Uint8Array(await res.arrayBuffer())], 'backup.zip'),
    password
  )
}

const exported = () =>
  audit.mock.calls
    .map(([entry]) => entry)
    .filter(entry => entry.event === ActivityEvent.SERVER_BACKUP_EXPORTED)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  backupDb({
    users: [row.user('u1')],
    ntag424s: [row.ntag424('chip-1')],
    remoteWallets: [row.remoteWallet('w1', 'u1')],
    settings: [row.setting('domain', 'example.com')]
  })
  vi.mocked(authenticateWithRole).mockResolvedValue({
    pubkey: ADMIN,
    role: Role.ADMIN,
    method: 'jwt'
  } as never)
})

describe('POST /api/admin/backup/export — who may call it', () => {
  it('answers 401 to an unauthenticated caller and exports nothing', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthenticationError('Authentication required')
    )

    const res = await post({ categories: ['core'] })

    expect(res.status).toBe(401)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(exported()).toEqual([])
  })

  it('answers 403 to an authenticated non-admin and gates on the ADMIN role', async () => {
    vi.mocked(authenticateWithRole).mockRejectedValue(
      new AuthorizationError('Not authorized')
    )

    const res = await post({ categories: ['core'] })

    expect(res.status).toBe(403)
    expect(vi.mocked(authenticateWithRole).mock.calls[0][1]).toBe(Role.ADMIN)
    expect(exported()).toEqual([])
  })
})

describe('POST /api/admin/backup/export — bad requests', () => {
  it.each([
    ['malformed JSON', '{"categories": ['],
    ['no category selected', { categories: [] }],
    ['an unknown category', { categories: ['core', 'passwords'] }],
    [
      'a zero activity-log limit',
      { categories: ['core'], options: { activityLogLimit: 0 } }
    ],
    [
      'a non-date activityLogSince',
      {
        categories: ['activityLogs'],
        options: { activityLogSince: 'yesterday' }
      }
    ]
  ])('answers 400 to %s', async (_label, body) => {
    const res = await post(body)

    expect(res.status).toBe(400)
    expect(exported()).toEqual([])
  })

  it('answers 400 to an empty password instead of exporting unencrypted', async () => {
    const res = await post({ categories: ['settings'], password: '' })

    expect(res.status).toBe(400)
  })

  it('answers 413 to a body announced as larger than the JSON limit', async () => {
    const res = await post(
      { categories: ['core'] },
      { 'content-length': String(50 * 1024 * 1024) }
    )

    expect(res.status).toBe(413)
  })
})

describe('POST /api/admin/backup/export — the download', () => {
  it('returns the selected categories as a zip attachment that must not be cached', async () => {
    const res = await post({ categories: ['settings'] })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/zip')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="lawallet-backup-.+\.zip"$/
    )

    const bytes = await res.clone().arrayBuffer()
    expect(res.headers.get('content-length')).toBe(String(bytes.byteLength))

    const parsed = await archiveOf(res)
    expect(parsed.manifest.encrypted).toBe(false)
    expect(Object.keys(parsed.tables)).toEqual([
      'settings',
      'proxyServiceConfig'
    ])
    expect(parsed.tables.settings).toEqual([
      expect.objectContaining({ name: 'domain', value: 'example.com' })
    ])
  })

  it('with a password, names the file .zip.enc and returns an archive only that password opens', async () => {
    const res = await post({ categories: ['settings'], password: 'hunter2' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toMatch(/\.zip\.enc"$/)
    await expect(archiveOf(res.clone())).rejects.toMatchObject({
      code: 'BACKUP_PASSWORD_REQUIRED'
    })
    const parsed = await archiveOf(res, 'hunter2')
    expect(parsed.manifest.encrypted).toBe(true)
    expect(parsed.tables.settings).toHaveLength(1)
  })

  it('audits who exported what, with row counts only and none of the exported secrets', async () => {
    await post({ categories: ['core', 'settings'] })

    expect(exported()).toHaveLength(1)
    const [entry] = exported()
    expect(entry.metadata).toMatchObject({
      actorPubkey: ADMIN,
      categories: ['core', 'settings'],
      encrypted: false,
      counts: { users: 1, ntag424s: 1, remoteWallets: 1, settings: 1, cards: 0 }
    })
    const logged = JSON.stringify(entry)
    expect(logged).not.toContain('k0-chip-1')
    expect(logged).not.toContain('macaroon-w1')
  })

  it('records in the audit entry that the archive was encrypted, never the password', async () => {
    await post({ categories: ['settings'], password: 'hunter2' })

    expect(exported()[0].metadata).toMatchObject({ encrypted: true })
    expect(JSON.stringify(exported()[0])).not.toContain('hunter2')
  })

  it('answers 500 naming the failing table, sends no archive and audits no export, when a table cannot be read', async () => {
    vi.mocked(prismaMock.settings.findMany).mockRejectedValue(
      new Error('connection reset')
    )

    const res = await post({ categories: ['settings'] })

    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(
      ((await res.json()) as { error: { message: string } }).error.message
    ).toContain('table "settings"')
    expect(exported()).toEqual([])
  })
})
