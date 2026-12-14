'use client'

import React from 'react'
import { ChevronDown, Star, Wallet } from 'lucide-react'
import { cn } from '@/lib/utils'

export type BindingTone = 'bound' | 'default' | 'none'

/**
 * Tappable "bound wallet" chip shown on each Address / Card row in the
 * mobile tabbed Connection Map. Tapping opens the wallet-picker bottom
 * sheet to rebind. The trailing chevron signals it's interactive.
 *
 * Tones:
 *   - bound   → a specific wallet (wallet icon, glass)
 *   - default → routes through the user's primary-address wallet (star in
 *               the page tone, glass)
 *   - none    → idle / unbound (muted, dashed rim)
 *
 * 36px to the eye, 44px to the finger (the `before` hit area).
 */
export function BindingChip({
  label,
  tone,
  onClick,
  disabled
}: {
  label: string
  tone: BindingTone
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'relative inline-flex h-9 max-w-38 shrink-0 items-center gap-1.5 rounded-pill px-3 text-xs font-semibold transition-[transform,translate,scale,rotate,background-color,color] before:absolute before:-inset-x-1 before:-inset-y-1 active:scale-[0.96] active:duration-80 disabled:pointer-events-none disabled:opacity-36',
        tone !== 'none' && 'lw-glass text-lw-paper hover:bg-white/10',
        tone === 'none' &&
          'border border-dashed border-input text-muted-foreground hover:bg-white/8 hover:text-foreground'
      )}
    >
      {tone === 'default' ? (
        <Star className="size-3.5 shrink-0 fill-tone-light text-tone-light" />
      ) : (
        <Wallet
          className={cn('size-3.5 shrink-0', tone === 'none' && 'text-subtle')}
        />
      )}
      <span className="truncate">{label}</span>
      <ChevronDown className="size-3.5 shrink-0 text-subtle" />
    </button>
  )
}
