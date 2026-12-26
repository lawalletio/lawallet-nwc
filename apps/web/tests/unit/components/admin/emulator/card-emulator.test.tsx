import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { delay, http, HttpResponse, type JsonBodyType } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle,
  type SeenRequest
} from '@/tests/helpers/client-hooks'
import { signedInvoice } from '@/tests/helpers/bolt11'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('sonner', () => ({ toast }))

import { CardEmulator } from '@/components/admin/emulator/card-emulator'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ORIGIN = window.location.origin
const INVOICE = signedInvoice({ sats: 21 }).bolt11
const FIFTY = signedInvoice({ sats: 50 }).bolt11
const OWNER = 'f'.repeat(64)
/** The recipient is another origin: the browser only reads what allows it. */
const CORS = { headers: { 'access-control-allow-origin': '*' } }

const TEAM = {
  id: 'card-a',
  title: 'Team card',
  design: { id: 'd1', description: 'Halving 2028', imageUrl: null },
  ntag424: { cid: '04AABBCCDDEEFF', ctr: 7 },
  pubkey: OWNER,
  username: 'alice',
  lastUsedAt: '2026-08-01T10:00:00.000Z'
}
const SPARE = {
  id: 'card-c',
  title: 'Spare',
  ntag424: { cid: '04112233445566', ctr: 3 }
}
const BLANK = { id: 'card-b', title: 'Blank' }

type User = ReturnType<typeof userEvent.setup>

/** Every `emulate-tap` signs the next counter of the card it is asked for. */
function serveTaps() {
  const counters: Record<string, number> = { 'card-a': 7, 'card-c': 3 }
  const taps: { cardId: string; ctr: number }[] = []
  server.use(
    http.post('*/api/cards/:id/emulate-tap', ({ params }) => {
      const cardId = String(params.id)
      const ctr = (counters[cardId] += 1)
      taps.push({ cardId, ctr })
      return HttpResponse.json({
        p: `P${ctr}`,
        c: `C${ctr}`,
        ctr,
        url: `lnurlw://sats.example/api/cards/${cardId}/scan?p=P${ctr}&c=C${ctr}`
      })
    })
  )
  return taps
}

/** Answers the scan of a card and records the query each tap carried. */
function serveScan(cardId: string, body: JsonBodyType, status = 200) {
  const scans: string[] = []
  server.use(
    http.get(`*/api/cards/${cardId}/scan`, ({ request }) => {
      scans.push(new URL(request.url).search)
      return HttpResponse.json(body, { status })
    })
  )
  return scans
}

const withdrawRequest = (cardId: string) => ({
  tag: 'withdrawRequest',
  callback: `${ORIGIN}/api/cards/${cardId}/scan/cb?k1=K1`,
  payLink: `lnurlp://${new URL(ORIGIN).host}/api/cards/${cardId}/lnurlp`
})

async function setup() {
  const user = userEvent.setup()
  render(<CardEmulator />)
  await waitFor(() => expect(cardPicker()).toBeEnabled())
  return user
}

const cardPicker = () => screen.getAllByRole('combobox')[0]

async function pickCard(user: User, name: RegExp) {
  await user.click(cardPicker())
  await user.click(await screen.findByRole('option', { name }))
}

/** Pastes into the invoice field (happy-dom has no clipboard to paste from). */
async function pasteInvoice(user: User, text = INVOICE) {
  await user.click(screen.getByRole('tab', { name: 'Invoice' }))
  fireEvent.change(screen.getByLabelText('bolt11 invoice'), {
    target: { value: text }
  })
}

const addressInput = () => screen.getByPlaceholderText('satoshi@example.com')

const tapAndPay = () => screen.getByRole('button', { name: 'Tap card & pay' })
const simpleTap = () => screen.getByRole('button', { name: 'Simple tap' })
const verdict = () => screen.findByRole('status')

