import type {
  Prisma,
  RemoteWalletForwardAttempt,
  RemoteWalletForwardLeg,
  RemoteWalletForwardLegStatus
} from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import { MAX_DESTINATION_INVOICE_SHORTFALL_MSATS } from '@/lib/proxy/money'

/**
 * Which legs an attempt pays. It is written on the attempt before it is sent,
 * because the batch can change afterwards: legs join it, are paid by another
 * attempt or are replaced by their owner. A leg may be paid only when every
 * attempt that covers it is ruled out, and an attempt that settled completes
 * the legs it covers and no other.
 */

/**
 * Statuses no late answer may undo. A superseded leg's replacements already
 * carry its money.
 */
export const FINISHED: RemoteWalletForwardLegStatus[] = [
  'SUCCEEDED',
  'SUPERSEDED'
]

type LegRef = Pick<RemoteWalletForwardLeg, 'id' | 'batchAnchorId'>
type AttemptRef = Pick<RemoteWalletForwardAttempt, 'legId' | 'coveredLegIds'>

/** An attempt older than the column covers what its batch may have held. */
export function covers(attempt: AttemptRef, leg: LegRef): boolean {
  return attempt.coveredLegIds.length > 0
    ? attempt.coveredLegIds.includes(leg.id)
    : attempt.legId === leg.id || attempt.legId === leg.batchAnchorId
}

/** `covers`, as a filter: the attempts that cover any of these legs. */
export function attemptsCovering(legs: LegRef[]) {
  return {
    OR: [
      { coveredLegIds: { hasSome: legs.map(leg => leg.id) } },
      {
        coveredLegIds: { isEmpty: true },
        legId: {
          in: legs.flatMap(leg =>
            leg.batchAnchorId ? [leg.id, leg.batchAnchorId] : [leg.id]
          )
        }
      }
    ]
  } satisfies Prisma.RemoteWalletForwardAttemptWhereInput
}

/** Every attempt that covers any of these legs, in no particular order. */
export async function loadAttempts(
  legs: LegRef[]
): Promise<RemoteWalletForwardAttempt[]> {
  const attempts = await prisma.remoteWalletForwardAttempt.findMany({
    where: attemptsCovering(legs)
  })
  for (const attempt of attempts) {
    attempt.coveredLegIds = (await coveredLegs(attempt)) ?? []
  }
  return attempts.filter(attempt => legs.some(leg => covers(attempt, leg)))
}

/** Dates closer than this may come from two servers whose clocks disagree. */
const COMPARABLE_DATES_MS = 60_000

/**
 * The legs an attempt pays, or null when nobody can tell. On an older row it
 * is worked out once and stored: legs join a batch only when an attempt is
 * made for it, so the latest attempt covers the whole batch. For an earlier
 * one there are only the dates, and they have to agree with what was sent.
 */
export async function coveredLegs(
  attempt: RemoteWalletForwardAttempt
): Promise<string[] | null> {
  if (attempt.coveredLegIds.length > 0) return attempt.coveredLegIds
  const batch = await prisma.remoteWalletForwardLeg.findMany({
    where: { OR: [{ id: attempt.legId }, { batchAnchorId: attempt.legId }] }
  })
  const later = await prisma.remoteWalletForwardAttempt.findFirst({
    where: { legId: attempt.legId, attemptNo: { gt: attempt.attemptNo } },
    select: { id: true }
  })
  const sentAt = attempt.createdAt.getTime()
  const legs = later
    ? batch.filter(leg => leg.createdAt.getTime() <= sentAt)
    : batch
  const difference =
    legs.reduce((sum, leg) => sum + leg.requestedAmountMsats, BigInt(0)) -
    attempt.routingReserveMsats -
    attempt.amountMsats
  const certain = later
    ? difference === BigInt(0) &&
      legs.some(leg => leg.id === attempt.legId) &&
      batch.every(
        leg =>
          legs.includes(leg) ||
          leg.createdAt.getTime() > sentAt + COMPARABLE_DATES_MS
      )
    : difference >= BigInt(0) &&
      difference <= BigInt(MAX_DESTINATION_INVOICE_SHORTFALL_MSATS)
  if (legs.length === 0 || !certain) return null
  const coveredLegIds = legs.map(leg => leg.id)
  await prisma.remoteWalletForwardAttempt.updateMany({
    where: { id: attempt.id },
    data: { coveredLegIds }
  })
  return coveredLegIds
}
