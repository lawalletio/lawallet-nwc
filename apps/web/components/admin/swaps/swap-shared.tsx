'use client'

import {
  BadgeCheck,
  Bitcoin,
  Building2,
  Check,
  CircleDollarSign,
  Hourglass,
  X,
  Zap
} from 'lucide-react'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import {
  isClosedUnchecked,
  isPaidButClosed
} from '@/lib/integrations/swap-provider'
import {
  type PayinTx,
  type SwapNetwork,
  isUsdtNetwork,
  usdtNetworkLabel
} from './onchain-pay'

export type SwapProvider = 'bullbitcoin' | 'wapu'

export const PROVIDER_NAMES: Record<SwapProvider, string> = {
  bullbitcoin: 'Bull Bitcoin',
  wapu: 'Wapu'
}

/** How long the bank transfer takes once paid, when the provider states it. */
export const PROVIDER_ETA: Partial<Record<SwapProvider, string>> = {
  wapu: '5–120 min'
}

/** `GET /api/wallet/alias/[query]`. */
export interface BankAccount {
  cvu: string
  alias: string | null
  bank: string
  icon: string | null
  owners: { type: 'F' | 'J'; cuit: string; name: string }[]
}

/** `GET /api/wallet/swaps/quote`. */
export interface SwapQuote {
  provider: SwapProvider
  sats: number | null
  arsPerBtc: number | null
  minArs: number | null
  error?: string
}

/** Swap DTO (`/api/wallet/swaps*`). */
export interface Swap {
  id: string
  provider: SwapProvider
  externalId: string
  destination: string
  holderName: string | null
  amountArs: number
  /** Sats to pay; 0 for a USDT order. */
  amountSats: number
  /** USDT to deposit (USDT orders only). */
  amountUsdt: number | null
  network: SwapNetwork
  /** Lightning pay-in; null for on-chain orders. */
  bolt11: string | null
  paymentHash: string | null
  /** On-chain (BTC/USDT) deposit address; BTC BIP21 URI (may carry `pj=`). */
  payinAddress: string | null
  bip21: string | null
  /** USDT orders: the deposit seen on chain, before Wapu confirms it. */
  payinTx: PayinTx | null
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'EXPIRED' | 'CANCELED'
  providerStatus: string | null
  receiptUrl: string | null
  expiresAt: string | null
  paidAt: string | null
  createdAt: string
  updatedAt: string
}

/**
 * What the user should read for a swap. The server only knows PENDING until
 * the provider settles, so `paidAt` + `expiresAt` split it further.
 */
export type SwapPhase =
  'awaiting' | 'expired' | 'canceled' | 'transferring' | 'completed' | 'failed'

export function swapPhase(swap: Swap, now = Date.now()): SwapPhase {
  if (swap.status === 'COMPLETED') return 'completed'
  if (swap.status === 'FAILED') return 'failed'
  if (swap.status === 'EXPIRED') return 'expired'
  if (swap.status === 'CANCELED') return 'canceled'
  if (swap.paidAt || isPaidButClosed(swap)) return 'transferring'
  // A deposit seen on chain outlives the deadline: it only needs confirming.
  if (swap.payinTx) return 'awaiting'
  if (swap.expiresAt && Date.parse(swap.expiresAt) < now) return 'expired'
  return 'awaiting'
}

/** What we know about the payment of an order nobody has proven paid. */
export function unpaidNote(swap: Swap, phase: SwapPhase): string | undefined {
  if (swap.payinTx) return 'Deposit seen, not confirmed'
  if (isClosedUnchecked(swap)) return 'Could not be checked'
  if (phase !== 'expired' && phase !== 'canceled') return undefined
  return swap.status === 'PENDING'
    ? 'Checking for a payment'
    : 'No payment seen'
}

export const PHASE_LABEL: Record<SwapPhase, string> = {
  awaiting: 'Awaiting payment',
  expired: 'Expired',
  canceled: 'Canceled',
  transferring: 'Transfer in progress',
  completed: 'Delivered',
  failed: 'Failed'
}

const PHASE_VARIANT: Record<SwapPhase, NonNullable<BadgeProps['variant']>> = {
  awaiting: 'secondary',
  expired: 'outline',
  canceled: 'outline',
  transferring: 'tone',
  completed: 'success',
  failed: 'destructive'
}

