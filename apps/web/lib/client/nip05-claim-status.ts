'use client'

import { useSyncExternalStore } from 'react'
import { useAuth } from '@/components/admin/auth-context'
import { useApi } from '@/lib/client/hooks/use-api'

/**
 * Per-device memory of the NIP-39 `nip05` claim for the primary address:
 * `claimed` (on the user's kind 10011, found or published here) or
 * `dismissed` ("Not now"). The claim dialog writes it; the verified badge
 * reads it.
 */
export type ClaimStatus = 'claimed' | 'dismissed'

const CHANGE_EVENT = 'lawallet-nip05-claim'

const key = (pubkey: string, address: string) =>
  `lawallet-nip05-claim:${pubkey}:${address.toLowerCase()}`

export function readClaimStatus(
  pubkey: string,
  address: string
): ClaimStatus | null {
  try {
    return localStorage.getItem(key(pubkey, address)) as ClaimStatus | null
  } catch {
    return null
  }
}

export function writeClaimStatus(
  pubkey: string,
  address: string,
  status: ClaimStatus
) {
  try {
    localStorage.setItem(key(pubkey, address), status)
  } catch {
    // Private mode: the prompt may come back next visit, which is harmless.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange)
  window.addEventListener('storage', onChange)
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange)
    window.removeEventListener('storage', onChange)
  }
}

/** The signed-in user's primary address (`username@domain`), or null. */
export function usePrimaryAddress(): string | null {
  const { status } = useAuth()
  const { data } = useApi<{ lightningAddress: string | null }>(
    status === 'authenticated' ? '/api/users/me' : null
  )
  return data?.lightningAddress ?? null
}

/** The primary address once its nip05 claim is on the user's Nostr key. */
export function useVerifiedNip05(): string | null {
  const { pubkey } = useAuth()
  const address = usePrimaryAddress()
  const claimed = useSyncExternalStore(
    subscribe,
    () =>
      Boolean(pubkey && address) &&
      readClaimStatus(pubkey!, address!) === 'claimed',
    () => false
  )
  return claimed ? address : null
}
