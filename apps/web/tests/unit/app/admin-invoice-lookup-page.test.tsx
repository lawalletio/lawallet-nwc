import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http } from 'msw'
import { server } from '@/tests/mocks/server'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { SESSION_PUBKEY } from '@/tests/helpers/admin-session'
import { signedInvoice } from '@/tests/helpers/bolt11'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

// No camera here: the scanner hands over whatever the test "scanned".
const scanner = vi.hoisted(() => ({ text: '' }))
vi.mock('@/components/ui/qr-scanner', () => ({
  QRScanner: ({ onScan }: { onScan: (text: string) => void }) => (
    <button onClick={() => onScan(scanner.text)}>Scan a code</button>
  )
}))

import InvoiceLookupPage from '@/app/admin/tools/invoice-lookup/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Permission, Role } from '@/lib/auth/permissions'
import { truncateNpub } from '@/lib/client/format'

const LOOKUP = '/api/admin/tools/invoice'
const NODE_KEY = `02${'ab'.repeat(32)}`
const PUBKEY =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'
const SWAPPER = 'cd'.repeat(32)
/** The lookup waits 250 ms after the last keystroke. */
const SLOW = { timeout: 3000 }

function found(
  invoice: { bolt11: string; paymentHash: string },
  overrides: Record<string, unknown> = {}
) {
  return {
    invoice: invoice.bolt11,
    decoded: { paymentHash: invoice.paymentHash, payeeNodeKey: NODE_KEY },
    isLocal: false,
    local: { invoice: null, cardPayments: [], swaps: [] },
    node: null,
    ...overrides
  }
}

function received(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    purpose: 'LUD16_PAYMENT',
    status: 'PAID',
    amountSats: 1000,
    description: null,
    metadata: { comment: 'gracias' },
    preimage: 'ee'.repeat(32),
    expiresAt: null,
    paidAt: '2026-10-01T10:00:00.000Z',
    createdAt: '2026-10-01T09:59:00.000Z',
    zapReceiptEventId: 'zap-event-1',
    user: { id: 'u-1', pubkey: PUBKEY, role: 'USER', primaryAddress: 'alice' },
    remoteWallet: { id: 'w-1', name: 'Main', type: 'NWC', status: 'ACTIVE' },
    proxyPayment: null,
    ...overrides
  }
}

async function paste(text: string) {
  const user = userEvent.setup()
  render(<InvoiceLookupPage />)
  await user.click(screen.getByRole('textbox', { name: 'Lightning invoice' }))
  await user.paste(text)
  return user
}

const section = (title: string) =>
  // CardTitle → title row → heading column → CardHeader → Card
  within(
    screen.getByText(title).parentElement!.parentElement!.parentElement!
      .parentElement!
  )

beforeEach(() => {
  clearApiCache()
  resetPage()
  scanner.text = ''
})

