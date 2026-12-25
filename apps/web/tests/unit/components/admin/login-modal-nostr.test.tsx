import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  signer: { getPublicKey: vi.fn(), close: vi.fn() },
  storedBunkerRefused: false,
  trackEvent: vi.fn(),
  isMobile: false,
  onBusy: vi.fn()
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({
    login: mocks.login,
    storedBunkerRefused: mocks.storedBunkerRefused
  })
}))
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: {}, loading: false })
}))
vi.mock('@/lib/client/nostr-signer', () => ({
  createNsecSigner: vi.fn(() => mocks.signer),
  createBrowserSigner: vi.fn(),
  createBunkerSigner: vi.fn(),
  createNostrConnectSigner: vi.fn(() => new Promise(() => {})),
  hasBrowserExtension: vi.fn(() => false)
}))
vi.mock('@/components/ui/use-mobile', () => ({
  useIsMobile: () => mocks.isMobile
}))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { toast } from 'sonner'
import { LoginStepContent } from '@/components/admin/login-modal'
import { SignerUnlockDialog } from '@/components/admin/signer-unlock-dialog'
import {
  createBunkerSigner,
  createNostrConnectSigner
} from '@/lib/client/nostr-signer'
import { AnalyticsEvent } from '@/lib/analytics/events'

const SECRET_HEX = 'a'.repeat(64)

function renderNostrStep() {
  return render(
    <LoginStepContent
      step="nostr"
      onStepChange={vi.fn()}
      bunkerBusy={false}
      onBunkerBusyChange={mocks.onBusy}
      emailContext="admin"
    />
  )
}

async function submitKey() {
  const user = userEvent.setup()
  await user.type(screen.getByPlaceholderText(/nsec/i), SECRET_HEX)
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
}

