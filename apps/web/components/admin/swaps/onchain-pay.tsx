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
import { QRCodeSVG } from 'qrcode.react'
import type { UsdtNetwork } from '@lawallet-nwc/shared'
import { CopyButton } from '@/components/ui/copy-button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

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

const CHIP =
  'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors hover:border-primary/60'
const CHIP_ON = 'border-primary bg-primary/10 text-primary'

/**
 * Lightning / On-chain / USDT segmented control, with the payjoin switch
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
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{labels.payWith}</p>
      <div
        role="radiogroup"
        className={cn('grid gap-2', usdt ? 'grid-cols-3' : 'grid-cols-2')}
      >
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
            className={cn(CHIP, rail === id && CHIP_ON)}
          >
            <Icon className="size-4" />
            {label}
          </button>
        ))}
      </div>
      {rail === 'usdt' && (
        <div
          role="radiogroup"
          aria-label={labels.usdtNetwork}
          className="grid grid-cols-3 gap-2 animate-in fade-in"
        >
          {USDT_NETWORKS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={network === id}
              onClick={() => onNetwork(id)}
              className={cn(CHIP, 'py-1.5 text-xs', network === id && CHIP_ON)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {network === 'bitcoin' && (
        <label className="flex items-start gap-3 rounded-lg border px-3 py-2.5 animate-in fade-in">
          <Switch
            checked={payjoin}
            onCheckedChange={onPayjoin}
            aria-label={labels.payjoin}
            className="mt-0.5"
          />
          <span className="space-y-0.5">
            <span className="block text-sm font-medium">{labels.payjoin}</span>
            <span className="block text-xs text-muted-foreground">
              {labels.payjoinHint}
            </span>
          </span>
        </label>
      )}
    </div>
  )
}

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
    <div className="space-y-3 animate-in fade-in zoom-in-95 duration-300">
      <p className="text-center text-sm text-muted-foreground">
        {labels.sendExactly}
      </p>
      {/* White tile keeps it scannable on the dark theme. Not uppercased:
          a payjoin URI's `pj=` endpoint is case-sensitive. */}
      <a
        href={uri}
        className="mx-auto block w-fit rounded-xl bg-white p-3"
        aria-label="Open in a Bitcoin wallet"
      >
        <QRCodeSVG value={uri} size={208} level="M" />
      </a>
      {payjoin && (
        <p className="flex items-center justify-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
          <ShieldCheck className="size-3.5" /> {labels.payjoinOn}
        </p>
      )}
      <Field label={labels.amount} value={`${btc} BTC`} copy={btc} />
      <Field label={labels.address} value={address} copy={address} mono />
      <p className="text-center text-xs text-muted-foreground">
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
    <div className="space-y-3 animate-in fade-in zoom-in-95 duration-300">
      <UsdtWatchStatus
        tx={tx}
        expected={amountUsdt}
        network={network}
        labels={labels}
      />
      <p className="text-center text-sm text-muted-foreground">
        {labels.sendExactly}
      </p>
      <div className="mx-auto w-fit rounded-xl bg-white p-3">
        <QRCodeSVG value={address} size={208} level="M" />
      </div>
      <Field
        label={labels.amount}
        value={`${amount} USDT · ${usdtNetworkLabel(network)}`}
        copy={amount}
      />
      <Field label={labels.address} value={address} copy={address} mono />
      <p className="text-center text-xs font-medium text-amber-600 dark:text-amber-400">
        {labels.usdtWarning(usdtNetworkLabel(network))}
      </p>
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
        className="flex items-center justify-center gap-2 text-xs text-muted-foreground"
      >
        <span className="relative flex size-2">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary/60" />
          <span className="relative inline-flex size-2 rounded-full bg-primary" />
        </span>
        {labels.usdtWatching(usdtNetworkLabel(network))}
      </p>
    )
  }
  // Compare in micro-USDT so float sums don't read as a shortfall.
  const missing = Math.round(expected * 1e6) - Math.round(tx.amountUsdt * 1e6)
  const short = missing > 0
  return (
    <div
      role="status"
      className={cn(
        'space-y-1 rounded-lg border px-3 py-2 text-xs animate-in fade-in duration-300',
        short
          ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
          : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
      )}
    >
      <p className="flex items-center gap-1.5 font-medium">
        {short ? (
          <TriangleAlert className="size-3.5 shrink-0" />
        ) : (
          <CircleCheck className="size-3.5 shrink-0" />
        )}
        {labels.usdtDetected(String(tx.amountUsdt), tx.confirmations)}
      </p>
      <p className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span>
          {short
            ? labels.usdtShort(String(missing / 1e6))
            : labels.usdtConfirming}
        </span>
        <a
          href={tx.explorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-2"
        >
          {labels.viewTx}
          <ExternalLink className="size-3" />
        </a>
      </p>
    </div>
  )
}

function Field({
  label,
  value,
  copy,
  mono
}: {
  label: string
  value: string
  copy: string
  mono?: boolean
}) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex items-center gap-2">
        <code
          className={cn(
            'min-w-0 flex-1 break-all rounded-md bg-background px-2 py-1.5 text-xs',
            mono ? 'font-mono' : 'font-semibold tabular-nums'
          )}
        >
          {value}
        </code>
        <CopyButton value={copy} label={label} variant="secondary" />
      </div>
    </div>
  )
}
