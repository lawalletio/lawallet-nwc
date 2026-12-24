import type {
  CreateSwapRequest,
  SwapProviderId,
  UsdtNetwork
} from '@lawallet-nwc/shared'
import type { Prisma, Swap } from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { createHash } from 'node:crypto'
import {
  extractAmountSats,
  extractExpiry,
  extractPaymentHash
} from '@/lib/invoice-utils'
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError
} from '@/types/server/errors'
import { getIntegrationConfig } from './server'
import { bullBitcoinProvider } from './bullbitcoin'
import { quoteUsdt, wapuProvider } from './wapu'
import {
  isUsdtNetwork,
  mergeUsdtWatch,
  usdtPayinDto,
  watchUsdtDeposit,
  type UsdtWatch
} from './usdt-chain'
import { lookupAlias } from './alias'
import {
  PAYIN_ON_ITS_WAY,
  TRANSFER_UNCONFIRMED,
  closedUnchecked,
  isPaidButClosed,
  type SwapNetwork,
  type SwapProvider
} from './swap-provider'

const log = createLogger({ module: 'integrations:swaps' })

export const SWAP_PROVIDERS: SwapProviderId[] = ['bullbitcoin', 'wapu']

/** Invoice vs order amount slack, for BTC→sat rounding (Bull Bitcoin). */
const MAX_ORDER_DRIFT_SATS = 1

/** Don't hit the provider more than once per this window per swap. */
const STATUS_REFRESH_MS = 10_000

/** The sooner of two deadlines; null when neither is known. */
function earliest(a?: Date | null, b?: Date | null): Date | null {
  if (!a || !b) return a ?? b ?? null
  return a < b ? a : b
}

/** Tells the owner's open tabs (list + detail) to refetch. */
function emitSwapsUpdated(userId: string) {
  eventBus.emit({ type: 'swaps:updated', timestamp: Date.now(), userId })
}

/** Fiat-transfer ids already matched to a Wapu swap (recent ones). */
async function takenWapuIds(): Promise<ReadonlySet<string>> {
  const rows = await prisma.swap.findMany({
    where: {
      provider: 'wapu',
      createdAt: { gte: new Date(Date.now() - 7 * 24 * 3600_000) }
    },
    select: { externalId: true }
  })
  return new Set(rows.map(r => r.externalId))
}

/** The provider client, or null when the integration is off/unconfigured. */
export async function getSwapProvider(
  id: SwapProviderId
): Promise<SwapProvider | null> {
  const cfg = await getIntegrationConfig(id)
  if (!cfg.enabled || !cfg.configured) return null
  return id === 'bullbitcoin'
    ? bullBitcoinProvider(cfg.values.bullbitcoin_api_key)
    : wapuProvider(cfg.values.wapu_api_key, takenWapuIds)
}

export interface SwapQuote {
  provider: SwapProviderId
  sats: number | null
  arsPerBtc: number | null
  minArs: number | null
  error?: string
}

/** One quote per available provider; a failing provider reports `error`. */
export async function quoteSwaps(amountArs: number): Promise<SwapQuote[]> {
  const providers = await Promise.all(
    SWAP_PROVIDERS.map(async id => [id, await getSwapProvider(id)] as const)
  )
  return Promise.all(
    providers
      .filter(([, p]) => p)
      .map(async ([provider, p]) => {
        try {
          return { provider, ...(await p!.quote(amountArs)) }
        } catch (e) {
          return {
            provider,
            sats: null,
            arsPerBtc: null,
            minArs: null,
            error: (e as Error).message
          }
        }
      })
  )
}

/**
 * Bull Bitcoin pays only to a 22-digit CBU/CVU, so an alias is resolved
 * through the alias integration first (which also supplies the holder name).
 */
async function resolveDestination(
  input: CreateSwapRequest
): Promise<{ destination: string; holderName?: string }> {
  if (input.provider !== 'bullbitcoin' || /^\d{22}$/.test(input.destination)) {
    return { destination: input.destination, holderName: input.holderName }
  }
  const alias = await getIntegrationConfig('alias')
  if (!alias.enabled || !alias.configured) {
    return { destination: input.destination, holderName: input.holderName }
  }
  const found = await lookupAlias(alias.values.alias_api_url, input.destination)
  return {
    destination: found.cvu || input.destination,
    holderName: input.holderName ?? found.owners[0]?.name
  }
}

