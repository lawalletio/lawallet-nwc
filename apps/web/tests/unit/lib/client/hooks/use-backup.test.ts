import { renderHook } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import { auth, JWT, resetHarness } from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

import {
  BackupRequestError,
  downloadBlob,
  useBackup
} from '@/lib/client/hooks/use-backup'
import type { BackupImportRequest } from '@/lib/client/backup-types'

const EXPORT = '*/api/admin/backup/export'
const ANALYZE = '*/api/admin/backup/analyze'
const IMPORT = '*/api/admin/backup/import'

const file = () =>
  new File(['zip-bytes'], 'backup.zip', { type: 'application/zip' })
const RESOLUTION: BackupImportRequest = {
  mode: 'merge',
  defaultStrategy: 'skip',
  perConflict: [{ id: 'users:alice', strategy: 'overwrite' }],
  preferBackupPrimary: false,
  atomic: true
}

interface Upload {
  authorization: string | null
  contentType: string | null
  fields: Record<string, string>
  fileName: string | null
  fileText: string | null
}

/** Records a multipart upload as the server parses it. */
async function readUpload(request: Request): Promise<Upload> {
  const form = await request.formData()
  const uploaded = form.get('file')
  const fields: Record<string, string> = {}
  form.forEach((value, key) => {
    if (typeof value === 'string') fields[key] = value
  })
  return {
    authorization: request.headers.get('authorization'),
    contentType: request.headers.get('content-type'),
    fields,
    fileName: uploaded instanceof File ? uploaded.name : null,
    fileText: uploaded instanceof File ? await uploaded.text() : null
  }
}

const errorBody = (message: string, code: string) => ({
  error: { message, code }
})