let cardLoads: SeenRequest[]

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
  cardLoads = respond('get', '/api/cards', [TEAM, BLANK, SPARE])
  respond('get', '/api/users/me', { lightningAddress: null })
  // The address field looks the typed address up; nothing leaves the test.
  server.use(
    http.options('https://pay.example/*', () => HttpResponse.json(null, CORS)),
    http.all('https://pay.example/*', () =>
      HttpResponse.json(null, { status: 404, ...CORS })
    )
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CardEmulator card picker', () => {
  it('offers nothing to tap until a card is picked', async () => {
    await setup()

    expect(cardPicker()).toHaveTextContent('Select a card')
    expect(screen.queryByRole('button', { name: 'Simple tap' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Tap card & pay' })).toBeNull()
  })

  it('lists each card by title, UID, id and owner', async () => {
    const user = await setup()

    await user.click(cardPicker())

    expect(
      (await screen.findAllByRole('option')).map(option => option.textContent)
    ).toEqual([
      'Team card · 04AABBCCDDEEFF · card-a · @alice',
      'Blank · ???? · card-b',
      'Spare · 04112233445566 · card-c'
    ])
  })

  it('shows the picked card with its owner and its server counter', async () => {
    const user = await setup()

    await pickCard(user, /Team card/)

    expect(screen.getByText('Paired')).toBeInTheDocument()
    expect(screen.getByText('Used')).toBeInTheDocument()
    expect(screen.getByText('ctr 7')).toBeInTheDocument()
    expect(screen.getByText(/^@alice · npub1/)).toBeInTheDocument()
    expect(simpleTap()).toBeEnabled()
  })

  it('refuses to emulate a card that has no NTAG424', async () => {
    const taps = serveTaps()
    const user = await setup()

    await pickCard(user, /Blank/)
    await pasteInvoice(user)

    expect(screen.getByText(/No NTAG424 — can.t emulate/)).toBeInTheDocument()
    expect(screen.getByText('Unpaired')).toBeInTheDocument()
    expect(screen.getByText('Never tapped')).toBeInTheDocument()
    expect(simpleTap()).toBeDisabled()
    expect(tapAndPay()).toBeDisabled()
    await user.click(tapAndPay())
    await settle()
    expect(taps).toHaveLength(0)
  })

  it('says why the cards could not be loaded', async () => {
    respondError('get', '/api/cards', 403)
    render(<CardEmulator />)

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Insufficient permissions')
    )
    expect(cardPicker()).toHaveTextContent('Select a card')
  })

  it('reloads the cards on request', async () => {
    const user = await setup()
    const before = cardLoads.length

    await user.click(screen.getByRole('button', { name: 'Reload cards' }))

    await waitFor(() => expect(cardLoads.length).toBe(before + 1))
  })

  it('creates a fake card on the first live design and selects it', async () => {
    const cards: Record<string, unknown>[] = [TEAM]
    respond('get', '/api/cards', () => cards)
    respond('get', '/api/card-designs/list', [
      { id: 'd-old', archivedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'd-live' }
    ])
    const created = respond('post', '/api/cards', seen => {
      const body = seen.at(-1)!.body as { id: string }
      cards.push({
        id: body.id,
        title: 'Fake',
        ntag424: { cid: body.id, ctr: 0 }
      })
      return cards.at(-1)!
    })
    const user = await setup()

    await user.click(screen.getByRole('button', { name: 'Create fake card' }))

    await waitFor(() => expect(created).toHaveLength(1))
    const { id, designId } = created[0].body as { id: string; designId: string }
    expect(designId).toBe('d-live')
    // A 7-byte NXP UID.
    expect(id).toMatch(/^04[0-9A-F]{12}$/)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        `Fake card created — UID ${id}`
      )
    )
    expect(await screen.findByText('ctr 0')).toBeInTheDocument()
    expect(cardPicker()).toHaveTextContent(`Fake · ${id}`)
  })

  it('creates no card when there is no design to give it', async () => {
    respond('get', '/api/card-designs/list', [])
    const created = respond('post', '/api/cards', TEAM)
    const user = await setup()

    await user.click(screen.getByRole('button', { name: 'Create fake card' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Create a card design first')
    )
    expect(created).toHaveLength(0)
  })

  it('says why the fake card could not be created', async () => {
    respond('get', '/api/card-designs/list', [{ id: 'd-live' }])
    respondError('post', '/api/cards', 409, 'A card with that UID exists')
    const user = await setup()

    await user.click(screen.getByRole('button', { name: 'Create fake card' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('A card with that UID exists')
    )
  })
})

describe('CardEmulator tap & pay', () => {
  it('cannot tap without something to pay', async () => {
    const user = await setup()
    await pickCard(user, /Team card/)

    // Address tab: the amount is prefilled, the address is not.
    expect(tapAndPay()).toBeDisabled()
    await user.type(addressInput(), 'satoshi@pay.example')
    expect(tapAndPay()).toBeEnabled()
    await user.clear(screen.getByLabelText('Amount (sats)'))
    await user.type(screen.getByLabelText('Amount (sats)'), '0')
    expect(tapAndPay()).toBeDisabled()

    await user.click(screen.getByRole('tab', { name: 'Invoice' }))
    expect(tapAndPay()).toBeDisabled()
  })

  it('taps the picked card and has its wallet pay the pasted invoice', async () => {
    const taps = serveTaps()
    const scans = serveScan('card-a', withdrawRequest('card-a'))
    const paid: string[] = []
    server.use(
      http.get('*/api/cards/card-a/scan/cb', ({ request }) => {
        paid.push(new URL(request.url).search)
        return HttpResponse.json({ status: 'OK' })
      })
    )
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)

    await user.click(tapAndPay())

    const result = await verdict()
    expect(result).toHaveTextContent('Payment sent')
    expect(result).toHaveTextContent("The card's wallet paid the invoice.")
    expect(toast.success).toHaveBeenCalledWith('Payment sent')
    // The signed tap of that card, replayed on its own scan endpoint.
    expect(taps).toEqual([{ cardId: 'card-a', ctr: 8 }])
    expect(scans).toEqual(['?p=P8&c=C8'])
    expect(paid).toEqual([`?k1=K1&pr=${encodeURIComponent(INVOICE)}`])
    expect(screen.getByText('ctr 8')).toBeInTheDocument()
    expect(
      screen.getByText('lnurlw://sats.example/api/cards/card-a/scan?p=P8&c=C8')
    ).toBeInTheDocument()

    const log = screen.getByText('Request log').parentElement!
    expect(log).toHaveTextContent('GET /scan — LNURL-withdraw request')
    expect(log).toHaveTextContent('GET /scan/cb — verify SUN + pay invoice')
    expect(within(log).getAllByText('200')).toHaveLength(2)
  })

  it('signs a higher counter on every tap', async () => {
    const taps = serveTaps()
    const scans = serveScan('card-a', withdrawRequest('card-a'))
    respond('get', '/api/cards/card-a/scan/cb', { status: 'OK' })
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)

    await user.click(tapAndPay())
    await screen.findByText('ctr 8')
    await waitFor(() => expect(tapAndPay()).toBeEnabled())
    await user.click(tapAndPay())

    expect(await screen.findByText('ctr 9')).toBeInTheDocument()
    expect(taps.map(tap => tap.ctr)).toEqual([8, 9])
    expect(scans).toEqual(['?p=P8&c=C8', '?p=P9&c=C9'])
  })

  it('mints the invoice from a Lightning address for the typed amount, then taps', async () => {
    const taps = serveTaps()
    serveScan('card-a', withdrawRequest('card-a'))
    const lnurl: string[] = []
    const paid: (string | null)[] = []
    server.use(
      http.get('https://pay.example/.well-known/lnurlp/satoshi', () =>
        HttpResponse.json(
          {
            tag: 'payRequest',
            callback: 'https://pay.example/lnurlp/cb',
            minSendable: 1000,
            maxSendable: 100_000_000
          },
          CORS
        )
      ),
      http.get('https://pay.example/lnurlp/cb', ({ request }) => {
        lnurl.push(new URL(request.url).search)
        return HttpResponse.json({ pr: FIFTY }, CORS)
      }),
      http.get('*/api/cards/card-a/scan/cb', ({ request }) => {
        paid.push(new URL(request.url).searchParams.get('pr'))
        return HttpResponse.json({ status: 'OK' })
      })
    )
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.type(addressInput(), 'satoshi@pay.example')
    await user.clear(screen.getByLabelText('Amount (sats)'))
    await user.type(screen.getByLabelText('Amount (sats)'), '50')
    await user.click(tapAndPay())

    expect(await verdict()).toHaveTextContent('Payment sent')
    expect(lnurl).toEqual(['?amount=50000'])
    expect(paid).toEqual([FIFTY])
    expect(taps).toHaveLength(1)
  })

  it.each([
    [
      'a Lightning address pasted as the invoice',
      'satoshi@pay.example',
      'Paste a bolt11 invoice (lnbc…)'
    ],
    ['something that is no invoice at all', 'hello', /Unsupported recipient/]
  ])('spends no counter on %s', async (_, pasted, reason) => {
    const taps = serveTaps()
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user, pasted)

    await user.click(tapAndPay())

    const result = await verdict()
    expect(result).toHaveTextContent('Failed')
    expect(result).toHaveTextContent(reason)
    expect(taps).toHaveLength(0)
    expect(screen.getByText('ctr 7')).toBeInTheDocument()
  })

  it('shows the server reason when the tap itself is refused', async () => {
    respondError(
      'post',
      '/api/cards/card-a/emulate-tap',
      403,
      'Only the card owner or an admin can emulate a tap on this card'
    )
    const scans = serveScan('card-a', withdrawRequest('card-a'))
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)

    await user.click(tapAndPay())

    const result = await verdict()
    expect(result).toHaveTextContent('Failed')
    expect(result).toHaveTextContent(
      'Only the card owner or an admin can emulate a tap on this card'
    )
    expect(scans).toHaveLength(0)
  })

  it('shows the server reason for a scan it rejects and pays nothing', async () => {
    serveTaps()
    serveScan('card-a', { error: { message: 'Counter already used' } }, 400)
    const paid = respond('get', '/api/cards/card-a/scan/cb', { status: 'OK' })
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)

    await user.click(tapAndPay())

    const result = await verdict()
    expect(result).toHaveTextContent('Invalid scan')
    expect(result).toHaveTextContent('Counter already used')
    expect(toast.error).toHaveBeenCalledWith('Invalid scan')
    expect(screen.getByText('400')).toBeInTheDocument()
    expect(paid).toHaveLength(0)
  })

  it.each([
    [400, 'Scan rejected', 'Card is disabled by its owner'],
    [502, 'Payment failed', 'Wallet returned INSUFFICIENT_BALANCE']
  ])(
    'shows the server reason when the payment callback answers %i',
    async (status, title, reason) => {
      serveTaps()
      serveScan('card-a', withdrawRequest('card-a'))
      respondError('get', '/api/cards/card-a/scan/cb', status, reason)
      const user = await setup()
      await pickCard(user, /Team card/)
      await pasteInvoice(user)

      await user.click(tapAndPay())

      const result = await verdict()
      expect(result).toHaveTextContent(title)
      expect(result).toHaveTextContent(reason)
      expect(toast.error).toHaveBeenCalledWith(reason)
      expect(toast.success).not.toHaveBeenCalled()
      // The counter was consumed even though nothing was paid.
      expect(screen.getByText('ctr 8')).toBeInTheDocument()
    }
  )

  it.each([
    [404, 'Scan rejected', 'Rejected (HTTP 404)'],
    [503, 'Payment failed', "Wallet couldn't pay the invoice (HTTP 503)"]
  ])(
    'still says what happened when a %i carries no reason',
    async (status, title, text) => {
      serveTaps()
      serveScan('card-a', withdrawRequest('card-a'))
      respondError('get', '/api/cards/card-a/scan/cb', status)
      const user = await setup()
      await pickCard(user, /Team card/)
      await pasteInvoice(user)

      await user.click(tapAndPay())

      const result = await verdict()
      expect(result).toHaveTextContent(title)
      expect(result).toHaveTextContent(text)
    }
  )

  it('reports a wallet that never answers as unreachable, not as paid', async () => {
    serveTaps()
    serveScan('card-a', withdrawRequest('card-a'))
    server.use(
      http.get('*/api/cards/card-a/scan/cb', async () => {
        await delay('infinite')
        return HttpResponse.json({ status: 'OK' })
      })
    )
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)
    vi.useFakeTimers({ shouldAdvanceTime: true })

    await user.click(tapAndPay())
    await screen.findByText('GET /scan — LNURL-withdraw request')
    await act(() => vi.advanceTimersByTimeAsync(30_000))

    const result = await verdict()
    expect(result).toHaveTextContent('Failed')
    expect(result).toHaveTextContent('Wallet unreachable — request timed out')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('cannot be tapped again while a tap is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let signed = 0
    server.use(
      http.post('*/api/cards/card-a/emulate-tap', async () => {
        signed += 1
        await gate
        return HttpResponse.json({
          p: 'P8',
          c: 'C8',
          ctr: 8,
          url: 'lnurlw://x'
        })
      })
    )
    serveScan('card-a', withdrawRequest('card-a'))
    respond('get', '/api/cards/card-a/scan/cb', { status: 'OK' })
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)

    await user.click(tapAndPay())
    const tapping = await screen.findByRole('button', { name: 'Tapping…' })
    expect(tapping).toBeDisabled()
    expect(simpleTap()).toBeDisabled()
    await user.click(tapping)

    release()
    expect(await verdict()).toHaveTextContent('Payment sent')
    expect(signed).toBe(1)
  })

  it('starts over from the counter of the card it is switched to', async () => {
    const taps = serveTaps()
    serveScan('card-a', withdrawRequest('card-a'))
    const spareScans = serveScan('card-c', withdrawRequest('card-c'))
    respond('get', '/api/cards/card-a/scan/cb', { status: 'OK' })
    respond('get', '/api/cards/card-c/scan/cb', { status: 'OK' })
    const user = await setup()
    await pickCard(user, /Team card/)
    await pasteInvoice(user)
    await user.click(tapAndPay())
    await verdict()

    await pickCard(user, /Spare/)

    expect(screen.getByText('ctr 3')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText('Request log')).toBeNull()

    await user.click(tapAndPay())
    expect(await screen.findByText('ctr 4')).toBeInTheDocument()
    expect(taps.at(-1)).toEqual({ cardId: 'card-c', ctr: 4 })
    expect(spareScans).toEqual(['?p=P4&c=C4'])
  })
})