/** Which provider takes each non-Lightning pay-in. */
const PAYIN_PROVIDER: Partial<Record<SwapNetwork, SwapProviderId>> = {
  bitcoin: 'bullbitcoin',
  ethereum: 'wapu',
  polygon: 'wapu',
  arbitrum: 'wapu'
}

/**
 * Fee-included USDT Wapu would take to wire `amountArs` from a deposit on
 * `network`, or null when Wapu is off.
 */
export async function quoteUsdtSwap(amountArs: number) {
  const cfg = await getIntegrationConfig('wapu')
  if (!cfg.enabled || !cfg.configured) return null
  return quoteUsdt(cfg.values.wapu_api_key, amountArs)
}

export async function createSwap(
  userId: string,
  input: CreateSwapRequest & { network?: SwapNetwork; payjoin?: boolean }
): Promise<Swap> {
  const network = input.network ?? 'lightning'
  if (network !== 'lightning' && PAYIN_PROVIDER[network] !== input.provider) {
    throw new ValidationError(`This provider has no ${network} pay-in`)
  }
  const provider = await getSwapProvider(input.provider)
  if (!provider) throw new NotFoundError('Swap provider is not available')

  const { destination, holderName } = await resolveDestination(input)
  const order = await provider.createSell({
    amountArs: input.amountArs,
    destination,
    holderName,
    network,
    payjoin: input.payjoin
  })

  if (network !== 'lightning') {
    if (!order.payinAddress || !(order.amountSats || order.amountUsdt)) {
      throw new ServiceUnavailableError(
        'Provider returned no deposit address for the order'
      )
    }
    const swap = await prisma.swap.create({
      data: {
        userId,
        provider: input.provider,
        network,
        externalId: order.externalId,
        destination,
        holderName: holderName ?? null,
        amountArs: input.amountArs,
        amountSats: order.amountSats,
        amountUsdt: order.amountUsdt ?? null,
        payinAddress: order.payinAddress,
        bip21: order.bip21 ?? null,
        providerStatus: order.providerStatus,
        expiresAt: order.expiresAt
      }
    })
    emitSwapsUpdated(userId)
    return swap
  }

  const invoiceSats = order.bolt11 && extractAmountSats(order.bolt11)
  if (!order.bolt11 || !invoiceSats) {
    throw new ServiceUnavailableError('Provider returned an invalid invoice')
  }
  // Guard against the order's frozen price, not the (unlocked) preview.
  if (
    !order.amountSats ||
    Math.abs(invoiceSats - order.amountSats) > MAX_ORDER_DRIFT_SATS
  ) {
    log.warn(
      { provider: input.provider, invoiceSats, orderSats: order.amountSats },
      'swap invoice amount does not match the order'
    )
    throw new ServiceUnavailableError(
      'The provider invoice does not match the order — please try again'
    )
  }

  const swap = await prisma.swap.create({
    data: {
      userId,
      provider: input.provider,
      externalId: order.externalId,
      destination,
      holderName: holderName ?? null,
      amountArs: input.amountArs,
      amountSats: invoiceSats,
      bolt11: order.bolt11,
      providerStatus: order.providerStatus,
      expiresAt: earliest(order.expiresAt, extractExpiry(order.bolt11))
    }
  })
  emitSwapsUpdated(userId)
  return swap
}

/** Whether the deposit of an order is looked for on chain. */
const watchesChain = (swap: Swap) =>
  isUsdtNetwork(swap.network) && !!swap.payinAddress && !swap.paidAt

/**
 * The next chain-watch state of an unpaid USDT order, undefined when there is
 * nothing to watch. Throws when the chain cannot be read.
 */
async function scanPayin(swap: Swap): Promise<UsdtWatch | undefined> {
  if (!watchesChain(swap)) return undefined
  return watchUsdtDeposit(
    swap.network as UsdtNetwork,
    swap.payinAddress!,
    swap.createdAt.getTime(),
    swap.payinWatch as UsdtWatch | null
  )
}

