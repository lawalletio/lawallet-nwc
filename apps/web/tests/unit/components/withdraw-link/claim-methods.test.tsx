import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  auth,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'

const mocks = vi.hoisted(() => ({ login: vi.fn() }))

vi.mock('@/components/admin/auth-context', async () => {
  const { auth } = await import('@/tests/helpers/client-hooks')
  return {
    useAuth: () => ({
      status: auth.status,
      apiClient: auth.apiClient,
      login: mocks.login
    })
  }
})

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { community_name: 'Sats Club' }, loading: false })
}))

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: vi.fn(() => true),
  startRegistration: vi.fn(),
  startAuthentication: vi.fn()
}))

// The login modal belongs to another suite: only that it opens matters here.
vi.mock('@/components/admin/login-modal', () => ({
  LoginModal: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Sign in" /> : null
}))

// The camera is the platform boundary: the stub decodes whatever the test set.
const scanned = vi.hoisted(() => ({ text: '' }))
vi.mock('@/components/ui/qr-scanner', () => ({
  QRScanner: ({ onScan }: { onScan: (text: string) => void }) => (
    <button type="button" onClick={() => onScan(scanned.text)}>
      Scan a QR code
    </button>
  )
}))

import { ClaimMethods } from '@/components/withdraw-link/claim-methods'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const TOKEN = 'a'.repeat(43)
const CLAIM_PATH = `/api/withdraw-links/claim/${TOKEN}`
const LNURL = 'lnurl1dp68gurn8ghj7testwithdraw'

const WALLETS = [
  { id: 'w-old', name: 'Old wallet', status: 'DISABLED', isDefault: false },
  { id: 'w-savings', name: 'Savings', status: 'ACTIVE', isDefault: false },
  { id: 'w-main', name: 'Main wallet', status: 'ACTIVE', isDefault: true }
]

function renderMethods() {
  const onClaimed = vi.fn()
  const onStale = vi.fn()
  const onSending = vi.fn()
  const methods = (activeAt: number) => (
    <ClaimMethods
      token={TOKEN}
      amountSats={1000}
      lnurl={LNURL}
      activeAt={activeAt}
      onSending={onSending}
      onClaimed={onClaimed}
      onStale={onStale}
    />
  )
  const { rerender } = render(methods(Date.now()))
  /** The page read the link again, still ACTIVE, `ms` from now. */
  const stillActiveIn = (ms: number) => rerender(methods(Date.now() + ms))
  return { onClaimed, onStale, stillActiveIn }
}

async function openPasteTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('tab', { name: 'Address or invoice' }))
  return screen.getByLabelText('Lightning address or invoice')
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  mocks.login.mockReset()
  scanned.text = ''
})

