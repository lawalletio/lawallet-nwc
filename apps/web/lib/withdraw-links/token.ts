import { createHash, randomBytes } from 'node:crypto'
import { bech32 } from 'bech32'
import { getConfig } from '@/lib/config'
import {
  decryptNwcVaultEnvelope,
  encryptNwcVaultEnvelope
} from '@/lib/wallet/remote-wallet-vault-core'

/** Vault AAD field: a token sealed for one link never opens for another. */
const TOKEN_FIELD = 'withdraw-link-token'

/** 32 random bytes, base64url: 43 chars, 256 bits. */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

/** Cheap shape check before any DB work; anything else is just "not found". */
export function isWellFormedToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token)
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function vaultSecret(): string {
  const { secret } = getConfig().nwcVault
  if (!secret) throw new Error('NWC_VAULT_SECRET is not configured')
  return secret
}

export function sealToken(linkId: string, token: string): string {
  return encryptNwcVaultEnvelope(token, linkId, TOKEN_FIELD, vaultSecret())
}

export function openToken(linkId: string, sealed: string): string {
  return decryptNwcVaultEnvelope(sealed, linkId, TOKEN_FIELD, vaultSecret())
}

export interface WithdrawLinkUrls {
  /** Browser landing. */
  landingUrl: string
  /** LUD-03 endpoint, bech32-encoded (uppercase: denser QR alphanumeric mode). */
  lnurl: string
  /**
   * What to put in a QR or share: the landing with the LUD-01 `lightning=`
   * fallback, so a phone camera opens the page and a wallet reads the LNURL.
   */
  shareUrl: string
}

export function linkUrls(origin: string, token: string): WithdrawLinkUrls {
  const base = origin.replace(/\/+$/, '')
  const landingUrl = `${base}/w/${token}`
  const endpoint = `${base}/api/withdraw-links/lnurl/${token}`
  const lnurl = bech32
    .encode('lnurl', bech32.toWords(Buffer.from(endpoint, 'utf8')), 2000)
    .toUpperCase()
  return { landingUrl, lnurl, shareUrl: `${landingUrl}?lightning=${lnurl}` }
}