type ProviderStatus = Awaited<ReturnType<SwapProvider['status']>>

const askProvider = (provider: SwapProvider, swap: Swap) =>
  provider.status({
    externalId: swap.externalId,
    network: swap.network as SwapNetwork,
    amountArs: Number(swap.amountArs),
    createdAt: swap.createdAt
  })

/**
 * What we know about the payment of an order. Only `none` lets anyone (the
 * provider, the timer or the user) close it as unpaid.
 *
 * - `seen`: recorded, or on its way: a transfer on chain, or a pay-in the
 *   provider has not settled yet. The stored status counts too: `next` may be
 *   older than the last answer saved.
 * - `unknown`: a USDT order, unless `scan` reached the latest block.
 */
function payinState(
  row: Swap,
  watch: UsdtWatch | null,
  scan?: UsdtWatch,
  next?: ProviderStatus
): 'seen' | 'unknown' | 'none' {
  if (
    row.paidAt ||
    watch?.txs.length ||
    next?.paid ||
    next?.payinStarted ||
    row.providerStatus?.endsWith(PAYIN_ON_ITS_WAY)
  ) {
    return 'seen'
  }
  return watchesChain(row) && !scan?.caughtUp ? 'unknown' : 'none'
}

/**
 * Writes to an order that is still PENDING; one that is not comes back as it
 * is. Asking the provider and the chain takes seconds, and a payment proof, a
 * cancel or a newer scan can land meanwhile. So the row is locked, and
 * `decide` gets the order and its payment as they are now.
 */
async function updatePending(
  swap: Swap,
  scan: UsdtWatch | undefined,
  next: ProviderStatus | undefined,
  decide: (
    row: Swap,
    payin: ReturnType<typeof payinState>
  ) => Prisma.SwapUpdateInput
) {
  const change = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Swap" WHERE "id" = ${swap.id} FOR UPDATE`
    const before = await tx.swap.findUniqueOrThrow({ where: { id: swap.id } })
    const stored = before.payinWatch as UsdtWatch | null
    const watch = mergeUsdtWatch(stored, scan)
    const payin = payinState(before, watch, scan, next)
    if (before.status !== 'PENDING') return { before, after: before, payin }
    const after = await tx.swap.update({
      where: { id: swap.id },
      data: {
        ...(scan && { payinWatch: watch as unknown as Prisma.InputJsonValue }),
        ...decide(before, payin)
      }
    })
    return { before, after, payin }
  })
  if (visible(change.before) !== visible(change.after)) {
    emitSwapsUpdated(swap.userId)
  }
  return change
}

/** What the owner sees of an order; a change of it is worth an event. */
function visible(swap: Swap): string {
  const watch = swap.payinWatch as UsdtWatch | null
  return JSON.stringify([
    swap.status,
    swap.providerStatus,
    swap.receiptUrl,
    swap.paidAt,
    swap.expiresAt,
    watch?.txs.length ?? 0,
    watch?.confirmations ?? 0
  ])
}

function flagForReview(swap: Swap, message: string) {
  logActivity.fireAndForget({
    category: 'USER',
    level: 'WARN',
    event: ActivityEvent.USER_SWAP_NEEDS_REVIEW,
    message,
    userId: swap.userId,
    metadata: {
      swapId: swap.id,
      provider: swap.provider,
      externalId: swap.externalId,
      providerStatus: swap.providerStatus
    }
  })
}

/**
 * Persists what the provider (and the chain) said about a pending order, and
 * cancels it if asked to and nothing speaks against it.
 */
