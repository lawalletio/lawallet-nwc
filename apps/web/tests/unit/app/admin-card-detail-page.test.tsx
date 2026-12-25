import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { respond, respondError, settle } from '@/tests/helpers/client-hooks'
import { nav, resetPage, signInAs } from '@/tests/helpers/admin-page'
import { createParamsPromise } from '@/tests/helpers/route-helpers'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))

// The dialogs and the master toggle have their own tests: here they only show
// what the page handed them.
vi.mock('@/components/admin/card-wipe-dialog', () => ({
  CardWipeDialog: ({
    open,
    uid,
    onConfirmDelete,
    deleting
  }: {
    open: boolean
    uid: string
    onConfirmDelete: () => void
    deleting: boolean
  }) =>
    open ? (
      <div role="dialog" aria-label="Reset the physical card">
        <span>Chip {uid}</span>
        <button onClick={onConfirmDelete} disabled={deleting}>
          Delete after reset
        </button>
      </div>
    ) : null
}))
vi.mock('@/components/admin/boltcard-qr-dialog', () => ({
  BoltcardQrDialog: ({ open, cardId }: { open: boolean; cardId: string }) =>
    open ? <div role="dialog" aria-label={`BoltCard QR of ${cardId}`} /> : null
}))
vi.mock('@/components/admin/card-activation-dialog', () => ({
  CardActivationDialog: ({
    open,
    cardId
  }: {
    open: boolean
    cardId: string
  }) =>
    open ? <div role="dialog" aria-label={`Activation of ${cardId}`} /> : null
}))
vi.mock('@/components/admin/master-card-toggle', () => ({
  MasterCardToggle: ({
    onSetKind
  }: {
    onSetKind: (kind: 'MASTER' | 'SIMPLE') => Promise<unknown>
  }) => <button onClick={() => void onSetKind('MASTER')}>Make master</button>
}))

import CardDetailPage from '@/app/admin/cards/[id]/page'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { Role } from '@/lib/auth/permissions'

const ID = 'card-1'
const CARD = `/api/cards/${ID}`
const TXS = `${CARD}/transactions`
const PUBKEY =
  'b889ff5b1513b641e2a139f661a661364979c5beee91842f8f0ef42ab558e9d4'

function apiCard(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    design: null,
    ntag424: null,
    createdAt: '2026-10-01T10:00:00.000Z',
    ...overrides
  }
}

const CHIP = { cid: '04A1B2C3D4E5F6', ctr: 7, createdAt: '2026-10-01' }

function tx(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tx-1',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    amountSats: 2100,
    status: 'success',
    error: null,
    walletType: 'NWC',
    bolt11: 'lnbc21u1examplebolt11',
    description: 'Coffee',
    paymentHash: 'ab'.repeat(32),
    ...overrides
  }
}

async function renderPage(id = ID) {
  await act(async () => {
    render(
      <Suspense fallback={null}>
        <CardDetailPage {...createParamsPromise({ id })} />
      </Suspense>
    )
  })
}

async function openDeleteConfirmation(
  user: ReturnType<typeof userEvent.setup>
) {
  await user.click(await screen.findByRole('button', { name: 'Delete card' }))
  return within(await screen.findByRole('alertdialog'))
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  toast.success.mockReset()
  toast.error.mockReset()
  respond('get', TXS, { items: [] })
})

