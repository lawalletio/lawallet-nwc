import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  auth,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)
vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { domain: 'lawallet.io' }, loading: false })
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}))

import { ClaimAddressScreen } from '@/components/wallet/claim/claim-address-screen'
import { NewAddressDialog } from '@/components/wallet/new-address-dialog'
import { useNewAddressFlow } from '@/components/wallet/claim/use-new-address-flow'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const CREATE = '/api/wallet/addresses'
const MINT = '/api/invoices'
const CLAIM = '/api/invoices/inv-1/claim'
const VERIFY = 'https://provider.example/verify/xyz'
const PENDING_KEY = 'lawallet:pending-invoice'
const TAKEN = 'Username was taken while payment was pending'
const CLAIMED = 'Invoice has already been claimed'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*'
}

const invoice = {
  id: 'inv-1',
  bolt11: 'lnbc210n1test',
  paymentHash: 'c'.repeat(64),
  amountSats: 21,
  verify: VERIFY,
  expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
}
const PAST = new Date(Date.now() - 1000).toISOString()
const stash = (over: Record<string, unknown> = {}) =>
  sessionStorage.setItem(
    PENDING_KEY,
    JSON.stringify({ ...invoice, username: 'satoshi', ...over })
  )
const stashed = () => JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null')

let settled: boolean

function mount(active = true) {
  const view = renderHook(
    (props: { active: boolean }) =>
      useNewAddressFlow({
        active: props.active,
        initialUsername: '',
        onCreated: vi.fn()
      }),
    { initialProps: { active } }
  )
  const flow = view.result
  return {
    ...view,
    flow,
    async submit(username: string) {
      act(() => flow.current.setUsername(username))
      await waitFor(() => expect(flow.current.submitDisabled).toBe(false))
      await act(() => flow.current.handleSubmit())
    }
  }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  sessionStorage.clear()
  settled = true
  respond('get', '/api/lightning-addresses/check', { available: true })
  // The provider is another origin: the browser preflights, then reads.
  server.use(
    http.options(
      VERIFY,
      () => new HttpResponse(null, { status: 204, headers: CORS })
    ),
    http.get(VERIFY, () =>
      HttpResponse.json(settled ? { settled, preimage: 'aa' } : { settled }, {
        headers: CORS
      })
    )
  )
})

