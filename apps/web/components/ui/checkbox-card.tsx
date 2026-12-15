'use client'

import * as React from 'react'

import { cn } from '@/lib/utils'
import { Checkbox } from '@/components/ui/checkbox'

export interface CheckboxCardProps extends Omit<
  React.HTMLAttributes<HTMLLabelElement>,
  'title'
> {
  checked?: boolean
  onCheckedChange?: (checked: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  disabled?: boolean
}

// A choice as a panel: glass until chosen, then tinted in the page's tone.
const CheckboxCard = React.forwardRef<HTMLLabelElement, CheckboxCardProps>(
  (
    {
      className,
      checked,
      onCheckedChange,
      title,
      description,
      disabled,
      ...props
    },
    ref
  ) => {
    return (
      <label
        ref={ref}
        className={cn(
          'flex cursor-pointer select-none items-start gap-3 rounded-xl p-4 transition-[scale,background-color]',
          checked
            ? 'lw-tint'
            : 'bg-white/5 inset-ring inset-ring-white/8 hover:bg-white/8',
          disabled
            ? 'cursor-not-allowed opacity-40'
            : 'active:scale-[0.985] active:duration-80',
          className
        )}
        {...props}
      >
        <Checkbox
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
        />
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[15px] font-semibold leading-snug text-foreground">
            {title}
          </span>
          {description && (
            <span className="text-[13px] leading-snug text-muted-foreground">
              {description}
            </span>
          )}
        </div>
      </label>
    )
  }
)
CheckboxCard.displayName = 'CheckboxCard'

export { CheckboxCard }