describe('ClaimMethods · into a LaWallet wallet', () => {
  it('claims into the primary wallet by default and reports a claim into an own wallet', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', WALLETS)
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed, onStale } = renderMethods()

    expect(
      await screen.findByRole('radio', { name: /Main wallet/ })
    ).toBeChecked()
    expect(screen.getByRole('radio', { name: /Savings/ })).not.toBeChecked()
    // A wallet that cannot receive is not offered.
    expect(screen.queryByText('Old wallet')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Claim 1,000 sats' }))

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', true))
    expect(claims).toHaveLength(1)
    expect(claims[0].body).toEqual({ method: 'wallet', walletId: 'w-main' })
    expect(onStale).not.toHaveBeenCalled()
  })

  it('claims into the wallet the visitor picked instead of the primary one', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', WALLETS)
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    await user.click(await screen.findByRole('radio', { name: /Savings/ }))
    await user.click(screen.getByRole('button', { name: 'Claim 1,000 sats' }))

    await waitFor(() => expect(onClaimed).toHaveBeenCalled())
    expect(claims[0].body).toEqual({ method: 'wallet', walletId: 'w-savings' })
  })

  it('lets a signed-in visitor without a wallet claim and leaves the wallet choice to the server', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', [])
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    expect(
      await screen.findByText('We’ll set up a wallet for you when you claim.')
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Claim 1,000 sats' }))

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', true))
    expect(claims[0].body).toEqual({ method: 'wallet' })
  })

  it('keeps the claim button disabled until the wallets have loaded', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    server.use(
      http.get('*/api/remote-wallets', async () => {
        await gate
        return HttpResponse.json(WALLETS)
      })
    )
    renderMethods()

    expect(await screen.findByText('Loading your wallets…')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Claim 1,000 sats' })
    ).toBeDisabled()

    release()
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Claim 1,000 sats' })
      ).toBeEnabled()
    )
  })

  it('reports a claim that is still being paid as pending, without an error', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', WALLETS)
    respond('post', CLAIM_PATH, { status: 'PENDING' })
    const { onClaimed } = renderMethods()

    await user.click(
      await screen.findByRole('button', { name: 'Claim 1,000 sats' })
    )

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PENDING', true))
    expect(screen.queryByText(/try again/i)).toBeNull()
    expect(screen.queryByText(/went wrong/i)).toBeNull()
  })

  it('disables the claim button while a claim is in flight so it cannot be sent twice', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', WALLETS)
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let received = 0
    server.use(
      http.post(`*${CLAIM_PATH}`, async () => {
        received += 1
        await gate
        return HttpResponse.json({ status: 'PAID' })
      })
    )
    const { onClaimed } = renderMethods()

    const button = await screen.findByRole('button', {
      name: 'Claim 1,000 sats'
    })
    await user.click(button)

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Sending your sats…'
    )
    expect(button).toBeDisabled()
    await user.click(button)
    await settle()
    expect(received).toBe(1)
    expect(onClaimed).not.toHaveBeenCalled()

    release()
    await waitFor(() => expect(onClaimed).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('status')).toBeNull()
    expect(received).toBe(1)
  })

  it('shows a spinner and no claim button while the session is still being restored', () => {
    auth.status = 'loading'
    renderMethods()

    expect(document.querySelector('svg.animate-spin')).not.toBeNull()
    expect(screen.queryByRole('button', { name: /Claim/ })).toBeNull()
    expect(screen.queryByText(/Sign in or create/)).toBeNull()
  })

  it('asks a signed-out visitor to sign in or create a wallet instead of offering a claim', async () => {
    const user = userEvent.setup()
    auth.status = 'unauthenticated'
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    renderMethods()

    expect(
      screen.getByText('Sign in or create a free wallet to receive these sats.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Claim 1,000/ })).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Sign in' })).toBeNull()

    await user.click(
      screen.getByRole('button', { name: 'I already have an account' })
    )

    expect(
      await screen.findByRole('dialog', { name: 'Sign in' })
    ).toBeInTheDocument()
    expect(claims).toHaveLength(0)
  })
})

describe('ClaimMethods · to an address or an invoice', () => {
  beforeEach(() => {
    respond('get', '/api/remote-wallets', WALLETS)
  })

  it('claims to a Lightning address, lower-cased, and reports it as not one of the visitor’s wallets', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    const input = await openPasteTab(user)
    expect(screen.getByRole('button', { name: 'Claim' })).toBeDisabled()
    expect(
      screen.getByText(
        'An invoice must be for exactly 1,000 sats. Addresses get one automatically.'
      )
    ).toBeInTheDocument()

    await user.type(input, 'Alice@Example.com')
    await user.click(screen.getByRole('button', { name: 'Claim' }))

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', false))
    expect(claims[0].body).toEqual({
      method: 'address',
      address: 'alice@example.com'
    })
  })

  it('claims to an invoice for exactly the link amount', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PENDING' })
    const { onClaimed } = renderMethods()
    const { bolt11 } = signedInvoice({ sats: 1000 })

    const input = await openPasteTab(user)
    await user.click(input)
    await user.paste(bolt11)
    await user.click(screen.getByRole('button', { name: 'Claim' }))

    await waitFor(() =>
      expect(onClaimed).toHaveBeenCalledWith('PENDING', false)
    )
    expect(claims[0].body).toEqual({ method: 'invoice', invoice: bolt11 })
  })

  it('refuses an invoice for another amount before anything reaches the server', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    const input = await openPasteTab(user)
    await user.click(input)
    await user.paste(signedInvoice({ sats: 999 }).bolt11)
    await user.click(screen.getByRole('button', { name: 'Claim' }))

    expect(
      await screen.findByText('The invoice must be for exactly 1,000 sats.')
    ).toBeInTheDocument()
    await settle()
    expect(claims).toHaveLength(0)
    expect(onClaimed).not.toHaveBeenCalled()

    // Editing the field takes the complaint away.
    await user.type(input, 'x')
    expect(
      screen.queryByText('The invoice must be for exactly 1,000 sats.')
    ).toBeNull()
  })

  it.each([
    ['a broken invoice', 'lnbc1notaninvoice', 'That invoice isn’t valid.'],
    [
      'something that is neither an address nor an invoice',
      'hello there',
      'Paste a Lightning address (name@domain) or a Lightning invoice.'
    ],
    [
      'another withdraw link',
      `https://sats.example/w/${'b'.repeat(43)}`,
      'That’s a link that pays out. Paste a Lightning address or invoice that receives.'
    ],
    [
      'an LNURL-withdraw card link',
      'lnurlw://card.example/ln?p=1&c=2',
      'That’s a link that pays out. Paste a Lightning address or invoice that receives.'
    ]
  ])('explains %s and sends no claim', async (_label, pasted, message) => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    const input = await openPasteTab(user)
    await user.click(input)
    await user.paste(pasted)
    await user.click(screen.getByRole('button', { name: 'Claim' }))

    expect(await screen.findByText(message)).toBeInTheDocument()
    await settle()
    expect(claims).toHaveLength(0)
    expect(onClaimed).not.toHaveBeenCalled()
  })

  it('claims straight away to an address scanned from a QR code', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()
    scanned.text = 'lightning:bob@wallet.example'

    const input = await openPasteTab(user)
    await user.click(screen.getByRole('button', { name: 'Scan a QR code' }))

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', false))
    expect(input).toHaveValue('lightning:bob@wallet.example')
    expect(claims[0].body).toEqual({
      method: 'address',
      address: 'bob@wallet.example'
    })
  })
})

