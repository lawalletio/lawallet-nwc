'use client'

import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/client/i18n'

/**
 * Page stack for the server's opaque cursors. The API returns one page plus a
 * `nextCursor`, so walking backwards means remembering the cursors already
 * visited rather than asking the server for a previous page.
 */
export function useCursorPagination() {
  const [cursors, setCursors] = useState<Array<string | null>>([null])
  return {
    cursor: cursors.at(-1) ?? null,
    page: cursors.length,
    next(nextCursor: string | null | undefined) {
      if (!nextCursor) return
      setCursors(current => [...current, nextCursor])
    },
    previous() {
      setCursors(current =>
        current.length > 1 ? current.slice(0, -1) : current
      )
    },
    reset() {
      setCursors([null])
    }
  }
}

/**
 * Paging over a list already held in memory.
 *
 * The page index is clamped against the current length rather than merely
 * being read through a `Math.min` at render: a list that shrinks under a
 * stale index otherwise leaves the Previous button looking dead for as many
 * clicks as the list lost pages.
 */
export function useLocalPagination<T>(items: T[], pageSize: number) {
  const [page, setPage] = useState(0)
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize))
  const current = Math.min(page, pageCount - 1)
  if (current !== page) setPage(current)
  return {
    /** 1-based, for display. */
    page: current + 1,
    pageCount,
    items: items.slice(current * pageSize, (current + 1) * pageSize),
    hasNext: current < pageCount - 1,
    // Functional updates: two clicks landing in the same tick would otherwise
    // both read the same rendered index and only advance once.
    next: () => setPage(p => Math.min(p + 1, pageCount - 1)),
    previous: () => setPage(p => Math.max(p - 1, 0))
  }
}

const OFF_LOOK =
  'aria-disabled:pointer-events-none aria-disabled:opacity-36 aria-disabled:saturate-[0.4]'

export function CursorPagination({
  label,
  page,
  hasNext,
  loading,
  onPrevious,
  onNext
}: {
  label: string
  page: number
  hasNext: boolean
  loading: boolean
  onPrevious: () => void
  onNext: () => void
}) {
  const t = useT()
  const p = t.shared.pagination
  // A page being fetched has no cursor yet. The pager stays through that load,
  // or going back to page 1 would take the focused button away.
  const paged = page > 1 || hasNext
  const [wasPaged, setWasPaged] = useState(paged)
  if (!loading && wasPaged !== paged) setWasPaged(paged)
  if (!paged && !(loading && wasPaged)) return null
  const previousOff = page === 1 || loading
  const nextOff = !hasNext || loading
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 border-t border-white/8 px-5 py-3"
      aria-label={p.label(label)}
    >
      <span className="text-[13px] tabular-nums text-muted-foreground">
        {p.page(page)}
      </span>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          // Not `disabled`: that would drop keyboard focus on every page load.
          aria-disabled={previousOff}
          className={OFF_LOOK}
          onClick={previousOff ? undefined : onPrevious}
          aria-label={p.previousPage(label)}
        >
          <ChevronLeft data-icon="inline-start" />
          {p.previous}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-disabled={nextOff}
          className={OFF_LOOK}
          onClick={nextOff ? undefined : onNext}
          aria-label={p.nextPage(label)}
        >
          {p.next}
          <ChevronRight data-icon="inline-end" />
        </Button>
      </div>
    </div>
  )
}
