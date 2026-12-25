import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  respondNetworkFailure
} from '@/tests/helpers/client-hooks'

// `paid-invoice.test.tsx` covers what happens to a paid invoice that has no
// address yet, and `claim-address-screen*.test.tsx` what the user sees. These
// drive the rest of the state machine, against the real API client and poller.

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() })
}))

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: { domain: 'lawallet.io' }, loading: false })
}))

vi.mock('sonner', () => ({ toast: mocks.toast }))

import { useNewAddressFlow } from '@/components/wallet/claim/use-new-address-flow'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const CHECK = '/api/lightning-addresses/check'
const CREATE = '/api/wallet/addresses'
const MINT = '/api/invoices'
const CLAIM = '/api/invoices/inv-1/claim'
const VERIFY = 'https://provider.example/verify/xyz'
const PENDING_KEY = 'lawallet:pending-invoice'
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': '*'
}

function invoice(over: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    bolt11: 'lnbc210n1test',
    paymentHash: 'c'.repeat(64),
    amountSats: 21,
    verify: VERIFY,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    ...over
  }
}

/** What the payment provider's LUD-21 endpoint answers; tests change it mid-flow. */
let verifyAnswer: { status: number; body: Record<string, unknown> }
let verifyCalls: number

function providerSays(body: Record<string, unknown>, status = 200) {
  verifyAnswer = { status, body }
}

function mount(props: { active?: boolean; initialUsername?: string } = {}) {
  const onCreated = vi.fn()
  const view = renderHook(
    ({ active, initialUsername }) =>
      useNewAddressFlow({ active, initialUsername, onCreated }),
    { initialProps: { active: true, initialUsername: '', ...props } }
  )
  return { ...view, onCreated }
}

const stashed = () => JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? 'null')

type Flow = ReturnType<typeof mount>['result']

/** Types a username and waits for the availability check to settle. */
async function pick(result: Flow, username: string) {
  act(() => result.current.setUsername(username))
  await waitFor(() => expect(result.current.checking).toBe(false))
}

async function submit(result: Flow) {
  await act(async () => {
    await result.current.handleSubmit()
  })
}

/** A paid instance: creating the address is refused until an invoice is paid. */
function paidInstance(minted: Record<string, unknown> = invoice()) {
  respondError('post', CREATE, 402, 'Registration requires payment.')
  return respond('post', MINT, minted)
}

