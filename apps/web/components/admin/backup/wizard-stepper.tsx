'use client'

import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface StepperStep {
  key: string
  label: string
}

/**
 * Step indicator: a circle per step and a line to the next one, which fills
 * in the page's tone as the wizard advances. The fill is a full-width bar
 * scaled on its transform, so nothing lays out while it moves. On small
 * screens only the current step keeps its label.
 */
export function WizardStepper({
  steps,
  currentIndex
}: {
  steps: StepperStep[]
  currentIndex: number
}) {
  return (
    <ol className="flex w-full">
      {steps.map((step, index) => {
        const done = index < currentIndex
        const active = index === currentIndex
        const last = index === steps.length - 1
        return (
          <li
            key={step.key}
            aria-current={active ? 'step' : undefined}
            className={cn('relative flex flex-col gap-2.5', !last && 'flex-1')}
          >
            {!last && (
              <span
                aria-hidden
                className="absolute left-10 right-2 top-4 h-0.5 -translate-y-1/2 overflow-hidden rounded-pill bg-white/12"
              >
                <span
                  className={cn(
                    'block h-full w-full origin-left rounded-pill bg-primary transition-transform duration-300 ease-out',
                    done ? 'scale-x-100' : 'scale-x-0'
                  )}
                />
              </span>
            )}
            <span
              className={cn(
                'grid size-8 place-items-center rounded-full text-xs font-semibold tabular-nums transition-colors duration-200',
                done && 'bg-primary text-primary-foreground',
                active && 'lw-tint text-tone-light',
                !done &&
                  !active &&
                  'bg-white/5 text-subtle inset-ring inset-ring-input'
              )}
            >
              {done ? <Check className="size-4 animate-pop" /> : index + 1}
            </span>
            <span
              className={cn(
                'whitespace-nowrap text-[13px] font-medium transition-colors duration-200 sm:block',
                // A phone has room for one label: the step you are on.
                !active && 'hidden',
                done || active ? 'text-foreground' : 'text-subtle'
              )}
            >
              {step.label}
            </span>
          </li>
        )
      })}
    </ol>
  )
}
