import { getPublicKey } from 'nostr-tools/pure'
import { decode } from 'nostr-tools/nip19'
import {
  test,
  expect,
  apiGet,
  claimAddress,
  createAccountInUi,
  freshAccount,
  logInWithKeyInUi,
  sessionToken,
  signIn
} from './fixtures/wallet'

// The wallet's front door: the signed-out landing, creating an account with a
// generated Nostr key, and signing back in with one. Passkey and email login
// need an authenticator / a mail provider and are left to their own tiers.

test.describe('Wallet onboarding', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(120_000)

  test('a signed-out visitor to /wallet lands on onboarding with both ways in', async ({
    page
  }) => {
    await page.goto('/wallet')

    await expect(page).toHaveURL(/\/wallet\/landing$/, { timeout: 90_000 })
    await expect(
      page.getByRole('heading', { name: 'Your keys. Your sats.' })
    ).toBeVisible()
    await expect(
      page.getByRole('link', { name: 'Create account' })
    ).toHaveAttribute('href', '/wallet/signup')
    await expect(page.getByRole('link', { name: 'Log in' })).toHaveAttribute(
      'href',
      '/wallet/login'
    )
    expect(await sessionToken(page)).toBeNull()
  })

  test('creating an account with a generated key opens an empty wallet the server knows and a reload keeps', async ({
    page
  }) => {
    const nsec = await createAccountInUi(page)

    // A brand-new account: no address to show, no wallet to spend from.
    await expect(
      page.getByRole('link', { name: 'Claim your free Lightning address' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText('No wallet connected')).toBeVisible()

    // The session belongs to the key the screen showed, and the server
    // registered it as a new account with nothing attached yet.
    const pubkey = getPublicKey(decode(nsec).data as Uint8Array)
    const session = await page.request.get('/api/jwt', {
      headers: { Authorization: `Bearer ${await sessionToken(page)}` }
    })
    expect((await session.json()).pubkey).toBe(pubkey)
    const me = await apiGet(page, '/api/users/me')
    expect(me.userId).toBeTruthy()
    expect(me.lightningAddress).toBeNull()
    expect(me.nwcString).toBe('')

    // The session survives a reload without asking for the key again.
    await page.reload()
    await expect(
      page.getByRole('button', {
        name: `Account · ${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`
      })
    ).toBeVisible({ timeout: 90_000 })
    expect((await apiGet(page, '/api/users/me')).userId).toBe(me.userId)
  })

  test('a new account is shown the welcome note before the wallet, on an ordinary connection', async ({
    page
  }) => {
    // BUG: sign-up calls `router.replace('/wallet/welcome')`, but the (auth)
    // layout bounces every authenticated visitor to `/wallet` 100 ms after
    // login and only cancels that when it unmounts, which is when the welcome
    // route has finished loading. Any load slower than 100 ms loses the race
    // and the note ("You’re in.", the three things to know) is never shown.
    // Expected: the welcome note appears whatever the latency.
    test.fail()

    // 300 ms for the welcome route: an everyday mobile round trip.
    await page.route(/\/wallet\/welcome(\?|$)/, async route => {
      await new Promise(resolve => setTimeout(resolve, 300))
      await route.continue()
    })

    await page.goto('/wallet/create-account')
    await page
      .getByRole('checkbox', { name: /I've saved my private key/ })
      .check({ timeout: 90_000 })
    await page.getByRole('button', { name: 'Continue' }).click()

    // Wait until sign-up has settled somewhere, then look at where.
    await expect(
      page
        .getByRole('link', { name: 'Enter wallet' })
        .or(page.getByRole('navigation', { name: 'Wallet actions' }))
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByRole('heading', { name: 'You’re in.' })).toBeVisible(
      { timeout: 1_000 }
    )
  })

  test('signing in with an existing private key opens that account', async ({
    page,
    request
  }) => {
    const account = freshAccount()
    const username = await claimAddress(request, account)

    await logInWithKeyInUi(page, account.nsec)

    await expect(
      page.getByRole('link', { name: new RegExp(`${username}@`) })
    ).toBeVisible({ timeout: 90_000 })
    expect((await apiGet(page, '/api/users/me')).primaryUsername).toBe(username)
  })

  test('a malformed private key is refused with the reason and opens no session', async ({
    page
  }) => {
    await page.goto('/wallet/login/nostr')
    await page
      .getByPlaceholder('nsec or hex private key...')
      .fill('nsec1notarealkey')
    await page.getByRole('button', { name: 'Log in' }).click()

    await expect(
      page
        .getByText('Invalid private key — enter an nsec or 64-char hex key')
        .first()
    ).toBeVisible()
    await expect(page).toHaveURL(/\/wallet\/login\/nostr$/)
    expect(await sessionToken(page)).toBeNull()
  })

  test('an already signed-in visitor skips the login screen', async ({
    page,
    request
  }) => {
    const account = freshAccount()
    const username = await claimAddress(request, account)
    await signIn(page, account)

    await page.goto('/wallet/login')

    await expect(page).toHaveURL(/\/wallet$/, { timeout: 90_000 })
    await expect(
      page.getByRole('link', { name: new RegExp(`${username}@`) })
    ).toBeVisible({ timeout: 90_000 })
  })
})
