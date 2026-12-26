import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { RemoveWalletDialog } from '@/components/admin/remove-wallet-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import type {
  RemoteWalletData,
  UnresolvedPayments
} from '@/lib/client/hooks/use-remote-wallets'

const wallet = {
  id: 'w1',
  name: 'Alby Hub',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false,
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
  diedAt: null
} as RemoteWalletData

/**
 * Answers each DELETE with the next thing to confirm, a balance or a number of
 * unresolved payments, or 204 for `done`.
 */
function answerWith(
  ...answers: Array<
    | number
    | null
    | 'done'
    | (Partial<UnresolvedPayments> & { unresolved: number })
  >
) {
  const seen: Array<{
    url: string
    confirmed: string | null
    unresolved: string | null
  }> = []
  server.use(
    http.delete('*/api/remote-wallets/w1', ({ request }) => {
      const answer = answers[seen.length]
      seen.push({
        url: new URL(request.url).search,
        confirmed: request.headers.get('x-confirm-balance'),
        unresolved: request.headers.get('x-confirm-unresolved')
      })
      if (answer === 'done') return new HttpResponse(null, { status: 204 })
      return HttpResponse.json(
        {
          success: false,
          error: {
            message: 'Refused',
            code: 'CONFLICT',
            details:
              answer && typeof answer === 'object'
                ? {
                    reason: 'UNRESOLVED_PAYMENTS',
                    unknownResult: answer.unresolved,
                    notForwarded: 0,
                    cards: 0,
                    ...answer
                  }
                : { reason: 'BALANCE_NOT_CONFIRMED', balanceSats: answer }
          }
        },
        { status: 409 }
      )
    })
  )
  return seen
}

function open(permanent = false) {
  const onRemoved = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <RemoveWalletDialog
      wallet={wallet}
      permanent={permanent}
      open
      onOpenChange={onOpenChange}
      onRemoved={onRemoved}
    />
  )
  return { user: userEvent.setup(), onRemoved, onOpenChange }
}

type Address = {
  username: string
  isPrimary?: boolean
  mode?: string
  on?: string | null
  nwcMode?: string
}
type Card = { on?: string | null; disabled?: boolean; blocked?: boolean }

/** The caller's addresses and cards; `on` is the wallet each one is tied to. */
function serve(addresses: Address[], cards: Card[] = []) {
  respond(
    'get',
    '/api/wallet/addresses',
    addresses.map(({ on = null, ...address }) => ({
      isPrimary: false,
      mode: 'CUSTOM_NWC',
      nwcMode: 'SEND_RECEIVE',
      ...address,
      remoteWalletId: on,
      remoteWalletName: on === 'w1' ? 'Alby Hub' : 'Main'
    }))
  )
  respond(
    'get',
    '/api/wallet/cards',
    cards.map(({ on = null, ...card }, i) => ({
      id: `c${i}`,
      design: { id: 'd', imageUrl: '', description: '' },
      createdAt: '2026-10-01T10:00:00.000Z',
      ...card,
      remoteWalletId: on
    }))
  )
}
const PRIMARY = { username: 'ana', isPrimary: true, on: 'main' }

const button = async (name: string) => {
  const found = await screen.findByRole('button', { name })
  await waitFor(() => expect(found).toBeEnabled())
  return found
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
  serve([PRIMARY])
})

