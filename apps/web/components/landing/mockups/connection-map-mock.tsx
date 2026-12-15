'use client'

import { AtSign, CreditCard, Star, Wallet } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * A still of the admin connection map for the landing showcase, NOT the live
 * canvas. Three columns (Lightning addresses → remote wallets → NFC cards)
 * wired together. Coordinates live in a 0–100 space; every size is in `em`
 * off a font size tied to the frame's width (`cqw`), so the whole map scales
 * like a picture instead of colliding on a phone. Colours read from the page
 * tone, so it repaints with the community's brand colour.
 */

type Pt = { x: number; y: number }

const LAS: Array<Pt & { name: string; primary?: boolean }> = [
  { x: 15, y: 26, name: 'ana', primary: true },
  { x: 15, y: 52, name: 'bob' },
  { x: 15, y: 78, name: 'carol' }
]

const WALLETS: Array<Pt & { name: string; sats: string; primary?: boolean }> = [
  { x: 50, y: 37, name: 'Community NWC', sats: '128,400', primary: true },
  { x: 50, y: 72, name: 'LNCurl', sats: '21,000' }
]

const CARDS: Array<Pt & { name: string }> = [
  { x: 83, y: 22, name: 'Card 01' },
  { x: 83, y: 48, name: 'Card 02' },
  { x: 83, y: 76, name: 'Card 03' }
]

// LA → wallet, then wallet → card. Indices into the arrays above.
const LA_EDGES: Array<[number, number]> = [
  [0, 0],
  [1, 0],
  [2, 1]
]
const CARD_EDGES: Array<[number, number]> = [
  [0, 0],
  [0, 1],
  [1, 2]
]

function edgePath(a: Pt, b: Pt): string {
  const dx = (b.x - a.x) * 0.5
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`
}

const ICON_TILE =
  'flex size-[2.3em] shrink-0 items-center justify-center rounded-[calc(0.7em*var(--lw-round))] bg-primary/16 text-tone-light [&_svg]:size-[1.15em]'

function ColumnLabel({ left, children }: { left: number; children: string }) {
  return (
    <span
      className="lw-label absolute top-[6%] -translate-x-1/2 whitespace-nowrap text-[0.75em] text-subtle"
      style={{ left: `${left}%` }}
    >
      {children}
    </span>
  )
}

export function ConnectionMapMock() {
  const edges = [
    ...LA_EDGES.map(([la, w]) => edgePath(LAS[la], WALLETS[w])),
    ...CARD_EDGES.map(([w, c]) => edgePath(WALLETS[w], CARDS[c]))
  ]

  return (
    <div
      role="img"
      aria-label="The connection map: Lightning addresses routed to remote wallets, and NFC cards paired to them"
      className="@container h-full w-full"
    >
      <div className="relative h-full w-full overflow-hidden text-[min(1.9cqw,13px)]">
        {/* A faint dot grid: the canvas. */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage:
              'radial-gradient(rgb(255 255 255 / 0.07) 1px, transparent 1px)',
            backgroundSize: '1.8em 1.8em'
          }}
        />

        <ColumnLabel left={15}>Addresses</ColumnLabel>
        <ColumnLabel left={50}>Remote wallets</ColumnLabel>
        <ColumnLabel left={83}>NFC cards</ColumnLabel>

        {/* Edges */}
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full fill-none stroke-primary/45"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          aria-hidden
        >
          {edges.map(d => (
            <path
              key={d}
              d={d}
              strokeWidth={1.5}
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>

        {/* Lightning address nodes */}
        {LAS.map(la => (
          <NodeShell key={la.name} x={la.x} y={la.y}>
            <span className={ICON_TILE}>
              <AtSign />
            </span>
            <span className="flex min-w-0 flex-col gap-[0.35em] leading-none">
              <span className="flex items-center gap-[0.35em] font-mono font-semibold">
                {la.name}
                {la.primary && (
                  <Star className="size-[0.8em] fill-current text-tone-light" />
                )}
              </span>
              <span className="truncate text-[0.75em] text-subtle">
                @lawallet.io
              </span>
            </span>
          </NodeShell>
        ))}

        {/* Remote wallet nodes (wider; the primary one is lit in the tone) */}
        {WALLETS.map(w => (
          <NodeShell key={w.name} x={w.x} y={w.y} lit={w.primary} wide>
            <span className={ICON_TILE}>
              <Wallet />
            </span>
            <span className="flex min-w-0 flex-col gap-[0.35em] leading-none">
              <span className="truncate font-semibold">{w.name}</span>
              <span className="font-mono text-[0.75em] tabular-nums text-muted-foreground">
                {w.sats} sats
              </span>
            </span>
          </NodeShell>
        ))}

        {/* NFC card nodes */}
        {CARDS.map(c => (
          <NodeShell key={c.name} x={c.x} y={c.y}>
            <span className={ICON_TILE}>
              <CreditCard />
            </span>
            <span className="truncate font-medium">{c.name}</span>
          </NodeShell>
        ))}
      </div>
    </div>
  )
}

function NodeShell({
  x,
  y,
  lit,
  wide,
  children
}: {
  x: number
  y: number
  lit?: boolean
  wide?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'absolute flex -translate-x-1/2 -translate-y-1/2 items-center gap-[0.7em] rounded-[calc(1em*var(--lw-round))] bg-background p-[0.6em]',
        wide ? 'w-[14.5em]' : 'w-[11.5em]'
      )}
      style={{ left: `${x}%`, top: `${y}%` }}
    >
      {/* The surface sits on an opaque base so the edges end at the node. */}
      <span
        aria-hidden
        className={cn(
          'absolute inset-0 rounded-[inherit]',
          lit ? 'lw-tint' : 'lw-card'
        )}
      />
      <span className="relative flex min-w-0 flex-1 items-center gap-[0.7em]">
        {children}
      </span>
    </div>
  )
}
