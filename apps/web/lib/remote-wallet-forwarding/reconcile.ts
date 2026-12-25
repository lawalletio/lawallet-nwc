import { createHash, randomUUID } from 'node:crypto'
import {
  Prisma,
  type RemoteWalletForwardAttempt,
  type RemoteWalletForwardLeg,
  type RemoteWalletForwardReceipt
} from '@/lib/generated/prisma'
import { preimageMatchesPaymentHash } from '@/lib/card-payments/lifecycle'
import { getListenerConfig } from '@/lib/listener-config'
import { errorMessage } from '@/lib/error-message'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { prisma } from '@/lib/prisma'
import {
  DestinationRejectedError,
  fetchDestinationMetadata,
  requestDestinationInvoice
} from '@/lib/proxy/lnurl'
import { localBlockedHosts } from '@/lib/proxy/local-hosts'
import { resolveLocalDestination } from '@/lib/proxy/local-destination'
import {
  FORWARD_HOP_LIMIT_ERROR,
  getForwardDepth,
  isForwardDepthExhausted,
  recordForwardHop
} from '@/lib/proxy/forward-hops'
import {
  getListenerNwcPayment,
  listenerNwcPayment,
  listenerNwcRequest,
  ListenerPaymentAmbiguousError
} from '@/lib/wallet/drivers/listener-transport'
import {
  claimSubmission,
  isRuledOut,
  journalRejection,
  maySubmitAgain,
  NOT_SUBMITTED,
  paymentErrorCode,
  rejection,
  reviewForward,
  reviewUnknownAttempt,
  storeUnsent
} from '@/lib/wallet/outgoing-payment-lookup'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import {
  absorbSubSatRemainder,
  allocateForwardingAmounts,
  calculateForwardingAmounts,
  calculateRoutingReserve,
  FORWARDING_AMOUNT_TOO_SMALL_ERROR,
  largestRemainderShares
} from './money'
import { sweepMissedPayments } from './capture-sweep'
import {
  attemptsCovering,
  coveredLegs,
  covers,
  FINISHED,
  loadAttempts,
  type LoadedAttempt,
  possibleLegs
} from './coverage'
import { emitForwardingUpdated } from './service'
import { enqueueForwardedReceiptNotifications } from '@/lib/remote-wallet-notifications/service'
import { reconcileRemoteWalletNotifications } from '@/lib/remote-wallet-notifications/reconcile'
import {
  CLOCK_SKEW_MS,
  PROXY_BATCH_SIZE as BATCH_SIZE,
  PROXY_LEASE_MS as LEASE_MS,
  PROXY_RETRY_INTERVAL_MS as RETRY_MS
} from '@/lib/proxy/constants'

const INSUFFICIENT_BALANCE_ERROR =
  'The source wallet does not have enough balance to cover this forward and its routing fee.'

const OUTCOME_UNKNOWN_ERROR = 'Forwarding outcome is still unknown'

/** Kept on a leg, and shown on its receipt, although it is complete. */
const ALSO_PAID_ERROR =
  'Another payment that covers this receipt also went through. Check with the destination.'

/** How long a wallet is asked about a payment that nothing waits for. */
const WATCH_MS = 30 * 24 * 60 * 60 * 1000

type ReceiptWithRelations = RemoteWalletForwardReceipt & {
  action: { id: string; enabled: boolean }
  revision: {
    feeBps: number
    baseFeeMsats: bigint
    destinations: Array<{
      address: string
      allocationBps: number
      position: number
    }>
  }
  wallet: {
    id: string
    type: 'NWC' | 'LND' | 'CLN' | 'BTCPAY'
    config: unknown
    status: string
  }
  legs: Array<
    RemoteWalletForwardLeg & { attempts: RemoteWalletForwardAttempt[] }
  >
}

export async function reconcileRemoteWalletForwarding(
  options: {
    ids?: string[]
    walletIds?: string[]
    workerId?: string
    limit?: number
  } = {}
): Promise<{ claimed: number; completed: number; failed: number }> {
  const workerId = options.workerId ?? randomUUID()
  // Recover payments whose `payment_received` webhook was never delivered
  // before claiming: capture is the only producer of receipts, so without
  // this a lost delivery strands the funds permanently. Never fatal — the
  // receipts already on the books still have to move.
  try {
    await sweepMissedPayments({ walletIds: options.walletIds })
  } catch (error) {
    logger.warn({ err: error }, 'remote_wallet_forwarding.capture_sweep_failed')
  }
  const ids = await claimReceipts(
    workerId,
    options.ids,
    options.walletIds,
    Math.min(BATCH_SIZE, Math.max(1, options.limit ?? BATCH_SIZE))
  )
  let completed = 0
  let failed = 0
  for (const id of ids) {
    try {
      if (await reconcileOne(id, workerId)) completed++
    } catch (error) {
      failed++
      const message = errorMessage(error, 'Forwarding failed')
      logger.error(
        { err: error, remoteWalletForwardReceiptId: id },
        'remote_wallet_forwarding.reconcile_failed'
      )
      reportError(error, 'forwarding-reconcile')
      await prisma.remoteWalletForwardReceipt.updateMany({
        where: { id, leaseOwner: workerId },
        data: {
          status: 'BLOCKED',
          lastError: message,
          nextRetryAt: new Date(Date.now() + RETRY_MS),
          leaseOwner: null,
          leaseExpiresAt: null
        }
      })
    } finally {
      try {
        await releaseActionLease(id, workerId)
      } catch (error) {
        logger.warn(
          { err: error, remoteWalletForwardReceiptId: id, workerId },
          'remote_wallet_forwarding.action_lease_release_failed'
        )
      }
      emitForwardingUpdated()
    }
  }
  try {
    if (options.ids) await completeSettled(options.ids)
    else await watchFinished(options.walletIds)
  } catch (error) {
    logger.warn({ err: error }, 'remote_wallet_forwarding.watch_failed')
  }
  return { claimed: ids.length, completed, failed }
}

/**
 * Credits what a webhook has settled on these receipts and no pass will: one
 * that is paused, or already complete.
 */
async function completeSettled(receiptIds: string[]): Promise<void> {
  const settled = await prisma.remoteWalletForwardAttempt.findMany({
    where: { status: 'SUCCEEDED', leg: { receiptId: { in: receiptIds } } }
  })
  for (const attempt of settled) await completeBatch(attempt, null)
}

/**
 * Keeps asking about the payments whose legs another payment has completed
 * since. Nothing waits for them, but one that settles after all has to be
 * recorded and shown. Nothing is paid here, so it needs no lease.
 */
async function watchFinished(walletIds: string[] | undefined): Promise<void> {
  const attempts = await prisma.remoteWalletForwardAttempt.findMany({
    where: {
      status: { in: ['PENDING', 'UNKNOWN'] },
      updatedAt: { lt: new Date(Date.now() - RETRY_MS) },
      createdAt: { gt: new Date(Date.now() - WATCH_MS) },
      leg: {
        status: { in: FINISHED },
        receipt: {
          wallet: { status: 'ACTIVE' },
          ...(walletIds?.length ? { walletId: { in: walletIds } } : {})
        }
      }
    },
    include: { leg: { select: { receipt: { select: { wallet: true } } } } },
    orderBy: { updatedAt: 'asc' },
    take: BATCH_SIZE
  })
  for (const { leg, ...attempt } of attempts) {
    const claimed = await prisma.remoteWalletForwardAttempt.updateMany({
      where: { id: attempt.id, updatedAt: attempt.updatedAt },
      data: { updatedAt: new Date() }
    })
    if (claimed.count === 0) continue
    const waiting = await prisma.remoteWalletForwardLeg.count({
      where: {
        id: { in: attempt.coveredLegIds },
        status: { notIn: FINISHED }
      }
    })
    // The pass over that leg asks.
    if (waiting > 0) continue
    if ((await resolveUnknownAttempt(leg.receipt, attempt)) === 'SUCCEEDED') {
      await completeBatch(await reloadAttempt(attempt.id), null)
    }
  }
}

