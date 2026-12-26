import { render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { server } from '@/tests/mocks/server'

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/analytics/gtag', () => ({ trackEvent: vi.fn() }))
vi.mock('@/lib/client/use-yadio-ticker', async original => ({
  ...(await original<object>()),
  useYadioRates: () => ({ rates: null, loading: false, error: null })
}))

import { SendAmountStep } from '@/components/wallet/send/amount-step'
import { __resetContactsCacheForTests } from '@/lib/client/contacts-store'
import {
  resetAllFlows,
  sendActions,
  useSendFlow
} from '@/lib/client/wallet-flow-store'

const PAY_URL = 'https://example.com/.well-known/lnurlp/satoshi'
/** What the next step will read. */
const flow = () => renderHook(() => useSendFlow()).result.current
const note = () => screen.queryByPlaceholderText(/note/i)
const next = () => screen.getByRole('button', { name: /continue|next/i })

function mount() {
  render(<SendAmountStep />)
  return userEvent.setup()
}

/** Example.com answers the wallet's question with this. */
function recipientAnswers(answer: () => Response | Promise<Response>) {
  server.use(
    http.options(
      'https://example.com/*',
      () =>
        new HttpResponse(null, {
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': '*'
          }
        })
    ),
    http.get('https://example.com/*', ({ request }) =>
      request.url === PAY_URL
        ? answer()
        : new HttpResponse(null, {
            status: 404,
            headers: { 'Access-Control-Allow-Origin': '*' }
          })
    )
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  __resetContactsCacheForTests()
  resetAllFlows()
})

it('goes back to choose who to pay when nobody was chosen', async () => {
  mount()
  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith('/wallet/send')
  )
  expect(router.push).not.toHaveBeenCalled()
})

describe('paying an address', () => {
  beforeEach(() =>
    sendActions.setRecipient({
      raw: 'satoshi@example.com',
      destination: {
        kind: 'lnurl-pay',
        address: 'satoshi@example.com',
        username: 'satoshi',
        host: 'example.com',
        lnurlpUrl: PAY_URL
      }
    })
  )

  it('keeps the note typed before the recipient answered', async () => {
    recipientAnswers(() => new Promise(() => {}))
    const user = mount()

    await user.type(note()!, '  for lunch ')
    await user.click(screen.getByRole('button', { name: 'Enter 5' }))
    await user.click(next())

    expect(router.push).toHaveBeenCalledWith('/wallet/send/preview')
    expect(flow()).toMatchObject({ amountSats: 5, comment: 'for lunch' })
  })

  it.each([
    [
      'refuses',
      () =>
        new HttpResponse(null, {
          status: 500,
          headers: { 'Access-Control-Allow-Origin': '*' }
        })
    ],
    ['cannot be reached', () => HttpResponse.error()],
    [
      'sends metadata that cannot be read',
      () =>
        HttpResponse.json(
          { metadata: '{' },
          { headers: { 'Access-Control-Allow-Origin': '*' } }
        )
    ]
  ])('drops the note and goes on when the recipient %s', async (_, answer) => {
    let release = () => {}
    const typed = new Promise<void>(resolve => (release = resolve))
    recipientAnswers(() => typed.then(answer))
    const user = mount()
    await user.type(note()!, 'for lunch')
    expect(note()).toHaveValue('for lunch')
    release()
    await waitFor(() => expect(note()).toBeNull())

    await user.click(screen.getByRole('button', { name: 'Enter 5' }))
    await user.click(next())

    expect(router.push).toHaveBeenCalledWith('/wallet/send/preview')
    expect(flow()).toMatchObject({ amountSats: 5, comment: '' })
  })
})
