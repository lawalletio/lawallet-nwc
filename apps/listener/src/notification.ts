import type { Nip47Notification } from '@getalby/sdk'
import type pg from 'pg'
import type { Logger } from 'pino'
import type { DesiredWallet } from './db'
import type { Metrics } from './metrics'
import { verifyPaymentPreimage } from './nwc/payments'
import { reportError } from './sentry'
import {
  computeEventKey,
  insertEventIfNew,
  resolveNwcRequestFromNotification,
  type StoredEvent
} from './store'
import type { WebhookDispatcher } from './webhook'

/**
 * Waits between attempts to store an event. A database stall rejects the
 * insert, and for a wallet without `list_transactions` (or with catch-up off)
 * nothing reads that notification again, so one failure must not lose it.
 * Bounded: after the last wait the error is thrown.
 */
export const EVENT_INSERT_RETRY_DELAYS_MS = [1_000, 5_000, 15_000]

export interface NotificationHandlerDeps {
  pool: pg.Pool
  log: Logger
  metrics: Metrics
  dispatcher: Pick<WebhookDispatcher, 'dispatch'>
  /** Notifications older than this are dropped before storage. */
  maxAgeMs: number
}

/**
 * The one pipeline every notification goes through (dedup → webhook), shared
 * by the live stream (`recovered = false`) and downtime catch-up
 * (`recovered = true`). Resolves to whether the event was NEW — catch-up uses
 * that to count actual recoveries instead of dedup hits.
 *
 * It never touches the catch-up cursor. A live event proves nothing about the
 * events before it: moving `last_seen_at` here would put an event the relay
 * dropped behind the cursor, where no later catch-up looks. Only a catch-up
 * that covered its whole window advances it.
 */
export function createNotificationHandler(deps: NotificationHandlerDeps) {
  const { pool, log, metrics, dispatcher, maxAgeMs } = deps

  return async function handleNotification(
    wallet: DesiredWallet,
    n: Nip47Notification,
    recovered = false
  ): Promise<boolean> {
    metrics.eventsReceived++
    const tx = n.notification
    if (!tx?.payment_hash) {
      log.warn(
        { walletId: wallet.id, type: n.notification_type },
        'notification.missing_payment_hash'
      )
      return false
    }

    // A payment_sent notification can resolve a request whose HTTP caller
    // timed out or whose listener process restarted. Only a cryptographically
    // matching preimage is allowed to turn an ambiguous journal row into
    // success; the notification path never republishes pay_invoice.
    if (
      n.notification_type === 'payment_sent' &&
      typeof tx.preimage === 'string' &&
      verifyPaymentPreimage(tx.preimage, tx.payment_hash)
    ) {
      await resolveNwcRequestFromNotification(pool, {
        walletId: wallet.id,
        paymentHash: tx.payment_hash,
        preimage: tx.preimage,
        feesPaidMsats:
          typeof tx.fees_paid === 'number' &&
          Number.isSafeInteger(tx.fees_paid) &&
          tx.fees_paid >= 0
            ? tx.fees_paid
            : undefined
      })
    }

    const eventAgeRef = (tx.settled_at || tx.created_at || 0) * 1000
    if (eventAgeRef > 0 && Date.now() - eventAgeRef > maxAgeMs) {
      log.debug({ walletId: wallet.id }, 'notification.too_old_skipped')
      return false
    }

    const eventKey = computeEventKey(
      wallet.id,
      n.notification_type,
      tx.payment_hash
    )
    const event = {
      eventKey,
      walletId: wallet.id,
      notificationType: n.notification_type,
      paymentHash: tx.payment_hash,
      amountMsats: typeof tx.amount === 'number' ? tx.amount : null,
      settledAt: tx.settled_at ? new Date(tx.settled_at * 1000) : null,
      payload: tx,
      recovered
    }
    // An insert that timed out here may still have committed: the retry then
    // reads as a duplicate, and the sweep delivers the row it left `pending`.
    let isNew: boolean
    for (let attempt = 0; ; attempt++) {
      try {
        isNew = await insertEventIfNew(pool, event)
        break
      } catch (err) {
        if (attempt >= EVENT_INSERT_RETRY_DELAYS_MS.length) {
          log.error(
            { err, eventKey, walletId: wallet.id, attempts: attempt + 1 },
            'notification.store_failed'
          )
          throw err
        }
        log.warn(
          { err, eventKey, walletId: wallet.id, attempt: attempt + 1 },
          'notification.store_retry'
        )
        await new Promise(resolve =>
          setTimeout(resolve, EVENT_INSERT_RETRY_DELAYS_MS[attempt])
        )
      }
    }

    if (!isNew) {
      metrics.eventsDuplicate++
      return false
    }

    log.info(
      { walletId: wallet.id, type: n.notification_type, eventKey, recovered },
      'notification.stored'
    )

    const stored: StoredEvent = {
      ...event,
      receivedAt: new Date(),
      webhookStatus: 'pending',
      webhookAttempts: 0
    }
    // Fire-and-forget: delivery failures are retried by the sweep, and must
    // never crash the notification subscriber.
    void dispatcher.dispatch(stored).catch(err => {
      log.error({ err, eventKey }, 'webhook.dispatch_error')
      reportError(err, 'webhook.dispatch_error')
    })
    return true
  }
}
