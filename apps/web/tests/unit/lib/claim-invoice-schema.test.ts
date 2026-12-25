import { expect, it } from 'vitest'
import { z } from 'zod'
import { getOpenApiDocument } from '@lawallet-nwc/openapi'
import { claimInvoiceSchema } from '@/lib/validation/schemas'

it('documents the claim body that the route accepts', () => {
  const { properties, required } = z.toJSONSchema(claimInvoiceSchema)

  expect(properties).toHaveProperty('username')
  expect(
    getOpenApiDocument().components?.schemas?.InvoiceClaimRequest
  ).toMatchObject({ properties, required })
})
