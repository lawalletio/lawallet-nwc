'use client'

import { Fragment, useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { Check, Clock, Eye, EyeOff, Share2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Separator } from '@/components/ui/separator'
import { amountSizeClass } from '@/components/wallet/shared/amount-display'
import { CurrencyToggle } from '@/components/wallet/shared/currency-toggle'
import {
  useActiveCurrencies,
  type Currency
} from '@/lib/client/currencies-store'
import { useYadioRates, type BtcRates } from '@/lib/client/use-yadio-ticker'
import { currencyUnitLabel, formatSatsAmount } from '@/lib/client/format-sats'
import {
  maskProofValue,
  type PaymentReceiptStatus
} from '@/lib/client/payment-receipt'
import { useT, type Dict } from '@/lib/client/i18n'
import en from '@/lib/client/i18n/en'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'

/** Display-currency selection used by send and receive receipts. */
export function useReceiptCurrency() {
  const activeCurrencies = useActiveCurrencies()
  const { rates } = useYadioRates()
  const [currencyCode, setCurrencyCode] = useState(
    activeCurrencies[0]?.code ?? 'SAT'
  )

  useEffect(() => {
    if (activeCurrencies.some(currency => currency.code === currencyCode)) {
      return
    }
    setCurrencyCode(activeCurrencies[0]?.code ?? 'SAT')
  }, [activeCurrencies, currencyCode])

  const selectedCurrency =
    activeCurrencies.find(currency => currency.code === currencyCode) ??
    activeCurrencies[0]
  const activeCode = selectedCurrency?.code ?? 'SAT'

  return { activeCurrencies, rates, activeCode, setCurrencyCode }
}

/** Pass the caller's `useT()` dictionary; defaults to English. */
export async function shareReceiptText(text: string, t: Dict = en) {
  if (typeof navigator !== 'undefined' && navigator.share) {
    try {
      await navigator.share({ title: t.shared.receipt.shareTitle, text })
      return
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
    }
  }

  if (await copyText(text)) {
    toast.success(t.shared.receipt.copied)
  } else {
    toast.error(t.shared.receipt.shareFailed)
  }
}

export function PaymentReceiptLayout({
  children,
  footer
}: {
  children: ReactNode
  footer: ReactNode
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-clip">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-4 pb-10 pt-4 scrollbar-gutter-stable">
        {children}
      </div>
      {/* No rule and no blur: the receipt fades out above the actions. Both
          layers are full-bleed, so on a wide screen they never draw a
          column-wide box over the page's light (ancestors clip only
          vertically, `overflow-y-clip`). */}
      <div className="relative z-10 shrink-0 px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-1 before:pointer-events-none before:absolute before:bottom-full before:left-1/2 before:h-10 before:w-screen before:-translate-x-1/2 before:bg-linear-to-t before:from-background before:to-transparent after:absolute after:inset-y-0 after:left-1/2 after:-z-10 after:w-screen after:-translate-x-1/2 after:bg-background">
        {footer}
      </div>
    </div>
  )
}

function ReceiptStatusMark({ status }: { status: PaymentReceiptStatus }) {
  if (status === 'pending') {
    return (
      <div className="flex size-14 shrink-0 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
        <Clock className="size-6" />
      </div>
    )
  }
  if (status === 'failed') {
    return (
      <div className="flex size-14 shrink-0 items-center justify-center rounded-full bg-danger/14 text-danger">
        <X className="size-6" />
      </div>
    )
  }
  // Money gets a moment: the disc pops, then the check draws itself.
  return (
    <div className="relative flex size-14 shrink-0 items-center justify-center text-success">
      <span
        aria-hidden
        className="absolute inset-0 animate-success-pop rounded-full bg-success/14"
      />
      <Check
        className="relative size-7 animate-[draw-check_300ms_var(--lw-ease-out)_300ms_forwards] [stroke-dasharray:24] [stroke-dashoffset:24]"
        strokeWidth={2.5}
      />
    </div>
  )
}

function ReceiptStatusBadge({ status }: { status: PaymentReceiptStatus }) {
  const t = useT()
  const label = t.shared.receipt[status]
  return (
    <Badge
      variant={
        status === 'failed'
          ? 'destructive'
          : status === 'pending'
            ? 'secondary'
            : 'success'
      }
    >
      {label}
    </Badge>
  )
}

export function PaymentReceiptCard({
  title,
  amountSats,
  currencyCode,
  currencies,
  rates,
  onCurrencyChange,
  status = 'settled',
  children
}: {
  title: string
  amountSats: number
  currencyCode: string
  currencies: Currency[]
  rates: BtcRates | null
  onCurrencyChange: (next: string) => void
  status?: PaymentReceiptStatus
  children?: ReactNode
}) {
  const satsSubline =
    currencyCode === 'SAT' ? null : `${amountSats.toLocaleString()} sats`

  const amount = formatSatsAmount(amountSats, currencyCode, rates)

  return (
    <section className="lw-card animate-fade-in overflow-hidden rounded-3xl">
      <div className="flex flex-col items-center gap-6 px-6 pb-7 pt-8 text-center">
        <div className="flex flex-col items-center gap-3">
          <ReceiptStatusMark status={status} />
          <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-2">
            <h1 className="text-[17px] font-semibold tracking-tight text-foreground">
              {title}
            </h1>
            <ReceiptStatusBadge status={status} />
          </div>
        </div>

        <div aria-live="polite" className="flex flex-col items-center gap-2">
          <div className="flex max-w-full items-baseline justify-center gap-2">
            <span
              className={cn(
                'lw-balance whitespace-nowrap text-foreground',
                amountSizeClass(amount)
              )}
            >
              {amount}
            </span>
            <span className="shrink-0 text-lg font-medium text-muted-foreground">
              {currencyUnitLabel(currencyCode)}
            </span>
          </div>
          {satsSubline && (
            <p className="text-[15px] tabular-nums text-muted-foreground">
              {satsSubline}
            </p>
          )}
        </div>

        <CurrencyToggle
          currencies={currencies}
          value={currencyCode}
          onChange={onCurrencyChange}
        />
      </div>

      {children ? (
        <div className="border-t border-white/8 px-6 py-5">{children}</div>
      ) : null}
    </section>
  )
}

export interface ReceiptDetailItem {
  label: string
  value: string | null
  valueClassName?: string
  /** Replaces the plain value text, e.g. a tappable recipient. */
  valueNode?: ReactNode
  /** When false, the row is omitted instead of showing Unavailable. */
  include?: boolean
}

export function ReceiptDetailList({ items }: { items: ReceiptDetailItem[] }) {
  const visible = items.filter(item => item.include !== false)

  return (
    <>
      {visible.map((item, index) => (
        <Fragment key={item.label}>
          {index > 0 ? <Separator className="my-3.5 bg-white/8" /> : null}
          <ReceiptDetailRow
            label={item.label}
            value={item.value}
            valueClassName={item.valueClassName}
            valueNode={item.valueNode}
          />
        </Fragment>
      ))}
    </>
  )
}

export function ReceiptDetailRow({
  label,
  value,
  valueClassName,
  valueNode
}: {
  label: string
  value: string | null
  valueClassName?: string
  valueNode?: ReactNode
}) {
  const t = useT()
  return (
    <div className="flex items-start justify-between gap-4 text-[15px] leading-snug">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        className={cn(
          'min-w-0 flex-1 break-all text-right font-medium',
          value ? 'text-foreground' : 'text-subtle',
          valueClassName
        )}
      >
        {valueNode ?? value ?? t.shared.receipt.unavailable}
      </span>
    </div>
  )
}

export function PaymentProofCard({ children }: { children: ReactNode }) {
  const t = useT()
  return (
    <section className="lw-card mt-4 rounded-3xl p-6">
      <div className="flex flex-col gap-3">
        <p className="lw-label lw-label-slashes">
          {t.shared.receipt.proofTitle}
        </p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {t.shared.receipt.proofHint}
        </p>
      </div>
      <div className="mt-5 flex flex-col gap-5">{children}</div>
    </section>
  )
}

export function ReceiptProofRow({
  label,
  value,
  secret = false
}: {
  label: string
  value: string | null
  secret?: boolean
}) {
  const t = useT()
  const [revealed, setRevealed] = useState(false)
  const trimmed = value?.trim() || null

  if (!trimmed) {
    return (
      <div className="flex flex-col gap-2">
        <p className="lw-label text-[11px] text-subtle">{label}</p>
        <p className="text-sm text-subtle">{t.shared.receipt.notProvided}</p>
      </div>
    )
  }

  const display = secret && !revealed ? maskProofValue(trimmed) : trimmed

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <p className="lw-label text-[11px] text-subtle">{label}</p>
        <div className="flex items-center gap-1">
          {secret && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground"
              aria-label={
                revealed
                  ? t.shared.receipt.hide(label)
                  : t.shared.receipt.show(label)
              }
              aria-pressed={revealed}
              onClick={() => setRevealed(open => !open)}
            >
              {revealed ? (
                <EyeOff data-icon="inline-start" />
              ) : (
                <Eye data-icon="inline-start" />
              )}
            </Button>
          )}
          <CopyButton
            value={trimmed}
            label={label}
            className="size-[34px] text-muted-foreground"
          />
        </div>
      </div>
      <code
        className={cn(
          'block rounded-lg bg-white/5 px-3 py-2.5 font-mono text-xs leading-relaxed text-muted-foreground',
          secret && revealed ? 'break-all' : 'truncate',
          secret && !revealed && 'select-none'
        )}
        title={secret && !revealed ? undefined : trimmed}
      >
        {display}
      </code>
    </div>
  )
}

export function PaymentReceiptActions({
  onShare,
  onDone
}: {
  onShare: () => void
  onDone: () => void
}) {
  const t = useT()
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Button
          type="button"
          variant="secondary"
          className="flex-1"
          onClick={onShare}
        >
          <Share2 data-icon="inline-start" />
          {t.common.share}
        </Button>
        <Button asChild variant="secondary" className="flex-1">
          <Link href="/wallet/activity">{t.shared.receipt.viewActivity}</Link>
        </Button>
      </div>
      <Button onClick={onDone} size="lg" className="w-full">
        {t.common.done}
      </Button>
    </div>
  )
}
