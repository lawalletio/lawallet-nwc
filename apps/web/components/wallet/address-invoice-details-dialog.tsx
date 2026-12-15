'use client'

import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock3,
  Copy,
  PencilLine,
  ReceiptText,
  RefreshCw,
  Route
} from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/ui/copy-button'
import { ForwardingStatusBadge } from '@/components/wallet/shared/forwarding-status'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import type {
  AddressInvoice,
  AddressProxyAttempt
} from '@/lib/client/hooks/use-wallet-addresses'
import { useProxyForwardingMutations } from '@/lib/client/hooks/use-wallet-addresses'
import { formatDateTime, formatMsats } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'

interface AddressInvoiceDetailsDialogProps {
  username: string
  invoice: AddressInvoice | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onUpdated: () => Promise<void>
}

export function AddressInvoiceDetailsDialog({
  username,
  invoice,
  open,
  onOpenChange,
  onUpdated
}: AddressInvoiceDetailsDialogProps) {
  const t = useT()
  const td = t.addresses.invoiceDetails
  const [changingDestination, setChangingDestination] = useState(false)
  const [destination, setDestination] = useState('')
  const [pendingAction, setPendingAction] = useState<
    'retry' | 'change_destination' | null
  >(null)
  const { retryForwarding, changeDestination, recovering, recoveryError } =
    useProxyForwardingMutations(username, invoice?.id ?? null)

  useEffect(() => {
    setDestination(invoice?.proxy?.destination ?? '')
    setChangingDestination(false)
    setPendingAction(null)
  }, [invoice?.id, invoice?.proxy?.destination])

  if (!invoice) return null

  const proxy = invoice.proxy
  const currentAttempt = proxy?.attempts[0] ?? null
  const canRecover = proxy?.status === 'BLOCKED' && !!proxy.lastError

  async function handleRetry() {
    setPendingAction('retry')
    try {
      const result = await retryForwarding()
      await onUpdated()
      if (result.payment?.status === 'BLOCKED') {
        toast.error(result.payment.lastError ?? td.stillBlocked)
      } else if (result.payment?.status === 'COMPLETED') {
        toast.success(td.completed)
      } else {
        toast.success(td.retryStarted)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : td.retryFailed)
    } finally {
      setPendingAction(null)
    }
  }

  async function handleDestinationChange(
    event: React.FormEvent<HTMLFormElement>
  ) {
    event.preventDefault()
    setPendingAction('change_destination')
    try {
      await changeDestination(destination.trim())
      await onUpdated()
      setChangingDestination(false)
      toast.success(td.destinationUpdated)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : td.changeFailed)
    } finally {
      setPendingAction(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-3xl">
        {/* `pr-14` keeps the amount clear of the dialog's close button. */}
        <DialogHeader className="border-b lw-hairline py-6 pl-6 pr-14!">
          <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
            <div className="grid size-11 shrink-0 place-items-center rounded-full bg-success/14 text-success">
              <ArrowDownLeft className="size-5" aria-hidden />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <DialogTitle>{proxy ? td.proxyTitle : td.title}</DialogTitle>
                <ForwardingStatusBadge
                  status={proxy?.status ?? invoice.status}
                />
              </div>
              <DialogDescription className="mt-1.5 wrap-break-word">
                {proxy ? td.routedTo(proxy.destination) : invoice.description}
              </DialogDescription>
            </div>
            <div className="basis-full pl-14 sm:basis-auto sm:shrink-0 sm:pl-0 sm:text-right">
              <p className="lw-balance text-2xl text-success">
                +{formatMsats(invoice.amountMsats)}
              </p>
              <p className="mt-1.5 text-xs text-subtle">
                {formatDateTime(invoice.paidAt ?? invoice.createdAt)}
              </p>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-8 p-6">
          {proxy && (
            <>
              <section aria-labelledby="payment-flow-title">
                <SectionTitle
                  id="payment-flow-title"
                  icon={Route}
                  title={td.paymentPath}
                  subtitle={td.serviceFeePct((proxy.feeBps / 100).toFixed(2))}
                />
                <div className="mt-3 grid items-stretch gap-2 sm:grid-cols-[1fr_auto_1fr_auto_1fr]">
                  <FlowStep
                    eyebrow={td.received}
                    value={formatMsats(proxy.grossAmountMsats)}
                    detail={td.incomingInvoice}
                    tone="positive"
                  />
                  <FlowArrow />
                  <FlowStep
                    eyebrow={td.serviceFee}
                    value={`−${formatMsats(proxy.serviceFeeMsats)}`}
                    detail={td.bpsRetained(proxy.feeBps)}
                    tone="fee"
                  />
                  <FlowArrow />
                  <FlowStep
                    eyebrow={t.addresses.destination}
                    value={formatMsats(proxy.destinationAmountMsats)}
                    detail={
                      proxy.forwardedAt ? td.forwarded : td.reservedToForward
                    }
                  />
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-input px-4 py-3 text-[13px]">
                  <span className="text-muted-foreground">
                    {td.routingFeeByProxy}
                  </span>
                  <span className="font-medium tabular-nums">
                    {proxy.routingFeeMsats
                      ? formatMsats(proxy.routingFeeMsats)
                      : td.notChargedYet}
                  </span>
                </div>
              </section>

              {proxy.lastError && (
                <Alert variant="destructive" role="status">
                  <AlertTriangle className="size-4" aria-hidden />
                  <AlertTitle>{td.needsAttention}</AlertTitle>
                  <AlertDescription className="wrap-break-word">
                    {proxy.lastError}
                  </AlertDescription>

                  {canRecover && (
                    <div className="mt-4 border-t border-danger/20 pt-4">
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          onClick={() => void handleRetry()}
                          disabled={recovering}
                        >
                          <RefreshCw
                            className={cn(
                              pendingAction === 'retry' && 'animate-spin'
                            )}
                          />
                          {td.retryForwarding}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() =>
                            setChangingDestination(value => !value)
                          }
                          disabled={recovering}
                        >
                          <PencilLine />
                          {td.changeAddress}
                        </Button>
                      </div>

                      {changingDestination && (
                        <form
                          className="mt-4 animate-fade rounded-xl bg-black/30 p-4"
                          onSubmit={event =>
                            void handleDestinationChange(event)
                          }
                        >
                          <label
                            htmlFor={`proxy-destination-${invoice.id}`}
                            className="text-[13px] font-medium text-muted-foreground"
                          >
                            {td.newAddress}
                          </label>
                          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                            <LightningAddressInput
                              id={`proxy-destination-${invoice.id}`}
                              value={destination}
                              onChange={setDestination}
                              placeholder="name@example.com"
                              disabled={recovering}
                              className="font-mono text-sm"
                            />
                            <Button
                              type="submit"
                              variant="secondary"
                              className="shrink-0"
                              disabled={
                                recovering ||
                                destination.trim().toLowerCase() ===
                                  proxy.destination.toLowerCase()
                              }
                            >
                              {pendingAction === 'change_destination' && (
                                <RefreshCw className="animate-spin" />
                              )}
                              {td.saveDestination}
                            </Button>
                          </div>
                          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                            {td.rerouteNote}
                          </p>
                          {recoveryError && (
                            <p className="mt-2 flex items-start gap-1.5 text-[13px] text-danger">
                              <AlertTriangle
                                className="mt-0.5 size-3.5 shrink-0"
                                aria-hidden
                              />
                              {recoveryError.message}
                            </p>
                          )}
                        </form>
                      )}
                    </div>
                  )}
                </Alert>
              )}
            </>
          )}

          <section
            aria-labelledby="invoice-payloads-title"
            className="space-y-3"
          >
            <SectionTitle
              id="invoice-payloads-title"
              icon={ReceiptText}
              title={td.invoices}
              subtitle={proxy ? td.bothLegs : td.receiveLeg}
            />
            <div className="grid gap-3 md:grid-cols-2">
              <InvoicePayload
                title={td.incomingInvoice}
                status={invoice.status}
                amountMsats={invoice.amountMsats}
                bolt11={invoice.bolt11}
                paymentHash={invoice.paymentHash}
                createdAt={invoice.createdAt}
                resolvedAt={invoice.paidAt}
              />
              {proxy && (
                <DestinationInvoice
                  attempt={currentAttempt}
                  expectedAmountMsats={proxy.destinationAmountMsats}
                  destination={proxy.destination}
                />
              )}
            </div>
          </section>

          {proxy && (
            <section aria-labelledby="settlement-title">
              <SectionTitle
                id="settlement-title"
                icon={Clock3}
                title={td.settlement}
                subtitle={td.forwardingAttempts(proxy.attemptCount)}
              />
              <dl className="lw-inset mt-3 grid overflow-hidden rounded-2xl text-sm sm:grid-cols-2">
                <DetailItem
                  label={td.sourceSettled}
                  value={formatOptionalDate(proxy.sourcePaidAt, td.notYet)}
                />
                <DetailItem
                  label={td.forwarded}
                  value={formatOptionalDate(proxy.forwardedAt, td.notYet)}
                />
                <DetailItem
                  label={td.forwardedAmount}
                  value={
                    proxy.forwardedAmountMsats
                      ? formatMsats(proxy.forwardedAmountMsats)
                      : td.notForwarded
                  }
                />
                <DetailItem
                  label={td.retries}
                  value={proxy.retryCount.toLocaleString()}
                />
                <DetailItem
                  label={td.zapReceipt}
                  value={
                    proxy.receiptPublishedAt
                      ? td.published(formatDateTime(proxy.receiptPublishedAt))
                      : td.notPublished
                  }
                />
                <DetailItem
                  label={td.updated}
                  value={formatDateTime(proxy.updatedAt)}
                />
              </dl>
              {proxy.receiptEventId && (
                <div className="mt-4">
                  <CopyValue
                    label={td.zapReceiptEvent}
                    value={proxy.receiptEventId}
                  />
                </div>
              )}
            </section>
          )}

          {proxy && proxy.attempts.length > 1 && (
            <section aria-labelledby="attempt-history-title">
              <SectionTitle
                id="attempt-history-title"
                icon={Clock3}
                title={td.attemptHistory}
                subtitle={td.latestOf(
                  proxy.attempts.length,
                  proxy.attemptCount
                )}
              />
              <div className="lw-inset mt-3 divide-y divide-white/6 overflow-hidden rounded-2xl">
                {proxy.attempts.map(attempt => (
                  <div
                    key={attempt.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]"
                  >
                    <div>
                      <span className="font-medium">
                        {t.addresses.attemptNo(attempt.attemptNo)}
                      </span>
                      <span className="ml-2 text-muted-foreground">
                        {formatDateTime(attempt.createdAt)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium tabular-nums">
                        {formatMsats(attempt.amountMsats)}
                      </span>
                      <ForwardingStatusBadge status={attempt.status} />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * One stop on the payment's path. The destination is the step that matters,
 * so it alone is lit in the page tone; money in carries the success colour on
 * its arrow, never on the figure by itself.
 */
function FlowStep({
  eyebrow,
  value,
  detail,
  tone = 'default'
}: {
  eyebrow: string
  value: string
  detail: string
  tone?: 'default' | 'positive' | 'fee'
}) {
  return (
    <div
      className={cn(
        'rounded-2xl p-4',
        tone === 'default' ? 'lw-tint' : 'lw-inset'
      )}
    >
      <p className="lw-label flex items-center gap-1.5 text-[10px] text-subtle">
        {tone === 'positive' && (
          <ArrowDownLeft className="size-3 text-success" aria-hidden />
        )}
        {eyebrow}
      </p>
      <p className="lw-balance mt-2.5 text-xl">{value}</p>
      <p className="mt-1.5 text-xs text-muted-foreground">{detail}</p>
    </div>
  )
}

function FlowArrow() {
  return (
    <div className="grid place-items-center text-subtle">
      <ArrowRight className="size-4 rotate-90 sm:rotate-0" aria-hidden />
    </div>
  )
}

function DestinationInvoice({
  attempt,
  expectedAmountMsats,
  destination
}: {
  attempt: AddressProxyAttempt | null
  expectedAmountMsats: string
  destination: string
}) {
  const t = useT()
  const td = t.addresses.invoiceDetails
  if (!attempt) {
    return (
      <div className="flex min-h-48 flex-col rounded-2xl border border-dashed border-input p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[15px] font-medium">
            {t.addresses.destinationInvoice}
          </p>
          <Badge variant="outline">{td.notRecorded}</Badge>
        </div>
        <div className="grid flex-1 place-items-center py-5 text-center">
          <div>
            <p className="break-all font-mono text-sm">{destination}</p>
            <p className="mt-1.5 text-[13px] tabular-nums text-muted-foreground">
              {td.expectedAmount(formatMsats(expectedAmountMsats))}
            </p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <InvoicePayload
      title={td.destinationInvoiceNo(attempt.attemptNo)}
      status={attempt.status}
      amountMsats={attempt.amountMsats}
      bolt11={attempt.bolt11}
      paymentHash={attempt.paymentHash}
      createdAt={attempt.createdAt}
      resolvedAt={attempt.resolvedAt}
      error={attempt.errorMessage}
    />
  )
}

function InvoicePayload({
  title,
  status,
  amountMsats,
  bolt11,
  paymentHash,
  createdAt,
  resolvedAt,
  error
}: {
  title: string
  status: string
  amountMsats: string
  bolt11: string
  paymentHash: string
  createdAt: string
  resolvedAt: string | null
  error?: string | null
}) {
  const t = useT()
  const td = t.addresses.invoiceDetails
  return (
    <div className="lw-inset min-w-0 rounded-2xl p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[15px] font-medium">{title}</p>
          <p className="mt-0.5 text-[13px] tabular-nums text-muted-foreground">
            {formatMsats(amountMsats)}
          </p>
        </div>
        <ForwardingStatusBadge status={status} />
      </div>
      <div className="mt-4 space-y-3">
        <CopyValue label="BOLT11" value={bolt11} multiline />
        <CopyValue label={t.addresses.paymentHash} value={paymentHash} />
        <div className="grid grid-cols-2 gap-3 pt-1 text-[13px]">
          <div>
            <p className="text-subtle">{td.created}</p>
            <p className="mt-0.5">{formatDateTime(createdAt)}</p>
          </div>
          <div>
            <p className="text-subtle">{td.resolved}</p>
            <p className="mt-0.5">
              {formatOptionalDate(resolvedAt, td.notYet)}
            </p>
          </div>
        </div>
        {error && (
          <p className="flex items-start gap-1.5 text-[13px] text-danger">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {error}
          </p>
        )}
      </div>
    </div>
  )
}

function CopyValue({
  label,
  value,
  multiline = false
}: {
  label: string
  value: string
  multiline?: boolean
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="lw-label text-[10px] text-subtle">{label}</p>
        <CopyButton value={value} label={label} />
      </div>
      <code
        className={cn(
          'block rounded-md bg-black/30 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground',
          multiline ? 'max-h-24 overflow-y-auto break-all' : 'truncate'
        )}
        title={multiline ? undefined : value}
      >
        {value}
      </code>
    </div>
  )
}

/**
 * A cell of the settlement grid: one column on a phone, two from `sm`. Every
 * cell but the first row's carries the hairline above it.
 */
function DetailItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-t border-white/6 px-4 py-3 first:border-t-0 sm:odd:border-r sm:nth-2:border-t-0">
      <dt className="lw-label text-[10px] text-subtle">{label}</dt>
      <dd className="mt-2 wrap-break-word tabular-nums">{value}</dd>
    </div>
  )
}

function SectionTitle({
  id,
  icon: Icon,
  title,
  subtitle
}: {
  id: string
  icon: React.ComponentType<{ className?: string }>
  title: string
  subtitle: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <Icon className="size-4 text-subtle" />
      <h3 id={id} className="text-[15px] font-semibold">
        {title}
      </h3>
      <span className="text-[13px] text-muted-foreground">· {subtitle}</span>
    </div>
  )
}

function formatOptionalDate(value: string | null, notYet: string): string {
  return value ? formatDateTime(value) : notYet
}