async function claimReceipts(
  workerId: string,
  requestedIds: string[] | undefined,
  requestedWalletIds: string[] | undefined,
  limit: number
): Promise<string[]> {
  const normalizedIds = [
    ...new Set((requestedIds ?? []).filter(id => id.length > 0))
  ].slice(0, BATCH_SIZE)
  const normalizedWalletIds = [
    ...new Set((requestedWalletIds ?? []).filter(id => id.length > 0))
  ].slice(0, BATCH_SIZE)
  // A paused wallet pays nothing, but its owner has to be told what became of
  // the payments made before: until then the destination cannot be changed.
  const unresolved = Prisma.sql`EXISTS (
    SELECT 1
      FROM "RemoteWalletForwardLeg" leg
      JOIN "RemoteWalletForwardAttempt" attempt
        ON attempt."coveredLegIds" @> ARRAY[leg."id"]
        OR (
          cardinality(attempt."coveredLegIds") = 0
          AND attempt."legId" IN (leg."id", leg."batchAnchorId")
        )
     WHERE leg."receiptId" = receipt."id"
       AND leg."status" NOT IN (
         'SUCCEEDED'::"RemoteWalletForwardLegStatus",
         'SUPERSEDED'::"RemoteWalletForwardLegStatus"
       )
       AND NOT (
         attempt."status" IN (
           'REJECTED'::"RemoteWalletForwardAttemptStatus",
           'EXPIRED'::"RemoteWalletForwardAttemptStatus"
         )
         AND attempt."unpaidProof" IS NOT NULL
         AND NOT attempt."inDoubt"
       )
  )`
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    WITH candidate_actions AS (
      SELECT action."id"
        FROM "RemoteWalletReceiveAction" action
        JOIN "RemoteWallet" wallet ON wallet."id" = action."remoteWalletId"
       WHERE wallet."status" = 'ACTIVE'::"RemoteWalletStatus"
         AND (
           cardinality(${normalizedWalletIds}::text[]) = 0
           OR action."remoteWalletId" = ANY(${normalizedWalletIds}::text[])
         )
         AND (action."leaseExpiresAt" IS NULL OR action."leaseExpiresAt" < CURRENT_TIMESTAMP)
         AND EXISTS (
           SELECT 1
             FROM "RemoteWalletForwardReceipt" receipt
            WHERE receipt."actionId" = action."id"
              AND receipt."status" IN (
                'RECEIVED'::"RemoteWalletForwardReceiptStatus",
                'FORWARDING'::"RemoteWalletForwardReceiptStatus",
                'PARTIAL'::"RemoteWalletForwardReceiptStatus",
                'BLOCKED'::"RemoteWalletForwardReceiptStatus"
              )
              AND receipt."nextRetryAt" <= CURRENT_TIMESTAMP + (${CLOCK_SKEW_MS} * INTERVAL '1 millisecond')
              AND (receipt."leaseExpiresAt" IS NULL OR receipt."leaseExpiresAt" < CURRENT_TIMESTAMP)
              AND (action."enabled" OR ${unresolved})
              AND (
                cardinality(${normalizedIds}::text[]) = 0
                OR receipt."id" = ANY(${normalizedIds}::text[])
              )
         )
       ORDER BY action."id"
       FOR UPDATE OF action SKIP LOCKED
       LIMIT ${limit}
    ), claimed_actions AS (
      UPDATE "RemoteWalletReceiveAction" action
         SET "leaseOwner" = ${workerId},
             "leaseExpiresAt" = CURRENT_TIMESTAMP + (${LEASE_MS} * INTERVAL '1 millisecond'),
             "updatedAt" = CURRENT_TIMESTAMP
        FROM candidate_actions
       WHERE action."id" = candidate_actions."id"
      RETURNING action."id", action."enabled"
    ), candidates AS (
      SELECT picked."id"
        FROM claimed_actions
        CROSS JOIN LATERAL (
          SELECT receipt."id"
            FROM "RemoteWalletForwardReceipt" receipt
           WHERE receipt."actionId" = claimed_actions."id"
             AND receipt."status" IN (
               'RECEIVED'::"RemoteWalletForwardReceiptStatus",
               'FORWARDING'::"RemoteWalletForwardReceiptStatus",
               'PARTIAL'::"RemoteWalletForwardReceiptStatus",
               'BLOCKED'::"RemoteWalletForwardReceiptStatus"
             )
             AND receipt."nextRetryAt" <= CURRENT_TIMESTAMP + (${CLOCK_SKEW_MS} * INTERVAL '1 millisecond')
             AND (receipt."leaseExpiresAt" IS NULL OR receipt."leaseExpiresAt" < CURRENT_TIMESTAMP)
             AND (claimed_actions."enabled" OR ${unresolved})
             AND (
               cardinality(${normalizedIds}::text[]) = 0
               OR receipt."id" = ANY(${normalizedIds}::text[])
             )
           ORDER BY receipt."nextRetryAt", receipt."createdAt"
           FOR UPDATE OF receipt SKIP LOCKED
           LIMIT 1
        ) picked
    )
    UPDATE "RemoteWalletForwardReceipt" receipt
       SET "leaseOwner" = ${workerId},
           "leaseExpiresAt" = CURRENT_TIMESTAMP + (${LEASE_MS} * INTERVAL '1 millisecond'),
           "status" = CASE
             WHEN receipt."status" = 'RECEIVED'::"RemoteWalletForwardReceiptStatus"
               THEN 'FORWARDING'::"RemoteWalletForwardReceiptStatus"
             ELSE receipt."status"
           END,
           "updatedAt" = CURRENT_TIMESTAMP
      FROM candidates
     WHERE receipt."id" = candidates."id"
    RETURNING receipt."id"
  `
  return rows.map(row => row.id)
}

async function reconcileOne(id: string, workerId: string): Promise<boolean> {
  let receipt = await loadReceipt(id)
  if (!receipt || receipt.leaseOwner !== workerId) return false
  // While paused, what was sent is still followed and nothing else is.
  let paused = !receipt.action.enabled
  if (!paused && receipt.grossAmountMsats === BigInt(0)) {
    const recovered = await recoverMissingAmount(receipt, workerId)
    if (!recovered) {
      await release(receipt.id, workerId, 'BLOCKED', receipt.lastError)
      return false
    }
    const reloaded = await loadReceipt(id)
    if (!reloaded) return false
    receipt = reloaded
    if (receipt.status === 'RETAINED') {
      await prisma.remoteWalletForwardReceipt.updateMany({
        where: { id: receipt.id, leaseOwner: workerId },
        data: { leaseOwner: null, leaseExpiresAt: null }
      })
      return true
    }
  }

  if (!paused) await materializePendingLegs(receipt.actionId)
  const materialized = await loadReceipt(id)
  if (!materialized) return false
  receipt = materialized

  for (const leg of receipt.legs.sort((a, b) => a.position - b.position)) {
    if (leg.status === 'SUCCEEDED' || leg.status === 'SUPERSEDED') continue
    const stillActive = await prisma.remoteWalletReceiveAction.findFirst({
      where: { id: receipt.actionId, enabled: true },
      select: { id: true }
    })
    paused = !stillActive
    // An earlier leg in this loop may have settled this one as part of its
    // batch. Re-reading avoids minting a second destination invoice for money
    // that has already been forwarded.
    const current = await prisma.remoteWalletForwardLeg.findUnique({
      where: { id: leg.id }
    })
    if (
      !current ||
      current.status === 'SUCCEEDED' ||
      current.status === 'SUPERSEDED'
    ) {
      continue
    }
    await reconcileLeg(receipt, { ...leg, ...current }, !paused)
  }
  return finalizeReceipt(
    receipt.id,
    workerId,
    paused ? 'Forwarding is paused' : receipt.lastError,
    paused
  )
}

async function loadReceipt(id: string): Promise<ReceiptWithRelations | null> {
  return prisma.remoteWalletForwardReceipt.findUnique({
    where: { id },
    include: {
      action: { select: { id: true, enabled: true } },
      revision: {
        select: {
          feeBps: true,
          baseFeeMsats: true,
          destinations: { orderBy: { position: 'asc' } }
        }
      },
      wallet: { select: { id: true, type: true, config: true, status: true } },
      legs: {
        include: { attempts: { orderBy: { attemptNo: 'desc' }, take: 1 } },
        orderBy: { position: 'asc' }
      }
    }
  }) as Promise<ReceiptWithRelations | null>
}

async function materializePendingLegs(actionId: string): Promise<void> {
  const receipts = await prisma.remoteWalletForwardReceipt.findMany({
    where: {
      actionId,
      targetAmountMsats: { gt: BigInt(0) },
      status: { in: ['RECEIVED', 'FORWARDING', 'PARTIAL', 'BLOCKED'] },
      legs: { none: {} }
    },
    include: {
      revision: {
        select: {
          destinations: { orderBy: { position: 'asc' } }
        }
      }
    }
  })

  for (const receipt of receipts) {
    const allocations = allocateForwardingAmounts(
      receipt.targetAmountMsats,
      receipt.revision.destinations.map(destination => ({
        address: destination.address,
        allocationBps: destination.allocationBps
      }))
    ).filter(allocation => allocation.amountMsats > BigInt(0))
    await prisma.$transaction(async tx => {
      const existing = await tx.remoteWalletForwardLeg.count({
        where: { receiptId: receipt.id }
      })
      if (existing > 0) return
      await tx.remoteWalletForwardLeg.createMany({
        data: allocations.map(allocation => ({
          receiptId: receipt.id,
          position: allocation.position,
          destination: allocation.address,
          allocationBps: allocation.allocationBps,
          requestedAmountMsats: allocation.amountMsats
        }))
      })
      await tx.remoteWalletForwardReceipt.update({
        where: { id: receipt.id },
        data: {
          status: 'RECEIVED',
          routingReserveMsats: BigInt(0),
          lastError: null,
          nextRetryAt: new Date()
        }
      })
    })
  }
}

async function recoverMissingAmount(
  receipt: ReceiptWithRelations,
  workerId: string
): Promise<boolean> {
  const config = walletConfig(receipt)
  const bridge = await getListenerConfig()
  let source
  try {
    source = await listenerNwcRequest<{ state?: string; amount?: number }>(
      bridge,
      {
        connectionString: config.connectionString,
        method: 'lookup_invoice',
        params: { payment_hash: receipt.sourcePaymentHash }
      }
    )
  } catch {
    return false
  }
  if (source.state !== 'settled' || !source.amount || source.amount <= 0)
    return false
  const gross = BigInt(source.amount)
  const amounts = calculateForwardingAmounts(
    gross,
    receipt.revision.feeBps,
    receipt.revision.baseFeeMsats
  )
  const destinations = receipt.revision.destinations.map(destination => ({
    address: destination.address,
    allocationBps: destination.allocationBps
  }))
  const allocations =
    amounts.targetAmountMsats > BigInt(0)
      ? allocateForwardingAmounts(amounts.targetAmountMsats, destinations)
      : []
  await prisma.$transaction(async tx => {
    const updated = await tx.remoteWalletForwardReceipt.updateMany({
      where: {
        id: receipt.id,
        leaseOwner: workerId,
        grossAmountMsats: BigInt(0)
      },
      data: {
        grossAmountMsats: gross,
        retainedFeeMsats: amounts.retainedFeeMsats,
        targetAmountMsats: amounts.targetAmountMsats,
        routingReserveMsats: BigInt(0),
        status:
          amounts.targetAmountMsats === BigInt(0) ? 'RETAINED' : 'FORWARDING',
        lastError: null,
        completedAt: amounts.targetAmountMsats === BigInt(0) ? new Date() : null
      }
    })
    if (updated.count === 0 || amounts.targetAmountMsats === BigInt(0)) return
    // materializePendingLegs may have raced us onto the same receipt; creating
    // a second set would collide on (receiptId, position).
    const existing = await tx.remoteWalletForwardLeg.count({
      where: { receiptId: receipt.id }
    })
    if (existing > 0) return
    await tx.remoteWalletForwardLeg.createMany({
      data: allocations
        .filter(allocation => allocation.amountMsats > BigInt(0))
        .map(allocation => ({
          receiptId: receipt.id,
          position: allocation.position,
          destination: allocation.address,
          allocationBps: allocation.allocationBps,
          requestedAmountMsats: allocation.amountMsats,
          routingReserveMsats: BigInt(0)
        }))
    })
  })
  return true
}

async function reconcileLeg(
  receipt: ReceiptWithRelations,
  leg: RemoteWalletForwardLeg & { attempts: RemoteWalletForwardAttempt[] },
  mayPay: boolean
): Promise<void> {
  let batch = await loadForwardingBatch(receipt, leg, false)
  if (!batch) return
  // Not only the latest: a webhook can settle an earlier one after a retry.
  if (await creditSettled(batch.attempts, receipt.id)) return
  let latest = batch.latest
  if (latest && (latest.status === 'PENDING' || latest.status === 'UNKNOWN')) {
    const outcome = await reconcileAttempt(receipt, batch, latest, mayPay)
    if (outcome === 'WAIT') {
      await setLegState(
        attached(batch),
        'UNKNOWN',
        latest.errorMessage ?? OUTCOME_UNKNOWN_ERROR
      )
      return
    }
    const reread = await reloadAttempt(latest.id)
    // The settlement webhook can land while the journal is being read: the
    // attempt it settled completes the batch, never a retry.
    if (reread.status === 'SUCCEEDED') {
      await completeBatch(reread, receipt.id)
      return
    }
    await setLegState(
      attached(batch),
      'REJECTED',
      latest.errorMessage ?? 'Forwarding attempt was rejected',
      true
    )
    latest = reread
  }
  // A wallet can report a failure for a payment whose HTLC settled, or is
  // still in flight. Paying again would send the destination the same money
  // twice, so every attempt made so far is ruled out before building another —
  // and before the expiry below writes the last one off, since an HTLC can
  // outlive its invoice.
  if (latest) {
    const checked = await reviewAttempts(receipt, batch.members, latest)
    if (checked.outcome === 'SETTLED') {
      await completeBatch(checked.settled, receipt.id)
      return
    }
    if (checked.outcome === 'WAIT') {
      // The leg waits with whatever attempt is held, so no new receipt joins a
      // batch that cannot be paid.
      await setLegState(
        attached(batch),
        checked.held ? 'UNKNOWN' : 'REJECTED',
        checked.reason
      )
      return
    }
    latest = checked.latest
    if (batch.members.some(member => member.status === 'UNKNOWN')) {
      await setLegState(attached(batch), 'REJECTED', latest.errorMessage)
    }
  }
  if (!mayPay) return
  if (latest && latest.expiresAt <= new Date()) {
    await prisma.remoteWalletForwardAttempt.updateMany({
      where: {
        legId: latest.legId,
        paymentHash: latest.paymentHash,
        status: { in: ['PENDING', 'UNKNOWN', 'REJECTED', 'EXPIRED'] }
      },
      data: {
        status: 'EXPIRED',
        resolvedAt: new Date(),
        errorCode: 'invoice_expired'
      }
    })
    await setLegState(attached(batch), 'EXPIRED', 'Destination invoice expired')
    latest = null
  }

  batch = await loadForwardingBatch(receipt, leg, true)
  if (!batch || (await holdPaidBefore(receipt, batch.members))) return
  // Batches are filed under a leg they pay: the one this batch was filed under
  // may have been paid, replaced or held on its own since.
  const { anchorId: lastAnchorId, members } = batch
  const anchorId = members.some(member => member.id === lastAnchorId)
    ? lastAnchorId
    : leg.id

  const insufficientBalance = isInsufficientBalance(latest)
  const requestedAmountMsats = members.reduce(
    (sum, member) => sum + member.requestedAmountMsats,
    BigInt(0)
  )
  if (requestedAmountMsats <= BigInt(0)) {
    logger.warn(
      { batchAnchorId: anchorId, remoteWalletForwardLegId: leg.id },
      'remote_wallet_forwarding.batch_has_no_amount'
    )
    await blockUntilMorePendingFunds([
      leg.id,
      ...members.map(member => member.id)
    ])
    return
  }
  const routingReserveMsats = nextRoutingReserve(
    requestedAmountMsats,
    insufficientBalance ? latest : null
  )
  const invoiceAmountMsats = requestedAmountMsats - routingReserveMsats
  if (invoiceAmountMsats <= BigInt(0)) {
    // The escalated reserve swallowed the whole amount, which only happens
    // after repeated insufficient-balance rejections. Say so instead of
    // blaming the payment size.
    await blockUntilMorePendingFunds(
      members.map(member => member.id),
      insufficientBalance ? INSUFFICIENT_BALANCE_ERROR : undefined
    )
    return
  }

  // The same invoice only for the same legs, so that whoever settles it has
  // paid those.
  let invoice =
    latest &&
    !insufficientBalance &&
    latest.expiresAt > new Date() &&
    latest.amountMsats === invoiceAmountMsats &&
    latest.legId === anchorId &&
    latest.coveredLegIds.length === members.length &&
    members.every(member => latest.coveredLegIds.includes(member.id))
      ? {
          bolt11: latest.bolt11,
          paymentHash: latest.paymentHash,
          amountMsats: Number(latest.amountMsats),
          expiresAt: latest.expiresAt
        }
      : null
  // Forwarding to an address on this instance is allowed, so the money we send
  // can come back to us as another forwardable payment. Cut the chain before
  // minting a new invoice, not after, so a cycle costs nothing.
  const local = await resolveLocalDestination(leg.destination)
  // Only a local hop is ever stamped, and only a local destination can send the
  // money back to us — so a forward that leaves the instance never pays for the
  // lookup.
  const depth = local ? await getForwardDepth(receipt.sourcePaymentHash) : 0
  if (local && isForwardDepthExhausted(depth)) {
    await rejectPendingBatch(
      members.map(member => member.id),
      FORWARD_HOP_LIMIT_ERROR
    )
    return
  }

  if (!invoice) {
    const blockedHosts = await localBlockedHosts()
    const metadata = await fetchDestinationMetadata(leg.destination, {
      blockedHosts
    })
    const requested = Number(invoiceAmountMsats)
    if (requested < metadata.minSendable) {
      await blockUntilMorePendingFunds(members.map(member => member.id))
      return
    }
    if (requested > metadata.maxSendable) {
      await rejectPendingBatch(
        members.map(member => member.id),
        'The full pending amount exceeds the destination maximum'
      )
      return
    }
    try {
      invoice = await requestDestinationInvoice({
        metadata,
        amountMsats: requested,
        blockedHosts
      })
    } catch (error) {
      if (!(error instanceof DestinationRejectedError)) throw error
      // The destination answered and said no. Asking again gets the same
      // answer until something changes on its side, so record the reason and
      // wait for the next pass instead of reporting a failure every time. No
      // attempt exists, so status and batch membership stay as they are: a
      // leg marked REJECTED before it was ever batched could not join the
      // attempt a later pass creates.
      logger.warn(
        {
          batchAnchorId: anchorId,
          remoteWalletForwardLegId: leg.id,
          reason: error.message
        },
        'remote_wallet_forwarding.destination_rejected_invoice_request'
      )
      await prisma.remoteWalletForwardLeg.updateMany({
        where: {
          id: { in: members.map(member => member.id) },
          status: { not: 'SUCCEEDED' }
        },
        data: {
          lastError: error.message,
          nextRetryAt: new Date(Date.now() + RETRY_MS)
        }
      })
      return
    }
    if (local) await recordForwardHop(invoice.paymentHash, depth + 1)
  }

  // A settlement can land at any point above: during the wallet lookup, or
  // while the destination is asked for an invoice. It can also settle an
  // attempt older than the latest, and another worker can have got another
  // answer. Last look at what is stored before another payment exists.
  const attempts = await loadAttempts(members)
  if (await creditSettled(attempts, receipt.id)) return
  const open = attempts.filter(row => !isRuledOut(row))
  if (open.length > 0) {
    await setLegState(
      members.filter(member => open.some(row => covers(row, member))),
      'UNKNOWN',
      OUTCOME_UNKNOWN_ERROR
    )
    return
  }

  let attempt: RemoteWalletForwardAttempt | null = null
  try {
    attempt = await prisma.$transaction(async tx => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${receipt.walletId}, 0))
      `
      if (!(await holdsAction(tx, receipt))) return null
      const eligibleLegs = await tx.remoteWalletForwardLeg.findMany({
        where: {
          id: { in: members.map(member => member.id) },
          status: { in: ['READY', 'REJECTED', 'EXPIRED'] }
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      const persistedAmount = eligibleLegs.reduce(
        (sum, candidate) => sum + candidate.requestedAmountMsats,
        BigInt(0)
      )
      if (
        eligibleLegs.length !== members.length ||
        persistedAmount !== requestedAmountMsats
      ) {
        return null
      }
      const previous = await tx.remoteWalletForwardAttempt.findFirst({
        where: { legId: anchorId },
        orderBy: { attemptNo: 'desc' },
        select: { attemptNo: true }
      })
      const attemptNo = (previous?.attemptNo ?? 0) + 1
      const requestId = createHash('sha256')
        .update(
          `${receipt.walletId}|${invoice.paymentHash.toLowerCase()}|${anchorId}|${attemptNo}`
        )
        .digest('hex')
      await tx.remoteWalletForwardLeg.updateMany({
        where: { id: { in: eligibleLegs.map(candidate => candidate.id) } },
        data: {
          batchAnchorId: anchorId,
          status: 'PENDING',
          routingReserveMsats: BigInt(0),
          lastError: null
        }
      })
      const created = await tx.remoteWalletForwardAttempt.create({
        data: {
          legId: anchorId,
          coveredLegIds: eligibleLegs.map(candidate => candidate.id),
          attemptNo,
          bolt11: invoice.bolt11,
          paymentHash: invoice.paymentHash,
          amountMsats: BigInt(invoice.amountMsats),
          routingReserveMsats,
          expiresAt: invoice.expiresAt,
          requestId
        }
      })
      const reserveShares = largestRemainderShares(
        routingReserveMsats,
        eligibleLegs.map(candidate => candidate.requestedAmountMsats)
      )
      const nextRetryAt = new Date(Date.now() + RETRY_MS)
      for (const [index, candidate] of eligibleLegs.entries()) {
        await tx.remoteWalletForwardLeg.updateMany({
          where: {
            id: candidate.id,
            batchAnchorId: anchorId,
            status: 'PENDING'
          },
          data: {
            routingReserveMsats: reserveShares[index],
            nextRetryAt
          }
        })
      }
      return created
    })
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    await rejectPendingBatch(
      members.map(member => member.id),
      'Destination invoice is already owned by another forwarding operation'
    )
    return
  }
  if (!attempt) {
    // The action lease or the eligible-leg set changed under us after the
    // destination already minted an invoice. Back off so a hot loop cannot
    // mint one per pass.
    logger.warn(
      {
        batchAnchorId: anchorId,
        remoteWalletForwardLegId: leg.id,
        paymentHash: invoice.paymentHash
      },
      'remote_wallet_forwarding.attempt_not_persisted'
    )
    await prisma.remoteWalletForwardLeg.updateMany({
      where: { id: { in: members.map(member => member.id) } },
      data: { nextRetryAt: new Date(Date.now() + RETRY_MS) }
    })
    return
  }
  emitForwardingUpdated()

  const bridge = await getListenerConfig()
  let result
  try {
    result =
      (await submitAttempt(bridge, receipt, members, attempt)) ?? NOT_SUBMITTED
  } catch (error) {
    if (!(error instanceof ListenerPaymentAmbiguousError)) throw error
    await markAttempt(attempt.id, 'UNKNOWN', 'transport_unknown', error.message)
    await setLegState(members, 'UNKNOWN', error.message)
    return
  }
  if (result.ok) {
    await settleAttempt(attempt, result.preimage, result.feesPaidMsats)
    await completeBatch(
      {
        ...attempt,
        preimage: result.preimage,
        routingFeeMsats: BigInt(result.feesPaidMsats)
      },
      receipt.id
    )
    return
  }
  if (result.status === 'pending' || result.status === 'unknown') {
    const status = result.status === 'pending' ? 'PENDING' : 'UNKNOWN'
    await markAttempt(
      attempt.id,
      status,
      paymentErrorCode(result) ?? result.status,
      result.error?.message ?? null
    )
    await setLegState(members, status, result.error?.message ?? result.status)
    return
  }
  // The first submission of this attempt, so `not_started` proves it never
  // left. Its request id is new: no earlier one can have been dispatched.
  const closed = rejection(result, true)
  if (closed.unpaidProof === 'NOT_DISPATCHED') {
    // Another worker that has taken over may have sent it, and goes on.
    const table = prisma.remoteWalletForwardAttempt
    if (!(await storeUnsent(table, attempt, closed))) return
  } else {
    await closeAttempt(attempt.id, closed)
  }
  // A rejection that proves nothing by itself is checked right away, while the
  // wallet still tells a failed payment from an expired one. What it cannot
  // rule out is held as unknown before this worker lets go of the action: until
  // then its owner could re-point the money.
  if (!closed.unpaidProof) {
    const checked = await reviewAttempts(receipt, members, {
      ...attempt,
      ...closed
    })
    if (checked.outcome === 'SETTLED') {
      await completeBatch(checked.settled, receipt.id)
      return
    }
    if (checked.outcome === 'WAIT' && checked.held) {
      await setLegState(members, 'UNKNOWN', checked.reason, true)
      return
    }
  }
  await setLegState(
    members,
    'REJECTED',
    result.error?.message ?? result.status,
    true
  )
}

