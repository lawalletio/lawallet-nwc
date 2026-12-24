import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { ProxyServiceSection } from '@/components/admin/settings/proxy-service-section'

const CONFIG_PATH = '/api/settings/lud16-proxy'
const PAYMENTS_PATH = '/api/settings/lud16-proxy/payments'
const TEST_PATH = '/api/settings/lud16-proxy/test'

const NWC_URI = 'nostr+walletconnect://proxy-wallet?secret=abc'
const NSEC = 'nsec1proxyreceiptsigner'

/** Fully set up and running. */
const CONFIG = {
  enabled: true,
  feeBps: 50,
  walletId: 'proxy-wallet',
  hasNwc: true,
  hasReceiptNsec: true,
  receiptPubkey: 'f'.repeat(64),
  vaultConfigured: true,
  listenerEnabled: true,
  outstandingPayments: 2,
  capabilities: { methods: ['pay_invoice', 'make_invoice'] },
  balanceMsats: '21000000',
  lastProbeAt: null,
  lastProbeError: null,
  lastListenerSeenAt: '2026-12-24T10:00:00.000Z',
  lastCronAt: null
}

/** Nothing entered yet, but the platform is ready for it. */
const BLANK = {
  ...CONFIG,
  enabled: false,
  hasNwc: false,
  hasReceiptNsec: false,
  receiptPubkey: null,
  outstandingPayments: 0,
  capabilities: null,
  balanceMsats: null,
  lastListenerSeenAt: null
}

const PAYMENT = {
  id: 'pay/1',
  username: 'alice',
  destination: 'alice@getalby.com',
  status: 'PENDING',
  grossAmountMsats: '100000',
  serviceFeeMsats: '500',
  destinationAmountMsats: '99500',
  routingFeeMsats: '2000',
  nextRetryAt: '2026-12-24T12:00:00.000Z',
  lastError: 'Destination did not answer',
  currentAttempt: {
    bolt11: 'lnbc995n1proxyattempt',
    attemptNo: 2,
    status: 'REQUESTED',
    expiresAt: '2026-12-24T13:00:00.000Z',
    error: null
  },
  attemptCount: 3
}

function serve(config: object = CONFIG, payments: object[] = []) {
  return {
    configs: respond('get', CONFIG_PATH, config),
    queues: respond('get', PAYMENTS_PATH, { payments })
  }
}

async function mount() {
  const user = userEvent.setup()
  render(<ProxyServiceSection />)
  await screen.findByRole('button', { name: 'Save proxy' })
  return user
}

const nwc = () => screen.getByLabelText('Proxy NWC URI')
const nsec = () => screen.getByLabelText('Zap receipt signer')
const fee = () => screen.getByLabelText('Service fee (%)')

beforeEach(() => {
  vi.clearAllMocks()
  resetHarness()
})