async function applyStatus(
  swap: Swap,
  next: ProviderStatus,
  scan: UsdtWatch | undefined,
  cancel = false
) {
  const write = (next: ProviderStatus) =>
    updatePending(swap, scan, next, (row, payin) => {
      const expiresAt = earliest(row.expiresAt, next.expiresAt)
      // An unpaid order whose invoice lapsed can no longer be paid. The
      // provider still says "pending" (it never saw a payment), so expire it.
      // On-chain (BTC or USDT) is left to the provider: a transaction
      // broadcast before the deadline can still be confirming after it.
      const lapsed =
        row.network === 'lightning' &&
        next.status === 'PENDING' &&
        !!expiresAt &&
        expiresAt.getTime() < Date.now()
      const expired = payin === 'none' && (lapsed || next.status === 'EXPIRED')
      const canceled =
        cancel && payin === 'none' && !expired && next.status === 'PENDING'
      const status = expired
        ? 'EXPIRED'
        : canceled
          ? 'CANCELED'
          : next.status === 'EXPIRED'
            ? 'PENDING'
            : next.status
      // Kept once seen, whatever the provider says next: see `payinState`.
      const onItsWay =
        status === 'PENDING' &&
        !next.paid &&
        (next.payinStarted || row.providerStatus?.endsWith(PAYIN_ON_ITS_WAY))
      return {
        status,
        providerStatus: canceled
          ? 'Canceled by user'
          : onItsWay
            ? `${next.providerStatus} ${PAYIN_ON_ITS_WAY}`
            : next.providerStatus,
        externalId: next.externalId,
        receiptUrl: next.receiptUrl ?? undefined,
        expiresAt,
        ...(next.paid && !row.paidAt && { paidAt: new Date() })
      }
    })
  const change = await write(next).catch(e => {
    if ((e as { code?: string } | null)?.code !== 'P2002') throw e
    // The transfer is recorded on another order. This one was paid too, since
    // the provider names a transfer for it: it stays open for someone to look.
    log.warn(
      { swapId: swap.id, provider: swap.provider },
      'swap transfer taken'
    )
    return write({
      status: 'PENDING',
      providerStatus: TRANSFER_UNCONFIRMED,
      paid: true
    })
  })
  // Once, when it becomes so. The order is polled for RECONCILE_WINDOW_MS.
  const needsReview = (row: Swap) => isPaidButClosed(toSwapDto(row))
  if (needsReview(change.after) && !needsReview(change.before)) {
    flagForReview(
      change.after,
      `Cash-out with a payment, but its status at ${swap.provider} is "${change.after.providerStatus}"`
    )
  }
  return change
}

/**
 * Polls the provider for a pending swap and persists the result. Throttled
 * per swap; provider outages leave the row untouched. Unpaid USDT orders
 * also scan the chain for the deposit, so the user sees it land before
 * Wapu confirms it.
 */
export async function refreshSwap(swap: Swap): Promise<Swap> {
  if (swap.status !== 'PENDING') return swap
  if (Date.now() - swap.updatedAt.getTime() < STATUS_REFRESH_MS) return swap
  const scan = await scanPayin(swap).catch((e: Error) => {
    log.warn(
      { swapId: swap.id, network: swap.network, err: e.message },
      'usdt deposit watch failed'
    )
    return undefined
  })
  const provider = await getSwapProvider(swap.provider as SwapProviderId)
  if (!provider) return expireIfAbandoned(swap, 'disabled', scan)
  let next: ProviderStatus
  try {
    next = await askProvider(provider, swap)
  } catch (e) {
    log.warn(
      { swapId: swap.id, provider: swap.provider, err: (e as Error).message },
      'swap status refresh failed'
    )
    return expireIfAbandoned(swap, 'unreachable', scan)
  }
  return (await applyStatus(swap, next, scan)).after
}

/**
 * Past this, an unpaid order whose invoice expired is expired locally even
 * when the provider can't confirm it: an expired BOLT11 can't be paid, and a
 * payment made before expiry would have reached us (`/paid`) or the provider
 * long before. A late valid preimage still reopens it (markSwapPaid). Nobody
 * checked such an order, so its status says so and the operator is told.
 *
 * On-chain waits much longer: a transaction broadcast before the deadline
 * can sit unconfirmed for days. 14 days is Bitcoin Core's default mempool
 * expiry; past it the order still has to leave the reconcile batch, or
 * stuck rows would starve it.
 */
const ABANDON_AFTER_MS = 24 * 3600_000
const ONCHAIN_ABANDON_AFTER_MS = 14 * 24 * 3600_000

