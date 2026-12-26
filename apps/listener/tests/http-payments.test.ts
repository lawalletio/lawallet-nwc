import type { AddressInfo } from 'node:net'
import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import type { NwcPaymentResponse } from '@lawallet-nwc/shared'
import type { ListenerEnv } from '../src/env'
import { createHttpServer } from '../src/http/server'
import { metrics as baseMetrics, type Metrics } from '../src/metrics'
import type { NwcPool } from '../src/nwc/pool'
import type { NwcPaymentService } from '../src/nwc/payments'
import { listenerStatusResponseSchema } from '@lawallet-nwc/shared'
import packageJson from '../package.json'

const LEGACY_SECRET = 'legacy-listener-secret-0123456789abcdef'
const REQUEST_SECRET = 'request-listener-secret-0123456789abcdef'
const requestId = 'a'.repeat(64)

const env = {
  LISTENER_AUTH_SECRET: LEGACY_SECRET,
  LISTENER_REQUEST_AUTH_SECRET: REQUEST_SECRET,
  NWC_REQUEST_TIMEOUT_MS: 30000,
  RECONCILE_INTERVAL_MS: 300000
} as ListenerEnv

function freshMetrics(): Metrics {
  return { ...baseMetrics, startedAt: new Date() }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

describe('idempotent payment HTTP API', () => {
  const servers: ReturnType<typeof createHttpServer>[] = []

  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map(
          server => new Promise<void>(resolve => server.close(() => resolve()))
        )
    )
  })

  function start(
    payments: {
      submit: ReturnType<typeof vi.fn>
      status: ReturnType<typeof vi.fn>
    },
    options: {
      pgPool?: pg.Pool
      healthDbTimeoutMs?: number
      statusDbTimeoutMs?: number
      nwcRequest?: ReturnType<typeof vi.fn>
      onInvoiceMinted?: () => void
      lastReconcileAt?: () => Date
      dbAnsweredAt?: () => Date
    } = {}
  ) {
    const server = createHttpServer({
      env,
      log: pino({ level: 'silent' }),
      metrics: freshMetrics(),
      pgPool:
        options.pgPool ??
        ({
          query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
        } as unknown as pg.Pool),
      nwcPool: {
        readinessSummary: vi.fn(() => ({ total: 2, ready: 1, notReady: 1 })),
        relaySummary: vi.fn(() => []),
        snapshot: vi.fn(() => []),
        request: options.nwcRequest ?? vi.fn()
      } as unknown as NwcPool,
      onInvoiceMinted: options.onInvoiceMinted,
      nwcPayments: payments as unknown as Pick<
        NwcPaymentService,
        'submit' | 'status'
      >,
      healthDbTimeoutMs: options.healthDbTimeoutMs,
      statusDbTimeoutMs: options.statusDbTimeoutMs,
      lastReconcileAt: options.lastReconcileAt,
      dbAnsweredAt: options.dbAnsweredAt
    })
    servers.push(server)
    return new Promise<string>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        const { port } = server.address() as AddressInfo
        resolve(`http://127.0.0.1:${port}`)
      })
    })
  }

  let payments: {
    submit: ReturnType<typeof vi.fn>
    status: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    payments = { submit: vi.fn(), status: vi.fn() }
  })

  it('routes a walletId payment and returns a confirmed success', async () => {
    payments.submit.mockResolvedValue({
      ok: true,
      status: 'succeeded',
      requestId,
      preimage: 'b'.repeat(64),
      feesPaidMsats: 1000
    } satisfies NwcPaymentResponse)
    const origin = await start(payments)

    const response = await fetch(`${origin}/v1/nwc/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${REQUEST_SECRET}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        requestId,
        walletId: 'wallet-1',
        invoice: 'lnbc1invoice',
        paymentHash: 'c'.repeat(64),
        waitMs: 8000
      })
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'succeeded'
    })
    expect(payments.submit).toHaveBeenCalledWith({
      requestId,
      walletId: 'wallet-1',
      invoice: 'lnbc1invoice',
      paymentHash: 'c'.repeat(64),
      waitMs: 8000
    })
  })

  it('wakes the zap tick after a proxied make_invoice, and only then', async () => {
    const onInvoiceMinted = vi.fn()
    const nwcRequest = vi.fn().mockResolvedValue({ invoice: 'lnbc1' })
    const origin = await start(payments, { nwcRequest, onInvoiceMinted })
    const call = (method: string) =>
      fetch(`${origin}/nwc/request`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${REQUEST_SECRET}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          connectionString:
            'nostr+walletconnect://abc?relay=wss%3A%2F%2Fr&secret=s',
          method,
          params: method === 'make_invoice' ? { amount: 21000 } : {}
        })
      })

    expect((await call('get_balance')).status).toBe(200)
    expect(onInvoiceMinted).not.toHaveBeenCalled()
    expect((await call('make_invoice')).status).toBe(200)
    expect(onInvoiceMinted).toHaveBeenCalledTimes(1)
  })

  it('advertises the stable payment capability without authentication', async () => {
    const origin = await start(payments)
    const response = await fetch(`${origin}/ready`)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: 'ready',
      capabilities: ['nwc_payments_v1'],
      wallets: { total: 2, ready: 1, notReady: 1 }
    })
  })

  it('keeps health responsive, and still healthy, when one database probe stalls', async () => {
    const origin = await start(payments, {
      pgPool: {
        query: vi.fn(() => new Promise(() => undefined))
      } as unknown as pg.Pool,
      healthDbTimeoutMs: 5
    })

    const response = await fetch(`${origin}/health`)

    // A single slow probe is a blip, not an outage.
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      db: false,
      reconcileAgeSeconds: null
    })
  })

  describe('with the clock moving', () => {
    beforeEach(() => {
      // Only Date: the HTTP round-trip still needs real timers.
      vi.useFakeTimers({ toFake: ['Date'] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('answers 503 once the database has gone unanswered for too long', async () => {
      const query = vi.fn().mockRejectedValue(new Error('connection refused'))
      const origin = await start(payments, {
        pgPool: { query } as unknown as pg.Pool
      })

      expect((await fetch(`${origin}/health`)).status).toBe(200)

      vi.setSystemTime(Date.now() + 60_000)
      const health = await fetch(`${origin}/health`)
      expect(health.status).toBe(503)
      await expect(health.json()).resolves.toMatchObject({
        status: 'unhealthy',
        db: false
      })

      const ready = await fetch(`${origin}/ready`)
      expect(ready.status).toBe(503)
      await expect(ready.json()).resolves.toMatchObject({
        status: 'not_ready',
        capabilities: ['nwc_payments_v1']
      })

      // The first answer from the database clears it.
      query.mockResolvedValue({ rows: [], rowCount: 1 })
      expect((await fetch(`${origin}/health`)).status).toBe(200)
      expect((await fetch(`${origin}/ready`)).status).toBe(200)
    })

    it('stays healthy while a slow database keeps answering after the probe deadline', async () => {
      // 900 ms per query against the default 750 ms probe deadline: every
      // probe reads `db: false`, yet Postgres answers each one.
      const answers: Promise<unknown>[] = []
      const query = vi.fn(() => {
        const answer = new Promise(resolve =>
          setTimeout(() => resolve({ rows: [], rowCount: 1 }), 900)
        )
        answers.push(answer)
        return answer
      })
      const origin = await start(payments, {
        pgPool: { query } as unknown as pg.Pool
      })

      // An orchestrator probing every 15 s, well past the 45 s staleness.
      for (let probe = 0; probe < 5; probe++) {
        const health = await fetch(`${origin}/health`)
        expect(health.status).toBe(200)
        await expect(health.json()).resolves.toMatchObject({
          status: 'ok',
          db: false
        })
        await answers.at(-1)
        vi.setSystemTime(Date.now() + 15_000)
      }
      expect((await fetch(`${origin}/ready`)).status).toBe(200)
    }, 20_000)

    it('counts an answer Postgres gave elsewhere as the database answering', async () => {
      // The probe never completes, but the LISTEN heartbeat (or a reconcile
      // read) keeps getting answers on another connection.
      let answeredAt = new Date()
      const origin = await start(payments, {
        pgPool: {
          query: vi.fn(() => new Promise(() => undefined))
        } as unknown as pg.Pool,
        healthDbTimeoutMs: 5,
        dbAnsweredAt: () => answeredAt
      })

      vi.setSystemTime(Date.now() + 60_000)
      expect((await fetch(`${origin}/health`)).status).toBe(503)

      answeredAt = new Date()
      expect((await fetch(`${origin}/health`)).status).toBe(200)
      expect((await fetch(`${origin}/ready`)).status).toBe(200)

      vi.setSystemTime(Date.now() + 60_000)
      expect((await fetch(`${origin}/health`)).status).toBe(503)
    })

    it('answers 503 when the pool has not been reconciled for three intervals', async () => {
      const reconciledAt = new Date()
      const origin = await start(payments, {
        lastReconcileAt: () => reconciledAt
      })

      vi.setSystemTime(Date.now() + 2 * env.RECONCILE_INTERVAL_MS)
      const fresh = await fetch(`${origin}/health`)
      expect(fresh.status).toBe(200)
      await expect(fresh.json()).resolves.toEqual({
        status: 'ok',
        db: true,
        reconcileAgeSeconds: 600
      })

      vi.setSystemTime(Date.now() + env.RECONCILE_INTERVAL_MS)
      const stale = await fetch(`${origin}/health`)
      expect(stale.status).toBe(503)
      await expect(stale.json()).resolves.toEqual({
        status: 'unhealthy',
        db: true,
        reconcileAgeSeconds: 900
      })
      expect((await fetch(`${origin}/ready`)).status).toBe(503)
    })
  })

  it('degrades status instead of hanging when its event query stalls', async () => {
    const origin = await start(payments, {
      pgPool: {
        query: vi.fn(() => new Promise(() => undefined))
      } as unknown as pg.Pool,
      statusDbTimeoutMs: 5
    })

    const response = await fetch(`${origin}/status`, {
      headers: { authorization: `Bearer ${REQUEST_SECRET}` }
    })
    const body = (await response.json()) as { degraded?: string[] }

    expect(response.status).toBe(200)
    expect(body.degraded).toContain('recentEvents')
  })

  it('reports its own package version so the admin banner never hardcodes one', async () => {
    const origin = await start(payments)

    const response = await fetch(`${origin}/status`, {
      headers: { authorization: `Bearer ${REQUEST_SECRET}` }
    })
    const body = (await response.json()) as { version?: string }

    expect(body.version).toBe(packageJson.version)
    expect(listenerStatusResponseSchema.safeParse(body).success).toBe(true)
  })

  it('reports shed catch-up webhooks in the status counters', async () => {
    const origin = await start(payments)

    const response = await fetch(`${origin}/status`, {
      headers: { authorization: `Bearer ${REQUEST_SECRET}` }
    })
    const body = (await response.json()) as {
      counters: { webhooksShed?: number }
    }

    expect(body.counters.webhooksShed).toBe(0)
    // The shared schema strips what it does not declare: surviving the parse
    // is what makes the counter part of the contract web reads.
    expect(listenerStatusResponseSchema.parse(body).counters.webhooksShed).toBe(
      0
    )
  })

  it('returns 202 after the long-poll budget without cancelling the operation', async () => {
    const operation = deferred<NwcPaymentResponse>()
    payments.submit.mockReturnValue(operation.promise)
    const origin = await start(payments)

    const response = await fetch(`${origin}/v1/nwc/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${REQUEST_SECRET}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        requestId,
        walletId: 'wallet-1',
        invoice: 'lnbc1invoice',
        paymentHash: 'c'.repeat(64),
        waitMs: 100
      })
    })

    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      status: 'pending',
      requestId
    })

    // Resolving after the response remains safe: Promise.race never aborted
    // or rejected the service-owned operation.
    operation.resolve({
      ok: true,
      status: 'succeeded',
      requestId,
      preimage: 'b'.repeat(64),
      feesPaidMsats: 0
    })
    await expect(operation.promise).resolves.toMatchObject({
      status: 'succeeded'
    })
  })

  it('maps not_started and request conflicts to their safe HTTP statuses', async () => {
    payments.submit
      .mockResolvedValueOnce({
        ok: false,
        status: 'not_started',
        requestId,
        error: { code: 'wallet_not_ready', message: 'not ready' }
      } satisfies NwcPaymentResponse)
      .mockResolvedValueOnce({
        ok: false,
        status: 'rejected',
        requestId,
        error: { code: 'request_conflict', message: 'conflict' }
      } satisfies NwcPaymentResponse)
    const origin = await start(payments)
    const init = {
      method: 'POST',
      headers: {
        authorization: `Bearer ${REQUEST_SECRET}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        requestId,
        walletId: 'wallet-1',
        invoice: 'lnbc1invoice',
        paymentHash: 'c'.repeat(64)
      })
    }

    expect((await fetch(`${origin}/v1/nwc/payments`, init)).status).toBe(503)
    expect((await fetch(`${origin}/v1/nwc/payments`, init)).status).toBe(409)
  })

  it('exposes durable status and uses the dedicated request secret', async () => {
    payments.status.mockResolvedValue({
      ok: false,
      status: 'unknown',
      requestId,
      error: { code: 'request_not_found', message: 'missing' }
    } satisfies NwcPaymentResponse)
    const origin = await start(payments)

    const legacyAuth = await fetch(`${origin}/v1/nwc/payments/${requestId}`, {
      headers: { authorization: `Bearer ${LEGACY_SECRET}` }
    })
    expect(legacyAuth.status).toBe(401)

    const response = await fetch(`${origin}/v1/nwc/payments/${requestId}`, {
      headers: { authorization: `Bearer ${REQUEST_SECRET}` }
    })
    expect(response.status).toBe(404)
    expect(payments.status).toHaveBeenCalledWith(requestId)
  })
})
