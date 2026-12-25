import type { CardData } from '@/lib/client/hooks/use-cards'
import type { RemoteWalletData } from '@/lib/client/hooks/use-remote-wallets'
import type { WalletAddress } from '@/lib/client/hooks/use-wallet-addresses'
import { respond } from '@/tests/helpers/client-hooks'

/** Fixtures for the Connection Map tests (desktop canvas and mobile tabs). */
const AT = '2026-08-05T00:00:00.000Z'

export function wallet(overrides: Partial<RemoteWalletData>): RemoteWalletData {
  return {
    id: 'w1',
    name: 'Savings',
    type: 'NWC',
    status: 'ACTIVE',
    isDefault: false,
    createdAt: AT,
    updatedAt: AT,
    diedAt: null,
    provider: null,
    lncurlServerUrl: null,
    ...overrides
  }
}

export function address(overrides: Partial<WalletAddress>): WalletAddress {
  return {
    username: 'alice',
    mode: 'IDLE',
    redirect: null,
    remoteWalletId: null,
    remoteWalletName: null,
    isPrimary: false,
    nwcMode: 'NONE',
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  }
}

/** A card as the components receive it (after `useMyCards` reshapes it). */
export function card(overrides: Partial<CardData>): CardData {
  return {
    id: 'card-1',
    title: 'Everyday card',
    designId: null,
    design: null,
    ntag424: null,
    lightningAddress: null,
    remoteWalletId: null,
    defaultRemoteWalletId: null,
    blocked: false,
    disabled: false,
    kind: 'SIMPLE',
    masterCardId: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides
  }
}

/** A card as `GET /api/wallet/cards` sends it (flat owner, `design.imageUrl`). */
export function apiCard(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'card-1',
    title: 'Everyday card',
    design: null,
    ntag424: null,
    createdAt: AT,
    remoteWalletId: null,
    ...overrides
  }
}

/**
 * Answers the five reads both layouts make. Every wallet reports the same
 * balance, so a node's balance line settles.
 */
export function serveConnectionMap(data: {
  settings?: Record<string, string>
  wallets?: RemoteWalletData[]
  addresses?: WalletAddress[]
  cards?: ReturnType<typeof apiCard>[]
  actions?: unknown[]
}) {
  respond('get', '/api/settings', {
    domain: 'lawallet.example',
    ...data.settings
  })
  respond('get', '/api/remote-wallets', data.wallets ?? [])
  respond('get', '/api/wallet/addresses', data.addresses ?? [])
  respond('get', '/api/wallet/cards', data.cards ?? [])
  respond('get', '/api/remote-wallets/forwarding-map', {
    actions: data.actions ?? []
  })
  for (const w of data.wallets ?? []) {
    respond('get', `/api/remote-wallets/${w.id}/balance`, { balanceSats: 2100 })
  }
}
