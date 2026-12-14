import * as React from 'react'

/** An empty or blocked list: a dashed frame, an icon disc and one sentence. */
export function EmptyState({
  icon,
  children
}: {
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="flex animate-fade flex-col items-center justify-center gap-3 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
        {icon}
      </span>
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  )
}
