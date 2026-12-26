'use client'

import type { MouseEvent } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Home,
  ScanQrCode,
  Settings,
  type LucideIcon
} from 'lucide-react'
import { Spinner } from '@/components/ui/spinner'
import { useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

interface SideItem {
  href: string
  label: keyof Dict['shared']['nav']
  icon: LucideIcon
  exact?: boolean
}

const SIDE_ITEMS: readonly SideItem[] = [
  { href: '/wallet', label: 'home', icon: Home, exact: true },
  { href: '/wallet/settings', label: 'settings', icon: Settings }
]

/** One of the two actions the home screen puts either side of the scan button. */
export interface NavTabbarAction {
  href: string
  label: string
  /** Renders a disabled button instead of a link. */
  disabled?: boolean
  /** Swaps the icon for a spinner while the next screen loads. */
  loading?: boolean
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void
}

// A side of the bar: a pill as tall as the bar, icon over a 12px label.
const SIDE =
  'flex h-full min-w-0 flex-1 select-none flex-col items-center justify-center gap-1 rounded-pill text-xs font-medium leading-none transition-[transform,translate,scale,rotate,background-color,color] active:scale-[0.96] active:duration-80 [&_svg]:size-[18px] [&_svg]:shrink-0'
const SIDE_GLASS = 'lw-glass text-lw-paper hover:bg-white/10'

/**
 * The wallet's bar, fixed to the bottom of every `(app)` page: a glass pill
 * with the round scan button, in the page tone, between two sides. By default
 * the sides are the tabs (Home · scan · Settings); the home screen passes
 * `homeActions` to turn them into Receive · scan · Send.
 */
export function NavTabbar({
  homeActions
}: {
  homeActions?: { receive: NavTabbarAction; send: NavTabbarAction }
}) {
  const t = useT()
  const pathname = usePathname() ?? ''
  const [home, settings] = SIDE_ITEMS

  return (
    // `data-wallet-tabbar` gives the page scroll room under the bar, so a
    // focused row never hides behind it (globals.css).
    <div
      data-wallet-tabbar
      className="pointer-events-none fixed inset-x-0 bottom-0 z-30 bg-linear-to-t from-background via-background/60 to-transparent pb-[env(safe-area-inset-bottom)]"
    >
      <div className="mx-auto w-full max-w-md px-4 pb-4 pt-10">
        <nav
          aria-label={t.shared.nav.label}
          className="pointer-events-auto flex h-[72px] items-center rounded-pill lw-bar p-1.5"
        >
          {homeActions ? (
            <ActionSide action={homeActions.receive} icon={ArrowDownLeft} />
          ) : (
            <TabSide item={home} pathname={pathname} />
          )}

          <Link
            href="/wallet/scan"
            aria-label={t.shared.nav.scan}
            className="lw-fill z-10 mx-1.5 flex size-[87px] shrink-0 items-center justify-center rounded-full transition-transform hover:brightness-112 active:scale-[0.96] active:duration-80"
          >
            <ScanQrCode className="size-9" />
          </Link>

          {homeActions ? (
            <ActionSide action={homeActions.send} icon={ArrowUpRight} />
          ) : (
            <TabSide item={settings} pathname={pathname} />
          )}
        </nav>
      </div>
    </div>
  )
}

function TabSide({ item, pathname }: { item: SideItem; pathname: string }) {
  const t = useT()
  const Icon = item.icon
  const label = t.shared.nav[item.label]
  const active = item.exact
    ? pathname === item.href
    : pathname === item.href || pathname.startsWith(item.href + '/')

  return (
    <Link
      href={item.href}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={cn(
        SIDE,
        active
          ? SIDE_GLASS
          : 'text-muted-foreground hover:bg-white/6 hover:text-foreground'
      )}
    >
      <Icon aria-hidden />
      {label}
    </Link>
  )
}

function ActionSide({
  action,
  icon: Icon
}: {
  action: NavTabbarAction
  icon: LucideIcon
}) {
  if (action.disabled) {
    return (
      <button
        type="button"
        disabled
        className={cn(
          SIDE,
          SIDE_GLASS,
          'disabled:cursor-not-allowed disabled:opacity-36'
        )}
      >
        <Icon aria-hidden />
        {action.label}
      </button>
    )
  }

  return (
    <Link
      href={action.href}
      onClick={action.onClick}
      aria-busy={action.loading}
      className={cn(SIDE, SIDE_GLASS)}
    >
      {action.loading ? (
        <Spinner size={16} aria-hidden />
      ) : (
        <Icon aria-hidden />
      )}
      {action.label}
    </Link>
  )
}
