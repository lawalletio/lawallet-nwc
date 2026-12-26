import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  auth,
  resetHarness,
  respond,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))

// The live balance is read from the wallet's relays over NIP-47; the card
// only renders what the hook reports.
const nwc = vi.hoisted(() => ({
  state: {
    sats: 21000 as number | null,
    error: null as Error | null,
    status: 'connected' as string
  },
  uri: undefined as string | null | undefined,
  onTransaction: undefined as
    | ((tx: {
        type: 'incoming' | 'outgoing'
        amountSats: number
        feesPaidSats: number
        description: string
        paymentHash: string
        settledAt: number | null
      }) => void)
    | undefined
}))
vi.mock('@/lib/client/use-nwc-balance', () => ({
  useNwcBalance: (
    uri: string | null,
    opts: { onTransaction: typeof nwc.onTransaction }
  ) => {
    nwc.uri = uri
    nwc.onTransaction = opts.onTransaction
    return nwc.state
  }
}))

import { NwcCard } from '@/components/admin/nwc-card'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ME = '/api/users/me'
const WALLET_PUBKEY =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'
const SECRET =
  '71a8c14c1407c113601079c4302dab36460f0ccd0ad506f1f2dc73b5100e4f3c'
const NWC_URI = `nostr+walletconnect://${WALLET_PUBKEY}?relay=wss%3A%2F%2Frelay.one&relay=wss%3A%2F%2Frelay.two&secret=${SECRET}&name=Alby%20Hub`

const me = (overrides: Record<string, unknown> = {}) => ({
  userId: 'u1',
  lightningAddress: 'satoshi@lawallet.io',
  primaryUsername: 'satoshi',
  nwcString: NWC_URI,
  nwcUpdatedAt: null,
  ...overrides
})

async function renderLoaded(profile = me()) {
  respond('get', ME, profile)
  render(<NwcCard />)
  await screen.findByText('Primary wallet')
}

const tx = (
  overrides: Partial<Parameters<NonNullable<typeof nwc.onTransaction>>[0]>
) => ({
  type: 'incoming' as const,
  amountSats: 1500,
  feesPaidSats: 0,
  description: '',
  paymentHash: 'hash',
  settledAt: 1,
  ...overrides
})

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.mockReset()
  nwc.state = { sats: 21000, error: null, status: 'connected' }
  nwc.uri = undefined
  nwc.onTransaction = undefined
})

