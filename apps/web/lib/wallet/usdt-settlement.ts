import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { ValidationError } from '@/types/server/errors'
import type { LUD06Response } from '@/types/lnurl'

/**
 * USDT received on a lightning address, the way Tether Wallet serves
 * `user@tether.me` (UMA settlement): the payRequest lists `settlementOptions`,
 * and the payer asks the same URL with `?settlementLayer=polygon&
 * settlementAsset=USDT` to get the on-chain address back in `pr`.
 */

const LAYER = 'polygon'
const ASSET = 'USDT'

/**
 * Validates an EVM address and returns it trimmed. All-lowercase and
 * all-uppercase are accepted as is; mixed case must pass EIP-55, so a typo in
 * a checksummed address is caught before funds go to it.
 */
export function parsePolygonAddress(input: string): string {
  const addr = input.trim()
  const hex = addr.slice(2)
  const ok =
    /^0x[0-9a-fA-F]{40}$/.test(addr) &&
    (hex === hex.toLowerCase() ||
      hex === hex.toUpperCase() ||
      addr === toChecksumAddress(hex))
  if (!ok) throw new ValidationError('Not a valid Polygon address (0x…)')
  return addr
}

function toChecksumAddress(hex: string): string {
  const lower = hex.toLowerCase()
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower)))
  let out = '0x'
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i]
  }
  return out
}

/** payRequest fields to spread in: empty when the address takes no USDT. */
export function settlementOptions(address: {
  usdtPolygonAddress: string | null
}): Pick<LUD06Response, 'settlementOptions'> {
  return address.usdtPolygonAddress
    ? {
        settlementOptions: [
          { settlementLayer: LAYER, assets: [{ identifier: ASSET }] }
        ]
      }
    : {}
}

/** The address to pay for `layer`/`asset`, or null when not offered. */
export function settlementAddress(
  address: { usdtPolygonAddress: string | null },
  layer: string | null,
  asset: string | null
): string | null {
  return layer?.toLowerCase() === LAYER && asset?.toUpperCase() === ASSET
    ? address.usdtPolygonAddress
    : null
}
