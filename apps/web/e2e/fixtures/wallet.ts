import { randomBytes } from 'node:crypto'
import {
  test as base,
  expect,
  type APIRequestContext,
  type Page
} from '@playwright/test'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from 'nostr-tools/pure'
import { nsecEncode } from 'nostr-tools/nip19'
import { getToken } from 'nostr-tools/nip98'
import { E2E_BASE_URL } from '../env'

/**
 * Fixtures for the `/wallet` PWA specs.
 *
 * Every account here is a brand-new Nostr key, so specs never share state
 * with each other or with the seeded identities the admin specs use. Sessions
 * are minted by the real `POST /api/jwt` NIP-98 exchange (the same request
 * the wallet's login makes), then stored where the wallet keeps them.
 *
 * Nothing leaves the machine: every request to a host other than the app is
 * aborted unless a spec routes it, and relay sockets are held open unanswered.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const isExternal = (url: URL) =>
  /^(https?|wss?):$/.test(url.protocol) && !LOCAL_HOSTS.has(url.hostname)

/** BTC price table the wallet reads from Yadio; fixed so fiat is stable. */
export const RATES = { USD: 100_000, ARS: 100_000_000, EUR: 90_000 }

export const test = base.extend({
  // The wallet's service worker would answer requests `page.route` never sees.
  serviceWorkers: 'block',
  context: async ({ context }, provide) => {
    await context.route(isExternal, route => route.abort())
    await context.route('https://api.yadio.io/**', route =>
      route.fulfill({ json: { BTC: RATES, base: 'BTC' } })
    )
    await context.routeWebSocket(isExternal, () => {
      // Accepted, never answered: no relay is reachable from a spec.
    })
    // Under local load `next dev` (16.4.6, Turbopack) answers every page load
    // with a `restart` for the entry chunk list, and the page reloads forever.
    // The rest of the socket is passed through: the page hydrates from it.
    await context.routeWebSocket(/\/_next\/hmr/, ws => {
      const server = ws.connectToServer()
      server.onMessage(message => {
        if (
          typeof message === 'string' &&
          /"type":"(restart|reloadPage)"/.test(message)
        )
          return
        ws.send(message)
      })
    })
    await provide(context)
  }
})

export { expect }

export interface WalletAccount {
  /** bech32 private key, as the wallet shows and stores it. */
  nsec: string
  /** hex public key, the account's identity on the server. */
  pubkey: string
  secretKey: Uint8Array
}

export function freshAccount(): WalletAccount {
  const secretKey = generateSecretKey()
  return {
    secretKey,
    nsec: nsecEncode(secretKey),
    pubkey: getPublicKey(secretKey)
  }
}

