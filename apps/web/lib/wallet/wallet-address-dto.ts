import type { LightningAddress, RemoteWallet } from '@/lib/generated/prisma'

export type WalletAddressMode = 'IDLE' | 'ALIAS' | 'PROXY_ALIAS' | 'CUSTOM_NWC'
export type EffectiveNwcMode = 'NONE' | 'RECEIVE' | 'SEND_RECEIVE'

export interface WalletAddressDto {
  username: string
  mode: WalletAddressMode
  redirect: string | null
  /** The RemoteWallet this address is bound to (CUSTOM_NWC), or null. */
  remoteWalletId: string | null
  /** Name of the bound RemoteWallet, for display without a second fetch. */
  remoteWalletName: string | null
  isPrimary: boolean
  /** Server-derived effective capability for this address. */
  nwcMode: EffectiveNwcMode
  /** BIP-352 address published via BIP-353 DNS, or null. */
  silentPaymentAddress: string | null
  /** BOLT12 offer published via BIP-353 DNS, or null. */
  bolt12Offer: string | null
  /** Polygon address taking USDT paid to this address, or null. */
  usdtPolygonAddress: string | null
  createdAt: string
  updatedAt: string
}

type AddressWithWallet = LightningAddress & {
  remoteWallet: RemoteWallet | null
}

/** The wallet fields a capability is derived from. */
type CapabilityWallet = Pick<RemoteWallet, 'status' | 'config'>

/**
 * Pull the `mode` capability out of a RemoteWallet's `config`. Only ACTIVE
 * wallets contribute a capability — a disabled/revoked wallet reads as NONE
 * so the UI never implies a dead wallet can transact. NWC configs carry
 * `mode: 'RECEIVE' | 'SEND_RECEIVE'`; anything missing/odd falls back to
 * RECEIVE (the safer, more limited capability).
 */
function walletCapability(wallet: CapabilityWallet | null): EffectiveNwcMode {
  if (!wallet || wallet.status !== 'ACTIVE') return 'NONE'
  const mode = (wallet.config as { mode?: unknown } | null)?.mode
  return mode === 'SEND_RECEIVE' ? 'SEND_RECEIVE' : 'RECEIVE'
}

/**
 * Derives the effective capability for a single address.
 *
 *   IDLE / ALIAS   → NONE  (the address never produces invoices via a wallet)
 *   CUSTOM_NWC     → the bound RemoteWallet's capability, or NONE if absent
 *
 * Centralised here so list, detail and create routes stay consistent and the
 * client never has to guess.
 */
export function deriveEffectiveNwcMode(address: {
  mode: LightningAddress['mode']
  remoteWallet: CapabilityWallet | null
}): EffectiveNwcMode {
  switch (address.mode) {
    case 'IDLE':
    case 'ALIAS':
    case 'PROXY_ALIAS':
      return 'NONE'
    case 'CUSTOM_NWC':
      return walletCapability(address.remoteWallet)
  }
}

export function toWalletAddressDto(
  address: AddressWithWallet,
  defaultWallet: RemoteWallet | null
): WalletAddressDto {
  return {
    username: address.username,
    mode: address.mode,
    redirect: address.redirect ?? null,
    remoteWalletId: address.remoteWalletId ?? null,
    remoteWalletName: address.remoteWallet?.name ?? null,
    isPrimary: address.isPrimary,
    nwcMode: deriveEffectiveNwcMode(address),
    silentPaymentAddress: address.silentPaymentAddress ?? null,
    bolt12Offer: address.bolt12Offer ?? null,
    usdtPolygonAddress: address.usdtPolygonAddress ?? null,
    createdAt: address.createdAt.toISOString(),
    updatedAt: address.updatedAt.toISOString()
  }
}