interface ForwardingBatch {
  /** The leg its latest attempt is filed under. */
  anchorId: string
  /** Its open legs, the one being reconciled among them. */
  members: RemoteWalletForwardLeg[]
  /** Every attempt that may cover any of them. */
  attempts: LoadedAttempt[]
  latest: RemoteWalletForwardAttempt | null
}

/** The legs that wait for an attempt, not those about to join the batch. */
function attached({ members, attempts }: ForwardingBatch) {
  return members.filter(member => attempts.some(row => covers(row, member)))
}

/**
 * Payments of the same money to an earlier destination that went through, or
 * still may. The wallet had ruled them out when the owner changed it, and said
 * otherwise afterwards. A reserve carried over was never sent anywhere.
 */
async function earlierPayments(members: RemoteWalletForwardLeg[]): Promise<
  {
    attempt: RemoteWalletForwardAttempt
    replaced: RemoteWalletForwardLeg[]
  }[]
> {
  const superseded = await prisma.remoteWalletForwardLeg.findMany({
    where: {
      receiptId: {
        in: members
          .filter(member => !member.residual)
          .map(member => member.receiptId)
      },
      status: 'SUPERSEDED'
    }
  })
  if (superseded.length === 0) return []
  return (await loadAttempts(superseded))
    .filter(
      attempt =>
        attempt.inDoubt ||
        ['PENDING', 'UNKNOWN', 'SUCCEEDED'].includes(attempt.status)
    )
    .map(attempt => ({
      attempt,
      replaced: superseded.filter(leg => covers(attempt, leg))
    }))
}

