'use client'

import { Nip05ClaimDialog } from '@/components/wallet/home/nip05-claim-dialog'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Database, RefreshCw } from 'lucide-react'
import { usePathname, useRouter } from 'next/navigation'
import dynamic from 'next/dynamic'
import { SidebarProvider, SidebarInset } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { useAuth } from '@/components/admin/auth-context'
import { AdminSidebar } from '@/components/admin/admin-sidebar'
import { MobileTabBar } from '@/components/admin/mobile-tab-bar'
import { MaintenanceGate } from '@/components/admin/maintenance-gate'
import { SetupBanner } from '@/components/admin/setup-banner'
import { Spinner } from '@/components/ui/spinner'
import { useSSEConnected } from '@/lib/client/hooks/use-sse'
import { useVisibleInterval } from '@/lib/client/hooks/use-visible-interval'

// Only rendered for signed-out visitors; signed-in admins never load it.
// The spinner covers the chunk download so the page is never blank.
const LoginModal = dynamic(
  () => import('@/components/admin/login-modal').then(m => m.LoginModal),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-dvh items-center justify-center">
        <Spinner />
      </div>
    )
  }
)

interface DatabaseStatus {
  checking: boolean
  error: Error | null
}

const HEALTH_POLL_INTERVAL_MS = 25_000
// One failed probe is often a blip (deploy, cold start, flaky network), so
// the outage banner waits for a second consecutive failure, re-probed soon.
const FAILURES_BEFORE_DOWN = 2
const RECHECK_AFTER_FAILURE_MS = 3_000
const ADMIN_SIDEBAR_BREAKPOINT = 1024