describe('CardEmulator simple tap', () => {
  const payRequest = {
    tag: 'payRequest',
    callback: `${ORIGIN}/api/cards/card-a/lnurlp/cb`
  }

  it('reads the scan and follows its payLink without paying or moving the counter', async () => {
    const taps = serveTaps()
    const scans = serveScan('card-a', withdrawRequest('card-a'))
    const followed = respond('get', '/api/cards/card-a/lnurlp', payRequest)
    const paid = respond('get', '/api/cards/card-a/scan/cb', { status: 'OK' })
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.click(simpleTap())

    const result = await verdict()
    expect(result).toHaveTextContent('payLink ok')
    expect(result).toHaveTextContent(withdrawRequest('card-a').payLink)
    expect(taps).toEqual([{ cardId: 'card-a', ctr: 8 }])
    expect(scans).toEqual(['?p=P8&c=C8'])
    expect(followed).toHaveLength(1)
    expect(paid).toHaveLength(0)
    expect(screen.getByText('ctr 7')).toBeInTheDocument()
    expect(
      screen.getByText('GET payLink — LUD-06 payRequest')
    ).toBeInTheDocument()
  })

  it('shows the server reason for a scan it rejects', async () => {
    serveTaps()
    serveScan('card-a', { error: { message: 'Card is blocked' } }, 403)
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.click(simpleTap())

    const result = await verdict()
    expect(result).toHaveTextContent('Invalid scan')
    expect(result).toHaveTextContent('Card is blocked')
  })

  it('reports the HTTP status of a rejected scan that gives no reason', async () => {
    serveTaps()
    serveScan('card-a', null, 500)
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.click(simpleTap())

    expect(await verdict()).toHaveTextContent('Scan failed (HTTP 500)')
  })

  it.each([
    [{ tag: 'withdrawRequest' }, 'payLink is missing from the scan response'],
    [
      { payLink: 'lnurlp://sats.example/api/cards/other/lnurlp' },
      'payLink path is /api/cards/other/lnurlp, expected /api/cards/card-a/lnurlp'
    ]
  ])(
    'flags a scan whose payLink is not this card’s: %o',
    async (body, reason) => {
      serveTaps()
      serveScan('card-a', body)
      const user = await setup()
      await pickCard(user, /Team card/)

      await user.click(simpleTap())

      const result = await verdict()
      expect(result).toHaveTextContent('payLink missing')
      expect(result).toHaveTextContent(reason)
      expect(toast.error).toHaveBeenCalledWith(reason)
    }
  )

  it.each([
    [
      200,
      { status: 'ERROR', reason: 'Card has no wallet' },
      'Card has no wallet'
    ],
    [500, payRequest, 'payLink returned HTTP 500']
  ])(
    'flags a payLink that does not resolve (HTTP %i)',
    async (status, body, reason) => {
      serveTaps()
      serveScan('card-a', withdrawRequest('card-a'))
      respond('get', '/api/cards/card-a/lnurlp', body, status)
      const user = await setup()
      await pickCard(user, /Team card/)

      await user.click(simpleTap())

      const result = await verdict()
      expect(result).toHaveTextContent('payLink failed')
      expect(result).toHaveTextContent(reason)
    }
  )

  it('shows the server reason when the tap cannot be signed', async () => {
    respondError(
      'post',
      '/api/cards/card-a/emulate-tap',
      400,
      'Card does not have NTAG424 data'
    )
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.click(simpleTap())

    const result = await verdict()
    expect(result).toHaveTextContent('Failed')
    expect(result).toHaveTextContent('Card does not have NTAG424 data')
  })
})

