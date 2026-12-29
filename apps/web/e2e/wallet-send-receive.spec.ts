import type { Page } from '@playwright/test'
import {
  test,
  expect,
  claimAddress,
  freshAccount,
  INVOICE_250K_SATS,
  lnurlPayRequest,
  signIn
} from './fixtures/wallet'

// Receive and send, up to the point where a Lightning wallet has to act.
// No account here has an NWC connection: paying an invoice and minting one
// need a live wallet behind a relay, which a spec cannot provide. The remote
// lightning-address host (`pay.example`) is answered by `page.route`.

const LNURLP = 'https://pay.example/.well-known/lnurlp/satoshi'
const CALLBACK = 'https://pay.example/lnurlp/cb'

/** Types a sats amount on the on-screen keypad. */
async function enterAmount(page: Page, digits: string) {
  const keypad = page.getByRole('group', { name: 'Amount keypad' })
  for (const digit of digits) {
    await keypad
      .getByRole('button', { name: `Enter ${digit}`, exact: true })
      .click()
  }
}

/** Walks the send flow from the recipient step to the preview. */
async function sendToSatoshi(page: Page, sats: string) {
  await page.goto('/wallet/send')
  await page
    .getByRole('combobox', { name: 'To' })
    .fill('satoshi@pay.example', { timeout: 90_000 })
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page).toHaveURL(/\/wallet\/send\/amount$/, { timeout: 90_000 })
  await enterAmount(page, sats)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page).toHaveURL(/\/wallet\/send\/preview$/, { timeout: 90_000 })
}

