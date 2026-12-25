import {
  act,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { server } from '@/tests/mocks/server'
import { signedInvoice } from '@/tests/helpers/bolt11'

type DecodeCallback = (
  result: { getText: () => string } | undefined,
  err?: Error
) => void

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  toastError: vi.fn(),
  trackEvent: vi.fn(),
  readerReset: vi.fn(),
  onDecode: null as DecodeCallback | null
}))

// One router object for the whole file, as in the app: the scanner restarts
// the camera when its callbacks change identity.
vi.mock('next/navigation', () => {
  const router = {
    replace: mocks.replace,
    push: vi.fn(),
    back: vi.fn(),
    prefetch: vi.fn()
  }
  return { useRouter: () => router }
})

vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: mocks.trackEvent }))

// The camera decoder: the test plays the QR frames it would have read.
vi.mock('@zxing/library', () => ({
  BrowserMultiFormatReader: class {
    reset = mocks.readerReset
    async decodeFromVideoDevice(
      _device: unknown,
      _video: unknown,
      callback: DecodeCallback
    ) {
      mocks.onDecode = callback
    }
  }
}))

import { ScanScreen } from '@/components/wallet/scan/scan-screen'
import {
  resetAllFlows,
  useSendFlow,
  useWithdrawFlow
} from '@/lib/client/wallet-flow-store'

const getUserMedia = vi.fn()
const stopTrack = vi.fn()

const sendFlow = () => renderHook(() => useSendFlow()).result.current
const withdrawFlow = () => renderHook(() => useWithdrawFlow()).result.current

/** Renders the scanner and waits until the camera is reading frames. */
async function openScanner() {
  const view = render(<ScanScreen />)
  await waitFor(() => expect(mocks.onDecode).not.toBeNull())
  return view
}

/**
 * An LNURL service answer. The scanner calls it cross-origin from the browser,
 * so like the real services it must allow any origin.
 */
function lnurlAnswer(body: Record<string, unknown> | string, status = 200) {
  return new HttpResponse(
    typeof body === 'string' ? body : JSON.stringify(body),
    {
      status,
      headers: {
        'access-control-allow-origin': '*',
        'content-type': 'application/json'
      }
    }
  )
}

/** Serves `url` as an LNURL service, CORS preflight included. */
function lnurlService(url: string, answer: () => Response | Promise<Response>) {
  server.use(
    http.options(url, () => lnurlAnswer('')),
    http.get(url, answer)
  )
}

/** One decoded camera frame carrying `text`. */
async function scan(text: string) {
  await act(async () => {
    mocks.onDecode?.({ getText: () => text })
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.onDecode = null
  resetAllFlows()
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ScanScreen camera', () => {
  it('asks for the rear camera and releases the permission probe stream', async () => {
    render(<ScanScreen />)

    expect(screen.getByText('Requesting camera access…')).toBeInTheDocument()
    await waitFor(() => expect(mocks.onDecode).not.toBeNull())

    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      video: { facingMode: 'environment' }
    })
    expect(stopTrack).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Requesting camera access…')).toBeNull()
    expect(
      screen.getByText(
        'Point your camera at a Lightning invoice, address, LNURL, or card QR.'
      )
    ).toBeInTheDocument()
  })

  it('explains why the camera is unavailable when permission is denied', async () => {
    getUserMedia.mockRejectedValue(new Error('Permission denied'))
    const user = userEvent.setup()
    render(<ScanScreen />)

    expect(
      await screen.findByRole('heading', { name: 'Camera unavailable' })
    ).toBeInTheDocument()
    expect(screen.getByText('Permission denied')).toBeInTheDocument()
    expect(mocks.onDecode).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Back to wallet' }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet')
  })

  it('closes back to the wallet home', async () => {
    const user = userEvent.setup()
    await openScanner()

    await user.click(screen.getByRole('button', { name: 'Go back' }))

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet')
  })

  it('stops the camera when the screen is left', async () => {
    const view = await openScanner()

    view.unmount()

    expect(mocks.readerReset).toHaveBeenCalled()
  })

  it('keeps scanning through decoder errors that are not a missing code', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await openScanner()

    await act(async () => {
      mocks.onDecode?.(undefined, new Error('ChecksumException'))
    })
    await scan('satoshi@example.com')

    expect(warn).toHaveBeenCalled()
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
  })
})

describe('ScanScreen payment codes', () => {
  it('sends an invoice with an amount straight to the payment preview', async () => {
    const { bolt11 } = signedInvoice({ sats: 2100 })
    await openScanner()

    await scan(bolt11)

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/wallet/send/preview'
    )
    expect(sendFlow()).toMatchObject({
      amountSats: 2100,
      recipient: {
        raw: bolt11,
        destination: { kind: 'invoice', bolt11, amountSats: 2100 }
      }
    })
    expect(mocks.readerReset).toHaveBeenCalled()
  })

  it('asks for the amount of an invoice that carries none', async () => {
    const { bolt11 } = signedInvoice({ sats: null })
    await openScanner()

    await scan(`lightning:${bolt11}`)

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
    expect(sendFlow()).toMatchObject({
      amountSats: null,
      recipient: { destination: { kind: 'invoice', amountSats: null } }
    })
  })

  it('asks for the amount to send to a scanned Lightning address', async () => {
    await openScanner()

    await scan(' satoshi@example.com ')

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
    expect(sendFlow().recipient).toMatchObject({
      raw: 'satoshi@example.com',
      destination: { kind: 'lnurl-pay', address: 'satoshi@example.com' }
    })
  })

  it('routes one payment when the camera reads the same code on several frames', async () => {
    await openScanner()

    await scan('satoshi@example.com')
    await scan('satoshi@example.com')
    await scan('other@example.com')

    expect(mocks.replace).toHaveBeenCalledTimes(1)
    expect(sendFlow().recipient?.raw).toBe('satoshi@example.com')
  })

  it('says a code it cannot read is unsupported and keeps the camera on', async () => {
    await openScanner()

    await scan('https://example.com/just-a-website')

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
      'Unsupported recipient. Use a Lightning address, bolt11 invoice, or LNURL.'
    )
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.readerReset).not.toHaveBeenCalled()
    expect(sendFlow().recipient).toBeNull()

    // The camera is still reading: a good code right after is routed.
    await scan('satoshi@example.com')
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
  })

  it('says a malformed invoice is invalid', async () => {
    await openScanner()

    await scan('lnbc1notaninvoice')

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
      'Invalid Lightning invoice'
    )
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})

