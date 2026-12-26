'use client'

import {
  Activity as ActivityIcon,
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  Clock3,
  RotateCcw,
  Route,
  WifiOff
} from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import { CopyButton } from '@/components/ui/copy-button'
import { Spinner } from '@/components/ui/spinner'
import { ForwardingStatusBadge } from '@/components/wallet/shared/forwarding-status'
import {
  useAddressInvoices,
  type AddressInvoice,
  type AddressProxyAttempt,
  type AddressProxyPayment
} from '@/lib/client/hooks/use-wallet-addresses'
import {
  formatDateTime,
  formatMsats,
  formatRelativeTime
} from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'

interface ProxyForwardingActivityProps {
  username: string
}

type ProxyInvoice = AddressInvoice & { proxy: AddressProxyPayment }

/**
 * Operational timeline for one deferred-proxy address. Every destination
 * attempt is kept visible, including rejected and ambiguous attempts, so the
 * owner can correlate a retry with the listener request journal.
 */
export function ProxyForwardingActivity({
  username
}: ProxyForwardingActivityProps) {
  const t = useT().addresses.forwardingActivity
  const { data, loading, error } = useAddressInvoices(username)
  const invoices = data?.invoices ?? []
  const proxyInvoices = invoices.filter(
    (invoice): invoice is ProxyInvoice => invoice.proxy !== null
  )
  let attemptCount = 0
  let retryCount = 0
  let attentionCount = 0
  for (const invoice of proxyInvoices) {
    attemptCount += invoice.proxy.attemptCount
    retryCount += invoice.proxy.retryCount
    if (invoice.proxy.status === 'BLOCKED' || invoice.proxy.lastError) {
      attentionCount += 1
    }
  }

  return (
    <Card className="overflow-hidden">
      <CardHeader className="p-5 sm:p-6">
        <div className="flex min-w-0 items-start gap-4">
          <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/14 text-tone-light">
            <ActivityIcon className="size-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <CardTitle
              role="heading"
              aria-level={3}
              className="leading-tight text-foreground"
            >
              {t.title}
            </CardTitle>
            <CardDescription className="mt-1 text-sm font-normal tracking-normal">
              {t.description}
            </CardDescription>
          </div>
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {proxyInvoices.length > 0 ? (
          <div className="grid grid-cols-3 divide-x divide-white/6 border-t lw-hairline">
            <ActivityMetric label={t.payments} value={proxyInvoices.length} />
            <ActivityMetric label={t.attempts} value={attemptCount} />
            <ActivityMetric
              label={t.needsAttention}
              value={attentionCount}
              destructive={attentionCount > 0}
            />
          </div>
        ) : null}

        {error && proxyInvoices.length === 0 ? (
          <div className="border-t lw-hairline p-5 sm:p-6">
            <Alert variant="destructive">
              <WifiOff className="size-4" aria-hidden />
              <AlertTitle>{t.unavailableTitle}</AlertTitle>
              <AlertDescription>{t.unavailableBody}</AlertDescription>
            </Alert>
          </div>
        ) : proxyInvoices.length === 0 && loading ? (
          <div className="flex items-center justify-center border-t lw-hairline py-14">
            <Spinner size={24} className="text-muted-foreground" />
          </div>
        ) : proxyInvoices.length === 0 ? (
          <div className="flex items-center gap-4 border-t lw-hairline px-5 py-10 sm:px-6">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-white/8 text-muted-foreground">
              <Clock3 className="size-5" aria-hidden />
            </span>
            <div>
              <p className="text-[15px] font-medium text-foreground">
                {t.emptyTitle}
              </p>
              <p className="mt-0.5 text-[13px] text-muted-foreground">
                {t.emptyBody}
              </p>
            </div>
          </div>
        ) : (
          <div className="stagger-in divide-y divide-white/6 border-t lw-hairline">
            {proxyInvoices.map(invoice => (
              <ProxyPaymentActivity key={invoice.id} invoice={invoice} />
            ))}
          </div>
        )}

        {retryCount > 0 ? (
          <div className="flex items-center gap-2 border-t lw-hairline px-5 py-3.5 text-[13px] text-muted-foreground sm:px-6">
            <RotateCcw className="size-3.5" aria-hidden />
            {t.recordedRetries(retryCount)}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function ActivityMetric({
  label,
  value,
  destructive = false
}: {
  label: string
  value: number
  destructive?: boolean
}) {
  return (
    <div className="px-5 py-4 sm:px-6">
      <p className="lw-label text-[10px] leading-snug text-subtle sm:text-[11px]">
        {label}
      </p>
      <p
        className={cn(
          'lw-balance mt-2 flex items-center gap-1.5 text-2xl',
          destructive ? 'text-danger' : 'text-foreground'
        )}
      >
        {destructive ? <AlertTriangle className="size-4" aria-hidden /> : null}
        {value.toLocaleString()}
      </p>
    </div>
  )
}

function ProxyPaymentActivity({ invoice }: { invoice: ProxyInvoice }) {
  const t = useT().addresses.forwardingActivity
  const { proxy } = invoice
  const sourceTime = proxy.sourcePaidAt ?? invoice.paidAt ?? invoice.createdAt
  const hasWorkerLease = proxy.leaseExpiresAt !== null

  return (
    <article className="[contain-intrinsic-size:0_220px] [content-visibility:auto]">
      <header className="flex flex-col gap-3 px-5 pt-5 sm:flex-row sm:items-start sm:justify-between sm:px-6">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-[38px] shrink-0 place-items-center rounded-full bg-success/14 text-success">
            <ArrowDownLeft className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[15px] font-medium">{t.paymentReceived}</p>
              <ForwardingStatusBadge status={proxy.status} />
              {hasWorkerLease ? (
                <Badge
                  variant="secondary"
                  title={t.leaseExpires(formatDateTime(proxy.leaseExpiresAt!))}
                >
                  {t.workerLease}
                </Badge>
              ) : null}
            </div>
            <p className="mt-1.5 flex items-start gap-1.5 break-all font-mono text-xs text-muted-foreground">
              <ArrowRight
                className="mt-px size-3.5 shrink-0 text-subtle"
                aria-hidden
              />
              {proxy.destination}
            </p>
            <p className="mt-1 text-xs text-subtle">
              {formatDateTime(sourceTime)} · {formatRelativeTime(sourceTime)}
            </p>
          </div>
        </div>
        <div className="shrink-0 pl-[50px] text-left sm:pl-0 sm:text-right">
          <p className="text-[15px] font-semibold tabular-nums text-success">
            +{formatMsats(proxy.grossAmountMsats)}
          </p>
          <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
            {t.net(formatMsats(proxy.destinationAmountMsats))}
          </p>
        </div>
      </header>

      <div className="px-5 pb-5 pt-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Route className="size-3.5 text-subtle" aria-hidden />
            <p className="lw-label text-[11px] text-subtle">
              {t.destinationAttempts}
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            {t.counts(proxy.attemptCount, proxy.retryCount)}
          </p>
        </div>

        {proxy.lastError ? (
          <Alert variant="destructive" className="mt-3">
            <AlertTriangle className="size-4" aria-hidden />
            <AlertTitle>{t.latestError}</AlertTitle>
            <AlertDescription className="wrap-break-word">
              {proxy.lastError}
            </AlertDescription>
          </Alert>
        ) : null}

        {proxy.attempts.length === 0 ? (
          <div className="mt-3 rounded-xl border border-dashed border-input px-4 py-4 text-[13px] text-muted-foreground">
            {t.noAttempt}{' '}
            <span className="text-foreground">
              {formatDateTime(proxy.nextRetryAt)}
            </span>
          </div>
        ) : (
          <ol className="lw-inset mt-3 divide-y divide-white/6 rounded-2xl">
            {proxy.attempts.map(attempt => (
              <AttemptActivity
                key={attempt.id}
                attempt={attempt}
                destination={proxy.destination}
              />
            ))}
          </ol>
        )}
      </div>
    </article>
  )
}

function AttemptActivity({
  attempt,
  destination
}: {
  attempt: AddressProxyAttempt
  destination: string
}) {
  const ta = useT().addresses
  const t = ta.forwardingActivity
  const label =
    attempt.attemptNo === 1
      ? t.initialForward
      : t.retryNo(attempt.attemptNo - 1)
  const when = attempt.resolvedAt ?? attempt.updatedAt

  return (
    <li className="relative py-4 pl-10 pr-4">
      {/* The dot repeats what the status badge beside it says in words. */}
      <span
        className={cn(
          'absolute left-4 top-[22px] size-2.5 rounded-full',
          attempt.status === 'SUCCEEDED'
            ? 'bg-success'
            : ['REJECTED', 'EXPIRED'].includes(attempt.status)
              ? 'bg-danger'
              : 'bg-white/40'
        )}
        aria-hidden
      />
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium">{label}</p>
              <ForwardingStatusBadge status={attempt.status} />
            </div>
            <p className="mt-1 text-xs text-subtle">
              {ta.attemptNo(attempt.attemptNo)} ·{' '}
              {formatDateTime(attempt.createdAt)}
            </p>
          </div>
          <div className="text-left sm:text-right">
            <p className="text-sm font-semibold tabular-nums">
              {formatMsats(attempt.amountMsats)}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {attempt.routingFeeMsats
                ? t.routingFee(formatMsats(attempt.routingFeeMsats))
                : t.updatedAgo(formatRelativeTime(when))}
            </p>
          </div>
        </div>

        <p className="break-all text-[13px] text-muted-foreground">
          {ta.destination}{' '}
          <span className="font-mono text-foreground">{destination}</span>
        </p>

        {attempt.errorCode || attempt.errorMessage ? (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" aria-hidden />
            <AlertTitle>{attempt.errorCode ?? t.forwardingError}</AlertTitle>
            <AlertDescription className="wrap-break-word">
              {attempt.errorMessage ?? t.notAccepted}
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
          <DebugIdentifier label={t.requestId} value={attempt.requestId} />
          <DebugIdentifier label={ta.paymentHash} value={attempt.paymentHash} />
          <DebugIdentifier
            label={ta.destinationInvoice}
            value={attempt.bolt11}
            className="sm:col-span-2"
          />
        </div>
      </div>
    </li>
  )
}

function DebugIdentifier({
  label,
  value,
  className
}: {
  label: string
  value: string
  className?: string
}) {
  return (
    <div className={cn('flex min-w-0 items-center gap-1.5', className)}>
      <div className="min-w-0 flex-1">
        <p className="lw-label text-[10px] text-subtle">{label}</p>
        <p
          className="mt-1.5 truncate font-mono text-xs text-foreground"
          title={value}
        >
          {value}
        </p>
      </div>
      <CopyButton value={value} label={label} />
    </div>
  )
}