/**
 * Holds the legs whose money went to an earlier destination, or may have, on
 * their own so that the rest of the batch goes on. One that did settle is held
 * for good: how much is still owed is for a person to say.
 */
async function holdPaidBefore(
  receipt: ReceiptWithRelations,
  members: RemoteWalletForwardLeg[]
): Promise<boolean> {
  const receiptIds: string[] = []
  for (const { attempt, replaced } of await earlierPayments(members)) {
    const replacedReceiptIds = replaced.map(leg => leg.receiptId)
    if (attempt.status !== 'SUCCEEDED') {
      const checked = await reviewAttempts(receipt, replaced, attempt)
      if (checked.outcome === 'RULED_OUT') continue
    } else {
      logger.error(
        {
          remoteWalletForwardAttemptId: attempt.id,
          remoteWalletForwardReceiptIds: replacedReceiptIds
        },
        'remote_wallet_forwarding.paid_to_earlier_destination'
      )
      reportError(
        'remote_wallet_forwarding.paid_to_earlier_destination',
        'forwarding-reconcile'
      )
    }
    receiptIds.push(...replacedReceiptIds)
  }
  const id = { in: members.map(member => member.id) }
  if (receiptIds.length === 0) {
    // Only a leg held here is unknown without a batch.
    if (members.some(member => member.status === 'UNKNOWN')) {
      await prisma.remoteWalletForwardLeg.updateMany({
        where: { id, status: 'UNKNOWN', batchAnchorId: null },
        data: { status: 'READY', lastError: null }
      })
    }
    return false
  }
  await prisma.remoteWalletForwardLeg.updateMany({
    where: {
      id,
      receiptId: { in: receiptIds },
      residual: false,
      status: { notIn: FINISHED }
    },
    data: {
      status: 'UNKNOWN',
      batchAnchorId: null,
      nextRetryAt: new Date(Date.now() + RETRY_MS),
      lastError: 'An earlier destination may have received this payment'
    }
  })
  return true
}

