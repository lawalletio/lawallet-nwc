import { once } from 'node:events'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse, passthrough } from 'msw'
import { server } from '@/tests/mocks/server'
import type { ResolvedListenerConfig } from '@/lib/listener-config'

// What these tests protect: `/v1/nwc/payments` is the road an outgoing
// payment takes to the listener. Once the POST may have left this process the
// only honest answers are the listener's own or "unknown"; "not started" is
// reserved for failures that prove nothing was dispatched, because that is
// the answer callers pay again on (over direct NWC).

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/listener-config', () => ({ getListenerConfig: vi.fn() }))

import { getCurrentReqId } from '@/lib/logger'
import {
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  ListenerPaymentAmbiguousError,
  ListenerUnavailableError,
  prepareListenerPaymentFastPath,
  resetListenerPaymentCircuit
} from '@/lib/wallet/drivers/listener-transport'

const LISTENER = 'http://listener.test:4100'
const SECRET = 'listener-shared-secret-0123456789abcdef!'
const BRIDGE: ResolvedListenerConfig = {
  enabled: true,
  url: LISTENER,
  secret: SECRET,
  requestTimeoutMs: 10_000,
  urlSource: 'settings',
  secretSource: 'settings',
  enabledSource: 'settings'
}

const REQUEST_ID = 'ab'.repeat(32)
const PAYMENT = {
  requestId: REQUEST_ID,
  walletId: 'wallet-1',
  invoice: 'lnbc1invoice',
  paymentHash: 'cd'.repeat(32),
  // The smallest wait the listener accepts: our HTTP budget is then 600 ms.
  waitMs: 100
}
const PAYMENTS = 'POST /v1/nwc/payments'
const JOURNAL = `GET /v1/nwc/payments/${REQUEST_ID}`
const READY = 'GET /ready'

const succeeded = () =>
  HttpResponse.json({
    ok: true,
    status: 'succeeded',
    requestId: REQUEST_ID,
    preimage: 'ef'.repeat(32),
    feesPaidMsats: 2000
  })
const ready = () =>
  HttpResponse.json({ status: 'ready', capabilities: ['nwc_payments_v1'] })
const hang = () => new Promise<Response>(() => undefined)

type Hit = {
  route: string
  authorization: string | null
  requestId: string | null
  body: unknown
}
/** Every request that reached the listener, in order. */
let hits: Hit[]
/** What the listener answers per `METHOD /path`; anything else is dropped. */
let listener: Record<string, () => Response | Promise<Response>>

const routesHit = () => hits.map(hit => hit.route)

beforeEach(() => {
  hits = []
  listener = {}
  resetListenerPaymentCircuit()
  server.use(
    http.all(`${LISTENER}/*`, async ({ request }) => {
      const route = `${request.method} ${new URL(request.url).pathname}`
      hits.push({
        route,
        authorization: request.headers.get('authorization'),
        requestId: request.headers.get('x-request-id'),
        body: request.method === 'POST' ? await request.json() : null
      })
      return listener[route]?.() ?? HttpResponse.error()
    })
  )
})

afterEach(() => {
  // Also cancels the half-open probe timer a failed payment leaves behind.
  resetListenerPaymentCircuit()
  vi.mocked(getCurrentReqId).mockReset()
  vi.useRealTimers()
})

describe('listenerNwcPayment: nothing is sent without a usable listener', () => {
  it.each([
    ['is disabled', { enabled: false }],
    ['has no URL', { url: null }],
    ['has no shared secret', { secret: null }]
  ])(
    'answers not_started without any HTTP request when the listener %s',
    async (_label, override) => {
      const result = await listenerNwcPayment(
        { ...BRIDGE, ...override },
        PAYMENT
      )

      expect(result).toMatchObject({
        ok: false,
        status: 'not_started',
        requestId: REQUEST_ID,
        error: { code: 'wallet_not_ready' }
      })
      expect(hits).toEqual([])
    }
  )
})

