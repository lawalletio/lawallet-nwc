import type { WithdrawLink } from '@/lib/generated/prisma'
import type { WithdrawLinkEffectiveStatus } from '@/lib/validation/schemas'
import type { WithdrawLinkUrls } from './token'

/**
 * EXPIRED is derived, never stored: an ACTIVE link past its expiry. A PENDING
 * claim keeps its status past expiry — its payment may still settle, and a
 * settled link is PAID however late we learn it. An ACTIVE link with
 * `revokedAt` is a claim that a card recovery closed and the wallet then
 * released: revoked.
 */
export function effectiveStatus(
  link: Pick<WithdrawLink, 'status' | 'expiresAt' | 'revokedAt'>,
  now: number = Date.now()
): WithdrawLinkEffectiveStatus {
  if (link.status === 'ACTIVE' && link.revokedAt) return 'REVOKED'
  if (link.status === 'ACTIVE' && link.expiresAt.getTime() <= now) {
    return 'EXPIRED'
  }
  return link.status
}

export interface WithdrawLinkOwnerDto {
  id: string
  walletId: string
  amountSats: number
  description: string | null
  status: WithdrawLinkEffectiveStatus
  expiresAt: string
  createdAt: string
  claimedAt: string | null
  paidAt: string | null
  revokedAt: string | null
  paymentHash: string | null
  feesPaidSats: number | null
  lastError: string | null
}

export function toOwnerDto(
  link: WithdrawLink,
  now = Date.now()
): WithdrawLinkOwnerDto {
  return {
    id: link.id,
    walletId: link.walletId,
    amountSats: link.amountSats,
    description: link.description,
    status: effectiveStatus(link, now),
    expiresAt: link.expiresAt.toISOString(),
    createdAt: link.createdAt.toISOString(),
    claimedAt: link.claimedAt?.toISOString() ?? null,
    paidAt: link.paidAt?.toISOString() ?? null,
    revokedAt: link.revokedAt?.toISOString() ?? null,
    paymentHash: link.paymentHash,
    feesPaidSats: link.feesPaidSats,
    lastError: link.lastError
  }
}

export type WithdrawLinkDetailDto = WithdrawLinkOwnerDto & WithdrawLinkUrls

/**
 * Everything a bearer of the link may see. An allowlist on purpose: no wallet
 * id, owner, hash, invoice or error ever leaves through the public surface.
 */
export interface WithdrawLinkPublicDto {
  amountSats: number
  description: string | null
  status: WithdrawLinkEffectiveStatus
  expiresAt: string
  /** Lets the landing correct its countdown for client clock skew. */
  serverNow: string
  /** For external LUD-03 wallets (QR / "open in wallet"). */
  lnurl: string
}

export function toPublicDto(
  link: WithdrawLink,
  lnurl: string,
  now = Date.now()
): WithdrawLinkPublicDto {
  return {
    amountSats: link.amountSats,
    description: link.description,
    status: effectiveStatus(link, now),
    expiresAt: link.expiresAt.toISOString(),
    serverNow: new Date(now).toISOString(),
    lnurl
  }
}