/** Null when the leg is over: paid, or replaced by its owner. */
async function loadForwardingBatch(
  receipt: ReceiptWithRelations,
  leg: RemoteWalletForwardLeg & { attempts: RemoteWalletForwardAttempt[] },
  includeWaiting: boolean
): Promise<ForwardingBatch | null> {
  const existingBatch =
    // A leg with attempts of its own answers for them.
    leg.batchAnchorId || leg.attempts.length > 0
      ? null
      : await prisma.remoteWalletForwardLeg.findFirst({
          where: {
            destination: leg.destination,
            batchAnchorId: { not: null },
            status: { in: ['READY', 'REJECTED', 'EXPIRED'] },
            receipt: { actionId: receipt.actionId }
          },
          select: { batchAnchorId: true },
          orderBy: { createdAt: 'asc' }
        })
  const anchorId = leg.batchAnchorId ?? existingBatch?.batchAnchorId ?? leg.id
  const members = await prisma.remoteWalletForwardLeg.findMany({
    where: {
      OR: [{ id: leg.id }, { batchAnchorId: anchorId }],
      status: { notIn: FINISHED }
    }
  })
  if (!members.some(member => member.id === leg.id)) return null
  let attempts = await loadAttempts(members)
  if (includeWaiting) {
    const waiting = await prisma.remoteWalletForwardLeg.findMany({
      where: {
        id: { notIn: members.map(member => member.id) },
        destination: leg.destination,
        batchAnchorId: null,
        status: 'READY',
        requestedAmountMsats: { gt: BigInt(0) },
        receipt: { actionId: receipt.actionId }
      }
    })
    // One with an attempt that is not ruled out joins no other batch.
    const theirs = waiting.length > 0 ? await loadAttempts(waiting) : []
    const free = waiting.filter(member =>
      theirs.every(row => isRuledOut(row) || !covers(row, member))
    )
    members.push(...free)
    const known = new Set(attempts.map(row => row.id))
    attempts = [
      ...attempts,
      ...theirs.filter(
        row => !known.has(row.id) && free.some(member => covers(row, member))
      )
    ]
  }
  const [latest = null] = [...attempts].sort(
    (a, b) =>
      Number(b.legId === anchorId) - Number(a.legId === anchorId) ||
      (a.legId === b.legId
        ? b.attemptNo - a.attemptNo
        : b.createdAt.getTime() - a.createdAt.getTime())
  )
  return { anchorId, members, attempts, latest }
}

async function blockUntilMorePendingFunds(
  ids: string[],
  reason: string = FORWARDING_AMOUNT_TOO_SMALL_ERROR
): Promise<void> {
  const nextRetryAt = new Date(Date.now() + RETRY_MS)
  await prisma.$transaction(async tx => {
    await tx.remoteWalletForwardLeg.updateMany({
      where: { id: { in: ids }, status: { notIn: FINISHED } },
      data: {
        status: 'READY',
        batchAnchorId: null,
        routingReserveMsats: BigInt(0),
        lastError: reason,
        nextRetryAt
      }
    })
    await tx.remoteWalletForwardReceipt.updateMany({
      where: {
        status: { in: ['RECEIVED', 'FORWARDING', 'PARTIAL', 'BLOCKED'] },
        legs: { some: { id: { in: ids }, residual: false } }
      },
      data: {
        status: 'BLOCKED',
        lastError: reason,
        nextRetryAt
      }
    })
  })
}

async function rejectPendingBatch(
  ids: string[],
  message: string
): Promise<void> {
  await prisma.remoteWalletForwardLeg.updateMany({
    where: { id: { in: ids }, status: { notIn: FINISHED } },
    data: {
      status: 'REJECTED',
      retryCount: { increment: 1 },
      nextRetryAt: new Date(Date.now() + RETRY_MS),
      lastError: message
    }
  })
}

async function setLegState(
  legs: RemoteWalletForwardLeg[],
  status: 'PENDING' | 'UNKNOWN' | 'REJECTED' | 'EXPIRED',
  lastError: string | null,
  incrementRetry = false
): Promise<void> {
  await prisma.remoteWalletForwardLeg.updateMany({
    where: {
      id: { in: legs.map(leg => leg.id) },
      status: { notIn: FINISHED }
    },
    data: {
      status,
      retryCount: { increment: incrementRetry ? 1 : 0 },
      nextRetryAt: new Date(Date.now() + RETRY_MS),
      lastError
    }
  })
}

