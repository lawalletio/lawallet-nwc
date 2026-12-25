import {
  claimInvoiceSchema as claimWithPreimageSchema,
  createInvoiceSchema
} from '@lawallet-nwc/shared'

// Re-export from @lawallet-nwc/shared so the openapi package and any future
// SDK can consume the same Zod definitions. Keep this shim so existing
// `@/lib/validation/schemas` callers don't need to change.
export * from '@lawallet-nwc/shared'

/**
 * Adds another username for the address, when the paid one was taken meanwhile.
 * It follows the rules of the username an invoice is minted for.
 * `packages/openapi/src/schemas.ts` documents the same shape, and a test
 * compares the two.
 */
export const claimInvoiceSchema = claimWithPreimageSchema.extend({
  username: createInvoiceSchema.shape.metadata.unwrap().shape.username
})
