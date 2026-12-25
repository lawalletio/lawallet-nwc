import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { NostrSigner } from '@nostrify/nostrify'

const mocks = vi.hoisted(() => ({
  validateJwt: vi.fn(),
  exchangeNip98ForJwt: vi.fn(),
  closeAllNwcClients: vi.fn(),
  put: vi.fn(),
  me: vi.fn()
}))
vi.mock('@/lib/client/auth-api', () => ({
  validateJwt: mocks.validateJwt,
  exchangeNip98ForJwt: mocks.exchangeNip98ForJwt
}))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('@/lib/client/nwc/nwc-client', () => ({
  closeAllNwcClients: mocks.closeAllNwcClients
}))
// Each client is tied to one token, as the real one is.
vi.mock('@/lib/client/api-client', () => ({
  createApiClient: ({ getToken }: { getToken: () => string | null }) => ({
    get: () => mocks.me(getToken()),
    put: (_path: string, body: unknown) => mocks.put(getToken(), body)
  })
}))

import {
  AuthProvider,
  useAuth,
  type AuthContextValue
} from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'
import {
  readActivationBonus,
  rememberActivationBonus
} from '@/lib/client/activation-bonus-notice'
import { contactsActions, useContacts } from '@/lib/client/contacts-store'
import {
  currenciesActions,
  readCurrencyPrefs
} from '@/lib/client/currencies-store'
import {
  startImpersonation,
  stopImpersonation
} from '@/lib/client/dev-impersonation'
import {
  __resetCurrencyPrefsSyncForTests,
  CURRENCY_PREFS_SAVE_DEBOUNCE_MS,
  useSyncCurrencyPrefs
} from '@/lib/client/hooks/use-sync-currency-prefs'
import {
  postAuthPath,
  rememberPendingActivation
} from '@/lib/client/pending-activation'
import {
  rememberPaymentDestination,
  usePaymentDestination
} from '@/lib/client/payment-destinations'
import {
  swapRecipients,
  useSwapRecipients
} from '@/lib/client/swap-recipients-store'
import { clearSessionCaches } from '@/lib/client/cache/session-cache'

const key = (letter: string) => letter.repeat(64)
const EXP = Math.floor(Date.now() / 1000) + 86_400
/** A session token as the server mints it, for `user` seen as `letter`. */
const token = (user: string, letter: string) =>
  `h.${Buffer.from(
    JSON.stringify({
      userId: user,
      pubkey: key(letter),
      role: Role.USER,
      permissions: [],
      iat: 1,
      exp: EXP
    })
  ).toString('base64url')}.s`

const held: { ctx: AuthContextValue | null } = { ctx: null }
/** What each render showed, to catch one frame of somebody else's data. */
const frames: { who: string | null; contacts: number; banks: number }[] = []
function Probe() {
  const ctx = useAuth()
  held.ctx = ctx
  const contacts = useContacts()
  const banks = useSwapRecipients()
  const paid = usePaymentDestination('hash')
  frames.push({
    who: ctx.pubkey,
    contacts: contacts.length,
    banks: banks.length
  })
  useSyncCurrencyPrefs()
  return (
    <>
      <p data-testid="who">{ctx.pubkey ?? ctx.status}</p>
      <p data-testid="contacts">{contacts.map(c => c.name).join()}</p>
      <p data-testid="banks">{banks.map(b => b.cvu).join()}</p>
      <p data-testid="paid">{paid?.address}</p>
    </>
  )
}

const signer = {
  getPublicKey: vi.fn(),
  signEvent: vi.fn()
} as never as NostrSigner

const signIn = async (user: string, letter: string, proceed?: () => void) => {
  mocks.exchangeNip98ForJwt.mockResolvedValue({ token: token(user, letter) })
  await act(() =>
    held.ctx!.login(signer, 'email', { secret: key(letter) }, proceed)
  )
}

const seen = (id: string) => screen.getByTestId(id)

/** What an account leaves on the device by using the wallet. */
const useWallet = () =>
  act(() => {
    contactsActions.upsertRecent({
      lightningAddress: 'carol@pay.example',
      name: 'carol'
    })
    swapRecipients.remember({
      cvu: '0000003100000000000001',
      alias: null,
      bank: 'Bank',
      icon: null,
      owners: []
    })
    rememberPaymentDestination('hash', {
      address: 'carol@pay.example',
      name: null,
      avatarUrl: null,
      comment: null
    })
    rememberActivationBonus(2100)
  })

const keepsEverything = () => {
  expect(seen('contacts')).toHaveTextContent('carol')
  expect(seen('banks')).not.toBeEmptyDOMElement()
  expect(seen('paid')).toHaveTextContent('carol@pay.example')
  expect(readActivationBonus()).toBe(2100)
}
const hasNothing = () => {
  expect(seen('contacts')).toBeEmptyDOMElement()
  expect(seen('banks')).toBeEmptyDOMElement()
  expect(seen('paid')).toBeEmptyDOMElement()
  expect(readActivationBonus()).toBeNull()
}

const mount = async () => {
  const view = render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  )
  await waitFor(() => expect(seen('who')).not.toHaveTextContent('loading'))
  return view
}

