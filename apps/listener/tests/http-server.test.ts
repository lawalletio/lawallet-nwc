import type { AddressInfo } from 'node:net'
import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import { listenerStatusResponseSchema } from '@lawallet-nwc/shared'
import type { ListenerEnv } from '../src/env'
import { createHttpServer, type HttpServerDeps } from '../src/http/server'
import { metrics as baseMetrics, type Metrics } from '../src/metrics'
import { computeNwcPaymentRequestId } from '../src/nwc/payments'
import { NwcPoolError, type NwcPool } from '../src/nwc/pool'
import { reportError } from '../src/sentry'

vi.mock('../src/sentry', () => ({ reportError: vi.fn() }))

const SECRET = 'listener-secret-0123456789abcdef'
const env = {
  LISTENER_AUTH_SECRET: SECRET,
  NWC_REQUEST_TIMEOUT_MS: 30_000,
  RECONCILE_INTERVAL_MS: 300_000
} as ListenerEnv
const requestId = 'a'.repeat(64)
const CS = 'nostr+walletconnect://pubkey?relay=wss://relay.test&secret=s'

const servers: ReturnType<typeof createHttpServer>[] = []
const nwcPool = {
  readinessSummary: vi.fn(() => ({ total: 0, ready: 0, notReady: 0 })),
  relaySummary: vi.fn(),
  snapshot: vi.fn(),
  request: vi.fn()
}
const query = vi.fn()
let metrics: Metrics

