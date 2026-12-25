import { createHash } from 'node:crypto'
import { errorMessage } from '@/lib/error-message'
import { logger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { PROXY_RETRY_INTERVAL_MS as SWEEP_INTERVAL_MS } from '@/lib/proxy/constants'
import {
  listenerNwcRequest,
  ListenerUnavailableError,
  resolveListenerBridge
} from '@/lib/wallet/drivers/listener-transport'
import { getServerNwcClient } from '@/lib/wallet/drivers/nwc-client-cache'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import { captureForwardingReceipt } from './service'

/**
 * How far back the very first sweep of a wallet may reach. A payment older
 * than this was never going to be forwarded and the source balance has most
 * likely been spent, so importing it would only mint BLOCKED receipts.
 *
 * ponytail: fixed ceiling, no per-wallet override. Make it configurable only
 * if an operator actually needs to recover a longer outage.
 */
const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Re-scan window overlap. `settled_at` comes from the source wallet's clock,
 * so a payment can surface just behind the previous cursor.
 */
const OVERLAP_MS = 60 * 60 * 1000

/** The most rows asked for at once. A wallet may answer with fewer. */
const PAGE_LIMIT = 50

/**
 * Requests per wallet per sweep. Cutting a week down to one second takes ten
 * steps of two requests at most, so a sweep that uses them all has still moved
 * the cursor, and the next one goes on from there.
 *
 * ponytail: a wallet that ignores `from` and `until` never shows a window
 * whole, so it costs the full count each time and only its newest page is
 * certain to be read. Remember it per wallet if one turns up.
 */
const MAX_REQUESTS = 30

/** What every wallet gets: its newest page, and whether there is more. */
const MIN_REQUESTS = 2

/**
 * Time one run may spend, over all its wallets, on requests past
 * MIN_REQUESTS. The receipts already on the books are paid after the sweep, so
 * one wallet with a long or slow history must not hold up everybody's.
 */
const CATCH_UP_MS = 20_000

/**
 * Wallets swept per invocation. This runs inside `after()` behind the webhook,
 * so an unbounded serial loop would stretch a request's tail by one relay
 * round-trip per wallet. Oldest cursor first, so the rest catch up next tick.
 *
 * ponytail: serial and capped. Batch concurrently only if sweep latency ever
 * shows up in listener tick timings.
 */
const MAX_ACTIONS_PER_SWEEP = 25

interface RawIncomingTransaction {
  type?: string
  amount?: number
  payment_hash?: string
  invoice?: string
  settled_at?: number | null
}

/**
 * A `RemoteWalletForwardReceipt` is otherwise only ever created by the
 * listener's `payment_received` webhook. When that delivery is lost — web
 * rejecting it while the bridge is misconfigured, the wallet never entering
 * the listener pool, or an outage outside the listener's own catch-up window —
 * the listener's dedup key guarantees it is never resent, and the payment sits
 * in the UI as "Awaiting forwarding" forever with nothing able to claim it.
 *
 * So ask the wallet itself. Rows are captured through the same
 * {@link captureForwardingReceipt} used by the webhook, with the same derived
 * `eventKey`, so a race with a live delivery collides on the unique index and
 * resolves to a single receipt.
 *
 * @returns how many receipts were recovered.
 */
export async function sweepMissedPayments(
  options: { walletIds?: string[]; force?: boolean } = {}
): Promise<number> {
  const walletIds = [
    ...new Set((options.walletIds ?? []).filter(id => id.length > 0))
  ]
  const due = new Date(Date.now() - SWEEP_INTERVAL_MS)
  const actions = await prisma.remoteWalletReceiveAction.findMany({
    where: {
      enabled: true,
      enabledAt: { not: null },
      remoteWallet: { status: 'ACTIVE', type: 'NWC' },
      ...(walletIds.length > 0 ? { remoteWalletId: { in: walletIds } } : {}),
      ...(options.force
        ? {}
        : { OR: [{ lastSweepAt: null }, { lastSweepAt: { lte: due } }] })
    },
    select: {
      id: true,
      remoteWalletId: true,
      enabledAt: true,
      lastSweepAt: true,
      remoteWallet: { select: { id: true, type: true, config: true } }
    },
    orderBy: { lastSweepAt: { sort: 'asc', nulls: 'first' } },
    take: MAX_ACTIONS_PER_SWEEP
  })

  // The query picks the wallets that waited longest; the order among them is
  // left to chance, or the first one could use up CATCH_UP_MS every time.
  actions.sort(() => Math.random() - 0.5)
  const catchUpUntil = Date.now() + CATCH_UP_MS
  let recovered = 0
  for (const action of actions) {
    try {
      recovered += await sweepAction(action, catchUpUntil)
    } catch (error) {
      // A wallet that can't be swept must not stall the others, and the
      // reconciler behind us still has real work to do.
      logger.warn(
        {
          err: error,
          remoteWalletId: action.remoteWalletId,
          reason: errorMessage(error, 'Sweep failed')
        },
        'remote_wallet_forwarding.capture_sweep_failed'
      )
    }
  }
  return recovered
}

type SweepableAction = {
  id: string
  remoteWalletId: string
  enabledAt: Date | null
  lastSweepAt: Date | null
  remoteWallet: { id: string; type: string; config: unknown }
}

async function sweepAction(
  action: SweepableAction,
  catchUpUntil: number
): Promise<number> {
  const now = Date.now()
  const floor = Math.max(
    action.enabledAt?.getTime() ?? 0,
    action.lastSweepAt ? action.lastSweepAt.getTime() - OVERLAP_MS : 0,
    now - MAX_LOOKBACK_MS
  )
  const { connectionString } = decryptRemoteWalletConfig(
    action.remoteWallet.id,
    'NWC',
    action.remoteWallet.config
  ) as { connectionString: string }

  const seen = new Set<string>()
  let recovered = 0
  const capture = async (transaction: RawIncomingTransaction) => {
    if (transaction.type !== 'incoming') return
    if (!transaction.settled_at) return
    const paymentHash = transaction.payment_hash
    if (!paymentHash || !/^[0-9a-f]{64}$/i.test(paymentHash)) return
    if (seen.has(paymentHash)) return
    const receiptId = await captureForwardingReceipt({
      eventKey: eventKeyFor(action.remoteWalletId, paymentHash),
      walletId: action.remoteWalletId,
      receivedAt: now,
      recovered: true,
      payment: {
        paymentHash,
        amountMsats: transaction.amount,
        settledAt: transaction.settled_at,
        invoice: transaction.invoice
      }
    })
    seen.add(paymentHash)
    if (receiptId) recovered++
  }

  // Wallets list the newest payment first, and which one that is can change
  // while we read. So a window that does not fit in one page is not paged
  // through: it is cut short, read oldest part first, and the cursor only ever
  // passes a window the wallet has shown whole.
  const end = Math.ceil(now / 1000)
  let from = Math.floor(floor / 1000)
  let until = end
  let requests = 0
  const mayAsk = () =>
    requests < MIN_REQUESTS ||
    (requests < MAX_REQUESTS && Date.now() < catchUpUntil)
  let finished = false
  while (!finished && mayAsk()) {
    const window = { from, until }
    const whole = await readWindow(
      offset => {
        requests++
        return listIncoming(connectionString, { ...window, offset })
      },
      { mayAsk, mayCut: until - from > 1 },
      capture
    )
    if (!whole) {
      until = from + Math.max(1, Math.floor((until - from) / 4))
      continue
    }
    // Stamp the cursor even on a clean sweep — the throttle is what keeps this
    // to one sweep per wallet per interval. Everything up to `until` is read,
    // and the next sweep starts OVERLAP_MS before the cursor.
    await prisma.remoteWalletReceiveAction.update({
      where: { id: action.id },
      data: { lastSweepAt: new Date(Math.min(now, until * 1000 + OVERLAP_MS)) }
    })
    finished = until >= end
    // Both ends are inclusive, so the edge second is read twice: a wallet that
    // keeps fractions of a second shows only its start in the earlier window.
    const width = until - from
    from = until
    until = Math.min(end, from + width * 2)
  }
  if (!finished) {
    logger.warn(
      { remoteWalletId: action.remoteWalletId, requests },
      'remote_wallet_forwarding.capture_sweep_unfinished'
    )
  }

  if (recovered > 0) {
    logger.warn(
      {
        remoteWalletId: action.remoteWalletId,
        scanned: seen.size,
        recovered
      },
      'remote_wallet_forwarding.capture_sweep_recovered'
    )
  }
  return recovered
}

/**
 * Hands every row the wallet shows for a window to `capture`, and says whether
 * that was all of them. A short page alone does not say so, because a wallet
 * may cap its pages below our limit: either its `total_count` agrees, or a
 * request past the rows already read brings nothing new.
 */
async function readWindow(
  list: (offset: number) => ReturnType<typeof listIncoming>,
  limits: { mayAsk: () => boolean; mayCut: boolean },
  capture: (transaction: RawIncomingTransaction) => Promise<void>
): Promise<boolean> {
  const hashes = new Set<string | undefined>()
  let offset = 0
  while (limits.mayAsk()) {
    const { transactions, totalCount } = await list(offset)
    const before = hashes.size
    for (const transaction of transactions) {
      hashes.add(transaction.payment_hash)
      await capture(transaction)
    }
    const fullPage = transactions.length >= PAGE_LIMIT
    const more = offset > 0 && hashes.size > before
    offset += transactions.length
    if (
      transactions.length === 0 ||
      hashes.size === before ||
      (totalCount !== undefined && offset >= totalCount)
    ) {
      return true
    }
    // A single second is as short as a window gets; page through that one.
    if (limits.mayCut && (fullPage || more)) return false
  }
  return false
}

/**
 * Listener first, direct relay as fallback — the same shape as
 * `nwcDriver.getBalance`. The fallback carries the weight here: when the
 * broken link *is* the listener bridge, this is the only way web ever learns
 * about the payment it owes.
 */
async function listIncoming(
  connectionString: string,
  page: { from: number; until: number; offset: number }
): Promise<{ transactions: RawIncomingTransaction[]; totalCount?: number }> {
  const params = {
    ...page,
    limit: PAGE_LIMIT,
    type: 'incoming',
    unpaid: false
  }
  const bridge = await resolveListenerBridge()
  if (bridge.enabled) {
    try {
      return readList(
        await listenerNwcRequest<ListAnswer>(bridge, {
          connectionString,
          method: 'list_transactions',
          params
        })
      )
    } catch (err) {
      if (!(err instanceof ListenerUnavailableError)) throw err
      logger.warn(
        { err },
        'remote_wallet_forwarding.capture_sweep_listener_unavailable'
      )
    }
  }
  const client = await getServerNwcClient(connectionString)
  return readList(
    (await client.listTransactions(
      params as Parameters<typeof client.listTransactions>[0]
    )) as ListAnswer
  )
}

interface ListAnswer {
  transactions?: RawIncomingTransaction[]
  total_count?: number
}

/** An answer without a list is a failed sweep, not an empty wallet. */
function readList(answer: ListAnswer) {
  if (!Array.isArray(answer.transactions)) {
    throw new Error('Wallet answered list_transactions without a list')
  }
  return {
    transactions: answer.transactions,
    totalCount:
      typeof answer.total_count === 'number' ? answer.total_count : undefined
  }
}

/**
 * Mirrors `computeEventKey` in apps/listener/src/store.ts. Identical inputs
 * are what makes a swept capture idempotent against the live webhook.
 */
function eventKeyFor(walletId: string, paymentHash: string): string {
  return createHash('sha256')
    .update(`${walletId}|payment_received|${paymentHash}`)
    .digest('hex')
}
