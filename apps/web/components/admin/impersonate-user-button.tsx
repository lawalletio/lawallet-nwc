'use client'

import { useState } from 'react'
import { VenetianMask } from 'lucide-react'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { isDevEnv, startImpersonation } from '@/lib/client/dev-impersonation'
import { useAuth } from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'

/**
 * Dev-only row action: view the app as this user. Renders nothing outside
 * `development`. Stops click propagation so it doesn't also trigger the row's
 * navigate-to-detail handler.
 */
export function ImpersonateUserButton({
  pubkey,
  className,
  showLabel = false
}: {
  pubkey: string
  className?: string
  showLabel?: boolean
}) {
  const [loading, setLoading] = useState(false)
  const { role } = useAuth()

  if (!isDevEnv() || role !== Role.ADMIN) return null

  async function handleClick(e: React.MouseEvent) {
    e.stopPropagation()
    setLoading(true)
    try {
      await startImpersonation(pubkey)
      window.location.href = '/wallet'
    } catch (err) {
      setLoading(false)
      console.error('[dev] impersonate failed', err)
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={loading}
      aria-label="Impersonate user (dev)"
      title="Impersonate user (dev)"
      className={cn(
        showLabel
          ? 'inline-flex h-[34px] shrink-0 items-center justify-center gap-2 rounded-pill border border-warning/40 bg-warning/14 px-4 text-[13px] font-semibold text-warning transition-[background-color,transform,translate,scale,rotate] hover:bg-warning/20 active:scale-[0.96] active:duration-80 disabled:opacity-36'
          : 'flex size-[34px] shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-warning/14 hover:text-warning disabled:opacity-36',
        className
      )}
    >
      {loading ? <Spinner size={16} /> : <VenetianMask className="size-4" />}
      {showLabel && <span>{loading ? 'Impersonating…' : 'Impersonate'}</span>}
    </button>
  )
}