/** Brings the flow to the payment step with a live invoice. */
async function reachPayment(minted?: Record<string, unknown>) {
  const mints = paidInstance(minted)
  const view = mount()
  await pick(view.result, 'satoshi')
  await submit(view.result)
  await waitFor(() => expect(view.result.current.invoice).not.toBeNull())
  return { ...view, mints }
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  vi.clearAllMocks()
  sessionStorage.clear()
  respond('get', CHECK, { available: true })
  verifyCalls = 0
  providerSays({ settled: false })
  // The provider is another origin: the browser preflights, then reads.
  server.use(
    http.options(
      VERIFY,
      () => new HttpResponse(null, { status: 204, headers: CORS })
    ),
    http.get(VERIFY, () => {
      verifyCalls += 1
      return HttpResponse.json(verifyAnswer.body, {
        status: verifyAnswer.status,
        headers: CORS
      })
    })
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('useNewAddressFlow — choosing a username', () => {
  it('refuses a username longer than 16 characters without asking the server', async () => {
    const checks = respond('get', CHECK, { available: true })
    const creates = respond('post', CREATE, { username: 'x' })
    const { result, onCreated } = mount()

    act(() => result.current.setUsername('a'.repeat(17)))

    expect(result.current.formatError).toBe('Max 16 characters.')
    expect(result.current.submitDisabled).toBe(true)
    await submit(result)
    expect(checks).toHaveLength(0)
    expect(creates).toHaveLength(0)
    expect(result.current.step).toBe('username')
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('asks the server about a well-formed username and reports it free', async () => {
    const checks = respond('get', CHECK, { available: true })
    const { result } = mount({ initialUsername: 'satoshi' })

    expect(result.current.submitDisabled).toBe(true)
    await waitFor(() => expect(result.current.available).toBe(true))

    expect(checks.map(r => r.path)).toEqual([`${CHECK}?username=satoshi`])
    expect(result.current.submitDisabled).toBe(false)
    expect(result.current.domain).toBe('lawallet.io')
  })

  it('does not call a username taken just because the check could not be reached', async () => {
    respondNetworkFailure('get', CHECK)
    const { result } = mount()

    await pick(result, 'satoshi')

    expect(result.current.available).toBeNull()
    expect(result.current.submitDisabled).toBe(false)
  })

  it('does not try to create an address the check reported as taken', async () => {
    respond('get', CHECK, { available: false })
    const creates = respond('post', CREATE, { username: 'satoshi' })
    const { result, onCreated } = mount()

    await pick(result, 'satoshi')
    expect(result.current.available).toBe(false)
    expect(result.current.submitDisabled).toBe(true)
    await submit(result)

    expect(creates).toHaveLength(0)
    expect(result.current.step).toBe('username')
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('creates a free address as the signed-in user and reports it once', async () => {
    const creates = respond('post', CREATE, { username: 'satoshi' })
    const { result, onCreated } = mount()

    await pick(result, 'satoshi')
    await submit(result)

    expect(creates).toEqual([
      {
        method: 'POST',
        path: CREATE,
        body: { username: 'satoshi' },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(result.current.step).toBe('success')
    expect(result.current.claimedAddress).toBe('satoshi@lawallet.io')
    expect(result.current.submitting).toBe(false)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it.each([
    ['taken by someone else meanwhile', 409, 'Username is already taken'],
    ['a reserved name', 400, 'This username is reserved'],
    ['refused by a failing server', 500, 'Internal server error']
  ])(
    'claims nothing and shows the server message when the username is %s',
    async (_label, status, message) => {
      respondError('post', CREATE, status, message)
      const mints = respond('post', MINT, invoice())
      const { result, onCreated } = mount()

      await pick(result, 'satoshi')
      await submit(result)

      expect(mocks.toast.error).toHaveBeenCalledWith(message)
      expect(result.current.step).toBe('username')
      expect(result.current.claimedAddress).toBeNull()
      expect(result.current.invoice).toBeNull()
      expect(result.current.submitting).toBe(false)
      expect(result.current.username).toBe('satoshi')
      expect(onCreated).not.toHaveBeenCalled()
      // Only a 402 opens the paid path.
      expect(mints).toHaveLength(0)
    }
  )

  it('claims nothing when the network drops while creating', async () => {
    respondNetworkFailure('post', CREATE)
    const { result, onCreated } = mount()

    await pick(result, 'satoshi')
    await submit(result)

    expect(mocks.toast.error).toHaveBeenCalledTimes(1)
    expect(result.current.step).toBe('username')
    expect(result.current.claimedAddress).toBeNull()
    expect(result.current.submitting).toBe(false)
    expect(onCreated).not.toHaveBeenCalled()
  })
})

describe('useNewAddressFlow — paying for an address', () => {
  it('asks for an invoice for that username and keeps it across a reload', async () => {
    const { result, mints, onCreated } = await reachPayment()

    expect(mints.map(r => r.body)).toEqual([
      { purpose: 'wallet-address', metadata: { username: 'satoshi' } }
    ])
    expect(result.current.step).toBe('payment')
    expect(result.current.paymentStatus).toBe('waiting')
    expect(result.current.invoice).toMatchObject({
      id: 'inv-1',
      bolt11: 'lnbc210n1test',
      amountSats: 21
    })
    expect(stashed()).toMatchObject({ id: 'inv-1', username: 'satoshi' })
    // Nothing is claimed until the payment is seen.
    expect(result.current.claimedAddress).toBeNull()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('says the instance is misconfigured when it wants payment but mints no invoice', async () => {
    paidInstance({ free: true })
    const { result } = mount()

    await pick(result, 'satoshi')
    await submit(result)

    expect(result.current.step).toBe('payment')
    expect(result.current.mintError).toBe(
      'Paid registration is configured but incomplete on this instance. Contact the operator.'
    )
    expect(result.current.invoice).toBeNull()
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()
    expect(verifyCalls).toBe(0)
  })

  it('claims the address with the preimage as soon as the provider reports the payment', async () => {
    providerSays({ settled: true, preimage: 'pre-poll' })
    const claims = respond('post', CLAIM, {
      success: true,
      lightningAddress: 'satoshi@lawallet.io'
    })
    const { result, onCreated } = await reachPayment()

    await waitFor(() => expect(result.current.step).toBe('success'))

    expect(claims).toEqual([
      {
        method: 'POST',
        path: CLAIM,
        body: { preimage: 'pre-poll', username: 'satoshi' },
        authorization: `Bearer ${JWT}`
      }
    ])
    expect(result.current.claimedAddress).toBe('satoshi@lawallet.io')
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it('counts a claim the server already recorded as a success, not an error', async () => {
    providerSays({ settled: true, preimage: 'pre-poll' })
    respondError('post', CLAIM, 409, 'Invoice has already been claimed')
    const { result, onCreated } = await reachPayment()

    await waitFor(() => expect(result.current.step).toBe('success'))

    expect(result.current.claimedAddress).toBe('satoshi@lawallet.io')
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it('returns to the username picker when the paid username was taken meanwhile', async () => {
    providerSays({ settled: true, preimage: 'pre-poll' })
    respondError('post', CLAIM, 409, 'Username is already taken')
    const { result, onCreated } = await reachPayment()

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'Username is already taken'
      )
    )

    await waitFor(() => expect(result.current.step).toBe('username'))
    expect(result.current.claimedAddress).toBeNull()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('keeps the paid invoice after a failed claim so checking again completes it', async () => {
    providerSays({ settled: true, preimage: 'pre-poll' })
    respondNetworkFailure('post', CLAIM)
    const { result, onCreated } = await reachPayment()

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.paymentStatus).toBe('waiting'))
    expect(result.current.step).toBe('payment')
    expect(result.current.invoice).toMatchObject({ id: 'inv-1' })
    expect(sessionStorage.getItem(PENDING_KEY)).not.toBeNull()
    expect(onCreated).not.toHaveBeenCalled()

    const claims = respond('post', CLAIM, { success: true })
    await act(async () => {
      await result.current.handleManualCheck()
    })

    expect(claims.map(r => r.body)).toEqual([
      { preimage: 'pre-poll', username: 'satoshi' }
    ])
    expect(result.current.step).toBe('success')
    // The server did not echo the address: it is the one that was paid for.
    expect(result.current.claimedAddress).toBe('satoshi@lawallet.io')
    expect(onCreated).toHaveBeenCalledTimes(1)
  })

  it('stays on the payment step when the server answers the claim without confirming it', async () => {
    providerSays({ settled: true, preimage: 'pre-poll' })
    const claims = respond('post', CLAIM, { success: false })
    const { result, onCreated } = await reachPayment()

    await waitFor(() => expect(claims).toHaveLength(1))

    expect(result.current.step).toBe('payment')
    expect(result.current.claimedAddress).toBeNull()
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('marks the invoice expired when its time runs out unpaid', async () => {
    const claims = respond('post', CLAIM, { success: true })
    const { result, onCreated } = await reachPayment(
      invoice({ expiresAt: new Date(Date.now() + 400).toISOString() })
    )

    await waitFor(() => expect(result.current.paymentStatus).toBe('expired'))

    expect(result.current.step).toBe('payment')
    expect(claims).toHaveLength(0)
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('leaves the payment step but keeps the invoice stored when the user backs out of paying', async () => {
    const { result, onCreated } = await reachPayment()

    act(() => result.current.backFromPayment())

    expect(result.current.step).toBe('username')
    expect(result.current.invoice).toBeNull()
    expect(result.current.mintError).toBeNull()
    expect(result.current.paymentStatus).toBe('waiting')
    expect(result.current.username).toBe('satoshi')
    // It may be paid already: the next username uses it.
    expect(stashed()).toMatchObject({ id: 'inv-1', username: 'satoshi' })
    expect(onCreated).not.toHaveBeenCalled()
  })

  it('resets to an empty first step, with the invoice still stored, when it is closed mid-payment', async () => {
    const { result, rerender, onCreated } = await reachPayment()

    rerender({ active: false, initialUsername: '' })

    expect(result.current.step).toBe('username')
    expect(result.current.username).toBe('')
    expect(result.current.invoice).toBeNull()
    expect(result.current.available).toBeNull()
    // It may be paid already: the next username uses it.
    expect(stashed()).toMatchObject({ id: 'inv-1', username: 'satoshi' })
    expect(onCreated).not.toHaveBeenCalled()
  })
})

describe('useNewAddressFlow — "I\'ve paid, check now"', () => {
  it('says no payment has arrived yet and claims nothing', async () => {
    const claims = respond('post', CLAIM, { success: true })
    const { result } = await reachPayment()

    await act(async () => {
      await result.current.handleManualCheck()
    })

    expect(mocks.toast).toHaveBeenCalledWith(
      'No payment detected yet. If you just paid, give it a few seconds.'
    )
    expect(claims).toHaveLength(0)
    expect(result.current.step).toBe('payment')
    expect(result.current.manualChecking).toBe(false)
  })

  it('claims on the spot when the payment has landed since the last poll', async () => {
    const claims = respond('post', CLAIM, { success: true })
    const { result, onCreated } = await reachPayment()

    providerSays({ settled: true, preimage: 'pre-manual' })
    await act(async () => {
      await result.current.handleManualCheck()
    })

    expect(claims.map(r => r.body)).toEqual([
      { preimage: 'pre-manual', username: 'satoshi' }
    ])
    expect(result.current.step).toBe('success')
    expect(onCreated).toHaveBeenCalledTimes(1)
  })

  it('tells the user the verifier is unreachable instead of calling the invoice unpaid', async () => {
    const claims = respond('post', CLAIM, { success: true })
    const { result } = await reachPayment()

    providerSays({ status: 'ERROR' }, 503)
    await act(async () => {
      await result.current.handleManualCheck()
    })

    expect(mocks.toast.error).toHaveBeenCalledWith(
      'Couldn’t reach the payment verifier — check your connection and try again.'
    )
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(claims).toHaveLength(0)
    expect(result.current.step).toBe('payment')
    expect(result.current.invoice).not.toBeNull()
  })

  it('asks for a new invoice when this one cannot be verified', async () => {
    const { result } = await reachPayment(invoice({ verify: undefined }))

    await act(async () => {
      await result.current.handleManualCheck()
    })

    expect(mocks.toast.error).toHaveBeenCalledWith(
      'This invoice can’t be re-checked — generate a new one.'
    )
    expect(verifyCalls).toBe(0)
  })
})

describe('useNewAddressFlow — paying from a browser wallet', () => {
  function installWebLn(sendPayment: (bolt11: string) => Promise<unknown>) {
    const webln = {
      enable: vi.fn(async () => {}),
      sendPayment: vi.fn(sendPayment)
    }
    vi.stubGlobal('webln', webln)
    return webln
  }

  it('only offers the wallet button when a WebLN provider is present', async () => {
    const without = await reachPayment()
    expect(without.result.current.hasWebLn).toBe(false)
    without.unmount()
    sessionStorage.clear()

    installWebLn(async () => ({ preimage: 'pre' }))
    const withProvider = mount()
    await waitFor(() => expect(withProvider.result.current.hasWebLn).toBe(true))
  })

  it('pays the invoice through the wallet and claims with the preimage it returns', async () => {
    const webln = installWebLn(async () => ({ preimage: 'pre-webln' }))
    const claims = respond('post', CLAIM, {
      success: true,
      lightningAddress: 'satoshi@lawallet.io'
    })
    const { result, onCreated } = await reachPayment()

    await act(async () => {
      await result.current.handleWebLnPay()
    })

    expect(webln.enable).toHaveBeenCalledTimes(1)
    expect(webln.sendPayment).toHaveBeenCalledWith('lnbc210n1test')
    expect(claims.map(r => r.body)).toEqual([
      { preimage: 'pre-webln', username: 'satoshi' }
    ])
    expect(result.current.step).toBe('success')
    expect(result.current.payingWithWallet).toBe(false)
    expect(onCreated).toHaveBeenCalledTimes(1)
  })

  it('waits for the provider when the wallet hands back no preimage', async () => {
    installWebLn(async () => ({}))
    const claims = respond('post', CLAIM, { success: true })
    const { result } = await reachPayment()

    await act(async () => {
      await result.current.handleWebLnPay()
    })

    expect(claims).toHaveLength(0)
    expect(result.current.step).toBe('payment')
    expect(result.current.payingWithWallet).toBe(false)
  })

  it('stays quiet when the user rejects the payment in the wallet', async () => {
    installWebLn(async () => {
      throw new Error('User rejected the request')
    })
    const claims = respond('post', CLAIM, { success: true })
    const { result } = await reachPayment()

    await act(async () => {
      await result.current.handleWebLnPay()
    })

    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(claims).toHaveLength(0)
    expect(result.current.step).toBe('payment')
    expect(result.current.payingWithWallet).toBe(false)
  })

  it('shows why the wallet could not pay', async () => {
    installWebLn(async () => {
      throw new Error('Insufficient balance')
    })
    const { result } = await reachPayment()

    await act(async () => {
      await result.current.handleWebLnPay()
    })

    expect(mocks.toast.error).toHaveBeenCalledWith('Insufficient balance')
    expect(result.current.step).toBe('payment')
  })

  it('sends one claim when the wallet and a manual check both see the payment', async () => {
    installWebLn(async () => ({ preimage: 'pre-webln' }))
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let claims = 0
    server.use(
      http.post(`*${CLAIM}`, async () => {
        claims += 1
        await gate
        return HttpResponse.json({ success: true })
      })
    )
    const { result, onCreated } = await reachPayment()

    let paying!: Promise<void>
    act(() => {
      paying = result.current.handleWebLnPay()
    })
    await waitFor(() => expect(result.current.paymentStatus).toBe('detected'))

    providerSays({ settled: true, preimage: 'pre-poll' })
    await act(async () => {
      await result.current.handleManualCheck()
    })

    release()
    await act(async () => {
      await paying
    })
    expect(claims).toBe(1)
    expect(result.current.step).toBe('success')
    expect(onCreated).toHaveBeenCalledTimes(1)
  })
})

describe('useNewAddressFlow — coming back after a reload', () => {
  const stash = (value: unknown) =>
    sessionStorage.setItem(
      PENDING_KEY,
      typeof value === 'string' ? value : JSON.stringify(value)
    )

  it('returns to the pending invoice and finishes the claim of a payment made meanwhile', async () => {
    stash({ ...invoice(), username: 'satoshi' })
    providerSays({ settled: true, preimage: 'pre-poll' })
    const claims = respond('post', CLAIM, {
      success: true,
      lightningAddress: 'satoshi@lawallet.io'
    })
    const mints = respond('post', MINT, invoice({ id: 'inv-2' }))
    const { result, onCreated } = mount()

    expect(result.current.step).toBe('payment')
    expect(result.current.username).toBe('satoshi')
    expect(result.current.invoice).toMatchObject({ id: 'inv-1' })

    await waitFor(() => expect(result.current.step).toBe('success'))
    expect(claims.map(r => r.body)).toEqual([
      { preimage: 'pre-poll', username: 'satoshi' }
    ])
    expect(result.current.claimedAddress).toBe('satoshi@lawallet.io')
    expect(onCreated).toHaveBeenCalledTimes(1)
    // The user is not asked to pay a second invoice.
    expect(mints).toHaveLength(0)
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull()
  })

  it('starts from the username when the stored invoice cannot be read', () => {
    stash('{not json')
    const { result } = mount()

    expect(result.current.step).toBe('username')
    expect(result.current.invoice).toBeNull()
  })
})

describe('useNewAddressFlow — copying the invoice', () => {
  it('copies the invoice text and confirms it for two seconds', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const { result } = await reachPayment()

    vi.useFakeTimers()
    await act(async () => {
      result.current.handleCopy()
    })
    expect(writeText).toHaveBeenCalledWith('lnbc210n1test')
    expect(result.current.copied).toBe(true)

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(result.current.copied).toBe(false)
  })

  it('leaves no timer behind when the screen goes away', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) }
    })
    const { result, unmount } = await reachPayment()
    vi.useFakeTimers()
    await act(async () => {
      result.current.handleCopy()
    })
    expect(vi.getTimerCount()).toBe(1)

    unmount()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('has nothing to copy before an invoice exists', () => {
    const writeText = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    const { result } = mount()

    act(() => result.current.handleCopy())

    expect(writeText).not.toHaveBeenCalled()
    expect(result.current.copied).toBe(false)
  })
})
