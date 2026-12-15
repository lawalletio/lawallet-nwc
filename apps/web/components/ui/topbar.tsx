import * as React from 'react'
import { TriangleAlert } from 'lucide-react'

import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

interface TopbarAlert {
  title: string
  message: string
  action?: string
  onAction?: () => void
}

interface TopbarTab {
  label: string
  active?: boolean
  onClick?: () => void
  /** Optional live count shown as a badge on the right of the tab. */
  badge?: number
}

/** Live-count badge rendered inside a topbar tab (success = live/connected). */
function TabBadge({ count }: { count: number }) {
  return (
    <Badge variant="success" className="h-5 px-1.5 font-mono tabular-nums">
      {count}
    </Badge>
  )
}

interface TopbarProps extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * Optional so pages that already lead with their own heading (e.g. a
   * full-bleed user profile card) can render the chrome without a
   * redundant title above.
   */
  title?: string
  subtitle?: string
  type?: 'page' | 'subpage'
  alert?: TopbarAlert
  actions?: React.ReactNode
  tabs?: TopbarTab[]
}

const Topbar = React.forwardRef<HTMLDivElement, TopbarProps>(
  (
    {
      className,
      title,
      subtitle,
      type = 'page',
      alert,
      actions,
      tabs,
      ...props
    },
    ref
  ) => {
    const tabList = tabs ?? []
    const hasTabs = tabList.length > 0
    return (
      <div ref={ref} className={cn('w-full', className)} {...props}>
        {alert && (
          <div className="flex items-center justify-between gap-4 border-b border-danger/40 bg-linear-135 from-danger/20 to-danger/4 to-70% px-4 py-2.5 sm:px-6">
            <div className="flex min-w-0 items-center gap-2.5 text-sm">
              <TriangleAlert
                className="size-4 shrink-0 text-danger"
                aria-hidden
              />
              <span className="shrink-0 font-semibold">{alert.title}</span>
              <span className="truncate text-muted-foreground">
                {alert.message}
              </span>
            </div>
            {alert.action && alert.onAction && (
              <Button
                variant="secondary"
                size="sm"
                className="shrink-0"
                onClick={alert.onAction}
              >
                {alert.action}
              </Button>
            )}
          </div>
        )}

        {/* A quiet bar on the canvas: no fill, no blur (it scrolls with the
          page), a white 6% hairline below. With tabs, their row carries it. */}
        <div
          className={cn(
            'flex min-h-16 items-center justify-between gap-4 px-4 py-3 sm:px-6',
            !hasTabs && 'border-b border-white/6'
          )}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            {title && (
              <span className="truncate text-base font-semibold leading-tight tracking-tight text-foreground">
                {title}
              </span>
            )}
            {subtitle && (
              <span className="text-sm leading-snug text-muted-foreground">
                {subtitle}
              </span>
            )}
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          )}
        </div>

        {hasTabs && (
          <div className="flex items-end gap-1 overflow-x-auto border-b border-white/6 px-0.5 sm:px-2.5">
            {tabList.map(tab => (
              <button
                key={tab.label}
                onClick={tab.onClick}
                aria-current={tab.active ? 'true' : undefined}
                className={cn(
                  // The kit's tabs: the active one is white over a 2px line in
                  // the tone, which grows in on its transform.
                  'relative inline-flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-md px-3.5 text-sm font-semibold transition-colors -outline-offset-2 hover:bg-white/5 hover:text-foreground',
                  'after:absolute after:inset-x-3.5 after:-bottom-px after:h-0.5 after:origin-center after:rounded-pill after:bg-primary after:transition-transform after:duration-200 after:ease-out',
                  tab.active
                    ? 'text-foreground after:scale-x-100'
                    : 'text-muted-foreground after:scale-x-0'
                )}
              >
                {tab.label}
                {typeof tab.badge === 'number' && (
                  <TabBadge count={tab.badge} />
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }
)
Topbar.displayName = 'Topbar'

export { Topbar, TabBadge }
export type { TopbarProps, TopbarAlert, TopbarTab }
