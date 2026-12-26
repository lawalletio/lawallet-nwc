'use client'

import React, { useMemo, useState } from 'react'
import { Gift, TriangleAlert } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { TableSkeleton } from '@/components/admin/skeletons/table-skeleton'
import { CreateWithdrawLinkDialog } from '@/components/admin/withdraw-links/create-withdraw-link-dialog'
import { WithdrawLinkRowActions } from '@/components/admin/withdraw-links/withdraw-link-row-actions'
import { WithdrawLinkShareDialog } from '@/components/admin/withdraw-links/withdraw-link-share-dialog'
import { WithdrawLinkStatusBadge } from '@/components/admin/withdraw-links/withdraw-link-status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import { EmptyStateHero } from '@/components/admin/empty-state'
import {
  useWithdrawLinksPage,
  type WithdrawLinkData,
  type WithdrawLinkDetail
} from '@/lib/client/hooks/use-withdraw-links'

const PAGE_SIZE = 10

/**
 * `/admin/withdraw-links` — the signed-in user's single-use withdraw links.
 * Per-user like Remote Wallets: every role sees only their own links.
 */
export default function WithdrawLinksPage() {
  const pagination = useCursorPagination()
  const { data, loading, error, refetch } = useWithdrawLinksPage({
    limit: PAGE_SIZE,
    cursor: pagination.cursor
  })
  const links = data?.items
  const [share, setShare] = useState<{
    id: string
    initial: WithdrawLinkDetail | null
  } | null>(null)

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Withdraw links" />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex flex-col gap-2">
            <span className="lw-label lw-label-slashes">Payouts</span>
            <h2 className="text-3xl font-extrabold tracking-tight">
              Your withdraw links
            </h2>
            <p className="max-w-xl text-sm text-muted-foreground">
              Fixed-amount, single-use links anyone can claim into their own
              wallet. Paid from your wallet only when claimed.
            </p>
          </div>
          <div className="shrink-0">
            <CreateWithdrawLinkDialog
              onCreated={link => setShare({ id: link.id, initial: link })}
            />
          </div>
        </div>

        {/* Above whatever rows are still on screen, never instead of them. */}
        <EndpointError
          error={error}
          label={
            links?.length
              ? 'Couldn’t load your links. These are the last ones that loaded.'
              : 'Couldn’t load your links'
          }
          onRetry={refetch}
        />
        {loading && !links ? (
          <TableSkeleton rows={3} columns={5} />
        ) : error && !links?.length ? null : !links ||
          (links.length === 0 && pagination.page === 1) ? (
          <EmptyState />
        ) : (
          <LinksTable
            links={links}
            onShowQr={id => setShare({ id, initial: null })}
          />
        )}

        {/* Outside the states above so it stays mounted through them: the
            focused button survives a page load, and Previous is still there
            when a later page fails. */}
        <CursorPagination
          label="links"
          page={pagination.page}
          hasNext={!!data?.nextCursor}
          loading={loading}
          onPrevious={pagination.previous}
          onNext={() => pagination.next(data?.nextCursor)}
        />
      </div>

      <WithdrawLinkShareDialog
        linkId={share?.id ?? null}
        initial={share?.initial}
        open={share !== null}
        onOpenChange={open => !open && setShare(null)}
      />
    </div>
  )
}

function EmptyState() {
  return (
    <EmptyStateHero
      icon={<Gift className="size-6" aria-hidden />}
      title="No withdraw links yet."
      body="Gift sats, pay a bounty or hand out a printed voucher: create a link, share its QR, and whoever opens it claims the sats once."
    />
  )
}

