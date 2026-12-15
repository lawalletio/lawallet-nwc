'use client'

import { useEffect } from 'react'
import Image from 'next/image'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { useT } from '@/lib/client/i18n'
import packageJson from '../../package.json'

// Resolved at build time from `apps/web/package.json` so a release bump flows
// through without editing this file.
const APP_VERSION = packageJson.version
const JWT_STORAGE_KEY = 'lawallet-jwt'
const RECOVERY_STORAGE_KEY = 'lawallet-loading-recovery-at'
const RECOVERY_DELAY_MS = 9_000
const RECOVERY_COOLDOWN_MS = 30_000

/**
 * Full-screen branded loading state shown while the wallet hydrates: the
 * community isotype on Night over an indeterminate progress bar — so a cold
 * launch reads as "the app is starting" rather than a generic wait.
 */
export function WalletLoadingScreen() {
  const t = useT()
  const { isotypo } = useBrandLogotypes()

  useEffect(() => {
    if (!window.location.pathname.startsWith('/wallet')) return

    const timer = window.setTimeout(() => {
      // Reloading offline only swaps a loading screen for an error page.
      if (!navigator.onLine) return
      try {
        const hasStoredJwt = Boolean(
          window.localStorage.getItem(JWT_STORAGE_KEY)
        )
        const lastRecoveryAt = Number(
          window.sessionStorage.getItem(RECOVERY_STORAGE_KEY) ?? '0'
        )

        if (
          !hasStoredJwt ||
          Date.now() - lastRecoveryAt < RECOVERY_COOLDOWN_MS
        ) {
          return
        }

        window.sessionStorage.setItem(RECOVERY_STORAGE_KEY, String(Date.now()))
      } catch {
        // Storage blocked: no cooldown to record, so never reload-loop.
        return
      }
      window.location.reload()
    }, RECOVERY_DELAY_MS)

    return () => window.clearTimeout(timer)
  }, [])

  // Night, the isotype, one quiet loop. The version sits at the foot for a
  // support report from a launch that never finishes.
  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center gap-8 bg-background px-8">
      <div className="relative size-16 animate-fade">
        <Image
          src={isotypo}
          alt=""
          fill
          sizes="64px"
          className="object-contain"
          unoptimized
          priority
        />
      </div>

      <div
        role="progressbar"
        aria-label={t.common.loading}
        className="h-[3px] w-24 overflow-hidden rounded-pill bg-white/10"
      >
        <div className="h-full w-1/3 animate-progress-indeterminate rounded-pill bg-primary" />
      </div>

      <p className="absolute inset-x-0 bottom-[calc(1.5rem+env(safe-area-inset-bottom))] text-center font-mono text-xs text-subtle">
        v{APP_VERSION}
      </p>
    </div>
  )
}