describe('a paid registration invoice', () => {
  it('is used for another username when its own was taken', async () => {
    respondError('post', CREATE, 402, 'Registration requires payment.')
    const mints = respond('post', MINT, invoice)
    respondError('post', CLAIM, 409, TAKEN)
    const { flow, submit } = mount()
    await submit('satoshi')
    await waitFor(() => expect(flow.current.alreadyPaid).toBe(true))
    await waitFor(() => expect(flow.current.step).toBe('username'))

    const claims = respond('post', CLAIM, {
      success: true,
      lightningAddress: 'hal@lawallet.io'
    })
    await submit('hal')

    expect(claims.map(c => c.body)).toEqual([
      { preimage: 'aa', username: 'hal' }
    ])
    expect(mints).toHaveLength(1)
    expect(flow.current.step).toBe('success')
    expect(flow.current.claimedAddress).toBe('hal@lawallet.io')
    expect(flow.current.alreadyPaid).toBe(false)
    expect(stashed()).toBeNull()
  })

  it('survives closing the flow and reloading the page', async () => {
    stash()
    respondError('post', CLAIM, 409, TAKEN)
    const first = mount()
    await waitFor(() => expect(first.flow.current.step).toBe('username'))
    first.rerender({ active: false })
    expect(first.flow.current.alreadyPaid).toBe(true)
    expect(stashed()).toMatchObject({ id: 'inv-1', preimage: 'aa' })
    first.unmount()

    const claims = respond('post', CLAIM, { success: true })
    const { flow, submit } = mount()
    expect(flow.current.step).toBe('username')
    expect(flow.current.alreadyPaid).toBe(true)
    await submit('hal')

    expect(claims.map(c => c.body)).toEqual([
      { preimage: 'aa', username: 'hal' }
    ])
    expect(flow.current.claimedAddress).toBe('hal@lawallet.io')
  })

  it('is not minted again after a claim that could not be sent', async () => {
    stash()
    respondNetworkFailure('post', CLAIM)
    const { flow } = mount()
    await waitFor(() => expect(flow.current.alreadyPaid).toBe(true))
    await waitFor(() => expect(flow.current.paymentStatus).toBe('waiting'))

    const mints = respond('post', MINT, { ...invoice, id: 'inv-2' })
    await act(() => flow.current.mintInvoiceAndShowQr())
    expect(flow.current.step).toBe('username')
    act(() => flow.current.backFromPayment())

    expect(mints).toHaveLength(0)
    expect(stashed()).toMatchObject({ id: 'inv-1', preimage: 'aa' })
  })

  it('counts as unpaid again when the server refuses the proof', async () => {
    stash({ preimage: 'bb' })
    respondError('post', CLAIM, 400, 'Invalid preimage')
    settled = false
    const { flow, submit } = mount()
    await submit('hal')

    expect(flow.current.step).toBe('payment')
    expect(flow.current.paymentStatus).toBe('waiting')
    expect(flow.current.alreadyPaid).toBe(false)
    expect(stashed()).not.toHaveProperty('preimage')
  })

  it.each([
    ['proved before the reload', { preimage: 'aa' }],
    ['settled at the provider', {}]
  ])('is claimed after it expired when it was %s', async (_, over) => {
    stash({ expiresAt: PAST, ...over })
    respondError('post', CLAIM, 409, TAKEN)
    const { flow, submit } = mount()
    await waitFor(() => expect(flow.current.alreadyPaid).toBe(true))
    await waitFor(() => expect(flow.current.step).toBe('username'))

    const claims = respond('post', CLAIM, { success: true })
    await submit('hal')
    expect(claims).toHaveLength(1)
    expect(flow.current.claimedAddress).toBe('hal@lawallet.io')
  })

  it('is dropped after it expired only when the provider says it is unpaid', async () => {
    stash({ expiresAt: PAST })
    server.use(http.get(VERIFY, () => HttpResponse.error()))
    const first = mount()
    await act(() => new Promise(resolve => setTimeout(resolve, 50)))
    expect(stashed()).toMatchObject({ id: 'inv-1' })
    first.unmount()

    server.use(
      http.get(VERIFY, () =>
        HttpResponse.json({ settled: false }, { headers: CORS })
      )
    )
    const { flow } = mount()
    await waitFor(() => expect(stashed()).toBeNull())
    expect(flow.current.step).toBe('username')
  })

  it('is looked for before a new invoice replaces the expired one', async () => {
    settled = false
    stash({ expiresAt: new Date(Date.now() + 300).toISOString() })
    const { flow } = mount()
    await waitFor(() => expect(flow.current.paymentStatus).toBe('expired'))

    settled = true
    const mints = respond('post', MINT, { ...invoice, id: 'inv-2' })
    const claims = respond('post', CLAIM, { success: true })
    await act(() => flow.current.mintInvoiceAndShowQr())

    expect(mints).toHaveLength(0)
    expect(claims.map(c => c.body)).toEqual([
      { preimage: 'aa', username: 'satoshi' }
    ])
    expect(flow.current.claimedAddress).toBe('satoshi@lawallet.io')
  })

  it.each([
    [
      'going back',
      (f: ReturnType<typeof mount>) =>
        act(() => f.flow.current.backFromPayment())
    ],
    [
      'closing and opening',
      (f: ReturnType<typeof mount>) => {
        f.rerender({ active: false })
        f.rerender({ active: true })
      }
    ]
  ])('is found after %s before the payment was seen', async (_, leave) => {
    settled = false
    respondError('post', CREATE, 402, 'Registration requires payment.')
    const mints = respond('post', MINT, invoice)
    const claims = respond('post', CLAIM, { success: true })
    const view = mount()
    await view.submit('satoshi')
    expect(view.flow.current.step).toBe('payment')
    leave(view)
    expect(view.flow.current.step).toBe('username')

    settled = true
    await view.submit('hal')

    expect(mints).toHaveLength(1)
    expect(claims.map(c => c.body)).toEqual([
      { preimage: 'aa', username: 'hal' }
    ])
    expect(view.flow.current.claimedAddress).toBe('hal@lawallet.io')
  })

  it.each([
    [
      'says it is unpaid',
      () => HttpResponse.json({ settled: false }, { headers: CORS })
    ],
    ['does not answer', () => HttpResponse.error()]
  ])(
    'is shown again for the next username when the provider %s',
    async (_, answer) => {
      settled = false
      respondError('post', CREATE, 402, 'Registration requires payment.')
      const mints = respond('post', MINT, invoice)
      const { flow, submit } = mount()
      await submit('satoshi')
      act(() => flow.current.backFromPayment())

      server.use(http.get(VERIFY, answer))
      await submit('hal')

      expect(mints).toHaveLength(1)
      expect(flow.current.step).toBe('payment')
      expect(flow.current.invoice).toMatchObject({
        id: 'inv-1',
        username: 'hal'
      })
    }
  )

  it('is not replaced after it expired while the provider does not answer', async () => {
    respondError('post', CREATE, 402, 'Registration requires payment.')
    const mints = respond('post', MINT, { ...invoice, id: 'inv-2' })
    server.use(http.get(VERIFY, () => HttpResponse.error()))
    stash({ expiresAt: PAST })
    const { flow, submit } = mount()
    await submit('hal')

    expect(flow.current.mintError).toBeTruthy()
    expect(mints).toHaveLength(0)

    settled = false
    server.use(
      http.get(VERIFY, () =>
        HttpResponse.json({ settled: false }, { headers: CORS })
      )
    )
    await act(() => flow.current.mintInvoiceAndShowQr())
    expect(mints).toHaveLength(1)
    expect(stashed()).toMatchObject({ id: 'inv-2', pubkey: auth.pubkey })
  })

  it('is not shown to another account', () => {
    stash({ preimage: 'aa', pubkey: 'somebody-else' })
    const { flow } = mount()

    expect(flow.current.alreadyPaid).toBe(false)
    expect(flow.current.step).toBe('username')
  })

  it.each([
    [404, 'Invoice not found', false],
    [403, 'Not authorized to claim this invoice', false],
    [403, 'Registration is disabled', true]
  ])('after a %i "%s" is kept: %o', async (status, message, kept) => {
    stash({ preimage: 'aa' })
    respondError('post', CLAIM, status, message)
    const { flow, submit } = mount()
    await submit('hal')

    expect(flow.current.alreadyPaid).toBe(kept)
    expect(stashed() !== null).toBe(kept)
    expect(flow.current.step).toBe('username')
  })

  it('resumes when the flow mounts closed and is opened later', () => {
    settled = false
    stash()
    const { flow, rerender } = mount(false)
    rerender({ active: true })

    expect(flow.current.step).toBe('payment')
    expect(flow.current.invoice).toMatchObject({ id: 'inv-1' })
  })

  it.each([
    ['the username it was paid for', undefined, 'satoshi@lawallet.io'],
    ['the username the server has', { username: 'hal' }, 'hal@lawallet.io']
  ])(
    'names %s when it had already been claimed',
    async (_, details, address) => {
      stash()
      server.use(
        http.post(`*${CLAIM}`, () =>
          HttpResponse.json(
            {
              success: false,
              error: { message: CLAIMED, code: 'CONFLICT', details }
            },
            { status: 409 }
          )
        )
      )
      const { flow } = mount()

      await waitFor(() => expect(flow.current.step).toBe('success'))
      expect(flow.current.claimedAddress).toBe(address)
    }
  )

  it.each([
    ['screen', () => <ClaimAddressScreen />],
    [
      'dialog',
      () => <NewAddressDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />
    ]
  ])('says on the %s that nothing more is due', (_, view) => {
    stash({ preimage: 'aa' })
    render(view())

    expect(screen.getByText(/Your payment is saved/)).toBeInTheDocument()
  })
})