describe('listenerNwcPayment: answers from the listener', () => {
  it('submits the payment once, authenticated, and returns the settled result', async () => {
    listener[PAYMENTS] = succeeded
    vi.mocked(getCurrentReqId).mockReturnValue('req-42')

    const result = await listenerNwcPayment(BRIDGE, PAYMENT)

    expect(result).toEqual({
      ok: true,
      status: 'succeeded',
      requestId: REQUEST_ID,
      preimage: 'ef'.repeat(32),
      feesPaidMsats: 2000
    })
    expect(hits).toEqual([
      {
        route: PAYMENTS,
        authorization: `Bearer ${SECRET}`,
        // The web request id travels along so both logs can be joined.
        requestId: 'req-42',
        body: PAYMENT
      }
    ])
  })

  it.each([
    [60_000, 8000],
    [1, 100]
  ])(
    'asks the listener to wait %i ms as %i ms (its 100 ms..8 s window)',
    async (asked, sent) => {
      listener[PAYMENTS] = succeeded

      await listenerNwcPayment(BRIDGE, { ...PAYMENT, waitMs: asked })

      expect(hits[0].body).toMatchObject({ waitMs: sent })
    }
  )

  it.each(['pending', 'unknown'] as const)(
    'reports a %s payment as %s, never as rejected or not started',
    async status => {
      listener[PAYMENTS] = () =>
        HttpResponse.json(
          { ok: false, status, requestId: REQUEST_ID },
          { status: 202 }
        )

      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toEqual({
        ok: false,
        status,
        requestId: REQUEST_ID
      })
    }
  )

  it('skips the listener for that wallet only, for 5 s after it said not_started', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    listener[PAYMENTS] = () =>
      HttpResponse.json(
        {
          ok: false,
          status: 'not_started',
          requestId: REQUEST_ID,
          error: { code: 'wallet_not_ready', message: 'still connecting' }
        },
        { status: 503 }
      )

    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
      status: 'not_started',
      error: { message: 'still connecting' }
    })
    // Same wallet again: answered locally.
    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
      status: 'not_started'
    })
    await expect(
      prepareListenerPaymentFastPath(BRIDGE, PAYMENT.walletId)
    ).resolves.toBe(false)
    expect(routesHit()).toEqual([PAYMENTS])

    // Another wallet is not affected.
    listener[PAYMENTS] = succeeded
    await expect(
      listenerNwcPayment(BRIDGE, { ...PAYMENT, walletId: 'wallet-2' })
    ).resolves.toMatchObject({ ok: true })

    // And the first wallet is tried again once the 5 s have passed.
    vi.setSystemTime(Date.now() + 5001)
    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
      ok: true
    })
    expect(routesHit()).toEqual([PAYMENTS, PAYMENTS, PAYMENTS])
  })
})