async function expireIfAbandoned(
  swap: Swap,
  reason: 'disabled' | 'unreachable',
  scan: UsdtWatch | undefined
): Promise<Swap> {
  const abandoned =
    !swap.paidAt &&
    !!swap.expiresAt &&
    Date.now() - swap.expiresAt.getTime() >
      (swap.network === 'bitcoin' ? ONCHAIN_ABANDON_AFTER_MS : ABANDON_AFTER_MS)
  if (!abandoned && !scan && reason === 'disabled') return swap
  const { before, after } = await updatePending(
    swap,
    scan,
    undefined,
    (row, payin) =>
      abandoned && payin === 'none'
        ? { status: 'EXPIRED', providerStatus: closedUnchecked(reason) }
        : // Touches updatedAt, so a dead provider isn't hammered on every poll.
          { providerStatus: row.providerStatus }
  )
  if (before.status === 'PENDING' && after.status === 'EXPIRED') {
    flagForReview(
      after,
      `Cash-out closed without knowing whether it was paid: ${swap.provider} is ${reason}`
    )
  }
  return after
}

/** The states a valid preimage reopens: we closed the order as unpaid. */
const CLOSED_UNPAID = ['EXPIRED', 'CANCELED'] as const
const isClosedUnpaid = (swap: Swap) =>
  (CLOSED_UNPAID as readonly string[]).includes(swap.status)

/**
 * Records that the user paid the order's invoice. The preimage is the proof:
 * its sha256 must be the invoice's payment hash. Idempotent.
 */
export async function markSwapPaid(
  swap: Swap,
  preimage: string
): Promise<Swap> {
  if (swap.paidAt && !isClosedUnpaid(swap)) return swap
  if (!swap.bolt11) {
    throw new ValidationError('This order is paid on-chain, not by invoice')
  }
  const hash = createHash('sha256')
    .update(Buffer.from(preimage, 'hex'))
    .digest('hex')
  // nosemgrep: node_timing_attack -- payment hash is public, no secret is compared
  if (hash !== extractPaymentHash(swap.bolt11)) {
    throw new ValidationError('Preimage does not match the order invoice')
  }
  // A valid preimage beats an expiry/cancel on our side: the invoice was
  // paid, and the provider will wire the pesos. In this order: once `paidAt`
  // is set no cancel or expiry can win, so the reopen sees the last of them.
  await prisma.$transaction([
    prisma.swap.updateMany({
      where: { id: swap.id, paidAt: null },
      data: { paidAt: new Date() }
    }),
    prisma.swap.updateMany({
      where: { id: swap.id, status: { in: [...CLOSED_UNPAID] } },
      // The old provider status described the order as closed.
      data: { status: 'PENDING', providerStatus: null }
    })
  ])
  emitSwapsUpdated(swap.userId)
  return prisma.swap.findUniqueOrThrow({ where: { id: swap.id } })
}

const CANCEL_TOO_LATE =
  'This order can no longer be canceled. Reload it to see its current status.'
const CANCEL_UNCHECKED =
  'We could not check whether this order was paid, so it stays open. Try again in a few minutes. If you already paid it, wait for its status to update.'

/**
 * The user drops an unpaid order. Neither provider exposes a cancel call, so
 * this is ours only, and a canceled order is not followed any more. So it is
 * refused unless the provider, and the chain for a USDT order, answer now that
 * no payment is on its way. A later valid preimage still revives the order.
 */
export async function cancelSwap(swap: Swap): Promise<Swap> {
  if (swap.status === 'CANCELED') return swap
  if (swap.status !== 'PENDING' || swap.paidAt) {
    throw new ConflictError(CANCEL_TOO_LATE)
  }
  let next: ProviderStatus
  let scan: UsdtWatch | undefined
  try {
    const provider = await getSwapProvider(swap.provider as SwapProviderId)
    if (!provider) throw new Error('provider disabled')
    scan = await scanPayin(swap)
    next = await askProvider(provider, swap)
  } catch (e) {
    log.warn(
      { swapId: swap.id, provider: swap.provider, err: (e as Error).message },
      'swap cancel refused: payment state unknown'
    )
    throw new ServiceUnavailableError(CANCEL_UNCHECKED)
  }
  const { after, payin } = await applyStatus(swap, next, scan, true)
  if (after.status === 'CANCELED') return after
  if (after.status !== 'PENDING' || after.paidAt) {
    throw new ConflictError(CANCEL_TOO_LATE)
  }
  // The chain was read, but not up to its latest block yet.
  if (payin === 'unknown') throw new ServiceUnavailableError(CANCEL_UNCHECKED)
  throw new ConflictError(
    'A payment for this order is on its way, so it cannot be canceled. Wait for the provider to confirm it.'
  )
}

