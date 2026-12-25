'use client'

import React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  Home,
  Users,
  CreditCard,
  Activity,
  Settings,
  AtSign,
  Wallet
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAuth } from '@/components/admin/auth-context'
import { Permission, Role } from '@/lib/auth/permissions'

interface Tab {
  title: string
  href: string
  icon: React.ComponentType<{ className?: string }>
  permission?: Permission
}

const tabs: Tab[] = [
  { title: 'Home', href: '/admin', icon: Home },
  {
    title: 'Users',
    href: '/admin/users',
    icon: Users,
    permission: Permission.ADDRESSES_READ
  },
  {
    title: 'Cards',
    href: '/admin/cards',
    icon: CreditCard,
    permission: Permission.CARDS_READ
  },
  {
    title: 'Activity',
    href: '/admin/activity',
    icon: Activity,
    permission: Permission.ACTIVITY_READ
  },
  {
    title: 'Settings',
    href: '/admin/settings',
    icon: Settings,
    // ADMIN only, as in the sidebar: a viewer reads settings through the API.
    permission: Permission.SETTINGS_WRITE
  }
]

// Plain end users (USER role) aren't managing the instance, so they get a
// wallet-holder nav — their own addresses, home, and their wallets — instead of
// the admin tabs above. These pages are already per-user scoped by pubkey.
const userTabs: Tab[] = [
  { title: 'Addresses', href: '/admin/addresses', icon: AtSign },
  { title: 'Home', href: '/admin', icon: Home },
  { title: 'Wallets', href: '/admin/remote-wallets', icon: Wallet }
]

export function MobileTabBar({ disabled = false }: { disabled?: boolean }) {
  const pathname = usePathname()
  const { isAuthorized, role } = useAuth()

  function isActive(href: string): boolean {
    if (href === '/admin') return pathname === '/admin'
    return pathname.startsWith(href)
  }

  const activeTabs = role === Role.USER ? userTabs : tabs
  const visibleTabs = activeTabs.filter(
    tab => !tab.permission || isAuthorized(tab.permission)
  )

  return (
    // The kit's app bar: a floating glass pill. One of the two surfaces that
    // may cast a shadow, and small enough to blur what scrolls under it.
    <nav
      aria-label="Admin"
      className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto flex h-16 max-w-md items-center gap-1 rounded-pill lw-bar p-1.5 lg:hidden"
    >
      {visibleTabs.map(tab => {
        const active = isActive(tab.href)
        const className = cn(
          'group flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-pill text-[11px] font-medium leading-none transition-[background-color,color,transform,translate,scale,rotate] active:scale-[0.96] active:duration-80',
          disabled
            ? 'cursor-not-allowed text-muted-foreground opacity-36'
            : active
              ? 'bg-white/10 text-foreground'
              : 'text-muted-foreground hover:text-foreground'
        )
        const icon = (
          <tab.icon
            className={cn('size-5', active && !disabled && 'text-tone-light')}
          />
        )

        if (disabled) {
          return (
            <button key={tab.href} className={className} disabled type="button">
              {icon}
              <span className="truncate">{tab.title}</span>
            </button>
          )
        }

        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? 'page' : undefined}
            className={className}
          >
            {icon}
            <span className="truncate">{tab.title}</span>
          </Link>
        )
      })}
    </nav>
  )
}
