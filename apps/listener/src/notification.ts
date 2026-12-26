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
 * Waits between attempts to write what a notification says. A database stall
 * rejects the query, and for a wallet without `list_transactions` (or with
 * catch-up off) nothing reads that notification again, so one failure must not
 * lose it. Bounded: after the last wait the error is thrown.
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

  async function withStoreRetry<T>(
    context: { step: 'event' | 'request'; eventKey: string; walletId: string },
    write: () => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await write()
      } catch (err) {
        if (attempt >= EVENT_INSERT_RETRY_DELAYS_MS.length) {
          log.error(
            { err, ...context, attempts: attempt + 1 },
            'notification.store_failed'
          )
          throw err
        }
        log.warn(
          { err, ...context, attempt: attempt + 1 },
          'notification.store_retry'
        )
        await new Promise(resolve =>
          setTimeout(resolve, EVENT_INSERT_RETRY_DELAYS_MS[attempt])
        )
      }
    }
  }

  async function storeAndDispatch(
    wallet: DesiredWallet,
    n: Nip47Notification,
    eventKey: string,
    recovered: boolean
  ): Promise<boolean> {
    const tx = n.notification
    const eventAgeRef = (tx.settled_at || tx.created_at || 0) * 1000
    if (eventAgeRef > 0 && Date.now() - eventAgeRef > maxAgeMs) {
      log.debug({ walletId: wallet.id }, 'notification.too_old_skipped')
      return false
    }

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
    const isNew = await withStoreRetry(
      { step: 'event', eventKey, walletId: wallet.id },
      () => insertEventIfNew(pool, event)
    )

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

    const eventKey = computeEventKey(
      wallet.id,
      n.notification_type,
      tx.payment_hash
    )
    // The event first: whatever happens to the journal row below, web is told.
    const isNew = await storeAndDispatch(wallet, n, eventKey, recovered)

    // A payment_sent notification can resolve a request whose HTTP caller
    // timed out or whose listener process restarted. Only a cryptographically
    // matching preimage is allowed to turn an ambiguous journal row into
    // success; the notification path never republishes pay_invoice. It runs for
    // a duplicate too, so a catch-up repairs a row an earlier run left open.
    const { preimage, fees_paid: feesPaid } = tx
    if (
      n.notification_type === 'payment_sent' &&
      typeof preimage === 'string' &&
      verifyPaymentPreimage(preimage, tx.payment_hash)
    ) {
      await withStoreRetry(
        { step: 'request', eventKey, walletId: wallet.id },
        () =>
          resolveNwcRequestFromNotification(pool, {
            walletId: wallet.id,
            paymentHash: tx.payment_hash,
            preimage,
            feesPaidMsats:
              typeof feesPaid === 'number' &&
              Number.isSafeInteger(feesPaid) &&
              feesPaid >= 0
                ? feesPaid
                : undefined
          })
      )
    }
    return isNew
  }
}
