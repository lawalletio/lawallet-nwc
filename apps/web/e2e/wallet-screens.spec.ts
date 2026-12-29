import { randomUUID } from 'node:crypto'
import { test, expect, signIn } from './fixtures/wallet'

// The wallet screens a member reaches without a funded wallet and that no
// other spec opens: activity, the scanner, and the deep links that arrive
// with nothing behind them.

test.describe('Wallet activity without a wallet', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(120_000)

  test.beforeEach(async ({ page }) => {
    await signIn(page)
  })

  test('activity says a wallet must be connected instead of listing nothing', async ({
    page
  }) => {
    await page.goto('/wallet')
    await page.getByRole('link', { name: 'View all' }).click({
      timeout: 90_000
    })

    await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible({
      timeout: 90_000
    })
    await expect(
      page.getByText('Connect a wallet to see your transaction history.')
    ).toBeVisible()
    await expect(page.getByText('No activity yet.')).toBeHidden()
    await expect(page.getByRole('button', { name: 'Transfers' })).toBeDisabled()
  })

  test('a transaction link for a payment this account never made says so and leads back to activity', async ({
    page
  }) => {
    await page.goto(`/wallet/activity/${'ab'.repeat(32)}`)

    await expect(page.getByText('Transaction not found.')).toBeVisible({
      timeout: 90_000
    })
    await page.getByRole('button', { name: 'Back to activity' }).click()
    await expect(page).toHaveURL(/\/wallet\/activity$/, { timeout: 90_000 })
  })
})

test.describe('Wallet scanner', () => {
  test.setTimeout(120_000)

  test('with camera access refused the scanner explains it and offers the way back', async ({
    page
  }) => {
    // No camera permission is granted to the browser context.
    await signIn(page)
    await page.goto('/wallet/scan')

    await expect(
      page.getByRole('heading', { name: 'Camera unavailable' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText('Requesting camera access…')).toBeHidden()

    await page.getByRole('button', { name: 'Back to wallet' }).click()
    await expect(page).toHaveURL(/\/wallet$/, { timeout: 90_000 })
    await expect(
      page.getByRole('navigation', { name: 'Wallet actions' })
    ).toBeVisible({ timeout: 90_000 })
  })
})

test.describe('Wallet deep links with nothing behind them', () => {
  test.setTimeout(120_000)

  test('an activation link for a card that does not exist says the link is invalid, signed out', async ({
    page,
    request
  }) => {
    const tokenId = randomUUID()
    expect(
      (await request.get(`/api/activation-tokens/${tokenId}`)).status()
    ).toBe(404)

    await page.goto(`/wallet/activate/${tokenId}`)

    await expect(
      page.getByRole('heading', { name: 'Something went wrong' })
    ).toBeVisible({ timeout: 90_000 })
    await expect(
      page.getByText('This activation link is invalid.')
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
    // The visitor is not pushed into onboarding or offered a card to claim.
    await expect(page).toHaveURL(new RegExp(`/wallet/activate/${tokenId}$`))
    await expect(page.getByText(/activate your card/i)).toBeHidden()
  })

  test('an invalid activation link is not remembered as a card to return to after signing in', async ({
    page
  }) => {
    await page.goto(`/wallet/activate/${randomUUID()}`)
    await expect(
      page.getByText('This activation link is invalid.')
    ).toBeVisible({ timeout: 90_000 })

    // Signing in afterwards must open the wallet, not bounce back to the
    // dead link.
    await signIn(page)
    await page.goto('/wallet/login')
    await expect(page).toHaveURL(/\/wallet$/, { timeout: 90_000 })
  })

  test('the withdraw screen opened with no scanned voucher returns to the wallet', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/withdraw')

    await expect(page).toHaveURL(/\/wallet$/, { timeout: 90_000 })
    await expect(
      page.getByRole('navigation', { name: 'Wallet actions' })
    ).toBeVisible({ timeout: 90_000 })
  })
})
