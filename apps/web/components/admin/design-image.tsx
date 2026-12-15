'use client'

import React, { useEffect, useState } from 'react'
import { ImageOff } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

// Card artwork (`lw-card-art`): the physical card's ratio (ISO ID-1) and its
// corner as a share of the width, whatever the community's rounding. The rim
// is an overlay because an inset shadow would paint under the image. No glow,
// no drop shadow. Callers showing other artwork (voucher images) override the
// ratio and radius through `className`.
const FRAME =
  'lw-card-art relative overflow-hidden bg-white/5 after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-border'

/**
 * Design image with a skeleton underlay until the browser reports the image
 * has finished loading. Blossom URLs are external and can take a beat, so a
 * static fill looked broken on slow connections. Falls back to a "No image" /
 * "Failed to load" state for missing or erroring sources.
 *
 * Extracted from the cards page so the Create Card dialog's design preview
 * can reuse the exact same loading behaviour — any tweak stays in sync.
 */
export function DesignImage({
  src,
  alt,
  className
}: {
  src: string | null
  alt: string
  className?: string
}) {
  const [loaded, setLoaded] = useState(false)
  const [errored, setErrored] = useState(false)

  // New src → reset load state so the skeleton reappears (e.g. when the
  // selected design changes, or a design's image is replaced).
  useEffect(() => {
    setLoaded(false)
    setErrored(false)
  }, [src])

  if (!src) {
    return (
      <div
        className={cn(
          FRAME,
          'flex flex-col items-center justify-center gap-1.5 text-subtle',
          className
        )}
      >
        <ImageOff className="size-5" aria-hidden />
        <span className="text-xs">No image</span>
      </div>
    )
  }

  return (
    <div className={cn(FRAME, className)}>
      {!loaded && !errored && (
        <Skeleton className="absolute inset-0 size-full rounded-none" />
      )}
      {errored ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-subtle">
          <ImageOff className="size-5" aria-hidden />
          <span className="text-xs">Failed to load image</span>
        </div>
      ) : (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setErrored(true)}
          className={cn(
            'size-full object-cover transition-opacity duration-200 ease-out',
            loaded ? 'opacity-100' : 'opacity-0'
          )}
        />
      )}
    </div>
  )
}
