import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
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
const NWC_URI = 'nostr+walletconnect://proxy-wallet?secret=abc'

const RUNNING = {
  enabled: true,
  feeBps: 50,
  hasNwc: true,
  hasReceiptNsec: true,
  receiptPubkey: null,
  vaultConfigured: true,
  listenerEnabled: true,
  outstandingPayments: 0,
  capabilities: null,
  balanceMsats: null
}

const nwc = () => screen.getByLabelText('Proxy NWC URI')
const nsec = () => screen.getByLabelText('Zap receipt signer')
const fee = () => screen.getByLabelText('Service fee (%)')
const save = () => screen.getByRole('button', { name: 'Save proxy' })

async function mount(config: object = RUNNING) {
  const configs = respond('get', CONFIG_PATH, config)
  respond('get', PAYMENTS_PATH, { payments: [] })
  const puts = respond('put', CONFIG_PATH, {})
  const user = userEvent.setup()
  render(<ProxyServiceSection />)
  await screen.findByRole('button', { name: 'Save proxy' })
  return { user, configs, puts }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetHarness()
})

describe('the proxy fee', () => {
  it.each([
    ['empty', ''],
    ['above the limit', '11'],
    ['negative', '-1']
  ])('refuses a fee that is %s and says why', async (_, typed) => {
    const { user, puts } = await mount({ ...RUNNING, enabled: false })

    await user.clear(fee())
    if (typed) await user.type(fee(), typed)

    expect(
      screen.getByText('Enter a fee from 0 to 10. For no fee, enter 0.')
    ).toBeInTheDocument()
    expect(fee()).toBeInvalid()
    expect(save()).toBeDisabled()
    // Turning the proxy on sends the fee too.
    expect(screen.getByRole('switch')).toBeDisabled()
    await user.click(save())
    await user.click(screen.getByRole('switch'))
    await settle()
    expect(puts).toHaveLength(0)
  })

  it('saves no fee when the admin enters 0', async () => {
    const { user, puts } = await mount()

    await user.clear(fee())
    await user.type(fee(), '0')
    await user.click(save())

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].body).toEqual({ feeBps: 0 })
  })

  it('can be turned off with the fee left empty', async () => {
    const { user, puts } = await mount()

    await user.clear(fee())
    await user.click(screen.getByRole('switch'))

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0].body).toEqual({ enabled: false })
  })
})

describe('saving part of the form', () => {
  it('keeps what was typed and not sent when the proxy is turned off', async () => {
    const { user, configs } = await mount()
    await user.type(nwc(), NWC_URI)
    await user.type(nsec(), 'nsec1typed')
    await user.clear(fee())
    await user.type(fee(), '0.75')

    await user.click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('Proxy turned off')
    )
    await waitFor(() => expect(configs).toHaveLength(2))
    await settle()
    expect(nwc()).toHaveValue(NWC_URI)
    expect(nsec()).toHaveValue('nsec1typed')
    expect(fee()).toHaveValue(0.75)
  })

  it('sends both secrets and does not leave them on screen once saved', async () => {
    const { user, puts } = await mount()
    await user.type(nwc(), NWC_URI)
    await user.type(nsec(), 'nsec1typed')

    await user.click(save())

    await waitFor(() => expect(nsec()).toHaveValue(''))
    expect(nwc()).toHaveValue('')
    expect(puts[0].body).toMatchObject({
      nwcUri: NWC_URI,
      receiptNsec: 'nsec1typed'
    })
  })

  it('shows the stored fee again once the typed one is saved', async () => {
    const { user } = await mount()
    respond('get', CONFIG_PATH, { ...RUNNING, feeBps: 76 })
    await user.clear(fee())
    await user.type(fee(), '0.755')

    await user.click(save())

    await waitFor(() => expect(fee()).toHaveValue(0.76))
  })

  it('reports a save that worked as saved when only the reload fails', async () => {
    const { user } = await mount()
    respond('put', CONFIG_PATH, { enabled: true, feeBps: 200 })
    respondError('get', CONFIG_PATH, 500, 'database unavailable')
    await user.type(nwc(), NWC_URI)
    await user.clear(fee())
    await user.type(fee(), '2')

    await user.click(save())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('database unavailable')
    )
    expect(toast.success).toHaveBeenCalledWith('Proxy settings saved')
    expect(nwc()).toHaveValue('')
    // The next save must not send the previous fee.
    expect(fee()).toHaveValue(2)
  })
})

describe('loading the proxy settings', () => {
  it('shows a failed load with a retry that works', async () => {
    respondError('get', CONFIG_PATH, 500, 'database unavailable')
    respond('get', PAYMENTS_PATH, { payments: [] })
    render(<ProxyServiceSection />)

    expect(await screen.findByText('database unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()

    respond('get', CONFIG_PATH, RUNNING)
    await userEvent.click(screen.getByRole('button', { name: /retry/i }))
    expect(
      await screen.findByRole('button', { name: 'Save proxy' })
    ).toBeEnabled()
  })

  it('says when a refresh fails and keeps the settings on screen', async () => {
    const { user } = await mount()
    respondError('get', CONFIG_PATH, 500, 'database unavailable')

    await user.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('database unavailable')
    )
    expect(save()).toBeInTheDocument()
  })
})

describe('testing the proxy wallet', () => {
  it('shows the balance the test found', async () => {
    const { user } = await mount()
    respond('post', `${CONFIG_PATH}/test`, { ok: true, balanceMsats: 21000 })
    respond('get', CONFIG_PATH, { ...RUNNING, balanceMsats: '21000' })

    await user.click(screen.getByRole('button', { name: 'Test wallet' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Proxy wallet ready (21 sats)')
    )
    expect(await screen.findByText('21 sats')).toBeInTheDocument()
  })
})
