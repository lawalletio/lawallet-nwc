import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NfcScanDialog } from '@/components/admin/nfc-scan-dialog'

type Listener = (event: { serialNumber?: string }) => void

/** Stand-in for Chrome's `NDEFReader`: the test plays the NFC hardware. */
class FakeReader {
  static created: FakeReader[] = []
  /** What `scan()` does for the next readers; resolves like a granted scan. */
  static scan: () => Promise<void> = async () => {}

  signal: AbortSignal | undefined
  private listeners = new Map<string, Set<Listener>>()

  constructor() {
    FakeReader.created.push(this)
  }
  scan(opts?: { signal?: AbortSignal }) {
    this.signal = opts?.signal
    return FakeReader.scan()
  }
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(listener)
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener)
  }
  /** A tag came into range (`reading`) or could not be read (`readingerror`). */
  emit(type: 'reading' | 'readingerror', event: { serialNumber?: string }) {
    act(() => this.listeners.get(type)?.forEach(listener => listener(event)))
  }
}

const reader = () => FakeReader.created.at(-1)!

function renderDialog() {
  const props = { onOpenChange: vi.fn(), onDetected: vi.fn() }
  const view = render(<NfcScanDialog open {...props} />)
  return {
    ...props,
    close: () => view.rerender(<NfcScanDialog open={false} {...props} />)
  }
}

beforeEach(() => {
  FakeReader.created = []
  FakeReader.scan = async () => {}
  vi.stubGlobal('NDEFReader', FakeReader)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('NfcScanDialog', () => {
  it('explains that the browser has no Web NFC instead of scanning', () => {
    vi.stubGlobal('NDEFReader', undefined)
    const { onDetected } = renderDialog()

    expect(
      screen.getByRole('heading', { name: 'NFC not supported' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Use Chrome on Android, or enter the card UID manually/)
    ).toBeInTheDocument()
    // Nothing is running, so there is nothing to cancel or retry.
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(FakeReader.created).toHaveLength(0)
    expect(onDetected).not.toHaveBeenCalled()
  })

  it('starts listening for a card as soon as it opens', async () => {
    renderDialog()

    expect(await screen.findByText('Waiting for a card…')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Scan NFC card' })
    ).toBeInTheDocument()
    expect(FakeReader.created).toHaveLength(1)
    expect(reader().signal?.aborted).toBe(false)
  })

  it('reports the reason when NFC permission is denied', async () => {
    FakeReader.scan = async () => {
      throw new DOMException(
        'NFC permission request denied.',
        'NotAllowedError'
      )
    }
    const { onDetected, onOpenChange } = renderDialog()

    expect(
      await screen.findByRole('heading', { name: 'Scan failed' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('NFC permission request denied.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Waiting for a card…')).toBeNull()
    expect(onDetected).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('scans again when the user retries after a denied permission', async () => {
    FakeReader.scan = async () => {
      throw new DOMException(
        'NFC permission request denied.',
        'NotAllowedError'
      )
    }
    const user = userEvent.setup()
    const { onDetected } = renderDialog()
    await screen.findByRole('heading', { name: 'Scan failed' })

    FakeReader.scan = async () => {}
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Waiting for a card…')).toBeInTheDocument()
    expect(FakeReader.created).toHaveLength(2)
    reader().emit('reading', { serialNumber: '04:ab:cd:ef:12:34:56' })
    expect(onDetected).toHaveBeenCalledWith('04:AB:CD:EF:12:34:56')
  })

  it('hands back the card UID in canonical form, stops scanning and closes', async () => {
    const { onDetected, onOpenChange } = renderDialog()
    await screen.findByText('Waiting for a card…')

    reader().emit('reading', { serialNumber: '04:ab:cd:ef:12:34:56' })

    expect(onDetected).toHaveBeenCalledTimes(1)
    expect(onDetected).toHaveBeenCalledWith('04:AB:CD:EF:12:34:56')
    expect(reader().signal?.aborted).toBe(true)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('refuses a tag whose UID is not a card UID and shows what it read', async () => {
    const { onDetected, onOpenChange } = renderDialog()
    await screen.findByText('Waiting for a card…')

    reader().emit('reading', { serialNumber: '04:ab:cd' })

    expect(
      screen.getByRole('heading', { name: 'Scan failed' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('Unrecognised card UID: 04:ab:cd')
    ).toBeInTheDocument()
    expect(onDetected).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('keeps waiting when a tag reports no serial number', async () => {
    const { onDetected } = renderDialog()
    await screen.findByText('Waiting for a card…')

    reader().emit('reading', {})

    expect(screen.getByText('Waiting for a card…')).toBeInTheDocument()
    expect(onDetected).not.toHaveBeenCalled()
  })

  it('asks to try again when the tag cannot be read', async () => {
    const { onDetected } = renderDialog()
    await screen.findByText('Waiting for a card…')

    reader().emit('readingerror', {})

    expect(
      screen.getByText('Could not read card. Try again.')
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Try again' })
    ).toBeInTheDocument()
    expect(onDetected).not.toHaveBeenCalled()
  })

  it('stops the scan when cancelled', async () => {
    const user = userEvent.setup()
    const { onOpenChange, onDetected } = renderDialog()
    await screen.findByText('Waiting for a card…')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(reader().signal?.aborted).toBe(true)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onDetected).not.toHaveBeenCalled()
  })

  it('stops the scan when the parent closes the dialog', async () => {
    const { close } = renderDialog()
    await screen.findByText('Waiting for a card…')

    close()

    expect(reader().signal?.aborted).toBe(true)
  })

  it('does not report a scan error for a scan the user cancelled', async () => {
    // Chrome rejects the pending scan() with an AbortError once aborted.
    let reject!: (reason: unknown) => void
    FakeReader.scan = () => new Promise<void>((_, r) => (reject = r))
    const user = userEvent.setup()
    renderDialog()
    await screen.findByText('Waiting for a card…')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await act(async () => {
      reject(new DOMException('The scan was aborted.', 'AbortError'))
    })

    expect(screen.queryByRole('heading', { name: 'Scan failed' })).toBeNull()
    expect(screen.queryByText('The scan was aborted.')).toBeNull()
  })
})
