import { z } from 'zod'
import {
  commonErrorResponses,
  inlineJsonResponse,
  protectedSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { responses } from '../responses'
import { schemas } from '../schemas'

const TAG = 'Wallet'

const walletAddressSchema = z
  .object({
    username: z.string(),
    mode: z.enum(['IDLE', 'ALIAS', 'CUSTOM_NWC']),
    redirect: z.string().nullable().optional(),
    remoteWalletId: z.string().nullable().optional(),
    isPrimary: z.boolean().optional(),
    silentPaymentAddress: z.string().nullable().optional(),
    bolt12Offer: z.string().nullable().optional(),
    usdtPolygonAddress: z.string().nullable().optional()
  })
  .passthrough()
  .openapi({ description: 'Per-user wallet lightning address record.' })

const walletAliasProbeCheckSchema = z.object({
  ok: z.boolean(),
  message: z.string()
})

const walletAliasProbeResultSchema = z.object({
  address: z.string(),
  canSave: z.boolean(),
  checks: z.object({
    lud16: walletAliasProbeCheckSchema,
    lud21: walletAliasProbeCheckSchema,
    nip57: walletAliasProbeCheckSchema
  })
})

const proxyBalanceSchema = z.object({
  pendingAmountMsats: z.string(),
  pendingPaymentCount: z.number().int().nonnegative(),
  blockedPaymentCount: z.number().int().nonnegative(),
  inFlightPaymentCount: z.number().int().nonnegative(),
  oldestPendingAt: z.string().datetime().nullable(),
  destination: z.string().nullable()
})

const proxyReconciliationSchema = z.object({
  claimed: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative()
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/addresses',
  tags: [TAG],
  summary: 'List the caller’s wallet addresses.',
  operationId: 'wallet.addresses.list',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Addresses.',
      z.object({ data: z.array(walletAddressSchema) })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/addresses/{username}/proxy-balance',
  tags: [TAG],
  summary: 'Get the caller’s pending deferred-proxy balance.',
  description:
    'Returns only paid inbound proxy settlements that are still owed to their destination, excluding settled or ambiguous outgoing payments.',
  operationId: 'wallet.addresses.proxyBalance.get',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse('Pending proxy balance.', proxyBalanceSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/addresses/{username}/proxy-balance',
  tags: [TAG],
  summary: 'Forward every safe pending deferred-proxy settlement.',
  description:
    'Atomically locks eligible settlements and schedules a bounded reconciliation pass. Requests are rejected while any payment has an active worker lease or ambiguous outgoing attempt, preventing duplicate sends.',
  operationId: 'wallet.addresses.proxyBalance.forward',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse(
      'Pending settlements forwarded or queued for reconciliation.',
      z.object({
        success: z.literal(true),
        queued: z.number().int().positive(),
        reconciliation: proxyReconciliationSchema
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

const walletCardSchema = z
  .object({
    id: z.string(),
    title: z.string().nullable().optional(),
    pubkey: z.string().optional(),
    username: z.string().optional(),
    remoteWalletId: z.string().nullable().optional(),
    kind: z.enum(['SIMPLE', 'MASTER']).optional().openapi({
      description:
        'MASTER designates the caller’s account-recovery card — at most one.'
    }),
    masterCardId: z.string().nullable().optional().openapi({
      description:
        'Id of the caller’s current MASTER card, or null when they have none.'
    })
  })
  .passthrough()
  .openapi({
    description:
      'A card paired to the caller. Never includes NTAG424 keys (only the ' +
      'public `cid`/`ctr` on `ntag424`).'
  })

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/cards',
  tags: [TAG],
  summary: 'List the cards paired to the caller.',
  description:
    'Returns only the cards paired to the authenticated user (`Card.userId === ' +
    'caller`). ANY authenticated role can read their own cards — unlike the ' +
    'admin-scoped `/api/cards` (gated on `CARDS_READ`), which returns every ' +
    'card. Powers the per-user Cards view and the Connection Map. Never returns ' +
    'NTAG424 keys.',
  operationId: 'wallet.cards.list',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse('Cards.', z.array(walletCardSchema)),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/addresses/{username}/invoices/{invoiceId}/forwarding',
  tags: [TAG],
  summary: 'Recover a blocked deferred-proxy settlement.',
  description:
    'Retries a blocked forwarding payment or changes that payment’s destination. A destination change only applies to the selected settlement; active or ambiguous outgoing attempts cannot be changed or retried.',
  operationId: 'wallet.addresses.invoices.forwarding.recover',
  security: protectedSecurity,
  request: {
    params: schemas.ProxyForwardingCommandParams,
    body: {
      content: {
        'application/json': {
          schema: schemas.ProxyForwardingCommandRequest
        }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Recovery command completed.',
      z.object({
        success: z.literal(true),
        action: z.enum(['retry', 'change_destination']),
        reconciliation: proxyReconciliationSchema.optional(),
        payment: z
          .object({
            id: z.string(),
            status: z.string(),
            destination: z.string(),
            lastError: z.string().nullable()
          })
          .nullable()
          .optional()
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict,
    413: responses.payloadTooLarge,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'patch',
  path: '/api/wallet/cards/{id}',
  tags: [TAG],
  summary: 'Update one of the caller’s cards.',
  description:
    'Enables or disables an owner-scoped card, binds it to one of the caller’s wallets (`remoteWalletId`, or null to unbind), or binds it to the caller’s active primary remote wallet. The target wallet must belong to the caller and must not be REVOKED or DEAD. Blocked cards cannot be updated.',
  operationId: 'wallet.cards.update',
  security: protectedSecurity,
  request: {
    params: schemas.IdParam,
    body: {
      content: {
        'application/json': { schema: schemas.WalletCardUpdateRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Card updated.', walletCardSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/addresses',
  tags: [TAG],
  summary: 'Create a wallet address for the caller.',
  operationId: 'wallet.addresses.create',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.WalletAddressCreateRequest }
      }
    }
  },
  responses: {
    201: inlineJsonResponse('Address created.', walletAddressSchema),
    ...commonErrorResponses,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/addresses/alias-probe',
  tags: [TAG],
  summary: 'Probe a Lightning Address before using it as an alias.',
  description:
    'Checks LUD-16 reachability and reports optional LUD-21 and NIP-57 capabilities. LUD-16 support determines whether the alias can be saved.',
  operationId: 'wallet.addresses.probeAlias',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.WalletAliasProbeRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Alias capabilities.',
      walletAliasProbeResultSchema
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/addresses/{username}',
  tags: [TAG],
  summary: 'Get a wallet address by username.',
  operationId: 'wallet.addresses.get',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse('Address.', walletAddressSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/wallet/addresses/{username}',
  tags: [TAG],
  summary: 'Update a wallet address (mode, redirect, NWC connection).',
  operationId: 'wallet.addresses.update',
  security: protectedSecurity,
  request: {
    params: schemas.WalletAddressUsernameParam,
    body: {
      content: {
        'application/json': { schema: schemas.WalletAddressUpdateRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Address updated.', walletAddressSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/wallet/addresses/{username}',
  tags: [TAG],
  summary: 'Delete one of the caller’s own wallet addresses.',
  operationId: 'wallet.addresses.delete',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse(
      'Address deleted.',
      z.object({ success: z.literal(true), username: z.string() })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

const silentPaymentResultSchema = z.object({
  username: z.string(),
  silentPaymentAddress: z.string().nullable()
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/wallet/addresses/{username}/silent-payment',
  tags: [TAG],
  summary:
    'Set the address’s BIP-352 silent payment address and publish its BIP-353 DNS record.',
  operationId: 'wallet.addresses.silentPayment.set',
  security: protectedSecurity,
  request: {
    params: schemas.WalletAddressUsernameParam,
    body: {
      content: {
        'application/json': { schema: schemas.WalletSilentPaymentRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Published.', silentPaymentResultSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/wallet/addresses/{username}/silent-payment',
  tags: [TAG],
  summary: 'Remove the address’s silent payment address and its DNS record.',
  operationId: 'wallet.addresses.silentPayment.remove',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse('Removed.', silentPaymentResultSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

const usdtPolygonResultSchema = z.object({
  username: z.string(),
  usdtPolygonAddress: z.string().nullable()
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/wallet/addresses/{username}/usdt-polygon',
  tags: [TAG],
  summary:
    'Set the Polygon address that receives USDT paid to this lightning address (UMA settlement).',
  operationId: 'wallet.addresses.usdtPolygon.set',
  security: protectedSecurity,
  request: {
    params: schemas.WalletAddressUsernameParam,
    body: {
      content: {
        'application/json': { schema: schemas.WalletUsdtPolygonRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Saved.', usdtPolygonResultSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/wallet/addresses/{username}/usdt-polygon',
  tags: [TAG],
  summary: 'Stop receiving USDT on this lightning address.',
  operationId: 'wallet.addresses.usdtPolygon.remove',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse('Removed.', usdtPolygonResultSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

const bolt12OfferResultSchema = z.object({
  username: z.string(),
  bolt12Offer: z.string().nullable()
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/wallet/addresses/{username}/bolt12-offer',
  tags: [TAG],
  summary:
    'Set the address’s BOLT12 offer and publish it in its BIP-353 DNS record.',
  operationId: 'wallet.addresses.bolt12Offer.set',
  security: protectedSecurity,
  request: {
    params: schemas.WalletAddressUsernameParam,
    body: {
      content: {
        'application/json': { schema: schemas.WalletBolt12OfferRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Published.', bolt12OfferResultSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/wallet/addresses/{username}/bolt12-offer',
  tags: [TAG],
  summary: 'Remove the address’s BOLT12 offer from its DNS record.',
  operationId: 'wallet.addresses.bolt12Offer.remove',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse('Removed.', bolt12OfferResultSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/addresses/{username}/primary',
  tags: [TAG],
  summary: 'Set this wallet address as the caller’s primary.',
  operationId: 'wallet.addresses.setPrimary',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse(
      'Primary set.',
      z.object({ success: z.literal(true) })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/addresses/{username}/invoices',
  tags: [TAG],
  summary: 'List invoices associated with a wallet address.',
  operationId: 'wallet.addresses.invoices',
  security: protectedSecurity,
  request: { params: schemas.WalletAddressUsernameParam },
  responses: {
    200: inlineJsonResponse(
      'Invoices.',
      z.object({ data: z.array(z.object({}).passthrough()) })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})
