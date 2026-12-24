import { Nip47WalletError } from '@getalby/sdk'
import type {
  NWCClient,
  Nip47Notification,
  Nip47Transaction
} from '@getalby/sdk'
import type pg from 'pg'
import type { Logger } from 'pino'
import type { ListenerEnv } from '../env'
import type { Metrics } from '../metrics'
import type { DesiredWallet } from '../db'
import { advanceCursor, getCursor, seedCursorIfMissing } from '../store'

const PAGE_LIMIT = 50
/** Hard cap so a pathological wallet can't keep us paginating forever. */
const MAX_PAGES = 20
const RELAY_REPLAY_TIMEOUT_MS = 10000

export interface CatchupWindow {
  fromSec: number
  untilSec: number
}

/**
 * Pure window planner. `null` means "nothing to do": either the wallet has no
 * cursor yet (caller seeds it at now — recovery covers downtime, it never
 * imports pre-existing wallet history) or the window is empty.
 */
export function planCatchupWindow(input: {
  cursor: Date | null
  now: Date
  maxWindowMs: number
  overlapMs: number
}): CatchupWindow | null {
  if (!input.cursor) return null
  const floor = input.now.getTime() - input.maxWindowMs
  const from = Math.max(input.cursor.getTime() - input.overlapMs, floor)
  const until = input.now.getTime()
  if (from >= until) return null
  return {
    fromSec: Math.floor(from / 1000),
    untilSec: Math.ceil(until / 1000)
  }
}

export interface CatchupDeps {
  env: ListenerEnv
  log: Logger
  pool: pg.Pool
  metrics: Metrics
  /**
   * The SAME pipeline live notifications go through (dedup → webhook).
   * Returns true when the event was new (not a dedup hit) so recovery
   * metrics only count actual recoveries.
   */
  process: (
    wallet: DesiredWallet,
    notification: Nip47Notification
  ) => Promise<boolean>
  /**
   * Optional liveness signal: a successful `list_transactions` proves the
   * wallet answered, so it should not count toward dead-wallet detection.
   */
  onResponsive?: (walletId: string) => void
  /** How many wallets catch up at once. Defaults to {@link CATCHUP_CONCURRENCY}. */
  maxConcurrent?: number
}

/**
 * Wallets caught up in parallel. The periodic sweep and a boot reconcile both
 * reach every wallet at once; unbounded, that is a relay request burst and a
 * pg pool stampede for every wallet in the pool.
 */
export const CATCHUP_CONCURRENCY = 8

/**
 * Hybrid missed-event recovery, anchored on the per-wallet persisted cursor:
 *
 *  1. Wallet path (primary): NIP-47 `list_transactions` — the wallet's own
 *     ledger, works regardless of relay retention. Wallets that answer
 *     NOT_IMPLEMENTED are remembered and skipped (reset on full reconcile).
 *  2. Relay path (best-effort): a one-shot REQ with `since` for notification
 *     kinds 23196/23197. Those kinds are EPHEMERAL per NIP-01, so most relays
 *     return nothing — this only pays off on NWC relays that retain them.
 *
 * Both paths feed the normal dedup pipeline, so overlaps (with each other and
 * with the live stream) are free. The cursor only advances after a run that
 * covered its whole window — a failure or a capped scan leaves it in place so
 * the next attempt starts from the same point. Nothing else moves it.
 */
export class CatchupRunner {
  private readonly deps: CatchupDeps
  private readonly inFlight = new Set<string>()
  private readonly listTransactionsUnsupported = new Set<string>()
  private readonly lastCatchupAt = new Map<string, Date>()
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(deps: CatchupDeps) {
    this.deps = deps
  }

