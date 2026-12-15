'use client'

import { type ReactNode, useEffect, useState } from 'react'
import { FileArchive } from 'lucide-react'
import { Progress } from '@/components/ui/progress'
import { Spinner } from '@/components/ui/spinner'

/**
 * Full-step busy state. Determinate phases (import) drive a real `<Progress>`;
 * network-bound phases (analyze/generate) show an indeterminate shimmer. The
 * status line cycles through `statuses` and is announced via `aria-live`.
 */
export function ProgressScreen({
  title,
  statuses,
  mode,
  value,
  icon
}: {
  title: string
  statuses: string[]
  mode: 'indeterminate' | 'determinate'
  value?: number
  icon?: ReactNode
}) {
  const [index, setIndex] = useState(0)

  useEffect(() => {
    if (statuses.length <= 1) return
    const id = setInterval(() => setIndex(i => (i + 1) % statuses.length), 1400)
    return () => clearInterval(id)
  }, [statuses.length])

  return (
    <div className="flex animate-fade flex-col items-center gap-6 py-16 text-center">
      {/* One loop per screen: the spinner while a real bar fills, a still
          mark while the indeterminate bar is the thing that moves. */}
      <div className="grid size-16 place-items-center rounded-full bg-primary/16 text-tone-light">
        {icon ??
          (mode === 'determinate' ? (
            <Spinner size={24} />
          ) : (
            <FileArchive aria-hidden className="size-6" />
          ))}
      </div>
      <h2 className="text-2xl font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </h2>

      {mode === 'determinate' ? (
        <Progress
          value={value ?? 0}
          className="w-64"
          aria-label={`${title} progress`}
        />
      ) : (
        <>
          <div className="relative h-2 w-64 overflow-hidden rounded-pill bg-white/10 motion-reduce:hidden">
            <div className="absolute inset-y-0 w-1/3 animate-progress-indeterminate rounded-pill bg-linear-to-r from-transparent via-primary to-transparent" />
          </div>
          <div className="hidden text-tone-light motion-reduce:block">
            <Spinner size={16} />
          </div>
        </>
      )}

      <p aria-live="polite" className="h-5 text-sm text-muted-foreground">
        <span key={index} className="inline-block animate-fade">
          {statuses[index]}
        </span>
      </p>
    </div>
  )
}
