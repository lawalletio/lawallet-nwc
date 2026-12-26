'use client'

import { ArrowDownLeft, ArrowUpRight, Copy, ScanQrCode } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * A still of the wallet home for the landing showcase, NOT the live screen.
 * Same order as the app: the address pill, the balance as the largest thing,
 * activity, and the glass bar with Receive · scan · Send. Every colour reads
 * from the page tone, so it repaints with the community's brand colour.
 */

const ACTIVITY = [
  {
    incoming: true,
    label: 'bob@lawallet.io',
    sub: 'Just now',
    amount: '+2,100'
  },
  { incoming: false, label: 'Coffee', sub: 'Settled · 2h ago', amount: '−350' }
]

const BAR_ACTION =
  'lw-glass flex h-full flex-1 flex-col items-center justify-center gap-1 rounded-pill text-[10px] font-medium leading-none text-lw-paper'

export function WalletHomeMock() {
  return (
    <div
      role="img"
      aria-label="The wallet home: ana@lawallet.io, a balance of 21,000 sats, and Receive, scan and Send"
      className="relative flex h-full w-full flex-col items-center overflow-hidden bg-background px-3 pb-3 pt-4"
    >
      {/* The tone as light: a dome from above, sized to this small screen. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(290px circle at 50% 20%, rgb(var(--lw-tone-rgb) / var(--lw-tone-dome-alpha)), rgb(var(--lw-tone-rgb) / calc(var(--lw-tone-dome-alpha) * 0.35)) 55%, transparent)'
        }}
      />

      {/* Address pill */}
      <div className="lw-tint relative flex flex-col items-center gap-1.5 rounded-pill px-4 py-2">
        <span className="lw-label text-[8px]">Lightning address</span>
        <span className="flex items-center gap-1.5 text-[13px] font-medium leading-none">
          ana@lawallet.io
          <Copy className="size-3 text-muted-foreground" />
        </span>
      </div>

      {/* Balance */}
      <p className="lw-balance relative mt-9 text-[44px]">21,000</p>
      <p className="relative mt-2 text-xs tabular-nums text-muted-foreground">
        ≈ $ 20.16
      </p>

      {/* Currency switch */}
      <div className="relative mt-5 flex items-center rounded-pill bg-white/5 p-0.5 text-[10px] font-semibold leading-none inset-ring inset-ring-white/10">
        <span className="lw-glass rounded-pill px-3 py-1.5">sats</span>
        <span className="px-3 py-1.5 text-muted-foreground">USD</span>
      </div>

      {/* Activity */}
      <p className="lw-label relative mt-7 self-start px-1 text-[9px]">
        Activity
      </p>
      <ul className="lw-card relative mt-2.5 w-full rounded-2xl px-2 py-1">
        {ACTIVITY.map(tx => (
          <li key={tx.label} className="flex items-center gap-2 py-2">
            <span
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-full',
                tx.incoming ? 'bg-success/14 text-success' : 'bg-white/8'
              )}
            >
              {tx.incoming ? (
                <ArrowDownLeft className="size-3.5" />
              ) : (
                <ArrowUpRight className="size-3.5" />
              )}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-1 leading-none">
              <span className="truncate text-[11px] font-medium">
                {tx.label}
              </span>
              <span className="truncate text-[9px] text-subtle">{tx.sub}</span>
            </span>
            <span
              className={cn(
                'text-[11px] font-semibold tabular-nums',
                tx.incoming && 'text-success'
              )}
            >
              {tx.amount}
            </span>
          </li>
        ))}
      </ul>

      {/* The bar: Receive · scan · Send */}
      <div className="relative mt-auto flex h-14 w-full items-center rounded-pill bg-white/5 p-1 inset-ring inset-ring-white/10">
        <span className={BAR_ACTION}>
          <ArrowDownLeft className="size-3.5" />
          Receive
        </span>
        <span className="lw-fill z-10 -mx-1 flex size-16 shrink-0 items-center justify-center rounded-full">
          <ScanQrCode className="size-[26px]" />
        </span>
        <span className={BAR_ACTION}>
          <ArrowUpRight className="size-3.5" />
          Send
        </span>
      </div>
    </div>
  )
}
