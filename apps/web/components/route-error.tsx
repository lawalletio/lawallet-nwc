'use client'

import { useEffect } from 'react'
import Link from 'next/link'
import { AlertTriangle, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/client/i18n'

/**
 * Shared body for route-level `error.tsx` boundaries. Keeps the surrounding
 * layout (wallet shell, admin sidebar) mounted so one broken screen no longer
 * escalates to `global-error`, which replaces the whole document.
 */
export function RouteError({
  error,
  retry,
  homeHref
}: {
  error: Error & { digest?: string }
  retry: () => void
  homeHref: string
}) {
  const t = useT()

  // Same reporting path as app/global-error.tsx.
  useEffect(() => {
    if (!process.env.NEXT_PUBLIC_SENTRY_DSN) return
    import('@sentry/nextjs').then(Sentry => Sentry.captureException(error))
  }, [error])

  return (
    <div
      role="alert"
      className="flex flex-1 animate-fade-in flex-col items-center justify-center px-6 py-16 text-center"
    >
      {/* Danger never stands alone: the disc carries the icon. */}
      <div className="flex size-16 items-center justify-center rounded-full bg-danger/14 text-danger ring-1 ring-inset ring-danger/40">
        <AlertTriangle className="size-7" />
      </div>
      <h2 className="lw-headline mt-6 text-[28px]!">{t.auth.errorTitle}</h2>
      <p className="mt-3 max-w-xs text-base text-muted-foreground">
        {t.auth.errorBody}
      </p>
      <div className="mt-8 flex w-full max-w-xs flex-col gap-2">
        <Button size="lg" onClick={() => retry()}>
          <RotateCw />
          {t.auth.errorRetry}
        </Button>
        <Button asChild variant="ghost">
          <Link href={homeHref}>{t.auth.goHome}</Link>
        </Button>
      </div>
    </div>
  )
}
