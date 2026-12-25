import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBoltcardNfc } from '@/lib/client/hooks/use-boltcard-nfc'

const reader = vi.hoisted(() => ({ scan: vi.fn() }))
class FakeReader {
  scan = reader.scan
  addEventListener() {}
  removeEventListener() {}
}

function permissionIs(state: string) {
  Object.defineProperty(navigator, 'permissions', {
    value: { query: async () => ({ state }) },
    configurable: true
  })
}
const listen = () =>
  renderHook(() =>
    useBoltcardNfc({ active: true, bolt11: 'lnbc1', amountSats: 21 })
  )

beforeEach(() => {
  reader.scan.mockReset().mockResolvedValue(undefined)
  Object.assign(window, { NDEFReader: FakeReader })
})
afterEach(() => {
  delete (window as { NDEFReader?: unknown }).NDEFReader
  delete (navigator as { permissions?: unknown }).permissions
})

it.each([
  ['denied', 'NotAllowedError', 'denied'],
  ['prompt', 'NotAllowedError', 'needs-permission'],
  ['granted', 'NotSupportedError', 'unsupported']
])(
  'with the permission %s, a refused scan (%s) reads as %s',
  async (permission, name, phase) => {
    permissionIs(permission)
    reader.scan.mockRejectedValue(new DOMException('No', name))
    const { result } = listen()

    await waitFor(() => expect(result.current.phase).toBe(phase))
    expect(result.current.detail).toBeNull()
  }
)

it.each([
  ['the reason the browser gives', 'NFC radio is off', 'NFC radio is off'],
  ['its own when there is none', '', 'Could not start NFC. Try again.']
])('says %s, and starts over on retry', async (_, message, shown) => {
  permissionIs('granted')
  reader.scan.mockRejectedValueOnce(new Error(message))
  const { result } = listen()
  await waitFor(() => expect(result.current.phase).toBe('error'))
  expect(result.current.detail?.message).toBe(shown)

  act(() => result.current.retry())
  await waitFor(() => expect(result.current.phase).toBe('scanning'))
  expect(result.current.detail).toBeNull()
  expect(reader.scan).toHaveBeenCalledTimes(2)
})

it('stays silent when the scan was stopped, not refused', async () => {
  reader.scan.mockRejectedValue(new DOMException('Stopped', 'AbortError'))
  const { result } = listen()
  await waitFor(() => expect(reader.scan).toHaveBeenCalled())
  await act(async () => {})

  expect(result.current.phase).toBe('checking')
  expect(result.current.detail).toBeNull()
})

it('does not start without an invoice or a reader', async () => {
  const { result } = renderHook(() =>
    useBoltcardNfc({ active: true, bolt11: null, amountSats: 21 })
  )
  await act(() => new Promise(resolve => setTimeout(resolve, 5)))
  expect(reader.scan).not.toHaveBeenCalled()
  expect(result.current.phase).toBe('checking')

  delete (window as { NDEFReader?: unknown }).NDEFReader
  const without = listen()
  act(() => without.result.current.enable())
  expect(without.result.current.phase).toBe('unsupported')
})
