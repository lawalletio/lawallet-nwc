import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  type RenderOptions
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { settle } from '@/tests/helpers/client-hooks'

// Same boundaries as receive-amount-step.test.tsx, with a wallet and
// community settings that can change per test.
const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  me: null as { effectiveNwcString: string | null; nwcString: string } | null,
  autoCreate: 'false',
  api: { get: vi.fn(), post: vi.fn() },
  makeInvoice: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push })
}))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('sonner', () => ({ toast: mocks.toast }))

vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({
    data: mocks.me,
    loading: false,
    error: null,
    refetch: async () => undefined
  }),
  invalidateApiPath: vi.fn()
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({
    data: { lncurl_auto_create: mocks.autoCreate },
    loading: false
  })
}))

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ apiClient: mocks.api })
}))

vi.mock('@/lib/client/nwc', () => ({ makeInvoice: mocks.makeInvoice }))

vi.mock('@/lib/client/use-yadio-ticker', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/use-yadio-ticker')>()),
  useYadioRates: () => ({
    rates: null,
    btcUsd: null,
    fetchedAt: null,
    loading: false,
    error: null
  })
}))

import { ReceiveAmountStep } from '@/components/wallet/receive/amount-step'
import { __resetCurrenciesCacheForTests } from '@/lib/client/currencies-store'
import { resetAllFlows, useReceiveFlow } from '@/lib/client/wallet-flow-store'

const NWC = 'nostr+walletconnect://test'
const WALLET = { effectiveNwcString: NWC, nwcString: NWC }
const NO_WALLET = { effectiveNwcString: null, nwcString: '' }
const INVOICE = {
  bolt11: 'lnbc210n1new',
  paymentHash: 'hash-1',
  amountSats: 21,
  description: '',
  expiresAt: null
}

function Flow() {
  const flow = useReceiveFlow()
  return <output aria-label="flow">{JSON.stringify(flow)}</output>
}

function flow() {
  return JSON.parse(
    screen.getByRole('status', { name: 'flow' }).textContent ?? '{}'
  )
}

/** Unmounts the step and keeps the flow on screen. */
let leave: () => void

/** Renders the step and keys in 21 sats. */
async function enter21(
  user: ReturnType<typeof userEvent.setup>,
  options?: RenderOptions
) {
  const { rerender } = render(
    <>
      <Flow />
      <ReceiveAmountStep />
    </>,
    options
  )
  leave = () => rerender(<Flow />)
  await user.click(screen.getByRole('button', { name: 'Enter 2' }))
  await user.click(screen.getByRole('button', { name: 'Enter 1' }))
  return screen.getByRole('button', { name: 'Continue' })
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  __resetCurrenciesCacheForTests()
  window.localStorage.setItem(
    'lawallet-active-currencies',
    JSON.stringify({ active: ['SAT'], selected: 'SAT' })
  )
  resetAllFlows()
  mocks.me = WALLET
  mocks.autoCreate = 'false'
  mocks.api.get.mockResolvedValue(WALLET)
  mocks.api.post.mockResolvedValue({})
  mocks.makeInvoice.mockResolvedValue(INVOICE)
})

afterEach(() => {
  resetAllFlows()
  __resetCurrenciesCacheForTests()
})

