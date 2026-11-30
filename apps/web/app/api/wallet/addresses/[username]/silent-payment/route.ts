import { setSilentPaymentSchema } from '@/lib/validation/schemas'
import { SP_ENABLED_KEY } from '@/lib/integrations/catalog'
import { parseSilentPaymentAddress } from '@/lib/silent-payments'
import { bip353Handlers } from '@/lib/wallet/bip353-routes'

export const dynamic = 'force-dynamic'

/**
 * PUT / DELETE /api/wallet/addresses/[username]/silent-payment
 *
 * Sets or clears the address's BIP-352 silent payment address, published as
 * `sp=` in its BIP-353 TXT record.
 */
const handlers = bip353Handlers({
  column: 'silentPaymentAddress',
  feature: SP_ENABLED_KEY,
  bodySchema: setSilentPaymentSchema,
  parse: parseSilentPaymentAddress,
  label: 'Silent payment address'
})

export const PUT = handlers.PUT
export const DELETE = handlers.DELETE
