import { setBolt12OfferSchema } from '@/lib/validation/schemas'
import { BOLT12_ENABLED_KEY } from '@/lib/integrations/catalog'
import { parseBolt12Offer } from '@/lib/silent-payments'
import { bip353Handlers } from '@/lib/wallet/bip353-routes'

export const dynamic = 'force-dynamic'

/**
 * PUT / DELETE /api/wallet/addresses/[username]/bolt12-offer
 *
 * Sets or clears the address's BOLT12 offer, published as `lno=` in its
 * BIP-353 TXT record.
 */
const handlers = bip353Handlers({
  column: 'bolt12Offer',
  feature: BOLT12_ENABLED_KEY,
  bodySchema: setBolt12OfferSchema,
  parse: parseBolt12Offer,
  label: 'BOLT12 offer'
})

export const PUT = handlers.PUT
export const DELETE = handlers.DELETE
