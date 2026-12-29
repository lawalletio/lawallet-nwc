import {
  test,
  expect,
  apiGet,
  claimAddress,
  createAccountInUi,
  freshAccount,
  logInWithKeyInUi,
  lnurlPayRequest,
  sessionToken,
  signIn
} from './fixtures/wallet'

// Leaving the wallet: the session and the key are wiped from the device, the
// signed-in routes close, and whoever uses the browser next starts clean.

const SESSION_KEYS = [
  'lawallet-jwt',
  'lawallet-login-method',
  'lawallet-signer-secret'
]

const readSessionKeys = (keys: string[]) =>
  keys.map(key => localStorage.getItem(key))

test.describe('Wallet sign-out', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(180_000)

  test('logging out from the account menu wipes the session and closes every signed-in route', async ({
    page,
    request
  }) => {
    const account = freshAccount()
    const username = await claimAddress(request, account)
    await signIn(page, account)
    await page.goto('/wallet')
    await expect(
      page.getByRole('link', { name: new RegExp(`${username}@`) })
    ).toBeVisible({ timeout: 90_000 })

    await page.getByRole('button', { name: /^Account/ }).click()
    await page.getByRole('menuitem', { name: 'Log out' }).click()

    await expect(page).toHaveURL(/\/wallet\/landing$/, { timeout: 90_000 })
    await expect(
      page.getByRole('heading', { name: 'Your keys. Your sats.' })
    ).toBeVisible()
    expect(await page.evaluate(readSessionKeys, SESSION_KEYS)).toEqual([
      null,
      null,
      null
    ])

    for (const route of [
      '/wallet',
      '/wallet/settings',
      '/wallet/receive',
      '/wallet/send',
      '/wallet/activity'
    ]) {
      await page.goto(route)
      await expect(page, `${route} must not open signed out`).toHaveURL(
        /\/wallet\/landing$/,
        { timeout: 90_000 }
      )
      await expect(page.getByText(new RegExp(`${username}@`))).toBeHidden()
    }
  })

  test('Remove wallet asks first: declining keeps the session, accepting ends it', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/settings')
    const remove = page.getByRole('button', { name: 'Remove wallet' })
    await expect(remove).toBeVisible({ timeout: 90_000 })

    page.once('dialog', dialog => dialog.dismiss())
    await remove.click()
    await expect(page).toHaveURL(/\/wallet\/settings$/)
    expect(await sessionToken(page)).toBeTruthy()

    let question = ''
    page.once('dialog', dialog => {
      question = dialog.message()
      void dialog.accept()
    })
    await remove.click()
    await expect(page).toHaveURL(/\/wallet\/landing$/, { timeout: 90_000 })
    expect(question).toContain('Remove this wallet from the device?')
    expect(await page.evaluate(readSessionKeys, SESSION_KEYS)).toEqual([
      null,
      null,
      null
    ])
  })

  test('the next account in the same browser gets none of the previous account’s address, currencies or recipients, and the first account gets its own back', async ({
    page,
    request
  }) => {
    await page.route('https://pay.example/.well-known/lnurlp/satoshi', route =>
      route.fulfill({ json: lnurlPayRequest('https://pay.example/lnurlp/cb') })
    )
    const first = freshAccount()
    const username = await claimAddress(request, first)
    await signIn(page, first)

    // The first account leaves traces of every kind: a currency saved to the
    // account, a recipient remembered on the device.
    await page.goto('/wallet/settings/currencies')
    await page.getByRole('button', { name: 'Add Euro' }).click({
      timeout: 90_000
    })
    await expect
      .poll(
        async () => (await apiGet(page, '/api/users/me')).currencyPrefs?.active
      )
      .toContain('EUR')
    const firstUserId = (await apiGet(page, '/api/users/me')).userId

    await page.goto('/wallet/send')
    await page
      .getByRole('combobox', { name: 'To' })
      .fill('satoshi@pay.example', { timeout: 90_000 })
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/wallet\/send\/amount$/, {
      timeout: 90_000
    })
    await page.goto('/wallet/send')
    const remembered = page.getByRole('option', {
      name: /satoshi@pay\.example/
    })
    await expect(remembered).toBeVisible({ timeout: 90_000 })

    await page.goto('/wallet')
    await page.getByRole('button', { name: /^Account/ }).click({
      timeout: 90_000
    })
    await page.getByRole('menuitem', { name: 'Log out' }).click()
    await expect(page).toHaveURL(/\/wallet\/landing$/, { timeout: 90_000 })

    // Someone else creates their account in the same tab.
    const secondNsec = await createAccountInUi(page)
    const toggle = page.getByRole('group', { name: 'Display currency' })
    await expect(
      page.getByRole('link', { name: 'Claim your free Lightning address' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText(new RegExp(`${username}@`))).toBeHidden()
    await expect(toggle.getByRole('button', { name: 'ARS' })).toBeVisible()
    await expect(toggle.getByRole('button', { name: 'EUR' })).toBeHidden()

    // Nothing of the first account is left on the device…
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }])
    )
    expect(stored).not.toContain(username)
    expect(stored).not.toContain(first.nsec)
    expect(stored).not.toContain('pay.example')

    // …and nothing of it was written onto the new account.
    await expect
      .poll(async () => (await apiGet(page, '/api/users/me')).currencyPrefs)
      .toEqual({ active: ['SAT', 'USD', 'ARS'], selected: 'SAT' })
    const second = await apiGet(page, '/api/users/me')
    expect(second.userId).not.toBe(firstUserId)
    expect(second.lightningAddress).toBeNull()

    await page.goto('/wallet/send')
    await expect(page.getByRole('combobox', { name: 'To' })).toBeVisible({
      timeout: 90_000
    })
    await expect(remembered).toBeHidden()

    // The first account signs back in and finds its own data, from the server.
    await page.goto('/wallet')
    await page.getByRole('button', { name: /^Account/ }).click({
      timeout: 90_000
    })
    await page.getByRole('menuitem', { name: 'Log out' }).click()
    await expect(page).toHaveURL(/\/wallet\/landing$/, { timeout: 90_000 })
    await logInWithKeyInUi(page, first.nsec)

    await expect(
      page.getByRole('link', { name: new RegExp(`${username}@`) })
    ).toBeVisible({ timeout: 90_000 })
    await expect(toggle.getByRole('button', { name: 'EUR' })).toBeVisible()
    expect(
      await page.evaluate(() => JSON.stringify({ ...localStorage }))
    ).not.toContain(secondNsec)
    expect((await apiGet(page, '/api/users/me')).userId).toBe(firstUserId)
  })
})
