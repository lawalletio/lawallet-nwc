'use client'

import {
  AlertTriangle,
  Forward,
  Loader2,
  RefreshCw,
  ShieldCheck,
  WifiOff
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  useProxyPendingBalance,
  useProxyPendingBalanceMutation
} from '@/lib/client/hooks/use-wallet-addresses'
import { formatMsats, formatRelativeTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'

interface ProxyPendingBalanceCardProps {
  username: string
  configuredDestination: string | null
}

/**
 * Operational liability for a deferred Lightning Address proxy. This is not
 * the proxy wallet's spendable balance: it is the exact net amount received
 * for confirmed payer invoices that has not yet been proven forwarded.
 */
export function ProxyPendingBalanceCard({
  username,
  configuredDestination
}: ProxyPendingBalanceCardProps) {
  const t = useT().addresses.pendingBalance
  const { data, loading, error, refetch } = useProxyPendingBalance(username)
  const { forwardPending, forwardingPending } =
    useProxyPendingBalanceMutation(username)

  const pendingCount = data?.pendingPaymentCount ?? 0
  const blockedCount = data?.blockedPaymentCount ?? 0
  const inFlightCount = data?.inFlightPaymentCount ?? 0
  const hasPending = pendingCount > 0
  const destination = data?.destination ?? configuredDestination
  const forwardingActive = inFlightCount > 0
  // One spinner at a time: the refresh control only turns for a refetch, not
  // while the first load or a forward already shows its own.
  const refreshing =
    loading && Boolean(data) && !forwardingActive && !forwardingPending

  async function handleForwardPending() {
    try {
      const result = await forwardPending()
      await refetch()

      if (result.reconciliation.completed > 0) {
        const count = result.reconciliation.completed
        toast.success(t.forwarded(count))
      } else if (result.reconciliation.failed > 0) {
        toast.error(t.stillNeedsAttention)
      } else {
        toast.success(t.started)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t.failed)
      await refetch()
    }
  }

  return (
    <section aria-label={t.label} className="lw-card rounded-3xl p-5 sm:p-6">
      <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          {/* The state is the tile's colour and its icon; the amount itself
              stays white so it reads as a balance, not as an alarm. */}
          <span
            className={cn(
              'grid size-11 shrink-0 place-items-center rounded-lg',
              hasPending
                ? 'bg-warning/14 text-warning'
                : 'bg-success/14 text-success'
            )}
          >
            {hasPending ? (
              <Forward className="size-5" aria-hidden />
            ) : (
              <ShieldCheck className="size-5" aria-hidden />
            )}
          </span>

          <div className="min-w-0">
            <div className="flex min-h-6 flex-wrap items-center gap-2">
              <p className="lw-label">{t.title}</p>
              {blockedCount > 0 && (
                <Badge variant="destructive">
                  <AlertTriangle className="size-3" aria-hidden />
                  {t.blocked(blockedCount)}
                </Badge>
              )}
              {inFlightCount > 0 && (
                <Badge variant="warning">{t.resolving(inFlightCount)}</Badge>
              )}
            </div>

            {error ? (
              <div className="mt-2 inline-flex items-center gap-1.5 text-sm text-danger">
                <WifiOff className="size-3.5" aria-hidden />
                {t.unavailable}
              </div>
            ) : !data && loading ? (
              <div className="mt-3">
                <Spinner size={24} className="text-muted-foreground" />
              </div>
            ) : (
              <>
                <p className="lw-balance mt-2 text-3xl">
                  {formatMsats(data?.pendingAmountMsats ?? '0')}
                </p>
                <p className="mt-1.5 text-[13px] text-muted-foreground">
                  {hasPending ? t.netAcross(pendingCount) : t.allForwarded}
                </p>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t lw-hairline pt-4 lg:flex-nowrap lg:justify-end lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
          <div className="min-w-0 text-left lg:text-right">
            <p className="truncate font-mono text-[13px] text-foreground">
              {destination ?? t.noDestination}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {data?.oldestPendingAt && hasPending
                ? t.oldestPending(formatRelativeTime(data.oldestPendingAt))
                : t.configuredDestination}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {hasPending && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleForwardPending()}
                disabled={loading || forwardingPending || forwardingActive}
                aria-label={
                  forwardingActive || forwardingPending
                    ? t.forwardingAria
                    : t.forwardAria
                }
                title={forwardingActive ? t.inProgressHint : t.forwardHint}
              >
                {forwardingActive || forwardingPending ? (
                  <Loader2 className="animate-spin" />
                ) : (
                  <Forward />
                )}
                {forwardingActive
                  ? t.forwarding
                  : forwardingPending
                    ? t.starting
                    : t.forwardPending}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => void refetch()}
              disabled={loading}
              aria-label={t.refresh}
              title={t.refresh}
              className="text-muted-foreground hover:text-foreground"
            >
              {refreshing ? (
                <Loader2 className="animate-spin" />
              ) : (
                <RefreshCw />
              )}
            </Button>
          </div>
        </div>
      </div>
    </section>
  )
}
