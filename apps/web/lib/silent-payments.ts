import { bech32m } from 'bech32'
import type { IntegrationId } from '@lawallet-nwc/shared'
import {
  DNS_INTEGRATION_IDS,
  BOLT12_ENABLED_KEY,
  SP_ENABLED_KEY,
  SP_PROVIDER_KEY
} from '@/lib/integrations/catalog'
import {
  cloudflareDns,
  vercelDns,
  type DnsProvider
} from '@/lib/integrations/dns-provider'
import { getIntegrationConfig } from '@/lib/integrations/server'
import { resolveAddressDomain } from '@/lib/public-url'
import { getSettings } from '@/lib/settings'
import { ConflictError, ValidationError } from '@/types/server/errors'

/**
 * BIP-353 DNS payment instructions. One TXT record per address,
 * `<user>.user._bitcoin-payment.<domain>`, holding a BIP-321 URI that can
 * carry a BIP-352 silent payment address (`sp=`) and/or a BOLT12 offer
 * (`lno=`). Each is switched on separately but shares the DNS provider.
 */

export type Bip353Feature = typeof SP_ENABLED_KEY | typeof BOLT12_ENABLED_KEY

export interface Bip353Instructions {
  sp?: string | null
  lno?: string | null
}

/** Validates a BIP-352 v0 address and returns it lowercased. */
export function parseSilentPaymentAddress(input: string): string {
  const addr = input.trim().toLowerCase()
  try {
    const { prefix, words } = bech32m.decode(addr, 1023)
    if (prefix !== 'sp' && prefix !== 'tsp') throw new Error('prefix')
    // v0: version word 0 ("q") + scan pubkey (33) + spend pubkey (33).
    if (words[0] !== 0) throw new Error('version')
    if (bech32m.fromWords(words.slice(1)).length !== 66) throw new Error('len')
  } catch {
    throw new ValidationError('Not a valid silent payment address (sp1q…)')
  }
  return addr
}

const BECH32_CHARS = /^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/

/**
 * Validates a BOLT12 offer and returns it lowercased. Offers are bech32
 * without a checksum, and may be split with `+` (plus optional whitespace).
 * ponytail: charset + prefix + size only, no TLV decode; the payer's wallet
 * rejects a malformed offer. Decode TLVs if we ever need the offer fields.
 */
export function parseBolt12Offer(input: string): string {
  const offer = input.trim().replace(/\+\s*/g, '').toLowerCase()
  const data = offer.slice(4)
  if (
    !offer.startsWith('lno1') ||
    data.length < 20 ||
    offer.length > 2000 ||
    !BECH32_CHARS.test(data)
  ) {
    throw new ValidationError('Not a valid BOLT12 offer (lno1…)')
  }
  return offer
}

export const bip353Name = (username: string, domain: string) =>
  `${username}.user._bitcoin-payment.${domain}`

/** BIP-321 URI for the record, or null when there's nothing to publish. */
export function bip353Value({ sp, lno }: Bip353Instructions): string | null {
  const params = [sp && `sp=${sp}`, lno && `lno=${lno}`].filter(Boolean)
  return params.length ? `bitcoin:?${params.join('&')}` : null
}

/** DNS needs the bare host: drop any `:port` from the address domain. */
const dnsDomain = (host: string) => host.replace(/:\d+$/, '').toLowerCase()

function isDnsIntegration(id: string | undefined): id is IntegrationId {
  return DNS_INTEGRATION_IDS.includes(id as IntegrationId)
}

/**
 * The configured provider, or null when unusable. With `feature`, that
 * feature must be on; without it, either one being on is enough (used for
 * removals, so turning one feature off never strands the other's record).
 */
export async function getActiveDnsProvider(
  feature?: Bip353Feature
): Promise<DnsProvider | null> {
  const s = await getSettings(
    [SP_ENABLED_KEY, BOLT12_ENABLED_KEY, SP_PROVIDER_KEY],
    { cache: 'hot' }
  )
  const on = feature
    ? s[feature] === 'true'
    : s[SP_ENABLED_KEY] === 'true' || s[BOLT12_ENABLED_KEY] === 'true'
  const id = s[SP_PROVIDER_KEY]
  if (!on || !isDnsIntegration(id)) return null
  const cfg = await getIntegrationConfig(id)
  if (!cfg.enabled || !cfg.configured) return null
  return buildDnsProvider(id, cfg.values)
}

export async function buildDnsProvider(
  id: IntegrationId,
  v: Record<string, string>
): Promise<DnsProvider> {
  if (id === 'cloudflare_dns') {
    return cloudflareDns({
      token: v.cloudflare_dns_token,
      zoneId: v.cloudflare_dns_zone_id
    })
  }
  return vercelDns({
    token: v.vercel_dns_token,
    teamId: v.vercel_dns_team_id,
    zone: v.vercel_dns_zone || dnsDomain(await resolveAddressDomain())
  })
}

export async function isSilentPaymentsActive(): Promise<boolean> {
  return (await getActiveDnsProvider(SP_ENABLED_KEY)) !== null
}

export async function isBolt12OffersActive(): Promise<boolean> {
  return (await getActiveDnsProvider(BOLT12_ENABLED_KEY)) !== null
}

/**
 * Rewrites the address's BIP-353 record from the full set of instructions
 * (pass every stored value, not just the one that changed). An empty set
 * deletes the record. `feature` gates a set; omit it for removals.
 */
export async function writeBip353Record(
  username: string,
  instructions: Bip353Instructions,
  feature?: Bip353Feature
): Promise<void> {
  const provider = await getActiveDnsProvider(feature)
  if (!provider) {
    throw new ConflictError(
      feature === BOLT12_ENABLED_KEY
        ? 'BOLT12 offers are not enabled on this server'
        : feature === SP_ENABLED_KEY
          ? 'Silent payments are not enabled on this server'
          : 'BIP-353 publishing is not enabled on this server'
    )
  }
  const name = bip353Name(username, dnsDomain(await resolveAddressDomain()))
  const value = bip353Value(instructions)
  if (value) await provider.setTxt(name, value)
  else await provider.deleteTxt(name)
}

/** Deletes the whole record (address or account deletion). */
export function unpublishBip353(username: string): Promise<void> {
  return writeBip353Record(username, {})
}
