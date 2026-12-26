import { useCallback, useEffect, useRef } from 'react'

/**
 * `setTimeout` for a component: starting one cancels the one before, and none
 * outlives the component. Starting one after it is gone, when an `await` ends
 * late, does nothing.
 */
export function useTimeout() {
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined)
  const goneRef = useRef(false)

  useEffect(() => {
    goneRef.current = false
    return () => {
      goneRef.current = true
      clearTimeout(timerRef.current)
    }
  }, [])

  return useCallback((run: () => void, ms: number) => {
    clearTimeout(timerRef.current)
    if (!goneRef.current) timerRef.current = setTimeout(run, ms)
  }, [])
}