export function useDatabaseStatus(
  enabled: boolean
): DatabaseStatus & { refetch: () => Promise<void> } {
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const sseConnected = useSSEConnected()
  const failuresRef = useRef(0)
  const recheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const goneRef = useRef(false)

  const check = useCallback(async () => {
    if (recheckTimerRef.current) {
      clearTimeout(recheckTimerRef.current)
      recheckTimerRef.current = null
    }
    if (!enabled) {
      failuresRef.current = 0
      setError(null)
      return
    }

    try {
      const response = await fetch('/api/health', { cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || body?.database === 'down') {
        const detail =
          typeof body?.detail === 'string' ? `: ${body.detail}` : ''
        throw new Error(
          `${body?.message || 'Database server is not accessible'}${detail}`
        )
      }
      failuresRef.current = 0
      setError(null)
    } catch (err) {
      // The browser being offline says nothing about the database.
      if (!navigator.onLine || goneRef.current) return
      failuresRef.current += 1
      if (failuresRef.current >= FAILURES_BEFORE_DOWN) {
        setError(
          err instanceof Error
            ? err
            : new Error('Database server is not accessible')
        )
      } else {
        recheckTimerRef.current = setTimeout(
          () => void check(),
          RECHECK_AFTER_FAILURE_MS
        )
      }
    }
  }, [enabled])

  useEffect(() => {
    goneRef.current = false
    void check()
    return () => {
      goneRef.current = true
      if (recheckTimerRef.current) clearTimeout(recheckTimerRef.current)
    }
  }, [check])
  // An open event stream means the server is reachable and its handshake,
  // which reads the database, passed (it repeats each time the server
  // recycles the stream). So the probe is only polled while the stream is
  // down, or while an outage is showing, so the banner clears on recovery.
  useVisibleInterval(
    () => void check(),
    HEALTH_POLL_INTERVAL_MS,
    enabled && (!sseConnected || !!error)
  )

  const refetch = useCallback(async () => {
    setChecking(true)
    try {
      await check()
    } finally {
      setChecking(false)
    }
  }, [check])

  return { checking, error, refetch }
}

function DatabaseUnavailableBanner({
  error,
  checking,
  onRetry
}: {
  error: Error
  checking: boolean
  onRetry: () => void
}) {
  return (
    <Alert
      variant="destructive"
      className="mx-4 mt-4 flex w-auto animate-fade items-start gap-3 p-3.5 sm:mx-6 lg:mx-8"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-danger/15 text-danger">
        <Database className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm font-semibold">
          <AlertTriangle className="size-4 text-danger" />
          Database unavailable
        </p>
        <p className="wrap-break-word mt-0.5 text-[13px] text-muted-foreground">
          {error.message}. Changes may not save until the connection is
          restored.
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={onRetry}
        disabled={checking}
      >
        <RefreshCw className={checking ? 'animate-spin' : ''} />
        Retry
      </Button>
    </Alert>
  )
}

export function AdminLayoutShell({ children }: { children: React.ReactNode }) {
  const { status } = useAuth()
  const router = useRouter()
  const pathname = usePathname()
  const database = useDatabaseStatus(status === 'authenticated')
  const databaseDown = !!database.error
  const handleLoginOpenChange = useCallback(
    (open: boolean) => {
      if (!open) router.push('/')
    },
    [router]
  )

  // Auth landings (the magic link) run before there's a session and draw
  // their own full-screen chrome — no sidebar, no login modal.
  if (pathname?.startsWith('/admin/auth/')) return <>{children}</>

  // Loading state - full page skeleton
  if (status === 'loading') {
    return (
      // One pulse for the whole frame: a single loading state, a single
      // infinite animation.
      <div className="flex min-h-dvh animate-pulse bg-background" aria-hidden>
        {/* Sidebar skeleton */}
        <div className="lw-hairline hidden w-64 flex-col gap-6 border-r px-3 py-6 lg:flex">
          <Skeleton className="ml-3 h-7 w-28 animate-none" />
          <div className="flex flex-col gap-1">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton
                key={i}
                className="h-8 w-full animate-none rounded-lg"
              />
            ))}
          </div>
        </div>
        {/* Main content skeleton */}
        <div className="flex flex-1 flex-col gap-6 p-4 sm:p-6 lg:p-8">
          <Skeleton className="h-44 w-full animate-none rounded-3xl" />
          <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton
                key={i}
                className="h-28 w-full animate-none rounded-3xl last:max-lg:col-span-2 sm:h-36"
              />
            ))}
          </div>
        </div>
      </div>
    )
  }

  // Unauthenticated - use the shared login modal so all sign-in flows stay
  // consistent across landing and admin entry points.
  if (status === 'unauthenticated') {
    return (
      <div className="lw-backdrop-soft min-h-dvh">
        <LoginModal open onOpenChange={handleLoginOpenChange} />
      </div>
    )
  }

  // Authenticated - render full layout. MaintenanceGate wraps children so
  // non-admin users see the maintenance screen while admins keep a banner
  // at the top and can still toggle the flag.
  return (
    <SidebarProvider mobileBreakpoint={ADMIN_SIDEBAR_BREAKPOINT}>
      <AdminSidebar disabled={databaseDown} />
      {/* `min-w-0` on the SidebarInset main prevents flex children
          (wide tables, long URLs, stat cards) from expanding the layout
          past the viewport on narrow screens. Without it, a table's
          internal overflow:auto has nothing to clip against and the
          whole admin shell scrolls horizontally. */}
      <SidebarInset className="lw-backdrop-soft min-w-0">
        <main className="flex min-w-0 flex-1 flex-col pb-[calc(6rem+env(safe-area-inset-bottom))] lg:pb-0">
          {/* A banner, not a replacement page: unmounting the children
              would throw away whatever form the admin was filling in. */}
          {database.error && (
            <DatabaseUnavailableBanner
              error={database.error}
              checking={database.checking}
              onRetry={() => void database.refetch()}
            />
          )}
          <SetupBanner />
          <MaintenanceGate>{children}</MaintenanceGate>
        </main>
      </SidebarInset>
      <MobileTabBar disabled={databaseDown} />
      <Nip05ClaimDialog />
    </SidebarProvider>
  )
}
