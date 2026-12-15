'use client'

import React, { useState } from 'react'
import {
  ArrowDownLeft,
  ChevronRight,
  Clock,
  RefreshCw,
  WifiOff,
  CheckCircle2,
  XCircle
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  useAddressInvoices,
  type AddressInvoice,
  type AddressInvoiceStatus
} from '@/lib/client/hooks/use-wallet-addresses'
import { formatRelativeTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'
import { AddressInvoiceDetailsDialog } from './address-invoice-details-dialog'

export interface AddressInvoicesCardProps {
  /** Username of the lightning address whose invoices we're listing. */
  username: string
}

/**
 * Recent LUD-16 invoices minted for a single lightning address.
 *
 * Data comes from our own `Invoice` table via
 * `/api/wallet/addresses/[username]/invoices`, not NWC `list_transactions`
 * — that method is wallet-wide, often rate-limited, and can't be filtered
 * per address. Local invoices give us precise per-address history with
 * LUD-12 comments preserved.
 *
 * Auto-refreshes via the shared SSE `invoices:updated` event (`use-api`
 * maps this path to that event type), so a payment landing on the wallet
 * flips the row from PENDING → PAID without a manual refresh.
 */
export function AddressInvoicesCard({ username }: AddressInvoicesCardProps) {
  const t = useT().addresses.invoicesCard
  const { data, loading, error, refetch } = useAddressInvoices(username)
  const invoices = data?.invoices ?? []
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(
    null
  )
  const selectedInvoice = selectedInvoiceId
    ? (invoices.find(invoice => invoice.id === selectedInvoiceId) ?? null)
    : null

  return (
    <>
      <section className="lw-card overflow-hidden rounded-3xl">
        <div className="flex items-center justify-between gap-3 py-2.5 pl-5 pr-2.5 sm:pl-6">
          <h3 className="text-lg font-semibold tracking-tight">{t.title}</h3>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={refetch}
            disabled={loading}
            aria-label={t.refresh}
            className="text-muted-foreground hover:text-foreground"
          >
            {/* The empty list shows its own spinner while it loads. */}
            <RefreshCw
              className={cn(loading && invoices.length > 0 && 'animate-spin')}
            />
          </Button>
        </div>

        {error && invoices.length === 0 ? (
          <div className="flex items-center gap-3 border-t lw-hairline px-5 py-10 text-sm text-danger sm:px-6">
            <WifiOff className="size-4 shrink-0" aria-hidden />
            <span>{t.loadFailed}</span>
          </div>
        ) : invoices.length === 0 && loading ? (
          <div className="flex items-center justify-center border-t lw-hairline py-12">
            <Spinner size={24} className="text-muted-foreground" />
          </div>
        ) : invoices.length === 0 ? (
          <div className="flex items-center gap-3 border-t lw-hairline px-5 py-10 text-sm text-muted-foreground sm:px-6">
            <Clock className="size-4 shrink-0" aria-hidden />
            <span>{t.empty}</span>
          </div>
        ) : (
          <ul className="stagger-in divide-y divide-white/6 border-t lw-hairline">
            {invoices.map(inv => (
              <InvoiceRow
                key={inv.id}
                invoice={inv}
                onSelect={() => setSelectedInvoiceId(inv.id)}
              />
            ))}
          </ul>
        )}
      </section>

      <AddressInvoiceDetailsDialog
        username={username}
        invoice={selectedInvoice}
        open={selectedInvoiceId !== null}
        onOpenChange={open => !open && setSelectedInvoiceId(null)}
        onUpdated={refetch}
      />
    </>
  )
}

/**
 * Icon + colour for the three invoice states. Kept as a lookup so adding
 * another state (e.g. REFUNDED) is a single map entry. Only a settled payment
 * takes the success colour, and it carries its own icon and a `+`.
 */
const STATUS_META: Record<
  AddressInvoiceStatus,
  {
    icon: React.ComponentType<{ className?: string }>
    discClass: string
    amountClass: string
  }
> = {
  PAID: {
    icon: CheckCircle2,
    discClass: 'bg-success/14 text-success',
    amountClass: 'text-success'
  },
  PENDING: {
    icon: ArrowDownLeft,
    discClass: 'bg-white/8 text-foreground',
    amountClass: 'text-foreground'
  },
  EXPIRED: {
    icon: XCircle,
    discClass: 'bg-white/5 text-subtle',
    amountClass: 'text-subtle line-through'
  }
}

function InvoiceRow({
  invoice,
  onSelect
}: {
  invoice: AddressInvoice
  onSelect: () => void
}) {
  const t = useT().addresses.invoicesCard
  const meta = STATUS_META[invoice.status]
  const Icon = meta.icon
  // Paid timestamp is the interesting one; fall back to created for pending /
  // expired so the row always shows *something* useful.
  const whenIso = invoice.paidAt ?? invoice.createdAt
  // Prefer the LUD-12 comment if the payer left one — it's the only
  // per-payment context we have that's more specific than the generic
  // "Payment to @alice" description the cb route generates.
  const primaryLine =
    invoice.comment?.trim() || invoice.description?.trim() || t.fallbackLine

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-label={t.viewDetails(primaryLine)}
        className="group flex w-full items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-white/5 focus-visible:-outline-offset-2 active:bg-white/8 sm:px-6"
      >
        <span
          className={cn(
            'grid size-[38px] shrink-0 place-items-center rounded-full',
            meta.discClass
          )}
        >
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-medium">
            {primaryLine}
          </span>
          <span className="block text-[13px] text-muted-foreground">
            {formatRelativeTime(new Date(whenIso))}
            {invoice.status !== 'PAID' && (
              <span className="ml-2">· {t.status[invoice.status]}</span>
            )}
          </span>
        </span>
        <span
          className={cn(
            'shrink-0 text-[15px] font-semibold tabular-nums',
            meta.amountClass
          )}
        >
          {invoice.status === 'PAID' ? '+' : ''}
          {invoice.amountSats.toLocaleString()} sats
        </span>
        <ChevronRight className="size-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5" />
      </button>
    </li>
  )
}