describe('ClaimMethods · when the server refuses the claim', () => {
  beforeEach(() => {
    respond('get', '/api/remote-wallets', WALLETS)
  })

  it.each(['ALREADY_CLAIMED', 'EXPIRED', 'REVOKED', 'NOT_FOUND'])(
    'reloads the link instead of showing an error when it answers %s',
    async code => {
      const user = userEvent.setup()
      respondError(
        'post',
        CLAIM_PATH,
        code === 'NOT_FOUND' ? 404 : 409,
        code,
        code
      )
      const { onClaimed, onStale } = renderMethods()

      await user.click(
        await screen.findByRole('button', { name: 'Claim 1,000 sats' })
      )

      await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1))
      expect(onClaimed).not.toHaveBeenCalled()
      expect(screen.queryByText(/went wrong/i)).toBeNull()
      await waitFor(() =>
        expect(
          screen.getByRole('button', { name: 'Claim 1,000 sats' })
        ).toBeEnabled()
      )
    }
  )

  it.each([
    [400, 'INVALID_INVOICE', 'That invoice isn’t valid.'],
    [400, 'WRONG_AMOUNT', 'The invoice must be for exactly 1,000 sats.'],
    [400, 'WRONG_NETWORK', 'That invoice is for a different Bitcoin network.'],
    [400, 'INVOICE_EXPIRED', 'That invoice has expired. Create a new one.'],
    [
      409,
      'INVOICE_ALREADY_USED',
      'That invoice was already used. Create a new one.'
    ],
    [
      400,
      'SAME_WALLET',
      'Pick a different wallet: this one is paying the link.'
    ],
    [
      502,
      'DESTINATION_FAILED',
      'We couldn’t get an invoice from that address. Check it and try again.'
    ],
    [
      503,
      'UNAVAILABLE',
      'This link can’t be paid right now. Nothing was sent. Try again later.'
    ],
    [
      429,
      'TOO_MANY_REQUESTS',
      'Too many attempts. Wait a minute and try again.'
    ]
  ])(
    'explains a %i %s refusal in its own words and lets the visitor try again',
    async (status, code, message) => {
      const user = userEvent.setup()
      respondError('post', CLAIM_PATH, status, 'server wording', code)
      const { onClaimed, onStale } = renderMethods()

      await user.click(
        await screen.findByRole('button', { name: 'Claim 1,000 sats' })
      )

      expect(await screen.findByText(message)).toBeInTheDocument()
      expect(screen.queryByText('server wording')).toBeNull()
      expect(onClaimed).not.toHaveBeenCalled()
      expect(onStale).not.toHaveBeenCalled()
      expect(
        screen.getByRole('button', { name: 'Claim 1,000 sats' })
      ).toBeEnabled()
    }
  )

  it('drops the error when the visitor switches to another method', async () => {
    const user = userEvent.setup()
    respondError('post', CLAIM_PATH, 400, 'x', 'SAME_WALLET')
    renderMethods()

    await user.click(
      await screen.findByRole('button', { name: 'Claim 1,000 sats' })
    )
    const message = 'Pick a different wallet: this one is paying the link.'
    expect(await screen.findByText(message)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Other wallet' }))

    expect(screen.queryByText(message)).toBeNull()
  })

  describe('when the answer to a claim is lost', () => {
    it.each([
      ['the connection drops', () => respondNetworkFailure('post', CLAIM_PATH)],
      [
        'the server fails without a reason',
        () => void respondError('post', CLAIM_PATH, 500, 'x', 'INTERNAL_ERROR')
      ],
      ['a gateway fails', () => void respondError('post', CLAIM_PATH, 504)],
      [
        'the request times out',
        () => void respondError('post', CLAIM_PATH, 408)
      ]
    ])(
      'says the outcome is not known, and takes no other claim, when %s',
      async (_label, fail) => {
        const user = userEvent.setup()
        fail()
        const { onClaimed, onStale, stillActiveIn } = renderMethods()

        await user.click(
          await screen.findByRole('button', { name: 'Claim 1,000 sats' })
        )

        const unknown = /we don’t know yet if it went through/
        expect(await screen.findByText(unknown)).toBeInTheDocument()
        expect(screen.queryByText(/Nothing was sent/)).toBeNull()
        expect(onStale).toHaveBeenCalledOnce()
        expect(onClaimed).not.toHaveBeenCalled()

        // The server may still be getting the invoice: ACTIVE proves nothing.
        const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
        stillActiveIn(60_000)
        const button = screen.getByRole('button', { name: 'Claim 1,000 sats' })
        expect(button).toBeDisabled()
        expect(screen.getByText(unknown)).toBeInTheDocument()
        expect(claims).toHaveLength(0)
      }
    )

    it('lets the visitor claim again once the link stayed unclaimed long enough', async () => {
      const user = userEvent.setup()
      respondNetworkFailure('post', CLAIM_PATH)
      const { onClaimed, stillActiveIn } = renderMethods()
      await user.click(
        await screen.findByRole('button', { name: 'Claim 1,000 sats' })
      )
      await screen.findByText(/we don’t know yet/)

      stillActiveIn(91_000)

      expect(
        screen.getByText(
          'Your claim didn’t go through. Nothing was sent. Try again.'
        )
      ).toBeInTheDocument()
      respond('post', CLAIM_PATH, { status: 'PAID' })
      await user.click(screen.getByRole('button', { name: 'Claim 1,000 sats' }))
      await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', true))
    })
  })
})

