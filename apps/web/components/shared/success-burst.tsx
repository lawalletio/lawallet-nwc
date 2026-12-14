import { useMemo } from 'react'

// The lead confetti colour follows the community's theme (--primary, set from
// settings); the rest stay as festive accents.
const CONFETTI_COLORS = [
  'hsl(var(--primary))',
  '#F5A623',
  '#E53935',
  '#A78BFA',
  '#ffffff'
]

/**
 * Confetti rain over the nearest positioned ancestor. Pure CSS
 * (`confetti-fall` in globals.css); pieces are seeded deterministically per
 * index so SSR and the client agree.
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

/** Themed success badge: expanding rings around a drawn checkmark. */
export function SuccessBadge() {
  return (
    <div className="animate-success-pop relative mb-8 grid size-24 place-items-center">
      <span className="animate-ring-expand absolute inset-0 rounded-full border-2 border-primary" />
      <span
        className="animate-ring-expand absolute inset-0 rounded-full border-2 border-primary"
        style={{ animationDelay: '0.6s' }}
      />
      <span
        className="grid size-20 place-items-center rounded-full border border-(--theme-300) bg-linear-to-b from-(--theme-200) to-(--theme-400) text-foreground"
        style={{ boxShadow: '0 0 36px hsl(var(--primary) / 0.55)' }}
      >
        <svg viewBox="0 0 52 52" className="size-10" fill="none" aria-hidden>
          <path
            d="M14 27 L23 36 L39 18"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{
              strokeDasharray: 48,
              strokeDashoffset: 48,
              animation: 'draw-check 0.5s ease-out 0.35s forwards'
            }}
          />
        </svg>
      </span>
    </div>
  )
}