function LinksTable({
  links,
  onShowQr
}: {
  links: WithdrawLinkData[]
  onShowQr: (id: string) => void
}) {
  const { data: wallets } = useRemoteWallets()
  const walletNames = useMemo(
    () => new Map((wallets ?? []).map(w => [w.id, w.name])),
    [wallets]
  )

  return (
    <div className="lw-card overflow-hidden rounded-3xl">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="sm:text-right">Amount</TableHead>
            <TableHead className="hidden sm:table-cell">Note</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden md:table-cell">Paid from</TableHead>
            <TableHead className="hidden sm:table-cell">Expires</TableHead>
            <TableHead className="w-0 text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {links.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell
                colSpan={6}
                className="py-16 text-center text-sm text-muted-foreground"
              >
                No more links.
              </TableCell>
            </TableRow>
          )}
          {links.map(link => (
            <TableRow key={link.id}>
              <TableCell className="sm:text-right">
                <span className="whitespace-nowrap font-semibold">
                  {link.amountSats.toLocaleString()}{' '}
                  <span className="font-normal text-muted-foreground">
                    sats
                  </span>
                </span>
                {/* On a phone the note rides under the amount. */}
                {link.description && (
                  <span className="block max-w-[9rem] truncate text-xs text-subtle sm:hidden">
                    {link.description}
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden max-w-48 truncate text-muted-foreground sm:table-cell">
                {link.description ?? <span className="text-subtle">—</span>}
              </TableCell>
              <TableCell>
                <div className="flex flex-col items-start gap-1">
                  <WithdrawLinkStatusBadge status={link.status} />
                  {link.status === 'ACTIVE' && link.lastError && (
                    <span
                      className="flex items-start gap-1 text-xs text-warning"
                      title="The last claim attempt failed; the link is still claimable."
                    >
                      <TriangleAlert
                        className="mt-px size-3 shrink-0"
                        aria-hidden
                      />
                      Last try:{' '}
                      {link.lastError.replaceAll('_', ' ').toLowerCase()}
                    </span>
                  )}
                  {link.status === 'PENDING' && link.claimedAt && (
                    <span className="max-w-64 text-xs whitespace-normal text-muted-foreground">
                      Claimed {fromNow(link.claimedAt)}
                      {link.lastError === 'WALLET_REPORTS_FAILED'
                        ? '. Your wallet reports that the payment failed. Some wallets correct that later, so the link can’t be claimed again for at least a day after the claim, and until the recipient’s invoice expires. Its own expiry is not extended: it may come back expired, or closed.'
                        : '. Your wallet has not confirmed the payment yet.'}
                    </span>
                  )}
                  {/* …and the expiry under the status. */}
                  {link.status !== 'REVOKED' && (
                    <span className="text-xs text-subtle sm:hidden">
                      {link.status === 'ACTIVE' || link.status === 'PENDING'
                        ? `Expires ${expiryLabel(link)}`
                        : expiryLabel(link)}
                    </span>
                  )}
                </div>
              </TableCell>
              <TableCell className="hidden whitespace-nowrap text-muted-foreground md:table-cell">
                {walletNames.get(link.walletId) ?? 'Removed wallet'}
              </TableCell>
              <TableCell
                className="hidden whitespace-nowrap text-muted-foreground sm:table-cell"
                title={new Date(link.expiresAt).toLocaleString()}
              >
                {expiryLabel(link)}
              </TableCell>
              <TableCell className="text-right">
                <WithdrawLinkRowActions
                  link={link}
                  onShowQr={() => onShowQr(link.id)}
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function expiryLabel(link: WithdrawLinkData): string {
  return link.status === 'PAID' && link.paidAt
    ? `Claimed ${fromNow(link.paidAt)}`
    : link.status === 'REVOKED'
      ? '—'
      : fromNow(link.expiresAt)
}

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000]
]

/** "in 3 days" / "2 hours ago" — past and future alike. */
function fromNow(iso: string): string {
  const diff = new Date(iso).getTime() - Date.now()
  for (const [unit, ms] of UNITS) {
    if (Math.abs(diff) >= ms) return rtf.format(Math.round(diff / ms), unit)
  }
  return rtf.format(Math.round(diff / 1000), 'second')
}
