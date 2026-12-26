'use client'

import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * Numbered pages over a list already held in memory. The page is clamped to
 * the current row count, so a list that shrinks never leaves an empty page.
 */
export function usePaginatedRows<T>(rows: T[], pageSize: number) {
  const [wanted, setPage] = useState(1)
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.min(wanted, totalPages)
  const pageRows = rows.slice((page - 1) * pageSize, page * pageSize)
  return { pageRows, page, totalPages, setPage }
}

interface DataTablePaginationProps {
  page: number
  totalPages: number
  onPageChange: (page: number) => void
}

function getPageNumbers(
  page: number,
  totalPages: number
): (number | 'ellipsis')[] {
  if (totalPages <= 5) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }

  if (page <= 3) {
    return [1, 2, 3, 4, 'ellipsis', totalPages]
  }

  if (page >= totalPages - 2) {
    return [
      1,
      'ellipsis',
      totalPages - 3,
      totalPages - 2,
      totalPages - 1,
      totalPages
    ]
  }

  return [1, 'ellipsis', page - 1, page, page + 1, 'ellipsis', totalPages]
}

export function DataTablePagination({
  page,
  totalPages,
  onPageChange
}: DataTablePaginationProps) {
  if (totalPages <= 1) return null

  const pages = getPageNumbers(page, totalPages)

  return (
    <nav
      aria-label="Pagination"
      className="flex items-center justify-center gap-1"
    >
      <Button
        variant="ghost"
        size="sm"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => onPageChange(page - 1)}
        disabled={page <= 1}
      >
        <ChevronLeft />
        Previous
      </Button>
      {pages.map((p, i) =>
        p === 'ellipsis' ? (
          <span
            key={`ellipsis-${i}`}
            aria-hidden
            className="px-1.5 text-sm text-subtle"
          >
            …
          </span>
        ) : p === page ? (
          // The current page is a tone tint, not a second primary fill.
          <Button
            key={p}
            variant="ghost"
            size="sm"
            aria-current="page"
            onClick={() => onPageChange(p)}
            className="lw-tint min-w-[34px] px-2 tabular-nums text-foreground"
          >
            {p}
          </Button>
        ) : (
          <Button
            key={p}
            variant="ghost"
            size="sm"
            onClick={() => onPageChange(p)}
            className="min-w-[34px] px-2 tabular-nums text-muted-foreground hover:text-foreground"
          >
            {p}
          </Button>
        )
      )}
      <Button
        variant="ghost"
        size="sm"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => onPageChange(page + 1)}
        disabled={page >= totalPages}
      >
        Next
        <ChevronRight />
      </Button>
    </nav>
  )
}
