'use client'

import { useCallback, useSyncExternalStore } from 'react'

/** Whether an ISO date has passed. Re-renders when it does. */
export function useExpired(date: string | null | undefined): boolean {
  const at = date ? Date.parse(date) : Infinity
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
