import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/prisma'
import type { Prisma, VoucherTransfer } from '@/lib/generated/prisma'
import { fetchVoucherStatus } from '@/lib/vouchers/status'
import { TRANSFER_SETTLE_MS } from '@/lib/vouchers/transition'

/**
 * Everything needed to take delivery of a coupon from a given service, drawn
 * entirely from rows we already hold.
 */
export interface TransferService {
  claimUrl: string
  refreshUrl: string
  mintUrl: string | null
  name: string
  description: string | null
  imageUrl: string | null
  metadata: Prisma.InputJsonValue | null
  expiresAt: Date | null
}

/**
 * Resolve the coupon-manager service that signed an incoming transfer — from
 * **our own records**, never from the request.
 *
 * This is the security boundary of the whole transfer path, and it has to
 * clear a higher bar than "we have seen this pubkey before".
 *
 * A 20402 signature proves integrity, not authenticity: anyone can generate a
 * keypair, sign a flawless voucher for "$500 off at RealShop", and stand up a
 * service that reports it valid forever. Worse, a coupon is a bearer token —
 * so an attacker can *legitimately obtain* one genuine voucher signed by a
 * real CMS and deposit it here with `refreshUrl` pointing at themselves. If
 * any stored row could establish a service's endpoint, that one relayed
 * deposit would redirect the next inbound transfer's bearer nonce straight to
 * the attacker.
 *
 * So the endpoint is only trusted from a row the service **authenticated
 * itself** to write: `depositedBy` is the NIP-98 signer of the deposit, and
 * requiring it to equal `servicePubkey` means the CMS proved possession of
 * its own key in the same request that supplied the URLs. A relayer cannot
 * forge that without the service's key, which is the trust ceremony this
 * needs and the reason no separate registry is required.
 *
 * Consequences worth knowing:
 *   - A service that only ever mints through third-party minters must
 *     self-deposit at least once before its coupons can be transferred.
 *   - A coupon from a service this instance has never seen cannot arrive by
 *     transfer at all. That is the correct answer, not a gap.
 *
 * A prior row also supplies presentation fields, but only as a fallback: the
 * refresh response is mint-shaped and describes the actual replacement, so
 * `cb/actions/voucher.ts` prefers it and only falls back here when the
 * service says nothing. A fallback can therefore surface a sibling coupon's
 * name — acceptable, since the alternative is letting the sender choose it.
 */
export async function resolveTransferService(input: {
  servicePubkey: string
  userId: string
}): Promise<TransferService | null> {
  // Self-deposited rows only. Prefer one this recipient already holds, then
  // any on the instance — both are equally authenticated, so the preference
  // is about picking the freshest relevant copy, not about trust.
  const where = {
    servicePubkey: input.servicePubkey,
    // The service signed the deposit that carried these URLs.
    depositedBy: input.servicePubkey,
    refreshUrl: { not: null }
  } as const

  const known =
    (await prisma.voucher.findFirst({
      where: { ...where, userId: input.userId },
      orderBy: { createdAt: 'desc' }
    })) ??
    (await prisma.voucher.findFirst({
      where,
      orderBy: { createdAt: 'desc' }
    }))

  if (!known?.refreshUrl) return null

  return {
    claimUrl: known.claimUrl,
    refreshUrl: known.refreshUrl,
    mintUrl: known.mintUrl,
    name: known.name,
    description: known.description,
    imageUrl: known.imageUrl,
    metadata: (known.metadata ?? null) as Prisma.InputJsonValue | null,
    expiresAt: known.expiresAt
  }
}

/**
 * Take the journal row that entitles `userId` to swap `oldNonce`, or return
 * null when somebody else holds it.
 *
 * Call it right before the swap and swap only with what it returns. Every path
 * stamps `createdAt` before the request leaves, so the row always tells whose
 * swap may be in flight and since when. That is what lets the row change hands:
 *
 * - The same recipient retries under the same key, so the service replays its
 *   answer instead of swapping twice.
 * - Another recipient takes over only an attempt older than
 *   `TRANSFER_SETTLE_MS`, only if the service says the nonce was never swapped,
 *   and only if the first recipient has not retried since. They get a key of
 *   their own: the old one could replay a swap made for the first recipient.
 */
export async function claimTransfer(input: {
  existing: VoucherTransfer | null
  userId: string
  servicePubkey: string
  oldNonce: string
  claimUrl: string
}): Promise<{ id: string; idempotencyKey: string } | null> {
  const { existing, userId, servicePubkey, oldNonce, claimUrl } = input

  if (!existing) {
    try {
      return await prisma.voucherTransfer.create({
        data: {
          userId,
          servicePubkey,
          oldNonce,
          idempotencyKey: randomUUID(),
          createdAt: new Date()
        }
      })
    } catch (err) {
      // A concurrent delivery of the same nonce wrote its row first.
      if ((err as { code?: string } | null)?.code === 'P2002') return null
      throw err
    }
  }

  if (existing.userId === userId) {
    const { count } = await prisma.voucherTransfer.updateMany({
      where: { id: existing.id, userId, completedAt: null },
      data: { createdAt: new Date() }
    })
    return count === 1 ? existing : null
  }

  if (Date.now() - existing.createdAt.getTime() < TRANSFER_SETTLE_MS) {
    return null
  }
  const report = await fetchVoucherStatus({ claimUrl, nonce: oldNonce }).catch(
    () => null
  )
  if (report?.status !== 'MINTED') return null

  const idempotencyKey = randomUUID()
  const { count } = await prisma.voucherTransfer.updateMany({
    where: {
      id: existing.id,
      userId: existing.userId,
      completedAt: null,
      createdAt: existing.createdAt
    },
    data: { userId, idempotencyKey, createdAt: new Date() }
  })
  return count === 1 ? { id: existing.id, idempotencyKey } : null
}
