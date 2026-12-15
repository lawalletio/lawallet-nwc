'use client'

import React from 'react'
import { Skeleton } from '@/components/ui/skeleton'

interface TableSkeletonProps {
  rows?: number
  columns?: number
}

// One pulse on the whole block instead of one per cell: a table of
// skeletons is a single loading state, and a single infinite animation.
export function TableSkeleton({ rows = 5, columns = 4 }: TableSkeletonProps) {
  return (
    <div className="lw-card overflow-hidden rounded-2xl" aria-hidden>
      <div className="animate-pulse">
        {/* Header */}
        <div className="flex h-10 items-center gap-4 border-b border-white/7 bg-white/4 px-4">
          {Array.from({ length: columns }).map((_, i) => (
            <Skeleton key={`h-${i}`} className="h-3 flex-1 animate-none" />
          ))}
        </div>
        {/* Rows */}
        {Array.from({ length: rows }).map((_, rowIdx) => (
          <div
            key={`r-${rowIdx}`}
            className="flex h-12 items-center gap-4 border-b border-white/7 px-4 last:border-0"
          >
            {Array.from({ length: columns }).map((_, colIdx) => (
              <Skeleton
                key={`r-${rowIdx}-c-${colIdx}`}
                className="h-4 flex-1 animate-none"
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
