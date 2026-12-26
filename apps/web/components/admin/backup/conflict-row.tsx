'use client'

import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import type {
  BackupConflict,
  BackupResolutionStrategy
} from '@/lib/client/backup-types'

const STRATEGY_LABEL: Record<BackupResolutionStrategy, string> = {
  skip: 'Skip',
  overwrite: 'Overwrite',
  rename: 'Import as a copy'
}

const STRATEGY_HINT: Record<BackupResolutionStrategy, string> = {
  skip: 'Keep what’s here, ignore the backup version.',
  overwrite: 'Replace the existing record with the backup version.',
  rename: 'Keep both — import under a new name.'
}

/**
 * The shared `skip` hint ("ignore the backup version") is wrong for flag-based
 * partial-unique conflicts, where `skip` still inserts the backup row demoted
 * (the existing record keeps the slot). Specialize the wording so it matches
 * the restore-wizard tally, which counts these as imports.
 */
function strategyHintFor(
  conflict: BackupConflict,
  strategy: BackupResolutionStrategy
): string {
  if (strategy === 'skip' && conflict.importsEvenOnSkip) {
    const demoted =
      conflict.field === 'isDefault' ? 'non-default' : 'non-primary'
    return `Import the backup row as a ${demoted} copy; keep the existing one.`
  }
  return STRATEGY_HINT[strategy]
}

/** One conflict: plain-language explanation + a resolution choice. */
export function ConflictRow({
  conflict,
  value,
  onChange
}: {
  conflict: BackupConflict
  value: BackupResolutionStrategy
  onChange: (strategy: BackupResolutionStrategy) => void
}) {
  return (
    <div className="lw-inset space-y-3.5 rounded-xl p-4">
      <p className="text-sm leading-relaxed text-foreground">
        {conflict.message}
      </p>
      <RadioGroup
        value={value}
        onValueChange={next => onChange(next as BackupResolutionStrategy)}
        className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:gap-x-5"
      >
        {conflict.allowedStrategies.map(strategy => (
          <div key={strategy} className="flex items-start gap-2.5">
            <RadioGroupItem
              value={strategy}
              id={`${conflict.id}-${strategy}`}
            />
            <Label
              htmlFor={`${conflict.id}-${strategy}`}
              className="flex cursor-pointer flex-col gap-1 pt-0.5 text-sm font-normal leading-snug"
            >
              <span className="flex items-center gap-2 font-medium">
                {STRATEGY_LABEL[strategy]}
                {strategy === conflict.suggestedStrategy && (
                  <Badge variant="tone" className="h-5 px-2 text-[11px]">
                    Recommended
                  </Badge>
                )}
              </span>
              <span className="text-[13px] text-muted-foreground">
                {strategyHintFor(conflict, strategy)}
              </span>
            </Label>
          </div>
        ))}
      </RadioGroup>
    </div>
  )
}
