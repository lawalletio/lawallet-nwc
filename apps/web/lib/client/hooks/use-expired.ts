'use client'

import { useCallback, useSyncExternalStore } from 'react'

/**
 * When an order that was created just now stops being payable, on this device's
 * clock, which may be off: its lifetime counts from its arrival. Never for an
 * order that is opened again later: it would get a whole new lifetime.
 */
export function deadlineOnArrival(order: {
  createdAt: string
  expiresAt: string | null
}): number | null {
  if (!order.expiresAt) return null
  const life = Date.parse(order.expiresAt) - Date.parse(order.createdAt)
  // No date can be read: the invoice still ends by itself.
  return Number.isNaN(life) ? null : Date.now() + life
}

/** Whether a unix ms date has passed. Re-renders when it does. */
export function useExpired(deadline: number | null | undefined): boolean {
  const at = deadline ?? Infinity
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const wait = () => {
        const left = at - Date.now()
        if (left <= 0) notify()
        // Looked at again: a timer can end a moment early, or stop while the
        // device sleeps.
        else timer = setTimeout(wait, Math.min(left, 60_000))
      }
      if (at !== Infinity) wait()
      document.addEventListener('visibilitychange', notify)
      return () => {
        clearTimeout(timer)
        document.removeEventListener('visibilitychange', notify)
      }
    },
    [at]
  )
  return useSyncExternalStore(
    subscribe,
    () => at <= Date.now(),
    () => false
  )
}