/** Starts the server and returns a client that already holds the secret. */
async function start(overrides: Partial<HttpServerDeps> = {}) {
  const server = createHttpServer({
    env,
    log: pino({ level: 'silent' }),
    metrics,
    pgPool: { query } as unknown as pg.Pool,
    nwcPool: nwcPool as unknown as NwcPool,
    nwcPayments: { submit: vi.fn(), status: vi.fn() },
    ...overrides
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return (path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${SECRET}` },
      body:
        body === undefined || typeof body === 'string'
          ? (body as string | undefined)
          : JSON.stringify(body)
    })
}

beforeEach(() => {
  metrics = { ...baseMetrics, startedAt: new Date() }
  query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 })
  nwcPool.relaySummary.mockReset().mockReturnValue([])
  nwcPool.snapshot.mockReset().mockReturnValue([])
  nwcPool.request.mockReset()
  vi.mocked(reportError).mockClear()
})

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(server => new Promise(resolve => server.close(resolve)))
  )
})

describe('POST /nwc/request', () => {
  const body = {
    connectionString: CS,
    walletId: 'wallet-1',
    method: 'get_balance',
    params: {}
  }

  it('answers with the wallet result and the default time limit', async () => {
    nwcPool.request.mockResolvedValue({ balance: 21_000 })
    const call = await start()

    const response = await call('/nwc/request', body)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      result: { balance: 21_000 }
    })
    expect(nwcPool.request).toHaveBeenCalledWith(CS, 'get_balance', {}, 30_000)
    expect(metrics).toMatchObject({ nwcRequests: 1, nwcRequestErrors: 0 })
  })

  it('honours the time limit the caller asks for', async () => {
    nwcPool.request.mockResolvedValue({})
    const call = await start()

    await call('/nwc/request', { ...body, timeoutMs: 1_500 })

    expect(nwcPool.request.mock.calls[0][3]).toBe(1_500)
  })

  it('announces a new invoice, and nothing else, to the zap scheduler', async () => {
    const onInvoiceMinted = vi.fn()
    nwcPool.request.mockResolvedValue({})
    const call = await start({ onInvoiceMinted })

    await call('/nwc/request', body)
    expect(onInvoiceMinted).not.toHaveBeenCalled()

    const minted = { ...body, method: 'make_invoice', params: { amount: 1000 } }
    await call('/nwc/request', minted)
    expect(onInvoiceMinted).toHaveBeenCalledTimes(1)

    nwcPool.request.mockRejectedValue(new NwcPoolError('timeout', 'slow'))
    await call('/nwc/request', minted)
    expect(onInvoiceMinted).toHaveBeenCalledTimes(1)
  })

  // The status is what web reads to choose between a direct connection and a
  // final failure.
  it.each([
    ['wallet_not_found', 404],
    ['wallet_not_connected', 503],
    ['wallet_error', 502],
    ['timeout', 504],
    ['relay_error', 502]
  ] as const)('maps %s to HTTP %i', async (code, status) => {
    nwcPool.request.mockRejectedValue(new NwcPoolError(code, 'why it failed'))
    const call = await start()

    const response = await call('/nwc/request', body)

    expect(response.status).toBe(status)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { code, message: 'why it failed' }
    })
    expect(metrics.nwcRequestErrors).toBe(1)
  })

  it("passes the wallet's own NIP-47 code through", async () => {
    nwcPool.request.mockRejectedValue(
      new NwcPoolError('wallet_error', 'too much today', 'QUOTA_EXCEEDED')
    )
    const call = await start()

    const response = await call('/nwc/request', body)

    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'wallet_error', walletErrorCode: 'QUOTA_EXCEEDED' }
    })
  })

  it('hides an unexpected error from the caller and reports it', async () => {
    const failure = new TypeError('cannot read secret of undefined')
    nwcPool.request.mockRejectedValue(failure)
    const call = await start()

    const response = await call('/nwc/request', body)

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        code: 'relay_error',
        message: 'Unexpected NWC transport error'
      }
    })
    expect(reportError).toHaveBeenCalledWith(
      failure,
      'nwc_request.unexpected_error'
    )
  })

  it.each([
    ['not JSON', '{oops'],
    ['an unknown method', { ...body, method: 'drain_wallet' }],
    ['no connection string', { ...body, connectionString: undefined }]
  ])('refuses %s before it reaches a wallet', async (_name, invalid) => {
    const call = await start()

    const response = await call('/nwc/request', invalid)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'validation_error' }
    })
    expect(nwcPool.request).not.toHaveBeenCalled()
    expect(metrics.nwcRequests).toBe(0)
  })

  // The connection is cut before the answer is written.
  it.fails('answers 413 to a body over the limit', async () => {
    const call = await start()

    const response = await call('/nwc/request', 'x'.repeat(200_000))

    expect(response.status).toBe(413)
  })

  it('never hands a body over the limit to a wallet', async () => {
    const call = await start()

    await call(
      '/nwc/request',
      JSON.stringify({ ...body, params: { pad: 'x'.repeat(200_000) } })
    ).catch(() => null)

    expect(nwcPool.request).not.toHaveBeenCalled()
  })
})

describe('/v1/nwc/payments', () => {
  const payment = {
    requestId: requestId.toUpperCase(),
    walletId: 'wallet-1',
    invoice: 'lnbc1invoice'
  }

  it('refuses a payment without its hash, naming the request it refused', async () => {
    const submit = vi.fn()
    const call = await start({ nwcPayments: { submit, status: vi.fn() } })

    const response = await call('/v1/nwc/payments', payment)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      status: 'rejected',
      requestId,
      error: { code: 'validation_error' }
    })
    expect(submit).not.toHaveBeenCalled()
  })

  it.each([
    ['a request id that is no hash', { ...payment, requestId: '<script>' }],
    ['no object at all', 'null']
  ])('does not echo %s', async (_name, invalid) => {
    const call = await start()

    const response = await call('/v1/nwc/payments', invalid)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      requestId: '0'.repeat(64)
    })
  })

  it('refuses a payment that is not JSON', async () => {
    const submit = vi.fn()
    const call = await start({ nwcPayments: { submit, status: vi.fn() } })

    expect((await call('/v1/nwc/payments', '{oops')).status).toBe(400)
    expect(submit).not.toHaveBeenCalled()
  })

  it('never submits a payment whose body is over the limit', async () => {
    const submit = vi.fn()
    const call = await start({ nwcPayments: { submit, status: vi.fn() } })

    await call('/v1/nwc/payments', {
      ...payment,
      requestId: computeNwcPaymentRequestId('wallet-1', 'c'.repeat(64)),
      paymentHash: 'c'.repeat(64),
      // Valid but for its size: the schema ignores an unknown field.
      pad: 'x'.repeat(200_000)
    }).catch(() => null)

    expect(submit).not.toHaveBeenCalled()
  })

  it('refuses to look up a malformed request id', async () => {
    const status = vi.fn()
    const call = await start({ nwcPayments: { submit: vi.fn(), status } })

    const response = await call('/v1/nwc/payments/nope')

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'validation_error' }
    })
    expect(status).not.toHaveBeenCalled()
  })

  // 503 means "nothing was sent, pay another way", so a failure after the
  // payment was accepted must never use it.
  it('answers 500, not 503, when the journal breaks under a payment', async () => {
    const failure = new Error('connection terminated')
    const call = await start({
      nwcPayments: {
        submit: vi.fn().mockRejectedValue(failure),
        status: vi.fn()
      }
    })

    const response = await call('/v1/nwc/payments', {
      ...payment,
      paymentHash: 'c'.repeat(64)
    })

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'internal_error' })
    expect(reportError).toHaveBeenCalledWith(failure, 'http.unhandled_error')
  })

  it.each([
    ['rejected', { code: 'wallet_error', message: 'no balance' }, 422],
    ['rejected', { code: 'validation_error', message: 'bad invoice' }, 400],
    ['unknown', { code: 'relay_error', message: 'no answer' }, 202]
  ] as const)(
    'answers a %s payment (%o) with HTTP %i',
    async (status, error, http) => {
      const call = await start({
        nwcPayments: {
          submit: vi.fn(),
          status: vi
            .fn()
            .mockResolvedValue({ ok: false, status, requestId, error })
        }
      })

      const response = await call(`/v1/nwc/payments/${requestId}`)

      expect(response.status).toBe(http)
      await expect(response.json()).resolves.toMatchObject({ status, error })
    }
  )

  // No `nwcPayments`: the server builds the durable service itself.
  describe('for a wallet the pool has not seen yet', () => {
    const invoice =
      'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'
    const paymentHash =
      'f5636521e98000697a6700b979c288ddad56cb3995a2eb07550872c466ccc3e5'
    const id = computeNwcPaymentRequestId('wallet-new', paymentHash)
    const connectionString = `nostr+walletconnect://${'a'.repeat(64)}?relay=wss://relay.test&secret=${'b'.repeat(64)}`

    /** Pays with `wallet-new`, which the database holds or not. */
    async function pay(walletRows: unknown[]) {
      query.mockImplementation(async (sql: string) =>
        sql.includes('"RemoteWallet"')
          ? { rows: walletRows, rowCount: walletRows.length }
          : {
              rows: [
                {
                  request_id: id,
                  wallet_id: 'wallet-new',
                  invoice,
                  payment_hash: paymentHash,
                  state: 'pending',
                  created_at: new Date(),
                  updated_at: new Date()
                }
              ],
              rowCount: 1
            }
      )
      let pooled = false
      const reconcileOne = vi.fn(async () => {
        pooled = true
      })
      const payInvoiceByWalletId = vi
        .fn()
        .mockRejectedValue(new NwcPoolError('wallet_error', 'no balance'))
      const call = await start({
        nwcPayments: undefined,
        nwcPool: {
          ...nwcPool,
          isReady: () => false,
          hasWallet: () => pooled,
          waitUntilReady: async () => pooled,
          reconcileOne,
          payInvoiceByWalletId
        } as unknown as NwcPool
      })
      const response = await call('/v1/nwc/payments', {
        requestId: id,
        walletId: 'wallet-new',
        invoice,
        paymentHash
      })
      return { response, reconcileOne, payInvoiceByWalletId }
    }

    it('connects the wallet and pays', async () => {
      const { response, reconcileOne, payInvoiceByWalletId } = await pay([
        { id: 'wallet-new', name: 'New', userId: 'u1', connectionString }
      ])

      expect(reconcileOne.mock.calls).toEqual([
        [
          'wallet-new',
          { id: 'wallet-new', name: 'New', userId: 'u1', connectionString }
        ]
      ])
      expect(payInvoiceByWalletId.mock.calls).toEqual([['wallet-new', invoice]])
      // The wallet's own answer, so the payment did reach it.
      expect(response.status).toBe(422)
    })

    it('sends nothing when the database has no such wallet', async () => {
      const { response, reconcileOne, payInvoiceByWalletId } = await pay([])

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        status: 'not_started',
        error: { code: 'wallet_not_found' }
      })
      expect(
        query.mock.calls.filter(([sql]) => sql.includes('"RemoteWallet"'))
      ).toEqual([[expect.any(String), ['wallet-new']]])
      expect(reconcileOne).not.toHaveBeenCalled()
      expect(payInvoiceByWalletId).not.toHaveBeenCalled()
    })
  })
})

