import { test, expect, apiGet, signIn, uniqueUsername } from './fixtures/wallet'

// Claiming a lightning address from the wallet. Paid registration is off in
// the seeded instance, so the free path is the one a new member walks; the
// paid path (402 → invoice → preimage) needs a payment and stays with the
// integration suites.

test.describe('Wallet lightning address claim', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(120_000)

  test('a username someone else holds is refused as taken and nothing is claimed', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/claim-username')

    // `alice` is a seeded address owned by another account.
    await page.getByLabel('Username').fill('alice')

    await expect(page.getByText('That username is taken.')).toBeVisible({
      timeout: 90_000
    })
    await expect(page.getByLabel('Username')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    await expect(
      page.getByRole('button', { name: 'Claim address' })
    ).toBeDisabled()
    expect((await apiGet(page, '/api/users/me')).lightningAddress).toBeNull()
  })

  test('a username with characters outside a-z0-9 is refused with the rule', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/claim-username')

    // Typed uppercase is folded to lowercase; the punctuation is what fails.
    await page.getByLabel('Username').fill('Sat_oshi')

    await expect(page.getByLabel('Username')).toHaveValue('sat_oshi')
    await expect(
      page.getByText('Lowercase letters and numbers only.')
    ).toBeVisible({ timeout: 90_000 })
    await expect(
      page.getByRole('button', { name: 'Claim address' })
    ).toBeDisabled()
  })

  test('a prefilled username over 16 characters is refused with the limit', async ({
    page
  }) => {
    await signIn(page)
    // The public landing hands a requested name over in the query string.
    await page.goto('/wallet/claim-username?username=averyveryverylongname')

    await expect(page.getByText('Max 16 characters.')).toBeVisible({
      timeout: 90_000
    })
    await expect(
      page.getByRole('button', { name: 'Claim address' })
    ).toBeDisabled()
  })

  test('a free username is claimed from home, becomes the primary address and survives a reload', async ({
    page
  }) => {
    const username = uniqueUsername()
    await signIn(page)
    await page.goto('/wallet')

    await page
      .getByRole('link', { name: 'Claim your free Lightning address' })
      .click()
    await expect(
      page.getByRole('heading', { name: 'Claim your Lightning address.' })
    ).toBeVisible({ timeout: 90_000 })

    await page.getByLabel('Username').fill(username)
    await expect(page.getByText('Available', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Claim address' }).click()

    await expect(
      page.getByRole('heading', { name: 'Address claimed.' })
    ).toBeVisible()
    await expect(page.getByText(new RegExp(`^${username}@`))).toBeVisible()
    await page.getByRole('button', { name: 'Go to wallet' }).click()

    // Home swaps the claim prompt for the address.
    const addressPill = page.getByRole('link', {
      name: new RegExp(`Lightning address\\s*${username}@`)
    })
    await expect(addressPill).toBeVisible({ timeout: 90_000 })
    await expect(
      page.getByRole('link', { name: 'Claim your free Lightning address' })
    ).toBeHidden()

    // The server stored it as this account's primary address, and the public
    // availability check now reports the name as gone.
    const me = await apiGet(page, '/api/users/me')
    expect(me.primaryUsername).toBe(username)
    expect(me.lightningAddress).toMatch(new RegExp(`^${username}@`))
    const addresses = await apiGet(page, '/api/wallet/addresses')
    expect(addresses).toHaveLength(1)
    expect(addresses[0]).toMatchObject({ username, isPrimary: true })
    const check = await page.request.get(
      `/api/lightning-addresses/check?username=${username}`
    )
    expect(await check.json()).toMatchObject({ available: false })

    await page.reload()
    await expect(addressPill).toBeVisible({ timeout: 90_000 })
  })
})
