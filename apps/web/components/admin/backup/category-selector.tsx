'use client'

import { Checkbox } from '@/components/ui/checkbox'
import {
  BACKUP_CATEGORIES,
  type BackupCategory
} from '@/lib/client/backup-types'
import { cn } from '@/lib/utils'

/** Checklist of export categories with staggered entrance. */
export function CategorySelector({
  selected,
  onToggle,
  disabled = false
}: {
  selected: Set<BackupCategory>
  onToggle: (key: BackupCategory, on: boolean) => void
  disabled?: boolean
}) {
  return (
    <div className="stagger-in flex flex-col gap-2.5">
      {BACKUP_CATEGORIES.map(category => {
        const checked = selected.has(category.key)
        return (
          <label
            key={category.key}
            htmlFor={`cat-${category.key}`}
            className={cn(
              'flex cursor-pointer select-none items-start gap-3.5 rounded-xl p-4 transition-[scale,background-color]',
              checked
                ? 'lw-tint'
                : 'bg-white/5 inset-ring inset-ring-white/8 hover:bg-white/8',
              disabled
                ? 'cursor-not-allowed opacity-40'
                : 'active:scale-[0.985] active:duration-80'
            )}
          >
            <Checkbox
              id={`cat-${category.key}`}
              checked={checked}
              disabled={disabled}
              onCheckedChange={value => onToggle(category.key, value === true)}
            />
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-[15px] font-semibold leading-snug">
                {category.label}
              </p>
              <p className="text-[13px] leading-snug text-muted-foreground">
                {category.description}
              </p>
            </div>
          </label>
        )
      })}
    </div>
  )
}