/** Status pill: the state colour always comes with its word (and a mark). */
export function PhaseBadge({ phase }: { phase: SwapPhase }) {
  return (
    <Badge
      variant={PHASE_VARIANT[phase]}
      className={cn(
        'shrink-0 [&_svg]:size-3',
        (phase === 'expired' || phase === 'canceled') && 'text-muted-foreground'
      )}
    >
      {phase === 'completed' && <Check strokeWidth={3} aria-hidden />}
      {phase === 'failed' && <X strokeWidth={3} aria-hidden />}
      {PHASE_LABEL[phase]}
    </Badge>
  )
}

/** Pesos, currency after the number: "10.000 ARS". */
export const formatArs = (n: number) =>
  `${n.toLocaleString('es-AR', { maximumFractionDigits: 2 })} ARS`

export const formatSats = (n: number) => `${n.toLocaleString('en-US')} sats`

/** sats/ARS ticker — "1 sat = 1,2345 ARS" — from an ARS per sat price. */
export const formatSatRate = (arsPerSat: number) =>
  arsPerSat > 0
    ? `1 sat = ${arsPerSat.toLocaleString('es-AR', {
        minimumFractionDigits: 4,
        maximumFractionDigits: 4
      })} ARS`
    : '—'

/** sats/ARS ticker from an order's amount pair. */
export const formatRate = (ars: number, sats: number) =>
  sats > 0 ? formatSatRate(ars / sats) : '—'

/** What the order costs the user: "12,345 sats" or "7.13 USDT". */
export const formatPayin = (swap: Pick<Swap, 'amountSats' | 'amountUsdt'>) =>
  swap.amountUsdt != null
    ? `${swap.amountUsdt} USDT`
    : formatSats(swap.amountSats)

/** Rate row for an order: per sat, or per USDT. */
export const formatSwapRate = (
  swap: Pick<Swap, 'amountArs' | 'amountSats' | 'amountUsdt'>
) =>
  swap.amountUsdt
    ? `1 USDT = ${formatArs(swap.amountArs / swap.amountUsdt)}`
    : formatRate(swap.amountArs, swap.amountSats)

/** "Lightning" / "On-chain" / "USDT · Polygon". */
export const railLabel = (network: SwapNetwork) =>
  isUsdtNetwork(network)
    ? `USDT · ${usdtNetworkLabel(network)}`
    : network === 'bitcoin'
      ? 'On-chain'
      : 'Lightning'

/**
 * The pay-in network as a chip: its symbol, its word and its own colour (an
 * element that names a network is the one place that colour appears).
 */
export function RailBadge({ network }: { network: SwapNetwork }) {
  const usdt = isUsdtNetwork(network)
  const Icon = usdt ? CircleDollarSign : network === 'bitcoin' ? Bitcoin : Zap
  return (
    <Badge
      variant="secondary"
      className={cn(
        '[&_svg]:size-3',
        usdt
          ? 'text-lw-tether-light'
          : network === 'bitcoin'
            ? 'text-lw-bitcoin-light'
            : 'text-lw-lightning-light'
      )}
    >
      <Icon aria-hidden />
      {railLabel(network)}
    </Badge>
  )
}

/** CUIT of a person (F) is XX-DNI-X; companies have no DNI. */
export function ownerDocument(owner?: BankAccount['owners'][number]) {
  if (!owner?.cuit) return null
  if (owner.type === 'F' && /^\d{11}$/.test(owner.cuit)) {
    return `DNI ${Number(owner.cuit.slice(2, 10)).toLocaleString('es-AR')}`
  }
  return `CUIT ${owner.cuit}`
}

