'use client'

import {
  Bitcoin,
  CircleCheck,
  CircleDollarSign,
  ExternalLink,
  ShieldCheck,
  TriangleAlert,
  Zap
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import type { UsdtNetwork } from '@lawallet-nwc/shared'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/ui/copy-button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { Alert } from '@/components/ui/alert'

export type SwapNetwork = 'lightning' | 'bitcoin' | UsdtNetwork

/** Wapu's USDT networks, in picker order (cheapest fees first). */
export const USDT_NETWORKS: { id: UsdtNetwork; label: string }[] = [
  { id: 'polygon', label: 'Polygon' },
  { id: 'arbitrum', label: 'Arbitrum' },
  { id: 'ethereum', label: 'Ethereum' }
]

export const isUsdtNetwork = (n: SwapNetwork): n is UsdtNetwork =>
  n !== 'lightning' && n !== 'bitcoin'

export const usdtNetworkLabel = (n: SwapNetwork) =>
  USDT_NETWORKS.find(x => x.id === n)?.label ?? n

/** A USDT deposit the server saw land on chain, before Wapu confirms it. */
export interface PayinTx {
  hash: string
  /** Total USDT received at the address. */
  amountUsdt: number
  confirmations: number
  explorerUrl: string
}

/** BTC amount for a sat count, trailing zeros trimmed ("0.0012"). */
export const satsToBtc = (sats: number) =>
  (sats / 1e8).toFixed(8).replace(/\.?0+$/, '')

/** Copy for the pickers/deposit card; English defaults (admin). */
export interface OnchainLabels {
  payWith: string
  lightning: string
  onchain: string
  payjoin: string
  payjoinHint: string
  sendExactly: string
  address: string
  amount: string
  scanHint: string
  payjoinOn: string
  usdt: string
  usdtNetwork: string
  usdtWarning: (network: string) => string
  usdtWatching: (network: string) => string
  usdtDetected: (amount: string, confirmations: number) => string
  usdtShort: (missing: string) => string
  usdtConfirming: string
  viewTx: string
}

export const ONCHAIN_LABELS_EN: OnchainLabels = {
  payWith: 'Pay with',
  lightning: 'Lightning',
  onchain: 'On-chain',
  payjoin: 'Use payjoin',
  payjoinHint:
    'Bull Bitcoin adds its own input to your transaction, which breaks common chain-analysis assumptions. Wallets without payjoin just send normally.',
  sendExactly: 'Send exactly this amount to the address below.',
  address: 'Address',
  amount: 'Amount',
  scanHint:
    'Scan with any Bitcoin wallet. This page updates once Bull Bitcoin sees the transaction.',
  payjoinOn: 'Payjoin enabled',
  usdt: 'USDT',
  usdtNetwork: 'Network',
  usdtWarning: network =>
    `Send only USDT on ${network} — other tokens or networks are lost. Wapu wires the pesos as soon as it lands; this page updates then.`,
  usdtWatching: network => `Watching ${network} for your deposit…`,
  usdtDetected: (amount, confirmations) =>
    `${amount} USDT received · ${confirmations} confirmation${confirmations === 1 ? '' : 's'}`,
  usdtShort: missing =>
    `${missing} USDT short — send the rest to the same address.`,
  usdtConfirming: 'Waiting for Wapu to confirm it…',
  viewTx: 'View transaction'
}

/**
 * Lightning / On-chain / USDT as the kit's network switch: a segmented pill
 * whose active segment takes the tone and slides. The payjoin switch sits
 * under on-chain (Bull Bitcoin only) and the network chips under USDT (Wapu
 * only). `usdt` shows the USDT option.
 */
export function NetworkPicker({
  network,
  onNetwork,
  payjoin,
  onPayjoin,
  usdt = false,
  labels = ONCHAIN_LABELS_EN
}: {
  network: SwapNetwork
  onNetwork: (n: SwapNetwork) => void
  payjoin: boolean
  onPayjoin: (on: boolean) => void
  usdt?: boolean
  labels?: OnchainLabels
}) {
  const rail = isUsdtNetwork(network) ? 'usdt' : network
  const options = [
    { id: 'lightning' as const, label: labels.lightning, Icon: Zap },
    { id: 'bitcoin' as const, label: labels.onchain, Icon: Bitcoin },
    ...(usdt
      ? [{ id: 'usdt' as const, label: labels.usdt, Icon: CircleDollarSign }]
      : [])
  ]
  const index = Math.max(
    0,
    options.findIndex(o => o.id === rail)
  )
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium">{labels.payWith}</p>
      <div
        role="radiogroup"
        className="relative flex rounded-pill bg-white/6 p-1 inset-ring inset-ring-white/10"
      >
        {/* The sliding pill: moved by transform only. */}
        <span
          aria-hidden
          className={cn(
            'lw-fill pointer-events-none absolute inset-y-1 left-1 rounded-pill transition-transform duration-300 ease-pop',
            usdt ? 'w-[calc((100%-8px)/3)]' : 'w-[calc((100%-8px)/2)]',
            index === 1 && 'translate-x-full',
            index === 2 && 'translate-x-[200%]'
          )}
        />
        {options.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={rail === id}
            onClick={() =>
              id === rail
                ? undefined
                : onNetwork(id === 'usdt' ? 'polygon' : id)
            }
            className={cn(
              'relative flex h-11 flex-1 items-center justify-center gap-2 rounded-pill text-sm font-semibold transition-colors',
              rail === id
                ? 'text-primary-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            <Icon className="size-4" aria-hidden />
            {label}
          </button>
        ))}
      </div>
      {rail === 'usdt' && (
        <div
          role="radiogroup"
          aria-label={labels.usdtNetwork}
          className="flex animate-fade flex-wrap gap-2"
        >
          {USDT_NETWORKS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={network === id}
              onClick={() => onNetwork(id)}
              className={cn(
                'relative h-[34px] rounded-pill px-4 text-[13px] font-semibold transition-[transform,translate,scale,rotate,background-color,color] before:absolute before:inset-x-0 before:-inset-y-[5px] active:scale-[0.96] active:duration-80',
                network === id
                  ? 'bg-primary/16 text-tone-light inset-ring inset-ring-primary/55'
                  : 'bg-white/5 text-muted-foreground inset-ring inset-ring-input hover:bg-white/10 hover:text-foreground'
              )}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {network === 'bitcoin' && (
        <label className="flex animate-fade cursor-pointer items-start gap-3 rounded-xl border border-border bg-white/4 px-4 py-3.5">
          <Switch
            checked={payjoin}
            onCheckedChange={onPayjoin}
            aria-label={labels.payjoin}
            className="mt-0.5"
          />
          <span className="flex flex-col gap-1">
            <span className="block text-sm font-medium">{labels.payjoin}</span>
            <span className="block text-xs leading-relaxed text-muted-foreground">
              {labels.payjoinHint}
            </span>
          </span>
        </label>
      )}
    </div>
  )
}

/** White tile keeps a QR scannable on Night. */
const QR_TILE = 'mx-auto block w-fit rounded-3xl bg-white p-4'

/**
 * The on-chain deposit for an order: BIP21 QR (with Bull's `pj=` endpoint
 * when payjoin was requested), address and exact amount, each copyable.
 */
export function OnchainDeposit({
  address,
  bip21,
  amountSats,
  labels = ONCHAIN_LABELS_EN
}: {
  address: string
  bip21: string | null
  amountSats: number
  labels?: OnchainLabels
}) {
  const btc = satsToBtc(amountSats)
  const uri = bip21 ?? `bitcoin:${address}?amount=${btc}`
  const payjoin = /[?&]pj=/i.test(uri)
  return (
    <div data-tone="btc" className="flex animate-pop flex-col gap-4">
      <p className="text-center text-sm text-muted-foreground">
        {labels.sendExactly}
      </p>
      {/* Not uppercased: a payjoin URI's `pj=` endpoint is case-sensitive. */}
      <a href={uri} className={QR_TILE} aria-label="Open in a Bitcoin wallet">
        <QRCodeSVG value={uri} size={208} level="M" />
      </a>
      {payjoin && (
        <p className="flex items-center justify-center gap-1.5 text-xs font-medium text-success">
          <ShieldCheck className="size-3.5" aria-hidden /> {labels.payjoinOn}
        </p>
      )}
      <Field label={labels.amount} value={`${btc} BTC`} copy={btc} />
      <Field label={labels.address} value={address} copy={address} mono />
      <p className="text-center text-xs leading-relaxed text-subtle">
        {labels.scanHint}
      </p>
    </div>
  )
}

/** The deposit card for a non-Lightning order: BTC or USDT. */
export function SwapDeposit({
  swap,
  labels
}: {
  swap: {
    network: SwapNetwork
    payinAddress: string | null
    bip21: string | null
    amountSats: number
    amountUsdt: number | null
    payinTx?: PayinTx | null
  }
  labels?: OnchainLabels
}) {
  if (!swap.payinAddress) return null
  return isUsdtNetwork(swap.network) && swap.amountUsdt != null ? (
    <UsdtDeposit
      address={swap.payinAddress}
      amountUsdt={swap.amountUsdt}
      network={swap.network}
      tx={swap.payinTx ?? null}
      labels={labels}
    />
  ) : (
    <OnchainDeposit
      address={swap.payinAddress}
      bip21={swap.bip21}
      amountSats={swap.amountSats}
      labels={labels}
    />
  )
}

/**
 * The USDT deposit for a Wapu order: address QR, exact amount and address,
 * and the one-network warning. A plain address QR — EIP-681 token URIs are
 * read inconsistently across wallets, so the amount is typed or pasted.
 */
export function UsdtDeposit({
  address,
  amountUsdt,
  network,
  tx = null,
  labels = ONCHAIN_LABELS_EN
}: {
  address: string
  amountUsdt: number
  network: SwapNetwork
  /** What the server's chain watch saw; null while nothing has landed. */
  tx?: PayinTx | null
  labels?: OnchainLabels
}) {
  const amount = String(amountUsdt)
  return (
    <div data-tone="usdt" className="flex animate-pop flex-col gap-4">
      <UsdtWatchStatus
        tx={tx}
        expected={amountUsdt}
        network={network}
        labels={labels}
      />
      <p className="text-center text-sm text-muted-foreground">
        {labels.sendExactly}
      </p>
      <div className={QR_TILE}>
        <QRCodeSVG value={address} size={208} level="M" />
      </div>
      <Field
        label={labels.amount}
        value={
          <span className="flex flex-wrap items-center gap-2">
            {amount} USDT
            <Badge variant="tone">{usdtNetworkLabel(network)}</Badge>
          </span>
        }
        copy={amount}
      />
      <Field label={labels.address} value={address} copy={address} mono />
      {/* A static note: the deposit's live status is the one role=status. */}
      <Alert
        variant="warning"
        role="note"
        className="py-3 text-xs leading-relaxed [&>svg]:top-3.5"
      >
        <TriangleAlert className="size-3.5" aria-hidden />
        <p>{labels.usdtWarning(usdtNetworkLabel(network))}</p>
      </Alert>
    </div>
  )
}

/**
 * Live state of the deposit, refreshed with the swap: watching → received
 * (with confirmations) → waiting for Wapu. Short deposits get a warning.
 */
function UsdtWatchStatus({
  tx,
  expected,
  network,
  labels
}: {
  tx: PayinTx | null
  expected: number
  network: SwapNetwork
  labels: OnchainLabels
}) {
  if (!tx) {
    return (
      <p
        role="status"
        className="mx-auto flex h-[34px] w-fit items-center gap-2.5 rounded-pill bg-primary/14 px-4 text-xs font-medium text-tone-light inset-ring inset-ring-primary/40"
      >
        {/* The one live dot of the screen. */}
        <span
          aria-hidden
          className="size-2 shrink-0 animate-pulse rounded-full bg-tone-light"
        />
        {labels.usdtWatching(usdtNetworkLabel(network))}
      </p>
    )
  }
  // Compare in micro-USDT so float sums don't read as a shortfall.
  const missing = Math.round(expected * 1e6) - Math.round(tx.amountUsdt * 1e6)
  const short = missing > 0
  return (
    <Alert
      variant={short ? 'warning' : 'success'}
      role="status"
      className="flex animate-fade flex-col gap-1.5 py-3 text-xs leading-relaxed"
    >
      <p className="flex items-center gap-2 text-[13px] font-semibold tabular-nums">
        {short ? (
          <TriangleAlert
            className="size-3.5 shrink-0 text-warning"
            aria-hidden
          />
        ) : (
          <CircleCheck className="size-3.5 shrink-0 text-success" aria-hidden />
        )}
        {labels.usdtDetected(String(tx.amountUsdt), tx.confirmations)}
      </p>
      <p className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-muted-foreground">
        <span>
          {short
            ? labels.usdtShort(String(missing / 1e6))
            : labels.usdtConfirming}
        </span>
        <a
          href={tx.explorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="relative inline-flex items-center gap-1 font-medium text-tone-light underline-offset-4 before:absolute before:-inset-x-2 before:-inset-y-3.5 hover:underline"
        >
          {labels.viewTx}
          <ExternalLink className="size-3" aria-hidden />
        </a>
      </p>
    </Alert>
  )
}

/** A value to copy: an amount (tabular) or an address (mono). */
function Field({
  label,
  value,
  copy,
  mono
}: {
  label: string
  value: React.ReactNode
  copy: string
  mono?: boolean
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13px] font-medium text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code
          className={cn(
            'flex min-h-[46px] min-w-0 flex-1 items-center break-all rounded-xl bg-white/5 px-4 py-2.5 inset-ring inset-ring-input',
            mono
              ? 'font-mono text-xs leading-relaxed'
              : 'font-sans text-[15px] font-semibold tabular-nums'
          )}
        >
          {value}
        </code>
        <CopyButton value={copy} label={label} variant="secondary" />
      </div>
    </div>
  )
}