describe('/admin/tools/invoice-lookup', () => {
  describe('what was pasted', () => {
    it('explains what happens and looks nothing up while the box is empty', async () => {
      const lookups = respond('get', LOOKUP, {})
      render(<InvoiceLookupPage />)

      expect(
        screen.getByText(/Decoding happens in your browser/)
      ).toBeInTheDocument()
      await settle(350)
      expect(lookups).toHaveLength(0)
    })

    it('says the text is not an invoice and never sends it to the server', async () => {
      const lookups = respond('get', LOOKUP, {})
      await paste('lnbc1notaninvoice')

      expect(
        screen.getByText(
          'Not a valid bolt11 invoice — check that it was pasted whole.'
        )
      ).toBeInTheDocument()
      expect(
        screen.getByRole('textbox', { name: 'Lightning invoice' })
      ).toHaveAttribute('aria-invalid', 'true')
      await settle(350)
      expect(lookups).toHaveLength(0)
    })

    it('decodes amount, description and expiry in the browser before the server answers', async () => {
      const invoice = signedInvoice({ sats: 1000 })
      server.use(http.get(`*${LOOKUP}`, () => new Promise(() => {})))
      await paste(invoice.bolt11)

      expect(screen.getByText('1,000 sats')).toBeInTheDocument()
      expect(screen.getByText('withdraw link test')).toBeInTheDocument()
      expect(screen.getByText('Unexpired')).toBeInTheDocument()
      expect(screen.getByText('Looking up…')).toBeInTheDocument()
      expect(screen.getByText(invoice.paymentHash)).toBeInTheDocument()
      expect(screen.queryByText('Signature verified')).toBeNull()
    })

    it('marks an invoice past its expiry as expired', async () => {
      const invoice = signedInvoice({ expirySeconds: 60, ageSeconds: 3600 })
      respond('get', LOOKUP, found(invoice))
      await paste(invoice.bolt11)

      expect(screen.getAllByText(/^Expired/)[0]).toBeInTheDocument()
      expect(screen.queryByText('Unexpired')).toBeNull()
    })

    it('shows an amountless invoice as payable for any amount', async () => {
      const invoice = signedInvoice({ sats: null })
      respond('get', LOOKUP, found(invoice))
      await paste(invoice.bolt11)

      expect(screen.getByText('Any amount')).toBeInTheDocument()
    })

    it('looks the invoice up once, lower-cased and without its lightning: prefix', async () => {
      const invoice = signedInvoice()
      const lookups = respond('get', LOOKUP, found(invoice))
      await paste(`lightning:${invoice.bolt11.toUpperCase()}`)

      expect(
        await screen.findByText('No local records', undefined, SLOW)
      ).toBeInTheDocument()
      expect(lookups.map(r => r.path)).toEqual([
        `${LOOKUP}?invoice=${invoice.bolt11}`
      ])
    })

    it('looks up a scanned invoice the same way as a pasted one', async () => {
      const invoice = signedInvoice()
      const lookups = respond('get', LOOKUP, found(invoice))
      scanner.text = invoice.bolt11
      const user = userEvent.setup()
      render(<InvoiceLookupPage />)

      await user.click(screen.getByRole('button', { name: 'Scan a code' }))

      expect(
        await screen.findByText('No local records', undefined, SLOW)
      ).toBeInTheDocument()
      expect(lookups).toHaveLength(1)
    })

    it('goes back to Tools from the phone top bar', async () => {
      nav.isMobile = true
      const user = userEvent.setup()
      render(<InvoiceLookupPage />)

      await user.click(screen.getByRole('button', { name: /back/i }))

      expect(nav.router.push).toHaveBeenCalledWith('/admin/tools')
    })
  })

  describe('what the server knows', () => {
    it('shows who an invoice minted here belongs to, its wallet and its proof of payment', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          isLocal: true,
          local: { invoice: received(), cardPayments: [], swaps: [] }
        })
      )
      await paste(invoice.bolt11)

      await screen.findByText('Received here', undefined, SLOW)
      const here = section('Received here')
      expect(screen.getByText('Local · Paid')).toBeInTheDocument()
      expect(screen.getByText('Signature verified')).toBeInTheDocument()
      expect(here.getByRole('link', { name: 'alice · User' })).toHaveAttribute(
        'href',
        `/admin/users/${PUBKEY}`
      )
      expect(
        here.getByRole('link', { name: 'Main · NWC · Active' })
      ).toHaveAttribute('href', '/admin/remote-wallets/w-1')
      expect(here.getByText('Lud16 payment')).toBeInTheDocument()
      expect(here.getByText('ee'.repeat(32))).toBeInTheDocument()
      expect(here.getByText('zap-event-1')).toBeInTheDocument()
      expect(here.getByText('{"comment":"gracias"}')).toBeInTheDocument()
      expect(here.queryByText('Proxy forward')).toBeNull()
      expect(screen.queryByText('No local records')).toBeNull()
    })

    it('shows where a proxied invoice was forwarded and why the forward failed', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          isLocal: true,
          local: {
            invoice: received({
              status: 'PENDING',
              user: null,
              remoteWallet: null,
              metadata: null,
              proxyPayment: {
                status: 'FAILED',
                destination: 'cold@other.example',
                sourcePreimage: 'aa'.repeat(32),
                forwardedAt: null,
                lastError: 'no route'
              }
            }),
            cardPayments: [],
            swaps: []
          }
        })
      )
      await paste(invoice.bolt11)

      expect(
        await screen.findByText('Failed → cold@other.example', undefined, SLOW)
      ).toBeInTheDocument()
      expect(screen.getByText('Local · Pending')).toBeInTheDocument()
      expect(screen.getByText('aa'.repeat(32))).toBeInTheDocument()
      expect(screen.getByText('no route')).toBeInTheDocument()
      expect(section('Received here').queryByText('User')).toBeNull()
      expect(section('Received here').queryByText('Wallet')).toBeNull()
    })

    it('shows each card attempt and swap for an invoice with its outcome', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          local: {
            invoice: null,
            cardPayments: [
              {
                id: 'cp-1',
                walletId: 'w-9',
                amountMsats: '1000000',
                status: 'SUCCEEDED',
                transport: 'DIRECT',
                preimage: 'bb'.repeat(32),
                feesPaidMsats: 1500,
                errorCode: null,
                createdAt: '2026-10-01T10:00:00.000Z',
                resolvedAt: null,
                card: {
                  id: 'card-7',
                  title: null,
                  username: null,
                  user: {
                    id: 'u-2',
                    pubkey: PUBKEY,
                    role: 'OPERATOR',
                    primaryAddress: null
                  }
                }
              },
              {
                id: 'cp-2',
                walletId: 'w-9',
                amountMsats: '1000000',
                status: 'UNKNOWN',
                transport: 'LISTENER',
                preimage: null,
                feesPaidMsats: null,
                errorCode: 'TIMEOUT',
                createdAt: '2026-10-01T10:00:00.000Z',
                resolvedAt: null,
                card: {
                  id: 'card-8',
                  title: 'Bar tab',
                  username: null,
                  user: null
                }
              }
            ],
            swaps: [
              {
                id: 'swap-3',
                provider: 'WAPU',
                status: 'PAID',
                amountArs: '15000',
                destination: 'alias.mp',
                paidAt: '2026-10-01T10:00:00.000Z',
                createdAt: '2026-10-01T09:00:00.000Z',
                user: {
                  id: 'u-3',
                  pubkey: SWAPPER,
                  role: 'USER',
                  primaryAddress: 'bob'
                }
              }
            ]
          }
        })
      )
      await paste(invoice.bolt11)

      await screen.findByText('Paid from here', undefined, SLOW)
      const paid = section('Paid from here')
      expect(screen.getByText('External')).toBeInTheDocument()
      expect(
        paid.getByRole('link', { name: 'card-7 · Succeeded · DIRECT' })
      ).toHaveAttribute('href', '/admin/cards/card-7')
      // An attempt whose outcome is unknown is not among the payers.
      const other = section('Other attempts')
      expect(
        other.getByRole('link', { name: 'Bar tab · Unknown · LISTENER' })
      ).toHaveAttribute('href', '/admin/cards/card-8')
      expect(other.getByText('TIMEOUT')).toBeInTheDocument()
      expect(paid.queryByText(/Bar tab/)).toBeNull()
      expect(
        paid.getByRole('link', { name: `${truncateNpub(PUBKEY)} · Operator` })
      ).toHaveAttribute('href', `/admin/users/${PUBKEY}`)
      expect(paid.getAllByRole('link', { name: 'w-9' })[0]).toHaveAttribute(
        'href',
        '/admin/remote-wallets/w-9'
      )
      expect(paid.getByText('1.5 sats')).toBeInTheDocument()
      expect(paid.getByText('bb'.repeat(32))).toBeInTheDocument()
      expect(
        paid.getByText('WAPU · Paid · ARS 15000 → alias.mp')
      ).toBeInTheDocument()
      expect(paid.getByRole('link', { name: 'bob · User' })).toHaveAttribute(
        'href',
        `/admin/users/${SWAPPER}`
      )
      expect(screen.queryByText('Received here')).toBeNull()
    })

    it('does not say a card paid the invoice when its only attempt failed', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          local: {
            invoice: null,
            cardPayments: [
              {
                id: 'cp-1',
                walletId: 'w-9',
                amountMsats: '1000000',
                status: 'REJECTED',
                transport: 'DIRECT',
                preimage: null,
                feesPaidMsats: null,
                errorCode: 'NO_ROUTE',
                createdAt: '2026-10-01T10:00:00.000Z',
                resolvedAt: '2026-10-01T10:00:01.000Z',
                card: {
                  id: 'card-7',
                  title: null,
                  username: null,
                  user: null
                }
              }
            ],
            swaps: []
          }
        })
      )
      await paste(invoice.bolt11)
      await screen.findByText('External', undefined, SLOW)

      expect(screen.queryByText(/that paid this invoice/)).toBeNull()
      expect(
        section('Other attempts').getByText('card-7 · Rejected · DIRECT')
      ).toBeInTheDocument()
    })

    it('lists a delivered swap as a payer even when its payment has no date', async () => {
      const invoice = signedInvoice()
      const swap = {
        id: 'swap-3',
        provider: 'WAPU',
        status: 'EXPIRED',
        amountArs: '15000',
        destination: 'alias.mp',
        paidAt: null,
        createdAt: '2026-10-01T09:00:00.000Z',
        user: null
      }
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          local: {
            invoice: null,
            cardPayments: [],
            swaps: [
              swap,
              {
                ...swap,
                id: 'swap-4',
                status: 'COMPLETED',
                destination: 'done.mp'
              }
            ]
          }
        })
      )
      await paste(invoice.bolt11)

      await screen.findByText('Paid from here', undefined, SLOW)
      expect(
        section('Paid from here').getByText(/→ done\.mp/)
      ).toBeInTheDocument()
      const other = section('Other attempts')
      expect(other.getByText(/→ alias\.mp/)).toBeInTheDocument()
      expect(other.queryByText(/→ done\.mp/)).toBeNull()
    })

    it('links wallets and swaps only for whoever can open them', async () => {
      const invoice = signedInvoice()
      const swap = {
        id: 'swap-3',
        provider: 'WAPU',
        status: 'EXPIRED',
        amountArs: '15000',
        destination: 'alias.mp',
        paidAt: null,
        createdAt: '2026-10-01T09:00:00.000Z',
        user: { id: 'u-3', pubkey: SWAPPER, role: 'USER', primaryAddress: null }
      }
      const reader = { ...swap.user, pubkey: SESSION_PUBKEY }
      const payment = {
        id: 'cp-1',
        walletId: 'w-9',
        amountMsats: '1000000',
        status: 'SUCCEEDED',
        transport: 'DIRECT',
        preimage: null,
        feesPaidMsats: null,
        errorCode: null,
        createdAt: '2026-10-01T10:00:00.000Z',
        resolvedAt: null,
        card: { id: 'card-7', title: null, username: null, user: swap.user }
      }
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          isLocal: true,
          local: {
            invoice: received(),
            cardPayments: [payment],
            swaps: [
              swap,
              { ...swap, id: 'swap-4', destination: 'mine.mp', user: reader }
            ]
          }
        })
      )
      signInAs(Role.VIEWER)
      await paste(invoice.bolt11)

      await screen.findByText('Received here', undefined, SLOW)
      expect(screen.getByText('Main · NWC · Active').closest('a')).toBeNull()
      // A swap opens for its owner alone, and an unpaid one paid nothing.
      const other = section('Other attempts')
      expect(other.getByText(/→ alias\.mp/).closest('a')).toBeNull()
      expect(other.getByRole('link', { name: /→ mine\.mp/ })).toHaveAttribute(
        'href',
        '/admin/swaps/swap-4'
      )
      // Whoever reads cards can open the card, but not the wallet that paid.
      const paid = section('Paid from here')
      expect(paid.getByRole('link', { name: /card-7/ })).toBeInTheDocument()
      expect(paid.getByText('w-9').closest('a')).toBeNull()
      expect(paid.queryByText(/→/)).toBeNull()
    })

    it('names the card that paid without a link when the session may not read cards', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          local: {
            invoice: null,
            cardPayments: [
              {
                id: 'cp-1',
                walletId: 'w-9',
                amountMsats: '1000000',
                status: 'SUCCEEDED',
                transport: 'DIRECT',
                preimage: null,
                feesPaidMsats: null,
                errorCode: null,
                createdAt: '2026-10-01T10:00:00.000Z',
                resolvedAt: null,
                card: { id: 'card-7', title: null, username: null, user: null }
              }
            ],
            swaps: []
          }
        })
      )
      signInAs(Role.ADMIN, {
        isAuthorized: permission => permission !== Permission.CARDS_READ
      })
      await paste(invoice.bolt11)

      await screen.findByText('Paid from here', undefined, SLOW)
      const paid = section('Paid from here')
      expect(paid.getByText(/^card-7/).closest('a')).toBeNull()
      expect(paid.getByRole('link', { name: 'w-9' })).toBeInTheDocument()
    })

    it('shows the public node behind an external invoice', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          node: {
            alias: 'ACINQ',
            color: '#49daaa',
            addresses: ['3.33.236.230:9735'],
            lastUpdate: '2026-10-01T10:00:00.000Z',
            capacitySats: '250000000',
            capacityRank: 4,
            channels: 1200,
            channelsRank: 7,
            socials: { website: 'acinq.co', twitter: '@acinq_co' },
            url: `https://amboss.space/node/${NODE_KEY}`
          }
        })
      )
      await paste(invoice.bolt11)

      await screen.findByText('ACINQ', undefined, SLOW)
      const node = section('ACINQ')
      expect(node.getByRole('link', { name: 'Amboss' })).toHaveAttribute(
        'href',
        `https://amboss.space/node/${NODE_KEY}`
      )
      expect(node.getByText('250,000,000 sats · rank #4')).toBeInTheDocument()
      expect(node.getByText('1200 · rank #7')).toBeInTheDocument()
      expect(node.getByText('3.33.236.230:9735')).toBeInTheDocument()
      expect(node.getByText('acinq.co')).toBeInTheDocument()
      expect(screen.getByText(NODE_KEY)).toBeInTheDocument()
      expect(screen.queryByText('No local records')).toBeNull()
    })

    it('says why the payee node could not be described, and shows a bare node without ranks', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          node: { error: 'Node not found on Amboss (private or unannounced)' }
        })
      )
      const user = await paste(invoice.bolt11)

      expect(
        await screen.findByText(
          'Node not found on Amboss (private or unannounced)',
          undefined,
          SLOW
        )
      ).toBeInTheDocument()

      const other = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(other, {
          node: {
            alias: null,
            color: null,
            addresses: [],
            lastUpdate: null,
            capacitySats: '5000',
            capacityRank: null,
            channels: 2,
            channelsRank: null,
            socials: null,
            url: 'https://amboss.space/node/x'
          }
        })
      )
      await user.clear(
        screen.getByRole('textbox', { name: 'Lightning invoice' })
      )
      await user.paste(other.bolt11)

      expect(
        await screen.findByText('5,000 sats', undefined, SLOW)
      ).toBeInTheDocument()
      expect(
        screen.getByText('External invoice — public data from Amboss.')
      ).toBeInTheDocument()
      expect(screen.queryByText('Addresses')).toBeNull()
    })

    it('says nothing here references an invoice nobody on this instance touched', async () => {
      const invoice = signedInvoice()
      respond(
        'get',
        LOOKUP,
        found(invoice, {
          decoded: { paymentHash: invoice.paymentHash, payeeNodeKey: null }
        })
      )
      await paste(invoice.bolt11)

      expect(
        await screen.findByText(
          'Nothing on this instance references this invoice.',
          undefined,
          SLOW
        )
      ).toBeInTheDocument()
      expect(screen.getByText('External')).toBeInTheDocument()
      expect(screen.queryByText('Signature verified')).toBeNull()
      expect(screen.queryByText('Payee node')).toBeNull()
    })
  })

  describe('when the lookup goes wrong', () => {
    it("shows the server's error, stops the spinner and keeps what was decoded locally", async () => {
      const invoice = signedInvoice()
      respondError('get', LOOKUP, 503, 'Database unavailable')
      await paste(invoice.bolt11)

      expect(
        await screen.findByText('Database unavailable', undefined, SLOW)
      ).toBeInTheDocument()
      expect(screen.queryByText('Looking up…')).toBeNull()
      expect(screen.queryByText('Local · Paid')).toBeNull()
      expect(screen.queryByText('External')).toBeNull()
      expect(screen.getByText('1,000 sats')).toBeInTheDocument()
      expect(screen.getByText(invoice.paymentHash)).toBeInTheDocument()
    })

    it('never shows records that belong to a different invoice than the one in the box', async () => {
      const pasted = signedInvoice()
      const other = signedInvoice()
      const lookups = respond(
        'get',
        LOOKUP,
        found(other, {
          isLocal: true,
          local: { invoice: received(), cardPayments: [], swaps: [] }
        })
      )
      await paste(pasted.bolt11)

      await waitFor(() => expect(lookups).toHaveLength(1), SLOW)
      await settle(100)
      expect(screen.queryByText('Received here')).toBeNull()
      expect(screen.queryByText('Local · Paid')).toBeNull()
      expect(screen.getByText('Looking up…')).toBeInTheDocument()
    })
  })
})
