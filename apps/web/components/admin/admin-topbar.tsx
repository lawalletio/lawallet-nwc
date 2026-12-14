'use client'

import React from 'react'
import { Menu } from 'lucide-react'
import {
  Topbar,
  TabBadge,
  type TopbarAlert,
  type TopbarTab
} from '@/components/ui/topbar'
import { TopbarMobile } from '@/components/ui/topbar-mobile'
import { useSidebar } from '@/components/ui/sidebar'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { cn } from '@/lib/utils'

interface AdminTopbarProps {
  /**
   * Page title. Optional so chromeless pages (e.g. the user detail card
   * that already leads with the user's name) can keep the topbar's
   * brand + menu + actions while skipping the redundant heading.
   */
  title?: string
  subtitle?: string
  actions?: React.ReactNode
  type?: 'page' | 'subpage'
  onBack?: () => void
  alert?: TopbarAlert
  tabs?: TopbarTab[]
}

export function AdminTopbar({
  title,
  subtitle,
  actions,
  type = 'page',
  onBack,
  alert,
  tabs
}: AdminTopbarProps) {
  const { isMobile } = useSidebar()

  if (isMobile) {
    if (type === 'subpage') {
      return (
        <TopbarMobile
          type="subpage"
          title={title}
          onBack={onBack}
          rightAction={actions}
        />
      )
    }

    return (
      <MobilePageTopbar
        title={title}
        subtitle={subtitle}
        actions={actions}
        tabs={tabs}
      />
    )
  }

  // Desktop: drop a "chromeless" bar — one with no title, subtitle, tabs, or
  // alert (at most a lone action like a Back button). The sidebar already
  // provides navigation, so an otherwise-empty bar is just a border + wasted
  // height. Titled / tabbed / alerting pages keep their topbar. Mobile is
  // unaffected: its bar carries the logo + hamburger nav.
  const isChromeless =
    !title && !subtitle && (!tabs || tabs.length === 0) && !alert
  if (isChromeless) return null

  return (
    <Topbar
      title={title}
      subtitle={subtitle}
      type={type}
      actions={actions}
      alert={alert}
      tabs={tabs}
    />
  )
}

function MobilePageTopbar({
  title,
  subtitle,
  actions,
  tabs
}: {
  title?: string
  subtitle?: string
  actions?: React.ReactNode
  tabs?: TopbarTab[]
}) {
  const { setOpenMobile } = useSidebar()

  return (
    <div className="flex flex-col">
      {/* Logo bar: logo left + hamburger right */}
      <div className="flex h-14 items-center justify-between pl-4 pr-2 sm:pl-6 sm:pr-4">
        <BrandLogotype width={110} height={26} className="h-[26px] w-auto" />
        <button
          aria-label="Open navigation"
          onClick={() => setOpenMobile(true)}
          className="flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground active:bg-white/14"
        >
          <Menu className="size-5" />
        </button>
      </div>

      {/* Page header: title + subtitle stacked above the actions. On mobile
          the actions cluster (which can be several buttons wide) gets its own
          row below the title so it never crowds or overlaps the heading;
          the row scrolls sideways on narrow screens. */}
      {(title || subtitle || actions) && (
        <div className="flex flex-col gap-4 px-4 pb-4 pt-2 sm:px-6">
          {(title || subtitle) && (
            <div className="flex min-w-0 flex-col gap-1">
              {title && (
                <h1 className="text-2xl font-extrabold leading-tight tracking-[-0.03em]">
                  {title}
                </h1>
              )}
              {subtitle && (
                <p className="text-sm text-muted-foreground">{subtitle}</p>
              )}
            </div>
          )}
          {actions && (
            <div className="-mx-4 flex items-center gap-2 overflow-x-auto px-4 py-1 *:shrink-0 sm:-mx-6 sm:px-6">
              {actions}
            </div>
          )}
        </div>
      )}

      {/* Tabs */}
      {tabs && tabs.length > 0 && (
        <div className="lw-hairline flex items-center gap-1 overflow-x-auto border-b px-4 pb-3 sm:px-6">
          {tabs.map(tab => (
            <button
              key={tab.label}
              onClick={tab.onClick}
              aria-current={tab.active ? 'true' : undefined}
              className={cn(
                // The row scrolls, so it clips: draw the focus ring inside.
                'inline-flex h-11 items-center gap-1.5 whitespace-nowrap rounded-pill px-4 text-sm font-semibold transition-colors focus-visible:-outline-offset-2',
                tab.active
                  ? 'bg-white/10 text-foreground'
                  : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'
              )}
            >
              {tab.label}
              {typeof tab.badge === 'number' && <TabBadge count={tab.badge} />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