describe('admin login modal, Nostr step', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.login.mockResolvedValue(undefined)
    mocks.isMobile = false
    mocks.storedBunkerRefused = false
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('signs in with the key and does not hand it over to be stored', async () => {
    renderNostrStep()
    await submitKey()

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    // No credentials: a third argument is what the auth provider writes to
    // localStorage.
    expect(mocks.login.mock.calls[0]).toEqual([mocks.signer, 'nsec', undefined])
    expect(mocks.trackEvent).toHaveBeenCalledWith(
      AnalyticsEvent.LOGIN_STARTED,
      { method: 'nsec' }
    )
  })

  it('reports a failed sign-in and shows its message', async () => {
    mocks.login.mockRejectedValue(new Error('Not allowed'))
    renderNostrStep()
    await submitKey()

    expect(await screen.findByText('Not allowed')).toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'nsec'
    })
  })

  it('still offers to generate a new key', () => {
    renderNostrStep()
    expect(
      screen.getByRole('button', { name: /generate a new key/i })
    ).toBeInTheDocument()
  })

  it('on a phone, links the pairing URI to the signer app and signs in once it answers', async () => {
    mocks.isMobile = true
    let paired: (signer: unknown) => void = () => {}
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(resolve => {
        paired = resolve
      }) as never
    })
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))

    const link = await screen.findByRole('link', { name: /log in with amber/i })
    expect(link).toHaveAttribute('href', 'nostrconnect://pairing')

    paired(mocks.signer)
    await waitFor(() =>
      expect(mocks.login.mock.calls[0]).toEqual([
        mocks.signer,
        'bunker',
        undefined,
        expect.any(Function)
      ])
    )
    // The form tells its host only once it has drawn the connecting state, which
    // can be after the sign-in started.
    await waitFor(() => expect(mocks.onBusy).toHaveBeenCalledWith(true))
  })

  it('on a desktop, shows the QR without the signer-app link', async () => {
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(() => {}) as never
    })
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))

    expect(await screen.findByText(/nsec\.app/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /amber/i })).toBeNull()
  })

  it('says so when the pairing URI could not be copied', async () => {
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(() => {}) as never
    })
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))
    const copy = await screen.findByRole('button', { name: 'Copy URI' })

    // After `userEvent.setup()`, which installs its own clipboard.
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      configurable: true
    })
    fireEvent.click(copy)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed'))
    expect(screen.getByRole('button', { name: 'Copy URI' })).toBeInTheDocument()
  })

  it('signs in with a pasted bunker URL without handing it over to be stored', async () => {
    const bunkerUrl = `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    vi.mocked(createBunkerSigner).mockResolvedValue(mocks.signer as never)
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(screen.getByPlaceholderText(/bunker:\/\//i), bunkerUrl)
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    expect(mocks.login.mock.calls[0]).toEqual([
      mocks.signer,
      'bunker',
      undefined,
      expect.any(Function)
    ])
    expect(createBunkerSigner).toHaveBeenCalledWith(bunkerUrl, {
      timeout: 30_000,
      signal: expect.any(AbortSignal)
    })
    expect(mocks.trackEvent).toHaveBeenCalledWith(
      AnalyticsEvent.LOGIN_STARTED,
      { method: 'bunker', flow: 'paste' }
    )
  })

  it('accepts a pasted bunker URL with spaces around it and an upper-case key', async () => {
    const bunkerUrl = `bunker://${'AB'.repeat(32)}?relay=wss://relay.example`
    vi.mocked(createBunkerSigner).mockResolvedValue(mocks.signer as never)
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(screen.getByLabelText('Bunker URL'), `  ${bunkerUrl}  `)
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(mocks.login).toHaveBeenCalledTimes(1))
    expect(createBunkerSigner).toHaveBeenCalledWith(bunkerUrl, {
      timeout: 30_000,
      signal: expect.any(AbortSignal)
    })
  })

  it('reports a bunker that never connects, in both modes', async () => {
    vi.mocked(createNostrConnectSigner).mockRejectedValue(
      new Error('Connection timed out')
    )
    vi.mocked(createBunkerSigner).mockRejectedValue(new Error('Refused'))
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))

    // QR: no signer ever existed, so `login` was never reached.
    expect(await screen.findByRole('alert')).toHaveTextContent(/timed out/i)
    expect(mocks.trackEvent).toHaveBeenCalledWith(
      AnalyticsEvent.LOGIN_STARTED,
      { method: 'bunker', flow: 'qr' }
    )
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'bunker',
      flow: 'qr'
    })

    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(
      screen.getByLabelText('Bunker URL'),
      `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Refused')
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'bunker',
      flow: 'paste'
    })
    expect(mocks.login).not.toHaveBeenCalled()
  })

  it('takes the tabs and the QR/paste switch away while a bunker sign-in settles', async () => {
    let paired: (signer: unknown) => void = () => {}
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(resolve => {
        paired = resolve
      }) as never
    })
    let failLogin: (error: Error) => void = () => {}
    mocks.login.mockReturnValue(
      new Promise((_, reject) => {
        failLogin = reject
      })
    )
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))
    await screen.findByText(/nsec\.app/)
    expect(screen.getByRole('button', { name: /paste url/i })).toBeVisible()

    paired(mocks.signer)

    // Nothing left that would unmount the form or start a second sign-in.
    await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull())
    expect(screen.queryByRole('button', { name: /paste url/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /show qr/i })).toBeNull()
    expect(mocks.onBusy).toHaveBeenLastCalledWith(true)

    failLogin(new Error('Not allowed'))

    // The failure is shown, announced, and the controls come back.
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed')
    expect(await screen.findByRole('tablist')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /paste url/i })).toBeVisible()
    expect(mocks.onBusy).toHaveBeenLastCalledWith(false)
  })

  it('gives a paired signer a minute to answer the sign-in request, then lets go', async () => {
    let paired: (signer: unknown) => void = () => {}
    vi.mocked(createNostrConnectSigner).mockImplementation(({ onURI }) => {
      onURI?.('nostrconnect://pairing')
      return new Promise(resolve => {
        paired = resolve
      }) as never
    })
    // The prompt on the other device is never answered.
    mocks.login.mockReturnValue(new Promise(() => {}))
    renderNostrStep()
    await userEvent.setup().click(screen.getByRole('tab', { name: /bunker/i }))
    await screen.findByText(/nsec\.app/)

    vi.useFakeTimers()
    await act(async () => {
      paired(mocks.signer)
      await vi.advanceTimersByTimeAsync(59_000)
    })
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(1_000))

    expect(screen.getByRole('alert')).toHaveTextContent(
      /signer did not answer/i
    )
    expect(screen.getByRole('tablist')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /paste url/i })).toBeVisible()
    expect(mocks.onBusy).toHaveBeenLastCalledWith(false)
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'bunker',
      flow: 'qr'
    })
  })

  it('gives a pasted bunker the same minute', async () => {
    vi.mocked(createBunkerSigner).mockResolvedValue(mocks.signer as never)
    mocks.login.mockReturnValue(new Promise(() => {}))
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(
      screen.getByLabelText('Bunker URL'),
      `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    )

    vi.useFakeTimers()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
      await vi.advanceTimersByTimeAsync(59_000)
    })
    expect(screen.queryByRole('tablist')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(1_000))

    expect(screen.getByRole('alert')).toHaveTextContent(
      /signer did not answer/i
    )
    expect(screen.getByRole('tablist')).toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvent.LOGIN_FAILED, {
      method: 'bunker',
      flow: 'paste'
    })
    // An approval that comes after the deadline finds the signer closed.
    expect(mocks.signer.close).toHaveBeenCalledTimes(1)
    expect(mocks.login.mock.calls[0][3]).toThrow('Sign-in was cancelled')
  })

  it('refuses a bunker URL whose relay is not wss, before connecting', async () => {
    renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(
      screen.getByLabelText('Bunker URL'),
      `bunker://${'b'.repeat(64)}?relay=ws://relay.example`
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /relays must use wss/i
    )
    expect(createBunkerSigner).not.toHaveBeenCalled()
  })

  it('drops a pasted bunker connection when the form goes away before it is made', async () => {
    let connected: (signer: unknown) => void = () => {}
    vi.mocked(createBunkerSigner).mockReturnValue(
      new Promise(resolve => {
        connected = resolve
      }) as never
    )
    const { unmount } = renderNostrStep()
    const user = userEvent.setup()
    await user.click(screen.getByRole('tab', { name: /bunker/i }))
    await user.click(screen.getByRole('button', { name: /paste url/i }))
    await user.type(
      screen.getByLabelText('Bunker URL'),
      `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
    )
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    const { signal } = vi.mocked(createBunkerSigner).mock.calls[0][1]!

    // The dialog is closed while the signer is still being reached.
    unmount()
    expect(signal!.aborted).toBe(true)

    // Even if the connection lands anyway, nothing is done with it.
    await act(async () => connected(mocks.signer))
    expect(mocks.login).not.toHaveBeenCalled()
    expect(mocks.trackEvent).not.toHaveBeenCalledWith(
      AnalyticsEvent.LOGIN_FAILED,
      expect.anything()
    )
  })

  describe('left while the signer is asked to sign', () => {
    /** `login`, as far as the form can tell: it ends when `approve` runs. */
    function signing() {
      const published = vi.fn()
      let approve = () => {}
      mocks.login.mockImplementation(
        async (_signer, _method, _credentials, proceed: () => void) => {
          await new Promise<void>(resolve => {
            approve = resolve
          })
          proceed()
          published()
        }
      )
      return { published, approve: () => act(async () => approve()) }
    }

    async function pasteAndSubmit() {
      vi.mocked(createNostrConnectSigner).mockReturnValue(new Promise(() => {}))
      vi.mocked(createBunkerSigner).mockResolvedValue(mocks.signer as never)
      const user = userEvent.setup()
      await user.click(screen.getByRole('tab', { name: /bunker/i }))
      await user.click(screen.getByRole('button', { name: /paste url/i }))
      await user.type(
        screen.getByLabelText('Bunker URL'),
        `bunker://${'b'.repeat(64)}?relay=wss://relay.example`
      )
      await user.click(screen.getByRole('button', { name: 'Sign in' }))
      await waitFor(() => expect(mocks.login).toHaveBeenCalled())
    }

    async function scan() {
      vi.mocked(createNostrConnectSigner).mockImplementation(
        async ({ onURI }) => {
          onURI?.('nostrconnect://x')
          return mocks.signer as never
        }
      )
      await userEvent
        .setup()
        .click(screen.getByRole('tab', { name: /bunker/i }))
      await waitFor(() => expect(mocks.login).toHaveBeenCalled())
    }

    it.each([
      ['a pasted URL', pasteAndSubmit],
      ['the QR code', scan]
    ])(
      '%s: closes the signer and signs nobody in later',
      async (_, connect) => {
        const { published, approve } = signing()
        const { unmount } = renderNostrStep()
        await connect()
        expect(mocks.signer.close).not.toHaveBeenCalled()

        unmount()
        expect(mocks.signer.close).toHaveBeenCalledTimes(1)

        await approve()
        expect(published).not.toHaveBeenCalled()
        expect(mocks.trackEvent).not.toHaveBeenCalledWith(
          AnalyticsEvent.LOGIN_FAILED,
          expect.anything()
        )
      }
    )

    it.each([
      ['a pasted URL', pasteAndSubmit],
      ['the QR code', scan]
    ])(
      '%s: leaves the signer of a session that started open',
      async (_, connect) => {
        const { published, approve } = signing()
        const { unmount } = renderNostrStep()
        await connect()
        await approve()
        expect(published).toHaveBeenCalled()

        unmount()
        expect(mocks.signer.close).not.toHaveBeenCalled()
      }
    )
  })

  it('says why a stored bunker was not used', () => {
    mocks.storedBunkerRefused = true
    renderNostrStep()
    expect(screen.getByRole('status')).toHaveTextContent(
      /saved bunker connects to a relay without encryption/i
    )
  })

  it('names the key field and its show/hide button, and announces an error', async () => {
    mocks.login.mockRejectedValue(new Error('Not allowed'))
    renderNostrStep()

    expect(screen.getByLabelText('Private key (nsec or hex)')).toHaveAttribute(
      'type',
      'password'
    )
    const toggle = screen.getByRole('button', {
      name: 'Show or hide private key'
    })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await userEvent.setup().click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')

    await submitKey()
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed')
  })
})

describe('signer unlock dialog', () => {
  it('hands the key over to be stored, so the next action does not ask again', async () => {
    const onUnlock = vi.fn()
    render(<SignerUnlockDialog open onCancel={vi.fn()} onUnlock={onUnlock} />)
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('Private key (nsec or hex)'),
      SECRET_HEX
    )
    await user.click(screen.getByRole('button', { name: 'Unlock' }))

    await waitFor(() =>
      expect(onUnlock).toHaveBeenCalledWith(mocks.signer, 'nsec', {
        secret: SECRET_HEX
      })
    )
  })
})