/** Bank logo + verified owner + CBU, as resolved by the alias lookup. */
export function BankAccountCard({
  account,
  compact
}: {
  account: BankAccount
  compact?: boolean
}) {
  const owner = account.owners[0]
  const doc = ownerDocument(owner)
  return (
    // The bank leg lights itself in the bank's own neutral tone.
    <div
      data-tone="bank"
      className="lw-tint animate-pop overflow-hidden rounded-2xl"
    >
      <div className="flex items-center gap-3 px-4 py-3.5">
        <BankAvatar account={account} className="size-12" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[15px] font-semibold">
            <span className="truncate">{owner?.name || 'Unknown holder'}</span>
            <BadgeCheck
              className="size-4 shrink-0 text-success"
              aria-label="Verified holder"
            />
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {[doc, account.bank].filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>
      {!compact && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 border-t border-white/9 px-4 py-3 text-xs">
          <dt className="text-muted-foreground">CBU/CVU</dt>
          <dd className="truncate text-right font-mono">{account.cvu}</dd>
          {account.alias && (
            <>
              <dt className="text-muted-foreground">Alias</dt>
              <dd className="truncate text-right font-mono">{account.alias}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  )
}

export function BankAvatar({
  account,
  className
}: {
  account: Pick<BankAccount, 'icon' | 'bank'>
  className?: string
}) {
  return account.icon ? (
    // Bank logos come from the alias provider's CDN.
    <img
      src={account.icon}
      alt={account.bank}
      className={cn(
        'shrink-0 rounded-full bg-white object-contain p-1.5',
        className
      )}
    />
  ) : (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-white/8 text-muted-foreground',
        className
      )}
    >
      <Building2 className="size-5" aria-hidden />
    </span>
  )
}

/** Segmented progress bar for the wizard steps. */
export function StepBar({ active, total }: { active: number; total: number }) {
  return (
    <div className="flex items-center gap-1.5" aria-hidden>
      {Array.from({ length: total }).map((_, i) => (
        <span
          key={i}
          className="h-1 flex-1 overflow-hidden rounded-pill bg-white/10"
        >
          {/* Fills by transform, never by width. */}
          <span
            className={cn(
              'block h-full origin-left rounded-pill bg-primary transition-transform duration-300 ease-out',
              i <= active ? 'scale-x-100' : 'scale-x-0'
            )}
          />
        </span>
      ))}
    </div>
  )
}

/**
 * Stepper marker: done (success, with a check) / active (the tone, with one
 * quiet live dot) / pending (an empty rim) / failed. `live={false}` holds the
 * dot still when something else on screen is already the live signal.
 */
export function StepState({
  state,
  live = true
}: {
  state: 'done' | 'active' | 'pending' | 'failed'
  live?: boolean
}) {
  if (state === 'done') {
    return (
      <span className="flex size-6 shrink-0 animate-pop items-center justify-center rounded-full bg-success text-lw-night">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="m5 12.5 4.5 4.5L19 7.5"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    )
  }
  if (state === 'failed') {
    return (
      <span className="flex size-6 shrink-0 animate-pop items-center justify-center rounded-full bg-destructive text-destructive-foreground">
        <X className="size-3.5" strokeWidth={3} aria-hidden />
      </span>
    )
  }
  if (state === 'active') {
    return (
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/16 inset-ring-[1.5px] inset-ring-tone-light">
        <span
          className={cn(
            'size-2 rounded-full bg-tone-light',
            live && 'animate-pulse'
          )}
        />
      </span>
    )
  }
  return (
    <span className="size-6 shrink-0 rounded-full inset-ring-[1.5px] inset-ring-input" />
  )
}

export function SuccessMark() {
  return (
    <div className="swap-ring-pop">
      <svg width="76" height="76" viewBox="0 0 72 72" fill="none" aria-hidden>
        <circle cx="36" cy="36" r="26" className="fill-success/14" />
        <circle
          className="swap-check-circle stroke-success"
          cx="36"
          cy="36"
          r="26"
          strokeWidth="3"
          fill="none"
        />
        <path
          className="swap-check-mark stroke-success"
          d="M25 37.5 33 45.5 48 29"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
    </div>
  )
}

export function PendingMark() {
  return (
    <div className="swap-ring-pop flex size-[76px] items-center justify-center rounded-full bg-primary/14 text-tone-light">
      <Hourglass className="size-9" aria-hidden />
    </div>
  )
}

export function ErrorMark() {
  return (
    <div className="swap-ring-pop flex size-[76px] items-center justify-center rounded-full bg-danger/14 text-danger">
      <X className="size-10" strokeWidth={2.5} aria-hidden />
    </div>
  )
}
