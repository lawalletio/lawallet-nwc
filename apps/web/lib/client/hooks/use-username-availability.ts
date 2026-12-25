'use client'

import { useEffect, useState } from 'react'

/**
 * Debounced `GET /api/lightning-addresses/check` for the name being typed.
 * `available` is null until the answer for the *current* name is in: an
 * answer for an earlier name is dropped, and so is anything but a 2xx (a 429
 * or 500 says nothing about the name). Pass an empty string to stand by.
 */
export function useUsernameAvailability(username: string) {
  const [available, setAvailable] = useState<boolean | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    setAvailable(null)
    if (!username) {
      setChecking(false)
      return
    }
    let cancelled = false
    setChecking(true)
    const handle = setTimeout(async () => {
      let answer: boolean | null = null
      try {
        const res = await fetch(
          `/api/lightning-addresses/check?username=${encodeURIComponent(username)}`
        )
        const body = (await res.json()) as { available?: boolean }
        if (res.ok) answer = Boolean(body.available)
      } catch {
        // Network error: unknown, which does not block the user.
      }
      if (cancelled) return
      setAvailable(answer)
      setChecking(false)
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [username])

  return { available, checking }
}
