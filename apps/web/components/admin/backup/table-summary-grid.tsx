'use client'

import { Badge } from '@/components/ui/badge'
import {
  type BackupAnalyzeResponse,
  type BackupTableName,
  tableLabel
} from '@/lib/client/backup-types'

/**
 * Per-table analysis cards with new / conflict / identical / invalid badges.
 * `replace` also names the tables the backup covers without holding a row:
 * replacing empties those too.
 */
export function TableSummaryGrid({
  tables,
  replace = false
}: {
  tables: BackupAnalyzeResponse['tables']
  replace?: boolean
}) {
  const entries = Object.entries(tables) as [
    BackupTableName,
    BackupAnalyzeResponse['tables'][BackupTableName]
  ][]
  const nonEmpty = entries.filter(
    ([, analysis]) => (analysis?.counts.total ?? 0) > 0
  )

  if (nonEmpty.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        This backup contains no records to restore.
      </p>
    )
  }

  return (
    <div className="stagger-in grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {(replace ? entries : nonEmpty).map(([table, analysis]) => {
        const counts = analysis!.counts
        return (
          <div key={table} className="lw-card rounded-2xl p-4">
            <div className="flex items-baseline justify-between gap-3">
              <p className="truncate text-sm font-semibold">
                {tableLabel(table)}
              </p>
              <span className="lw-balance text-xl">{counts.total}</span>
            </div>
            <div className="mt-3 flex flex-wrap gap-1.5 tabular-nums">
              {counts.total === 0 && (
                <Badge variant="destructive">Will be emptied</Badge>
              )}
              {counts.new > 0 && (
                <Badge variant="success">+{counts.new} new</Badge>
              )}
              {counts.conflicting > 0 && (
                <Badge variant="warning">
                  {counts.conflicting} conflict
                  {counts.conflicting === 1 ? '' : 's'}
                </Badge>
              )}
              {counts.identical > 0 && (
                <Badge variant="outline" className="text-muted-foreground">
                  {counts.identical} unchanged
                </Badge>
              )}
              {counts.invalid > 0 && (
                <Badge variant="destructive">{counts.invalid} invalid</Badge>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
