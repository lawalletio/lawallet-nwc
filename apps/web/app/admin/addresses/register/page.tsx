'use client'

import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { ShieldAlert } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import type { WalletAddress } from '@/lib/client/hooks/use-wallet-addresses'
import { NewAddressDialog } from '@/components/wallet/new-address-dialog'
import { Role } from '@/lib/auth/permissions'

function sanitizeUsername(raw: string | null): string {
  if (!raw) return ''
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 16)
}

function RegisterAddressInner() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { status, role, apiClient } = useAuth()
  const [open, setOpen] = useState(true)
  const initialUsername = useMemo(
    () => sanitizeUsername(searchParams.get('username')),
    [searchParams]
  )

  // Snapshot whether the user already has any Lightning address *before* they
  // create one here, so we can tell if this is their first. A one-shot fetch
  // (not a live `useApi` subscription) means the post-claim refetch can't flip
  // the value mid-flow. `fetchedRef` keeps it to a single request; left null on
  // error, which is treated as "not first" (safe default → keep Configure).
  const [priorAddressCount, setPriorAddressCount] = useState<number | null>(
    null
  )
  const fetchedRef = useRef(false)

  // Always call useSettings unconditionally to maintain stable hook order.
  // This component only renders when authenticated (AdminLayoutShell guards),
  // but calling hooks conditionally can cause "Rendered more hooks than during
  // the previous render" errors when combined with Suspense and concurrent
  // rendering in React 19.
  const { data: settings, loading: settingsLoading } = useSettings()

  useEffect(() => {
    if (status !== 'authenticated' || fetchedRef.current) return
    fetchedRef.current = true
    apiClient
      .get<WalletAddress[]>('/api/wallet/addresses')
      .then(list => setPriorAddressCount(Array.isArray(list) ? list.length : 0))
      .catch(() => undefined)
  }, [status, apiClient])
  const isFirstAddress = priorAddressCount === 0

  // Defensive guard: AdminLayoutShell already redirects unauthenticated users,
  // but this prevents rendering with stale state during concurrent transitions.
  if (status !== 'authenticated') return null

  const userRegistrationEnabled =
    (settings?.registration_user_enabled ?? 'true') === 'true'
  const creationRestricted =
    !settingsLoading && role !== Role.ADMIN && !userRegistrationEnabled

  if (settingsLoading) {
    return (
      <div className="flex flex-col">
        <AdminTopbar title="Register address" />
        <div className="flex items-center justify-center py-24">
          <Spinner size={24} />
        </div>
      </div>
    )
  }

  if (creationRestricted) {
    return (
      <div className="flex flex-col">
        <AdminTopbar title="Register address" />
        <div className="px-4 py-10 sm:px-6">
          <div
            role="alert"
            className="lw-card mx-auto flex w-full max-w-md animate-fade flex-col items-center gap-4 rounded-3xl p-7 text-center"
          >
            <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
              <ShieldAlert className="size-5" aria-hidden />
            </span>
            <div className="flex flex-col gap-1.5">
              <h2 className="text-lg font-semibold tracking-tight">
                Address registration is admin-only
              </h2>
              <p className="text-sm text-muted-foreground">
                This instance only allows admins to create Lightning Addresses.
              </p>
            </div>
            <Button
              variant="secondary"
              onClick={() => router.replace('/admin/addresses')}
            >
              Back to addresses
            </Button>
          </div>
        </div>
      </div>
    )
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) router.replace('/admin/addresses')
  }

  function handleSuccessAction(address: string) {
    const username = address.split('@')[0]
    router.push(`/admin/addresses/${encodeURIComponent(username)}`)
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Register address" />
      <NewAddressDialog
        open={open}
        onOpenChange={handleOpenChange}
        initialUsername={initialUsername || undefined}
        onCreated={() => undefined}
        // First address: flash the success modal for 2s then drop the user on
        // the dashboard. Otherwise keep the Configure → address-detail path.
        onSuccessAction={isFirstAddress ? undefined : handleSuccessAction}
        successAutoAdvanceMs={isFirstAddress ? 2000 : undefined}
        onSuccessAutoAdvance={
          isFirstAddress ? () => router.replace('/admin') : undefined
        }
      />
    </div>
  )
}

export default function RegisterAddressPage() {
  return (
    <Suspense fallback={null}>
      <RegisterAddressInner />
    </Suspense>
  )
}