/** How far back the reconcile tick still looks at pending swaps. */
const RECONCILE_WINDOW_MS = 3 * 24 * 3600_000
const RECONCILE_BATCH = 25

/**
 * Refreshes pending swaps from their providers so status moves (and SSE
 * fires) without anyone watching: the remote check records payment, delivery
 * and failure, and flips an unpaid order past its deadline to EXPIRED. Runs
 * on the swap cron (in-process on long-running servers, the listener's tick
 * on serverless). Every PENDING swap in the window is followed — an overdue
 * unpaid one gets its final check here rather than staying PENDING.
 *
 * ponytail: sequential, one provider call per swap (Wapu lists all its
 * transactions each time); batch the Wapu lookups if volume grows.
 */
function followedSwapsWhere(now: number) {
  return {
    status: 'PENDING' as const,
    OR: [
      { createdAt: { gte: new Date(now - RECONCILE_WINDOW_MS) } },
      // Overdue unpaid orders of any age still need their final check.
      { paidAt: null, expiresAt: { lt: new Date(now) } }
    ]
  }
}

/** How many swaps the reconcile tick is still following. */
export function countFollowedSwaps(): Promise<number> {
  return prisma.swap.count({ where: followedSwapsWhere(Date.now()) })
}

export async function reconcilePendingSwaps(): Promise<number> {
  const pending = await prisma.swap.findMany({
    where: followedSwapsWhere(Date.now()),
    orderBy: { updatedAt: 'asc' },
    take: RECONCILE_BATCH
  })
  let changed = 0
  for (const swap of pending) {
    try {
      const next = await refreshSwap(swap)
      if (next.status !== swap.status) changed++
    } catch (e) {
      // One order that cannot be saved must not stop the ones after it.
      log.error({ swapId: swap.id, err: e }, 'swap refresh failed')
    }
  }
  return changed
}

/** One page of the caller's swaps, newest first. */
export async function listSwapsPage(
  userId: string,
  page: number,
  pageSize: number
) {
  const [items, total] = await Promise.all([
    prisma.swap.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize
    }),
    prisma.swap.count({ where: { userId } })
  ])
  return { items: items.map(toSwapDto), total, page, pageSize }
}

export function toSwapDto(swap: Swap) {
  return {
    id: swap.id,
    provider: swap.provider,
    /** Provider order id (Wapu: the matched bank transfer once found). */
    externalId: swap.externalId,
    destination: swap.destination,
    holderName: swap.holderName,
    amountArs: Number(swap.amountArs),
    amountSats: swap.amountSats,
    amountUsdt: swap.amountUsdt == null ? null : Number(swap.amountUsdt),
    network: swap.network as SwapNetwork,
    bolt11: swap.bolt11,
    paymentHash: (swap.bolt11 && extractPaymentHash(swap.bolt11)) ?? null,
    payinAddress: swap.payinAddress,
    bip21: swap.bip21,
    /** USDT orders: the deposit seen on chain, before Wapu confirms it. */
    payinTx: isUsdtNetwork(swap.network)
      ? usdtPayinDto(swap.network, swap.payinWatch as UsdtWatch | null)
      : null,
    status: swap.status,
    providerStatus: swap.providerStatus,
    receiptUrl: swap.receiptUrl,
    expiresAt: swap.expiresAt?.toISOString() ?? null,
    paidAt: swap.paidAt?.toISOString() ?? null,
    createdAt: swap.createdAt.toISOString(),
    updatedAt: swap.updatedAt.toISOString()
  }
}
