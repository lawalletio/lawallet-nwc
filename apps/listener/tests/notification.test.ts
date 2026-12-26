import { createHash } from 'node:crypto'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import type { Nip47Notification } from '@getalby/sdk'
import type { DesiredWallet } from '../src/db'
import { metrics as baseMetrics } from '../src/metrics'
import {
  createNotificationHandler,
  EVENT_INSERT_RETRY_DELAYS_MS
} from '../src/notification'
import { computeEventKey } from '../src/store'

const wallet: DesiredWallet = {
  id: 'wallet-1',
  name: 'Alice wallet',
  userId: 'user-1',
  connectionString: 'nostr+walletconnect://abc?relay=wss%3A%2F%2Fr&secret=s'
}

const received = (paymentHash: string, ageSeconds = 0): Nip47Notification =>
  ({
    notification_type: 'payment_received',
    notification: {
      type: 'incoming',
      state: 'settled',
      payment_hash: paymentHash,
      amount: 21000,
      settled_at: Math.floor(Date.now() / 1000) - ageSeconds
    }
  }) as Nip47Notification

const PREIMAGE = '1'.repeat(64)
const sent = (): Nip47Notification =>
  ({
    notification_type: 'payment_sent',
    notification: {
      type: 'outgoing',
      state: 'settled',
      payment_hash: createHash('sha256')
        .update(Buffer.from(PREIMAGE, 'hex'))
        .digest('hex'),
      preimage: PREIMAGE,
      amount: 21000,
      fees_paid: 7,
      settled_at: Math.floor(Date.now() / 1000)
    }
  }) as Nip47Notification

function makeHandler(rowCount = 1) {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount })
  const dispatch = vi.fn().mockResolvedValue(undefined)
  const metrics = { ...baseMetrics, startedAt: new Date() }
  const log = pino({ level: 'silent' })
  const handle = createNotificationHandler({
    pool: { query } as unknown as pg.Pool,
    log,
    metrics,
    dispatcher: { dispatch },
    maxAgeMs: 24 * 60 * 60 * 1000
  })
  return { handle, query, dispatch, metrics, log }
}

const sqlOf = (query: ReturnType<typeof vi.fn>) =>
  query.mock.calls.map(([sql]) => String(sql))

describe('notification handler', () => {
  it('stores and dispatches a live event without moving the catch-up cursor', async () => {
    const { handle, query, dispatch } = makeHandler()

    await expect(handle(wallet, received('a'.repeat(64)))).resolves.toBe(true)

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(sqlOf(query).some(sql => sql.includes('processed_events'))).toBe(
      true
    )
    // An event lost before this one must stay inside the next catch-up
    // window, so a live event may never write the cursor.
    expect(sqlOf(query).some(sql => sql.includes('wallet_cursors'))).toBe(false)
  })

  it('counts a dedup hit and does not dispatch it again', async () => {
    const { handle, dispatch, metrics } = makeHandler(0)

    await expect(handle(wallet, received('b'.repeat(64)))).resolves.toBe(false)

    expect(dispatch).not.toHaveBeenCalled()
    expect(metrics.eventsDuplicate).toBe(1)
  })

  it('refuses an event older than the dedup window before storing it', async () => {
    const { handle, query, dispatch } = makeHandler()

    await expect(
      handle(wallet, received('c'.repeat(64), 2 * 24 * 60 * 60), true)
    ).resolves.toBe(false)

    expect(query).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('ignores a notification without a payment hash', async () => {
    const { handle, query } = makeHandler()

    await expect(
      handle(wallet, {
        notification_type: 'payment_received',
        notification: {}
      } as Nip47Notification)
    ).resolves.toBe(false)

    expect(query).not.toHaveBeenCalled()
  })

  describe('when the database rejects the insert', () => {
    afterEach(() => vi.useRealTimers())

    const stalled = new Error('Query read timeout')

    it('stores the event on a later attempt instead of losing it', async () => {
      vi.useFakeTimers()
      const { handle, query, dispatch } = makeHandler()
      query
        .mockRejectedValueOnce(stalled)
        .mockRejectedValueOnce(stalled)
        .mockResolvedValue({ rows: [], rowCount: 1 })

      const handled = handle(wallet, received('d'.repeat(64)))
      await vi.advanceTimersByTimeAsync(
        EVENT_INSERT_RETRY_DELAYS_MS[0] + EVENT_INSERT_RETRY_DELAYS_MS[1]
      )

      await expect(handled).resolves.toBe(true)
      expect(query).toHaveBeenCalledTimes(3)
      expect(dispatch).toHaveBeenCalledTimes(1)
    })

    it('gives up after a bounded number of attempts and names the event', async () => {
      vi.useFakeTimers()
      const { handle, query, dispatch, log } = makeHandler()
      const error = vi.spyOn(log, 'error')
      query.mockRejectedValue(stalled)

      const handled = handle(wallet, received('e'.repeat(64)))
      const rejection = expect(handled).rejects.toBe(stalled)
      await vi.runAllTimersAsync()
      await rejection

      expect(query).toHaveBeenCalledTimes(
        EVENT_INSERT_RETRY_DELAYS_MS.length + 1
      )
      expect(dispatch).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          err: stalled,
          eventKey: computeEventKey(
            wallet.id,
            'payment_received',
            'e'.repeat(64)
          )
        }),
        'notification.store_failed'
      )
    })

    const isJournal = (sql: unknown) => String(sql).includes('nwc_requests')

    it('delivers a payment_sent and settles its request when the first query fails', async () => {
      vi.useFakeTimers()
      const { handle, query, dispatch } = makeHandler()
      query.mockRejectedValueOnce(stalled)

      const handled = handle(wallet, sent())
      await vi.advanceTimersByTimeAsync(EVENT_INSERT_RETRY_DELAYS_MS[0])

      await expect(handled).resolves.toBe(true)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(query.mock.calls.filter(([sql]) => isJournal(sql))).toHaveLength(1)
    })

    it('still delivers a payment_sent whose journal row cannot be written, and reports it', async () => {
      vi.useFakeTimers()
      const { handle, query, dispatch, log } = makeHandler()
      const error = vi.spyOn(log, 'error')
      query.mockImplementation(async sql => {
        if (isJournal(sql)) throw stalled
        return { rows: [], rowCount: 1 }
      })

      const rejection = expect(handle(wallet, sent())).rejects.toBe(stalled)
      await vi.runAllTimersAsync()
      await rejection

      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(query.mock.calls.filter(([sql]) => isJournal(sql))).toHaveLength(
        EVENT_INSERT_RETRY_DELAYS_MS.length + 1
      )
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ err: stalled, step: 'request' }),
        'notification.store_failed'
      )
    })

    it('settles the request of an event that was already stored', async () => {
      const { handle, query, dispatch } = makeHandler(0)

      await expect(handle(wallet, sent())).resolves.toBe(false)

      expect(dispatch).not.toHaveBeenCalled()
      expect(query.mock.calls.filter(([sql]) => isJournal(sql))).toHaveLength(1)
    })
  })
})