beforeEach(() => {
  resetHarness()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('exportBackup', () => {
  it('posts the chosen categories with the session token and returns the archive under the filename the server names', async () => {
    const seen: { body: unknown; authorization: string | null }[] = []
    server.use(
      http.post(EXPORT, async ({ request }) => {
        seen.push({
          body: await request.json(),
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
    const { result } = renderHook(() => useBackup())

    const exported = await result.current.exportBackup(['core', 'settings'])

    expect(seen).toEqual([
      {
        body: { categories: ['core', 'settings'] },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(exported.filename).toBe('lawallet-2026-12-24.zip')
    expect(await exported.blob.text()).toBe('zip-bytes')
  })

  it('sends the password only when one is given', async () => {
    const bodies: unknown[] = []
    server.use(
      http.post(EXPORT, async ({ request }) => {
        bodies.push(await request.json())
        return new HttpResponse('zip')
      })
    )
    const { result } = renderHook(() => useBackup())

    await result.current.exportBackup(['core'], 'hunter2')
    await result.current.exportBackup(['core'], '')

    expect(bodies).toEqual([
      { categories: ['core'], password: 'hunter2' },
      { categories: ['core'] }
    ])
  })

  it('decodes an RFC 5987 encoded filename', async () => {
    server.use(
      http.post(
        EXPORT,
        () =>
          new HttpResponse('zip', {
            headers: {
              'content-disposition':
                "attachment; filename*=UTF-8''respaldo%20comunidad.zip"
            }
          })
      )
    )
    const { result } = renderHook(() => useBackup())

    const exported = await result.current.exportBackup(['core'])

    expect(exported.filename).toBe('respaldo comunidad.zip')
  })

  it('falls back to a default filename when the server names none', async () => {
    server.use(http.post(EXPORT, () => new HttpResponse('zip')))
    const { result } = renderHook(() => useBackup())

    const exported = await result.current.exportBackup(['core'])

    expect(exported.filename).toBe('lawallet-backup.zip')
  })

  it('sends no Authorization header without a session', async () => {
    auth.jwt = null
    const headers: (string | null)[] = []
    server.use(
      http.post(EXPORT, ({ request }) => {
        headers.push(request.headers.get('authorization'))
        return HttpResponse.json(errorBody('Sign in first', 'UNAUTHORIZED'), {
          status: 401
        })
      })
    )
    const { result } = renderHook(() => useBackup())

    await expect(result.current.exportBackup(['core'])).rejects.toMatchObject({
      status: 401,
      message: 'Sign in first'
    })
    expect(headers).toEqual([null])
  })

  it("rejects with the server's message, code and status instead of returning an archive", async () => {
    server.use(
      http.post(EXPORT, () =>
        HttpResponse.json(errorBody('Admins only', 'FORBIDDEN'), {
          status: 403
        })
      )
    )
    const { result } = renderHook(() => useBackup())

    const failure = await result.current.exportBackup(['core']).catch(e => e)

    expect(failure).toBeInstanceOf(BackupRequestError)
    expect(failure).toMatchObject({
      name: 'BackupRequestError',
      status: 403,
      code: 'FORBIDDEN',
      message: 'Admins only'
    })
  })

  it('rejects with the status when a 500 carries no JSON body', async () => {
    server.use(
      http.post(EXPORT, () => new HttpResponse('<html>', { status: 500 }))
    )
    const { result } = renderHook(() => useBackup())

    const failure = await result.current.exportBackup(['core']).catch(e => e)

    expect(failure).toBeInstanceOf(BackupRequestError)
    expect(failure).toMatchObject({
      status: 500,
      code: undefined,
      message: 'Request failed (500)'
    })
  })

  it('rejects when the request never reaches the server', async () => {
    server.use(http.post(EXPORT, () => HttpResponse.error()))
    const { result } = renderHook(() => useBackup())

    const failure = await result.current.exportBackup(['core']).catch(e => e)

    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(BackupRequestError)
  })
})

describe('analyzeBackup', () => {
  it('uploads the file and password as multipart and returns the analysis', async () => {
    const analysis = { encrypted: true, conflicts: [], tables: {} }
    const uploads: Upload[] = []
    server.use(
      http.post(ANALYZE, async ({ request }) => {
        uploads.push(await readUpload(request))
        return HttpResponse.json(analysis)
      })
    )
    const { result } = renderHook(() => useBackup())

    const returned = await result.current.analyzeBackup(file(), 'hunter2')

    expect(returned).toEqual(analysis)
    expect(uploads).toEqual([
      {
        authorization: `Bearer ${JWT}`,
        contentType: expect.stringMatching(/^multipart\/form-data; boundary=/),
        fields: { password: 'hunter2' },
        fileName: 'backup.zip',
        fileText: 'zip-bytes'
      }
    ])
  })

  it('omits the password field for an unencrypted backup', async () => {
    const uploads: Upload[] = []
    server.use(
      http.post(ANALYZE, async ({ request }) => {
        uploads.push(await readUpload(request))
        return HttpResponse.json({})
      })
    )
    const { result } = renderHook(() => useBackup())

    await result.current.analyzeBackup(file())

    expect(uploads[0].fields).toEqual({})
  })

  it.each([
    [400, 'BACKUP_PASSWORD_REQUIRED', 'This backup is encrypted'],
    [400, 'BACKUP_PASSWORD_INVALID', 'Wrong password'],
    [401, 'UNAUTHORIZED', 'Sign in first'],
    [403, 'FORBIDDEN', 'Admins only'],
    [500, 'INTERNAL', 'Could not read the archive']
  ])(
    'rejects with status %i and code %s so the caller can branch on it',
    async (status, code, message) => {
      server.use(
        http.post(ANALYZE, () =>
          HttpResponse.json(errorBody(message, code), { status })
        )
      )
      const { result } = renderHook(() => useBackup())

      const failure = await result.current.analyzeBackup(file()).catch(e => e)

      expect(failure).toBeInstanceOf(BackupRequestError)
      expect(failure).toMatchObject({ status, code, message })
    }
  )
})

describe('importBackup', () => {
  it('uploads the file, the conflict resolution and the password, and resolves with the import result', async () => {
    const imported = { success: true, imported: { users: 3 } }
    const uploads: Upload[] = []
    server.use(
      http.post(IMPORT, async ({ request }) => {
        uploads.push(await readUpload(request))
        return HttpResponse.json(imported)
      })
    )
    const { result } = renderHook(() => useBackup())

    const returned = await result.current.importBackup(
      file(),
      RESOLUTION,
      'hunter2'
    )

    expect(returned).toEqual(imported)
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatchObject({
      authorization: `Bearer ${JWT}`,
      fileName: 'backup.zip',
      fileText: 'zip-bytes'
    })
    expect(uploads[0].fields.password).toBe('hunter2')
    expect(JSON.parse(uploads[0].fields.resolution)).toEqual(RESOLUTION)
  })

  it('omits the password and the Authorization header when there is neither', async () => {
    auth.jwt = null
    const uploads: Upload[] = []
    server.use(
      http.post(IMPORT, async ({ request }) => {
        uploads.push(await readUpload(request))
        return HttpResponse.json({ success: true })
      })
    )
    const { result } = renderHook(() => useBackup())

    await result.current.importBackup(file(), RESOLUTION)

    expect(uploads[0].authorization).toBeNull()
    expect(uploads[0].fields).not.toHaveProperty('password')
  })

  it.each([
    [400, 'BACKUP_PASSWORD_INVALID', 'Wrong password'],
    [401, 'UNAUTHORIZED', 'Sign in first'],
    [403, 'FORBIDDEN', 'Admins only'],
    [409, 'CONFLICT', 'Unresolved conflicts remain']
  ])(
    'rejects with status %i and code %s instead of resolving',
    async (status, code, message) => {
      server.use(
        http.post(IMPORT, () =>
          HttpResponse.json(errorBody(message, code), { status })
        )
      )
      const { result } = renderHook(() => useBackup())

      const failure = await result.current
        .importBackup(file(), RESOLUTION)
        .catch(e => e)

      expect(failure).toBeInstanceOf(BackupRequestError)
      expect(failure).toMatchObject({ status, code, message })
    }
  )

  it('rejects with the status when a gateway answers a non-JSON error', async () => {
    server.use(
      http.post(
        IMPORT,
        () => new HttpResponse('<html>Bad gateway</html>', { status: 502 })
      )
    )
    const { result } = renderHook(() => useBackup())

    const failure = await result.current
      .importBackup(file(), RESOLUTION)
      .catch(e => e)

    expect(failure).toBeInstanceOf(BackupRequestError)
    expect(failure).toMatchObject({
      status: 502,
      message: 'Request failed (502)'
    })
  })

  it('rejects with a network error when the upload never gets an answer', async () => {
    server.use(http.post(IMPORT, () => HttpResponse.error()))
    const { result } = renderHook(() => useBackup())

    const failure = await result.current
      .importBackup(file(), RESOLUTION)
      .catch(e => e)

    expect(failure).toBeInstanceOf(BackupRequestError)
    expect(failure).toMatchObject({
      status: 0,
      message: 'Network error during import'
    })
  })
})

describe('importBackup upload progress', () => {
  // happy-dom's XMLHttpRequest emits no upload progress, so the browser
  // primitive is replaced by one the test drives.
  class FakeXhr {
    static last: FakeXhr
    upload: {
      onprogress:
        | ((e: {
            lengthComputable: boolean
            loaded: number
            total: number
          }) => void)
        | null
    } = { onprogress: null }
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    status = 0
    responseText = ''
    open = vi.fn()
    setRequestHeader = vi.fn()
    send = vi.fn()
    constructor() {
      FakeXhr.last = this
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reports the uploaded share as a whole percentage, skipping events without a known total', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const onProgress = vi.fn()
    const { result } = renderHook(() => useBackup())

    const pending = result.current.importBackup(
      file(),
      RESOLUTION,
      undefined,
      onProgress
    )
    const xhr = FakeXhr.last
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 5, total: 0 })
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 3 })
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 3 })
    xhr.status = 200
    xhr.responseText = JSON.stringify({ hadErrors: false })
    xhr.onload?.()

    await expect(pending).resolves.toEqual({ hadErrors: false })
    expect(onProgress.mock.calls).toEqual([[33], [100]])
  })
})

describe('downloadBlob', () => {
  it('saves the blob under the given filename and releases the object URL afterwards', () => {
    vi.useFakeTimers()
    const create = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:backup-1')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue()
    const clicked: { href: string; download: string }[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicked.push({ href: this.href, download: this.download })
    })
    const blob = new Blob(['zip-bytes'])

    downloadBlob(blob, 'lawallet-backup.zip')

    expect(create).toHaveBeenCalledWith(blob)
    expect(clicked).toEqual([
      { href: 'blob:backup-1', download: 'lawallet-backup.zip' }
    ])
    expect(document.querySelector('a[download]')).toBeNull()
    expect(revoke).not.toHaveBeenCalled()

    vi.advanceTimersByTime(2000)
    expect(revoke).toHaveBeenCalledWith('blob:backup-1')
  })
})
