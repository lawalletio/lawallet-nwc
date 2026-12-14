'use client'

import * as React from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { cn } from '@/lib/utils'

/**
 * Renders the community's configured logotype (from `/api/settings`) with a
 * skeleton while that fetch is in flight. Centralising the skeleton here
 * means every brand-bearing surface (admin topbar, sidebar, login page,
 * landing nav, wallet shell) can't accidentally flash the static LaWallet
 * fallback for communities that *do* have a custom logo uploaded.
 *
 * Props mirror the legacy next/image callsites: `width`/`height` size the
 * skeleton and cap the rendered image. We render a plain `<img>` because the
 * actual source is an external Blossom URL — next/image's optimizer is
 * bypassed anyway (we were passing `unoptimized`) and its aspect-ratio check
 * fires a console warning when the declared props don't match the uploaded
 * asset's real ratio. A plain `<img>` with `object-contain` sizes correctly
 * regardless of the underlying PNG's dimensions.
 */
/** The LaWallet logotype's proportions (width : height). */
const LOGOTYPE_RATIO = 5.52

export interface BrandLogotypeProps {
  width: number
  height: number
  alt?: string
  className?: string
  /** Retained for API parity with prior call-sites; no-op with a plain img. */
  priority?: boolean
}

export function BrandLogotype({
  width,
  height,
  alt = 'LaWallet',
  className
}: BrandLogotypeProps) {
  const { logotype, loading } = useBrandLogotypes()
  // `height` is the size the caller means; `width` only caps a wide custom
  // logo. The cap is never tighter than the LaWallet logotype's own ratio, so
  // the default logo always shows at the full height and is never squeezed.
  const boxWidth = Math.max(width, Math.ceil(height * LOGOTYPE_RATIO))

  if (loading) {
    return (
      <Skeleton
        className="rounded-md"
        style={{ width: boxWidth, height }}
        aria-label="Loading brand logo"
      />
    )
  }

  return (
    <img
      src={logotype}
      alt={alt}
      // Reserve the box before the image loads (no layout shift); CSS
      // classes like `h-6 w-auto` still win once the real ratio is known.
      width={boxWidth}
      height={height}
      style={{ maxWidth: boxWidth, maxHeight: height }}
      // `object-contain` keeps the artwork's own ratio in whatever box the
      // layout gives it: the logo is never stretched, cropped or recoloured.
      className={cn('object-contain', className)}
    />
  )
}
