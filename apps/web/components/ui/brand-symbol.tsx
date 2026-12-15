import type { CSSProperties, HTMLAttributes } from 'react'

import { cn } from '@/lib/utils'

/** The brand kit's solid symbols (`public/brand/symbols/`, vendored). */
export type BrandSymbolName =
  | 'address'
  | 'bank'
  | 'bitcoin'
  | 'dollars'
  | 'halving'
  | 'keys'
  | 'lightning'
  | 'onchain'
  | 'sat'
  | 'scan'
  | 'server'
  | 'swap'
  | 'tap'

/**
 * A brand symbol in the current text colour, sized by `font-size` (1em) or a
 * `size-*` class. Drawn as a mask over `currentColor`, so the vendored SVGs
 * are never copied into the bundle. Decorative unless given an `aria-label`.
 */
export function BrandSymbol({
  name,
  className,
  style,
  ...props
}: { name: BrandSymbolName } & HTMLAttributes<HTMLSpanElement>) {
  const mask = `url(/brand/symbols/lawallet-symbol-${name}.svg) center / contain no-repeat`
  return (
    <span
      role="img"
      aria-hidden={props['aria-label'] ? undefined : true}
      className={cn('inline-block size-[1em] shrink-0 bg-current', className)}
      style={{ mask, WebkitMask: mask, ...style } as CSSProperties}
      {...props}
    />
  )
}
