import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'
import { bytesToHex, hexToBytes } from 'nostr-tools/utils'
import { isLanHostname } from '@/lib/public-url-utils'

/**
 * @returns A freshly-generated 32-byte Nostr secret key as lowercase hex.
 */
export function generatePrivateKey(): string {
  const secretKey = generateSecretKey()
  return bytesToHex(secretKey)
}

/**
 * Derives the secp256k1 x-only public key for a hex secret key.
 */
export function getPublicKeyFromPrivate(privateKeyHex: string): string {
  const privateKeyBytes = hexToBytes(privateKeyHex)
  return getPublicKey(privateKeyBytes)
}

/**
 * Encodes a hex secret key as a NIP-19 `nsec` string.
 */
export function hexToNsec(privateKeyHex: string): string {
  const privateKeyBytes = hexToBytes(privateKeyHex)
  return nip19.nsecEncode(privateKeyBytes)
}

/**
 * Decodes a NIP-19 `nsec` to a hex secret key.
 *
 * @throws {Error} `'Invalid nsec format'` when the bech32 prefix is not `nsec`.
 */
export function nsecToHex(nsec: string): string {
  const { type, data } = nip19.decode(nsec)
  if (type !== 'nsec') {
    throw new Error('Invalid nsec format')
  }
  return bytesToHex(data as Uint8Array)
}

/** True when `nsec` decodes as a NIP-19 nsec without throwing. */
export function validateNsec(nsec: string): boolean {
  try {
    const { type } = nip19.decode(nsec)
    return type === 'nsec'
  } catch {
    return false
  }
}

/** True when `hex` is exactly 64 lowercase hex chars. */
export function validateHexPrivateKey(hex: string): boolean {
  return /^[0-9a-f]{64}$/.test(hex)
}

/** True when `key` is either a valid nsec or a valid 64-char hex secret key. */
export function validatePrivateKey(key: string): boolean {
  return validateNsec(key) || validateHexPrivateKey(key)
}

/**
 * Normalises a secret key (hex or nsec) to lowercase hex.
 * Assumes `key` already passed {@link validatePrivateKey}.
 */
export function privateKeyToHex(key: string): string {
  if (validateHexPrivateKey(key)) {
    return key
  }
  return nsecToHex(key)
}

/**
 * A relay a bunker URL may name: `wss:` anywhere, `ws:` only on this device,
 * the local network or Tor (`.onion` encrypts by itself). The URL is pasted
 * from elsewhere, and the relay client would otherwise connect without TLS to
 * any host it names (it turns `http:` into `ws:`).
 */
export function isBunkerRelayUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value)
    return (
      protocol === 'wss:' ||
      (protocol === 'ws:' &&
        (isLanHostname(hostname) ||
          hostname.endsWith('.onion') ||
          // IPv6 loopback and private (fc00::/7) addresses.
          /^\[(::1\]|f[cd][0-9a-f]{2}:)/.test(hostname)))
    )
  } catch {
    return false
  }
}

/** The bunker URL is well formed but names a relay we do not connect to. */
export class BunkerRelayError extends Error {
  constructor() {
    super('Invalid bunker URL: a relay must use wss://')
  }
}

/**
 * Parses a NIP-46 `bunker://` URL into its components.
 *
 * @returns Remote signer pubkey, the list of relays to use, and the optional
 *   one-time secret used to authorise the initial connect.
 * @throws {Error} `'Invalid bunker URL'` when the pubkey or relays are
 *   missing.
 * @throws {BunkerRelayError} When a relay is not one {@link isBunkerRelayUrl}
 *   accepts.
 */
export function parseBunkerUrl(url: string) {
  const u = new URL(url)
  // Lower-case: relays match the signer's replies by this exact string, and
  // `hostname` keeps the case it was typed in for a scheme like `bunker:`.
  const remoteUserPubkey = u.hostname.toLowerCase()
  const relays = u.searchParams.getAll('relay')
  const secret = u.searchParams.get('secret') ?? undefined
  if (!remoteUserPubkey || relays.length === 0) {
    throw new Error('Invalid bunker URL')
  }
  if (!relays.every(isBunkerRelayUrl)) throw new BunkerRelayError()
  return { remoteUserPubkey, relays, secret }
}