describe('ClaimMethods · from another wallet', () => {
  it('offers the LNURL as a QR and as a link an installed wallet opens', async () => {
    const user = userEvent.setup()
    respond('get', '/api/remote-wallets', WALLETS)
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    renderMethods()

    await user.click(screen.getByRole('tab', { name: 'Other wallet' }))

    expect(
      screen.getByText(
        /Scan with any Lightning wallet that supports LNURL-withdraw/
      )
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open in wallet' })
    ).toHaveAttribute('href', `lightning:${LNURL}`)
    // Showing the QR claims nothing.
    await settle()
    expect(claims).toHaveLength(0)
  })
})

describe('ClaimMethods · by tapping an NFC tag', () => {
  type Listener = (event: { message?: { records: unknown[] } }) => void

  class FakeReader {
    static last: FakeReader | null = null
    static scanError: unknown = null
    listeners = new Map<string, Listener>()
    signal: AbortSignal | undefined
    constructor() {
      FakeReader.last = this
    }
    async scan(opts?: { signal?: AbortSignal }) {
      this.signal = opts?.signal
      if (FakeReader.scanError) throw FakeReader.scanError
    }
    addEventListener(type: string, listener: Listener) {
      this.listeners.set(type, listener)
    }
    removeEventListener() {}
    tap(...texts: string[]) {
      act(() => {
        this.listeners.get('reading')?.({
          message: {
            records: texts.map(text => ({
              recordType: 'text',
              data: new TextEncoder().encode(text)
            }))
          }
        })
      })
    }
  }

  function setPermission(state: string) {
    Object.defineProperty(navigator, 'permissions', {
      configurable: true,
      value: { query: async () => ({ state }) }
    })
  }

  beforeEach(() => {
    FakeReader.last = null
    FakeReader.scanError = null
    vi.stubGlobal('NDEFReader', FakeReader)
    respond('get', '/api/remote-wallets', WALLETS)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(navigator, 'permissions')
  })

  async function startScan(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('tab', { name: 'Tap NFC' }))
    await user.click(screen.getByRole('button', { name: 'Start scanning' }))
    await screen.findByText('Hold the tag to the back of your phone…')
    return FakeReader.last!
  }

  it('is not offered on a device without Web NFC', () => {
    vi.unstubAllGlobals()
    renderMethods()

    expect(screen.queryByRole('tab', { name: 'Tap NFC' })).toBeNull()
    expect(screen.getAllByRole('tab')).toHaveLength(3)
  })

  it('claims to the Lightning address written on the tag and stops listening', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()

    const reader = await startScan(user)
    // A raw Text record still carries its status byte and language code.
    reader.tap('\u0002enCarol@Example.com')

    await waitFor(() => expect(onClaimed).toHaveBeenCalledWith('PAID', false))
    expect(claims[0].body).toEqual({
      method: 'address',
      address: 'carol@example.com'
    })
    expect(screen.getByText('Found carol@example.com')).toBeInTheDocument()
    expect(reader.signal?.aborted).toBe(true)
    expect(
      screen.getByRole('button', { name: 'Start scanning' })
    ).toBeInTheDocument()
  })

  it('claims to an invoice on the tag and shows only its beginning', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    const { onClaimed } = renderMethods()
    const { bolt11 } = signedInvoice({ sats: 1000 })

    const reader = await startScan(user)
    reader.tap(bolt11)

    await waitFor(() => expect(onClaimed).toHaveBeenCalled())
    expect(claims[0].body).toEqual({ method: 'invoice', invoice: bolt11 })
    expect(
      screen.getByText(`Found ${bolt11.slice(0, 12)}…`)
    ).toBeInTheDocument()
  })

  it('says a card that pays out cannot receive, and claims nothing', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    renderMethods()

    const reader = await startScan(user)
    reader.tap('lnurlw://card.example/ln?p=1&c=2')

    expect(
      await screen.findByText(
        'That card pays out and can’t receive. Tap a tag with your Lightning address.'
      )
    ).toBeInTheDocument()
    await settle()
    expect(claims).toHaveLength(0)
  })

  it('says so when the tag holds no address or invoice', async () => {
    const user = userEvent.setup()
    const claims = respond('post', CLAIM_PATH, { status: 'PAID' })
    renderMethods()

    const reader = await startScan(user)
    reader.tap('just a sticker')

    expect(
      await screen.findByText('No Lightning address or invoice on that tag.')
    ).toBeInTheDocument()
    await settle()
    expect(claims).toHaveLength(0)
  })

  it('releases the reader when the visitor cancels the scan', async () => {
    const user = userEvent.setup()
    renderMethods()

    const reader = await startScan(user)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(reader.signal?.aborted).toBe(true)
    expect(
      screen.getByRole('button', { name: 'Start scanning' })
    ).toBeInTheDocument()
  })

  it('tells the visitor when a tag could not be read', async () => {
    const user = userEvent.setup()
    renderMethods()

    const reader = await startScan(user)
    act(() => reader.listeners.get('readingerror')?.({}))

    expect(
      screen.getByText('Couldn’t read the tag. Try again or paste an address.')
    ).toBeInTheDocument()
  })

  it.each([
    [
      'NotAllowedError',
      'denied',
      'NFC permission is blocked. Allow it in your browser settings or paste an address instead.'
    ],
    ['NotSupportedError', 'granted', 'NFC isn’t available on this device.'],
    [
      'NetworkError',
      'granted',
      'Couldn’t read the tag. Try again or paste an address.'
    ]
  ])(
    'explains why scanning could not start (%s, permission %s)',
    async (name, permission, message) => {
      const user = userEvent.setup()
      FakeReader.scanError = new DOMException('no', name)
      renderMethods()
      setPermission(permission)

      await user.click(screen.getByRole('tab', { name: 'Tap NFC' }))
      await user.click(screen.getByRole('button', { name: 'Start scanning' }))

      expect(await screen.findByText(message)).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Start scanning' })
      ).toBeInTheDocument()
    }
  )

  it('stays quiet when the scan was aborted on purpose', async () => {
    const user = userEvent.setup()
    FakeReader.scanError = new DOMException('stopped', 'AbortError')
    renderMethods()

    await user.click(screen.getByRole('tab', { name: 'Tap NFC' }))
    await user.click(screen.getByRole('button', { name: 'Start scanning' }))

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Start scanning' })
      ).toBeInTheDocument()
    )
    expect(screen.queryByText(/Couldn’t read the tag/)).toBeNull()
    expect(screen.queryByText(/NFC permission/)).toBeNull()
  })
})
