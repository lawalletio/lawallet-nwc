import { useMemo } from 'react'
import { Check } from 'lucide-react'

// The page's tone, its light step and white: the community's colour, or the
// network's inside a PageTone. Never a mix of network colours.
const CONFETTI_COLORS = [
  'var(--lw-tone)',
  'var(--lw-tone-light)',
  'var(--lw-color-white)'
]

/**
 * Confetti rain over the nearest positioned ancestor, for a moment money
 * lands (a card going live, a withdraw link claimed). Pure CSS
 * (`confetti-fall` in globals.css), plays once, hidden under reduced motion;
 * pieces are seeded deterministically per index so SSR and the client agree.
 */
export function Confetti({ count = 36 }: { count?: number }) {
  const pieces = useMemo(
    () =>
      Array.from({ length: count }, (_, i) => {
        const r = (n: number) => ((Math.sin(i * 9301 + n * 49297) + 1) / 2) % 1
        return {
          left: `${Math.round(r(1) * 100)}%`,
          delay: `${(r(2) * 1.2).toFixed(2)}s`,
          duration: `${(2.2 + r(3) * 1.8).toFixed(2)}s`,
          dx: `${Math.round((r(4) - 0.5) * 220)}px`,
          rot: `${Math.round(360 + r(5) * 900)}deg`,
          size: 6 + Math.round(r(6) * 7),
          color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
          round: r(7) > 0.5
        }
      }),
    [count]
  )

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden motion-reduce:hidden"
    >
      {pieces.map((c, i) => (
        <span
          key={i}
          className="absolute top-0 block"
          style={{
            left: c.left,
            width: c.size,
            height: c.size,
            background: c.color,
            borderRadius: c.round ? '9999px' : '2px',
            animation: `confetti-fall ${c.duration} linear ${c.delay} forwards`,
            ['--dx' as string]: c.dx,
            ['--rot' as string]: c.rot
          }}
        />
      ))}
    </div>
  )
}

/**
 * The success mark: the disc pops, one ring leaves it, the check draws
 * itself. Green with a check, so the colour never stands alone.
 */
export function SuccessBadge() {
  return (
    <div className="animate-success-pop relative mb-7 grid size-20 place-items-center">
      <span
        aria-hidden
        className="animate-ring-once absolute inset-0 rounded-full border-2 border-success opacity-0"
      />
      <span className="grid size-20 place-items-center rounded-full bg-success/14 text-success inset-ring inset-ring-success/40">
        <Check
          aria-hidden
          strokeWidth={2.5}
          className="size-9 animate-[draw-check_300ms_var(--lw-ease-out)_350ms_forwards] [stroke-dasharray:24] [stroke-dashoffset:24]"
        />
      </span>
    </div>
  )
}
