'use client'

import { Badge } from '@/components/ui/badge'
import type { VoucherStatus } from '@/lib/client/hooks/use-vouchers'

const LABELS: Record<
  VoucherStatus,
  {
    label: string
    variant: 'tone' | 'secondary' | 'outline' | 'destructive'
  }
> = {
  // "Available" rather than "Minted": the protocol word describes what the
  // service did, the user cares whether they can spend it.
  MINTED: { label: 'Available', variant: 'tone' },
  TRANSFER_PENDING: { label: 'Sending…', variant: 'outline' },
  // "Sent", not "Transferred": the user's mental model is a thing they gave
  // away, not a state machine transition.
  TRANSFERRED: { label: 'Sent', variant: 'secondary' },
  CLAIMED: { label: 'Redeemed', variant: 'secondary' },
  EXPIRED: { label: 'Expired', variant: 'outline' },
  VOIDED: { label: 'Voided', variant: 'destructive' }
}

export function VoucherStatusBadge({ status }: { status: VoucherStatus }) {
  const { label, variant } = LABELS[status] ?? LABELS.MINTED
  return <Badge variant={variant}>{label}</Badge>
}

/** Whether a voucher should render dimmed — it can no longer be spent here. */
export function isSpent(status: VoucherStatus): boolean {
  return status !== 'MINTED'
}

/**
 * Whether asking the coupon service can still change this voucher.
 *
 * Includes a send in flight: the refresh is what settles it when the
 * recipient's answer never came.
 */
export function canRefresh(status: VoucherStatus): boolean {
  return status === 'MINTED' || status === 'TRANSFER_PENDING'
}

/** What to say when the server skipped the check. */
export function uncheckedMessage(status: VoucherStatus): string {
  return status === 'TRANSFER_PENDING'
    ? 'Still being sent. Check again in a minute.'
    : 'Already up to date'
}

/**
 * Whether this voucher can still be handed to someone.
 *
 * Stricter than `!isSpent`: a send already in flight must not start a second
 * one, even though the coupon is technically still ours until it lands.
 */
export function canSend(voucher: {
  status: VoucherStatus
  refreshUrl: string | null
}): boolean {
  return voucher.status === 'MINTED' && Boolean(voucher.refreshUrl)
}
