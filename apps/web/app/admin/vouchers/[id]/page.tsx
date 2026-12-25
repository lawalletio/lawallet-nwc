'use client'

import React from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import {
  ChevronDown,
  ChevronLeft,
  ExternalLink,
  Eye,
  EyeOff,
  Info,
  RefreshCw,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { CopyButton } from '@/components/ui/copy-button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible'
import { DesignImage } from '@/components/admin/design-image'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { NpubIdentity } from '@/components/admin/vouchers/npub-identity'
import {
  canRefresh,
  canSend,
  isSpent,
  uncheckedMessage,
  VoucherStatusBadge
} from '@/components/admin/vouchers/voucher-status-badge'
import { SendVoucherDialog } from '@/components/admin/vouchers/send-voucher-dialog'
import { formatBenefit, formatBenefitCap } from '@/lib/vouchers/benefit'
import { truncateNpub } from '@/lib/client/format'
import { isNotFound } from '@/lib/client/api-client'
import { useNow } from '@/lib/client/hooks/use-now'
import {
  useVoucher,
  useVoucherMutations,
  type Voucher
} from '@/lib/client/hooks/use-vouchers'

export default function VoucherDetailPage() {
  const params = useParams<{ id: string }>()
  const router = useRouter()
  const { data: voucher, loading, error, refetch } = useVoucher(params.id)
  const { refreshVoucher, deleteVoucher, deleting } = useVoucherMutations()
  const [refreshing, setRefreshing] = React.useState(false)

  async function handleRefresh() {
    if (!voucher) return
    setRefreshing(true)
    try {
      const { voucher: updated, checked } = await refreshVoucher(voucher.id)
      await refetch()
      if (checked) toast.success('Status refreshed')
      else toast.info(uncheckedMessage(updated.status))
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not reach the service'
      )
    } finally {
      setRefreshing(false)
    }
  }

  async function handleDelete() {
    if (!voucher) return
    const confirmed = window.confirm(
      `Remove “${voucher.name}” from your vouchers? This only removes your copy — the coupon itself stays valid at the merchant.`
    )
    if (!confirmed) return
    try {
      await deleteVoucher(voucher.id)
      toast.success('Voucher removed')
      router.replace('/admin/vouchers')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove it')
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title={voucher?.name ?? 'Voucher'}
        type="subpage"
        onBack={() => router.push('/admin/vouchers')}
      />

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6 sm:px-6">
        <Link
          href="/admin/vouchers"
          className="hidden w-fit items-center gap-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground lg:inline-flex"
        >
          <ChevronLeft className="size-4" />
          All vouchers
        </Link>

        {error && (!voucher || isNotFound(error)) ? (
          <EndpointError
            error={error}
            label="Couldn’t load this voucher"
            onRetry={refetch}
          />
        ) : loading && !voucher ? (
          <DetailSkeleton />
        ) : !voucher ? null : (
          <>
            <Hero voucher={voucher} />
            <NonceSection voucher={voucher} />
            <BenefitSection voucher={voucher} />

            <section className="flex flex-col gap-3">
              <h2 className="lw-label lw-label-slashes">Issued by</h2>
              <NpubIdentity pubkey={voucher.merchantPubkey} role="Merchant" />
              <NpubIdentity
                pubkey={voucher.servicePubkey}
                role="Coupon service"
              />
            </section>

            <Provenance voucher={voucher} />

            <div className="flex flex-wrap items-center gap-2 border-t pt-6 lw-hairline">
              {canSend(voucher) ? (
                <SendVoucherDialog voucher={voucher} />
              ) : null}
              {canRefresh(voucher.status) ? (
                <Button
                  variant="outline"
                  onClick={handleRefresh}
                  disabled={refreshing}
                >
                  {refreshing ? (
                    <Spinner data-icon="inline-start" />
                  ) : (
                    <RefreshCw data-icon="inline-start" />
                  )}
                  Refresh status
                </Button>
              ) : null}
              {/* While it is being sent, this row is the only copy of the code. */}
              {voucher.status === 'TRANSFER_PENDING' ? null : (
                <Button
                  variant="ghost"
                  className="text-danger sm:ml-auto"
                  onClick={handleDelete}
                  disabled={deleting}
                >
                  <Trash2 data-icon="inline-start" />
                  Remove
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function Hero({ voucher }: { voucher: Voucher }) {
  const benefit = formatBenefit(voucher.metadata?.coupon)
  const cap = formatBenefitCap(voucher.metadata?.coupon)

  return (
    <section className="flex animate-fade flex-col gap-6 sm:flex-row sm:items-center sm:gap-8">
      <DesignImage
        src={voucher.imageUrl}
        alt=""
        className="aspect-video w-full shrink-0 rounded-2xl sm:w-80"
      />
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="lw-headline">{voucher.name}</h1>
          <VoucherStatusBadge status={voucher.status} />
        </div>
        {benefit ? (
          <p className="text-xl font-semibold tracking-tight">
            {benefit}
            {cap ? (
              <span className="font-normal text-muted-foreground"> {cap}</span>
            ) : null}
          </p>
        ) : null}
        {voucher.description ? (
          <p className="text-sm text-muted-foreground">{voucher.description}</p>
        ) : null}
        {voucher.url ? (
          // `noopener noreferrer` and the http(s) scheme guard applied on the
          // way in (`externalUrlSchema`) are both load-bearing: this href is
          // supplied by whoever deposited the voucher, not by us.
          <a
            href={voucher.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 w-fit items-center gap-1.5 text-sm font-medium text-tone-light underline-offset-4 hover:underline"
          >
            {offerHost(voucher.url)}
            <ExternalLink className="size-3.5" />
          </a>
        ) : null}
        <Timing voucher={voucher} />
      </div>
    </section>
  )
}

/**
 * Label the offer link with its host rather than a generic "Learn more".
 *
 * The destination is third-party and arrives with the voucher, so showing
 * where the click actually goes is the honest thing to put on it — the same
 * reason a mail client surfaces the domain.
 */
function offerHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '')
  } catch {
    return 'View offer'
  }
}

function Timing({ voucher }: { voucher: Voucher }) {
  const now = useNow()

  if (voucher.status === 'TRANSFERRED') {
    return (
      <p className="text-sm text-muted-foreground">
        Sent{voucher.transferredTo ? ` to ${voucher.transferredTo}` : ''}
      </p>
    )
  }

  if (voucher.status === 'CLAIMED' && voucher.claimedAt) {
    return (
      <p className="text-sm text-muted-foreground">
        Redeemed on {new Date(voucher.claimedAt).toLocaleString()}
      </p>
    )
  }
  if (!voucher.expiresAt) return null
  const expires = new Date(voucher.expiresAt)
  return (
    <p className="text-sm text-muted-foreground">
      {expires.getTime() < now ? 'Expired on' : 'Valid until'}{' '}
      {expires.toLocaleString()}
    </p>
  )
}

/**
 * The coupon code, shown as a QR for the till.
 *
 * The nonce is a bearer credential — anyone who reads it can redeem the
 * coupon. So it stays hidden until the user asks for it, and disappears
 * entirely once the coupon is spent, where showing it would only be a way to
 * leak a code that no longer buys anything.
 */
function NonceSection({ voucher }: { voucher: Voucher }) {
  const [revealed, setRevealed] = React.useState(false)

  if (voucher.status === 'TRANSFERRED') {
    return (
      <section className="lw-inset flex items-start gap-3 rounded-2xl p-4 text-sm text-muted-foreground">
        <Info className="mt-0.5 size-4 shrink-0 text-subtle" aria-hidden />
        <p>
          You sent this coupon
          {voucher.transferredTo ? ` to ${voucher.transferredTo}` : ''}. The
          code here was swapped for a new one when they took it, so it no longer
          buys anything.
        </p>
      </section>
    )
  }

  if (isSpent(voucher.status)) {
    return (
      <section className="lw-inset flex items-start gap-3 rounded-2xl p-4 text-sm text-muted-foreground">
        <Info className="mt-0.5 size-4 shrink-0 text-subtle" aria-hidden />
        <p>
          {voucher.status === 'TRANSFER_PENDING'
            ? 'This coupon is being sent, so its code is hidden. If it stays like this, refresh its status to see whether it arrived.'
            : `This coupon has been ${voucher.status.toLowerCase()}, so its code is no longer shown.`}
        </p>
      </section>
    )
  }

  return (
    <section className="lw-card flex flex-col items-center gap-5 rounded-3xl p-6 sm:p-8">
      <h2 className="lw-label lw-label-slashes">Show this at the till</h2>

      {revealed ? (
        <>
          {/* QrDisplay brings the kit's white tile and its own arrival. */}
          <QrDisplay value={voucher.nonce} size={220} />
          <div className="flex max-w-full animate-fade items-center gap-1 lw-inset rounded-pill py-1 pl-4 pr-1">
            <code className="truncate font-mono text-sm">{voucher.nonce}</code>
            <CopyButton
              value={voucher.nonce}
              label="Coupon code"
              className="size-9 text-muted-foreground"
            />
          </div>
        </>
      ) : (
        <div className="flex size-[252px] flex-col items-center justify-center gap-3 rounded-3xl border border-dashed border-input bg-white/5 text-subtle">
          <EyeOff className="size-8" aria-hidden />
          <span className="text-sm">Code hidden</span>
        </div>
      )}

      <Button
        variant="secondary"
        onClick={() => setRevealed(current => !current)}
      >
        {revealed ? (
          <EyeOff data-icon="inline-start" />
        ) : (
          <Eye data-icon="inline-start" />
        )}
        {revealed ? 'Hide code' : 'Show code'}
      </Button>
      <p className="text-center text-xs text-subtle">
        Anyone with this code can redeem the coupon.
      </p>
    </section>
  )
}

function BenefitSection({ voucher }: { voucher: Voucher }) {
  const coupon = voucher.metadata?.coupon
  if (!voucher.metadata || Object.keys(voucher.metadata).length === 0) {
    return null
  }
  const summary = formatBenefit(coupon)

  return (
    <section className="flex flex-col gap-3">
      <h2 className="lw-label lw-label-slashes">Conditions</h2>
      {/* An unrecognized benefit type still has to be *readable* — the
          protocol's union grows upstream, and hiding what we can't summarize
          would leave the user unable to tell what they hold. */}
      {summary ? null : (
        <p className="text-sm text-muted-foreground">
          This coupon uses terms this version doesn’t summarize yet. The raw
          details are below.
        </p>
      )}
      <pre className="overflow-x-auto rounded-xl border border-border bg-black/30 p-4 font-mono text-xs leading-relaxed text-muted-foreground">
        {JSON.stringify(voucher.metadata, null, 2)}
      </pre>
    </section>
  )
}

function Provenance({ voucher }: { voucher: Voucher }) {
  return (
    <Collapsible className="lw-card rounded-3xl">
      <CollapsibleTrigger className="group flex min-h-14 w-full items-center justify-between gap-2 rounded-3xl px-5 py-4 text-left text-sm font-semibold">
        <span className="flex items-center gap-2">
          {voucher.voucherEvent ? (
            <ShieldCheck className="size-4 text-success" aria-hidden />
          ) : null}
          {voucher.voucherEvent
            ? 'Signed by the coupon service'
            : 'Deposit details'}
        </span>
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          Details
          <ChevronDown
            className="size-4 transition-transform duration-200 ease-out group-data-[state=open]:rotate-180"
            aria-hidden
          />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-4 border-t px-5 py-5 lw-hairline data-[state=open]:animate-fade">
        <dl className="grid gap-x-4 gap-y-3 text-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-muted-foreground">Deposited by</dt>
          <dd className="font-mono text-xs">
            {truncateNpub(voucher.depositedBy, 12)}
          </dd>
          <dt className="text-muted-foreground">Received</dt>
          <dd>{new Date(voucher.createdAt).toLocaleString()}</dd>
          <dt className="text-muted-foreground">Last checked</dt>
          <dd>
            {voucher.statusCheckedAt
              ? new Date(voucher.statusCheckedAt).toLocaleString()
              : 'Never'}
          </dd>
          {voucher.couponId ? (
            <>
              <dt className="text-muted-foreground">Coupon ID</dt>
              <dd className="font-mono text-xs break-all">
                {voucher.couponId}
              </dd>
            </>
          ) : null}
        </dl>

        {voucher.voucherEvent ? (
          <>
            <p className="text-xs text-subtle">
              The signed voucher event (kind 20402), stored as proof of origin.
            </p>
            <pre className="overflow-x-auto rounded-xl border border-border bg-black/30 p-4 font-mono text-xs leading-relaxed text-muted-foreground">
              {JSON.stringify(voucher.voucherEvent, null, 2)}
            </pre>
          </>
        ) : (
          <p className="text-xs text-subtle">
            This voucher arrived without a signed event, so its origin is only
            as trustworthy as the service that deposited it.
          </p>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

function DetailSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="aspect-video w-full rounded-2xl sm:w-80" />
      <Skeleton className="h-10 w-1/2" />
      <Skeleton className="h-5 w-1/3" />
      <Skeleton className="h-64 w-full rounded-3xl" />
    </div>
  )
}
