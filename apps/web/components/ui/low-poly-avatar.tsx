import { useId } from 'react'
import { cn } from '@/lib/utils'

/**
 * [points, lightness %] — a faceted bust lit from the top-left, drawn for a
 * circle: the head sits at the optical centre and the shoulders run past the
 * rim, so the circle itself finishes the silhouette at any size.
 */
const HEAD: [string, number][] = [
  ['32,12 22,16 32,26', 82],
  ['32,12 42,16 32,26', 74],
  ['22,16 20,26 32,26', 76],
  ['42,16 44,26 32,26', 64],
  ['20,26 24,36 32,26', 68],
  ['44,26 40,36 32,26', 56],
  ['24,36 32,40 32,26', 62],
  ['40,36 32,40 32,26', 52]
]
const NECK: [string, number][] = [
  ['27,37 32,40 32,47 26,46', 50],
  ['37,37 32,40 32,47 38,46', 42]
]
// Rounded shoulders: a cap that catches the light, then the arm falling
// past the rim; the chest splits down the middle like the face.
const SHOULDERS: [string, number][] = [
  ['26,46 17,48 10,53 20,58', 64],
  ['10,53 5,62 2,72 21,72 20,58', 56],
  ['26,46 20,58 21,72 32,72 32,47', 52],
  ['38,46 32,47 32,72 43,72 44,58', 46],
  ['38,46 47,48 54,53 44,58', 44],
  ['54,53 59,62 62,72 43,72 44,58', 38]
]

/** The brand colours a placeholder can be cut from: [base, light step]. */
const TONES = {
  bank: ['--lw-color-bank', '--lw-color-bank-light'],
  ln: ['--lw-color-lightning', '--lw-color-lightning-light'],
  btc: ['--lw-color-bitcoin', '--lw-color-bitcoin-light'],
  usdt: ['--lw-color-tether', '--lw-color-tether-light']
} as const

/** The brightest facet: it takes the light step whole. */
const TOP_LIGHTNESS = 82

/** `pct`% of a brand colour, the rest Night: a shade that stays in the system. */
const onNight = (token: string, pct: number) =>
  `color-mix(in srgb, var(${token}) ${pct}%, var(--lw-color-night))`

/**
 * Placeholder person for any avatar without a picture: a low-poly bust cut
 * from one brand colour, each facet a step of its light tone towards Night.
 * The default is Bank, the kit's neutral, so a list of people never reads as
 * a network; pass `tone` only where the avatar names one.
 *
 * Round by itself (its own circle and clip), so it never shows corners, and
 * `size-full!` so a parent's `[&_svg]:size-4` icon rule (menus, buttons)
 * can't shrink it into a square inside the avatar.
 */
export function LowPolyAvatar({
  tone = 'bank',
  className
}: {
  tone?: keyof typeof TONES
  className?: string
}) {
  const [base, light] = TONES[tone]
  const facet = (l: number) =>
    onNight(light, Math.round((l / TOP_LIGHTNESS) * 100))
  // Unique per instance: a shared id breaks when the first copy is hidden.
  const id = `lpa-${useId().replace(/:/g, '')}`
  return (
    <svg
      viewBox="0 0 64 64"
      aria-hidden
      data-avatar-placeholder=""
      className={cn('size-full! shrink-0', className)}
    >
      <defs>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: onNight(base, 42) }} />
          <stop offset="1" style={{ stopColor: onNight(base, 12) }} />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <circle cx="32" cy="32" r="32" />
        </clipPath>
      </defs>
      <circle cx="32" cy="32" r="32" fill={`url(#${id}-bg)`} />
      <g clipPath={`url(#${id}-clip)`}>
        {[...SHOULDERS, ...NECK, ...HEAD].map(([points, l]) => (
          <polygon
            key={points}
            points={points}
            // `style`, not the fill attribute: var() only resolves in CSS.
            style={{ fill: facet(l), stroke: facet(l) }}
            strokeWidth="0.4"
            strokeLinejoin="round"
          />
        ))}
      </g>
    </svg>
  )
}
