import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { bech32 } from 'bech32'
import { signedInvoice } from '@/tests/helpers/bolt11'

const push = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/client/hooks/use-api', () => ({
  useApi: () => ({ data: { lightningAddress: 'me@lawallet.io' } })
}))

import { parseDestination } from '@/lib/client/nwc/parse-destination'
import { RecipientInput } from '@/components/wallet/send/recipient-input'
import { __resetContactsCacheForTests } from '@/lib/client/contacts-store'
import {
  resetAllFlows,
  sendActions,
  useSendFlow
} from '@/lib/client/wallet-flow-store'

const ADDRESS = 'satoshi@pay.example'
const LNURLP = 'https://pay.example/.well-known/lnurlp/satoshi'

/**
 * Stubbed like recipient-input.test.tsx. `lnurlp` answers the recipient's
 * LNURL-pay lookup; every other request (Nostr profiles) finds nothing.
 */
function network(lnurlp: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === LNURLP ? lnurlp() : new Response(null, { status: 404 })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function Flow() {
  const { recipient, amountSats } = useSendFlow()
  return (
    <output aria-label="flow">
      {JSON.stringify({ recipient, amountSats })}
    </output>
  )
}

function flow() {
  return JSON.parse(
    screen.getByRole('status', { name: 'flow' }).textContent ?? '{}'
  )
}

function savedContacts(): Array<Record<string, unknown>> {
  return JSON.parse(window.localStorage.getItem('lawallet-contacts') ?? '[]')
}

/** Pastes: an invoice is hundreds of characters long. */
async function submit(user: ReturnType<typeof userEvent.setup>, text: string) {
  render(
    <>
      <Flow />
      <RecipientInput />
    </>
  )
  await user.click(screen.getByRole('combobox'))
  await user.paste(text)
  await user.click(screen.getByRole('button', { name: 'Continue' }))
}

beforeEach(() => {
  window.localStorage.clear()
  __resetContactsCacheForTests()
  resetAllFlows()
  push.mockReset()
  toast.error.mockReset()
  network(() => new Response(null, { status: 404 }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('RecipientInput · resolving what was entered', () => {
  it('cannot continue with nothing but spaces', async () => {
    const user = userEvent.setup()
    render(<RecipientInput />)

    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    await user.type(screen.getByRole('combobox'), '   ')

    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })

  it('rejects something that is not a payable destination and lets the user correct it', async () => {
    const user = userEvent.setup()
    await submit(user, 'definitely not payable')

    const message =
      'Unsupported recipient. Use a Lightning address, bolt11 invoice, or LNURL.'
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(message)
    expect(push).not.toHaveBeenCalled()
    expect(flow().recipient).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled()

    await user.type(screen.getByRole('combobox'), 'x')

    expect(screen.queryByText(message)).toBeNull()
  })

  it('rejects a corrupted invoice', async () => {
    const user = userEvent.setup()
    await submit(user, 'lnbc1notarealinvoice')

    expect(
      await screen.findByText('Invalid Lightning invoice')
    ).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })

  it('takes an invoice with an amount straight to the preview with that amount', async () => {
    const user = userEvent.setup()
    const invoice = signedInvoice({ sats: 2100 })
    const fetchMock = network(() => new Response(null, { status: 404 }))

    await submit(user, `  lightning:${invoice.bolt11}  `)

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/preview')
    )
    expect(flow()).toMatchObject({
      amountSats: 2100,
      recipient: {
        destination: {
          kind: 'invoice',
          bolt11: invoice.bolt11,
          amountSats: 2100,
          paymentHash: invoice.paymentHash
        }
      }
    })
    // An invoice needs no lookup and is not a contact.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(savedContacts()).toEqual([])
    expect(
      screen.getByRole('status', { name: 'Loading next screen' })
    ).toBeInTheDocument()
  })

  it('asks for the amount of an invoice that carries none', async () => {
    const user = userEvent.setup()
    const invoice = signedInvoice({ sats: null })

    await submit(user, invoice.bolt11)

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/amount')
    )
    expect(flow().amountSats).toBeNull()
    expect(flow().recipient.destination.amountSats).toBeNull()
  })

  it('asks for the amount of an LNURL and does not save it as a contact', async () => {
    const user = userEvent.setup()
    const lnurl = bech32.encode(
      'lnurl',
      bech32.toWords(
        new TextEncoder().encode('https://pay.example/lnurlp/abc')
      ),
      1023
    )
    const fetchMock = network(() => new Response(null, { status: 404 }))

    await submit(user, lnurl)

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/amount')
    )
    expect(flow().recipient.destination).toMatchObject({
      kind: 'lnurl-pay',
      lnurlpUrl: 'https://pay.example/lnurlp/abc',
      address: null
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(savedContacts()).toEqual([])
  })
})

describe('RecipientInput · a lightning address', () => {
  it('carries the first name and the picture the recipient publishes into the next step and remembers the contact', async () => {
    const user = userEvent.setup()
    const fetchMock = network(() =>
      Response.json({
        tag: 'payRequest',
        metadata: JSON.stringify([
          ['text/identifier', ADDRESS],
          ['text/plain', 'Satoshi Nakamoto'],
          ['image/png;base64', 'aGVsbG8='],
          'ignored'
        ])
      })
    )

    await submit(user, ADDRESS)

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/amount')
    )
    expect(fetchMock).toHaveBeenCalledWith(LNURLP, {
      headers: { accept: 'application/json' }
    })
    expect(flow().recipient).toMatchObject({
      raw: ADDRESS,
      destination: { kind: 'lnurl-pay', address: ADDRESS, lnurlpUrl: LNURLP },
      profile: {
        name: ADDRESS,
        image: expect.stringMatching(/^data:image\/png;.*base64,aGVsbG8=$/)
      }
    })
    expect(flow().amountSats).toBeNull()
    expect(savedContacts()).toEqual([
      expect.objectContaining({ lightningAddress: ADDRESS, name: ADDRESS })
    ])
  })

  it('saves the address that was understood, not the text that was pasted', async () => {
    const user = userEvent.setup()

    await submit(user, `  lightning:${ADDRESS}  `)

    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(savedContacts()).toEqual([
      expect.objectContaining({ lightningAddress: ADDRESS })
    ])
  })

  it('keeps the recipient chosen after leaving a lookup that was still running', async () => {
    let answer: (response: Response) => void = () => undefined
    network(() => new Promise<Response>(resolve => (answer = resolve)))
    const { rerender } = render(
      <>
        <Flow />
        <RecipientInput />
      </>
    )
    await userEvent.click(screen.getByRole('combobox'))
    await userEvent.paste(ADDRESS)
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))

    rerender(<Flow />)
    act(() =>
      sendActions.setRecipient({
        raw: 'bob@other.example',
        destination: parseDestination('bob@other.example')
      })
    )
    await act(async () => {
      answer(new Response(null, { status: 404 }))
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    expect(flow().recipient.raw).toBe('bob@other.example')
    expect(push).not.toHaveBeenCalled()
    expect(savedContacts()).toEqual([])
  })

  it('still goes on when React mounts the screen twice', async () => {
    render(<RecipientInput />, { reactStrictMode: true })
    await userEvent.click(screen.getByRole('combobox'))
    await userEvent.paste(ADDRESS)
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }))

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/amount')
    )
  })

  it('uses the plain-text name when the recipient publishes no identifier, and no picture when there is none', async () => {
    const user = userEvent.setup()
    network(() =>
      Response.json({
        metadata: JSON.stringify([['text/plain', 'Satoshi Nakamoto']])
      })
    )

    await submit(user, ADDRESS)

    await waitFor(() => expect(push).toHaveBeenCalled())
    expect(flow().recipient.profile).toEqual({
      name: 'Satoshi Nakamoto',
      image: null
    })
  })

  it.each([
    ['is unreachable', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['answers with an error', () => new Response(null, { status: 500 })],
    ['answers without metadata', () => Response.json({ tag: 'payRequest' })],
    [
      'answers with metadata that is not a list',
      () => Response.json({ metadata: '{"text/plain":"x"}' })
    ],
    [
      'answers with unreadable metadata',
      () => Response.json({ metadata: 'not json' })
    ]
  ])(
    'still continues with the bare address when the recipient’s server %s',
    async (_, lnurlp) => {
      const user = userEvent.setup()
      network(lnurlp)

      await submit(user, ADDRESS)

      await waitFor(() =>
        expect(push).toHaveBeenCalledWith('/wallet/send/amount')
      )
      expect(flow().recipient.destination.address).toBe(ADDRESS)
      expect(flow().recipient.profile?.name).toBeUndefined()
      expect(savedContacts()).toEqual([
        expect.objectContaining({ lightningAddress: ADDRESS, name: 'satoshi' })
      ])
      expect(toast.error).not.toHaveBeenCalled()
    }
  )

  it('continues at once when a saved recipient is picked from the list', async () => {
    const user = userEvent.setup()
    window.localStorage.setItem(
      'lawallet-contacts',
      JSON.stringify([
        { id: 'c1', name: 'satoshi', lightningAddress: ADDRESS, createdAt: 1 }
      ])
    )
    __resetContactsCacheForTests()
    render(
      <>
        <Flow />
        <RecipientInput />
      </>
    )

    await user.click(
      screen.getByRole('option', { name: /satoshi@pay\.example/ })
    )

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/wallet/send/amount')
    )
    expect(flow().recipient.raw).toBe(ADDRESS)
    expect(screen.getByRole('combobox')).toBeDisabled()
  })
})
