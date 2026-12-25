import { createHash, randomUUID } from 'node:crypto'
import type {
  Prisma,
  ProxyForwardAttempt,
  ProxyPayment
} from '@/lib/generated/prisma'
import type { Event } from 'nostr-tools'
import { eventBus } from '@/lib/events/event-bus'
import { errorMessage } from '@/lib/error-message'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { getListenerConfig } from '@/lib/listener-config'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import {
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest
} from '@/lib/wallet/drivers/listener-transport'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import {
  claimSubmission,
  isRuledOut,
  isSuperseded,
  journalRejection,
  maySubmitAgain,
  NOT_SUBMITTED,
  paymentErrorCode,
  rejection,
  reviewForward,
  reviewUnknownAttempt,
  storeUnsent
} from '@/lib/wallet/outgoing-payment-lookup'
import {
  getProxySettlementConfig,
  holdProxyWallet,
  type ActiveProxyConfig
} from './config'
import { resolveLocalDestination } from './local-destination'
import {
  FORWARD_HOP_LIMIT_ERROR,
  getForwardDepth,
  isForwardDepthExhausted,
  recordForwardHop
} from './forward-hops'
import {
  CLOCK_SKEW_MS,
  PROXY_BATCH_SIZE,
  PROXY_LEASE_MS,
  PROXY_RETRY_INTERVAL_MS,
  PROXY_UNKNOWN_INVOICE_GRACE_MS
} from './constants'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'
import { fetchDestinationMetadata, requestDestinationInvoice } from './lnurl'
import { isDestinationInvoiceAmountAcceptable } from './money'
import { publishZapReceipt } from './nostr'

type PaymentWithAttempts = ProxyPayment & {
  invoice: {
    id: string
    bolt11: string
    paymentHash: string
    status: 'PENDING' | 'PAID' | 'EXPIRED'
    preimage: string | null
    paidAt: Date | null
    expiresAt: Date
  }
  attempts: ProxyForwardAttempt[]
}

export interface ReconcileProxyResult {
  claimed: number
  completed: number
  failed: number
}

export async function reconcileProxyPayments(
  options: {
    ids?: string[]
    limit?: number
    /** Deterministic worker identity for tests; production always generates it. */
    workerId?: string
  } = {}
): Promise<ReconcileProxyResult> {
  await prisma.proxyInvoiceIntent
    .deleteMany({ where: { expiresAt: { lte: new Date() } } })
    .catch(() => {})
  const workerId = options.workerId ?? randomUUID()
  const ids = await claimDuePayments(
    workerId,
    options.ids,
    Math.min(PROXY_BATCH_SIZE, Math.max(1, options.limit ?? PROXY_BATCH_SIZE))
  )
  if (ids.length > 0) emitProxyActivityUpdated()
  const outcomes = await Promise.all(
    ids.map(async id => {
      try {
        const outcome = (await reconcileOne(id, workerId))
          ? 'completed'
          : 'pending'
        emitProxyActivityUpdated()
        return outcome
      } catch (err) {
        const message = errorMessage(err)
        logger.error({ err, proxyPaymentId: id }, 'proxy.reconcile_failed')
        reportError(err, 'proxy-reconcile')
        await releaseWithError(id, workerId, message)
        emitProxyActivityUpdated()
        return 'failed'
      }
    })
  )
  let completed = 0
  let failed = 0
  for (const outcome of outcomes) {
    if (outcome === 'completed') completed++
    if (outcome === 'failed') failed++
  }
  await prisma.proxyServiceConfig
    .updateMany({
      where: { id: 'default' },
      data: { lastCronAt: new Date() }
    })
    .catch(() => {})
  return { claimed: ids.length, completed, failed }
}

