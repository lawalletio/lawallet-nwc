import { createHmac } from 'node:crypto'
import pino from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import type { ListenerEnv } from '../src/env'
import {
  inlineDispatchMaxDurationMs,
  MAX_INLINE_DISPATCHES,
  signWebhook,
  sweepOlderThanMs,
  WEBHOOK_POST_TIMEOUT_MS,
  WebhookDispatcher
} from '../src/webhook'
import type { StoredEvent } from '../src/store'

const SECRET = 'listener-shared-secret-0123456789abcdef'

const env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  LISTENER_PORT: 4100,
  LISTENER_AUTH_SECRET: SECRET,
  WEB_ORIGIN: 'http://web.test',
  LOG_LEVEL: 'silent',
  LOG_PRETTY: false,
  RECONCILE_INTERVAL_MS: 300000,
  NWC_REQUEST_TIMEOUT_MS: 30000,
  WEBHOOK_MAX_ATTEMPTS: 3,
  EVENT_RETENTION_DAYS: 30
} as ListenerEnv

const storedEvent: StoredEvent = {
  eventKey: 'key-1',
  walletId: 'wallet-1',
  notificationType: 'payment_received',
  paymentHash: 'a'.repeat(64),
  amountMsats: 21000,
  settledAt: new Date('2026-07-01T00:00:00Z'),
  payload: {
    payment_hash: 'a'.repeat(64),
    preimage: 'b'.repeat(64),
    amount: 21000,
    fees_paid: 1000,
    settled_at: 1782777600
  },
  receivedAt: new Date('2026-07-01T00:00:01Z'),
  webhookStatus: 'pending',
  webhookAttempts: 0,
  recovered: false
}

/** Maps a StoredEvent back to the snake_case row shape undeliveredEvents returns. */
const rowFor = (e: StoredEvent) => ({
  event_key: e.eventKey,
  wallet_id: e.walletId,
  notification_type: e.notificationType,
  payment_hash: e.paymentHash,
  amount_msats: e.amountMsats === null ? null : String(e.amountMsats),
  settled_at: e.settledAt,
  payload: e.payload,
  received_at: e.receivedAt,
  webhook_status: e.webhookStatus,
  webhook_attempts: e.webhookAttempts,
  webhook_last_error: e.webhookLastError ?? null,
  webhook_next_attempt_at: e.webhookNextAttemptAt ?? null,
  recovered: e.recovered
})

const freshMetrics = () => ({
  startedAt: new Date(),
  eventsReceived: 0,
  eventsDuplicate: 0,
  webhooksDelivered: 0,
  webhooksFailed: 0,
  webhooksPending: 0,
  webhooksShed: 0,
  nwcRequests: 0,
  nwcRequestErrors: 0,
  nwcPayments: 0,
  nwcPaymentDuplicates: 0,
  nwcPaymentsPending: 0,
  reconciles: 0,
  notifiesReceived: 0,
  eventsRecovered: 0,
  catchupRuns: 0,
  catchupErrors: 0,
  deadProbesRun: 0,
  deadProbesTimedOut: 0,
  walletsDeclaredDead: 0,
  walletsArchiveRequested: 0
})

