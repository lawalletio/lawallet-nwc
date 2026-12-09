'use client'

import { Bitcoin, ShieldCheck, Zap } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { CopyButton } from '@/components/ui/copy-button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

export type SwapNetwork = 'lightning' | 'bitcoin'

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
  payjoinOn: 'Payjoin enabled'
}

/**
 * Lightning / On-chain segmented control, with the payjoin switch under it
 * once on-chain is picked. On-chain is Bull Bitcoin only.
 */
export function NetworkPicker({
  network,
  onNetwork,
  payjoin,
  onPayjoin,
  labels = ONCHAIN_LABELS_EN
}: {
  network: SwapNetwork
  onNetwork: (n: SwapNetwork) => void
  payjoin: boolean
  onPayjoin: (on: boolean) => void
  labels?: OnchainLabels
}) {
  const options = [
    { id: 'lightning' as const, label: labels.lightning, Icon: Zap },
    { id: 'bitcoin' as const, label: labels.onchain, Icon: Bitcoin }
  ]
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{labels.payWith}</p>
      <div role="radiogroup" className="grid grid-cols-2 gap-2">
        {options.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={network === id}
            onClick={() => onNetwork(id)}
            className={cn(
              'flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors hover:border-primary/60',
              network === id && 'border-primary bg-primary/10 text-primary'
            )}
          >
            <Icon className="size-4" />
            {label}
          </button>
        ))}
      </div>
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
