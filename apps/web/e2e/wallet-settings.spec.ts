import { test, expect, apiGet, sessionToken, signIn } from './fixtures/wallet'

// Wallet preferences. Language and payment sound are kept on the device;
// currencies and card recovery are stored on the account, so those are read
// back from the server too.

test.describe('Wallet settings', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(120_000)

  test('choosing Español turns the wallet Spanish across screens and reloads, and English turns it back', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/settings')
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible({
      timeout: 90_000
    })
    await page.getByRole('link', { name: 'Language' }).click()

    const languages = page.getByRole('radiogroup', { name: 'Language' })
    await expect(
      languages.getByRole('radio', { name: /Automatic/ })
    ).toBeChecked({ timeout: 90_000 })
    await languages.getByRole('radio', { name: 'Español' }).click()

    // The screen it was chosen on switches at once…
    const idiomas = page.getByRole('radiogroup', { name: 'Idioma' })
    await expect(idiomas.getByRole('radio', { name: 'Español' })).toBeChecked()
    await expect(page.getByRole('heading', { name: 'Idioma' })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'es')

    // …and so does the rest of the wallet.
    await page.getByRole('link', { name: 'Inicio' }).click()
    await expect(
      page.getByRole('link', { name: 'Reclama tu dirección Lightning gratis' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText('No hay billetera conectada')).toBeVisible()

    await page.reload()
    await expect(
      page.getByRole('link', { name: 'Reclama tu dirección Lightning gratis' })
    ).toBeVisible({ timeout: 90_000 })

    await page.goto('/wallet/settings/language')
    await page
      .getByRole('radiogroup', { name: 'Idioma' })
      .getByRole('radio', { name: 'English', exact: true })
      .click()
    await expect(page.getByRole('heading', { name: 'Language' })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Language' })).toBeVisible({
      timeout: 90_000
    })
  })

  test('the display currency and the active currency list are saved to the account and restored on a clean device', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet')

    // Home: pick USD as the unit the balance is shown in.
    const toggle = page.getByRole('group', { name: 'Display currency' })
    await expect(toggle.getByRole('button', { name: 'sats' })).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 90_000 }
    )
    await toggle.getByRole('button', { name: 'USD' }).click()
    await expect(toggle.getByRole('button', { name: 'USD' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    // Settings: add the euro, drop the peso.
    await page.goto('/wallet/settings/currencies')
    await expect(page.getByRole('heading', { name: 'Currency' })).toBeVisible({
      timeout: 90_000
    })
    await page.getByRole('button', { name: 'Add Euro' }).click()
    await page.getByRole('button', { name: /^Remove Argentine peso$/i }).click()
    await expect(
      page.getByRole('button', { name: 'Remove Euro' })
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: /^Add Argentine peso$/i })
    ).toBeVisible()

    // The save is debounced and queued behind the one for USD, and the first
    // PUT compiles its route under `next dev`.
    await expect
      .poll(async () => (await apiGet(page, '/api/users/me')).currencyPrefs, {
        timeout: 60_000
      })
      .toEqual({ active: ['SAT', 'USD', 'EUR'], selected: 'USD' })

    // A clean device holds the session and nothing else: what comes back can
    // only be the account's.
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (!/^lawallet-(jwt|login-method|signer-secret)$/.test(key))
          localStorage.removeItem(key)
      }
    })
    await page.goto('/wallet')
    await expect(toggle.getByRole('button', { name: 'USD' })).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 90_000 }
    )
    await expect(toggle.getByRole('button', { name: 'EUR' })).toBeVisible()
    await expect(toggle.getByRole('button', { name: 'ARS' })).toBeHidden()
  })

  test('a currency chosen on another device reaches this one and is not overwritten by it', async ({
    page
  }) => {
    // BUG: this device keeps its first `/api/users/me` answer for offline use
    // (`lawallet-api-cache`), taken while the account had no saved currencies.
    // On the next load `useSyncCurrencyPrefs` reads that stale copy before the
    // network one, takes "no saved currencies" as "never synced" and PUTs this
    // device's own list, so the choice made on the other device is erased on
    // the server and never shown here.
    // Expected: the account's saved currencies win over a device that has not
    // changed anything.
    test.fail()

    await signIn(page)
    await page.goto('/wallet')
    const toggle = page.getByRole('group', { name: 'Display currency' })
    await expect(toggle.getByRole('button', { name: 'sats' })).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 90_000 }
    )
    // This device has now kept its own copy of the account for offline use.
    await expect
      .poll(() =>
        page.evaluate(() => localStorage.getItem('lawallet-api-cache') ?? '')
      )
      .toContain('/api/users/me')

    // The same account, on another device, switches to euros.
    const theirs = { active: ['SAT', 'EUR'], selected: 'EUR' }
    const saved = await page.request.put('/api/users/me/currency-prefs', {
      headers: { Authorization: `Bearer ${await sessionToken(page)}` },
      data: { currencyPrefs: theirs }
    })
    expect(saved.status(), await saved.text()).toBe(200)

    await page.reload()
    await expect(toggle.getByRole('button', { name: 'sats' })).toBeVisible({
      timeout: 90_000
    })
    await expect(toggle.getByRole('button', { name: 'EUR' })).toHaveAttribute(
      'aria-pressed',
      'true',
      { timeout: 15_000 }
    )
    expect((await apiGet(page, '/api/users/me')).currencyPrefs).toEqual(theirs)
  })

  test('the payment sound choice survives a reload', async ({ page }) => {
    await signIn(page)
    await page.goto('/wallet/settings/payment-sound')

    const sounds = page.getByRole('radiogroup', {
      name: 'Successful payment sound'
    })
    await expect(sounds.getByRole('radio', { name: /^Off/ })).toBeChecked({
      timeout: 90_000
    })
    await sounds.getByRole('radio', { name: /^Chime/ }).click()
    await expect(sounds.getByRole('radio', { name: /^Chime/ })).toBeChecked()

    await page.reload()
    await expect(sounds.getByRole('radio', { name: /^Chime/ })).toBeChecked({
      timeout: 90_000
    })
    await expect(sounds.getByRole('radio', { name: /^Off/ })).not.toBeChecked()
  })

  test('turning card recovery off is stored on the account and survives a reload', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/settings/security')

    const recovery = page.getByRole('switch', { name: 'Recover with my cards' })
    await expect(recovery).toBeChecked({ timeout: 90_000 })
    await expect(recovery).toBeEnabled()
    await recovery.click()

    await expect(page.getByText('Card recovery turned off')).toBeVisible()
    await expect(recovery).not.toBeChecked()
    expect((await apiGet(page, '/api/users/me')).cardRecoveryEnabled).toBe(
      false
    )

    // The wallet rewrites its offline copy of the account half a second after
    // a change. A reload inside that window brings back the old answer and,
    // while that copy is under 5 s old, nothing refetches it (reported as a
    // finding); wait for the copy the way a user who is not racing would.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            JSON.parse(localStorage.getItem('lawallet-api-cache') ?? '{}')
              .entries?.['/api/users/me']?.data?.cardRecoveryEnabled
        )
      )
      .not.toBe(true)

    await page.reload()
    await expect(recovery).not.toBeChecked({ timeout: 90_000 })
    await expect(recovery).toBeEnabled()
  })

  test('the security screen shows which key and login method the session uses', async ({
    page
  }) => {
    const account = await signIn(page)
    await page.goto('/wallet/settings/security')

    await expect(page.getByText('Private key', { exact: true })).toBeVisible({
      timeout: 90_000
    })
    // The stored key can be revealed for backup, and it is this account's.
    await page.getByRole('button', { name: 'Reveal secret key' }).click()
    await page.getByRole('button', { name: 'Reveal private key' }).click()
    await expect(page.getByText(account.nsec)).toBeVisible()
  })
})

test.describe('Wallet language on a Spanish device', () => {
  test.setTimeout(120_000)
  test.use({ locale: 'es-AR' })

  test('with no explicit choice the wallet follows the device language', async ({
    page
  }) => {
    await page.goto('/wallet/landing')

    await expect(
      page.getByRole('heading', { name: 'Tus claves. Tus sats.' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByRole('link', { name: 'Crear cuenta' })).toBeVisible()
  })
})