describe('ReceiveAmountStep · creating the invoice', () => {
  it('mints an invoice for the amount and note entered and opens it', async () => {
    const user = userEvent.setup()
    const next = await enter21(user)
    await user.type(
      screen.getByPlaceholderText('Add a note (optional)'),
      'Dinner'
    )

    await user.click(next)

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/wallet/receive/invoice')
    )
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
    expect(mocks.makeInvoice).toHaveBeenCalledWith(NWC, 21, 'Dinner')
    expect(flow()).toMatchObject({
      amountSats: 21,
      description: 'Dinner',
      invoice: { bolt11: 'lnbc210n1new', paymentHash: 'hash-1' }
    })
    expect(mocks.toast.error).not.toHaveBeenCalled()
  })

  it('mints on the wallet the server reports now, not the one cached on screen', async () => {
    const user = userEvent.setup()
    const moved = 'nostr+walletconnect://moved'
    mocks.api.get.mockResolvedValue({
      effectiveNwcString: moved,
      nwcString: moved
    })

    await user.click(await enter21(user))

    await waitFor(() => expect(mocks.makeInvoice).toHaveBeenCalled())
    expect(mocks.api.get).toHaveBeenCalledWith('/api/users/me')
    expect(mocks.makeInvoice).toHaveBeenCalledWith(moved, 21, '')
    // A wallet already exists, so none is minted.
    expect(mocks.api.post).not.toHaveBeenCalled()
  })

  it('still opens the invoice when React mounts the step twice', async () => {
    const user = userEvent.setup()
    await user.click(await enter21(user, { reactStrictMode: true }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(1))
  })

  it('submits with Enter from the keyboard', async () => {
    const user = userEvent.setup()
    await enter21(user)

    await user.keyboard('{Enter}')

    await waitFor(() =>
      expect(mocks.makeInvoice).toHaveBeenCalledWith(NWC, 21, '')
    )
  })

  it('locks the keypad, the note and the button while the invoice is being created', async () => {
    const user = userEvent.setup()
    let deliver: (invoice: typeof INVOICE) => void = () => undefined
    mocks.makeInvoice.mockReturnValue(
      new Promise(resolve => {
        deliver = resolve
      })
    )
    await enter21(user)

    await user.click(screen.getByRole('button', { name: 'Continue' }))

    const busy = await screen.findByRole('button', {
      name: 'Creating invoice…'
    })
    expect(busy).toBeDisabled()
    expect(screen.getByPlaceholderText('Add a note (optional)')).toBeDisabled()
    await user.click(busy)
    await settle()
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
    expect(mocks.push).not.toHaveBeenCalled()

    deliver(INVOICE)

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/wallet/receive/invoice')
    )
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
  })

  it('drops an invoice that arrives after the user left the step', async () => {
    const user = userEvent.setup()
    let deliver: (invoice: typeof INVOICE) => void = () => undefined
    mocks.makeInvoice.mockReturnValue(
      new Promise(resolve => {
        deliver = resolve
      })
    )
    await user.click(await enter21(user))
    await waitFor(() => expect(mocks.makeInvoice).toHaveBeenCalled())

    leave()
    deliver(INVOICE)
    await settle()

    expect(flow().invoice).toBeNull()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('makes one invoice for a double Enter', async () => {
    const user = userEvent.setup()
    let me: (value: typeof WALLET) => void = () => undefined
    mocks.api.get.mockReturnValue(new Promise(resolve => (me = resolve)))
    await enter21(user)

    fireEvent.keyDown(document.body, { key: 'Enter' })
    fireEvent.keyDown(document.body, { key: 'Enter' })
    me(WALLET)

    await waitFor(() => expect(mocks.push).toHaveBeenCalledTimes(1))
    expect(mocks.api.get).toHaveBeenCalledTimes(1)
    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
  })

  it('asks for no invoice when the user left before the wallet was known', async () => {
    const user = userEvent.setup()
    let me: (value: typeof WALLET) => void = () => undefined
    mocks.api.get.mockReturnValue(new Promise(resolve => (me = resolve)))
    await user.click(await enter21(user))

    leave()
    me(WALLET)
    await settle()

    expect(mocks.makeInvoice).not.toHaveBeenCalled()
  })

  it('does not report a failure that arrives after the user left', async () => {
    const user = userEvent.setup()
    let fail: (reason: Error) => void = () => undefined
    mocks.makeInvoice.mockReturnValue(
      new Promise((_, reject) => (fail = reject))
    )
    await user.click(await enter21(user))
    await waitFor(() => expect(mocks.makeInvoice).toHaveBeenCalled())

    leave()
    fail(new Error('reply timeout'))
    await settle()

    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(flow().error).toBeNull()
  })

  it('does not create a second invoice when Enter is pressed while the first is being created', async () => {
    const user = userEvent.setup()
    mocks.makeInvoice.mockReturnValue(new Promise(() => undefined))
    await enter21(user)
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByRole('button', { name: 'Creating invoice…' })

    await user.keyboard('{Enter}')
    await settle()

    expect(mocks.makeInvoice).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['reply timeout', "Your wallet didn't respond in time. Please try again."],
    [
      'failed to publish to relay',
      "Couldn't reach your wallet. Its relay looks offline — check the wallet connection and try again."
    ],
    ['Wallet is locked', 'Wallet is locked'],
    ['', 'Something went wrong. Please try again.']
  ])(
    'explains a wallet that could not create the invoice (%s) and lets the user retry',
    async (reason, message) => {
      const user = userEvent.setup()
      mocks.makeInvoice.mockRejectedValueOnce(new Error(reason))
      await enter21(user)

      await user.click(screen.getByRole('button', { name: 'Continue' }))

      await waitFor(() =>
        expect(mocks.toast.error).toHaveBeenCalledWith(message)
      )
      expect(flow().error).toBe(message)
      expect(flow().invoice).toBeNull()
      expect(mocks.push).not.toHaveBeenCalled()

      // Nothing was paid: asking for a new invoice is harmless.
      await user.click(await screen.findByRole('button', { name: 'Continue' }))

      await waitFor(() =>
        expect(mocks.push).toHaveBeenCalledWith('/wallet/receive/invoice')
      )
    }
  )
})

describe('ReceiveAmountStep · without a wallet', () => {
  it('cannot continue when there is no wallet and the community does not create one', async () => {
    const user = userEvent.setup()
    mocks.me = NO_WALLET

    expect(await enter21(user)).toBeDisabled()
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
  })

  it('says there is no wallet when it was disconnected since the screen opened', async () => {
    const user = userEvent.setup()
    mocks.api.get.mockResolvedValue(NO_WALLET)

    await user.click(await enter21(user))

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('No wallet connected')
    )
    expect(mocks.api.post).not.toHaveBeenCalled()
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(
      await screen.findByRole('button', { name: 'Continue' })
    ).toBeEnabled()
  })

  it('creates a wallet on demand where the community allows it, then mints on it', async () => {
    const user = userEvent.setup()
    const minted = 'nostr+walletconnect://minted'
    mocks.me = NO_WALLET
    mocks.autoCreate = 'true'
    mocks.api.get
      .mockResolvedValueOnce(NO_WALLET)
      .mockResolvedValue({ effectiveNwcString: minted, nwcString: minted })

    await user.click(await enter21(user))

    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith('/wallet/receive/invoice')
    )
    expect(mocks.api.post).toHaveBeenCalledTimes(1)
    expect(mocks.api.post).toHaveBeenCalledWith(
      '/api/remote-wallets/lncurl',
      {}
    )
    expect(mocks.makeInvoice).toHaveBeenCalledWith(minted, 21, '')
  })

  it('does not create a wallet for somebody who has one', async () => {
    const user = userEvent.setup()
    mocks.autoCreate = 'true'

    await user.click(await enter21(user))

    await waitFor(() => expect(mocks.makeInvoice).toHaveBeenCalled())
    expect(mocks.makeInvoice).toHaveBeenCalledWith(NWC, 21, '')
    expect(mocks.api.post).not.toHaveBeenCalled()
  })

  it('says there is no wallet when the one created on demand does not show up', async () => {
    const user = userEvent.setup()
    mocks.me = NO_WALLET
    mocks.autoCreate = 'true'
    mocks.api.get.mockResolvedValue(NO_WALLET)

    await user.click(await enter21(user))

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('No wallet connected')
    )
    expect(mocks.api.post).toHaveBeenCalledTimes(1)
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
  })

  it('shows why a wallet could not be created on demand', async () => {
    const user = userEvent.setup()
    mocks.me = NO_WALLET
    mocks.autoCreate = 'true'
    mocks.api.get.mockResolvedValue(NO_WALLET)
    mocks.api.post.mockRejectedValue(
      new Error('Wallet provider is busy, try later')
    )

    await user.click(await enter21(user))

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'Wallet provider is busy, try later'
      )
    )
    expect(mocks.makeInvoice).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })
})
