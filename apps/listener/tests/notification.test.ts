import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import type { Nip47Notification } from '@getalby/sdk'
import type { DesiredWallet } from '../src/db'
import { metrics as baseMetrics } from '../src/metrics'
import { createNotificationHandler } from '../src/notification'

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

function makeHandler(rowCount = 1) {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount })
  const dispatch = vi.fn().mockResolvedValue(undefined)
  const metrics = { ...baseMetrics, startedAt: new Date() }
  const handle = createNotificationHandler({
    pool: { query } as unknown as pg.Pool,
    log: pino({ level: 'silent' }),
    metrics,
    dispatcher: { dispatch },
    maxAgeMs: 24 * 60 * 60 * 1000
  })
  return { handle, query, dispatch, metrics }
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
})
