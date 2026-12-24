'use client'

import { useState } from 'react'
import {
  Banknote,
  Bitcoin,
  Download,
  ExternalLink,
  Landmark,
  Receipt,
  Zap
} from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { formatDateTime, formatRelativeTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import {
  BankAccountCard,
  PROVIDER_ETA,
  PROVIDER_NAMES,
  RailBadge,
  formatArs,
  formatPayin,
  formatSats,
  formatSwapRate,
  railLabel,
  type BankAccount,
  type Swap,
  type SwapPhase,
  type SwapProvider
} from './swap-shared'
import { BullReceipt } from './bull-receipt'
import { SwapDeposit } from './onchain-pay'

export type TimelineStep = 'order' | 'payment' | 'transfer' | 'delivered'
export type StepState = 'done' | 'active' | 'pending' | 'failed'

const PROVIDER_ABOUT: Record<SwapProvider, { blurb: string; site: string }> = {
  wapu: {
    blurb:
      'Wapu converts the sats to pesos and sends them by instant bank transfer. Minimum 10,000 ARS; usually lands in 5–120 min.',
    site: 'https://wapu.app'
  },
  bullbitcoin: {
    blurb:
      'Bull Bitcoin sells the sats for pesos and pays out to a CBU/CVU. Orders use the community’s Bull Bitcoin account.',
    site: 'https://www.bullbitcoin.com'
  }
}

const STATE_BADGE: Record<
  StepState,
  'success' | 'tone' | 'secondary' | 'destructive'
> = {
  done: 'success',
  active: 'tone',
  pending: 'secondary',
  failed: 'destructive'
}

const STATE_LABEL: Record<StepState, string> = {
  done: 'Done',
  active: 'In progress',
  pending: 'Not yet',
  failed: 'Did not happen'
}

/**
 * Details behind one timeline step: the provider order, the Lightning
 * invoice, the bank transfer, or the delivered pesos with their receipt.
 */
export function SwapStepDialog({
  step,
  state,
  swap,
  phase,
  account,
  onClose
}: {
  step: TimelineStep | null
  state: StepState
  swap: Swap
  phase: SwapPhase
  account: BankAccount | null
  onClose: () => void
}) {
  const provider = PROVIDER_NAMES[swap.provider]
  const meta: Record<
    TimelineStep,
    { title: string; description: string; icon: typeof Zap }
  > = {
    order: {
      title: 'Order created',
      description: `${provider} quoted the swap and froze the price.`,
      icon: Receipt
    },
    payment:
      swap.network !== 'lightning'
        ? {
            title: `${railLabel(swap.network)} payment`,
            description: 'The on-chain transaction that funds the order.',
            icon: Bitcoin
          }
        : {
            title: 'Lightning payment',
            description: 'The invoice that funds the order.',
            icon: Zap
          },
    transfer: {
      title: `${provider} bank transfer`,
      description: 'The provider wires the pesos to the recipient.',
      icon: Landmark
    },
    delivered: {
      title: 'Pesos delivered',
      description: 'The transfer reached the recipient’s account.',
      icon: Banknote
    }
  }
  const m = step ? meta[step] : null

  return (
    <Dialog open={step !== null} onOpenChange={open => !open && onClose()}>
      {/* A portal leaves the page's wrapper, so the dialog carries the swap
          tone itself. The dialog's own grid track is minmax(0,1fr): the long
          bolt11 / hashes truncate instead of scrolling sideways. */}
      <DialogContent
        data-tone="usdt"
        className="gap-0 overflow-x-hidden p-0 sm:max-w-md"
      >
        {m && step && (
          <>
            <DialogHeader className="space-y-0 border-b border-white/7 py-5 pl-6 pr-14 text-left">
              <div className="flex items-start gap-3">
                <span
                  className={cn(
                    'flex size-11 shrink-0 items-center justify-center rounded-full',
                    state === 'done' && 'bg-success/14 text-success',
                    state === 'active' && 'bg-primary/14 text-tone-light',
                    state === 'pending' && 'bg-white/8 text-muted-foreground',
                    state === 'failed' && 'bg-danger/14 text-danger'
                  )}
                >
                  <m.icon className="size-5" aria-hidden />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <DialogTitle className="text-[17px]">{m.title}</DialogTitle>
                  <DialogDescription className="text-[13px]">
                    {m.description}
                  </DialogDescription>
                  <Badge variant={STATE_BADGE[state]} className="mt-1 w-fit">
                    {STATE_LABEL[state]}
                  </Badge>
                </div>
              </div>
            </DialogHeader>
            <div
              key={step}
              className="flex animate-fade flex-col gap-4 px-6 py-5"
            >
              {step === 'order' && <OrderBody swap={swap} />}
              {step === 'payment' && <PaymentBody swap={swap} phase={phase} />}
              {step === 'transfer' && (
                <TransferBody swap={swap} account={account} />
              )}
              {step === 'delivered' && (
                <DeliveredBody swap={swap} phase={phase} />
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function OrderBody({ swap }: { swap: Swap }) {
  const about = PROVIDER_ABOUT[swap.provider]
  return (
    <>
      <div className="lw-inset rounded-xl px-4 py-3.5 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">{PROVIDER_NAMES[swap.provider]}</span>
          <a
            href={about.site}
            target="_blank"
            rel="noreferrer"
            className="relative inline-flex items-center gap-1 text-xs font-medium text-tone-light underline-offset-4 before:absolute before:-inset-x-2 before:-inset-y-3.5 hover:underline"
          >
            Website <ExternalLink className="size-3" aria-hidden />
          </a>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          {about.blurb}
        </p>
      </div>
      <Rows>
        <Row label="Provider order" value={swap.externalId} mono copy />
        <Row label="Created" value={formatDateTime(swap.createdAt)} />
        <Row label="Amount" value={formatArs(swap.amountArs)} />
        <Row label="Price" value={formatPayin(swap)} />
        <Row label="Rate" value={formatSwapRate(swap)} />
        {PROVIDER_ETA[swap.provider] && (
          <Row label="Delivery time" value={PROVIDER_ETA[swap.provider]!} />
        )}
        <Row label="LaWallet order" value={swap.id} mono copy />
      </Rows>
    </>
  )
}

function PaymentBody({ swap, phase }: { swap: Swap; phase: SwapPhase }) {
  const payable = phase === 'awaiting'
  if (!swap.bolt11) {
    return (
      <>
        {payable && <SwapDeposit swap={swap} />}
        <Rows>
          <Row
            label="Network"
            value={railLabel(swap.network)}
            node={<RailBadge network={swap.network} />}
          />
          <Row label="Amount" value={formatPayin(swap)} />
          <Row
            label="Status"
            value={
              swap.paidAt
                ? `Sent ${formatDateTime(swap.paidAt)}`
                : phase === 'completed'
                  ? 'Paid'
                  : phase === 'expired'
                    ? 'Expired unpaid'
                    : phase === 'canceled'
                      ? 'Canceled unpaid'
                      : 'Waiting for the transaction'
            }
          />
          {swap.expiresAt && (
            <Row label="Send before" value={formatDateTime(swap.expiresAt)} />
          )}
          {swap.payinAddress && (
            <Row label="Address" value={swap.payinAddress} mono copy />
          )}
        </Rows>
      </>
    )
  }
  const bolt11 = swap.bolt11
  return (
    <>
      {payable && (
        <a
          href={`lightning:${bolt11}`}
          className="mx-auto block w-fit animate-pop rounded-3xl bg-white p-4"
          aria-label="Open invoice in a Lightning wallet"
        >
          <QRCodeSVG value={bolt11.toUpperCase()} size={192} level="M" />
        </a>
      )}
      <Rows>
        <Row label="Amount" value={formatSats(swap.amountSats)} />
        <Row
          label="Status"
          value={
            swap.paidAt
              ? `Paid ${formatDateTime(swap.paidAt)}`
              : phase === 'completed'
                ? 'Paid'
                : phase === 'expired'
                  ? 'Expired unpaid'
                  : phase === 'canceled'
                    ? 'Canceled unpaid'
                    : 'Waiting for payment'
          }
        />
        {swap.expiresAt && (
          <Row label="Expires" value={formatDateTime(swap.expiresAt)} />
        )}
        {swap.paymentHash && (
          <Row label="Payment hash" value={swap.paymentHash} mono copy />
        )}
      </Rows>
      <div className="flex flex-col gap-2">
        <p className="text-[13px] font-medium text-muted-foreground">Invoice</p>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-xl bg-white/5 px-4 py-3 font-mono text-xs inset-ring inset-ring-input">
            {bolt11}
          </code>
          <CopyButton value={bolt11} label="Invoice" variant="secondary" />
        </div>
      </div>
    </>
  )
}

function TransferBody({
  swap,
  account
}: {
  swap: Swap
  account: BankAccount | null
}) {
  return (
    <>
      {account ? (
        <BankAccountCard account={account} />
      ) : (
        <Rows>
          <Row label="Recipient" value={swap.holderName ?? '—'} />
          <Row label="Destination" value={swap.destination} mono copy />
        </Rows>
      )}
      <Rows>
        <Row label="Amount" value={formatArs(swap.amountArs)} />
        <Row label="Provider status" value={swap.providerStatus ?? '—'} />
        <Row label="Transfer id" value={swap.externalId} mono copy />
        {PROVIDER_ETA[swap.provider] && (
          <Row label="Usually takes" value={PROVIDER_ETA[swap.provider]!} />
        )}
        <Row label="Last checked" value={formatRelativeTime(swap.updatedAt)} />
      </Rows>
    </>
  )
}

function DeliveredBody({ swap, phase }: { swap: Swap; phase: SwapPhase }) {
  const [broken, setBroken] = useState(false)
  if (phase !== 'completed') {
    return (
      <p className="rounded-2xl border border-dashed border-input px-4 py-8 text-center text-sm text-muted-foreground">
        Not delivered yet.
        {phase === 'transferring' && PROVIDER_ETA[swap.provider]
          ? ` Transfers usually land in ${PROVIDER_ETA[swap.provider]}.`
          : ''}
      </p>
    )
  }
  return (
    <>
      <Rows>
        <Row label="Delivered" value={formatDateTime(swap.updatedAt)} />
        <Row label="Amount" value={formatArs(swap.amountArs)} />
        <Row label="To" value={swap.holderName ?? swap.destination} />
      </Rows>
      {swap.receiptUrl ? (
        <div className="flex flex-col gap-4">
          {!broken && (
            <a
              href={swap.receiptUrl}
              target="_blank"
              rel="noreferrer"
              className="block"
            >
              {/* Provider-hosted receipt image. */}
              <img
                src={swap.receiptUrl}
                alt="Bank transfer receipt"
                onError={() => setBroken(true)}
                className="max-h-[50dvh] w-full rounded-2xl border border-border bg-white object-contain"
              />
            </a>
          )}
          <div className="flex gap-2.5">
            <Button
              className="flex-1"
              onClick={() => downloadReceipt(swap.receiptUrl!, swap.id)}
            >
              <Download /> Download receipt
            </Button>
            <Button asChild variant="secondary">
              <a href={swap.receiptUrl} target="_blank" rel="noreferrer">
                <ExternalLink /> Open
              </a>
            </Button>
          </div>
        </div>
      ) : swap.provider === 'bullbitcoin' ? (
        <BullReceipt swapId={swap.id} />
      ) : (
        <p className="text-center text-xs text-subtle">
          The provider didn’t send a bank receipt for this transfer.
        </p>
      )}
    </>
  )
}

/**
 * Saves the provider's receipt. A cross-origin image can only be saved when
 * its host allows CORS; otherwise it opens in a new tab to save from there.
 */
async function downloadReceipt(url: string, swapId: string) {
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(String(res.status))
    const blob = await res.blob()
    const ext = blob.type.split('/')[1]?.split('+')[0] || 'png'
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = `bank-receipt-${swapId}.${ext}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  } catch {
    window.open(url, '_blank', 'noopener')
  }
}

function Rows({ children }: { children: React.ReactNode }) {
  return (
    <dl className="divide-y divide-white/7 rounded-xl border border-border text-sm [&>div]:min-h-11 [&>div]:px-4 [&>div]:py-1.5">
      {children}
    </dl>
  )
}

function Row({
  label,
  value,
  node,
  mono,
  copy
}: {
  label: string
  value: string
  /** Shown instead of the plain `value` (a chip, say); `value` stays the title. */
  node?: React.ReactNode
  mono?: boolean
  copy?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1">
        <span
          className={cn(
            'truncate text-right font-medium tabular-nums',
            mono && 'font-mono text-xs'
          )}
          title={value}
        >
          {node ?? value}
        </span>
        {copy && (
          <CopyButton
            value={value}
            label={label}
            className="-mr-2 text-muted-foreground hover:text-foreground"
          />
        )}
      </dd>
    </div>
  )
}