describe('CardEmulator card and activation tabs', () => {
  it('shows what the server knows about the picked card', async () => {
    const user = await setup()
    await pickCard(user, /Team card/)

    await user.click(screen.getByRole('tab', { name: 'Card' }))

    const status = (await screen.findByText('Card ID')).closest('dl')!
    expect(status).toHaveTextContent('Card IDcard-a')
    expect(status).toHaveTextContent('UID (cid)04AABBCCDDEEFF')
    expect(status).toHaveTextContent('Server counter7')
    expect(status).toHaveTextContent('Wallet bindingDefault / unbound')
    expect(status).toHaveTextContent(/Owner@alice · npub1/)
    expect(
      within(status).getByRole('link', { name: 'Halving 2028' })
    ).toHaveAttribute('href', '/admin/card-designs/d1')
  })

  it('shows an unpaired card with no chip as such', async () => {
    const user = await setup()
    await pickCard(user, /Blank/)

    await user.click(screen.getByRole('tab', { name: 'Card' }))

    const status = (await screen.findByText('Card ID')).closest('dl')!
    expect(status).toHaveTextContent('UID (cid)—')
    expect(status).toHaveTextContent('Server counter—')
    expect(status).toHaveTextContent('OwnerNot paired')
    expect(status).toHaveTextContent('Last used—')
  })

  it('mints a one-time activation URL for the picked card', async () => {
    const minted = respond('post', '/api/cards/card-a/activation-tokens', {
      qrPayload: 'https://sats.example/wallet/activate/tok_1'
    })
    const user = await setup()
    await pickCard(user, /Team card/)
    await user.click(screen.getByRole('tab', { name: 'Activation' }))

    await user.click(
      await screen.findByRole('button', { name: 'Mint activation URL' })
    )

    expect(
      await screen.findByRole('link', {
        name: 'https://sats.example/wallet/activate/tok_1'
      })
    ).toHaveAttribute('href', 'https://sats.example/wallet/activate/tok_1')
    expect(minted.map(m => m.body)).toEqual([{ qrKind: 'ONE_TIME' }])
    expect(toast.success).toHaveBeenCalledWith('Activation URL minted')
  })

  it('says why the activation URL could not be minted', async () => {
    respondError(
      'post',
      '/api/cards/card-a/activation-tokens',
      409,
      'Card is already activated'
    )
    const user = await setup()
    await pickCard(user, /Team card/)
    await user.click(screen.getByRole('tab', { name: 'Activation' }))

    await user.click(
      await screen.findByRole('button', { name: 'Mint activation URL' })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Card is already activated')
    )
    expect(screen.queryByRole('link', { name: 'Open in a new tab' })).toBeNull()
  })
})
