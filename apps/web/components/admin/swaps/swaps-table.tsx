'use client'

import { ArrowLeftRight, ChevronRight, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EndpointError } from '@/components/admin/endpoint-error'
import { TableSkeleton } from '@/components/admin/skeletons/table-skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { DataTablePagination } from '@/components/admin/data-table-pagination'
import { useApi } from '@/lib/client/hooks/use-api'
import { formatDateTime, formatRelativeTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { SwapsUnavailable } from './swaps-unavailable'
import {
  PROVIDER_NAMES,
  PhaseBadge,
  formatArs,
  formatPayin,
  swapPhase,
  type Swap,
  type SwapPhase
} from './swap-shared'

const PAGE_SIZE = 10

interface SwapPage {
  items: Swap[]
  total: number
  page: number
  pageSize: number
}

/**
 * The caller's swaps, one server page at a time. `useApi` maps
 * `/api/wallet/swaps*` to the `swaps:updated` SSE event, so rows re-render
 * live as providers settle. Without `onNew` no provider is on: the caller's
 * swaps are still listed, but nothing offers a new one.
 */
export function SwapsTable({
  page,
  onPageChange,
  onOpen,
  onNew
}: {
  page: number
  onPageChange: (page: number) => void
  onOpen: (id: string) => void
  onNew?: () => void
}) {
  const { data, loading, error, refetch } = useApi<SwapPage>(
    `/api/wallet/swaps?page=${page}&pageSize=${PAGE_SIZE}`
  )
  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE))
  const rows = data?.items ?? []

  if (loading && !data) {
    return <TableSkeleton rows={5} columns={6} />
  }

  if (error && !data) {
    return (
      <EndpointError
        error={error}
        label="Couldn’t load your swaps"
        onRetry={refetch}
      />
    )
  }

  if (data && data.total === 0) {
    if (!onNew) return <SwapsUnavailable />
    return (
      <div className="flex animate-fade flex-col items-center gap-4 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
        <span className="flex size-14 items-center justify-center rounded-full bg-primary/12 text-tone-light">
          <ArrowLeftRight className="size-6" aria-hidden />
        </span>
        <p className="text-2xl font-extrabold tracking-tight">No swaps yet.</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          Send pesos to any Argentine bank account, paid from your Lightning
          wallet.
        </p>
        {/* Glass: the page's one primary is "New swap" in the top bar. */}
        <Button variant="secondary" className="mt-2" onClick={onNew}>
          <Plus /> New swap
        </Button>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Desktop: table. */}
      <div className="lw-card hidden overflow-hidden rounded-2xl md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Recipient</TableHead>
              <TableHead>Provider</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right">Paid</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-8" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(swap => {
              const phase = swapPhase(swap)
              return (
                <TableRow
                  key={swap.id}
                  onClick={() => onOpen(swap.id)}
                  className="cursor-pointer"
                >
                  <TableCell className="whitespace-nowrap text-muted-foreground">
                    <span title={formatDateTime(swap.createdAt)}>
                      {formatRelativeTime(swap.createdAt)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="max-w-[220px]">
                      {/* For the keyboard: its click bubbles up to the row. */}
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-md text-left font-medium"
                      >
                        {swap.holderName ?? 'Recipient'}
                      </button>
                      <p className="mt-0.5 truncate font-mono text-xs text-subtle">
                        {swap.destination}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {PROVIDER_NAMES[swap.provider]}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right font-semibold">
                    {formatArs(swap.amountArs)}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right text-muted-foreground">
                    {formatPayin(swap)}
                  </TableCell>
                  <TableCell>
                    <LiveStatus phase={phase} />
                  </TableCell>
                  <TableCell>
                    <ChevronRight className="size-4 text-subtle" aria-hidden />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>

      {/* Mobile: cards. */}
      <ul className="lw-card stagger-in divide-y divide-white/7 overflow-hidden rounded-2xl md:hidden">
        {rows.map(swap => (
          <li key={swap.id}>
            <button
              type="button"
              onClick={() => onOpen(swap.id)}
              className="flex min-h-16 w-full items-center gap-3 px-4 py-3.5 text-left -outline-offset-2 transition-colors hover:bg-white/6 active:bg-white/10"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-medium">
                  {swap.holderName ?? swap.destination}
                </p>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  {PROVIDER_NAMES[swap.provider]} ·{' '}
                  {formatRelativeTime(swap.createdAt)}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1.5">
                <span className="text-[15px] font-semibold tabular-nums">
                  {formatArs(swap.amountArs)}
                </span>
                <LiveStatus phase={swapPhase(swap)} />
              </div>
            </button>
          </li>
        ))}
      </ul>

      {totalPages > 1 && (
        <DataTablePagination
          page={page}
          totalPages={totalPages}
          onPageChange={onPageChange}
        />
      )}
    </div>
  )
}

/**
 * Status badge; in-flight swaps get a "live" dot. The dot holds still: a list
 * can carry several in-flight rows, and a page moves one thing at a time.
 */
function LiveStatus({ phase }: { phase: SwapPhase }) {
  const moving = phase === 'transferring' || phase === 'awaiting'
  return (
    <span className="inline-flex items-center gap-2">
      {moving && (
        <span
          aria-hidden
          className={cn(
            'size-2 shrink-0 rounded-full',
            phase === 'transferring' ? 'bg-tone-light' : 'bg-white/50'
          )}
        />
      )}
      <PhaseBadge phase={phase} />
    </span>
  )
}