describe('ScanScreen LNURL codes', () => {
  const PAY_URL = 'https://pay.example/lnurlp/alice'
  const WITHDRAW_URL = 'https://voucher.example/w/abc'

  // The first https request of a worker pays a one-off start-up cost (seconds
  // on a loaded machine) before MSW even sees it: pay it outside the tests.
  beforeAll(async () => {
    lnurlService(PAY_URL, () => lnurlAnswer({}))
    await fetch(PAY_URL)
  }, 30_000)

  it('sends an LNURL-pay code into the send flow', async () => {
    lnurlService(PAY_URL, () =>
      lnurlAnswer({
        tag: 'payRequest',
        callback: `${PAY_URL}/callback`,
        minSendable: 1000,
        maxSendable: 1_000_000
      })
    )
    await openScanner()

    await scan('lnurlp://pay.example/lnurlp/alice')

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
        '/wallet/send/amount'
      )
    )
    expect(sendFlow().recipient).toEqual({
      raw: 'lnurlp://pay.example/lnurlp/alice',
      destination: {
        kind: 'lnurl-pay',
        lnurlpUrl: PAY_URL,
        address: null,
        username: null,
        host: null
      }
    })
  })

  it('sends an LNURL-withdraw voucher into the claim flow', async () => {
    lnurlService(WITHDRAW_URL, () =>
      lnurlAnswer({
        tag: 'withdrawRequest',
        callback: `${WITHDRAW_URL}/callback`,
        k1: 'secret-k1',
        defaultDescription: 'Gift',
        minWithdrawable: 5_000_000,
        maxWithdrawable: 5_000_000
      })
    )
    await openScanner()

    await scan('lnurlw://voucher.example/w/abc')

    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/withdraw')
    )
    expect(withdrawFlow()).toMatchObject({
      amountSats: 5000,
      params: {
        callback: `${WITHDRAW_URL}/callback`,
        k1: 'secret-k1',
        maxWithdrawableSats: 5000,
        host: 'voucher.example'
      }
    })
    expect(sendFlow().recipient).toBeNull()
  })

  it('shows it is reading the code and resolves it once while more frames arrive', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let requests = 0
    lnurlService(PAY_URL, async () => {
      requests += 1
      await gate
      return lnurlAnswer({ tag: 'payRequest' })
    })
    await openScanner()

    await scan('lnurlp://pay.example/lnurlp/alice')
    expect(screen.getByText('Reading code…')).toBeInTheDocument()
    await scan('lnurlp://pay.example/lnurlp/alice')
    release()

    await waitFor(() => expect(mocks.replace).toHaveBeenCalledTimes(1))
    expect(requests).toBe(1)
  })

  it('reports an LNURL endpoint that fails and lets the user scan again', async () => {
    lnurlService(WITHDRAW_URL, () => lnurlAnswer('upstream down', 502))
    await openScanner()

    await scan('lnurlw://voucher.example/w/abc')

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'LNURL endpoint returned 502'
      )
    )
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(withdrawFlow().params).toBeNull()
    await waitFor(() => expect(screen.queryByText('Reading code…')).toBeNull())

    await scan('satoshi@example.com')
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
  })

  it('shows the reason an LNURL service gives for refusing the code', async () => {
    lnurlService(WITHDRAW_URL, () =>
      lnurlAnswer({ status: 'ERROR', reason: 'Voucher already used' })
    )
    await openScanner()

    await scan('lnurlw://voucher.example/w/abc')

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(
        'Voucher already used'
      )
    )
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})

describe('ScanScreen card activation codes', () => {
  it('opens a card of this community in the in-app activation screen', async () => {
    await openScanner()

    await scan(`${window.location.origin}/wallet/activate/abc123/`)

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/wallet/activate/abc123'
    )
    expect(mocks.readerReset).toHaveBeenCalled()
  })

  it('warns about a card of another community and never activates it here', async () => {
    const foreign = 'https://other.example/wallet/activate/abc123'
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const user = userEvent.setup()
    await openScanner()

    await scan(foreign)

    expect(
      screen.getByRole('heading', { name: 'Different community' })
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        `This card belongs to other.example, not ${window.location.host}. Open it there to activate.`
      )
    ).toBeInTheDocument()
    expect(mocks.replace).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Open link' }))
    expect(open).toHaveBeenCalledExactlyOnceWith(foreign, '_blank', 'noopener')
  })

  it('restarts the camera on Scan another after a foreign card', async () => {
    const user = userEvent.setup()
    await openScanner()
    await scan('https://other.example/wallet/activate/abc123')
    mocks.onDecode = null

    await user.click(screen.getByRole('button', { name: 'Scan another' }))

    await waitFor(() => expect(mocks.onDecode).not.toBeNull())
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Different community')).toBeNull()

    await scan('satoshi@example.com')
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/wallet/send/amount')
  })
})