describe('WebhookDispatcher.sendWalletDead', () => {
  const makeDispatcher = () =>
    new WebhookDispatcher({
      env,
      log: pino({ level: 'silent' }),
      pool: { query: vi.fn() } as unknown as pg.Pool,
      metrics: freshMetrics()
    })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('carries the archive reason and pool state for a warmup-stuck wallet', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      makeDispatcher().sendWalletDead('wallet-1', 48 * 3600, {
        reason: 'warmup_failed',
        relaysConnected: false,
        lastState: 'error',
        everReady: false
      })
    ).resolves.toEqual({ delivered: true, applied: true, outcome: null })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body).toMatchObject({
      type: 'wallet_dead',
      walletId: 'wallet-1',
      unresponsiveSeconds: 48 * 3600,
      reason: 'warmup_failed',
      // A wallet that never warmed up has no relay connection to report.
      relaysConnected: false,
      lastState: 'error',
      everReady: false
    })
  })

  it('defaults to the probe-confirmed shape (relays up) when told nothing', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await makeDispatcher().sendWalletDead('wallet-1', 4 * 3600)

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body).toMatchObject({
      reason: 'unresponsive',
      relaysConnected: true
    })
  })

  it('uses a reason-scoped event key so an idle report is not a dedup hit', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const dispatcher = makeDispatcher()
    await dispatcher.sendWalletDead('wallet-1', 4 * 3600, {
      reason: 'unresponsive',
      relaysConnected: true
    })
    await dispatcher.sendWalletDead('wallet-1', 48 * 3600, {
      reason: 'idle',
      relaysConnected: true
    })

    const keys = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse(init.body as string).eventKey
    )
    expect(keys[0]).not.toBe(keys[1])
  })

  // A 2xx only means web accepted the report. Web re-checks the product rules
  // (48h window, provider, its own record of recent payments) and refuses ones
  // that don't meet them — the prober must not read that as an archive.
  it.each([
    ['archived', true],
    ['noop', true],
    ['ignored', false],
    ['unknown_wallet', false]
  ] as const)('maps outcome %s to applied=%s', async (outcome, applied) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ received: true, walletDeadOutcome: outcome }),
            { status: 200 }
          )
        )
    )

    await expect(
      makeDispatcher().sendWalletDead('wallet-1', 72 * 3600, {
        reason: 'idle',
        relaysConnected: true
      })
    ).resolves.toEqual({ delivered: true, applied, outcome })
  })

  it('never reads an undelivered report as applied', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('nope', { status: 500 }))
    )

    await expect(
      makeDispatcher().sendWalletDead('wallet-1', 72 * 3600, {
        reason: 'idle',
        relaysConnected: true
      })
    ).resolves.toEqual({ delivered: false, applied: false, outcome: null })
  })

  it('falls back to applied when the ack body is unreadable', async () => {
    // An HTML error page from a proxy, or a body already consumed: the webhook
    // still landed, so treat it like the pre-contract 2xx it looks like rather
    // than re-reporting forever.
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response('<html>ok</html>', { status: 200 }))
    )

    await expect(
      makeDispatcher().sendWalletDead('wallet-1', 72 * 3600, {
        reason: 'idle',
        relaysConnected: true
      })
    ).resolves.toEqual({ delivered: true, applied: true, outcome: null })
  })

  it('ignores an outcome value it does not understand', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ walletDeadOutcome: 'quarantined' }), {
          status: 200
        })
      )
    )

    await expect(
      makeDispatcher().sendWalletDead('wallet-1', 72 * 3600, {
        reason: 'idle',
        relaysConnected: true
      })
    ).resolves.toEqual({ delivered: true, applied: true, outcome: null })
  })

  it('does not read the ack body for payment webhooks', async () => {
    // `dispatch()` only needs the status; consuming the body would be wasted
    // work on the hot payment path.
    const json = vi.fn()
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json })
    vi.stubGlobal('fetch', fetchMock)

    await makeDispatcher().sendListenerError('wallet-1', 'code', 'message')
    expect(json).not.toHaveBeenCalled()
  })
})

describe('sweepOlderThanMs', () => {
  it('exceeds the worst-case inline retry loop, including the old 2-minute gate', () => {
    // Default WEBHOOK_MAX_ATTEMPTS=5: 5×10s timeouts + (1+5+25+60)s sleeps.
    expect(WEBHOOK_POST_TIMEOUT_MS).toBe(10_000)
    expect(inlineDispatchMaxDurationMs(5)).toBe(141_000)
    expect(sweepOlderThanMs(5)).toBeGreaterThan(inlineDispatchMaxDurationMs(5))
    expect(sweepOlderThanMs(5)).toBeGreaterThan(2 * 60 * 1000)
  })

  it('scales with WEBHOOK_MAX_ATTEMPTS, using the last backoff once delays run out', () => {
    expect(inlineDispatchMaxDurationMs(1)).toBe(WEBHOOK_POST_TIMEOUT_MS)
    expect(inlineDispatchMaxDurationMs(3)).toBe(3 * 10_000 + 1000 + 5000)
    expect(inlineDispatchMaxDurationMs(6)).toBe(
      inlineDispatchMaxDurationMs(5) + WEBHOOK_POST_TIMEOUT_MS + 120_000
    )
  })
})