describe('ProxyServiceSection', () => {
  it("shows the server's error when the proxy configuration cannot be loaded, and no editable form", async () => {
    respondError('get', CONFIG_PATH, 403, 'Admins only')
    respond('get', PAYMENTS_PATH, { payments: [] })
    render(<ProxyServiceSection />)

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Admins only'))
    expect(screen.queryByRole('button', { name: 'Save proxy' })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('loads the configuration with the session token and shows the stored fee and health', async () => {
    const { configs } = serve()
    await mount()

    expect(configs[0].authorization).toBe(`Bearer ${JWT}`)
    expect(screen.getByRole('switch')).toBeChecked()
    expect(fee()).toHaveValue(0.5)
    expect(screen.getByText('21,000 sats')).toBeInTheDocument()
    expect(screen.getByText('pay_invoice, make_invoice')).toBeInTheDocument()
    expect(
      screen.getByText(new Date(CONFIG.lastListenerSeenAt).toLocaleString())
    ).toBeInTheDocument()
    expect(
      screen.getByText(`pubkey ${CONFIG.receiptPubkey}`)
    ).toBeInTheDocument()
  })

  it('never shows the stored NWC URI or signer key: both inputs stay empty and masked', async () => {
    serve({ ...CONFIG, nwcUri: NWC_URI, receiptNsec: NSEC })
    await mount()

    for (const input of [nwc(), nsec()]) {
      expect(input).toHaveValue('')
      expect(input).toHaveAttribute('type', 'password')
      expect(input).toHaveAttribute(
        'placeholder',
        '(configured — enter to rotate)'
      )
    }
    expect(screen.queryByDisplayValue(NWC_URI)).toBeNull()
    expect(screen.queryByDisplayValue(NSEC)).toBeNull()
  })

  it('says a wallet was never probed and the services never seen, instead of showing zeroes', async () => {
    serve(BLANK)
    await mount()

    expect(screen.getByText('not probed')).toBeInTheDocument()
    expect(screen.getAllByText('not yet')).toHaveLength(2)
    expect(nwc()).toHaveAttribute('placeholder', 'nostr+walletconnect://…')
    expect(nsec()).toHaveAttribute('placeholder', 'nsec1… or 64-character hex')
  })

  it('saves the fee the admin entered, in basis points, without touching the stored secrets', async () => {
    serve()
    const puts = respond('put', CONFIG_PATH, {})
    const user = await mount()

    await user.clear(fee())
    await user.type(fee(), '0.75')
    await user.click(screen.getByRole('button', { name: 'Save proxy' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Proxy settings saved')
    )
    expect(puts.map(put => put.body)).toEqual([{ feeBps: 75 }])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('sends the new secrets exactly as typed, then clears them from the form', async () => {
    serve()
    const puts = respond('put', CONFIG_PATH, {})
    const user = await mount()

    await user.type(nwc(), NWC_URI)
    await user.type(nsec(), NSEC)
    await user.click(screen.getByRole('button', { name: 'Save proxy' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Proxy settings saved')
    )
    expect(puts[0].body).toEqual({
      feeBps: 50,
      nwcUri: NWC_URI,
      receiptNsec: NSEC
    })
    expect(nwc()).toHaveValue('')
    expect(nsec()).toHaveValue('')
  })

  it("shows the server's error when the save is refused, reports nothing as saved, and keeps what was typed", async () => {
    const { configs } = serve()
    respondError('put', CONFIG_PATH, 400, 'NWC URI is missing a secret')
    const user = await mount()

    await user.type(nwc(), 'nostr+walletconnect://broken')
    await user.click(screen.getByRole('button', { name: 'Save proxy' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('NWC URI is missing a secret')
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(nwc()).toHaveValue('nostr+walletconnect://broken')
    expect(screen.getByRole('button', { name: 'Save proxy' })).toBeEnabled()
    expect(configs).toHaveLength(1)
  })

  it('sends one save however often the button is pressed while it is in flight', async () => {
    serve()
    let release = () => {}
    let received = 0
    server.use(
      http.put(`*${CONFIG_PATH}`, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json({})
      })
    )
    const user = await mount()

    await user.dblClick(screen.getByRole('button', { name: 'Save proxy' }))

    await waitFor(() => expect(received).toBe(1))
    expect(screen.getByRole('button', { name: 'Save proxy' })).toBeDisabled()
    expect(screen.getByRole('switch')).toBeDisabled()
    release()
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Proxy settings saved')
    )
    expect(received).toBe(1)
  })

  it('cannot be enabled, and says why, while the vault secret or the listener is missing', async () => {
    serve({ ...BLANK, vaultConfigured: false, listenerEnabled: false })
    const puts = respond('put', CONFIG_PATH, {})
    const user = await mount()

    await user.type(nwc(), NWC_URI)
    await user.type(nsec(), NSEC)

    expect(
      screen.getByText('NWC_VAULT_SECRET is not configured on the web service.')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Enable the NWC listener before enabling the proxy.')
    ).toBeInTheDocument()
    expect(screen.getByRole('switch')).toBeDisabled()
    await user.click(screen.getByRole('switch'))
    await settle()
    expect(puts).toHaveLength(0)
  })

  it('cannot be enabled until both the wallet connection and the receipt signer are provided', async () => {
    serve(BLANK)
    const user = await mount()

    expect(screen.getByRole('switch')).toBeDisabled()
    await user.type(nwc(), NWC_URI)
    expect(screen.getByRole('switch')).toBeDisabled()
    await user.type(nsec(), NSEC)

    expect(screen.getByRole('switch')).toBeEnabled()
  })

  it('enables the proxy together with the secrets and fee on screen', async () => {
    serve(BLANK)
    const puts = respond('put', CONFIG_PATH, {})
    const user = await mount()
    await user.type(nwc(), NWC_URI)
    await user.type(nsec(), NSEC)
    await user.clear(fee())
    await user.type(fee(), '1')

    await user.click(screen.getByRole('switch'))

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].body).toEqual({
      enabled: true,
      nwcUri: NWC_URI,
      receiptNsec: NSEC,
      feeBps: 100
    })
  })

  it('disables the proxy without sending secrets or changing the fee', async () => {
    serve()
    const puts = respond('put', CONFIG_PATH, {})
    const user = await mount()
    await user.type(nwc(), NWC_URI)

    await user.click(screen.getByRole('switch'))

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].body).toEqual({ enabled: false })
  })

  it('cannot test a wallet that has no stored connection', async () => {
    serve(BLANK)
    await mount()

    expect(screen.getByRole('button', { name: 'Test wallet' })).toBeDisabled()
  })

  it('reports the wallet as ready with its balance when the test passes', async () => {
    const { configs } = serve()
    const tests = respond('post', TEST_PATH, { ok: true, balanceMsats: 5000 })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Test wallet' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Proxy wallet ready (5 sats)')
    )
    expect(tests).toHaveLength(1)
    // The health strip is reloaded with what the probe found.
    await waitFor(() => expect(configs).toHaveLength(2))
  })

  it("shows the wallet's reason when the test fails, and never reports it ready", async () => {
    serve()
    respond('post', TEST_PATH, { ok: false, error: 'Wallet relay unreachable' })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Test wallet' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Wallet relay unreachable')
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Test wallet' })).toBeEnabled()
    )
  })

  it('says the test failed when the wallet gives no reason', async () => {
    serve()
    respond('post', TEST_PATH, { ok: false })
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Test wallet' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Proxy test failed')
    )
  })

  it.each([
    ['warmup_failed', 'its NWC connection never completed warm-up.'],
    ['idle', 'it went more than 48 hours without a sign of life.']
  ])(
    'explains why an archived proxy wallet (%s) stopped taking payments',
    async (archivedReason, explanation) => {
      serve({
        ...CONFIG,
        enabled: false,
        archivedAt: '2026-12-20T08:00:00.000Z',
        archivedReason
      })
      await mount()

      const notice = screen.getByRole('status')
      expect(notice).toHaveTextContent('Proxy wallet archived')
      expect(notice).toHaveTextContent(explanation)
      expect(notice).toHaveTextContent('Intake is off.')
    }
  )

  it('shows the last capability probe error', async () => {
    serve({
      ...CONFIG,
      capabilities: null,
      lastProbeError: 'get_info timed out'
    })
    await mount()

    expect(
      screen.getByText('Last capability probe: get_info timed out')
    ).toBeInTheDocument()
    expect(screen.queryByText(/NWC methods/)).toBeNull()
  })

  it('says the settlement queue is empty', async () => {
    serve()
    await mount()

    expect(screen.getByText('No proxy settlements yet.')).toBeInTheDocument()
  })

  it('lists a pending settlement with its amounts, last error and current invoice', async () => {
    serve(CONFIG, [PAYMENT])
    await mount()

    const row = screen.getByRole('row', { name: /alice@getalby\.com/ })
    expect(row).toHaveTextContent('100 / 0.5 / 99.5 sats')
    expect(row).toHaveTextContent('Routing fee 2 sats')
    expect(row).toHaveTextContent('PENDING')
    expect(row).toHaveTextContent('Destination did not answer')
    expect(row).toHaveTextContent('#2/3 REQUESTED')
    expect(row).toHaveTextContent('lnbc995n1proxyattempt')
  })

  it('offers a retry only for settlements that are neither completed nor expired', async () => {
    serve(CONFIG, [
      PAYMENT,
      {
        ...PAYMENT,
        id: 'done',
        username: 'bob',
        status: 'COMPLETED',
        lastError: null,
        routingFeeMsats: null,
        currentAttempt: null
      },
      { ...PAYMENT, id: 'gone', username: 'carol', status: 'EXPIRED' }
    ])
    await mount()

    const retry = { name: 'Retry' }
    expect(
      within(screen.getByRole('row', { name: /^alice/ })).getByRole(
        'button',
        retry
      )
    ).toBeInTheDocument()
    const completed = screen.getByRole('row', { name: /^bob/ })
    expect(within(completed).queryByRole('button', retry)).toBeNull()
    expect(completed).toHaveTextContent('Not requested yet')
    expect(
      within(screen.getByRole('row', { name: /^carol/ })).queryByRole(
        'button',
        retry
      )
    ).toBeNull()
  })

  it('queues exactly the chosen settlement for retry and reloads the queue', async () => {
    const { queues } = serve(CONFIG, [PAYMENT])
    const retries = respond(
      'post',
      '/api/settings/lud16-proxy/payments/pay%2F1/retry',
      {}
    )
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Settlement queued for retry')
    )
    expect(retries).toHaveLength(1)
    expect(queues).toHaveLength(2)
  })

  it("shows the server's error when a retry is refused, and reports nothing as queued", async () => {
    serve(CONFIG, [PAYMENT])
    respondError(
      'post',
      '/api/settings/lud16-proxy/payments/pay%2F1/retry',
      409,
      'Settlement is already being paid'
    )
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Settlement is already being paid'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('reloads the configuration and queue on refresh', async () => {
    const { configs, queues } = serve()
    const user = await mount()

    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(configs).toHaveLength(2))
    expect(queues).toHaveLength(2)
  })
})
