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
  return Date.now() + Date.parse(order.expiresAt) - Date.parse(order.createdAt)
}

/** Whether a unix ms date has passed. Re-renders when it does. */
export function useExpired(deadline: number | null | undefined): boolean {
  const at = deadline ?? Infinity
  const subscribe = useCallback(
    (notify: () => void) => {
      const left = at - Date.now()
      if (left <= 0 || left === Infinity) return () => {}
      const timer = setTimeout(notify, left)
      return () => clearTimeout(timer)
    },
    [at]
  )
  return useSyncExternalStore(
    subscribe,
    () => at <= Date.now(),
    () => false
  )
}
