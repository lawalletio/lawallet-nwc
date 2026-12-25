'use client'

import React from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, Route } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useAuth } from '@/components/admin/auth-context'

export function SetupBanner() {
  const router = useRouter()
  const { role } = useAuth()
  const { data: settings } = useSettings()

  const hasDomain = !!settings?.domain?.trim()
  const domainVerified = settings?.domain_verified === 'true'

  // Without the settings (loading, or a failed read) there is nothing to warn of.
  if (role !== 'ADMIN' || !settings || (hasDomain && domainVerified))
    return null

  return (
    <div
      role="alert"
      className="flex items-center justify-center gap-3 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-[13px] font-medium"
    >
      <AlertTriangle className="size-4 shrink-0 text-warning" />
      <span className="min-w-0 truncate">Domain configuration is required</span>

      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={() =>
          router.push('/admin/settings?tab=infrastructure&domainSetup=open')
        }
      >
        <Route />
        Fix domain
      </Button>
    </div>
  )
}
