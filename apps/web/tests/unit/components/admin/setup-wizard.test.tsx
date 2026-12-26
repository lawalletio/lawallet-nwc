import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { NostrSigner } from '@nostrify/nostrify'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  respond,
  respondError,
  respondNetworkFailure,
  settle,
  type SeenRequest
} from '@/tests/helpers/client-hooks'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('@/components/admin/auth-context', () => ({ useAuth: vi.fn() }))
vi.mock('@/lib/client/nostr-profile', () => ({ useNostrProfile: vi.fn() }))
// Signing is the signer's job: the wizard's requests go out for real (MSW
// plays the server) with this in place of the signed NIP-98 event.
vi.mock('@/lib/nip98-client', () => ({
  createNip98Token: vi.fn(async () => 'Nostr signed-event')
}))
vi.mock('sonner', () => ({ toast }))

import { SetupWizard } from '@/components/admin/setup-wizard'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useAuth, type AuthContextValue } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { truncateNpub } from '@/lib/client/format'
import { Role } from '@/lib/auth/permissions'
import {
  sessionOf,
  SESSION_JWT,
  SESSION_PUBKEY
} from '@/tests/helpers/admin-session'

const SIGNER = { getPublicKey: vi.fn(), signEvent: vi.fn() } as NostrSigner
const ASSIGN = '/api/admin/assign'
const COMMUNITIES = 'https://veintiuno.lat/api/communities'
const SETTINGS = '/api/settings'
const IMPORT = '/api/card-designs/import'
const DONE = 'Setup complete. You are now the root administrator.'

const LA_CRYPTA = {
  id: 'c1',
  title: 'La Crypta',
  domain: 'lacrypta.ar',
  city: 'Buenos Aires',
  country: 'Argentina',
  avatarImage: 'https://cdn.example.com/avatar.png',
  backgroundImage: 'https://cdn.example.com/cover.png',
  linkTwitter: 'https://x.com/lacryptaok/',
  link: 'https://lacrypta.ar/',
  linkEmail: ' hola@lacrypta.ar ',
  npub: ' npub1lacrypta '
}

// happy-dom never loads images, and the wizard waits for the logo before
// showing the domain step.
class LoadedImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  addEventListener() {}
  removeEventListener() {}
  set src(_value: string) {
    queueMicrotask(() => this.onload?.())
  }
}

/**
 * The public community directory. It lives on another origin: the browser
 * preflights the request and only hands the answer to the page when the
 * directory allows cross-origin reads, hence `http.all` and the header.
 */
function directory(listing: unknown, status = 200) {
  server.use(
    http.all(COMMUNITIES, () =>
      HttpResponse.json(listing as never, {
        status,
        headers: { 'Access-Control-Allow-Origin': '*' }
      })
    )
  )
}

let rootChecks: SeenRequest[]
let rootClaims: SeenRequest[]
let settingsSaves: SeenRequest[]
let designImports: SeenRequest[]

function mount(
  session: Partial<AuthContextValue> = {},
  profile: { name?: string; displayName?: string; nip05?: string } | null = null
) {
  const auth = sessionOf(Role.USER, { signer: SIGNER, ...session })
  vi.mocked(useAuth).mockReturnValue(auth)
  vi.mocked(useNostrProfile).mockReturnValue({
    profile,
    loading: false
  } as ReturnType<typeof useNostrProfile>)
  const view = render(<SetupWizard />)
  return { auth, ...view }
}

function progress() {
  return screen.queryByRole('list', { name: 'Setup progress' })
}

function currentStep() {
  return within(progress()!)
    .getAllByRole('listitem')
    .find(item => item.getAttribute('aria-current') === 'step')
}

/**
 * The wizard sleeps through a short loading screen between the claim and the
 * domain form; the clock is faked (and keeps running on its own, so requests
 * and user input behave normally) only so that this can skip it.
 */
function newUser() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
}

async function skipLoadingScreen() {
  await screen.findByRole('progressbar', { name: 'Loading setup' })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(700)
  })
  return screen.findByRole('textbox', { name: 'Domain' })
}

