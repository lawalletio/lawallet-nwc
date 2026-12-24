import { createHash, createHmac } from 'node:crypto'
import type pg from 'pg'
import type { Logger } from 'pino'
import {
  NWC_WALLET_DEAD_APPLIED_OUTCOMES,
  NWC_WEBHOOK_SIGNATURE_HEADER,
  NWC_WEBHOOK_SIGNATURE_PREFIX,
  NWC_WEBHOOK_TIMESTAMP_HEADER,
  nwcWebhookAckSchema,
  type ListenerConnection,
  type NwcWalletDeadOutcome,
  type NwcWalletDeadReason,
  type NwcWebhookPayload
} from '@lawallet-nwc/shared'
import type { ListenerEnv } from './env'
import type { Metrics } from './metrics'
import {
  clearWebhookBackoff,
  countUndelivered,
  markDelivery,
  undeliveredEvents,
  type StoredEvent
} from './store'

type ListenerWalletState = ListenerConnection['state']

/** HMAC-SHA256 over `${timestamp}.${body}` — web verifies the same recipe. */
export function signWebhook(
  secret: string,
  timestamp: string,
  body: string
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex')
}

/** Backoff between inline attempts; sweep picks up whatever outlives these. */
const RETRY_DELAYS_MS = [1000, 5000, 25000, 60000, 120000]
/** Per-attempt fetch timeout. Must stay in lockstep with the sweep gate. */
export const WEBHOOK_POST_TIMEOUT_MS = 10_000
/** Slack after the last inline attempt so `markDelivery` can commit first. */
const SWEEP_GATE_BUFFER_MS = 15_000
/** Sweep-retry backoff: doubles each failed round, capped — but NEVER caps out
 *  the retries themselves. A payment webhook keeps retrying until it lands. */
const SWEEP_BACKOFF_BASE_MS = 120_000
const SWEEP_BACKOFF_MAX_MS = 60 * 60_000
/** Warn once the oldest undelivered webhook has been stuck this long. */
const BACKLOG_WARN_AFTER_MS = 10 * 60_000
/**
 * Inline deliveries in flight before catch-up events are shed. A catch-up
 * after downtime stores hundreds of events in a burst; without a cap each one
 * opens its own POST (and, with web down, its own two-minute retry loop).
 * Recovered events past the cap stay `pending` and the sweep delivers them.
 * A live event is never shed: it is a payment happening now, and waiting for
 * the sweep would delay it by minutes.
 * ponytail: the overflow waits for the next sweep (up to ~7 min) instead of
 * queueing in memory, and live events are not capped at all; queue both if a
 * live burst ever opens more POSTs than web can take.
 */
export const MAX_INLINE_DISPATCHES = 32
/** Events fetched per sweep round, and how many of them are POSTed at once. */
const SWEEP_BATCH_SIZE = 50
const SWEEP_CONCURRENCY = 8
/**
 * Backed-off events one recovery probe may try.
 * ponytail: more events than this that web rejects, all older than the rest
 * of the backlog, still hide a recovery until a backoff expires. Exclude
 * rejected events in the probe query if that ever happens.
 */
const SWEEP_PROBE_CANDIDATES = 8

/**
 * Worst-case wall clock of `dispatch()`: every attempt times out, then we
 * sleep the configured backoff between them (N attempts → N-1 sleeps).
 * Default 5 attempts: 5×10s + (1+5+25+60)s = 141s.
 */
export function inlineDispatchMaxDurationMs(maxAttempts: number): number {
  const attempts = Math.max(1, maxAttempts)
  let sleeps = 0
  for (let i = 0; i < attempts - 1; i++) {
    sleeps += RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)]
  }
  return attempts * WEBHOOK_POST_TIMEOUT_MS + sleeps
}

/**
 * Sweep eligibility age. MUST exceed `inlineDispatchMaxDurationMs` so the
 * sweep cannot POST while the inline retry loop is still running (#186).
 */
export function sweepOlderThanMs(maxAttempts: number): number {
  return inlineDispatchMaxDurationMs(maxAttempts) + SWEEP_GATE_BUFFER_MS
}

interface Transactionish {
  type?: string
  payment_hash?: string
  preimage?: string
  amount?: number
  fees_paid?: number
  settled_at?: number
  invoice?: string
  description?: string
}

export interface WebhookDispatcherDeps {
  env: ListenerEnv
  log: Logger
  pool: pg.Pool
  metrics: Metrics
}

export class WebhookDispatcher {
  private readonly deps: WebhookDispatcherDeps
  private readonly webhookUrl: string
  private sweeping = false
  private inlineDispatches = 0

