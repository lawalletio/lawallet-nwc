'use client'

import React from 'react'
import { ExternalLink, RefreshCw, Ticket } from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { VoucherCard } from '@/components/admin/vouchers/voucher-card'
import { VoucherSettingsDialog } from '@/components/admin/vouchers/voucher-settings-dialog'
import {
  canRefresh,
  uncheckedMessage
} from '@/components/admin/vouchers/voucher-status-badge'
import { DevCreateVoucher } from '@/components/admin/vouchers/dev-create-voucher'
import {
  useVoucherMutations,
  useVouchers,
  type Voucher
} from '@/lib/client/hooks/use-vouchers'
import { cn } from '@/lib/utils'

/**
 * Vouchers arrive from outside the wallet, so the useful question here isn't
 * "how do I use this page" but "how does a merchant get a coupon to me" —
 * which is the integrator guide.
 */
const VOUCHERS_DOCS_URL = 'https://docs.lawallet.io/docs/integrations/vouchers'

function DocsLink({ className }: { className?: string }) {
  return (
    <a
      href={VOUCHERS_DOCS_URL}
      target="_blank"
      rel="noreferrer"
      className={cn(
        'inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-tone-light underline-offset-4 hover:underline',
        className
      )}
    >
      How vouchers work
      <ExternalLink className="size-3.5" />
    </a>
  )
}

/**
 * `/admin/vouchers` — the signed-in user's coupon stash.
 *
 * Lives under `/admin` but the data is per-user: `/api/wallet/vouchers` scopes
 * everything by the authenticated pubkey, so a plain USER sees — and only sees
 * — their own vouchers, the same arrangement as Addresses and Remote Wallets.
 *
 * Vouchers arrive from *outside*: an external coupon-manager service deposits
 * them against the user's npub. There is nothing to create here, which is why
 * the header carries deposit settings and a refresh instead of an "Add" CTA.
 */
export default function VouchersPage() {
  const { data: vouchers, loading, error, refetch } = useVouchers()
  const { refreshVoucher } = useVoucherMutations()
  const [busy, setBusy] = React.useState<Set<string>>(new Set())

  const setRefreshing = React.useCallback((id: string, on: boolean) => {
    setBusy(current => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const handleRefresh = React.useCallback(
    async (voucher: Voucher) => {
      setRefreshing(voucher.id, true)
      try {
        const { voucher: updated, checked } = await refreshVoucher(voucher.id)
        if (!checked) {
          toast.info(uncheckedMessage(updated.status))
        } else if (updated.status !== voucher.status) {
          toast.success(
            `${voucher.name} is now ${updated.status.toLowerCase()}`
          )
        } else {
          toast.success('Status confirmed')
        }
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : 'Could not reach the service'
        )
      } finally {
        setRefreshing(voucher.id, false)
      }
    },
    [refreshVoucher, setRefreshing]
  )

  const refreshable = React.useMemo(
    () => (vouchers ?? []).filter(v => canRefresh(v.status)),
    [vouchers]
  )
  const [refreshingAll, setRefreshingAll] = React.useState(false)

  async function handleRefreshAll() {
    setRefreshingAll(true)
    let beingSent = 0
    let failed = 0
    try {
      // Sequential on purpose: each one is an outbound request to somebody
      // else's service, and the server-side rate limiter would reject a burst.
      for (const voucher of refreshable) {
        setRefreshing(voucher.id, true)
        try {
          const { voucher: updated, checked } = await refreshVoucher(voucher.id)
          if (!checked && updated.status === 'TRANSFER_PENDING') beingSent++
        } catch {
          // One unreachable service shouldn't abort the rest.
          failed++
        } finally {
          setRefreshing(voucher.id, false)
        }
      }
      if (failed > 0) {
        toast.error(
          `${failed} of ${refreshable.length} could not be checked. Try again later.`
        )
      }
      if (beingSent > 0) {
        toast.info(
          `${beingSent} still being sent and not checked. Try again in a minute.`
        )
      } else if (failed === 0) {
        toast.success('Statuses refreshed')
      }
    } finally {
      setRefreshingAll(false)
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Vouchers" />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex flex-col gap-2">
            <span className="lw-label lw-label-slashes">Coupons</span>
            <h2 className="text-3xl font-extrabold tracking-tight">
              Your vouchers
            </h2>
            <p className="max-w-xl text-sm text-muted-foreground">
              Coupons that merchants have issued to your Nostr identity. Show
              the code at the till to redeem.
            </p>
            <DocsLink />
          </div>
          <div className="flex flex-wrap gap-2 lg:shrink-0">
            {refreshable.length > 0 ? (
              <Button
                variant="outline"
                onClick={handleRefreshAll}
                disabled={refreshingAll}
              >
                <RefreshCw
                  data-icon="inline-start"
                  className={cn(refreshingAll && 'animate-spin')}
                />
                Refresh all
              </Button>
            ) : null}
            <VoucherSettingsDialog />
            {process.env.NODE_ENV === 'development' && (
              <DevCreateVoucher onCreated={refetch} />
            )}
          </div>
        </div>

        {error && !vouchers ? (
          <EndpointError
            error={error}
            label="Couldn’t load your vouchers"
            onRetry={refetch}
          />
        ) : loading && !vouchers ? (
          <VouchersSkeleton />
        ) : !vouchers || vouchers.length === 0 ? (
          <EmptyState onCreated={refetch} />
        ) : (
          <section
            aria-label="Your vouchers"
            className="stagger-in grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
          >
            {vouchers.map(voucher => (
              <VoucherCard
                key={voucher.id}
                voucher={voucher}
                refreshing={busy.has(voucher.id)}
                onRefresh={() => handleRefresh(voucher)}
              />
            ))}
          </section>
        )}
      </div>
    </div>
  )
}

function VouchersSkeleton() {
  return (
    <section
      aria-label="Loading vouchers"
      className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
    >
      {Array.from({ length: 3 }).map((_, index) => (
        <div
          key={index}
          className="lw-card flex flex-col overflow-hidden rounded-3xl"
        >
          <Skeleton className="aspect-video rounded-none" />
          <div className="flex flex-col gap-3 p-5">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-4 w-full" />
          </div>
        </div>
      ))}
    </section>
  )
}

function EmptyState({ onCreated }: { onCreated?: () => void }) {
  return (
    <div className="flex animate-fade flex-col items-center gap-4 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
      <span className="flex size-14 items-center justify-center rounded-full bg-primary/12 text-tone-light">
        <Ticket className="size-6" aria-hidden />
      </span>
      <h3 className="text-2xl font-extrabold tracking-tight">
        No vouchers yet.
      </h3>
      <p className="max-w-md text-sm text-muted-foreground">
        Merchants issue coupons to your Nostr identity, and they show up here
        automatically. Nothing to set up — though you can restrict which
        services are allowed to send you one.
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <VoucherSettingsDialog />
        {process.env.NODE_ENV === 'development' && (
          <DevCreateVoucher onCreated={onCreated} />
        )}
        <DocsLink />
      </div>
    </div>
  )
}
