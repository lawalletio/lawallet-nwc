'use client'

import { useLayoutEffect } from 'react'

export type Tone = 'ln' | 'btc' | 'usdt' | 'bank'

/**
 * Gives the whole page a network's tone instead of the community's: the
 * page's light, every control, and the overlays portalled to <body>.
 * Render it once in a screen that is about one network (cash-out is the
 * bank, swaps are Tether). For a single element that names a network, put
 * `data-tone` on that element instead.
 */
export function PageTone({ tone }: { tone: Tone }) {
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.tone = tone
    return () => {
      delete root.dataset.tone
    }
  }, [tone])
  return null
}
