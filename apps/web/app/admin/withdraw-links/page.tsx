'use client'

import React, { useMemo, useState } from 'react'
import { Gift } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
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
  useLocalPagination
} from '@/components/wallet/shared/cursor-pagination'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import {
  useWithdrawLinks,
  type WithdrawLinkData,
  type WithdrawLinkDetail
} from '@/lib/client/hooks/use-withdraw-links'

/**
 * `/admin/withdraw-links` — the signed-in user's single-use withdraw links.
 * Per-user like Remote Wallets: every role sees only their own links.
 */
export default function WithdrawLinksPage() {
  const { data: links, loading, error } = useWithdrawLinks()
  const [share, setShare] = useState<{
    id: string
    initial: WithdrawLinkDetail | null
  } | null>(null)

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Withdraw Links" />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">Your withdraw links</h2>
            <p className="text-sm text-muted-foreground">
              Fixed-amount, single-use links anyone can claim into their own
              wallet. Paid from your wallet only when claimed.
            </p>
          </div>
          <CreateWithdrawLinkDialog
            onCreated={link => setShare({ id: link.id, initial: link })}
          />
        </div>

        {error ? (
          <div className="rounded-md border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
            Couldn’t load your links: {error.message}
          </div>
        ) : loading && !links ? (
          <TableSkeleton rows={3} columns={5} />
        ) : !links || links.length === 0 ? (
          <EmptyState />
        ) : (
          <LinksTable
            links={links}
            onShowQr={id => setShare({ id, initial: null })}
          />
        )}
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
    <div className="flex flex-col items-center justify-center gap-3 rounded-md border border-dashed py-16 text-center animate-in fade-in-0 duration-500">
      <div className="rounded-full bg-muted p-3">
        <Gift className="size-6 text-muted-foreground" />
      </div>
      <div>
        <p className="font-medium">No withdraw links yet</p>
        <p className="mx-auto max-w-sm text-sm text-muted-foreground">
          Gift sats, pay a bounty or hand out a printed voucher: create a link,
          share its QR, and whoever opens it claims the sats once.
        </p>
      </div>
    </div>
  )
}

const PAGE_SIZE = 10

function LinksTable({
  links,
  onShowQr
}: {
  links: WithdrawLinkData[]
  onShowQr: (id: string) => void
}) {
  const pagination = useLocalPagination(links, PAGE_SIZE)
  const { data: wallets } = useRemoteWallets()
  const walletNames = useMemo(
    () => new Map((wallets ?? []).map(w => [w.id, w.name])),
    [wallets]
  )

  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>Note</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Paid from</TableHead>
            <TableHead>Expires</TableHead>
            <TableHead className="w-0 text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pagination.items.map(link => (
            <TableRow key={link.id} className="animate-in fade-in-0">
              <TableCell className="text-right font-medium tabular-nums">
                {link.amountSats.toLocaleString()} sats
              </TableCell>
              <TableCell className="max-w-48 truncate text-muted-foreground">
                {link.description ?? '—'}
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-0.5">
                  <WithdrawLinkStatusBadge status={link.status} />
                  {link.status === 'ACTIVE' && link.lastError && (
                    <span
                      className="text-[11px] text-amber-500"
                      title="The last claim attempt failed; the link is still claimable."
                    >
                      Last try:{' '}
                      {link.lastError.replaceAll('_', ' ').toLowerCase()}
                    </span>
                  )}
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground">
                {walletNames.get(link.walletId) ?? 'Removed wallet'}
              </TableCell>
              <TableCell
                className="text-muted-foreground"
                title={new Date(link.expiresAt).toLocaleString()}
              >
                {link.status === 'PAID' && link.paidAt
                  ? `Claimed ${fromNow(link.paidAt)}`
                  : link.status === 'REVOKED'
                    ? '—'
                    : fromNow(link.expiresAt)}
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
      <CursorPagination
        label="links"
        page={pagination.page}
        hasNext={pagination.hasNext}
        loading={false}
        onPrevious={pagination.previous}
        onNext={pagination.next}
      />
    </div>
  )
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