  /** Resolves once a concurrency slot is free; pair with {@link release}. */
  private acquire(): Promise<void> {
    if (this.active < (this.deps.maxConcurrent ?? CATCHUP_CONCURRENCY)) {
      this.active++
      return Promise.resolve()
    }
    // The releasing run hands its slot straight over, so `active` stays put.
    return new Promise(resolve => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    if (next) next()
    else this.active--
  }

  /** Wallets may gain list_transactions after upgrades — retry periodically. */
  resetUnsupported(): void {
    this.listTransactionsUnsupported.clear()
  }

  getLastCatchupAt(walletId: string): Date | undefined {
    return this.lastCatchupAt.get(walletId)
  }

  async runForWallet(wallet: DesiredWallet, client: NWCClient): Promise<void> {
    const { env, log, pool, metrics } = this.deps
    if (this.inFlight.has(wallet.id)) return
    // Marked in flight while queued too, so a wallet waits for a slot once.
    this.inFlight.add(wallet.id)
    await this.acquire()
    try {
      const cursor = await getCursor(pool, wallet.id)
      const now = new Date()
      if (!cursor) {
        await seedCursorIfMissing(pool, wallet.id, now)
        log.debug({ walletId: wallet.id }, 'catchup.cursor_seeded')
        return
      }

      const window = planCatchupWindow({
        cursor,
        now,
        maxWindowMs: env.CATCHUP_MAX_WINDOW_HOURS * 60 * 60 * 1000,
        overlapMs: env.CATCHUP_OVERLAP_SECONDS * 1000
      })
      if (!window) return

      metrics.catchupRuns++
      const ledger = await this.walletCatchup(wallet, client, window)
      const recovered =
        ledger.recovered + (await this.relayReplay(wallet, client, window))
      metrics.eventsRecovered += recovered

      if (!ledger.complete) {
        // The window holds more than one run can page through, so its oldest
        // part was never read. Leaving the cursor in place keeps that part
        // inside the next window; moving it would drop it at once.
        // ponytail: this only helps a wallet that drops back under the cap.
        // Each run reads the same newest MAX_PAGES pages again (dedup absorbs
        // them), and the window never starts earlier than now minus
        // CATCHUP_MAX_WINDOW_HOURS: a wallet that stays above
        // MAX_PAGES * PAGE_LIMIT settled transactions per window never has
        // its oldest ones read, and they are lost once they age out of it.
        // Resume from the oldest scanned `created_at` if a wallet ever does.
        log.warn(
          { walletId: wallet.id, recovered, ...window },
          'catchup.pagination_capped — cursor not advanced'
        )
        return
      }

      await advanceCursor(pool, wallet.id, new Date(window.untilSec * 1000))
      this.lastCatchupAt.set(wallet.id, now)

      if (recovered > 0) {
        log.info(
          { walletId: wallet.id, recovered, ...window },
          'catchup.recovered'
        )
      } else {
        log.debug({ walletId: wallet.id, ...window }, 'catchup.clean')
      }
    } catch (err) {
      // Cursor NOT advanced — the same window is retried on the next run.
      metrics.catchupErrors++
      log.warn({ err, walletId: wallet.id }, 'catchup.failed')
    } finally {
      this.release()
      this.inFlight.delete(wallet.id)
    }
  }

  /**
   * Primary path: page through the wallet's own settled transactions.
   * `complete` is false when the page cap ended the scan before the window did.
   */
  private async walletCatchup(
    wallet: DesiredWallet,
    client: NWCClient,
    window: CatchupWindow
  ): Promise<{ recovered: number; complete: boolean }> {
    if (this.listTransactionsUnsupported.has(wallet.id)) {
      return { recovered: 0, complete: true }
    }
    const { log } = this.deps

    let recovered = 0
    let offset = 0
    for (let page = 0; page < MAX_PAGES; page++) {
      let response
      try {
        response = await client.listTransactions({
          from: window.fromSec,
          until: window.untilSec,
          limit: PAGE_LIMIT,
          offset
        })
      } catch (err) {
        if (err instanceof Nip47WalletError && err.code === 'NOT_IMPLEMENTED') {
          this.listTransactionsUnsupported.add(wallet.id)
          log.warn(
            { walletId: wallet.id },
            'catchup.list_transactions_unsupported — relying on relay replay only'
          )
          return { recovered, complete: true }
        }
        throw err
      }

      // The wallet answered its own ledger — a definitive sign of life.
      this.deps.onResponsive?.(wallet.id)

      const transactions = response.transactions ?? []
      for (const tx of transactions) {
        if (tx.state !== 'settled') continue
        const isNew = await this.deps.process(wallet, toNotification(tx))
        if (isNew) recovered++
      }

      offset += transactions.length
      const totalCount = response.total_count
      // The wallet's own total decides when it gives one: a wallet that caps
      // its pages below PAGE_LIMIT returns a short page in the middle of the
      // window. An empty page ends the scan whatever the total says.
      const done =
        transactions.length === 0 ||
        (typeof totalCount === 'number'
          ? offset >= totalCount
          : transactions.length < PAGE_LIMIT)
      if (done) return { recovered, complete: true }
    }

    return { recovered, complete: false }
  }

  /**
   * Best-effort relay replay — never fails the run. Events that don't decrypt
   * (foreign encryption type) or don't parse are skipped quietly.
   */
  private relayReplay(
    wallet: DesiredWallet,
    client: NWCClient,
    window: CatchupWindow
  ): Promise<number> {
    const { log } = this.deps
    return new Promise(resolve => {
      let recovered = 0
      let finished = false
      const pending: Promise<void>[] = []
      let sub: { close: () => void } | null = null

      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        try {
          sub?.close()
        } catch {
          // best-effort
        }
        void Promise.allSettled(pending).then(() => resolve(recovered))
      }
      const timer = setTimeout(finish, RELAY_REPLAY_TIMEOUT_MS)
      timer.unref?.()

      try {
        sub = client.pool.subscribe(
          client.relayUrls,
          {
            kinds: [23196, 23197],
            authors: [client.walletPubkey],
            '#p': [client.publicKey],
            since: window.fromSec
          },
          {
            onevent: event => {
              pending.push(
                (async () => {
                  try {
                    const decrypted = await client.decrypt(
                      client.walletPubkey,
                      event.content
                    )
                    const parsed = JSON.parse(decrypted) as {
                      notification_type?: string
                      notification?: Nip47Transaction
                    }
                    if (
                      (parsed.notification_type !== 'payment_received' &&
                        parsed.notification_type !== 'payment_sent') ||
                      !parsed.notification
                    ) {
                      return
                    }
                    const isNew = await this.deps.process(
                      wallet,
                      parsed as Nip47Notification
                    )
                    if (isNew) recovered++
                  } catch (err) {
                    log.debug(
                      { err, walletId: wallet.id },
                      'catchup.relay_replay_event_skipped'
                    )
                  }
                })()
              )
            },
            // Alby SDK 8 dropped `oneose` from SubscribeManyParams (the
            // reconnecting pool keeps the REQ open). Tests and any pool that
            // still emits EOSE use this to finish the one-shot replay
            // immediately; production still has RELAY_REPLAY_TIMEOUT_MS.
            oneose: finish
          } as Parameters<NWCClient['pool']['subscribe']>[2] & {
            oneose?: () => void
          }
        )
      } catch (err) {
        log.debug(
          { err, walletId: wallet.id },
          'catchup.relay_replay_unavailable'
        )
        finish()
      }
    })
  }
}

function toNotification(tx: Nip47Transaction): Nip47Notification {
  return {
    notification_type:
      tx.type === 'incoming' ? 'payment_received' : 'payment_sent',
    notification: tx
  } as Nip47Notification
}
