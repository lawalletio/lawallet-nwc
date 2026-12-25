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

  it('asks for permission on a SecurityError unless the user denied it for good', () => {
    expect(classifyNfcStartError(named('SecurityError'), 'denied')).toBe(
      'denied'
    )
    expect(classifyNfcStartError(named('SecurityError'), 'prompt')).toBe(
      'needs-permission'
    )
    expect(classifyNfcStartError(named('SecurityError'), null)).toBe(
      'needs-permission'
    )
  })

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