describe('listenerNwcPayment: outcome unknown (the POST may have been dispatched)', () => {
  it('raises an ambiguous error, not a failure, when the listener does not answer in time', async () => {
    listener[PAYMENTS] = hang

    const error = await listenerNwcPayment(BRIDGE, PAYMENT).catch(
      (e: unknown) => e
    )

    expect(error).toBeInstanceOf(ListenerPaymentAmbiguousError)
    // Not the "transport failed, go direct" error of the generic proxy.
    expect(error).not.toBeInstanceOf(ListenerUnavailableError)
    expect((error as Error).message).toMatch(/outcome is unknown/)
    expect(routesHit()).toEqual([PAYMENTS])
  })

  it('raises an ambiguous error when the connection drops after the POST was sent', async () => {
    listener[PAYMENTS] = () => HttpResponse.error()

    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).rejects.toBeInstanceOf(
      ListenerPaymentAmbiguousError
    )
  })

  it.each([
    [
      'resets the connection',
      'ECONNRESET',
      (socket: Socket) => socket.resetAndDestroy()
    ],
    [
      'closes the connection without answering',
      'UND_ERR_SOCKET',
      (socket: Socket) => socket.destroy()
    ]
  ])(
    'raises an ambiguous error when a listener that has the POST %s (%s)',
    async (_label, code, drop) => {
      // A real socket, so the error shape is the runtime's own.
      let received = ''
      const tcp = createServer(socket => {
        socket.on('error', () => undefined)
        socket.on('data', chunk => {
          received += chunk
          if (received.includes(REQUEST_ID)) drop(socket)
        })
      }).listen(0, '127.0.0.1')
      await once(tcp, 'listening')
      const url = `http://127.0.0.1:${(tcp.address() as AddressInfo).port}`
      server.use(http.all(`${url}/*`, () => passthrough()))

      const error = await listenerNwcPayment({ ...BRIDGE, url }, PAYMENT)
        .catch((e: unknown) => e)
        .finally(() => tcp.close())

      expect(received).toContain('POST /v1/nwc/payments')
      expect(error).toBeInstanceOf(ListenerPaymentAmbiguousError)
      expect(error).toMatchObject({ cause: { cause: { code } } })
    }
  )

  it.each([
    [
      'HTTP 500 with a non-JSON body',
      () => new Response('boom', { status: 500 })
    ],
    ['HTTP 502 from a gateway', () => new Response('<html>', { status: 502 })],
    [
      'HTTP 200 with a non-JSON body',
      () => new Response('ok', { status: 200 })
    ],
    [
      'HTTP 500 with JSON that is not a payment answer',
      () => HttpResponse.json({ error: 'internal' }, { status: 500 })
    ],
    [
      'HTTP 200 with a payment answer missing its status',
      () => HttpResponse.json({ ok: false, requestId: REQUEST_ID })
    ],
    [
      'an answer for another request id',
      () =>
        HttpResponse.json({
          ok: false,
          status: 'not_started',
          requestId: '99'.repeat(32)
        })
    ]
  ])('raises an ambiguous error on %s', async (_label, respond) => {
    listener[PAYMENTS] = respond

    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).rejects.toBeInstanceOf(
      ListenerPaymentAmbiguousError
    )
  })

  it('does not submit further payments to a listener that just answered ambiguously', async () => {
    listener[PAYMENTS] = () => new Response('boom', { status: 500 })
    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).rejects.toBeInstanceOf(
      ListenerPaymentAmbiguousError
    )

    listener[PAYMENTS] = succeeded
    const next = await listenerNwcPayment(BRIDGE, {
      ...PAYMENT,
      requestId: '11'.repeat(32)
    })

    expect(next).toMatchObject({
      status: 'not_started',
      requestId: '11'.repeat(32)
    })
    expect(routesHit()).toEqual([PAYMENTS])
  })
})