function reloadAttempt(id: string): Promise<RemoteWalletForwardAttempt> {
  return prisma.remoteWalletForwardAttempt.findUniqueOrThrow({ where: { id } })
}

/** Completes the legs that these attempts have already paid. */
async function creditSettled(
  attempts: RemoteWalletForwardAttempt[],
  currentReceiptId: string
): Promise<boolean> {
  const settled = attempts.filter(attempt => attempt.status === 'SUCCEEDED')
  for (const attempt of settled) await completeBatch(attempt, currentReceiptId)
  return settled.length > 0
}

/**
 * Whether this worker still holds the wallet's action, and it is not paused.
 * Inside a transaction, nobody can take it over until the end.
 */
async function holdsAction(
  db: Prisma.TransactionClient,
  receipt: ReceiptWithRelations
): Promise<boolean> {
  const held = await db.$queryRaw<unknown[]>`
    SELECT "id"
      FROM "RemoteWalletReceiveAction"
     WHERE "id" = ${receipt.actionId}
       AND "enabled"
       AND "leaseOwner" = ${receipt.leaseOwner}
       AND "leaseExpiresAt" > clock_timestamp()
       FOR UPDATE
  `
  return held.length > 0
}

/**
 * Every submission of an attempt goes through here. Null when it was not made,
 * because this attempt is over, another one of these legs is not ruled out, the
 * money went to an earlier destination, or this worker no longer holds the
 * action.
 */
async function submitAttempt(
  bridge: Awaited<ReturnType<typeof getListenerConfig>>,
  receipt: ReceiptWithRelations,
  legs: RemoteWalletForwardLeg[],
  attempt: RemoteWalletForwardAttempt
) {
  if (
    (await earlierPayments(legs)).length > 0 ||
    !(await claimSubmission(
      prisma.remoteWalletForwardAttempt,
      attemptsCovering(legs),
      attempt,
      () => holdsAction(prisma, receipt)
    ))
  ) {
    return null
  }
  return listenerNwcPayment(bridge, {
    requestId: attempt.requestId,
    walletId: receipt.walletId,
    invoice: attempt.bolt11,
    paymentHash: attempt.paymentHash,
    idempotencyScope: attempt.legId,
    attemptNo: attempt.attemptNo,
    waitMs: 8000
  })
}

async function reconcileAttempt(
  receipt: ReceiptWithRelations,
  { members }: ForwardingBatch,
  attempt: RemoteWalletForwardAttempt,
  mayPay: boolean
): Promise<'SUCCEEDED' | 'RETRY' | 'WAIT'> {
  const bridge = await getListenerConfig()
  let result = await getListenerNwcPayment(bridge, attempt.requestId)
  const fromJournal = result !== null
  if (!result) {
    // Nothing to join: the wallet may have it, and the listener does not say.
    // One that covers a leg already paid or replaced is not sent again either.
    if (
      !mayPay ||
      !maySubmitAgain(attempt) ||
      attempt.coveredLegIds.length === 0 ||
      !attempt.coveredLegIds.every(id => members.some(leg => leg.id === id))
    ) {
      return resolveUnknownAttempt(receipt, attempt)
    }
    // An earlier attempt may have settled since this one was made, or be about
    // to: the next pass completes the legs it covers.
    const review = await reviewAttempts(receipt, members, attempt, true)
    if (review.outcome !== 'RULED_OUT') {
      return 'WAIT'
    }
    try {
      result = await submitAttempt(bridge, receipt, members, attempt)
      // It may never be sent again, so the wallet has to say what became of it.
      if (!result) return resolveUnknownAttempt(receipt, attempt)
    } catch (error) {
      if (error instanceof ListenerPaymentAmbiguousError) return 'WAIT'
      throw error
    }
    // `not_started` from a resubmission is the listener's word (or this
    // process's own circuit), not the wallet's: it only says this submission
    // was not dispatched, and the first one may have been. The outcome is
    // unknown until the wallet rules the payment out.
    if (!result.ok && result.status === 'not_started') {
      return resolveUnknownAttempt(receipt, attempt)
    }
  }
  if (result.ok) {
    await settleAttempt(attempt, result.preimage, result.feesPaidMsats)
    return 'SUCCEEDED'
  }
  if (result.status === 'pending' || result.status === 'unknown') {
    await markAttempt(
      attempt.id,
      result.status === 'pending' ? 'PENDING' : 'UNKNOWN',
      paymentErrorCode(result) ?? result.status,
      result.error?.message ?? null
    )
    // `pending` is a payment the listener is still waiting on.
    if (result.status === 'pending' && attempt.expiresAt > new Date()) {
      return 'WAIT'
    }
    return resolveUnknownAttempt(receipt, attempt)
  }
  await closeAttempt(
    attempt.id,
    fromJournal ? journalRejection(result, attempt) : rejection(result, false)
  )
  return 'RETRY'
}

/**
 * An attempt whose outcome is unknown: the journal cannot say, and its invoice
 * has expired or its resubmission was not dispatched. `RETRY` only once the
 * wallet rules the payment out.
 */
async function resolveUnknownAttempt(
  receipt: Pick<ReceiptWithRelations, 'wallet'>,
  attempt: RemoteWalletForwardAttempt
): Promise<'SUCCEEDED' | 'RETRY' | 'WAIT'> {
  const bridge = await getListenerConfig()
  const { lookup, ruledOut } = await reviewUnknownAttempt(
    prisma.remoteWalletForwardAttempt,
    bridge,
    walletConfig(receipt).connectionString,
    { legId: attempt.legId },
    attempt
  )
  if (lookup.outcome === 'SETTLED') {
    await settleAttempt(attempt, lookup.preimage, lookup.feesPaidMsats)
    return 'SUCCEEDED'
  }
  // This attempt is resolved. The caller checks the others of the batch.
  if (ruledOut) return 'RETRY'
  // Neither expiry nor `not_started` permits a fresh invoice.
  if (lookup.outcome === 'NOT_PAID' && lookup.state !== 'failed') return 'WAIT'
  const log = {
    remoteWalletForwardAttemptId: attempt.id,
    paymentHash: attempt.paymentHash
  }
  if (lookup.outcome === 'UNCHECKED') {
    logger.warn(
      { ...log, err: lookup.error },
      'remote_wallet_forwarding.unknown_attempt_lookup_failed'
    )
  } else if (lookup.outcome !== 'IN_FLIGHT' || lookup.state !== 'pending') {
    logger.warn(
      { ...log, state: lookup.state, err: lookup.error },
      'remote_wallet_forwarding.unknown_attempt_unproven'
    )
  }
  return 'WAIT'
}

/** Applies `reviewForward` to these legs, storing a settlement. */
async function reviewAttempts(
  receipt: ReceiptWithRelations,
  legs: RemoteWalletForwardLeg[],
  latest: RemoteWalletForwardAttempt,
  resending = false
): Promise<
  | { outcome: 'SETTLED'; settled: RemoteWalletForwardAttempt }
  | { outcome: 'RULED_OUT'; latest: RemoteWalletForwardAttempt }
  | { outcome: 'WAIT'; held: boolean; reason: string }
> {
  const review = await reviewForward(
    prisma.remoteWalletForwardAttempt,
    await getListenerConfig(),
    walletConfig(receipt).connectionString,
    attemptsCovering(legs),
    latest,
    resending
  )
  if (review.outcome === 'RULED_OUT') return review
  if (review.outcome === 'SETTLED') {
    const { attempt, preimage, feesPaidMsats } = review
    logger.warn(
      {
        remoteWalletForwardAttemptId: attempt.id,
        paymentHash: attempt.paymentHash
      },
      'remote_wallet_forwarding.rejected_attempt_actually_settled'
    )
    await settleAttempt(attempt, preimage, feesPaidMsats)
    return {
      outcome: 'SETTLED',
      settled: { ...attempt, preimage, routingFeeMsats: BigInt(feesPaidMsats) }
    }
  }
  const { lookup, paymentHash } = review
  if (lookup.outcome === 'UNCHECKED') {
    logger.warn(
      { paymentHash, err: lookup.error },
      'remote_wallet_forwarding.rejected_attempt_lookup_failed'
    )
  } else if (lookup.outcome !== 'IN_FLIGHT' || lookup.state !== 'pending') {
    // Not provably paid, and nothing says it failed.
    logger.warn(
      { paymentHash, lookup: lookup.outcome },
      'remote_wallet_forwarding.rejected_attempt_unproven'
    )
  }
  return review
}