describe('signWebhook', () => {
  it('signs `${timestamp}.${body}` with HMAC-SHA256 hex', () => {
    const timestamp = '1700000000000'
    const body = '{"hello":"world"}'
    const expected = createHmac('sha256', SECRET)
      .update(`${timestamp}.${body}`)
      .digest('hex')
    expect(signWebhook(SECRET, timestamp, body)).toBe(expected)
    expect(signWebhook(SECRET, timestamp, body)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when any input changes', () => {
    const base = signWebhook(SECRET, 't', 'b')
    expect(signWebhook(SECRET, 't2', 'b')).not.toBe(base)
    expect(signWebhook(SECRET, 't', 'b2')).not.toBe(base)
    expect(
      signWebhook('another-secret-that-is-long-enough!', 't', 'b')
    ).not.toBe(base)
  })
})

describe('WebhookDispatcher.dispatch', () => {
  let query: ReturnType<typeof vi.fn>
  let dispatcher: WebhookDispatcher
  let metrics: ReturnType<typeof freshMetrics>

  beforeEach(() => {
    vi.useFakeTimers()
    query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 })
    metrics = freshMetrics()
    dispatcher = new WebhookDispatcher({
      env,
      log: pino({ level: 'silent' }),
      pool: { query } as unknown as pg.Pool,
      metrics
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const markCalls = () =>
    query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE'))

  it('delivers on first 2xx and signs the request', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.dispatch(storedEvent)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://web.test/api/webhooks/nwc')
    const headers = init.headers as Record<string, string>
    const timestamp = headers['x-lawallet-timestamp']
    expect(headers['x-lawallet-signature']).toBe(
      'sha256=' + signWebhook(SECRET, timestamp, init.body as string)
    )
    expect(metrics.webhooksDelivered).toBe(1)
    expect(markCalls()[0][1]).toEqual(['key-1', 'delivered', 1, null, null])
  })

  it('retries on 5xx then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('err', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const promise = dispatcher.dispatch(storedEvent)
    await vi.runAllTimersAsync()
    await promise

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(metrics.webhooksDelivered).toBe(1)
    expect(markCalls()[0][1]).toEqual(['key-1', 'delivered', 2, null, null])
  })

  it('treats non-429 4xx as permanent failure without retrying', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('bad', { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.dispatch(storedEvent)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(metrics.webhooksFailed).toBe(1)
    // Deferred, NOT dropped: status stays 'failed' with a future retry gate.
    const params = markCalls()[0][1]
    expect(params.slice(0, 4)).toEqual(['key-1', 'failed', 1, 'HTTP 400'])
    expect(params[4]).toBeInstanceOf(Date)
  })

  it('defers (never drops) after WEBHOOK_MAX_ATTEMPTS retryable failures', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('err', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)

    const promise = dispatcher.dispatch(storedEvent)
    await vi.runAllTimersAsync()
    await promise

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(metrics.webhooksFailed).toBe(1)
    // Marked 'failed' with a next-attempt timestamp so the sweep keeps trying.
    const params = markCalls()[0][1]
    expect(params.slice(0, 4)).toEqual(['key-1', 'failed', 3, 'HTTP 500'])
    expect(params[4]).toBeInstanceOf(Date)
  })

  it('builds a payment_sent payload for payment_sent events', () => {
    const payload = dispatcher.buildPayload({
      ...storedEvent,
      notificationType: 'payment_sent'
    })
    expect(payload.type).toBe('payment_sent')
    if (payload.type === 'payment_sent') {
      expect(payload.payment.paymentHash).toBe('a'.repeat(64))
      expect(payload.payment.amountMsats).toBe(21000)
      expect(payload.payment.feesPaidMsats).toBe(1000)
    }
  })

  it('omits invalid wallet fee values from payment webhooks', () => {
    const payload = dispatcher.buildPayload({
      ...storedEvent,
      notificationType: 'payment_sent',
      payload: {
        ...(storedEvent.payload as Record<string, unknown>),
        fees_paid: -1.5
      }
    })

    expect(payload.type).toBe('payment_sent')
    if (payload.type === 'payment_sent') {
      expect(payload.payment.feesPaidMsats).toBeUndefined()
    }
  })

  it('does not increment delivered when another writer already claimed the row', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    )

    await dispatcher.dispatch(storedEvent)

    expect(metrics.webhooksDelivered).toBe(0)
  })
})