async function claimDuePayments(
  workerId: string,
  requestedIds: string[] | undefined,
  limit: number
): Promise<string[]> {
  const normalizedIds = [
    ...new Set(
      (requestedIds ?? []).filter(id => typeof id === 'string' && id.length > 0)
    )
  ].slice(0, PROXY_BATCH_SIZE)
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    WITH candidates AS (
      SELECT p."id"
      FROM "ProxyPayment" p
      WHERE p."status" IN (
        'PENDING_INBOUND'::"ProxyPaymentStatus",
        'READY_TO_FORWARD'::"ProxyPaymentStatus",
        'FORWARDING'::"ProxyPaymentStatus",
        'RECEIPT_PENDING'::"ProxyPaymentStatus",
        'BLOCKED'::"ProxyPaymentStatus"
      )
        AND p."nextRetryAt" <= CURRENT_TIMESTAMP + (${CLOCK_SKEW_MS} * INTERVAL '1 millisecond')
        AND (p."leaseExpiresAt" IS NULL OR p."leaseExpiresAt" < CURRENT_TIMESTAMP)
        AND (
          cardinality(${normalizedIds}::text[]) = 0
          OR p."id" = ANY(${normalizedIds}::text[])
        )
      ORDER BY p."nextRetryAt" ASC, p."createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}
    )
    UPDATE "ProxyPayment" p
       SET "leaseOwner" = ${workerId},
           "leaseExpiresAt" = CURRENT_TIMESTAMP + (${PROXY_LEASE_MS} * INTERVAL '1 millisecond'),
           "status" = CASE
             WHEN p."status" = 'READY_TO_FORWARD'::"ProxyPaymentStatus"
               THEN 'FORWARDING'::"ProxyPaymentStatus"
             ELSE p."status"
           END,
           "updatedAt" = CURRENT_TIMESTAMP
      FROM candidates
     WHERE p."id" = candidates."id"
    RETURNING p."id"
  `
  return rows.map(row => row.id)
}

async function reconcileOne(id: string, workerId: string): Promise<boolean> {
  const config = await getProxySettlementConfig()
  if (!config) throw new Error('LUD-16 proxy is disabled or unconfigured')
  const payment = await prisma.proxyPayment.findUnique({
    where: { id },
    include: {
      invoice: {
        select: {
          id: true,
          bolt11: true,
          paymentHash: true,
          status: true,
          preimage: true,
          paidAt: true,
          expiresAt: true
        }
      },
      attempts: { orderBy: { attemptNo: 'desc' }, take: 1 }
    }
  })
  if (!payment || payment.leaseOwner !== workerId) return false
  const current = payment as PaymentWithAttempts

  // BLOCKED can describe an error in any stage. Always prove inbound
  // settlement from the source Invoice snapshot before touching LNURL.
  if (current.invoice.status !== 'PAID' || !current.sourcePaidAt) {
    const sourceReady = await reconcileSourceInvoice(current, config)
    if (!sourceReady) {
      await releaseForRetry(current.id, workerId, 'PENDING_INBOUND')
      return false
    }
    current.status = 'FORWARDING'
  }

  const latest = current.attempts[0] ?? null
  const succeeded =
    latest?.status === 'SUCCEEDED'
      ? latest
      : await prisma.proxyForwardAttempt.findFirst({
          where: { proxyPaymentId: current.id, status: 'SUCCEEDED' },
          orderBy: { resolvedAt: 'asc' }
        })
  if (succeeded) {
    return finishForwarding(
      current,
      succeeded,
      workerId,
      config.receiptPrivateKey
    )
  }

  let previous: ProxyForwardAttempt | null = latest
  if (latest && ['PENDING', 'UNKNOWN'].includes(latest.status)) {
    const resolution = await reconcileExistingAttempt(
      current,
      latest,
      config.row.walletId,
      config.connectionString,
      workerId
    )
    if (resolution === 'SUCCEEDED') {
      const settled = await prisma.proxyForwardAttempt.findUnique({
        where: { id: latest.id }
      })
      if (!settled) throw new Error('Settled proxy attempt disappeared')
      return finishForwarding(
        current,
        settled,
        workerId,
        config.receiptPrivateKey
      )
    }
    if (resolution === 'WAIT') {
      await releaseForRetry(current.id, workerId, 'FORWARDING')
      return false
    }
    previous = await prisma.proxyForwardAttempt.findUnique({
      where: { id: latest.id }
    })
    // The settlement webhook can land while the journal is being read: the
    // attempt it settled is finished, never retried.
    if (previous?.status === 'SUCCEEDED') {
      return finishForwarding(
        current,
        previous,
        workerId,
        config.receiptPrivateKey
      )
    }
  }

  // A wallet can report a failure for a payment whose HTLC settled, or is
  // still in flight. Paying again, whether the same invoice, a fresh one or a
  // new destination's, could send the money twice, so every attempt made so far
  // is ruled out first: before the expiry below writes the last one off, since
  // an HTLC can outlive its invoice.
  if (previous) {
    const review = await reviewAttempts(
      current,
      previous,
      config.connectionString
    )
    if (review.outcome === 'SETTLED') {
      return finishForwarding(
        current,
        review.settled,
        workerId,
        config.receiptPrivateKey
      )
    }
    if (review.outcome === 'WAIT') {
      await releaseForRetry(current.id, workerId, 'FORWARDING')
      return false
    }
    previous = review.latest
  }

  // A rejected attempt can normally reuse the same still-valid BOLT11. When
  // the owner deliberately changes the destination, the recovery endpoint
  // marks that attempt as superseded so no retry can pay the old recipient.
  let reusable = previous && !isSuperseded(previous) ? previous : null
  if (reusable && reusable.expiresAt <= new Date()) {
    await prisma.proxyForwardAttempt.updateMany({
      where: {
        proxyPaymentId: current.id,
        paymentHash: reusable.paymentHash,
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: {
        status: 'EXPIRED',
        resolvedAt: new Date(),
        errorCode: 'invoice_expired'
      }
    })
    reusable = null
  }
  // An invoice accepted under an earlier, wider shortfall allowance is not paid
  // under it again. It is kept when an attempt on it is ruled out only because
  // the wallet knows no such payment: the wallet pays one invoice once, and a
  // new one would not have that protection.
  if (
    reusable &&
    !isDestinationInvoiceAmountAcceptable(
      current.destinationAmountMsats,
      reusable.amountMsats
    )
  ) {
    const onInvoice = await prisma.proxyForwardAttempt.findMany({
      where: { paymentHash: reusable.paymentHash }
    })
    if (!onInvoice.some(row => row.unpaidProof === 'NO_RECORD')) reusable = null
  }

  let invoice: {
    bolt11: string
    paymentHash: string
    amountMsats: number
    expiresAt: Date
  } | null = null
  if (reusable) {
    invoice = {
      bolt11: reusable.bolt11,
      paymentHash: reusable.paymentHash,
      amountMsats: Number(reusable.amountMsats),
      expiresAt: reusable.expiresAt
    }
  } else {
    // A destination on this instance can forward the money onward, so the same
    // payment could reach us again. Stop before minting another invoice.
    const local = await resolveLocalDestination(current.destination)
    // See the RemoteWallet reconciler: a destination on another service cannot
    // route the payment back here, so it never needs the depth lookup.
    const depth = local ? await getForwardDepth(current.invoice.paymentHash) : 0
    if (local && isForwardDepthExhausted(depth)) {
      throw new Error(FORWARD_HOP_LIMIT_ERROR)
    }
    // This is deliberately the first point at which the destination callback
    // is called: the payer-facing source invoice is already confirmed paid.
    const metadata = await fetchDestinationMetadata(current.destination, {
      blockedHosts: current.blockedHosts
    })
    const amountMsats = Number(current.destinationAmountMsats)
    if (
      amountMsats < metadata.minSendable ||
      amountMsats > metadata.maxSendable
    ) {
      throw new Error('Destination no longer accepts the forwarded amount')
    }
    invoice = await requestDestinationInvoice({
      metadata,
      amountMsats,
      comment: current.comment,
      blockedHosts: current.blockedHosts
    })
    if (local) await recordForwardHop(invoice.paymentHash, depth + 1)
  }

  // A settlement can land at any point above: during the wallet lookup, or
  // while the destination is asked for an invoice. So can the answer another
  // worker got. Last look at what is stored before another payment exists.
  const attempts = await prisma.proxyForwardAttempt.findMany({
    where: { proxyPaymentId: current.id }
  })
  const settledMeanwhile = attempts.find(row => row.status === 'SUCCEEDED')
  if (settledMeanwhile) {
    return finishForwarding(
      current,
      settledMeanwhile,
      workerId,
      config.receiptPrivateKey
    )
  }
  if (!attempts.every(isRuledOut)) {
    await releaseForRetry(current.id, workerId, 'FORWARDING')
    return false
  }

  const attemptNo = (latest?.attemptNo ?? 0) + 1
  const requestId = createHash('sha256')
    .update(
      `${config.row.walletId}|${invoice.paymentHash.toLowerCase()}|${current.id}|${attemptNo}`
    )
    .digest('hex')
  const attempt = await prisma.$transaction(async tx =>
    (await holdsLease(tx, current.id, workerId))
      ? tx.proxyForwardAttempt.create({
          data: {
            proxyPaymentId: current.id,
            attemptNo,
            bolt11: invoice.bolt11,
            paymentHash: invoice.paymentHash,
            amountMsats: BigInt(invoice.amountMsats),
            expiresAt: invoice.expiresAt,
            requestId,
            status: 'PENDING'
          }
        })
      : null
  )
  if (!attempt) return false
  // Publish after the attempt is durable and before waiting on the listener.
  // The Activity tab can now show the in-flight payment immediately, while
  // the listener request remains protected by its idempotent request id.
  emitProxyActivityUpdated()

  const bridge = await getListenerConfig()
  const result =
    (await submitAttempt(bridge, config.row.walletId, attempt, workerId)) ??
    NOT_SUBMITTED
  if (result.ok) {
    await settleAttempt(attempt, result.preimage, result.feesPaidMsats)
    const settled = {
      ...attempt,
      status: 'SUCCEEDED' as const,
      preimage: result.preimage,
      routingFeeMsats: BigInt(result.feesPaidMsats)
    }
    return finishForwarding(
      current,
      settled,
      workerId,
      config.receiptPrivateKey
    )
  }

  if (result.status === 'pending' || result.status === 'unknown') {
    await prisma.proxyForwardAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
      data: {
        status: result.status === 'pending' ? 'PENDING' : 'UNKNOWN',
        errorCode: paymentErrorCode(result) ?? result.status,
        errorMessage: result.error?.message ?? null
      }
    })
    await releaseForRetry(current.id, workerId, 'FORWARDING')
    return false
  }
  // The first submission of this attempt, so `not_started` proves it never
  // left. Its request id is new: no earlier one can have been dispatched.
  const closed = rejection(result, true)
  if (closed.unpaidProof === 'NOT_DISPATCHED') {
    if (!(await storeUnsent(prisma.proxyForwardAttempt, attempt, closed))) {
      // Another worker has taken over and may have sent it.
      await releaseForRetry(current.id, workerId, 'FORWARDING')
      return false
    }
  } else {
    await prisma.proxyForwardAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
      data: closed
    })
  }
  // A rejection that proves nothing by itself is checked right away, while the
  // wallet still tells a failed payment from an expired one. What it cannot
  // rule out is held as unknown before this worker lets go of the payment.
  if (!closed.unpaidProof) {
    const review = await reviewAttempts(
      current,
      { ...attempt, ...closed },
      config.connectionString
    )
    if (review.outcome === 'SETTLED') {
      return finishForwarding(
        current,
        review.settled,
        workerId,
        config.receiptPrivateKey
      )
    }
  }
  await releaseForRetry(current.id, workerId, 'FORWARDING')
  return false
}

/**
 * Whether this worker still holds the payment. Inside a transaction, nobody can
 * take it over until the end.
 */
async function holdsLease(
  db: Prisma.TransactionClient,
  id: string,
  workerId: string
): Promise<boolean> {
  const held = await db.$queryRaw<unknown[]>`
    SELECT "id"
      FROM "ProxyPayment"
     WHERE "id" = ${id}
       AND "leaseOwner" = ${workerId}
       AND "leaseExpiresAt" > clock_timestamp()
       FOR UPDATE
  `
  return held.length > 0
}

/**
 * Every submission of an attempt goes through here. Null when it was not made,
 * because this attempt is over, another one of the payment is not ruled out or
 * this worker no longer holds the payment.
 */
async function submitAttempt(
  bridge: Awaited<ReturnType<typeof getListenerConfig>>,
  walletId: string,
  attempt: ProxyForwardAttempt,
  workerId: string
) {
  const { proxyPaymentId } = attempt
  if (
    !(await claimSubmission(
      prisma.proxyForwardAttempt,
      { proxyPaymentId },
      attempt,
      () => holdsLease(prisma, proxyPaymentId, workerId)
    ))
  ) {
    return null
  }
  return listenerNwcPayment(bridge, {
    requestId: attempt.requestId,
    walletId,
    invoice: attempt.bolt11,
    paymentHash: attempt.paymentHash,
    idempotencyScope: proxyPaymentId,
    attemptNo: attempt.attemptNo,
    waitMs: 8000
  })
}

/** Applies `reviewForward` to a proxied payment, storing a settlement. */
async function reviewAttempts(
  payment: Pick<ProxyPayment, 'id'>,
  latest: ProxyForwardAttempt,
  connectionString: string,
  resending = false
): Promise<
  | { outcome: 'SETTLED'; settled: ProxyForwardAttempt }
  | { outcome: 'RULED_OUT'; latest: ProxyForwardAttempt }
  | { outcome: 'WAIT' }
> {
  const review = await reviewForward(
    prisma.proxyForwardAttempt,
    await getListenerConfig(),
    connectionString,
    { proxyPaymentId: payment.id },
    latest,
    resending
  )
  if (review.outcome === 'RULED_OUT') return review
  if (review.outcome === 'SETTLED') {
    const { attempt, preimage, feesPaidMsats } = review
    logger.warn(
      {
        proxyPaymentId: payment.id,
        proxyForwardAttemptId: attempt.id,
        paymentHash: attempt.paymentHash
      },
      'proxy.rejected_attempt_actually_settled'
    )
    await settleAttempt(attempt, preimage, feesPaidMsats)
    return {
      outcome: 'SETTLED',
      settled: {
        ...attempt,
        preimage,
        routingFeeMsats: BigInt(feesPaidMsats)
      }
    }
  }
  const { lookup, paymentHash } = review
  const log = { proxyPaymentId: payment.id, paymentHash }
  if (lookup.outcome === 'UNCHECKED') {
    logger.warn(
      { ...log, err: lookup.error },
      'proxy.rejected_attempt_lookup_failed'
    )
  } else if (lookup.outcome !== 'IN_FLIGHT' || lookup.state !== 'pending') {
    // Not provably paid, and nothing says it failed.
    logger.warn(
      { ...log, lookup: lookup.outcome },
      'proxy.rejected_attempt_unproven'
    )
  }
  return { outcome: 'WAIT' }
}

interface SourceLookup {
  state?: string
  preimage?: string
  settled_at?: number
  amount?: number
}

async function reconcileSourceInvoice(
  payment: PaymentWithAttempts,
  { row, connectionString }: ActiveProxyConfig
): Promise<boolean> {
  // `PAID` here is a payment proven after it had expired. The wallet configured
  // now may not be the one that received it, so it is asked like any other.
  const alreadyPaid = payment.invoice.status === 'PAID'
  const bridge = await getListenerConfig()
  const tx = await listenerNwcRequest<SourceLookup>(bridge, {
    connectionString,
    method: 'lookup_invoice',
    params: { payment_hash: payment.invoice.paymentHash }
  }).catch(async (error: unknown): Promise<SourceLookup | null> => {
    // Already found unpaid, and asked about again by an administrator. Left
    // open it would hold the proxy credential in place, which may be the very
    // thing to replace.
    if (payment.invoice.status === 'EXPIRED') {
      await expirePayment(
        payment,
        `The proxy wallet could not be asked again: ${errorMessage(error)}`
      )
      return null
    }
    if (!(error instanceof DriverRemoteError) || error.code !== 'NOT_FOUND') {
      throw error
    }
    if (alreadyPaid) return { state: 'unknown' }
    // The wallet dropped the invoice, or is not the one that issued it. It may
    // have been paid, so that is not the end of it until a day has passed.
    if (
      payment.invoice.expiresAt.getTime() + PROXY_UNKNOWN_INVOICE_GRACE_MS >
      Date.now()
    ) {
      throw error
    }
    const lastError =
      'The proxy wallet does not know this invoice, so whether the payer paid could not be checked'
    await expirePayment(payment, lastError)
    logActivity.fireAndForget({
      category: 'INVOICE',
      event: ActivityEvent.INVOICE_EXPIRED,
      level: 'WARN',
      message: `Proxy payment for ${payment.username} expired unchecked`,
      metadata: {
        proxyPaymentId: payment.id,
        paymentHash: payment.invoice.paymentHash,
        reason: lastError
      }
    })
    return null
  })
  if (!tx) return false
  if (tx.state !== 'settled') {
    if (alreadyPaid) {
      throw new Error(
        'The payer paid, but the proxy wallet configured now does not confirm that it received the payment'
      )
    }
    // Always ask NWC first: a source invoice may have settled before expiry
    // while its live webhook was missed or delayed until after the timestamp.
    if (payment.invoice.expiresAt <= new Date()) {
      await expirePayment(payment, 'Payer invoice expired before settlement')
    }
    return false
  }
  if (
    tx.amount !== undefined &&
    (!Number.isSafeInteger(tx.amount) ||
      BigInt(tx.amount) !== payment.grossAmountMsats)
  ) {
    throw new Error('Proxy source settlement amount does not match invoice')
  }
  if (
    tx.preimage &&
    !preimageMatchesPaymentHash(tx.preimage, payment.invoice.paymentHash)
  ) {
    throw new Error('Proxy source preimage does not match payment hash')
  }
  const preimage = tx.preimage ?? payment.invoice.preimage
  const paidAt =
    payment.invoice.paidAt ??
    new Date(tx.settled_at ? tx.settled_at * 1000 : Date.now())
  // The payer paid, whatever happens next. The payment goes on only from the
  // wallet that says so: if another one was configured meanwhile, that one is
  // asked in the next pass.
  const confirmed = await prisma.$transaction(async db => {
    const held = await holdProxyWallet(db, row)
    await db.invoice.update({
      where: { id: payment.invoice.id },
      data: {
        status: 'PAID',
        ...(tx.preimage ? { preimage: tx.preimage } : {}),
        paidAt
      }
    })
    if (held) {
      await db.proxyPayment.update({
        where: { id: payment.id },
        data: {
          status: 'FORWARDING',
          sourcePaidAt: paidAt,
          sourcePreimage: preimage
        }
      })
    }
    return held
  })
  if (!confirmed) return false
  payment.invoice.status = 'PAID'
  payment.invoice.paidAt = paidAt
  payment.invoice.preimage = preimage
  payment.sourcePaidAt = paidAt
  payment.sourcePreimage = preimage
  return true
}

/** Close a payment whose payer never paid, unless a settlement lands first. */
async function expirePayment(
  payment: PaymentWithAttempts,
  lastError: string
): Promise<void> {
  await prisma.$transaction(async tx => {
    // Also locks the invoice, which a settlement writes first.
    const unpaid = await tx.invoice.updateMany({
      where: {
        id: payment.invoice.id,
        status: { in: ['PENDING', 'EXPIRED'] }
      },
      data: { status: 'EXPIRED' }
    })
    if (unpaid.count === 0) return
    await tx.proxyPayment.updateMany({
      where: {
        id: payment.id,
        status: { in: ['PENDING_INBOUND', 'BLOCKED'] },
        sourcePaidAt: null
      },
      data: {
        status: 'EXPIRED',
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: lastError.slice(0, 2000)
      }
    })
  })
}

async function reconcileExistingAttempt(
  payment: Pick<ProxyPayment, 'id'>,
  attempt: ProxyForwardAttempt,
  walletId: string,
  connectionString: string,
  workerId: string
): Promise<'SUCCEEDED' | 'RETRY' | 'WAIT'> {
  const bridge = await getListenerConfig()
  const journal = await getListenerNwcPayment(bridge, attempt.requestId)
  if (journal?.ok) {
    await settleAttempt(attempt, journal.preimage, journal.feesPaidMsats)
    return 'SUCCEEDED'
  }
  if (journal && !journal.ok) {
    if (journal.status === 'pending' || journal.status === 'unknown') {
      await prisma.proxyForwardAttempt.updateMany({
        where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
        data: {
          status: journal.status === 'pending' ? 'PENDING' : 'UNKNOWN',
          errorCode: paymentErrorCode(journal) ?? journal.status,
          errorMessage: journal.error?.message ?? null
        }
      })
      // `pending` is a payment the listener is still waiting on.
      return journal.status === 'pending' && attempt.expiresAt > new Date()
        ? 'WAIT'
        : resolveUnknownAttempt(attempt, bridge)
    }
    await prisma.proxyForwardAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
      data: journalRejection(journal, attempt)
    })
    return 'RETRY'
  }

  // Nothing to join: the wallet may have it, and the listener does not say.
  if (!maySubmitAgain(attempt)) return resolveUnknownAttempt(attempt, bridge)

  // An earlier attempt may have settled since this one was made, or be about
  // to: the next pass completes the payment with it.
  const review = await reviewAttempts(payment, attempt, connectionString, true)
  if (review.outcome !== 'RULED_OUT') {
    return 'WAIT'
  }

  // If a worker crashed after persisting the attempt but before POSTing it,
  // submitting the exact same request id safely creates or joins the listener
  // journal. It can never publish a competing payment.
  const submitted = await submitAttempt(bridge, walletId, attempt, workerId)
  if (!submitted) return 'WAIT'
  if (submitted.ok) {
    await settleAttempt(attempt, submitted.preimage, submitted.feesPaidMsats)
    return 'SUCCEEDED'
  }
  if (submitted.status === 'pending' || submitted.status === 'unknown') {
    await prisma.proxyForwardAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
      data: {
        status: submitted.status === 'pending' ? 'PENDING' : 'UNKNOWN',
        errorCode: paymentErrorCode(submitted) ?? submitted.status,
        errorMessage: submitted.error?.message ?? null
      }
    })
    return submitted.status === 'pending' && attempt.expiresAt > new Date()
      ? 'WAIT'
      : resolveUnknownAttempt(attempt, bridge)
  }
  // `not_started` is the listener's word, not the wallet's: it only says this
  // submission was not dispatched, and an earlier one may have been. The
  // outcome is unknown, so the attempt stays as it is until the wallet rules
  // the payment out.
  if (submitted.status === 'not_started') {
    return resolveUnknownAttempt(attempt, bridge)
  }
  // Rejected. The caller asks the wallet once more before anything is paid.
  await prisma.proxyForwardAttempt.updateMany({
    where: { id: attempt.id, status: { in: ['PENDING', 'UNKNOWN'] } },
    data: rejection(submitted, false)
  })
  return 'RETRY'
}

/**
 * An attempt whose outcome is unknown: the journal cannot say, and its invoice
 * has expired or its resubmission was not dispatched. `RETRY` only once the
 * wallet rules the payment out.
 */
async function resolveUnknownAttempt(
  attempt: ProxyForwardAttempt,
  bridge: Awaited<ReturnType<typeof getListenerConfig>>
): Promise<'SUCCEEDED' | 'RETRY' | 'WAIT'> {
  const config = await getProxySettlementConfig()
  if (!config) return 'WAIT'
  const { lookup, ruledOut } = await reviewUnknownAttempt(
    prisma.proxyForwardAttempt,
    bridge,
    config.connectionString,
    { proxyPaymentId: attempt.proxyPaymentId },
    attempt
  )
  if (lookup.outcome === 'SETTLED') {
    await settleAttempt(attempt, lookup.preimage, lookup.feesPaidMsats)
    return 'SUCCEEDED'
  }
  // This attempt is resolved. The caller checks the others of the payment.
  if (ruledOut) return 'RETRY'
  // Expiry alone never permits a fresh invoice.
  if (lookup.outcome === 'NOT_PAID' && lookup.state !== 'failed') return 'WAIT'
  const log = {
    proxyForwardAttemptId: attempt.id,
    paymentHash: attempt.paymentHash
  }
  if (lookup.outcome === 'UNCHECKED') {
    logger.warn(
      { ...log, err: lookup.error },
      'proxy.unknown_attempt_lookup_failed'
    )
  } else if (lookup.outcome !== 'IN_FLIGHT' || lookup.state !== 'pending') {
    logger.warn(
      { ...log, state: lookup.state, err: lookup.error },
      'proxy.unknown_attempt_unproven'
    )
  }
  return 'WAIT'
}

async function settleAttempt(
  attempt: Pick<ProxyForwardAttempt, 'id' | 'paymentHash'>,
  preimage: string,
  feesPaidMsats: number
): Promise<void> {
  if (!preimageMatchesPaymentHash(preimage, attempt.paymentHash)) {
    throw new Error('Destination payment preimage does not match payment hash')
  }
  await prisma.proxyForwardAttempt.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
    },
    data: {
      status: 'SUCCEEDED',
      preimage: preimage.toLowerCase(),
      routingFeeMsats: BigInt(Math.max(0, feesPaidMsats)),
      errorCode: null,
      errorMessage: null,
      resolvedAt: new Date()
    }
  })
}

async function finishForwarding(
  payment: PaymentWithAttempts,
  attempt: Pick<
    ProxyForwardAttempt,
    'preimage' | 'routingFeeMsats' | 'amountMsats' | 'paymentHash'
  >,
  workerId: string,
  receiptPrivateKey: string | null
): Promise<boolean> {
  if (
    payment.invoice.status !== 'PAID' ||
    // Only the ceiling: this attempt is already paid, and one accepted under a
    // wider shortfall allowance must still complete.
    attempt.amountMsats <= BigInt(0) ||
    attempt.amountMsats > payment.destinationAmountMsats ||
    !attempt.preimage ||
    !preimageMatchesPaymentHash(attempt.preimage, attempt.paymentHash)
  ) {
    throw new Error('Proxy completion invariants are not satisfied')
  }
  const forwardedAt = new Date()
  const transitioned = await prisma.proxyPayment.updateMany({
    where: { id: payment.id, leaseOwner: workerId },
    data: {
      status: payment.zapRequest ? 'RECEIPT_PENDING' : 'COMPLETED',
      forwardedAmountMsats: attempt.amountMsats,
      routingFeeMsats: attempt.routingFeeMsats ?? BigInt(0),
      forwardedAt: payment.forwardedAt ?? forwardedAt,
      leaseOwner: payment.zapRequest ? workerId : null,
      leaseExpiresAt: payment.zapRequest
        ? new Date(Date.now() + PROXY_LEASE_MS)
        : null,
      nextRetryAt: new Date(Date.now() + PROXY_RETRY_INTERVAL_MS),
      lastError: null
    }
  })
  if (transitioned.count === 0) return false
  if (!payment.zapRequest) return true
  if (!receiptPrivateKey || !payment.zapRequestJson) {
    throw new Error('Zap receipt signer is not configured')
  }
  const receipt = await publishZapReceipt({
    zapRequest: payment.zapRequest as unknown as Event,
    zapRequestJson: payment.zapRequestJson,
    payerInvoice: payment.invoice.bolt11,
    payerPreimage: payment.sourcePreimage ?? payment.invoice.preimage,
    privateKeyHex: receiptPrivateKey,
    createdAtSeconds: Math.floor(
      (payment.forwardedAt ?? forwardedAt).getTime() / 1000
    )
  })
  const completed = await prisma.proxyPayment.updateMany({
    where: { id: payment.id, leaseOwner: workerId },
    data: {
      status: 'COMPLETED',
      receiptEventId: receipt.event.id,
      receiptPublishedAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null
    }
  })
  return completed.count > 0
}

async function releaseForRetry(
  id: string,
  workerId: string,
  status: 'PENDING_INBOUND' | 'FORWARDING'
): Promise<void> {
  await prisma.proxyPayment.updateMany({
    where: { id, leaseOwner: workerId },
    data: {
      status,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextRetryAt: new Date(Date.now() + PROXY_RETRY_INTERVAL_MS)
    }
  })
}

async function releaseWithError(
  id: string,
  workerId: string,
  message: string
): Promise<void> {
  await prisma.proxyPayment.updateMany({
    where: { id, leaseOwner: workerId },
    data: {
      status: 'BLOCKED',
      retryCount: { increment: 1 },
      lastError: message.slice(0, 2000),
      leaseOwner: null,
      leaseExpiresAt: null,
      nextRetryAt: new Date(Date.now() + PROXY_RETRY_INTERVAL_MS)
    }
  })
}

function emitProxyActivityUpdated(): void {
  eventBus.emit({ type: 'invoices:updated', timestamp: Date.now() })
}