  constructor(deps: WebhookDispatcherDeps) {
    this.deps = deps
    this.webhookUrl = new URL(
      '/api/webhooks/nwc',
      deps.env.WEB_ORIGIN
    ).toString()
  }

  buildPayload(event: StoredEvent): NwcWebhookPayload {
    const tx = (event.payload ?? {}) as Transactionish
    const type =
      event.notificationType === 'payment_sent'
        ? ('payment_sent' as const)
        : ('payment_received' as const)
    return {
      type,
      eventKey: event.eventKey,
      walletId: event.walletId,
      receivedAt: event.receivedAt.getTime(),
      ...(event.recovered ? { recovered: true } : {}),
      payment: {
        paymentHash: event.paymentHash ?? tx.payment_hash ?? '',
        preimage: tx.preimage || undefined,
        amountMsats: nonnegativeSafeInteger(tx.amount),
        feesPaidMsats: nonnegativeSafeInteger(tx.fees_paid),
        settledAt:
          typeof tx.settled_at === 'number' ? tx.settled_at : undefined,
        invoice: tx.invoice || undefined,
        description: tx.description || undefined,
        transaction: (event.payload ?? {}) as Record<string, unknown>
      }
    }
  }

  /**
   * Delivers one stored event: up to WEBHOOK_MAX_ATTEMPTS inline attempts
   * with backoff, then marks failed for the sweep to pick up later. 2xx =
   * delivered; 4xx (except 429) = permanent for this round (bad contract —
   * don't hammer); network errors / 5xx / 429 retry.
   *
   * A recovered (catch-up) event that arrives while
   * {@link MAX_INLINE_DISPATCHES} deliveries are in flight is shed: it is left
   * `pending` in the store, which is exactly the state the sweep collects, so
   * nothing is lost by not starting it here. Live events always start.
   */
  async dispatch(event: StoredEvent): Promise<void> {
    if (event.recovered && this.inlineDispatches >= MAX_INLINE_DISPATCHES) {
      this.deps.metrics.webhooksShed++
      this.deps.log.info(
        { eventKey: event.eventKey, walletId: event.walletId },
        'webhook.shed'
      )
      return
    }
    this.inlineDispatches++
    try {
      await this.deliverInline(event)
    } finally {
      this.inlineDispatches--
    }
  }

  private async deliverInline(event: StoredEvent): Promise<void> {
    const { env, log, pool, metrics } = this.deps
    const payload = this.buildPayload(event)
    const body = JSON.stringify(payload)
    let attempts = event.webhookAttempts

    for (let i = 0; i < env.WEBHOOK_MAX_ATTEMPTS; i++) {
      attempts++
      const outcome = await this.post(body)

      if (outcome.delivered) {
        if (await markDelivery(pool, event.eventKey, 'delivered', attempts)) {
          metrics.webhooksDelivered++
          if (event.webhookAttempts > 0) {
            log.info(
              { eventKey: event.eventKey, attempts },
              'webhook.recovered'
            )
          }
        }
        return
      }

      log.warn(
        { eventKey: event.eventKey, attempts, error: outcome.error },
        'webhook.attempt_failed'
      )

      if (!outcome.retryable || i === env.WEBHOOK_MAX_ATTEMPTS - 1) {
        // Defer, don't drop — the sweep keeps retrying until it lands.
        if (
          await markDelivery(
            pool,
            event.eventKey,
            'failed',
            attempts,
            outcome.error,
            this.nextAttemptAt(attempts)
          )
        ) {
          metrics.webhooksFailed++
        }
        return
      }

      await sleep(RETRY_DELAYS_MS[Math.min(i, RETRY_DELAYS_MS.length - 1)])
    }
  }

  /**
   * One-shot listener_error webhook (connection failures etc.). Not persisted
   * and not retried — purely informational for web's activity log.
   */
  async sendListenerError(
    walletId: string | null,
    code: string,
    message: string
  ): Promise<void> {
    const now = Date.now()
    const payload: NwcWebhookPayload = {
      type: 'listener_error',
      eventKey: createHash('sha256')
        .update(`${walletId ?? 'pool'}|listener_error|${code}|${now}`)
        .digest('hex'),
      walletId: walletId ?? undefined,
      receivedAt: now,
      error: { code, message }
    }
    const outcome = await this.post(JSON.stringify(payload))
    if (!outcome.delivered) {
      this.deps.log.debug(
        { code, error: outcome.error },
        'webhook.listener_error_not_delivered'
      )
    }
  }

