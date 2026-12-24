import { createHash } from 'node:crypto'
import type {
  CardPaymentAttempt,
  CardPaymentTransport
} from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import type { PayInvoiceResult } from '@/lib/wallet/drivers'

const UNRESOLVED_STATUSES = ['PENDING', 'UNKNOWN'] as const

/**
 * `errorCode` of an UNKNOWN attempt whose wallet answered with an error that
 * does not prove the payment failed. The invoice reached the wallet, so it is
 * never submitted again and only the wallet is asked from here on. It has to
 * live on the row: the listener prunes its own copy of the answer, and may be
 * down or gone when the attempt is resolved.
 */
export const WALLET_ERROR_UNPROVEN = 'WALLET_ERROR_UNPROVEN'

/** `errorCode` of an attempt closed because nothing was ever sent to the wallet. */
export const NOT_STARTED = 'NOT_STARTED'

// Spelled out because `not` alone never matches a NULL column.
const WITHOUT_WALLET_ERROR = {
  OR: [{ errorCode: null }, { errorCode: { not: WALLET_ERROR_UNPROVEN } }]
}

// `feesPaidMsats` is a 32-bit column and the wallet picks the number. A fee
// that does not fit must not stop the proof of payment from being stored.
const MAX_FEES_MSATS = 2_147_483_647

export function preimageMatchesPaymentHash(
  preimage: string,
  paymentHash: string
): boolean {
  // nosemgrep: regex_dos -- anchored fixed-length hex regex, linear time
  if (!/^[0-9a-f]{64}$/i.test(preimage)) return false
  return (
    createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') ===
    paymentHash.toLowerCase()
  )
}

/**
 * Resolve an attempt exactly once. The status predicate makes a late listener
 * response, webhook, callback retry and foreground request safe to race.
 *
 * A valid preimage is proof the invoice was paid, so it also settles an attempt
 * that is already REJECTED: proof outranks what the wallet reported before.
 * That case returns `'after_rejection'` (truthy, like any transition) so the
 * caller can raise it with `reportSettledAfterRejection`; the rejection's `errorCode` stays on the row
 * as the record of what the wallet first said.
 */
export async function succeedCardPaymentAttempt(
  attempt: Pick<CardPaymentAttempt, 'id' | 'paymentHash'>,
  result: PayInvoiceResult,
  fallbackTransport: CardPaymentTransport
): Promise<boolean | 'after_rejection'> {
  if (!preimageMatchesPaymentHash(result.preimage, attempt.paymentHash)) {
    throw new Error('Payment preimage does not match the invoice payment hash')
  }

  const transport = result.transport ?? fallbackTransport
  const where = { id: attempt.id, transport }
  const data = {
    status: 'SUCCEEDED' as const,
    transport,
    preimage: result.preimage.toLowerCase(),
    feesPaidMsats: Math.min(
      MAX_FEES_MSATS,
      Math.max(
        0,
        Math.trunc(result.feesPaidMsats ?? result.feesPaidSats * 1000)
      )
    ),
    resolvedAt: new Date()
  }
  const updated = await prisma.cardPaymentAttempt.updateMany({
    where: { ...where, status: { in: [...UNRESOLVED_STATUSES] } },
    data: { ...data, errorCode: null }
  })
  if (updated.count === 1) return true

  const late = await prisma.cardPaymentAttempt.updateMany({
    where: { ...where, status: 'REJECTED' },
    data
  })
  return late.count === 1 && 'after_rejection'
}

/**
 * Closes an unresolved attempt. `NOT_STARTED` never closes one whose wallet
 * answered (`WALLET_ERROR_UNPROVEN`): that one did reach the wallet.
 */
export async function rejectCardPaymentAttempt(
  attemptId: string,
  errorCode: string,
  transport?: CardPaymentTransport
): Promise<boolean> {
  const updated = await prisma.cardPaymentAttempt.updateMany({
    where: {
      id: attemptId,
      ...(transport ? { transport } : {}),
      status: { in: [...UNRESOLVED_STATUSES] },
      ...(errorCode === NOT_STARTED ? WITHOUT_WALLET_ERROR : {})
    },
    data: {
      status: 'REJECTED',
      ...(transport ? { transport } : {}),
      errorCode,
      resolvedAt: new Date()
    }
  })
  return updated.count === 1
}

/**
 * Leaves an unresolved attempt UNKNOWN with the reason. Never replaces
 * `WALLET_ERROR_UNPROVEN`: a slower request that knows less would send the
 * attempt back to the listener. Returns false then, as for a settled attempt.
 */
export async function markCardPaymentUnknown(
  attemptId: string,
  errorCode: string,
  transport?: CardPaymentTransport
): Promise<boolean> {
  const updated = await prisma.cardPaymentAttempt.updateMany({
    where: {
      id: attemptId,
      ...(transport ? { transport } : {}),
      status: { in: [...UNRESOLVED_STATUSES] },
      ...WITHOUT_WALLET_ERROR
    },
    data: {
      status: 'UNKNOWN',
      ...(transport ? { transport } : {}),
      errorCode
    }
  })
  return updated.count === 1
}

/**
 * Persist listener's explicit not_started hand-off before direct NWC runs.
 * PENDING only: an UNKNOWN attempt stays with the transport it has.
 */
export async function switchCardPaymentAttemptToDirect(
  attemptId: string
): Promise<boolean> {
  const updated = await prisma.cardPaymentAttempt.updateMany({
    where: {
      id: attemptId,
      transport: 'LISTENER',
      status: 'PENDING'
    },
    data: { transport: 'DIRECT', errorCode: null }
  })
  return updated.count === 1
}
