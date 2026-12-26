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

type LegRef = Pick<
  RemoteWalletForwardLeg,
  'id' | 'batchAnchorId' | 'receiptId' | 'destination' | 'createdAt'
>
/** An attempt with every leg that it may pay. */
export type LoadedAttempt = RemoteWalletForwardAttempt & { mayCover: string[] }

/** Dates closer than this may come from two servers whose clocks disagree. */
const COMPARABLE_DATES_MS = 60_000

export function covers(
  attempt: Pick<LoadedAttempt, 'mayCover'>,
  leg: Pick<LegRef, 'id'>
): boolean {
  return attempt.mayCover.includes(leg.id)
}

/**
 * The attempts that may cover any of these legs. An attempt older than the
 * column may cover any leg for its destination that was there when it was sent:
 * a batch could be taken apart while its payment was still unknown.
 */
export function attemptsCovering(legs: LegRef[]) {
  const oldest = new Map<string, LegRef>()
  for (const leg of legs) {
    const known = oldest.get(leg.destination)
    if (!known || leg.createdAt < known.createdAt) {
      oldest.set(leg.destination, leg)
    }
  }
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
      },
      ...[...oldest.values()].map(leg => ({
        coveredLegIds: { isEmpty: true },
        createdAt: {
          gte: new Date(leg.createdAt.getTime() - COMPARABLE_DATES_MS)
        },
        leg: {
          destination: leg.destination,
          receipt: { action: { receipts: { some: { id: leg.receiptId } } } }
        }
      }))
    ]
  } satisfies Prisma.RemoteWalletForwardAttemptWhereInput
}

/** Every attempt that may cover any of these legs, in no particular order. */
export async function loadAttempts(
  legs: LegRef[],
  db: Prisma.TransactionClient = prisma
): Promise<LoadedAttempt[]> {
  const rows = await db.remoteWalletForwardAttempt.findMany({
    where: attemptsCovering(legs)
  })
  const attempts: LoadedAttempt[] = []
  for (const row of rows) {
    const coveredLegIds = (await coveredLegs(row, db)) ?? []
    const mayCover =
      coveredLegIds.length > 0
        ? coveredLegIds
        : (await possibleLegs(row, db)).map(leg => leg.id)
    attempts.push({ ...row, coveredLegIds, mayCover })
  }
  return attempts.filter(attempt => legs.some(leg => covers(attempt, leg)))
}

/** The legs that an attempt whose legs nobody can tell may have paid. */
export async function possibleLegs(
  attempt: RemoteWalletForwardAttempt,
  db: Prisma.TransactionClient = prisma
): Promise<RemoteWalletForwardLeg[]> {
  const { destination, receipt } =
    await db.remoteWalletForwardLeg.findUniqueOrThrow({
      where: { id: attempt.legId },
      select: { destination: true, receipt: { select: { actionId: true } } }
    })
  return db.remoteWalletForwardLeg.findMany({
    where: {
      OR: [
        { id: attempt.legId },
        { batchAnchorId: attempt.legId },
        {
          destination,
          receipt,
          status: { not: 'SUCCEEDED' },
          createdAt: {
            lte: new Date(attempt.createdAt.getTime() + COMPARABLE_DATES_MS)
          }
        }
      ]
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  })
}

/**
 * The legs an attempt pays, or null when nobody can tell. On an older row it
 * is worked out once and stored: legs join a batch only when an attempt is
 * made for it, so the latest attempt covers the whole batch. For an earlier
 * one there are only the dates, and they have to agree with what was sent. A
 * batch that its first leg has left was taken apart: nothing is known then.
 */
export async function coveredLegs(
  attempt: RemoteWalletForwardAttempt,
  db: Prisma.TransactionClient = prisma
): Promise<string[] | null> {
  if (attempt.coveredLegIds.length > 0) return attempt.coveredLegIds
  const batch = await db.remoteWalletForwardLeg.findMany({
    where: { batchAnchorId: attempt.legId }
  })
  const later = await db.remoteWalletForwardAttempt.findFirst({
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
  const certain =
    legs.some(leg => leg.id === attempt.legId) &&
    (later
      ? difference === BigInt(0) &&
        batch.every(
          leg =>
            legs.includes(leg) ||
            leg.createdAt.getTime() > sentAt + COMPARABLE_DATES_MS
        )
      : difference >= BigInt(0) &&
        difference <= BigInt(MAX_DESTINATION_INVOICE_SHORTFALL_MSATS))
  if (!certain) return null
  const coveredLegIds = legs.map(leg => leg.id)
  await db.remoteWalletForwardAttempt.updateMany({
    where: { id: attempt.id },
    data: { coveredLegIds }
  })
  return coveredLegIds
}