describe('RemoveWalletDialog', () => {
  it('says what the wallet holds before removing it anyway', async () => {
    const seen = answerWith(1234, 'done')
    const { user, onRemoved } = open()

    await user.click(await button('Delete'))
    expect(await screen.findByText(/still holds 1,234 sats/)).toBeVisible()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(await button('Remove anyway'))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(seen.map(s => s.confirmed)).toEqual([null, '1234'])
  })

  it('says when the balance is unknown', async () => {
    const seen = answerWith(null, 'done')
    const { user, onRemoved } = open(true)

    await user.click(await button('Remove permanently'))
    expect(await screen.findByText(/did not answer/)).toBeVisible()

    await user.click(await button('Remove anyway'))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(seen).toMatchObject([
      { url: '?permanent=true', confirmed: null },
      { url: '?permanent=true', confirmed: 'unknown' }
    ])
  })

  it('asks again when the balance changed meanwhile', async () => {
    answerWith(1234, 5000)
    const { user, onRemoved } = open()

    await user.click(await button('Delete'))
    await user.click(await button('Remove anyway'))

    expect(await screen.findByText(/still holds 5,000 sats/)).toBeVisible()
    expect(onRemoved).not.toHaveBeenCalled()
  })

  it('asks about payments with no result apart from the balance', async () => {
    const seen = answerWith({ unresolved: 1 }, null, { unresolved: 2 }, 'done')
    const { user, onRemoved } = open()

    await user.click(await button('Delete'))
    expect(
      await screen.findByText(/^1 payment or .* It stays that way/)
    ).toBeVisible()
    expect(screen.queryByText(/did not answer/)).toBeNull()

    // The first yes says nothing about the balance.
    await user.click(await button('Remove anyway'))
    expect(await screen.findByText(/did not answer/)).toBeVisible()

    // Another one got old meanwhile.
    await user.click(await button('Remove anyway'))
    expect(
      await screen.findByText(/^2 payments or .* They stay that way/)
    ).toBeVisible()
    expect(onRemoved).not.toHaveBeenCalled()

    await user.click(await button('Remove anyway'))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(seen.map(s => [s.unresolved, s.confirmed])).toEqual([
      [null, null],
      ['1', null],
      ['1', 'unknown'],
      ['2', 'unknown']
    ])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    [1, false, /^1 card made one .* cannot pay, from any wallet, until its/],
    [2, false, /^2 cards made some .* until their results arrive\.$/],
    [1, true, /^1 card made one .* so that card will not pay again, from any/],
    [2, true, /^2 cards made some .* so those cards will not pay again/]
  ])(
    'says what becomes of %i cards with such a payment (permanent: %s)',
    async (cards, permanent, line) => {
      answerWith({ unresolved: cards, cards })
      const { user } = open(permanent)

      await user.click(
        await button(permanent ? 'Remove permanently' : 'Delete')
      )

      expect(await screen.findByText(line)).toBeVisible()
    }
  )

  it.each([
    [1, /^1 automatic forward was never completed: .* will not be\.$/],
    [2, /^2 automatic forwards were never completed/]
  ])(
    'says that money %i forwards never sent stays unsent',
    async (notForwarded, line) => {
      answerWith({ unresolved: notForwarded, unknownResult: 0, notForwarded })
      const { user } = open()

      await user.click(await button('Delete'))

      expect(await screen.findByText(line)).toBeVisible()
      expect(screen.queryByText(/may never know/)).toBeNull()
      expect(screen.queryByText(/ made /)).toBeNull()
    }
  )

  it('shows any other refusal as it comes', async () => {
    server.use(
      http.delete('*/api/remote-wallets/w1', () =>
        HttpResponse.json(
          { error: { message: 'A card payment has no final result yet' } },
          { status: 409 }
        )
      )
    )
    const { user, onOpenChange } = open()

    await user.click(await button('Delete'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A card payment has no final result yet'
      )
    )
    expect(await button('Delete')).toBeEnabled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})

describe('what the dialog says before the click', () => {
  it('names the primary wallet that takes over', async () => {
    serve(
      [PRIMARY, { username: 'shop', on: 'w1' }, { username: 'x', on: 'main' }],
      [{ on: 'w1' }, { on: 'w1' }, { on: 'main' }, {}]
    )
    open()

    expect(
      await screen.findByText('2 cards will pay from “Main”.')
    ).toBeVisible()
    expect(screen.getByText('1 address will receive in “Main”.')).toBeVisible()
    expect(screen.queryByText(/stop/)).toBeNull()
  })

  it.each([
    ['there is no primary address', []],
    ['the primary address has no wallet', [{ ...PRIMARY, mode: 'IDLE' }]],
    ['the primary wallet is disabled', [PRIMARY]]
  ])('says they stop working when %s', async (_, primary) => {
    serve(
      [
        ...primary.map(p => ({ ...p, nwcMode: 'NONE' })),
        { username: 'shop', on: 'w1' },
        { username: 'bar', on: 'w1' }
      ],
      [{ on: 'w1' }]
    )
    open()

    expect(
      await screen.findByText(
        '1 card will stop paying until you choose a primary wallet.'
      )
    ).toBeVisible()
    expect(
      screen.getByText(
        '2 addresses will stop receiving until you connect another wallet.'
      )
    ).toBeVisible()
  })

  it('says what removing the primary wallet itself stops', async () => {
    serve(
      [
        { ...PRIMARY, on: 'w1' },
        { username: 'shop', on: 'w1' }
      ],
      [{ on: 'w1' }, {}, { on: 'main' }]
    )
    open()

    expect(
      await screen.findByText(
        /your primary wallet: ana stops receiving until you choose another/
      )
    ).toBeVisible()
    // The card with no wallet of its own pays from the primary one too.
    expect(
      screen.getByText(
        '2 cards will stop paying until you choose a primary wallet.'
      )
    ).toBeVisible()
    expect(screen.getByText(/^1 address will stop receiving/)).toBeVisible()
  })

  it('warns when the primary wallet is set to receive only', async () => {
    serve([{ ...PRIMARY, nwcMode: 'RECEIVE' }], [{ on: 'w1' }])
    open()

    expect(await screen.findByText(/receive only, so they may/)).toBeVisible()
  })

  it.each([{ disabled: true }, { blocked: true }])(
    'says a card stays as it is: %o',
    async state => {
      serve([PRIMARY], [{ on: 'w1', ...state }])
      open()
      expect(
        await screen.findByText('Disabled or blocked cards stay that way.')
      ).toBeVisible()
    }
  )

  it('says when nothing uses it', async () => {
    serve([PRIMARY], [{ on: 'main' }])
    open()
    expect(
      await screen.findByText('No card or address uses this wallet.')
    ).toBeVisible()
  })

  it('cannot be confirmed before it is known', async () => {
    server.use(http.get('*/api/wallet/cards', () => new Promise(() => {})))
    open()

    expect(
      await screen.findByText('Checking what uses this wallet…')
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled()
  })

  it('says when it could not be checked, and still lets go on', async () => {
    respondError('get', '/api/wallet/cards', 500, 'boom')
    open()

    expect(await screen.findByText(/Could not check what uses/)).toBeVisible()
    expect(await button('Delete')).toBeEnabled()
  })
})