test.describe('Wallet receive without a wallet connection', () => {
  // First hit compiles each page under `next dev`.
  test.setTimeout(120_000)

  test('with no lightning address, receive says one is needed and leads to the claim screen', async ({
    page
  }) => {
    await signIn(page)
    await page.goto('/wallet/receive')

    await expect(
      page.getByText(
        "You don't have a Lightning address yet. Claim one to receive payments."
      )
    ).toBeVisible({ timeout: 90_000 })
    await page.getByRole('link', { name: 'Claim a username' }).click()
    await expect(
      page.getByRole('heading', { name: 'Claim your Lightning address.' })
    ).toBeVisible({ timeout: 90_000 })
  })

  test('home tells an account with an address but no wallet what is missing and keeps Receive and Send off', async ({
    page,
    request
  }) => {
    const account = freshAccount()
    const username = await claimAddress(request, account)
    await signIn(page, account)
    await page.goto('/wallet')

    await expect(page.getByText('No wallet connected')).toBeVisible({
      timeout: 90_000
    })
    await expect(
      page.getByText(
        'Connect a Nostr Wallet Connect URI to start sending and receiving.'
      )
    ).toBeVisible()
    const actions = page.getByRole('navigation', { name: 'Wallet actions' })
    await expect(
      actions.getByRole('button', { name: 'Receive' })
    ).toBeDisabled()
    await expect(actions.getByRole('button', { name: 'Send' })).toBeDisabled()
    await expect(
      page.getByText('Connect a wallet to see your activity.')
    ).toBeVisible()

    // The way out it offers is the wallet list, empty for this account.
    await page.getByRole('link', { name: 'Connect a wallet' }).click()
    await expect(page.getByText('No remote wallets')).toBeVisible({
      timeout: 90_000
    })
    await expect(
      page.getByText('Connect a wallet to send and receive from this device.')
    ).toBeVisible()

    // And the server agrees the address cannot take a payment yet.
    const lookup = await request.get(`/.well-known/lnurlp/${username}`)
    expect(lookup.status()).toBe(404)
    expect(JSON.stringify(await lookup.json())).toContain(
      'User not configured for payments'
    )
  })

  test('with an address but no wallet, an amount can be typed but no invoice can be requested', async ({
    page,
    request
  }) => {
    const account = freshAccount()
    const username = await claimAddress(request, account)
    await signIn(page, account)
    await page.goto('/wallet/receive')

    await expect(page.getByText(new RegExp(`^${username}@`))).toBeVisible({
      timeout: 90_000
    })
    await page.getByRole('link', { name: 'Request specific amount' }).click()
    await expect(page).toHaveURL(/\/wallet\/receive\/amount$/, {
      timeout: 90_000
    })
    await enterAmount(page, '21')

    await expect(page.getByText('21', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  test('receive tells an account with an address but no wallet that payments cannot arrive', async ({
    page,
    request
  }) => {
    // BUG: home's address pill opens this screen for any account with an
    // address. With no wallet behind it the server answers the address with
    // 404 "User not configured for payments" (asserted in the test above),
    // yet the screen shows the address and its QR as ready to share and says
    // nothing. Expected: the same "No wallet connected" notice home shows
    // (`receive.noWallet` exists but is only reachable from a disabled button).
    test.fail()

    const account = freshAccount()
    const username = await claimAddress(request, account)
    await signIn(page, account)
    await page.goto('/wallet/receive')
    await expect(page.getByText(new RegExp(`^${username}@`))).toBeVisible({
      timeout: 90_000
    })

    await expect(page.getByText('No wallet connected')).toBeVisible({
      timeout: 2_000
    })
  })
})

test.describe('Wallet send up to the payment', () => {
  test.setTimeout(120_000)

  test.beforeEach(async ({ page }) => {
    await signIn(page)
  })

  test('text that is no invoice, LNURL or address is refused with the reason', async ({
    page
  }) => {
    await page.goto('/wallet/send')
    await page
      .getByRole('combobox', { name: 'To' })
      .fill('send it to my cousin', { timeout: 90_000 })
    await page.getByRole('button', { name: 'Continue' }).click()

    await expect(page.getByText(/^Unsupported recipient/).first()).toBeVisible()
    await expect(page).toHaveURL(/\/wallet\/send$/)
    await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled()
  })

  test('a corrupted Lightning invoice is refused as invalid', async ({
    page
  }) => {
    await page.goto('/wallet/send')
    await page
      .getByRole('combobox', { name: 'To' })
      .fill(`${INVOICE_250K_SATS.slice(0, -6)}qqqqqq`, { timeout: 90_000 })
    await page.getByRole('button', { name: 'Continue' }).click()

    await expect(
      page.getByText('Invalid Lightning invoice').first()
    ).toBeVisible()
    await expect(page).toHaveURL(/\/wallet\/send$/)
  })

  test('a lightning address is resolved at its host and the quoted invoice is shown, with paying left to a wallet', async ({
    page
  }) => {
    const callbacks: URL[] = []
    await page.route(LNURLP, route =>
      route.fulfill({
        json: lnurlPayRequest(CALLBACK, { commentAllowed: 50 })
      })
    )
    await page.route(`${CALLBACK}**`, route => {
      callbacks.push(new URL(route.request().url()))
      return route.fulfill({ json: { pr: INVOICE_250K_SATS, routes: [] } })
    })

    await page.goto('/wallet/send')
    await page
      .getByRole('combobox', { name: 'To' })
      .fill('satoshi@pay.example', { timeout: 90_000 })
    await page.getByRole('button', { name: 'Continue' }).click()

    // The amount step names the recipient from the host's metadata and
    // offers the note its comment budget allows.
    await expect(page).toHaveURL(/\/wallet\/send\/amount$/, {
      timeout: 90_000
    })
    await expect(page.getByText('Satoshi Nakamoto')).toBeVisible()
    await expect(page.getByText('satoshi@pay.example')).toBeVisible()
    await expect(page.getByLabel('Note for recipient')).toBeVisible()
    await expect(page.getByText('50 max')).toBeVisible()

    const proceed = page.getByRole('button', { name: 'Continue' })
    await expect(proceed).toBeDisabled()
    await enterAmount(page, '250000')
    await page.getByLabel('Note for recipient').fill('thanks')
    await proceed.click()

    // The preview asks the host for exactly that amount and note, and shows
    // the invoice it got back. Paying is the one step left, and it is off:
    // this account has no wallet.
    await expect(page).toHaveURL(/\/wallet\/send\/preview$/, {
      timeout: 90_000
    })
    await expect(page.getByText('Ready', { exact: true })).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Pay 250,000 sats' })
    ).toBeDisabled()
    await expect(page.getByText('thanks', { exact: true })).toBeVisible()
    expect(callbacks.length).toBeGreaterThan(0)
    for (const callback of callbacks) {
      expect(callback.searchParams.get('amount')).toBe('250000000')
      expect(callback.searchParams.get('comment')).toBe('thanks')
    }
  })

  test('an amount outside what the recipient accepts is refused with the allowed range', async ({
    page
  }) => {
    let invoiceRequests = 0
    await page.route(LNURLP, route =>
      route.fulfill({
        json: lnurlPayRequest(CALLBACK, {
          minSendable: 1_000,
          maxSendable: 10_000
        })
      })
    )
    await page.route(`${CALLBACK}**`, route => {
      invoiceRequests += 1
      return route.fulfill({ json: { pr: INVOICE_250K_SATS, routes: [] } })
    })

    await sendToSatoshi(page, '21')

    await expect(
      page.getByRole('alert').filter({
        hasText: 'Amount must be between 1 and 10 sats'
      })
    ).toBeVisible()
    await expect(page.getByText('Failed', { exact: true })).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Quote unavailable' })
    ).toBeDisabled()
    expect(invoiceRequests).toBe(0)
  })

  test('a recipient that refuses the invoice request shows its reason', async ({
    page
  }) => {
    await page.route(LNURLP, route =>
      route.fulfill({ json: lnurlPayRequest(CALLBACK) })
    )
    await page.route(`${CALLBACK}**`, route =>
      route.fulfill({
        json: { status: 'ERROR', reason: 'Recipient is not accepting payments' }
      })
    )

    await sendToSatoshi(page, '21')

    await expect(
      page.getByRole('alert').filter({
        hasText: 'Recipient is not accepting payments'
      })
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Quote unavailable' })
    ).toBeDisabled()
  })

  test('an invoice for more than the amount asked for is refused', async ({
    page
  }) => {
    // LUD-06: the payer checks that the callback's invoice is for the amount
    // it asked for. Paying this one would send 250,000 sats instead of 21.
    await page.route(LNURLP, route =>
      route.fulfill({ json: lnurlPayRequest(CALLBACK) })
    )
    await page.route(`${CALLBACK}**`, route =>
      route.fulfill({ json: { pr: INVOICE_250K_SATS, routes: [] } })
    )

    await sendToSatoshi(page, '21')

    // Let the quote settle either way before judging it.
    await expect(
      page
        .getByText('Ready', { exact: true })
        .or(page.getByText('Failed', { exact: true }))
    ).toBeVisible()
    await expect(page.getByText('Failed', { exact: true })).toBeVisible({
      timeout: 1_000
    })
    await expect(
      page.getByRole('button', { name: 'Pay 250,000 sats' })
    ).toBeHidden()
  })

  test('opening the amount or preview step with no recipient returns to the recipient step', async ({
    page
  }) => {
    for (const step of ['/wallet/send/amount', '/wallet/send/preview']) {
      await page.goto(step)
      await expect(page, step).toHaveURL(/\/wallet\/send$/, {
        timeout: 90_000
      })
      await expect(page.getByRole('combobox', { name: 'To' })).toBeVisible()
    }
  })
})