async function settleAttempt(
  attempt: Pick<RemoteWalletForwardAttempt, 'id' | 'paymentHash'>,
  preimage: string,
  feesPaidMsats: number
): Promise<void> {
  if (!preimageMatchesPaymentHash(preimage, attempt.paymentHash)) {
    throw new Error('Destination payment preimage does not match payment hash')
  }
  await prisma.remoteWalletForwardAttempt.updateMany({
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

/**
 * Completes the legs that a settled attempt covers, and no other. The batch may
 * have changed since it was sent. Running it again changes nothing.
 */
async function completeBatch(
  attempt: RemoteWalletForwardAttempt,
  /** The receipt whose worker finalizes it. */
  currentReceiptId: string | null
): Promise<void> {
  const log = { batchAnchorId: attempt.legId, paymentHash: attempt.paymentHash }
  const legIds = await coveredLegs(attempt)
  const covered = legIds
    ? await prisma.remoteWalletForwardLeg.findMany({
        where: { id: { in: legIds } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
    : await possibleLegs(attempt)
  // The destination has already been paid by the time this runs, so nothing
  // here may throw: an exception would mark the receipt BLOCKED and re-enter
  // this function forever while the money is gone.
  if (covered.length === 0) {
    logger.error(
      log,
      'remote_wallet_forwarding.completed_batch_without_members'
    )
    reportError(
      'remote_wallet_forwarding.completed_batch_without_members',
      'forwarding-reconcile'
    )
    return
  }
  if (!legIds) {
    // An older row whose legs cannot be told. How much is still owed is for a
    // person to say.
    logger.error(log, 'remote_wallet_forwarding.settled_attempt_legs_unknown')
    reportError(
      'remote_wallet_forwarding.settled_attempt_legs_unknown',
      'forwarding-reconcile'
    )
    await setLegState(
      covered,
      'UNKNOWN',
      'A payment that went through may have covered this receipt'
    )
    await refreshReceipts(
      covered.filter(member => !FINISHED.includes(member.status)),
      currentReceiptId
    )
    return
  }
  if (
    !attempt.preimage ||
    !preimageMatchesPaymentHash(attempt.preimage, attempt.paymentHash)
  ) {
    logger.error(
      log,
      'remote_wallet_forwarding.settled_attempt_preimage_invalid'
    )
    reportError(
      'remote_wallet_forwarding.settled_attempt_preimage_invalid',
      'forwarding-reconcile'
    )
    await rejectPendingBatch(
      covered.map(member => member.id),
      'Forwarding settlement could not be proven; contact support before retrying'
    )
    return
  }
  const routingFee = attempt.routingFeeMsats ?? BigInt(0)
  const weights = covered.map(member => member.requestedAmountMsats)
  const reserveShares = largestRemainderShares(
    attempt.routingReserveMsats,
    weights
  )
  const forwardedShares = largestRemainderShares(
    attempt.amountMsats,
    covered.map(
      (member, index) => member.requestedAmountMsats - reserveShares[index]
    )
  )
  const feeShares = largestRemainderShares(routingFee, weights)
  const completedAt = new Date()
  const residuals: Array<{
    receiptId: string
    destination: string
    amountMsats: bigint
  }> = []
  const changed = await prisma.$transaction(
    async tx => {
      // Not while the owner is re-pointing these legs.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended("walletId", 0))
          FROM "RemoteWalletForwardReceipt"
         WHERE "id" = ${covered[0].receiptId}
      `
      const finished: RemoteWalletForwardLeg[] = []
      for (const [index, member] of covered.entries()) {
        const reserve = reserveShares[index]
        const fee = feeShares[index]
        const forwarded = forwardedShares[index]
        const planned = member.requestedAmountMsats - reserve
        const unused = reserve > fee ? reserve - fee : BigInt(0)
        const completed = await tx.remoteWalletForwardLeg.updateMany({
          where: { id: member.id, status: { notIn: FINISHED } },
          data: {
            status: 'SUCCEEDED',
            forwardedAmountMsats: forwarded,
            routingFeeMsats: fee,
            routingReserveMsats: reserve,
            unusedRoutingReserveMsats: unused,
            routingFeeOverageMsats: fee > reserve ? fee - reserve : BigInt(0),
            destinationShortfallMsats: planned - forwarded,
            lastError: null,
            completedAt
          }
        })
        if (completed.count === 0) {
          finished.push(member)
        } else if (unused > BigInt(0) && !member.residual) {
          residuals.push({
            receiptId: member.receiptId,
            destination: member.destination,
            amountMsats: unused
          })
        }
      }
      return (
        (await markAlsoPaid(tx, attempt.id, finished)) ||
        finished.length < covered.length
      )
    },
    { timeout: 30_000 }
  )
  if (!changed) return
  await carryUnusedReserve(attempt.legId, residuals)
  await refreshReceipts(covered, currentReceiptId)
}

async function refreshReceipts(
  legs: RemoteWalletForwardLeg[],
  currentReceiptId: string | null
): Promise<void> {
  for (const receiptId of new Set(legs.map(leg => leg.receiptId))) {
    if (receiptId !== currentReceiptId) {
      await finalizeReceipt(receiptId, null, null)
    }
  }
}

/**
 * Leaves word on the legs that another payment had completed, or that the owner
 * had replaced, when this one went through. Both proofs stay on their attempts.
 * Whether any word was new.
 */
async function markAlsoPaid(
  tx: Prisma.TransactionClient,
  attemptId: string,
  finished: RemoteWalletForwardLeg[]
): Promise<boolean> {
  if (finished.length === 0) return false
  const others = (await loadAttempts(finished, tx)).filter(
    other => other.id !== attemptId && other.status === 'SUCCEEDED'
  )
  const marked = await tx.remoteWalletForwardLeg.updateMany({
    where: {
      AND: [
        { OR: [{ lastError: null }, { lastError: { not: ALSO_PAID_ERROR } }] },
        {
          OR: [
            {
              id: {
                in: finished
                  .filter(leg => others.some(other => covers(other, leg)))
                  .map(leg => leg.id)
              },
              status: 'SUCCEEDED'
            },
            {
              id: { in: finished.map(leg => leg.id) },
              status: 'SUPERSEDED'
            }
          ]
        }
      ]
    },
    data: { lastError: ALSO_PAID_ERROR }
  })
  if (marked.count === 0) return false
  logger.error(
    { remoteWalletForwardAttemptId: attemptId, legs: marked.count },
    'remote_wallet_forwarding.another_payment_settled'
  )
  reportError(
    'remote_wallet_forwarding.another_payment_settled',
    'forwarding-reconcile'
  )
  return true
}

/**
 * An unused routing reserve is money the destination is still owed. Park it on
 * a residual leg so the next batch to the same destination picks it up instead
 * of leaving it stranded in the source wallet.
 */
async function carryUnusedReserve(
  anchorId: string,
  residuals: Array<{
    receiptId: string
    destination: string
    amountMsats: bigint
  }>
): Promise<void> {
  if (residuals.length === 0) return
  const byDestination = new Map<string, { receiptId: string; total: bigint }>()
  for (const residual of residuals) {
    const current = byDestination.get(residual.destination)
    byDestination.set(residual.destination, {
      receiptId: current?.receiptId ?? residual.receiptId,
      total: (current?.total ?? BigInt(0)) + residual.amountMsats
    })
  }
  for (const [destination, { receiptId, total }] of byDestination) {
    try {
      await prisma.$transaction(async tx => {
        const receipt = await tx.remoteWalletForwardReceipt.findUnique({
          where: { id: receiptId },
          select: { actionId: true }
        })
        if (!receipt) return
        // One open residual leg per destination keeps the carry bounded no
        // matter how many forwards run.
        const open = await tx.remoteWalletForwardLeg.findFirst({
          where: {
            destination,
            residual: true,
            status: 'READY',
            receipt: { actionId: receipt.actionId }
          },
          orderBy: { createdAt: 'asc' }
        })
        if (open) {
          await tx.remoteWalletForwardLeg.update({
            where: { id: open.id },
            data: {
              requestedAmountMsats: open.requestedAmountMsats + total,
              nextRetryAt: new Date()
            }
          })
          return
        }
        const last = await tx.remoteWalletForwardLeg.findFirst({
          where: { receiptId },
          orderBy: { position: 'desc' },
          select: { position: true }
        })
        await tx.remoteWalletForwardLeg.create({
          data: {
            receiptId,
            position: (last?.position ?? -1) + 1,
            destination,
            allocationBps: 0,
            requestedAmountMsats: total,
            residual: true,
            lastError: FORWARDING_AMOUNT_TOO_SMALL_ERROR
          }
        })
      })
    } catch (error) {
      // Losing the carry must never undo a settled forwarding batch.
      logger.warn(
        { err: error, batchAnchorId: anchorId, destination },
        'remote_wallet_forwarding.residual_carry_failed'
      )
    }
  }
}

async function finalizeReceipt(
  id: string,
  workerId: string | null,
  receiptLastError: string | null,
  paused = false
): Promise<boolean> {
  const all = await prisma.remoteWalletForwardLeg.findMany({
    where: { receiptId: id }
  })
  const legs = all.filter(leg => leg.status !== 'SUPERSEDED')
  const succeeded = legs.filter(leg => leg.status === 'SUCCEEDED')
  const forwarded = succeeded.reduce(
    (sum, leg) => sum + (leg.forwardedAmountMsats ?? BigInt(0)),
    BigInt(0)
  )
  const routing = succeeded.reduce(
    (sum, leg) => sum + (leg.routingFeeMsats ?? BigInt(0)),
    BigInt(0)
  )
  const routingReserve = legs.reduce(
    (sum, leg) => sum + leg.routingReserveMsats,
    BigInt(0)
  )
  const unusedRoutingReserve = succeeded.reduce(
    (sum, leg) => sum + leg.unusedRoutingReserveMsats,
    BigInt(0)
  )
  const routingFeeOverage = succeeded.reduce(
    (sum, leg) => sum + leg.routingFeeOverageMsats,
    BigInt(0)
  )
  const shortfall = succeeded.reduce(
    (sum, leg) => sum + leg.destinationShortfallMsats,
    BigInt(0)
  )
  // Residual legs carry an unused reserve forward; they owe the destination
  // real money but must not hold the originating receipt open forever.
  const settlementLegs = legs.filter(leg => !leg.residual)
  const complete =
    settlementLegs.length > 0 &&
    settlementLegs.every(leg => leg.status === 'SUCCEEDED')
  const inFlight = legs.some(
    leg => leg.status === 'PENDING' || leg.status === 'UNKNOWN'
  )
  const waiting = settlementLegs.some(leg => leg.status === 'READY')
  const status = complete
    ? 'COMPLETED'
    : succeeded.length > 0
      ? 'PARTIAL'
      : inFlight
        ? 'FORWARDING'
        : 'BLOCKED'
  const lastError = complete
    ? all.some(leg => leg.lastError === ALSO_PAID_ERROR)
      ? ALSO_PAID_ERROR
      : null
    : (firstLegError(settlementLegs) ??
      (waiting && !paused
        ? FORWARDING_AMOUNT_TOO_SMALL_ERROR
        : settlementLegs.length === 0 || paused
          ? (receiptLastError ?? FORWARDING_AMOUNT_TOO_SMALL_ERROR)
          : null))
  const updated = await prisma.remoteWalletForwardReceipt.updateMany({
    where: workerId
      ? { id, leaseOwner: workerId }
      : {
          id,
          OR: [{ leaseOwner: null }, { leaseExpiresAt: { lt: new Date() } }]
        },
    data: {
      status,
      forwardedAmountMsats: forwarded,
      routingFeeMsats: routing,
      routingReserveMsats: routingReserve,
      unusedRoutingReserveMsats: unusedRoutingReserve,
      routingFeeOverageMsats: routingFeeOverage,
      shortfallMsats: shortfall,
      lastError,
      nextRetryAt: new Date(Date.now() + RETRY_MS),
      completedAt: complete ? new Date() : null,
      leaseOwner: null,
      leaseExpiresAt: null
    }
  })
  if (updated.count === 0) {
    // Another worker holds the lease; it will finalize on its own pass. Logged
    // because a persistent stream of these means leases are not being released.
    logger.debug(
      { remoteWalletForwardReceiptId: id, workerId },
      'remote_wallet_forwarding.finalize_skipped_leased'
    )
  }
  if (complete && updated.count > 0) {
    const deliveryIds = await enqueueForwardedReceiptNotifications(id)
    if (deliveryIds.length > 0) {
      try {
        await reconcileRemoteWalletNotifications({ ids: deliveryIds })
      } catch (error) {
        // The journal is already durable; notification transport must never
        // roll back or mask a successful Lightning forwarding receipt.
        logger.warn(
          { err: error, remoteWalletForwardReceiptId: id },
          'remote_wallet_notification.reconcile_deferred'
        )
      }
    }
  }
  return complete
}

async function markAttempt(
  id: string,
  status: 'PENDING' | 'UNKNOWN',
  errorCode: string,
  errorMessage: string | null
): Promise<void> {
  await prisma.remoteWalletForwardAttempt.updateMany({
    where: { id, status: { in: ['PENDING', 'UNKNOWN', 'REJECTED'] } },
    data: { status, errorCode, errorMessage, resolvedAt: null }
  })
}

async function closeAttempt(
  id: string,
  data: ReturnType<typeof rejection>
): Promise<void> {
  await prisma.remoteWalletForwardAttempt.updateMany({
    where: { id, status: { in: ['PENDING', 'UNKNOWN', 'REJECTED'] } },
    data
  })
}

async function release(
  id: string,
  workerId: string,
  status: RemoteWalletForwardReceipt['status'],
  lastError: string | null
): Promise<void> {
  await prisma.remoteWalletForwardReceipt.updateMany({
    where: { id, leaseOwner: workerId },
    data: {
      status,
      lastError,
      nextRetryAt: new Date(Date.now() + RETRY_MS),
      leaseOwner: null,
      leaseExpiresAt: null
    }
  })
}

async function releaseActionLease(
  receiptId: string,
  workerId: string
): Promise<void> {
  await prisma.remoteWalletReceiveAction.updateMany({
    where: {
      leaseOwner: workerId,
      receipts: { some: { id: receiptId } }
    },
    data: { leaseOwner: null, leaseExpiresAt: null }
  })
}

const INSUFFICIENT_BALANCE_PHRASES = [
  'insufficient balance',
  'insufficient funds',
  'not enough balance',
  'not enough funds',
  'balance too low'
]

function isInsufficientBalance(
  attempt: Pick<
    RemoteWalletForwardAttempt,
    'status' | 'errorCode' | 'errorMessage'
  > | null
): boolean {
  if (attempt?.status !== 'REJECTED') return false
  if (
    attempt.errorCode?.toUpperCase().replaceAll(' ', '_') ===
    'INSUFFICIENT_BALANCE'
  ) {
    return true
  }
  const message = attempt.errorMessage?.toLowerCase() ?? ''
  return INSUFFICIENT_BALANCE_PHRASES.some(phrase => message.includes(phrase))
}

function nextRoutingReserve(
  requestedAmountMsats: bigint,
  previous: Pick<RemoteWalletForwardAttempt, 'routingReserveMsats'> | null
): bigint {
  const base = calculateRoutingReserve(requestedAmountMsats).routingReserveMsats
  if (!previous) return base
  const increased =
    previous.routingReserveMsats > BigInt(0)
      ? previous.routingReserveMsats * BigInt(2)
      : base
  // A doubled reserve is not sat-aligned with the requested amount any more.
  return absorbSubSatRemainder(
    requestedAmountMsats,
    increased >= requestedAmountMsats
      ? requestedAmountMsats
      : increased > base
        ? increased
        : base
  )
}

function walletConfig(receipt: Pick<ReceiptWithRelations, 'wallet'>): {
  connectionString: string
} {
  if (receipt.wallet.type !== 'NWC')
    throw new Error('Forwarding wallet is not NWC')
  return decryptRemoteWalletConfig(
    receipt.wallet.id,
    receipt.wallet.type,
    receipt.wallet.config
  ) as { connectionString: string }
}

function firstLegError(legs: RemoteWalletForwardLeg[]): string | null {
  return legs.find(leg => leg.lastError)?.lastError ?? null
}

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    ((error as { code?: string }).code === 'P2002' ||
      (error as { code?: string }).code === '23505')
  )
}