  /**
   * One-shot `wallet_dead` webhook: either a probe-confirmed silent wallet
   * (`reason: 'unresponsive'`, relays up) or one idle past the 48h archive
   * window — including a wallet that never completed warmup, which has no
   * client left to probe. Web decides whether to archive and owns the write.
   * Not persisted and not retried here — the prober re-reports on a later sweep
   * if this failed.
   *
   * A 2xx only means web ACCEPTED the report; web re-checks the product rules
   * and refuses reports that don't meet them. `applied` is the answer that
   * matters — the prober only records the report and parks the wallet when web
   * actually archived it.
   */
  async sendWalletDead(
    walletId: string,
    unresponsiveSeconds: number,
    opts: {
      reason: NwcWalletDeadReason
      relaysConnected: boolean
      lastState?: ListenerWalletState
      everReady?: boolean
    } = { reason: 'unresponsive', relaysConnected: true }
  ): Promise<WalletDeadAck> {
    const now = Date.now()
    const payload: NwcWebhookPayload = {
      type: 'wallet_dead',
      eventKey: createHash('sha256')
        .update(`${walletId}|wallet_dead|${opts.reason}`)
        .digest('hex'),
      walletId,
      receivedAt: now,
      unresponsiveSeconds,
      relaysConnected: opts.relaysConnected,
      reason: opts.reason,
      ...(opts.lastState ? { lastState: opts.lastState } : {}),
      ...(opts.everReady === undefined ? {} : { everReady: opts.everReady })
    }
    const result = await this.post(JSON.stringify(payload), true)
    if (!result.delivered) {
      this.deps.log.warn(
        { walletId, reason: opts.reason, error: result.error },
        'webhook.wallet_dead_not_delivered'
      )
      return { delivered: false, applied: false, outcome: null }
    }

    const outcome = parseWalletDeadOutcome(result.body)
    // No field at all: a web build that predates the outcome contract, which
    // archived unconditionally on a 200. Preserve that meaning rather than
    // looping forever against it.
    const applied =
      outcome === null || NWC_WALLET_DEAD_APPLIED_OUTCOMES.includes(outcome)
    if (!applied) {
      this.deps.log.warn(
        { walletId, reason: opts.reason, outcome },
        'webhook.wallet_dead_not_archived'
      )
    }
    return { delivered: true, applied, outcome }
  }

  /**
   * Re-attempts undelivered events — the "web was down" path. One attempt per
   * event per round (never block the loop with inline sleeps); the per-event
   * `webhook_next_attempt_at` backoff paces the rest. There is no attempt cap:
   * a payment webhook keeps retrying until the web app accepts it.
   *
   * The backoff exists to spare a web app that is down. The first 2xx of a
   * sweep proves it is back, so from there the sweep releases every backed-off
   * event and keeps taking rounds until the backlog is empty or a whole round
   * fails. A backlog that is entirely backed off is probed, oldest event
   * first, so recovery is noticed within one sweep interval rather than
   * whenever the first backoff happens to expire.
   */
  async sweep(): Promise<void> {
    if (this.sweeping) return
    this.sweeping = true
    const { pool, env } = this.deps
    const olderThanMs = sweepOlderThanMs(env.WEBHOOK_MAX_ATTEMPTS)
    try {
      let webIsBack = false
      for (;;) {
        const events = await undeliveredEvents(pool, {
          olderThanMs,
          limit: SWEEP_BATCH_SIZE
        })
        if (events.length > 0) {
          // A round with no 2xx means web is still refusing: stop, and let
          // the per-event backoff pace the next sweep.
          if ((await this.retryBatch(events)) === 0) break
        } else if (webIsBack || !(await this.probe(olderThanMs))) {
          break
        }
        if (!webIsBack) {
          webIsBack = true
          await clearWebhookBackoff(pool)
        }
      }
      await this.reportBacklog()
    } finally {
      this.sweeping = false
    }
  }

  /**
   * Asks web whether it is back, with events whose backoff has not expired,
   * oldest first. A 4xx is web answering, about that one event: it says
   * nothing about the rest, so the next candidate is tried. Anything else
   * that is not a 2xx means web is still down, and one refused POST is enough
   * to know. Resolves to whether an event landed.
   */
  private async probe(olderThanMs: number): Promise<boolean> {
    const candidates = await undeliveredEvents(this.deps.pool, {
      olderThanMs,
      limit: SWEEP_PROBE_CANDIDATES,
      ignoreBackoff: true
    })
    for (const event of candidates) {
      const outcome = await this.retryOnce(event)
      if (outcome === 'delivered') return true
      if (outcome === 'unreachable') return false
    }
    return false
  }

