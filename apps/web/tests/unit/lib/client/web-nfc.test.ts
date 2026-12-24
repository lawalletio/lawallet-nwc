import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyNfcStartError,
  getNDEFReader,
  isNfcAbortError,
  isWebNfcSupported,
  readNfcPermission
} from '@/lib/client/web-nfc'

afterEach(() => {
  vi.unstubAllGlobals()
  delete (window as { NDEFReader?: unknown }).NDEFReader
})

function stubPermissions(query: unknown) {
  vi.stubGlobal('navigator', { permissions: query ? { query } : undefined })
}

describe('Web NFC support', () => {
  it('reports no support in a browser without NDEFReader', () => {
    expect(getNDEFReader()).toBeNull()
    expect(isWebNfcSupported()).toBe(false)
  })

  it('hands back the browser reader when it exists', () => {
    class NDEFReader {}
    ;(window as { NDEFReader?: unknown }).NDEFReader = NDEFReader

    expect(getNDEFReader()).toBe(NDEFReader)
    expect(isWebNfcSupported()).toBe(true)
  })
})

describe('readNfcPermission', () => {
  it('is unknown when the browser has no Permissions API', async () => {
    stubPermissions(null)
    expect(await readNfcPermission()).toBeNull()
  })

  it.each(['granted', 'denied', 'prompt'] as const)(
    'reports the %s state',
    async state => {
      const query = vi.fn(async () => ({ state }))
      stubPermissions(query)

      expect(await readNfcPermission()).toBe(state)
      expect(query).toHaveBeenCalledWith({ name: 'nfc' })
    }
  )

  it('is unknown for a state it does not know', async () => {
    stubPermissions(async () => ({ state: 'ask-later' }))
    expect(await readNfcPermission()).toBeNull()
  })

  it('is unknown when the browser rejects the "nfc" permission name', async () => {
    stubPermissions(async () => {
      throw new TypeError("'nfc' is not a valid PermissionName")
    })
    expect(await readNfcPermission()).toBeNull()
  })
})

describe('classifyNfcStartError', () => {
  const named = (name: string) => Object.assign(new Error(name), { name })

  it('treats a cancelled scan as aborted, not as an error to show', () => {
    expect(isNfcAbortError(named('AbortError'))).toBe(true)
    expect(classifyNfcStartError(named('AbortError'), 'denied')).toBe('aborted')
  })

  it('reports a device without NFC hardware as unsupported', () => {
    expect(classifyNfcStartError(named('NotSupportedError'), null)).toBe(
      'unsupported'
    )
  })

  it.each(['NotAllowedError', 'SecurityError'])(
    'asks for permission on %s unless the user denied it for good',
    name => {
      expect(classifyNfcStartError(named(name), 'denied')).toBe('denied')
      expect(classifyNfcStartError(named(name), 'prompt')).toBe(
        'needs-permission'
      )
      expect(classifyNfcStartError(named(name), null)).toBe('needs-permission')
    }
  )

  it.each([
    ['an unknown error', named('NetworkError')],
    ['a thrown string', 'boom'],
    ['null', null],
    ['an object without a name', {}]
  ])('reports %s as a generic error', (_label, err) => {
    expect(isNfcAbortError(err)).toBe(false)
    expect(classifyNfcStartError(err, 'granted')).toBe('error')
  })
})
