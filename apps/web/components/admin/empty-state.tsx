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

/**
 * A whole page with nothing in it yet: the icon in the page's tone, a
 * headline, a paragraph, and whatever the page offers to do next.
 */
export function EmptyStateHero({
  icon,
  title,
  body,
  children
}: {
  icon: React.ReactNode
  title: string
  body: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex animate-fade flex-col items-center justify-center gap-4 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
      <span className="flex size-14 items-center justify-center rounded-full bg-primary/12 text-tone-light">
        {icon}
      </span>
      <div className="flex flex-col gap-2">
        <p className="text-2xl font-extrabold tracking-tight">{title}</p>
        <p className="mx-auto max-w-sm text-sm text-muted-foreground">{body}</p>
      </div>
      {children}
    </div>
  )
}
