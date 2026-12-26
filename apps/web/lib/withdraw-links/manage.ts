import { randomUUID } from 'node:crypto'
import type { WithdrawLink } from '@/lib/generated/prisma'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { prisma } from '@/lib/prisma'
import { loadOwnedRemoteWallet } from '@/lib/remote-wallets/owned'
import {
  WITHDRAW_LINK_MAX_LIFETIME_MS,
  WITHDRAW_LINK_MIN_LIFETIME_MS,
  type CreateWithdrawLinkRequest
} from '@/lib/validation/schemas'
import { driverForWallet } from '@/lib/wallet/drivers'
import { nwcWalletCanSend } from '@/lib/wallet/nwc-send-capability'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { notifyOwner } from './lifecycle'
import { canFundWithdrawLinks } from './source-wallet'
import { toOwnerDto, type WithdrawLinkDetailDto } from './status'
import {
  generateToken,
  hashToken,
  linkUrls,
  openToken,
  sealToken
} from './token'

/**
 * Creates a link bound to one of the caller's wallets. Moves no funds and
 * reserves nothing: the wallet pays only when a claim wins.
 */
export async function createWithdrawLink(
  userId: string,
  input: CreateWithdrawLinkRequest,
  origin: string
): Promise<WithdrawLinkDetailDto> {
  const expiresAt = new Date(input.expiresAt)
  const lifetime = expiresAt.getTime() - Date.now()
  if (lifetime < WITHDRAW_LINK_MIN_LIFETIME_MS) {
    throw new ValidationError('Expiry must be at least 5 minutes from now')
  }
  if (lifetime > WITHDRAW_LINK_MAX_LIFETIME_MS) {
    throw new ValidationError('Expiry must be within one year')
  }

  const wallet = await loadOwnedRemoteWallet(input.remoteWalletId, userId)
  if (wallet.status !== 'ACTIVE') {
    throw new ValidationError('This wallet is not active')
  }
  const { driver, config } = driverForWallet(wallet)
  if (!canFundWithdrawLinks(driver)) {
    throw new ValidationError(
      "This wallet type can't fund withdraw links: it can't look up payment outcomes"
    )
  }
  if (
    wallet.type === 'NWC' &&
    !(await nwcWalletCanSend({
      walletId: wallet.id,
      userId: wallet.userId,
      config
    }))
  ) {
    throw new ValidationError(
      "This wallet's connection can't send payments (no pay_invoice permission)"
    )
  }

  const id = randomUUID()
  const token = generateToken()
  const link = await prisma.$transaction(async tx => {
    // Held until the link commits, so an account merge or recovery moves the
    // wallet either before (refused here) or after (the link goes with it).
    const owned = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "RemoteWallet"
       WHERE "id" = ${wallet.id} AND "userId" = ${userId}
         FOR SHARE
    `
    if (owned.length === 0) throw new NotFoundError('Wallet not found')
    return tx.withdrawLink.create({
      data: {
        id,
        userId,
        walletId: wallet.id,
        amountSats: input.amountSats,
        description: input.description ?? null,
        expiresAt,
        tokenHash: hashToken(token),
        tokenEnc: sealToken(id, token)
      }
    })
  })
  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.WITHDRAW_LINK_CREATED,
    level: 'INFO',
    userId,
    message: `Withdraw link for ${input.amountSats} sats created`,
    metadata: { linkId: id, walletId: wallet.id, amountSats: input.amountSats }
  })
  notifyOwner(userId)
  return { ...toOwnerDto(link), ...linkUrls(origin, token) }
}

/** The caller's own link; anyone else's reads as missing (no id probing). */
export async function loadOwnedLink(
  id: string,
  userId: string
): Promise<WithdrawLink> {
  const link = await prisma.withdrawLink.findUnique({ where: { id } })
  if (!link || link.userId !== userId) {
    throw new NotFoundError('Withdraw link not found')
  }
  return link
}

export function toDetailDto(
  link: WithdrawLink,
  origin: string
): WithdrawLinkDetailDto {
  return {
    ...toOwnerDto(link),
    ...linkUrls(origin, openToken(link.id, link.tokenEnc))
  }
}

/**
 * Voids an unclaimed link. Only ACTIVE (idle) links: a PENDING claim's
 * payment may already be on its way, so it can't be taken back.
 */
export async function reclaimWithdrawLink(
  id: string,
  userId: string
): Promise<WithdrawLink> {
  const { count } = await prisma.withdrawLink.updateMany({
    where: { id, userId, status: 'ACTIVE' },
    data: { status: 'REVOKED', revokedAt: new Date() }
  })
  const link = await loadOwnedLink(id, userId)
  if (count === 0) {
    if (link.status === 'REVOKED') return link
    if (link.status === 'PENDING') {
      throw new ConflictError(
        'A claim is in progress. The link can be reclaimed only if that payment fails.'
      )
    }
    throw new ConflictError('This link was already paid')
  }
  logActivity.fireAndForget({
    category: 'NWC',
    event: ActivityEvent.WITHDRAW_LINK_RECLAIMED,
    level: 'INFO',
    userId,
    message: `Withdraw link for ${link.amountSats} sats reclaimed`,
    metadata: { linkId: id }
  })
  notifyOwner(userId)
  return link
}