describe('WebhookDispatcher.sweep', () => {
  let query: ReturnType<typeof vi.fn>
  let dispatcher: WebhookDispatcher
  let metrics: ReturnType<typeof freshMetrics>

  beforeEach(() => {
    query = vi.fn()
    metrics = freshMetrics()
    dispatcher = new WebhookDispatcher({
      env,
      log: pino({ level: 'silent' }),
      pool: { query } as unknown as pg.Pool,
      metrics
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  const failed: StoredEvent = {
    ...storedEvent,
    webhookStatus: 'failed',
    webhookAttempts: 30
  }
  const numbered = (n: number): StoredEvent => ({
    ...failed,
    eventKey: `key-${n}`
  })

  /**
   * Answers the sweep's queries by what they are rather than by call order:
   * `due` is consumed one round at a time, `probe` answers the lookup that
   * ignores the backoff.
   */
  function store(opts: {
    due?: StoredEvent[][]
    probe?: StoredEvent[]
    backlog?: { count: number; oldest: Date | null }
    claimed?: number
  }) {
    const due = [...(opts.due ?? [])]
    query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('count(*)')) {
        return { rows: [opts.backlog ?? { count: 0, oldest: null }] }
      }
      if (text.includes('LIMIT $2')) {
        const events = params?.[2]
          ? (opts.probe ?? []).slice(0, Number(params[1]))
          : (due.shift() ?? [])
        return { rows: events.map(rowFor) }
      }
      return { rows: [], rowCount: opts.claimed ?? 1 }
    })
  }
  const selects = () =>
    query.mock.calls.filter(([sql]) => String(sql).includes('LIMIT $2'))
  const marks = () =>
    query.mock.calls.filter(([sql]) => String(sql).includes('webhook_status ='))
  const backoffClears = () =>
    query.mock.calls.filter(([sql]) =>
      String(sql).includes('SET webhook_next_attempt_at = NULL')
    )
  const respond = (status: number) =>
    vi.fn().mockImplementation(async () => new Response('{}', { status }))
  const eventKeyOf = (init: unknown): string =>
    JSON.parse((init as { body: string }).body).eventKey

  it('recovers a long-failed event and clears its retry gate', async () => {
    store({ due: [[failed]] })
    vi.stubGlobal('fetch', respond(200))

    await dispatcher.sweep()

    expect(metrics.webhooksDelivered).toBe(1)
    expect(metrics.webhooksPending).toBe(0)
    // attempts advanced (31), cleared gate (null), status delivered.
    expect(marks()[0][1]).toEqual(['key-1', 'delivered', 31, null, null])
  })

  it('never drops a still-failing event — re-defers with a backoff', async () => {
    store({
      due: [[failed]],
      backlog: { count: 1, oldest: storedEvent.receivedAt }
    })
    vi.stubGlobal('fetch', respond(500))

    await dispatcher.sweep()

    expect(metrics.webhooksFailed).toBe(1)
    expect(metrics.webhooksPending).toBe(1)
    expect(marks()[0][1].slice(0, 3)).toEqual(['key-1', 'failed', 31])
    expect(marks()[0][1][4]).toBeInstanceOf(Date) // still gated for a later retry
  })

  it('stops after a round web refused, leaving the backoff in place', async () => {
    const fetchMock = respond(500)
    store({ due: [[numbered(1), numbered(2)], [numbered(3)]] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    // The second round is never asked for: web is still down.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(selects()).toHaveLength(1)
    expect(backoffClears()).toHaveLength(0)
  })

  it('drains the whole backlog once web answers, releasing backed-off events', async () => {
    const fetchMock = respond(200)
    store({
      due: [
        Array.from({ length: 50 }, (_, i) => numbered(i)),
        Array.from({ length: 50 }, (_, i) => numbered(50 + i)),
        [numbered(100)]
      ]
    })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    // One sweep, not one batch every five minutes.
    expect(fetchMock).toHaveBeenCalledTimes(101)
    expect(metrics.webhooksDelivered).toBe(101)
    // The first 2xx proves web is back, so the backoff is lifted once.
    expect(backoffClears()).toHaveLength(1)
  })

  it('keeps draining past events web rejects while others still land', async () => {
    // key-1 is a contract failure (4xx); the rest of the backlog is fine.
    const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
      const { eventKey } = JSON.parse((init as { body: string }).body)
      return new Response('{}', { status: eventKey === 'key-1' ? 400 : 200 })
    })
    store({ due: [[numbered(1), numbered(2)], [numbered(3)]] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    expect(metrics.webhooksDelivered).toBe(2)
    expect(metrics.webhooksFailed).toBe(1)
  })

  it('never POSTs more than a few events of a round at once', async () => {
    let inFlight = 0
    let peak = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(resolve => setTimeout(resolve, 1))
      inFlight--
      return new Response('{}', { status: 200 })
    })
    store({ due: [Array.from({ length: 50 }, (_, i) => numbered(i))] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    expect(fetchMock).toHaveBeenCalledTimes(50)
    expect(peak).toBe(8)
  })

  it('probes a fully backed-off backlog, oldest event first', async () => {
    const fetchMock = respond(200)
    store({ due: [[], [numbered(2), numbered(3)]], probe: [numbered(1)] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    // Nothing was due, yet the probe landed, so the rest was released and
    // delivered in the same sweep.
    expect(selects()[1][1]).toEqual([
      sweepOlderThanMs(env.WEBHOOK_MAX_ATTEMPTS),
      expect.any(Number),
      true
    ])
    expect(fetchMock.mock.calls.map(([, init]) => eventKeyOf(init))).toEqual([
      'key-1',
      'key-2',
      'key-3'
    ])
    expect(backoffClears()).toHaveLength(1)
    expect(metrics.webhooksDelivered).toBe(3)
  })

  it('probes past an event web rejects instead of stopping at it', async () => {
    // key-1 is the oldest undelivered event and web answers it 4xx every
    // time. That is an answer about key-1, not about web being down.
    const fetchMock = vi.fn().mockImplementation(
      async (_url, init) =>
        new Response('{}', {
          status: eventKeyOf(init) === 'key-1' ? 400 : 200
        })
    )
    store({ due: [[], [numbered(3)]], probe: [numbered(1), numbered(2)] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    expect(fetchMock.mock.calls.map(([, init]) => eventKeyOf(init))).toEqual([
      'key-1',
      'key-2',
      'key-3'
    ])
    // The rejected event is deferred again; the rest of the backlog is
    // released by the one that landed.
    expect(marks()[0][1].slice(0, 2)).toEqual(['key-1', 'failed'])
    expect(backoffClears()).toHaveLength(1)
    expect(metrics.webhooksDelivered).toBe(2)
  })

  it('leaves the backoff alone when the probe is refused too', async () => {
    const fetchMock = respond(503)
    store({ probe: [numbered(1), numbered(2)] })
    vi.stubGlobal('fetch', fetchMock)

    await dispatcher.sweep()

    // Web is down: one refused POST is enough to know.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(backoffClears()).toHaveLength(0)
  })

  it('refreshes the pending gauge even with nothing to retry', async () => {
    store({ backlog: { count: 3, oldest: storedEvent.receivedAt } })

    await dispatcher.sweep()

    expect(metrics.webhooksPending).toBe(3)
  })

  it('selects only events older than the inline retry loop', async () => {
    store({})

    await dispatcher.sweep()

    expect(selects()).toHaveLength(2) // the due round, then the probe
    for (const [, params] of selects()) {
      expect(params[0]).toBe(sweepOlderThanMs(env.WEBHOOK_MAX_ATTEMPTS))
      expect(params[0]).toBeGreaterThan(
        inlineDispatchMaxDurationMs(env.WEBHOOK_MAX_ATTEMPTS)
      )
    }
  })

  it('does not increment recovered metrics when the row is already delivered', async () => {
    store({ due: [[failed]], claimed: 0 })
    vi.stubGlobal('fetch', respond(200))

    await dispatcher.sweep()

    expect(metrics.webhooksDelivered).toBe(0)
  })
})

describe('WebhookDispatcher inline concurrency', () => {
  afterEach(() => vi.unstubAllGlobals())

  const eventKeyOfCall = (call: unknown[] | undefined): string =>
    JSON.parse((call?.[1] as { body: string }).body).eventKey

  function heldDispatcher() {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 })
    const metrics = freshMetrics()
    const log = pino({ level: 'silent' })
    const info = vi.spyOn(log, 'info')
    const dispatcher = new WebhookDispatcher({
      env,
      log,
      pool: { query } as unknown as pg.Pool,
      metrics
    })
    const release: Array<() => void> = []
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>(resolve => {
          release.push(() => resolve(new Response('{}', { status: 200 })))
        })
    )
    vi.stubGlobal('fetch', fetchMock)
    return { dispatcher, query, metrics, info, release, fetchMock }
  }
  const recoveredEvent = (eventKey: string): StoredEvent => ({
    ...storedEvent,
    eventKey,
    recovered: true
  })

  it('leaves catch-up events past the cap pending for the sweep', async () => {
    const { dispatcher, query, metrics, info, release, fetchMock } =
      heldDispatcher()

    const burst = Array.from({ length: MAX_INLINE_DISPATCHES + 5 }, (_, i) =>
      dispatcher.dispatch(recoveredEvent(`burst-${i}`))
    )
    await Promise.resolve()

    expect(fetchMock).toHaveBeenCalledTimes(MAX_INLINE_DISPATCHES)
    for (const done of release) done()
    await Promise.all(burst)

    // The overflow was never touched: it is still 'pending' in the store,
    // which is the state the sweep collects.
    const marked = query.mock.calls.map(([, params]) => params[0])
    expect(marked).toHaveLength(MAX_INLINE_DISPATCHES)
    expect(marked).not.toContain(`burst-${MAX_INLINE_DISPATCHES}`)
    // Every shed event is counted and named in the log.
    expect(metrics.webhooksShed).toBe(5)
    const shed = info.mock.calls.filter(([, msg]) => msg === 'webhook.shed')
    expect(
      shed.map(([fields]) => (fields as { eventKey: string }).eventKey)
    ).toEqual(
      Array.from({ length: 5 }, (_, i) => `burst-${MAX_INLINE_DISPATCHES + i}`)
    )

    // A finished delivery frees its slot.
    const next = dispatcher.dispatch(recoveredEvent('later'))
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(MAX_INLINE_DISPATCHES + 1)
    release.at(-1)?.()
    await next
  })

  it('never sheds a live payment, however many deliveries are in flight', async () => {
    const { dispatcher, metrics, release, fetchMock } = heldDispatcher()

    // A catch-up burst (or a web outage) holds every slot...
    const held = Array.from({ length: MAX_INLINE_DISPATCHES }, (_, i) =>
      dispatcher.dispatch(recoveredEvent(`held-${i}`))
    )
    await Promise.resolve()
    // ...and a payment happening now still goes out at once.
    const live = dispatcher.dispatch({ ...storedEvent, eventKey: 'live' })
    await Promise.resolve()

    expect(fetchMock).toHaveBeenCalledTimes(MAX_INLINE_DISPATCHES + 1)
    expect(eventKeyOfCall(fetchMock.mock.calls.at(-1))).toBe('live')
    expect(metrics.webhooksShed).toBe(0)

    for (const done of release) done()
    await Promise.all([...held, live])
  })
})