describe('/admin/cards/[id]', () => {
  describe('loading the card', () => {
    it('says the card was not found for an id the server does not know, and offers no action on it', async () => {
      respondError('get', '/api/cards/ghost', 404, 'Card not found')
      await renderPage('ghost')

      expect(await screen.findByText('Card not found')).toBeInTheDocument()
      expect(screen.queryByText('Card information')).toBeNull()
      expect(screen.queryByRole('tab', { name: /Settings/ })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Delete card' })).toBeNull()
    })

    it('shows an error with a retry when the card fails to load, not "Card not found"', async () => {
      respondError('get', CARD, 500, 'database unavailable')
      await renderPage()

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(screen.queryByText('Card not found')).toBeNull()

      respond('get', CARD, apiCard())
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
      expect(await screen.findByText('Unpaired')).toBeInTheDocument()
    })

    it('shows a paired, used master card with its holder, design and chip', async () => {
      respond(
        'get',
        CARD,
        apiCard({
          design: {
            id: 'design-9',
            description: 'Halving edition',
            imageUrl: 'https://img.example/halving.png',
            createdAt: '2026-09-01T00:00:00.000Z'
          },
          ntag424: CHIP,
          otc: 'otc-123',
          pubkey: PUBKEY,
          username: 'satoshi',
          kind: 'MASTER'
        })
      )
      await renderPage()

      expect(await screen.findByText('Paired')).toBeInTheDocument()
      expect(screen.getByText('Used')).toBeInTheDocument()
      expect(screen.getByText('Master')).toBeInTheDocument()
      expect(screen.getByText('satoshi')).toBeInTheDocument()
      expect(
        screen.getByRole('link', { name: 'Halving edition' })
      ).toHaveAttribute('href', '/admin/card-designs/design-9')
      expect(screen.getByText(CHIP.cid)).toBeInTheDocument()
      expect(screen.getByText('otc-123')).toBeInTheDocument()
      expect(
        screen.getByText(/Reset the physical card first to export its keys/)
      ).toBeInTheDocument()
    })

    it('shows an unpaired card without a design as unpaired and unused', async () => {
      respond('get', CARD, apiCard())
      await renderPage()

      expect(await screen.findByText('Unpaired')).toBeInTheDocument()
      expect(screen.getByText('Not paired')).toBeInTheDocument()
      expect(screen.getByText('None')).toBeInTheDocument()
      expect(screen.queryByText('Used')).toBeNull()
      expect(screen.queryByText('Card chip (NTAG424)')).toBeNull()
      expect(
        screen.getByText(
          'Pair this card to a user before making it their master card.'
        )
      ).toBeInTheDocument()
    })

    it('shows a blocked card as blocked and refuses to mint an activation link for it', async () => {
      respond('get', CARD, apiCard({ blocked: true, pubkey: PUBKEY }))
      await renderPage()

      expect(await screen.findByText('Blocked')).toBeInTheDocument()
      expect(screen.queryByText('Paired')).toBeNull()
      expect(
        screen.getByRole('button', { name: 'Activation URL' })
      ).toBeDisabled()
      expect(
        screen.getByText('This card is blocked and can no longer be activated.')
      ).toBeInTheDocument()
      expect(
        screen.getByText('This card is blocked and cannot be the master card.')
      ).toBeInTheDocument()
    })
  })

  describe('a role without cards:write', () => {
    it('sees the card but no activation, master, BoltCard QR or delete control', async () => {
      signInAs(Role.VIEWER)
      respond('get', CARD, apiCard({ ntag424: CHIP, pubkey: PUBKEY }))
      await renderPage()

      expect(await screen.findByText('Card chip (NTAG424)')).toBeInTheDocument()
      expect(screen.getByText(CHIP.cid)).toBeInTheDocument()
      for (const name of [
        'Activation URL',
        'Make master',
        'BoltCard QR',
        'Delete card'
      ]) {
        expect(screen.queryByRole('button', { name })).toBeNull()
      }
      expect(screen.queryByText('Danger zone')).toBeNull()
    })
  })

  describe('card actions', () => {
    it('opens the activation dialog for this card', async () => {
      respond('get', CARD, apiCard())
      const user = userEvent.setup()
      await renderPage()

      await user.click(
        await screen.findByRole('button', { name: 'Activation URL' })
      )

      expect(
        screen.getByRole('dialog', { name: `Activation of ${ID}` })
      ).toBeInTheDocument()
    })

    it('opens the BoltCard QR for a chipped card', async () => {
      respond('get', CARD, apiCard({ ntag424: CHIP }))
      const user = userEvent.setup()
      await renderPage()

      await user.click(
        await screen.findByRole('button', { name: 'BoltCard QR' })
      )

      expect(
        screen.getByRole('dialog', { name: `BoltCard QR of ${ID}` })
      ).toBeInTheDocument()
    })

    it('promotes the card to master through the card endpoint', async () => {
      respond('get', CARD, apiCard({ pubkey: PUBKEY }))
      const patches = respond(
        'patch',
        CARD,
        apiCard({ pubkey: PUBKEY, kind: 'MASTER' })
      )
      const user = userEvent.setup()
      await renderPage()

      await user.click(
        await screen.findByRole('button', { name: 'Make master' })
      )

      await waitFor(() =>
        expect(patches.map(r => r.body)).toEqual([{ kind: 'MASTER' }])
      )
    })
  })

  describe('deleting the card', () => {
    it('asks for confirmation and deletes nothing until it is given', async () => {
      respond('get', CARD, apiCard())
      const deletes = respond('delete', CARD, { message: 'ok', cardId: ID })
      const user = userEvent.setup()
      await renderPage()

      const dialog = await openDeleteConfirmation(user)

      expect(
        dialog.getByRole('heading', { name: 'Delete this card?' })
      ).toBeInTheDocument()
      await settle()
      expect(deletes).toHaveLength(0)

      await user.click(dialog.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await settle()
      expect(deletes).toHaveLength(0)
      expect(nav.router.push).not.toHaveBeenCalled()
    })

    it('sends one delete once confirmed and returns to the cards list', async () => {
      respond('get', CARD, apiCard())
      const deletes = respond('delete', CARD, { message: 'ok', cardId: ID })
      const user = userEvent.setup()
      await renderPage()

      const dialog = await openDeleteConfirmation(user)
      await user.click(dialog.getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(nav.router.push).toHaveBeenCalledWith('/admin/cards')
      )
      expect(deletes).toHaveLength(1)
      expect(deletes[0].method).toBe('DELETE')
      expect(toast.success).toHaveBeenCalledWith('Card deleted')
    })

    it("shows the server's message when the delete is refused and keeps the card on screen", async () => {
      respond('get', CARD, apiCard())
      const deletes = respondError(
        'delete',
        CARD,
        409,
        'Card has a pending payment'
      )
      const user = userEvent.setup()
      await renderPage()

      const dialog = await openDeleteConfirmation(user)
      await user.click(dialog.getByRole('button', { name: 'Delete' }))

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Card has a pending payment')
      )
      expect(deletes).toHaveLength(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(nav.router.push).not.toHaveBeenCalled()
      expect(screen.getByText('Card information')).toBeInTheDocument()
      expect(screen.getByText(ID)).toBeInTheDocument()
    })

    it('makes the operator go through the physical reset before a chipped card is deleted', async () => {
      respond('get', CARD, apiCard({ ntag424: CHIP }))
      const deletes = respond('delete', CARD, { message: 'ok', cardId: ID })
      const user = userEvent.setup()
      await renderPage()

      await user.click(
        await screen.findByRole('button', { name: 'Delete card' })
      )

      const reset = within(
        screen.getByRole('dialog', { name: 'Reset the physical card' })
      )
      expect(reset.getByText(`Chip ${CHIP.cid}`)).toBeInTheDocument()
      expect(screen.queryByRole('alertdialog')).toBeNull()
      await settle()
      expect(deletes).toHaveLength(0)

      await user.click(
        reset.getByRole('button', { name: 'Delete after reset' })
      )

      await waitFor(() =>
        expect(nav.router.push).toHaveBeenCalledWith('/admin/cards')
      )
      expect(deletes).toHaveLength(1)
    })
  })

  describe('transactions', () => {
    async function openTransactions(items: unknown[]) {
      respond('get', CARD, apiCard({ pubkey: PUBKEY }))
      respond('get', TXS, { items })
      const user = userEvent.setup()
      await renderPage()
      await user.click(await screen.findByRole('tab', { name: /Transactions/ }))
      return user
    }

    const rowOf = (text: string) =>
      within(screen.getByText(text).closest('tr') as HTMLElement)

    it('says there are none yet for a card that was never tapped', async () => {
      await openTransactions([])

      expect(
        await screen.findByText('No transactions yet.')
      ).toBeInTheDocument()
      expect(screen.queryByRole('table')).toBeNull()
    })

    it('does not say there are none when they could not be read', async () => {
      respond('get', CARD, apiCard({ pubkey: PUBKEY }))
      respondError('get', TXS, 500, 'database unavailable')
      const user = userEvent.setup()
      await renderPage()
      await user.click(await screen.findByRole('tab', { name: /Transactions/ }))

      expect(
        await screen.findByText('database unavailable')
      ).toBeInTheDocument()
      expect(screen.queryByText('No transactions yet.')).toBeNull()

      respond('get', TXS, { items: [] })
      await user.click(screen.getByRole('button', { name: 'Retry' }))
      expect(
        await screen.findByText('No transactions yet.')
      ).toBeInTheDocument()
    })

    it('shows a payment with an unknown outcome as resolving and a pending one as pending, never as paid or failed', async () => {
      await openTransactions([
        tx({
          id: 'u',
          amountSats: 111,
          status: 'failed',
          paymentStatus: 'UNKNOWN'
        }),
        tx({
          id: 'p',
          amountSats: 222,
          status: 'success',
          paymentStatus: 'PENDING'
        })
      ])

      expect((await rowOf('111')).getByText('Resolving')).toBeInTheDocument()
      expect(rowOf('222').getByText('Pending')).toBeInTheDocument()
      expect(screen.queryByText('Paid')).toBeNull()
      expect(screen.queryByText('Failed')).toBeNull()
    })

    it('labels settled, rejected and legacy rows by their final state', async () => {
      await openTransactions([
        tx({ id: 'a', amountSats: 1, paymentStatus: 'SUCCEEDED' }),
        tx({
          id: 'b',
          amountSats: 2,
          paymentStatus: 'REJECTED',
          status: 'failed'
        }),
        tx({ id: 'c', amountSats: 3, status: 'failed' }),
        tx({ id: 'd', amountSats: 4, status: 'success' }),
        tx({ id: 'e', amountSats: null })
      ])

      await screen.findByRole('table')
      const labels = screen
        .getAllByRole('row')
        .slice(1)
        .map(row => within(row).getAllByRole('cell')[2].textContent)
      expect(labels).toEqual(['Paid', 'Rejected', 'Failed', 'Paid', 'Paid'])
      expect(
        within(screen.getAllByRole('row')[5]).getAllByRole('cell')[1]
      ).toHaveTextContent('—')
    })

    it('opens the invoice, hash and failure reason of a transaction', async () => {
      const user = await openTransactions([
        tx({
          status: 'failed',
          paymentStatus: 'REJECTED',
          error: 'Insufficient balance'
        })
      ])

      await user.click(await screen.findByRole('button', { name: 'Details' }))

      const dialog = within(
        await screen.findByRole('dialog', { name: 'Transaction details' })
      )
      expect(dialog.getByText('Rejected')).toBeInTheDocument()
      expect(dialog.getByText('Coffee')).toBeInTheDocument()
      expect(dialog.getByText('NWC')).toBeInTheDocument()
      expect(dialog.getByText('ab'.repeat(32))).toBeInTheDocument()
      expect(dialog.getByText('lnbc21u1examplebolt11')).toBeInTheDocument()
      expect(dialog.getByText('Insufficient balance')).toBeInTheDocument()
    })

    it('copies the payment hash, and says so when the browser refuses', async () => {
      const user = await openTransactions([tx()])
      const writeText = vi.spyOn(navigator.clipboard, 'writeText')
      await user.click(await screen.findByRole('button', { name: 'Details' }))
      const dialog = within(
        await screen.findByRole('dialog', { name: 'Transaction details' })
      )
      const [copyHash] = dialog.getAllByRole('button', { name: 'Copy' })

      await user.click(copyHash)
      expect(writeText).toHaveBeenCalledWith('ab'.repeat(32))
      expect(toast.error).not.toHaveBeenCalled()

      writeText.mockRejectedValue(new Error('denied'))
      await user.click(copyHash)
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith('Copy failed')
      )
    })
  })
})