/** Mounts the wizard and confirms the root claim, landing on the domain form. */
async function reachDomainStep(
  user: ReturnType<typeof userEvent.setup>,
  session: Partial<AuthContextValue> = {}
) {
  const mounted = mount(session)
  await user.click(await screen.findByRole('button', { name: 'Confirm' }))
  const domain = await skipLoadingScreen()
  return { ...mounted, domain }
}

async function submitDomain(
  user: ReturnType<typeof userEvent.setup>,
  value: string
) {
  const { domain, ...rest } = await reachDomainStep(user)
  await user.type(domain, value)
  await user.click(screen.getByRole('button', { name: 'Next' }))
  return rest
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout'],
    shouldAdvanceTime: true
  })
  toast.success.mockReset()
  toast.error.mockReset()
  vi.stubGlobal('Image', LoadedImage)
  rootChecks = respond('get', ASSIGN, {
    isRoot: false,
    hasRoot: false,
    canAssignRoot: true
  })
  rootClaims = respond('post', ASSIGN, {
    message: 'Root role assigned successfully',
    pubkey: SESSION_PUBKEY
  })
  directory([])
  settingsSaves = respond('post', SETTINGS, {})
  designImports = respond('post', IMPORT, {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('SetupWizard: when it appears', () => {
  it('asks the first account on a fresh instance to confirm before making it root', async () => {
    mount(
      {},
      { displayName: 'Alice', name: 'alice', nip05: 'alice@example.com' }
    )

    expect(await screen.findByText('Set up as root admin')).toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('alice@example.com')).toBeInTheDocument()
    expect(currentStep()).toHaveTextContent('Account')
    // The check is signed with the Nostr key, and nothing is claimed yet.
    expect(rootChecks[0].authorization).toBe('Nostr signed-event')
    expect(rootClaims).toHaveLength(0)
  })

  it('names an account without a Nostr profile by its shortened npub', async () => {
    mount()

    expect(
      await screen.findByText(truncateNpub(SESSION_PUBKEY))
    ).toBeInTheDocument()
  })

  it.each([
    [
      'a root admin already exists',
      () =>
        respond('get', ASSIGN, {
          isRoot: false,
          hasRoot: true,
          canAssignRoot: false
        })
    ],
    [
      'the root check is refused',
      () => respondError('get', ASSIGN, 401, 'Invalid NIP-98 event')
    ],
    [
      'the root check cannot be reached',
      () => respondNetworkFailure('get', ASSIGN)
    ]
  ])('stays out of the way when %s', async (_label, arrange) => {
    arrange()
    mount()
    await settle(80)

    expect(progress()).toBeNull()
    expect(rootClaims).toHaveLength(0)
  })

  it('does not even ask for an account that is already admin', async () => {
    mount({ role: Role.ADMIN })
    await settle()

    expect(progress()).toBeNull()
    expect(rootChecks).toHaveLength(0)
  })

  it.each([
    ['the session is still loading', { status: 'loading' as const }],
    ['the session has no signer to prove the key with', { signer: null }]
  ])('waits while %s', async (_label, session) => {
    mount(session)
    await settle()

    expect(progress()).toBeNull()
    expect(rootChecks).toHaveLength(0)
  })
})

describe('SetupWizard: over the admin shell', () => {
  it('stays clickable when the shell has a modal dialog open', async () => {
    respond('get', ASSIGN, { hasRoot: false, canAssignRoot: true })
    const auth = sessionOf(Role.USER, { signer: SIGNER })
    vi.mocked(useAuth).mockReturnValue(auth)
    vi.mocked(useNostrProfile).mockReturnValue({
      profile: null,
      loading: false
    } as ReturnType<typeof useNostrProfile>)
    render(
      <SetupWizard>
        <Dialog open>
          <DialogContent>
            <DialogTitle>What’s new</DialogTitle>
          </DialogContent>
        </Dialog>
      </SetupWizard>
    )
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // user-event refuses to click through `pointer-events: none`.
    await userEvent.click(await screen.findByRole('button', { name: 'Switch' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(auth.logout).toHaveBeenCalled()
  })
})

describe('SetupWizard: claiming the root role', () => {
  it('claims root once, refreshes the session for an admin token and moves on to the domain', async () => {
    const user = newUser()
    const { auth } = await reachDomainStep(user)

    expect(rootClaims).toHaveLength(1)
    expect(rootClaims[0].authorization).toBe('Nostr signed-event')
    expect(auth.refreshSession).toHaveBeenCalledWith(SIGNER)
    expect(auth.login).not.toHaveBeenCalled()
    expect(currentStep()).toHaveTextContent('Domain')
    // Only the step behind is announced as done.
    expect(within(progress()!).getAllByText('(done)')).toHaveLength(1)
    expect(currentStep()).not.toHaveTextContent('done')
    expect(
      screen.getByRole('heading', { name: 'Where your addresses live.' })
    ).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('cannot be confirmed twice, or switched away from, while the claim is in flight', async () => {
    const user = newUser()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let claims = 0
    server.use(
      http.post(`*${ASSIGN}`, async () => {
        claims += 1
        await gate
        return HttpResponse.json({ message: 'ok', pubkey: SESSION_PUBKEY })
      })
    )
    mount()

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))
    const busy = await screen.findByRole('button', { name: 'Claiming…' })
    expect(busy).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Switch' })).toBeDisabled()
    await user.click(busy)
    release()

    await skipLoadingScreen()
    expect(claims).toBe(1)
  })

  it("keeps the admin on the step with the server's message when the claim is refused", async () => {
    const user = newUser()
    respondError(
      'post',
      ASSIGN,
      403,
      'Only the existing root user can reassign the root role'
    )
    const { auth } = mount()

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Only the existing root user can reassign the root role'
      )
    )
    expect(screen.getByText('Set up as root admin')).toBeInTheDocument()
    expect(currentStep()).toHaveTextContent('Account')
    expect(auth.refreshSession).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Switch' })).toBeEnabled()
  })

  it('reports a refusal that carries no message of its own', async () => {
    const user = newUser()
    server.use(
      http.post(
        `*${ASSIGN}`,
        () => new HttpResponse('upstream down', { status: 502 })
      )
    )
    mount()

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to claim root role')
    )
    expect(screen.getByText('Set up as root admin')).toBeInTheDocument()
  })

  it('stays on the step when the admin token cannot be minted, and a retry goes through', async () => {
    const user = newUser()
    const refreshSession = vi
      .fn<AuthContextValue['refreshSession']>()
      .mockRejectedValueOnce(new Error('Authentication failed (500)'))
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true)
    mount({ refreshSession })

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Authentication failed (500)')
    )
    expect(screen.getByText('Set up as root admin')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Session ended. Sign in again to continue.'
      )
    )

    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    expect(await skipLoadingScreen()).toBeInTheDocument()
    expect(refreshSession).toHaveBeenCalledTimes(3)
  })

  it('signs out to try another account instead of claiming', async () => {
    const user = newUser()
    const { auth, rerender } = mount()

    await user.click(await screen.findByRole('button', { name: 'Switch' }))

    expect(auth.logout).toHaveBeenCalledOnce()
    expect(rootClaims).toHaveLength(0)

    // Signed out: the wizard gets out of the way of the login screen.
    vi.mocked(useAuth).mockReturnValue(
      sessionOf(null, { status: 'unauthenticated', signer: null })
    )
    rerender(<SetupWizard />)

    await waitFor(() => expect(progress()).toBeNull())
  })
})