/** A lightning-address username no other test or seed row uses. */
export function uniqueUsername(): string {
  return `e${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
}

/** Runs the wallet's own login exchange (NIP-98 → JWT) for `account`. */
export async function mintSession(
  request: APIRequestContext,
  account: WalletAccount
): Promise<string> {
  const url = `${E2E_BASE_URL}/api/jwt`
  const payload = { expiresIn: '24h' }
  const authorization = await getToken(
    url,
    'POST',
    event => finalizeEvent(event, account.secretKey),
    true,
    payload
  )
  const res = await request.post(url, {
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json'
    },
    data: JSON.stringify(payload)
  })
  expect(res.status(), await res.text()).toBe(200)
  return (await res.json()).token
}

/**
 * Signs `account` into this tab the way a returning wallet user is: a
 * server-minted JWT plus the nsec the wallet persists to rebuild its signer.
 * Stored once per tab, so a later logout or reload is not undone.
 */
export async function signIn(
  page: Page,
  account: WalletAccount = freshAccount()
): Promise<WalletAccount> {
  const token = await mintSession(page.request, account)
  await page.addInitScript(
    ([jwt, nsec]) => {
      try {
        if (sessionStorage.getItem('e2e-session-seeded')) return
        sessionStorage.setItem('e2e-session-seeded', '1')
        localStorage.setItem('lawallet-jwt', jwt)
        localStorage.setItem('lawallet-login-method', 'nsec')
        localStorage.setItem('lawallet-signer-secret', nsec)
      } catch {
        // Storage is unavailable on about:blank and foreign frames.
      }
    },
    [token, account.nsec]
  )
  return account
}

/** The JWT this tab is signed in with, or null when signed out. */
export function sessionToken(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem('lawallet-jwt'))
}

/**
 * Reads the app's own API with the tab's session, to check what the server
 * stored rather than what the screen says.
 */
export async function apiGet<T = any>(page: Page, path: string): Promise<T> {
  const token = await sessionToken(page)
  expect(token, 'the tab has no wallet session').toBeTruthy()
  const res = await page.request.get(path, {
    headers: { Authorization: `Bearer ${token}` }
  })
  expect(res.status(), `GET ${path}`).toBe(200)
  return res.json()
}

/** Claims `username` for `account` through the API a wallet claim calls. */
export async function claimAddress(
  request: APIRequestContext,
  account: WalletAccount,
  username = uniqueUsername()
): Promise<string> {
  const token = await mintSession(request, account)
  const res = await request.post('/api/wallet/addresses', {
    headers: { Authorization: `Bearer ${token}` },
    data: { username }
  })
  expect(res.status(), await res.text()).toBe(201)
  return username
}

/** A LUD-06 pay request as a remote lightning-address host would answer. */
export function lnurlPayRequest(
  callback: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    tag: 'payRequest',
    callback,
    minSendable: 1_000,
    maxSendable: 1_000_000_000,
    metadata: JSON.stringify([['text/plain', 'Satoshi Nakamoto']]),
    ...overrides
  }
}

/** BOLT11 spec vector: 250,000 sats, "1 cup coffee". */
export const INVOICE_250K_SATS =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'

/**
 * Walks the wallet's own sign-up from the landing: generate a key, tick the
 * backup acknowledgement, continue to the home screen. Returns the nsec the
 * screen showed.
 *
 * Sign-up is meant to pass through the welcome note, but the note is skipped
 * whenever its route takes over 100 ms to load (see the `test.fail` in
 * wallet-onboarding.spec.ts), so both ways of arriving home are accepted here.
 */
export async function createAccountInUi(page: Page): Promise<string> {
  await page.goto('/wallet/landing')
  await page.getByRole('link', { name: 'Create account' }).click()
  await page
    .getByRole('link', { name: 'Create a random key' })
    .click({ timeout: 90_000 })
  await expect(
    page.getByRole('heading', { name: 'Save your key.' })
  ).toBeVisible({ timeout: 90_000 })

  // Dots until asked for.
  await page.getByRole('button', { name: 'Reveal private key' }).click()
  const nsec = await page.getByText(/^nsec1[a-z0-9]{58}$/).textContent()
  const proceed = page.getByRole('button', { name: 'Continue' })
  // Nothing proceeds until the user says the key is saved.
  await expect(proceed).toBeDisabled()
  await page
    .getByRole('checkbox', { name: /I've saved my private key/ })
    .check()
  await proceed.click()

  const enter = page.getByRole('link', { name: 'Enter wallet' })
  const home = page.getByRole('navigation', { name: 'Wallet actions' })
  await expect(enter.or(home)).toBeVisible({ timeout: 90_000 })
  if (await enter.isVisible()) await enter.click()
  await expect(home).toBeVisible({ timeout: 90_000 })
  await expect(page).toHaveURL(/\/wallet$/)
  return nsec!
}

/** Signs in through the wallet's "Continue with Nostr" private-key form. */
export async function logInWithKeyInUi(page: Page, nsec: string) {
  await page.goto('/wallet/login')
  await page.getByRole('link', { name: 'Continue with Nostr' }).click()
  await page
    .getByPlaceholder('nsec or hex private key...')
    .fill(nsec, { timeout: 90_000 })
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page).toHaveURL(/\/wallet$/, { timeout: 90_000 })
}
