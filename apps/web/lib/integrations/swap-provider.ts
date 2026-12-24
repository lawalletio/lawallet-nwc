import type { UsdtNetwork } from '@lawallet-nwc/shared'
import type { SwapStatus } from '@/lib/generated/prisma'

/**
 * How the user pays the provider: a BOLT11, an on-chain BTC deposit, or a
 * USDT deposit on one of Wapu's EVM networks.
 */
export type SwapNetwork = 'lightning' | 'bitcoin' | UsdtNetwork

/** BTC → ARS off-ramp, implemented by Bull Bitcoin and Wapu. */
export interface SwapProvider {
  quote(amountArs: number): Promise<{
    /** Sats the user would pay for `amountArs`. */
    sats: number
    arsPerBtc: number
    /** Provider minimum in ARS, when known. */
    minArs: number | null
  }>
  createSell(input: {
    amountArs: number
    destination: string
    holderName?: string
    /**
     * Default 'lightning'. Only Bull Bitcoin takes 'bitcoin'; only Wapu
     * takes the USDT networks.
     */
    network?: SwapNetwork
    /** On-chain only: ask for a payjoin (BIP77) pay-in. */
    payjoin?: boolean
  }): Promise<{
    externalId: string
    /** Lightning pay-in. */
    bolt11?: string
    /** On-chain pay-in address, and its BIP21 URI (may carry `pj=`). */
    payinAddress?: string
    bip21?: string
    /** Sats to pay; 0 for a USDT order. */
    amountSats: number
    /** USDT to deposit (USDT networks only), Wapu fee included. */
    amountUsdt?: number
    providerStatus: string
    expiresAt: Date | null
  }>
  status(swap: {
    externalId: string
    network?: SwapNetwork
    amountArs: number
    createdAt: Date
  }): Promise<{
    status: SwapStatus
    providerStatus: string
    /** Set when the provider id changes (Wapu: deposit → fiat transfer). */
    externalId?: string
    receiptUrl?: string | null
    /** The provider has the sats (even if we never got the preimage). */
    paid?: boolean
    /**
     * The provider sees a pay-in it cannot rule out yet, short of `paid`.
     * Such an order must not be canceled or expired on our side.
     */
    payinStarted?: boolean
    /** The provider's own order deadline, when it states one. */
    expiresAt?: Date | null
  }>
  /** Credential/connectivity check for the admin Test button. */
  test(): Promise<string>
}

/** Map a raw provider status ("Completed"/"Canceled"/…) to ours. */
export function normalizeSwapStatus(raw?: string | null): SwapStatus {
  const s = (raw ?? '').toLowerCase()
  if (/complet|execut|paid|success|done|acredit/.test(s)) return 'COMPLETED'
  if (/expir/.test(s)) return 'EXPIRED'
  if (/cancel|fail|reject|error|reversed/.test(s)) return 'FAILED'
  return 'PENDING'
}

/**
 * A paid order the provider says is over without delivering. We keep it
 * PENDING, since the provider may still settle it, but someone has to look.
 */
export function isPaidButClosed(swap: {
  status: SwapStatus
  paidAt: Date | string | null
  providerStatus: string | null
}): boolean {
  return (
    swap.status === 'PENDING' &&
    !!swap.paidAt &&
    /^(EXPIRED|FAILED)$/.test(normalizeSwapStatus(swap.providerStatus))
  )
}

/** Provider amounts come in BTC or sats; always return sats. */
export function toSats(amount: number, currency: string): number {
  return /btc/i.test(currency)
    ? Math.round(amount * 100_000_000)
    : Math.round(amount)
}