/** Lets a queued currency save go out. */
const settleSaves = () =>
  act(
    () =>
      new Promise(done => setTimeout(done, CURRENCY_PREFS_SAVE_DEBOUNCE_MS * 2))
  )

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  await clearSessionCaches()
  __resetCurrencyPrefsSyncForTests()
  vi.clearAllMocks()
  mocks.validateJwt.mockImplementation(async (jwt: string) => ({
    valid: true,
    ...JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  }))
  mocks.put.mockResolvedValue({})
  mocks.me.mockImplementation(async (jwt: string | null) => ({
    userId: jwt,
    currencyPrefs: null
  }))
  frames.length = 0
})

describe('signing in on a browser another account used', () => {
  beforeEach(async () => {
    await mount()
    await signIn('user-a', 'a')
    useWallet()
    keepsEverything()
  })

  it('over its open session: starts without its data, from the first render', async () => {
    frames.length = 0
    await signIn('user-c', 'c')

    expect(seen('who')).toHaveTextContent(key('c'))
    hasNothing()
    const own = frames.filter(f => f.who === key('c'))
    expect(own.length).toBeGreaterThan(0)
    expect(own.every(f => !f.contacts && !f.banks)).toBe(true)
    expect(mocks.closeAllNwcClients).toHaveBeenCalled()
  })

  it('after it logged out: the card bonus note is gone too', async () => {
    act(() => held.ctx!.logout())
    await signIn('user-c', 'c')
    hasNothing()
  })

  it('keeps everything for the same account', async () => {
    await signIn('user-a', 'a')
    keepsEverything()
    expect(mocks.closeAllNwcClients).not.toHaveBeenCalled()
  })

  it('keeps everything for the same account under another of its keys', async () => {
    await signIn('user-a', 'b')
    expect(seen('who')).toHaveTextContent(key('b'))
    keepsEverything()
  })

  it('keeps everything when a refresh shows another key of the account', async () => {
    mocks.exchangeNip98ForJwt.mockResolvedValue({ token: token('user-a', 'b') })
    await act(() => held.ctx!.refreshSession())
    expect(seen('who')).toHaveTextContent(key('b'))
    keepsEverything()
  })

  it('starts clean when a refresh is signed by another account', async () => {
    mocks.exchangeNip98ForJwt.mockResolvedValue({ token: token('user-c', 'c') })
    await act(() => held.ctx!.refreshSession(signer))
    expect(seen('who')).toHaveTextContent(key('c'))
    hasNothing()
  })

  it('keeps everything when the other sign-in is cancelled or refused', async () => {
    await expect(
      signIn('user-c', 'c', () => {
        throw new Error('Sign-in was cancelled')
      })
    ).rejects.toThrow('cancelled')
    mocks.exchangeNip98ForJwt.mockRejectedValue(new Error('refused'))
    await expect(act(() => held.ctx!.login(signer, 'email'))).rejects.toThrow(
      'refused'
    )
    expect(seen('who')).toHaveTextContent(key('a'))
    keepsEverything()
  })

  it.each([
    ['without a saved one', null],
    ['with its own', { active: ['SAT', 'BTC', 'USD'], selected: 'USD' }]
  ])(
    'never saves its currency choice on a new account %s',
    async (_label, saved) => {
      await settleSaves()
      const c = token('user-c', 'c')
      mocks.me.mockImplementation(async (jwt: string | null) => ({
        userId: jwt,
        currencyPrefs: jwt === c ? saved : null
      }))
      // Chosen a moment before: the save has not gone out yet.
      act(() => currenciesActions.add('EUR'))
      await signIn('user-c', 'c')
      await settleSaves()

      const uploaded = mocks.put.mock.calls.filter(([jwt]) => jwt === c)
      // One with none of its own gets the defaults.
      expect(uploaded).toHaveLength(saved ? 0 : 1)
      expect(JSON.stringify(uploaded)).not.toContain('EUR')
      expect(readCurrencyPrefs().active).not.toContain('EUR')
      if (saved) expect(readCurrencyPrefs()).toEqual(saved)
    }
  )
})

it('a first sign-in keeps what the visitor had', async () => {
  await mount()
  act(() => {
    useWallet()
    currenciesActions.add('EUR')
  })
  rememberPendingActivation('card-1')
  sessionStorage.setItem('lawallet:pending-invoice', '{"id":"i"}')

  await signIn('user-c', 'c')
  await settleSaves()

  keepsEverything()
  expect(postAuthPath('/wallet')).toBe('/wallet/activate/card-1')
  expect(sessionStorage.getItem('lawallet:pending-invoice')).toBe('{"id":"i"}')
  expect(mocks.put).toHaveBeenCalledWith(token('user-c', 'c'), {
    currencyPrefs: expect.objectContaining({
      active: expect.arrayContaining(['EUR'])
    })
  })
})

it('a card opened while signed in is still there after switching account', async () => {
  await mount()
  await signIn('user-a', 'a')
  rememberPendingActivation('card-1')
  await signIn('user-c', 'c')
  expect(postAuthPath('/wallet')).toBe('/wallet/activate/card-1')
})

it('impersonating and going back starts each session without the other’s data', async () => {
  vi.stubEnv('NODE_ENV', 'development')
  const admin = await mount()
  await signIn('admin', 'a')
  useWallet()

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ token: token('user-c', 'c') }))
  )
  await act(() => startImpersonation(key('c')))
  // The caller reloads the page.
  admin.unmount()
  const impersonated = await mount()
  expect(seen('who')).toHaveTextContent(key('c'))
  hasNothing()

  useWallet()
  await act(() => stopImpersonation())
  impersonated.unmount()
  await mount()
  expect(seen('who')).toHaveTextContent(key('a'))
  hasNothing()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})
