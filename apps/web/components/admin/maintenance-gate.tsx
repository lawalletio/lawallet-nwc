'use client'

import React from 'react'
import { Wrench } from 'lucide-react'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { Button } from '@/components/ui/button'
import { BrandLogotype } from '@/components/ui/brand-logotype'

/**
 * Renders a full-page maintenance screen for non-admin users when the
 * `maintenance_enabled` setting is on. Admins continue to see the full
 * dashboard — with a banner at the top reminding them the platform is
 * currently locked down for everyone else — so they can toggle the flag
 * back off.
 *
 * Pairs with the server-side `checkMaintenance` middleware: every non-admin
 * API call is already returning 503, so blocking the UI here just prevents
 * the user from hitting a wall of error toasts.
 */
export function MaintenanceGate({ children }: { children: React.ReactNode }) {
  const { role, logout } = useAuth()
  const { data: settings } = useSettings()

  const maintenanceOn = settings?.maintenance_enabled === 'true'
  const isAdmin = role === Role.ADMIN

  if (!maintenanceOn) {
    return <>{children}</>
  }

  if (isAdmin) {
    return (
      <>
        {/* Opaque Night under the tint: the bar is sticky, content scrolls
            beneath it. */}
        <div className="sticky top-0 z-40 border-b border-warning/30 bg-background text-[13px] font-medium">
          <div className="flex items-center justify-center gap-2.5 bg-warning/10 px-4 py-2.5">
            <Wrench className="size-4 shrink-0 text-warning" aria-hidden />
            <span>
              Maintenance mode is <strong>on</strong>. Non-admin users are
              currently blocked from the dashboard and the API.
            </span>
          </div>
        </div>
        {children}
      </>
    )
  }

  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="flex w-full max-w-md animate-fade-in flex-col items-center gap-8 text-center">
        <BrandLogotype width={160} height={40} />
        <div className="lw-card flex w-full flex-col items-center gap-4 rounded-3xl p-7">
          <span className="flex size-12 items-center justify-center rounded-full bg-warning/14 text-warning">
            <Wrench className="size-5" aria-hidden />
          </span>
          <div role="alert">
            <h1 className="text-xl font-extrabold tracking-tight">
              General maintenance
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              The platform is temporarily unavailable while we perform
              maintenance. All wallet, address, and API functions are disabled
              until an administrator brings the service back up. Please check
              back shortly.
            </p>
          </div>
          <Button variant="secondary" onClick={logout}>
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}