  /** One attempt per event, a few at a time. Resolves to how many landed. */
  private async retryBatch(events: StoredEvent[]): Promise<number> {
    let delivered = 0
    let next = 0
    const worker = async () => {
      while (next < events.length) {
        if ((await this.retryOnce(events[next++])) === 'delivered') delivered++
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(SWEEP_CONCURRENCY, events.length) }, worker)
    )
    return delivered
  }

  /** Exponential backoff (capped at 1h, never gives up) for the next retry. */
  private nextAttemptAt(attempts: number): Date {
    const over = Math.max(0, attempts - this.deps.env.WEBHOOK_MAX_ATTEMPTS)
    const delay = Math.min(
      SWEEP_BACKOFF_BASE_MS * 2 ** over,
      SWEEP_BACKOFF_MAX_MS
    )
    return new Date(Date.now() + delay)
  }

  /**
   * A single delivery attempt for a swept (previously-failed) event. Resolves
   * to `delivered`, `rejected` (web answered 4xx: permanent for this event
   * until its next round) or `unreachable` (network error, 5xx, 429).
   */
  private async retryOnce(
    event: StoredEvent
  ): Promise<'delivered' | 'rejected' | 'unreachable'> {
    const { log, pool, metrics } = this.deps
    const attempts = event.webhookAttempts + 1
    const outcome = await this.post(JSON.stringify(this.buildPayload(event)))
    if (outcome.delivered) {
      if (await markDelivery(pool, event.eventKey, 'delivered', attempts)) {
        metrics.webhooksDelivered++
        log.info({ eventKey: event.eventKey, attempts }, 'webhook.recovered')
      }
      return 'delivered'
    }
    if (
      await markDelivery(
        pool,
        event.eventKey,
        'failed',
        attempts,
        outcome.error,
        this.nextAttemptAt(attempts)
      )
    ) {
      metrics.webhooksFailed++
    }
    return outcome.retryable ? 'unreachable' : 'rejected'
  }

  /** Refresh the pending gauge and warn loudly on a persistent backlog. */
  private async reportBacklog(): Promise<void> {
    const { log, metrics, pool } = this.deps
    try {
      const { count, oldestReceivedAt } = await countUndelivered(pool)
      metrics.webhooksPending = count
      if (count > 0 && oldestReceivedAt) {
        const oldestMs = Date.now() - oldestReceivedAt.getTime()
        if (oldestMs >= BACKLOG_WARN_AFTER_MS) {
          log.warn(
            {
              pending: count,
              oldestMinutes: Math.round(oldestMs / 60000),
              webhookUrl: this.webhookUrl
            },
            'webhook.backlog — apps/web unreachable? events are queued and will keep retrying until delivered'
          )
        }
      }
    } catch (err) {
      log.debug({ err }, 'webhook.backlog_check_failed')
    }
  }

  private async post(
    body: string,
    /** Read the ack body — only `wallet_dead` needs it (web's decision). */
    wantBody = false
  ): Promise<{
    delivered: boolean
    retryable: boolean
    error?: string
    body?: unknown
  }> {
    const timestamp = String(Date.now())
    try {
      const res = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [NWC_WEBHOOK_TIMESTAMP_HEADER]: timestamp,
          [NWC_WEBHOOK_SIGNATURE_HEADER]:
            NWC_WEBHOOK_SIGNATURE_PREFIX +
            signWebhook(this.deps.env.LISTENER_AUTH_SECRET, timestamp, body)
        },
        body,
        signal: AbortSignal.timeout(WEBHOOK_POST_TIMEOUT_MS)
      })
      if (res.ok) {
        // A body we can't read must never turn a delivered webhook into a
        // failure — the caller falls back to the legacy "2xx means applied".
        const ack = wantBody
          ? await res.json().catch(() => undefined)
          : undefined
        return { delivered: true, retryable: false, body: ack }
      }
      const retryable = res.status >= 500 || res.status === 429
      return { delivered: false, retryable, error: `HTTP ${res.status}` }
    } catch (err) {
      return {
        delivered: false,
        retryable: true,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}

/** What web did with a `wallet_dead` report — see {@link WebhookDispatcher.sendWalletDead}. */
export interface WalletDeadAck {
  /** Web accepted the HTTP request (2xx). */
  delivered: boolean
  /**
   * Web archived the wallet, or confirmed it was already archived. The only
   * case in which the prober may record the report and park the wallet.
   */
  applied: boolean
  /** Web's explicit outcome; null when it sent none (pre-contract build). */
  outcome: NwcWalletDeadOutcome | null
}

function parseWalletDeadOutcome(body: unknown): NwcWalletDeadOutcome | null {
  const parsed = nwcWebhookAckSchema.safeParse(body)
  return parsed.success ? (parsed.data.walletDeadOutcome ?? null) : null
}

function nonnegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