describe('GET /status', () => {
  it('names the parts it could not read and still answers with the rest', async () => {
    nwcPool.relaySummary.mockImplementation(() => {
      throw new Error('relay map gone')
    })
    nwcPool.snapshot.mockImplementation(() => {
      throw new Error('pool gone')
    })
    query.mockRejectedValue(new Error('connection refused'))
    const call = await start()

    const response = await call('/status')

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      relays: [],
      connections: [],
      recentEvents: [],
      degraded: ['relays', 'connections', 'recentEvents']
    })
  })

  it('shows an event with the details only its raw payload has', async () => {
    const receivedAt = new Date('2026-12-01T10:00:00Z')
    query.mockResolvedValue({
      rowCount: 2,
      rows: [
        {
          event_key: 'k1',
          wallet_id: 'wallet-1',
          wallet_name: 'Till',
          notification_type: 'payment_sent',
          payment_hash: 'c'.repeat(64),
          amount_msats: '21000',
          settled_at: new Date('2026-12-01T09:59:58Z'),
          payload: {
            fees_paid: 12,
            invoice: 'lnbc1',
            preimage: 'd'.repeat(64)
          },
          received_at: receivedAt,
          webhook_status: 'failed',
          webhook_attempts: 3,
          webhook_last_error: 'HTTP 503',
          webhook_next_attempt_at: new Date('2026-12-01T10:05:00Z'),
          recovered: true
        },
        {
          event_key: 'k2',
          wallet_id: 'wallet-1',
          wallet_name: null,
          notification_type: 'payment_received',
          payment_hash: null,
          amount_msats: null,
          settled_at: null,
          payload: null,
          received_at: receivedAt,
          webhook_status: 'pending',
          webhook_attempts: 0,
          webhook_last_error: null,
          webhook_next_attempt_at: null,
          recovered: false
        }
      ]
    })
    const call = await start()

    const body = await (await call('/status')).json()

    // Read back through the schema web uses.
    const { recentEvents, degraded } = listenerStatusResponseSchema.parse(body)
    expect(degraded).toBeUndefined()
    expect(recentEvents).toMatchObject([
      {
        eventKey: 'k1',
        walletName: 'Till',
        amountMsats: 21_000,
        feesPaidMsats: 12,
        invoice: 'lnbc1',
        preimage: 'd'.repeat(64),
        settledAt: 1_796_119_198,
        webhookStatus: 'failed',
        webhookLastError: 'HTTP 503',
        webhookNextAttemptAt: '2026-12-01T10:05:00.000Z',
        recovered: true
      },
      {
        eventKey: 'k2',
        walletName: null,
        feesPaidMsats: null,
        invoice: null,
        preimage: null,
        settledAt: null,
        webhookNextAttemptAt: null
      }
    ])
  })
})

it('answers 404 to a path it does not serve, once the caller is known', async () => {
  const call = await start()
  expect((await call('/nope')).status).toBe(404)

  const { port } = servers[0].address() as AddressInfo
  expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(401)
})