describe('NwcCard', () => {
  it('asks for nothing and shows nothing before the user is signed in', async () => {
    const seen = respond('get', ME, me())
    auth.status = 'unauthenticated'

    render(<NwcCard />)
    await settle()

    expect(seen).toHaveLength(0)
    expect(screen.queryByText('Primary wallet')).toBeNull()
  })

  it('shows nothing for a user without a lightning address', async () => {
    const seen = respond('get', ME, me({ lightningAddress: null }))

    render(<NwcCard />)
    await settle()

    expect(seen).toHaveLength(1)
    expect(screen.queryByText('Primary wallet')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('points a user without a primary wallet at connecting one for their address', async () => {
    respond('get', ME, me({ nwcString: '' }))

    render(<NwcCard />)

    expect(
      await screen.findByRole('link', { name: /Connect wallet/ })
    ).toHaveAttribute(
      'href',
      '/admin/addresses/satoshi?configure=wallet&mode=custom_nwc&focus=wallet'
    )
    expect(screen.getByRole('link', { name: /Redirect/ })).toHaveAttribute(
      'href',
      '/admin/addresses/satoshi?configure=redirect&mode=alias&focus=redirect'
    )
    expect(screen.queryByText('Primary wallet')).toBeNull()
    expect(nwc.uri).toBeNull()
  })

  it('routes the shortcuts to the address being edited when the page names one', async () => {
    respond('get', ME, me({ nwcString: '' }))

    render(<NwcCard username="shop" />)

    expect(
      await screen.findByRole('link', { name: /Connect wallet/ })
    ).toHaveAttribute(
      'href',
      '/admin/addresses/shop?configure=wallet&mode=custom_nwc&focus=wallet'
    )
  })

  describe('balance', () => {
    it('reads the balance of the primary wallet and shows it in sats', async () => {
      await renderLoaded()

      expect(nwc.uri).toBe(NWC_URI)
      expect(screen.getByText((21000).toLocaleString())).toBeInTheDocument()
      expect(screen.queryByText('Balance unavailable')).toBeNull()
      expect(
        screen.getByRole('link', { name: 'Switch to wallet view' })
      ).toHaveAttribute('href', '/wallet')
    })

    it('says the balance is unavailable instead of showing zero', async () => {
      nwc.state = {
        sats: null,
        error: new Error('relay timeout'),
        status: 'disconnected'
      }

      await renderLoaded()

      expect(screen.getByText('Balance unavailable')).toBeInTheDocument()
      expect(screen.getByTitle('Balance unavailable')).toBeInTheDocument()
      expect(screen.queryByText('0')).toBeNull()
    })

    it('keeps the last known balance on screen while flagging a failed refresh', async () => {
      nwc.state = {
        sats: 21000,
        error: new Error('relay timeout'),
        status: 'disconnected'
      }

      await renderLoaded()

      expect(screen.getByText((21000).toLocaleString())).toBeInTheDocument()
      expect(screen.getByTitle('Balance unavailable')).toBeInTheDocument()
    })

    it('shows neither a number nor an error while the first read is pending', async () => {
      nwc.state = { sats: null, error: null, status: 'connecting' }

      await renderLoaded()

      expect(screen.queryByText('sats')).toBeNull()
      expect(screen.queryByText('Balance unavailable')).toBeNull()
    })
  })

  describe('connection details', () => {
    const reveal = () =>
      screen.getByRole('button', { name: 'Show connection details' })

    it('keeps the wallet connection hidden until the user asks for it', async () => {
      await renderLoaded()

      expect(reveal()).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('Pubkey')).toBeNull()
      expect(screen.queryByText('wss://relay.one')).toBeNull()
      expect(screen.queryByText('Alby Hub')).toBeNull()
    })

    it('reveals the wallet name, pubkey and relays, and hides them again', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      await user.click(reveal())

      expect(screen.getByText('Alby Hub')).toBeInTheDocument()
      expect(screen.getByText('b889ff5b…b558e9d4')).toBeInTheDocument()
      expect(screen.getByText('Relays')).toBeInTheDocument()
      expect(screen.getByText('wss://relay.one')).toBeInTheDocument()
      expect(screen.getByText('wss://relay.two')).toBeInTheDocument()
      expect(
        screen.getByRole('link', { name: 'Manage wallets' })
      ).toHaveAttribute('href', '/admin/remote-wallets')

      await user.click(
        screen.getByRole('button', { name: 'Hide connection details' })
      )

      expect(screen.queryByText('Pubkey')).toBeNull()
      expect(screen.queryByText('wss://relay.one')).toBeNull()
    })

    it('never puts the connection secret on the page, revealed or not', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      expect(document.body).not.toHaveTextContent(SECRET)

      await user.click(reveal())

      expect(document.body).not.toHaveTextContent(SECRET)
      expect(document.body.innerHTML).not.toContain(SECRET)
    })

    it.each([
      ['connected', 'Connected'],
      ['disconnected', 'Disconnected'],
      ['connecting', 'Connecting…']
    ])('reports a %s wallet as "%s"', async (status, label) => {
      nwc.state = { sats: 1, error: null, status }
      const user = userEvent.setup()
      await renderLoaded()

      await user.click(reveal())

      expect(screen.getByText(label)).toBeInTheDocument()
    })

    it('says a connection string names no relay rather than listing nothing', async () => {
      const user = userEvent.setup()
      await renderLoaded(
        me({
          nwcString: `nostr+walletconnect://${WALLET_PUBKEY}?secret=${SECRET}`,
          nwcUpdatedAt: new Date(Date.now() - 5 * 60_000).toISOString()
        })
      )

      await user.click(reveal())

      const relay = screen.getByText('Relay')
      expect(relay).toBeInTheDocument()
      expect(screen.getByText('None')).toBeInTheDocument()
      expect(screen.queryByText('Name')).toBeNull()
      expect(screen.getByText('Updated')).toBeInTheDocument()
    })
  })

  describe('payment notifications', () => {
    it('announces an incoming payment with its amount', async () => {
      await renderLoaded()

      nwc.onTransaction!(tx({ description: 'Coffee' }))

      expect(toast).toHaveBeenCalledWith(
        `Received ${(1500).toLocaleString()} sats`,
        expect.objectContaining({ description: 'Coffee' })
      )
    })

    it('announces an outgoing payment as sent, never as received', async () => {
      await renderLoaded()

      nwc.onTransaction!(tx({ type: 'outgoing', amountSats: 42 }))

      expect(toast).toHaveBeenCalledWith(
        'Sent 42 sats',
        expect.objectContaining({ description: 'Lightning payment sent' })
      )
    })

    it('describes an incoming payment that carries no memo', async () => {
      await renderLoaded()

      nwc.onTransaction!(tx({}))

      expect(toast).toHaveBeenCalledWith(
        expect.stringMatching(/^Received /),
        expect.objectContaining({ description: 'Lightning payment received' })
      )
    })
  })

  it('marks the wallet link busy once the user heads to the wallet view', async () => {
    const user = userEvent.setup()
    await renderLoaded()
    const link = screen.getByRole('link', { name: 'Switch to wallet view' })
    // There is no router here to follow the link.
    link.addEventListener('click', event => event.preventDefault())

    await user.click(link)

    expect(link).toHaveAttribute('aria-disabled', 'true')
    expect(within(link).getByText('Switch to wallet view')).toBeInTheDocument()
  })
})