describe('SetupWizard: domain step', () => {
  it('needs a domain before it can continue', async () => {
    const user = newUser()
    await reachDomainStep(user)

    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it.each([
    'https://example.com',
    'example.com/wallet',
    'example',
    '-example.com',
    '192.168.1.10',
    'exa mple.com'
  ])('refuses %s as a domain and says why', async value => {
    const user = newUser()
    const { domain } = await reachDomainStep(user)

    await user.type(domain, value)

    expect(screen.getByText(/Enter a valid domain/)).toBeInTheDocument()
    expect(domain).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(settingsSaves).toHaveLength(0)
  })

  it('accepts a hostname, lowercasing it as it is typed', async () => {
    const user = newUser()
    const { domain } = await reachDomainStep(user)

    await user.type(domain, 'Pay.Example.COM')

    expect(domain).toHaveValue('pay.example.com')
    expect(screen.queryByText(/Enter a valid domain/)).toBeNull()
    expect(domain).not.toHaveAttribute('aria-invalid')
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  it('offers the current origin as the endpoint under Advanced', async () => {
    const user = newUser()
    await reachDomainStep(user)
    expect(screen.queryByLabelText('Endpoint URL')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Advanced' }))

    expect(screen.getByLabelText('Endpoint URL')).toHaveValue(
      window.location.origin
    )
  })
})

describe('SetupWizard: finishing without a known community', () => {
  it('saves the domain as admin and closes with a confirmation', async () => {
    const user = newUser()
    await submitDomain(user, 'Example.com')

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(settingsSaves).toHaveLength(1)
    expect(settingsSaves[0].body).toEqual({
      domain: 'example.com',
      endpoint: ''
    })
    expect(settingsSaves[0].authorization).toBe(`Bearer ${SESSION_JWT}`)
    expect(designImports).toHaveLength(0)
    expect(progress()).toBeNull()
    // The root role was claimed exactly once along the whole flow.
    expect(rootClaims).toHaveLength(1)
  })

  it('saves a custom endpoint without its trailing slash, lowercased', async () => {
    const user = newUser()
    const { domain } = await reachDomainStep(user)
    await user.type(domain, 'example.com')
    await user.click(screen.getByRole('button', { name: 'Advanced' }))
    const endpoint = screen.getByLabelText('Endpoint URL')
    await user.clear(endpoint)
    await user.type(endpoint, ' https://Admin.Example.com// ')

    await user.click(screen.getByRole('button', { name: 'Next' }))

    await waitFor(() => expect(settingsSaves).toHaveLength(1))
    expect(settingsSaves[0].body).toEqual({
      domain: 'example.com',
      endpoint: 'https://admin.example.com'
    })
  })

  it.each([
    [
      'the community directory is unreachable',
      () => server.use(http.all(COMMUNITIES, () => HttpResponse.error()))
    ],
    [
      'the community directory answers with an error',
      () => directory(null, 500)
    ],
    ['the directory lists only other domains', () => directory([LA_CRYPTA])]
  ])('still finishes with just the domain when %s', async (_label, arrange) => {
    const user = newUser()
    arrange()
    await submitDomain(user, 'example.com')

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(settingsSaves[0].body).toEqual({
      domain: 'example.com',
      endpoint: ''
    })
    expect(designImports).toHaveLength(0)
  })

  it("keeps the admin in the wizard with the server's message when saving fails, and lets them retry", async () => {
    const user = newUser()
    const refused = respondError(
      'post',
      SETTINGS,
      400,
      'Domain is already in use'
    )
    await submitDomain(user, 'example.com')

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Domain is already in use')
    )
    expect(refused).toHaveLength(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(currentStep()).toHaveTextContent('Community')
    expect(screen.getByText('example.com')).toBeInTheDocument()

    const retried = respond('post', SETTINGS, {})
    await user.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(retried[0].body).toEqual({ domain: 'example.com', endpoint: '' })
    expect(progress()).toBeNull()
  })
})

describe('SetupWizard: finishing as a known community', () => {
  it.each(['lacrypta.ar', 'www.lacrypta.ar'])(
    'asks whether the community listed under %s is theirs',
    async listedAs => {
      const user = newUser()
      directory([{ ...LA_CRYPTA, domain: listedAs }])
      await submitDomain(user, 'lacrypta.ar')

      expect(
        await screen.findByText('Is this your community?')
      ).toBeInTheDocument()
      expect(screen.getByText('La Crypta')).toBeInTheDocument()
      expect(screen.getByText('Buenos Aires, Argentina')).toBeInTheDocument()
      expect(currentStep()).toHaveTextContent('Community')
      // Nothing is saved until they confirm.
      expect(settingsSaves).toHaveLength(0)
    }
  )

  it("saves the community's branding with the domain, then imports its card designs", async () => {
    const user = newUser()
    directory([LA_CRYPTA])
    let savedBeforeImport = false
    designImports = respond('post', IMPORT, () => {
      savedBeforeImport = settingsSaves.length === 1
      return {}
    })
    await submitDomain(user, 'lacrypta.ar')

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(settingsSaves).toHaveLength(1)
    expect(settingsSaves[0].body).toEqual({
      domain: 'lacrypta.ar',
      endpoint: '',
      is_community: 'true',
      community_id: 'c1',
      community_name: 'La Crypta',
      logotype_url: LA_CRYPTA.avatarImage,
      isotypo_url: LA_CRYPTA.avatarImage,
      hero_image_url: LA_CRYPTA.backgroundImage,
      social_twitter: 'lacryptaok',
      social_website: 'lacrypta.ar',
      social_email: 'hola@lacrypta.ar',
      social_nostr: 'npub1lacrypta'
    })
    expect(designImports).toHaveLength(1)
    expect(designImports[0].authorization).toBe(`Bearer ${SESSION_JWT}`)
    expect(savedBeforeImport).toBe(true)
    expect(progress()).toBeNull()
  })

  it('saves only what a sparse community listing carries', async () => {
    const user = newUser()
    directory([{ id: 'c2', title: 'Bare', domain: 'bare.example' }])
    await submitDomain(user, 'bare.example')

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(settingsSaves).toHaveLength(1))
    expect(settingsSaves[0].body).toEqual({
      domain: 'bare.example',
      endpoint: '',
      is_community: 'true',
      community_id: 'c2',
      community_name: 'Bare'
    })
  })

  it('cannot be confirmed twice, or backed out of, while the setup is being saved', async () => {
    const user = newUser()
    directory([LA_CRYPTA])
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let saves = 0
    server.use(
      http.post(`*${SETTINGS}`, async () => {
        saves += 1
        await gate
        return HttpResponse.json({})
      })
    )
    await submitDomain(user, 'lacrypta.ar')

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))
    const busy = await screen.findByRole('button', { name: 'Setting up…' })
    expect(busy).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    await user.click(busy)
    release()

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(saves).toBe(1)
  })

  it('goes back to the domain, keeping what was typed and saving nothing', async () => {
    const user = newUser()
    directory([LA_CRYPTA])
    await submitDomain(user, 'lacrypta.ar')

    await user.click(await screen.findByRole('button', { name: 'Back' }))

    expect(screen.getByRole('textbox', { name: 'Domain' })).toHaveValue(
      'lacrypta.ar'
    )
    expect(currentStep()).toHaveTextContent('Domain')
    await settle()
    expect(settingsSaves).toHaveLength(0)
    expect(designImports).toHaveLength(0)
  })

  it('finishes even when the card designs cannot be imported', async () => {
    const user = newUser()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    directory([LA_CRYPTA])
    const failedImport = respondError('post', IMPORT, 502, 'Directory is down')
    await submitDomain(user, 'lacrypta.ar')

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(DONE))
    expect(failedImport).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(progress()).toBeNull()
  })

  it("keeps the community on screen with the server's message when saving fails", async () => {
    const user = newUser()
    directory([LA_CRYPTA])
    respondError('post', SETTINGS, 503, 'Database unavailable')
    await submitDomain(user, 'lacrypta.ar')

    await user.click(await screen.findByRole('button', { name: 'Confirm' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Database unavailable')
    )
    expect(screen.getByText('La Crypta')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()
    expect(designImports).toHaveLength(0)
    expect(toast.success).not.toHaveBeenCalled()
  })
})
