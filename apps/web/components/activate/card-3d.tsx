'use client'

import { BrandSymbol } from '@/components/ui/brand-symbol'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'

/**
 * The card's box: a real card's ratio and corners (whatever the community's
 * rounding), never wider than the phone.
 */
export const CARD_BOX = 'lw-card-art w-[min(300px,78vw)]'

/**
 * The BoltCard as the hero of the activation flow: the artwork, tilted a
 * little, lifted off the page. 2D transforms only, so nothing that sits on
 * top of it (the action bar, a dialog) is ever mis-hit, and three layers that
 * each own one transform:
 *   arrive → pops in once
 *   float  → the one loop, a slow rise and fall
 *   face   → the fixed tilt, the rim and a single sheen
 * No glow: the page's light is the backdrop behind it.
 */
export function Card3D({
  imageUrl,
  title,
  className,
  float = true
}: {
  imageUrl?: string | null
  title?: string
  className?: string
  /** Off where another animation owns the moment (the success screen). */
  float?: boolean
}) {
  const t = useT()
  return (
    <div className={cn('relative grid place-items-center', className)}>
      <div className="animate-pop">
        <div className={cn(float && 'animate-float')}>
          {/* A floating object: the one thing here that casts a shadow. */}
          <div
            className={cn(
              CARD_BOX,
              'relative -rotate-3 overflow-hidden [box-shadow:var(--lw-shadow-float)]'
            )}
          >
            {imageUrl ? (
              // Artwork speaks for itself: the title is its alt text, and
              // every screen names the card in its own copy.
              <img
                src={imageUrl}
                alt={title || t.activate.cardAlt}
                className="size-full object-cover"
                draggable={false}
              />
            ) : (
              // No artwork: a blank brand card that carries its name.
              <div className="lw-card relative flex size-full items-end p-4">
                <BrandSymbol
                  name="tap"
                  className="absolute right-4 top-4 size-6 text-subtle"
                />
                {title && (
                  <span className="text-sm font-semibold text-foreground">
                    {title}
                  </span>
                )}
              </div>
            )}
            {/* One sheen across the face as the card lands. */}
            <div
              aria-hidden
              className="pointer-events-none absolute -inset-y-4 left-1/2 w-1/3 animate-[glare-sweep_1400ms_var(--lw-ease-in-out)_400ms_both] bg-linear-to-r from-transparent via-white/60 to-transparent"
            />
            {/* The rim: light on the card's edge, lit from the top left. */}
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.14),inset_1px_1px_0_rgb(255_255_255/0.22)]"
            />
          </div>
        </div>
      </div>
    </div>
  )
}
