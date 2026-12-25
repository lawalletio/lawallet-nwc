import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { getPublicKey } from 'nostr-tools'
import { hexToBytes } from 'nostr-tools/utils'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure,
  settle
} from '@/tests/helpers/client-hooks'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  login: vi.fn(),
  settings: undefined as { community_name?: string } | undefined
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ login: mocks.login })
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: mocks.settings, loading: false })
}))

import { EmailLanding } from '@/components/wallet/auth/email-landing'
import {
  clearPendingActivation,
  rememberPendingActivation
} from '@/lib/client/pending-activation'

const PREVIEW = '/api/auth/email/preview'
const VERIFY = '/api/auth/email/verify'
const LINK_VERIFY = '/api/account/emails/verify'
const SECRET_HEX = 'a'.repeat(64)

const PUBKEY_OF_SECRET = getPublicKey(hexToBytes(SECRET_HEX))

/** The key of the account the last sign-in opened. */
const signedInKey = () => mocks.login.mock.lastCall![0].getPublicKey()

const RETURNING = {
  email: 'ana@example.com',
  isNew: false,
  displayName: 'Ana',
  picture: null,
  pubkey: 'b'.repeat(64)
}
const NEW_USER = {
  email: 'new@example.com',
  isNew: true,
  displayName: null,
  picture: null,
  pubkey: null
}

/** Opens the landing the way the emailed link does. */
function openLink(path: string, fragment = '') {
  window.history.replaceState(null, '', `${path}${fragment}`)
  return render(<EmailLanding />)
}

/** The success screen holds for a beat before it navigates. */
function finishRedirect() {
  act(() => {
    vi.advanceTimersByTime(1600)
  })
}

function setupUser() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  resetHarness()
  mocks.settings = { community_name: 'Sats Club' }
  mocks.login.mockResolvedValue(undefined)
  clearPendingActivation()
})

afterEach(() => {
  vi.useRealTimers()
  window.history.replaceState(null, '', '/')
})

