'use client'

import { useEffect } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { pinSanitizedLocation, sanitizePagePath } from '@/lib/analytics/gtag'

interface RouteChangeTrackerProps {
  gtagId: string
}

/**
 * Fires a `page_view` event on every App Router navigation. Wrapped in
 * `<Suspense>` by the parent because `useSearchParams` requires it.
 *
 * Bearer paths and sensitive query params are redacted from `page_path`,
 * `page_location` and `page_referrer` before reporting — see
 * `sanitizePagePath` and `pinSanitizedLocation`.
 */
export function RouteChangeTracker({ gtagId }: RouteChangeTrackerProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.gtag !== 'function') {
      return
    }
    pinSanitizedLocation()
    const pagePath = sanitizePagePath(pathname, searchParams)
    window.gtag('event', 'page_view', {
      page_path: pagePath,
      send_to: gtagId
    })
  }, [pathname, searchParams, gtagId])

  return null
}
