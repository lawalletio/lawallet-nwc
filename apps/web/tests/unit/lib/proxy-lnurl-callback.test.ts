import { afterEach, describe, expect, it, vi } from 'vitest'

// A callback on our own origin goes through plain `fetch`, which is what lets
// these tests answer it without a socket.
vi.mock('@/lib/proxy/local-destination', () => ({
  resolveSelfOrigin: vi.fn(async () => 'http://self.test'),
  resolveLocalDestination: vi.fn(async () => null)
}))

import {
  DestinationRejectedError,
  requestDestinationInvoice
} from '@/lib/proxy/lnurl'

const metadata = { callback: 'http://self.test/cb' } as never

function answer(body: unknown, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('requestDestinationInvoice', () => {
  // The forwarding reconciler records this one on the leg instead of
  // reporting it, so it has to stay distinguishable from every other failure.
  it('raises DestinationRejectedError with the reason on status ERROR', async () => {
    answer({ status: 'ERROR', reason: 'amount must be a whole sat amount' })

    const error = await requestDestinationInvoice({
      metadata,
      amountMsats: 1500
    }).catch(e => e)

    expect(error).toBeInstanceOf(DestinationRejectedError)
    expect(error.message).toBe('amount must be a whole sat amount')
  })

  it('falls back to a generic reason when the destination gives none', async () => {
    answer({ status: 'ERROR' })

    await expect(
      requestDestinationInvoice({ metadata, amountMsats: 1000 })
    ).rejects.toThrow('Destination callback rejected payment')
  })

  it('reads a refusal sent with a 4xx status', async () => {
    answer({ status: 'ERROR', reason: 'amount out of range' }, 400)

    const error = await requestDestinationInvoice({
      metadata,
      amountMsats: 1000
    }).catch(e => e)

    expect(error).toBeInstanceOf(DestinationRejectedError)
    expect(error.message).toBe('amount out of range')
  })

  it('keeps a 5xx an HTTP failure whatever its body says', async () => {
    answer({ status: 'ERROR', reason: 'upstream down' }, 503)

    const error = await requestDestinationInvoice({
      metadata,
      amountMsats: 1000
    }).catch(e => e)

    expect(error).not.toBeInstanceOf(DestinationRejectedError)
    expect(error.message).toBe('Destination callback returned HTTP 503')
  })

  it('does not treat an HTTP failure as a destination rejection', async () => {
    answer({}, 502)

    const error = await requestDestinationInvoice({
      metadata,
      amountMsats: 1000
    }).catch(e => e)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(DestinationRejectedError)
  })

  it('says how much was requested and how much was invoiced', async () => {
    answer({
      pr: 'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'
    })

    await expect(
      requestDestinationInvoice({ metadata, amountMsats: 300_000_000 })
    ).rejects.toThrow(
      'Destination invoice is for 250000000 msats, but 300000000 msats were requested'
    )
  })
})
