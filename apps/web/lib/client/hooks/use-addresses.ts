'use client'

import { useApi, usePageApi, withQuery } from '@/lib/client/hooks/use-api'
import type {
  EffectiveNwcMode,
  LightningAddressMode
} from '@/lib/client/hooks/use-wallet-addresses'

export interface AddressData {
  username: string
  pubkey: string
  mode: LightningAddressMode
  redirect: string | null
  /** The RemoteWallet this address is bound to (CUSTOM_NWC), or null. */
  remoteWalletId: string | null
  /** Name of the bound RemoteWallet, for display without a second fetch. */
  remoteWalletName: string | null
  isPrimary: boolean
  /** Server-derived effective NWC capability for this address. */
  nwcMode: EffectiveNwcMode
  /** Publishes BIP-353 DNS payment instructions. */
  bip353: boolean
  createdAt: string
  updatedAt: string
  protocols?: {
    protocols: Record<
      'lud16' | 'nip05' | 'lud21' | 'nip57' | 'lud12',
      boolean | null
    >
    source: 'proxy' | 'wallet' | 'alias' | 'unavailable'
    reason: string | null
    provider: string | null
  }
}

export interface VerifyAddressProtocolsResult {
  username: string
  mode: LightningAddressMode
  redirect: string | null
  probed: boolean
  persisted: boolean
  error: string | null
  previous: NonNullable<AddressData['protocols']>
  protocols: NonNullable<AddressData['protocols']>
}

export interface AddressCounts {
  total: number
  withNWC: number
  withoutNWC: number
}

/**
 * GET /api/lightning-addresses?limit= — one page of the admin-only list,
 * optionally searched (username or owner pubkey). Pass `enabled: false` to
 * skip the request, e.g. for non-admins who would just get a 403.
 */
export function useAddressesPage(
  params: { limit: number; cursor: string | null; q: string },
  enabled = true
) {
  return usePageApi<{ items: AddressData[]; nextCursor: string | null }>(
    enabled
      ? withQuery('/api/lightning-addresses', {
          limit: params.limit,
          cursor: params.cursor ?? undefined,
          q: params.q.trim()
        })
      : null
  )
}

/**
 * Fetch lightning address counts/stats.
 */
export function useAddressCounts() {
  return useApi<AddressCounts>('/api/lightning-addresses/counts')
}