describe('listenerNwcPayment: failures that prove nothing was dispatched', () => {
  it('answers not_started when the listener refuses the TCP connection', async () => {
    // A real refused connection (a port nothing listens on any more), so the
    // error shape is the runtime's own.
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const refused = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`
    probe.close()
    await once(probe, 'close')
    server.use(http.all(`${refused}/*`, () => passthrough()))

    const result = await listenerNwcPayment(
      { ...BRIDGE, url: refused },
      PAYMENT
    )

    expect(result).toMatchObject({
      ok: false,
      status: 'not_started',
      requestId: REQUEST_ID,
      error: { code: 'wallet_not_ready' }
    })
  })

  it.each([
    ['400 (validation)', () => new Response('bad request', { status: 400 })],
    ['401 (wrong secret)', () => new Response('nope', { status: 401 })],
    [
      '401 with a JSON error body',
      () => HttpResponse.json({ error: 'unauthorized' }, { status: 401 })
    ],
    [
      '400 with a JSON error body',
      () => HttpResponse.json({ error: 'invalid' }, { status: 400 })
    ]
  ])(
    'answers not_started on HTTP %s and pauses the listener path',
    async (_label, respond) => {
      listener[PAYMENTS] = respond

      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
        ok: false,
        status: 'not_started',
        requestId: REQUEST_ID
      })

      listener[PAYMENTS] = succeeded
      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
        status: 'not_started'
      })
      expect(routesHit()).toEqual([PAYMENTS])
    }
  )

  it.each([
    ['a plain 404', () => new Response('not found', { status: 404 })],
    [
      'a JSON 404',
      () => HttpResponse.json({ error: 'not found' }, { status: 404 })
    ]
  ])(
    'remembers for a minute that an old listener has no payment endpoint (%s)',
    async (_label, respond) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      listener[PAYMENTS] = respond

      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
        status: 'not_started'
      })

      // Past the 5 s circuit, still inside the 60 s "unsupported" memory.
      listener[PAYMENTS] = succeeded
      vi.setSystemTime(Date.now() + 30_000)
      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
        status: 'not_started'
      })
      await expect(
        prepareListenerPaymentFastPath(BRIDGE, PAYMENT.walletId)
      ).resolves.toBe(false)
      expect(routesHit()).toEqual([PAYMENTS])

      vi.setSystemTime(Date.now() + 30_001)
      await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
        ok: true
      })
    }
  )
})

describe('listener payment circuit recovery', () => {
  it('re-probes /ready 5 s after a failure and takes payments again once the listener is ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    listener[PAYMENTS] = () => new Response('nope', { status: 401 })
    listener[READY] = ready

    await listenerNwcPayment(BRIDGE, PAYMENT)
    await vi.advanceTimersByTimeAsync(5000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(routesHit()).toEqual([PAYMENTS, READY]))

    listener[PAYMENTS] = succeeded
    await vi.waitFor(async () =>
      expect(await listenerNwcPayment(BRIDGE, PAYMENT)).toMatchObject({
        ok: true
      })
    )
  })
})

describe('prepareListenerPaymentFastPath', () => {
  it.each([
    ['is disabled', { enabled: false }],
    ['has no URL', { url: null }],
    ['has no shared secret', { secret: null }]
  ])(
    'keeps payments on direct NWC, without probing, when the listener %s',
    async (_label, override) => {
      await expect(
        prepareListenerPaymentFastPath({ ...BRIDGE, ...override }, 'wallet-1')
      ).resolves.toBe(false)
      expect(hits).toEqual([])
    }
  )

  it.each([
    [
      'answers /ready with HTTP 500',
      () => new Response('down', { status: 500 })
    ],
    [
      'is ready but does not advertise nwc_payments_v1',
      () => HttpResponse.json({ status: 'ready', capabilities: ['other'] })
    ],
    [
      'answers /ready without a capability list',
      () => HttpResponse.json({ status: 'ready' })
    ]
  ])(
    'keeps payments on direct NWC when the listener %s, and does not probe again right away',
    async (_label, respond) => {
      listener[READY] = respond

      await expect(
        prepareListenerPaymentFastPath(BRIDGE, 'wallet-1')
      ).resolves.toBe(false)
      await expect(
        prepareListenerPaymentFastPath(BRIDGE, 'wallet-1')
      ).resolves.toBe(false)

      expect(routesHit()).toEqual([READY])
    }
  )

  it('sends concurrent payments direct while the first readiness probe is still in flight', async () => {
    let release!: (response: Response) => void
    listener[READY] = () => new Promise<Response>(r => (release = r))

    const first = prepareListenerPaymentFastPath(BRIDGE, 'wallet-1')
    await expect(
      prepareListenerPaymentFastPath(BRIDGE, 'wallet-2')
    ).resolves.toBe(false)
    // A payment arriving mid-probe is not submitted to the listener either.
    await expect(listenerNwcPayment(BRIDGE, PAYMENT)).resolves.toMatchObject({
      status: 'not_started'
    })

    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release(ready())
    await expect(first).resolves.toBe(true)
    expect(routesHit()).toEqual([READY])
  })
})

describe('getListenerNwcPayment: reading the journal never dispatches', () => {
  it('returns the journaled result, with auth, for the request id it was asked about', async () => {
    // Request ids are hex: the caller's casing must not hide a result.
    const asked = `GET /v1/nwc/payments/${REQUEST_ID.toUpperCase()}`
    listener[asked] = succeeded
    vi.mocked(getCurrentReqId).mockReturnValue('req-7')

    await expect(
      getListenerNwcPayment(BRIDGE, REQUEST_ID.toUpperCase())
    ).resolves.toMatchObject({ ok: true, preimage: 'ef'.repeat(32) })
    expect(hits).toEqual([
      {
        route: asked,
        authorization: `Bearer ${SECRET}`,
        requestId: 'req-7',
        body: null
      }
    ])
  })

  it('still reads the journal after the operator disabled the listener for new payments', async () => {
    listener[JOURNAL] = succeeded

    await expect(
      getListenerNwcPayment({ ...BRIDGE, enabled: false }, REQUEST_ID)
    ).resolves.toMatchObject({ ok: true })
  })

  it.each([
    ['has no URL', { url: null }],
    ['has no shared secret', { secret: null }]
  ])(
    'knows nothing, without any HTTP request, when the listener %s',
    async (_label, override) => {
      await expect(
        getListenerNwcPayment({ ...BRIDGE, ...override }, REQUEST_ID)
      ).resolves.toBeNull()
      expect(hits).toEqual([])
    }
  )

  it.each([
    ['is unreachable', () => HttpResponse.error()],
    ['has no such request (404)', () => new Response('', { status: 404 })],
    [
      'answers HTTP 500 with a non-JSON body',
      () => new Response('boom', { status: 500 })
    ],
    [
      'answers JSON that is not a payment result',
      () => HttpResponse.json({ hello: 1 })
    ],
    [
      'answers with the result of another request',
      () =>
        HttpResponse.json({
          ok: true,
          status: 'succeeded',
          requestId: '99'.repeat(32),
          preimage: 'ef'.repeat(32)
        })
    ]
  ])(
    'reports no result (never a made-up success or failure) when the listener %s',
    async (_label, respond) => {
      listener[JOURNAL] = respond

      await expect(
        getListenerNwcPayment(BRIDGE, REQUEST_ID)
      ).resolves.toBeNull()
      expect(routesHit()).toEqual([JOURNAL])
    }
  )

  it('reports no result when the journal read times out', async () => {
    listener[JOURNAL] = hang

    await expect(
      getListenerNwcPayment({ ...BRIDGE, requestTimeoutMs: 50 }, REQUEST_ID)
    ).resolves.toBeNull()
  })
})

describe('listenerNwcRequest: timeouts on the generic proxy', () => {
  const lookup = {
    connectionString: 'nostr+walletconnect://abc?relay=wss%3A%2F%2Fr&secret=s',
    method: 'lookup_invoice' as const,
    params: { payment_hash: 'cd'.repeat(32) }
  }

  it('reports a lookup that timed out as listener-unavailable and stops calling the listener', async () => {
    listener['POST /nwc/request'] = hang
    const bridge = { ...BRIDGE, requestTimeoutMs: 50 }

    await expect(listenerNwcRequest(bridge, lookup)).rejects.toBeInstanceOf(
      ListenerUnavailableError
    )
    await expect(listenerNwcRequest(bridge, lookup)).rejects.toThrow(
      'Listener bridge circuit open'
    )
    expect(routesHit()).toEqual(['POST /nwc/request'])
  })

  // Expected: what `listenerNwcPayment` already reports for a timeout.
  it.fails(
    'tells a pay_invoice without an answer apart from a listener that is unavailable',
    async () => {
      listener['POST /nwc/request'] = hang

      const error = await listenerNwcRequest(
        { ...BRIDGE, requestTimeoutMs: 50 },
        { ...lookup, method: 'pay_invoice', params: { invoice: 'lnbc1' } }
      ).catch((e: unknown) => e)

      expect(routesHit()).toEqual(['POST /nwc/request'])
      expect(error).not.toBeInstanceOf(ListenerUnavailableError)
    }
  )
})
