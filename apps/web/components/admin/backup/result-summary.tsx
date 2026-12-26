'use client'

import { useEffect, useState } from 'react'
import { AlertCircle, AlertTriangle, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  type BackupImportResult,
  type BackupTableName,
  tableLabel
} from '@/lib/client/backup-types'
import { cn } from '@/lib/utils'

function useCountUp(target: number, duration = 700): number {
  const [value, setValue] = useState(0)
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      setValue(target)
      return
    }
    let raf = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      setValue(Math.round(target * (1 - Math.pow(1 - t, 3))))
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, duration])
  return value
}

function StatNumber({
  value,
  label,
  tone
}: {
  value: number
  label: string
  tone?: string
}) {
  const shown = useCountUp(value)
  return (
    <div className="lw-card flex flex-col gap-2.5 rounded-2xl p-4">
      <p className="lw-label text-[11px]">{label}</p>
      <p className={cn('lw-balance text-3xl', tone)}>{shown}</p>
    </div>
  )
}

/** What a skipped row meant, for the reasons that leave something behind. */
const LEFT_OUT: Record<string, string> = {
  'account-already-here':
    'Your account, or another one with the same Nostr key, already exists here and was kept. The one in the backup was left out with its wallets and addresses, and its cards have no owner. To bring them back, restore in replace mode.',
  'proxy-config-kept':
    'The LUD-16 proxy configuration here was kept, so the zap receipt signing key in the backup was not restored. To bring it back, restore again and choose Overwrite for it.',
  'proxy-payments-unsettled':
    'The LUD-16 proxy configuration here was kept because proxy payments are not settled yet. Restore it again once they are.'
}

/** Animated end-of-restore report: totals, per-table breakdown, and errors. */
export function ResultSummary({
  result,
  onDone
}: {
  result: BackupImportResult
  onDone: () => void
}) {
  const entries = Object.entries(result.tables) as [
    BackupTableName,
    NonNullable<BackupImportResult['tables'][BackupTableName]>
  ][]

  const totals = entries.reduce(
    (acc, [, t]) => {
      acc.imported += t.imported
      acc.overwritten += t.overwritten
      acc.renamed += t.renamed
      acc.deleted += t.deleted
      acc.skipped += t.skipped
      acc.failed += t.failed
      return acc
    },
    {
      imported: 0,
      overwritten: 0,
      renamed: 0,
      deleted: 0,
      skipped: 0,
      failed: 0
    }
  )

  const written =
    totals.imported + totals.overwritten + totals.renamed + totals.deleted
  // A restore that rolled back reports no writes. One whose commit was never
  // confirmed reports the writes it had prepared, together with an error.
  const outcome =
    result.hadErrors && written === 0
      ? 'Nothing was changed. Your data is as it was.'
      : result.errors.length > 0
        ? 'Part of this restore could not be confirmed. Check your data before you go on.'
        : result.mode === 'replace'
          ? 'Data was replaced from the backup.'
          : 'The backup was merged into your data.'

  const active = entries.filter(
    ([, t]) =>
      t.imported +
        t.overwritten +
        t.renamed +
        t.deleted +
        t.skipped +
        t.failed >
      0
  )

  const reasons = new Set(
    entries.flatMap(([, t]) => t.notes.map(n => n.reason))
  )
  const leftOut = Object.keys(LEFT_OUT).filter(r => reasons.has(r))

  return (
    <div className="animate-fade-in space-y-7">
      <div className="flex flex-col items-center gap-4 text-center">
        {result.hadErrors ? (
          <span className="grid size-16 animate-pop place-items-center rounded-full bg-warning/14 text-warning">
            <AlertTriangle aria-hidden className="size-7" />
          </span>
        ) : (
          <span className="grid size-16 animate-pop place-items-center rounded-full bg-success/14 text-success">
            <Check aria-hidden className="size-8" strokeWidth={2.5} />
          </span>
        )}
        <h2 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
          {result.hadErrors
            ? 'Restore finished with issues.'
            : 'Restore complete.'}
        </h2>
        <p className="text-[15px] leading-relaxed text-muted-foreground">
          {outcome}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatNumber
          value={totals.imported}
          label="Imported"
          tone={totals.imported > 0 ? 'text-success' : undefined}
        />
        <StatNumber value={totals.overwritten} label="Overwritten" />
        <StatNumber value={totals.renamed} label="Renamed" />
        {result.mode === 'replace' && (
          <StatNumber value={totals.deleted} label="Deleted" />
        )}
        <StatNumber value={totals.skipped} label="Skipped" />
        <StatNumber
          value={totals.failed}
          label="Failed"
          tone={totals.failed > 0 ? 'text-danger' : undefined}
        />
      </div>

      {active.length > 0 && (
        <div className="lw-card overflow-x-auto rounded-2xl">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Table</TableHead>
                <TableHead className="text-right">Imported</TableHead>
                <TableHead className="text-right">Overwritten</TableHead>
                <TableHead className="text-right">Renamed</TableHead>
                {result.mode === 'replace' && (
                  <TableHead className="text-right">Deleted</TableHead>
                )}
                <TableHead className="text-right">Skipped</TableHead>
                <TableHead className="text-right">Failed</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {active.map(([table, t]) => (
                <TableRow key={table}>
                  <TableCell className="font-medium">
                    {tableLabel(table)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {t.imported}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {t.overwritten}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {t.renamed}
                  </TableCell>
                  {result.mode === 'replace' && (
                    <TableCell className="text-right tabular-nums">
                      {t.deleted}
                    </TableCell>
                  )}
                  <TableCell className="text-right tabular-nums">
                    {t.skipped}
                  </TableCell>
                  <TableCell
                    className={cn(
                      'text-right tabular-nums',
                      t.failed > 0 && 'font-semibold text-danger'
                    )}
                  >
                    {t.failed}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      {leftOut.length > 0 && (
        <Alert role="status" className="space-y-2.5 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold">
            <AlertTriangle aria-hidden className="size-4 text-warning" />
            Not restored
          </p>
          <ul className="list-inside list-disc space-y-1 text-[13px] leading-relaxed text-muted-foreground">
            {leftOut.map(reason => (
              <li key={reason}>{LEFT_OUT[reason]}</li>
            ))}
          </ul>
        </Alert>
      )}

      {result.errors.length > 0 && (
        <Alert variant="destructive" role="status" className="space-y-2.5 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold">
            <AlertCircle aria-hidden className="size-4 text-danger" />
            Errors
          </p>
          <ul className="list-inside list-disc space-y-1 text-[13px] leading-relaxed text-muted-foreground">
            {result.errors.slice(0, 20).map((error, index) => (
              <li key={index}>
                {error.table ? `${tableLabel(error.table)}: ` : ''}
                {error.message}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <div className="flex justify-end">
        <Button onClick={onDone}>Done</Button>
      </div>
    </div>
  )
}