describe('EmailLanding — opening the link', () => {
  it('treats a link without a token as expired and offers a new one', async () => {
    const previews = respond('post', PREVIEW, RETURNING)
    openLink('/wallet/auth/email')

    expect(
      await screen.findByRole('heading', { name: 'This link has expired.' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Get a new link' })
    ).toHaveAttribute('href', '/wallet/login')
    expect(previews).toHaveLength(0)
  })

  it('shows who is signing in without spending the one-time token', async () => {
    const previews = respond('post', PREVIEW, RETURNING)
    const verifies = respond('post', VERIFY, { secretHex: SECRET_HEX })
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(
      screen.getByRole('progressbar', { name: 'Checking your link…' })
    ).toBeInTheDocument()

    expect(
      await screen.findByRole('heading', { name: 'Welcome back, Ana' })
    ).toBeInTheDocument()
    expect(screen.getByText('ana@example.com')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Continue as Ana' })
    ).toBeEnabled()
    expect(
      screen.getByText('One-time link — it stops working once you continue.')
    ).toBeInTheDocument()
    expect(previews.map(r => r.body)).toEqual([{ token: 'tok-1' }])
    // A mail scanner that only opens the link must not burn it.
    expect(verifies).toHaveLength(0)
    expect(mocks.login).not.toHaveBeenCalled()
  })

  it('removes the token from the address bar as soon as it has read it', async () => {
    respond('post', PREVIEW, RETURNING)
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(window.location.hash).toBe('')
    expect(window.location.pathname).toBe('/wallet/auth/email')
    await screen.findByRole('heading', { name: 'Welcome back, Ana' })
  })

  it('shows the expired screen for an expired or already used token', async () => {
    respondError('post', PREVIEW, 401, 'Invalid or expired link')
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(
      await screen.findByRole('heading', { name: 'This link has expired.' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue/ })).toBeNull()
  })

  it.each([
    ['is rate limited', () => respondError('post', PREVIEW, 429, 'Nope')],
    ['fails on the server', () => respondError('post', PREVIEW, 500, 'Nope')],
    ['cannot be reached', () => respondNetworkFailure('post', PREVIEW)]
  ])(
    'does not call a good link expired when the preview %s',
    async (_, fail) => {
      fail()
      openLink('/wallet/auth/email', '#token=tok-1')

      await waitFor(() => expect(screen.queryByRole('progressbar')).toBeNull())
      expect(
        screen.queryByRole('heading', { name: 'This link has expired.' })
      ).toBeNull()
    }
  )

  it('checks the same link again when the user asks', async () => {
    respondError('post', PREVIEW, 429, 'Nope')
    openLink('/wallet/auth/email', '#token=tok-1')
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(
      screen.getByRole('heading', { name: 'We couldn’t check your link.' })
    ).toBeInTheDocument()

    const previews = respond('post', PREVIEW, RETURNING)
    await setupUser().click(again)

    expect(
      await screen.findByRole('heading', { name: 'Welcome back, Ana' })
    ).toBeInTheDocument()
    expect(previews.map(r => r.body)).toEqual([{ token: 'tok-1' }])
  })

  it('leads to the sign-in page when email sign-in was turned off', async () => {
    respondError('post', PREVIEW, 404, 'Email login is not enabled')
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(
      await screen.findByRole('heading', {
        name: 'Email sign-in is turned off.'
      })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute(
      'href',
      '/wallet/login'
    )
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('treats a malformed token as a dead link', async () => {
    respondError('post', PREVIEW, 400, 'Validation failed')
    openLink('/wallet/auth/email', '#token=x')

    expect(
      await screen.findByRole('heading', { name: 'This link has expired.' })
    ).toBeInTheDocument()
  })

  it('welcomes a new address to the community and says what it gets', async () => {
    respond('post', PREVIEW, NEW_USER)
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(
      await screen.findByRole('heading', { name: 'Welcome to Sats Club' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Create my wallet' })
    ).toBeEnabled()
    expect(
      screen.getAllByRole('listitem').map(item => item.textContent)
    ).toEqual([
      'Your own Lightning address',
      'A Nostr identity, ready to use',
      'Move to self-custody whenever you want'
    ])
  })

  it('signs a nameless returning account in to the community by name', async () => {
    mocks.settings = undefined
    respond('post', PREVIEW, { ...RETURNING, displayName: null })
    openLink('/wallet/auth/email', '#token=tok-1')

    expect(
      await screen.findByRole('heading', { name: 'Sign in to LaWallet' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()
    expect(screen.queryByRole('list')).toBeNull()
  })
})

describe('EmailLanding — signing in', () => {
  async function continueAs(name = 'Continue as Ana') {
    const user = setupUser()
    await user.click(await screen.findByRole('button', { name }))
    return user
  }

  it('spends the token on the tap, opens the session and lands in the wallet', async () => {
    respond('post', PREVIEW, RETURNING)
    const verifies = respond('post', VERIFY, {
      secretHex: SECRET_HEX,
      isNew: false
    })
    openLink('/wallet/auth/email', '#token=tok-1')

    await continueAs()

    expect(await screen.findByRole('status')).toHaveTextContent("You're in.")
    expect(screen.getByRole('status')).toHaveTextContent('Ana')
    expect(screen.getByText('Taking you to your wallet…')).toBeInTheDocument()
    expect(verifies.map(r => r.body)).toEqual([{ token: 'tok-1' }])
    expect(mocks.login).toHaveBeenCalledWith(expect.anything(), 'email', {
      secret: SECRET_HEX
    })
    expect(await signedInKey()).toBe(PUBKEY_OF_SECRET)

    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })

  it('takes nobody anywhere once they left the screen', async () => {
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: false })
    const { unmount } = openLink('/wallet/auth/email', '#token=tok-1')
    await continueAs()
    await screen.findByRole('status')

    unmount()
    finishRedirect()

    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('sends a brand-new signup to profile setup first', async () => {
    respond('post', PREVIEW, NEW_USER)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: true })
    openLink('/wallet/auth/email', '#token=tok-1')

    await continueAs('Create my wallet')

    expect(
      await screen.findByText("Let's set up your profile…")
    ).toBeInTheDocument()
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet/settings/profile')
  })

  it('continues on the dashboard when sign-in started in the admin', async () => {
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: true })
    openLink('/admin/auth/email', '#token=tok-1')

    await continueAs()

    expect(
      await screen.findByText('Taking you to your dashboard…')
    ).toBeInTheDocument()
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/admin')
  })

  it('honours the wallet marker of older links opened on an admin path', async () => {
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: false })
    openLink('/admin/auth/email', '#token=tok-1&ctx=wallet')

    await continueAs()

    await screen.findByText('Taking you to your wallet…')
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })

  it('resumes the address claim the link was requested for', async () => {
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: false })
    openLink('/wallet/auth/email', '#token=tok-1&claim=satoshi')

    await continueAs()

    await screen.findByText('Taking you to your dashboard…')
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith(
      '/admin/addresses/register?username=satoshi'
    )
  })

  it('ignores a claim that is not a valid username', async () => {
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: false })
    openLink('/wallet/auth/email', '#token=tok-1&claim=../admin')

    await continueAs()

    await screen.findByText('Taking you to your wallet…')
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })

  it('returns to the card being activated when there is one', async () => {
    rememberPendingActivation('token-123')
    respond('post', PREVIEW, RETURNING)
    respond('post', VERIFY, { secretHex: SECRET_HEX, isNew: false })
    openLink('/wallet/auth/email', '#token=tok-1')

    await continueAs()

    await screen.findByRole('status')
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet/activate/token-123')
  })

  it('cannot be tapped twice while signing in', async () => {
    respond('post', PREVIEW, RETURNING)
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let verifies = 0
    server.use(
      http.post(`*${VERIFY}`, async () => {
        verifies += 1
        await gate
        return HttpResponse.json({ secretHex: SECRET_HEX, isNew: false })
      })
    )
    openLink('/wallet/auth/email', '#token=tok-1')

    const user = await continueAs()

    const signingIn = await screen.findByRole('button', {
      name: 'Signing you in…'
    })
    expect(signingIn).toBeDisabled()
    await user.click(signingIn)

    release()
    await screen.findByRole('status')
    expect(verifies).toBe(1)
    expect(mocks.login).toHaveBeenCalledTimes(1)
  })

  it('shows the expired screen when the token was already used', async () => {
    respond('post', PREVIEW, RETURNING)
    respondError('post', VERIFY, 401, 'Invalid or expired link')
    openLink('/wallet/auth/email', '#token=tok-1')

    await continueAs()

    expect(
      await screen.findByRole('heading', { name: 'This link has expired.' })
    ).toBeInTheDocument()
    expect(mocks.login).not.toHaveBeenCalled()
    finishRedirect()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('shows the rate-limit message and lets the user try the same link again', async () => {
    respond('post', PREVIEW, RETURNING)
    respondError('post', VERIFY, 429, 'Too many attempts. Try again later.')
    openLink('/wallet/auth/email', '#token=tok-1')

    const user = await continueAs()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again later.'
    )
    expect(mocks.login).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()

    const verifies = respond('post', VERIFY, {
      secretHex: SECRET_HEX,
      isNew: false
    })
    await user.click(screen.getByRole('button', { name: 'Continue as Ana' }))

    await screen.findByRole('status')
    expect(verifies.map(r => r.body)).toEqual([{ token: 'tok-1' }])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('retries a failed session with the key it already holds instead of spending the token twice', async () => {
    respond('post', PREVIEW, RETURNING)
    const verifies = respond('post', VERIFY, {
      secretHex: SECRET_HEX,
      isNew: false
    })
    mocks.login.mockRejectedValueOnce(new Error('Session exchange failed'))
    openLink('/wallet/auth/email', '#token=tok-1')

    const user = await continueAs()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Session exchange failed'
    )
    expect(mocks.replace).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Continue as Ana' }))

    await screen.findByRole('status')
    expect(verifies).toHaveLength(1)
    expect(mocks.login).toHaveBeenCalledTimes(2)
    expect(mocks.login).toHaveBeenLastCalledWith(expect.anything(), 'email', {
      secret: SECRET_HEX
    })
    expect(await signedInKey()).toBe(PUBKEY_OF_SECRET)
    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/wallet')
  })
})

describe('EmailLanding — linking an email to an account', () => {
  const confirm = () => screen.findByRole('button', { name: 'Confirm email' })

  it('asks for confirmation before using the token', async () => {
    const previews = respond('post', PREVIEW, RETURNING)
    const links = respond('post', LINK_VERIFY, { linked: true })
    openLink('/admin/auth/email', '#token=link-1&ctx=link')

    expect(
      await screen.findByRole('heading', {
        name: 'Add this email to Sats Club'
      })
    ).toBeInTheDocument()
    expect(await confirm()).toBeEnabled()
    await settle()
    // There is no account to preview for a link token.
    expect(previews).toHaveLength(0)
    expect(links).toHaveLength(0)
  })

  it('links the email and returns to the account settings', async () => {
    const links = respond('post', LINK_VERIFY, { linked: true })
    openLink('/admin/auth/email', '#token=link-1&ctx=link')

    await setupUser().click(await confirm())

    expect(await screen.findByRole('status')).toHaveTextContent('Email linked')
    expect(screen.getByText('Taking you to your account…')).toBeInTheDocument()
    expect(links.map(r => r.body)).toEqual([{ token: 'link-1' }])
    expect(mocks.login).not.toHaveBeenCalled()

    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith('/admin/account?tab=login')
  })

  it('stays put after linking when the screen was left', async () => {
    respond('post', LINK_VERIFY, { linked: true })
    const { unmount } = openLink('/admin/auth/email', '#token=link-1&ctx=link')
    await setupUser().click(await confirm())
    await screen.findByRole('status')

    unmount()
    finishRedirect()

    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('carries the merge ticket to the account page when the email already has an account', async () => {
    respond('post', LINK_VERIFY, { linked: false, mergeTicket: 'tic/ket+1' })
    openLink('/admin/auth/email', '#token=link-1&ctx=link')

    await setupUser().click(await confirm())

    expect(await screen.findByRole('status')).toHaveTextContent(
      'This email has an account.'
    )
    expect(
      screen.getByText('Taking you to merge the two accounts…')
    ).toBeInTheDocument()

    finishRedirect()
    expect(mocks.replace).toHaveBeenCalledWith(
      '/admin/account?tab=login#merge=tic%2Fket%2B1'
    )
  })

  it('cannot be confirmed twice while the link is being checked', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let requests = 0
    server.use(
      http.post(`*${LINK_VERIFY}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json({ linked: true })
      })
    )
    openLink('/admin/auth/email', '#token=link-1&ctx=link')
    const user = setupUser()

    await user.click(await confirm())

    const linking = await screen.findByRole('button', { name: 'Confirming…' })
    expect(linking).toBeDisabled()
    await user.click(linking)

    release()
    await screen.findByRole('status')
    expect(requests).toBe(1)
  })

  it('shows the expired screen for a used or expired link token', async () => {
    respondError('post', LINK_VERIFY, 401, 'Invalid or expired link')
    openLink('/admin/auth/email', '#token=link-1&ctx=link')

    await setupUser().click(await confirm())

    expect(
      await screen.findByRole('heading', { name: 'This link has expired.' })
    ).toBeInTheDocument()
    finishRedirect()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('shows why the email could not be linked and keeps the confirmation available', async () => {
    respondError('post', LINK_VERIFY, 409, 'Email already linked elsewhere')
    openLink('/admin/auth/email', '#token=link-1&ctx=link')

    await setupUser().click(await confirm())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Email already linked elsewhere'
    )
    expect(await confirm()).toBeEnabled()
    finishRedirect()
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})
