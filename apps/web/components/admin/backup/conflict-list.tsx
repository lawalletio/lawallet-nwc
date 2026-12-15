'use client'

import { useMemo } from 'react'
import { CheckCircle2 } from 'lucide-react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { ConflictRow } from '@/components/admin/backup/conflict-row'
import {
  type BackupConflict,
  type BackupResolutionStrategy,
  type BackupTableName,
  tableLabel
} from '@/lib/client/backup-types'

/** Global default applied to conflicts that allow it. */
export type DefaultStrategy = 'skip' | 'overwrite'

/**
 * Conflicts grouped by table in an accordion, with a global default-strategy
 * control and an "apply to all" shortcut. Resolutions are lifted to the parent.
 */
export function ConflictList({
  conflicts,
  resolutions,
  onResolutionChange,
  defaultStrategy,
  onDefaultStrategyChange,
  onApplyDefaultToAll
}: {
  conflicts: BackupConflict[]
  resolutions: Record<string, BackupResolutionStrategy>
  onResolutionChange: (id: string, strategy: BackupResolutionStrategy) => void
  defaultStrategy: DefaultStrategy
  onDefaultStrategyChange: (strategy: DefaultStrategy) => void
  onApplyDefaultToAll: () => void
}) {
  const groups = useMemo(() => {
    const map = new Map<BackupTableName, BackupConflict[]>()
    for (const conflict of conflicts) {
      const list = map.get(conflict.table) ?? []
      list.push(conflict)
      map.set(conflict.table, list)
    }
    return [...map.entries()]
  }, [conflicts])

  if (conflicts.length === 0) {
    return (
      <Alert
        variant="success"
        role="status"
        className="text-sm leading-relaxed"
      >
        <CheckCircle2 aria-hidden className="size-4" />
        <p>No conflicts — everything in this backup can be restored cleanly.</p>
      </Alert>
    )
  }

  return (
    <div className="space-y-4">
      <div className="lw-inset flex flex-col gap-3 rounded-xl p-3 pl-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-sm text-muted-foreground">
            When conflicts occur, default to
          </span>
          <Select
            value={defaultStrategy}
            onValueChange={value =>
              onDefaultStrategyChange(value as DefaultStrategy)
            }
          >
            <SelectTrigger className="h-11 w-40 text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="skip">Skip</SelectItem>
              <SelectItem value="overwrite">Overwrite</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button variant="secondary" size="sm" onClick={onApplyDefaultToAll}>
          Apply to all
        </Button>
      </div>

      <Accordion
        type="multiple"
        defaultValue={[groups[0]?.[0] ?? '']}
        className="space-y-2.5"
      >
        {groups.map(([table, tableConflicts]) => (
          <AccordionItem
            key={table}
            value={table}
            className="lw-card rounded-2xl border-0 px-5"
          >
            <AccordionTrigger>
              <span className="flex items-center gap-2.5 font-semibold">
                {tableLabel(table)}
                <Badge variant="warning" className="tabular-nums">
                  {tableConflicts.length}
                  <span className="sr-only"> conflicts</span>
                </Badge>
              </span>
            </AccordionTrigger>
            <AccordionContent className="space-y-2.5 pb-5">
              {tableConflicts.map(conflict => (
                <ConflictRow
                  key={conflict.id}
                  conflict={conflict}
                  value={resolutions[conflict.id] ?? conflict.suggestedStrategy}
                  onChange={strategy =>
                    onResolutionChange(conflict.id, strategy)
                  }
                />
              ))}
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </div>
  )
}
