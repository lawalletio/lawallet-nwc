import { test, expect } from './fixtures/auth'

// Creating a link probes the wallet's NWC relay for send permission, which CI
// has no relay for, so the paid / reclaim flows are covered by the route and
// Postgres-tier tests. This spec pins the pages' wiring end to end.

test.describe('Withdraw links', () => {
  // First hit compiles the page under `next dev`; the 30 s default is too short.
  test.setTimeout(120_000)

  test('an unknown link shows the not-found landing', async ({ page }) => {
    await page.goto(`/w/${'A'.repeat(43)}`)
    await expect(
      page.getByRole('heading', { name: 'Link not found' })
    ).toBeVisible({ timeout: 90_000 })
  })

  test('dashboard lists links and validates a new one', async ({
    userPage
  }) => {
    await userPage.goto('/admin/withdraw-links')
    await expect(
      userPage.getByRole('heading', { name: 'Your withdraw links' })
    ).toBeVisible({ timeout: 90_000 })

    await userPage.getByRole('button', { name: 'New link' }).click()
    const dialog = userPage.getByRole('dialog')
    await expect(dialog.getByText('New withdraw link')).toBeVisible()

    const create = dialog.getByRole('button', { name: 'Create link' })
    await expect(create).toBeDisabled()
    await dialog.getByLabel('Amount').fill('21')
    await expect(create).toBeEnabled()

    // A custom expiry under the 5-minute floor is refused before submit.
    await dialog.getByRole('radio', { name: 'Custom' }).click()
    await dialog
      .locator('input[type="datetime-local"]')
      .fill('2000-01-01T00:00')
    await expect(dialog.getByText('at least 5 minutes from now')).toBeVisible()
    await expect(create).toBeDisabled()
  })
})
