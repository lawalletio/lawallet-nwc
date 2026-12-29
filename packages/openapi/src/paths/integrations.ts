import { z } from 'zod'
import {
  commonErrorResponses,
  inlineJsonResponse,
  jsonContent,
  protectedSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { responses } from '../responses'
import { LISTENER_HMAC } from '../security'

const ADMIN_TAG = 'Integrations'
const WALLET_TAG = 'Cash-out'

const integrationIdSchema = z.enum([
  'bullbitcoin',
  'wapu',
  'alias',
  'vercel_dns',
  'cloudflare_dns',
  'fixedfloat'
])
const swapProviderSchema = z.enum(['bullbitcoin', 'wapu'])

const integrationSchema = z
  .object({
    id: integrationIdSchema,
    name: z.string(),
    description: z.string(),
    kind: z.enum(['swap', 'convert', 'lookup', 'dns']),
    website: z.string(),
    fields: z.array(
      z.object({
        key: z.string(),
        label: z.string(),
        secret: z.boolean().optional(),
        required: z.boolean().optional(),
        defaultValue: z.string().optional(),
        placeholder: z.string().optional(),
        help: z.string().optional()
      })
    ),
    enabled: z.boolean(),
    configured: z.boolean(),
    values: z.record(z.string(), z.string()),
    secretsConfigured: z.record(z.string(), z.boolean())
  })
  .openapi({ description: 'An integration and its admin-visible state.' })

const swapSchema = z
  .object({
    id: z.string(),
    provider: swapProviderSchema,
    externalId: z.string().openapi({
      description:
        'Provider order id. For Wapu, the id of the bank transfer once Wapu names it.'
    }),
    destination: z.string(),
    holderName: z.string().nullable(),
    amountArs: z.number(),
    amountSats: z.number().int(),
    amountUsdt: z.number().nullable().openapi({
      description: 'USDT to deposit, Wapu fee included (USDT orders only).'
    }),
    network: z
      .enum(['lightning', 'bitcoin', 'ethereum', 'polygon', 'arbitrum'])
      .openapi({
        description:
          'How the order is paid: a BOLT11, an on-chain BTC deposit, or a ' +
          'USDT deposit on an EVM network (`amountSats` is then 0).'
      }),
    bolt11: z.string().nullable().openapi({ description: 'Lightning pay-in.' }),
    paymentHash: z.string().nullable(),
    payinAddress: z
      .string()
      .nullable()
      .openapi({ description: 'On-chain (BTC or USDT) deposit address.' }),
    bip21: z
      .string()
      .nullable()
      .openapi({
        description:
          'On-chain BIP21 URI to show as a QR; carries a payjoin `pj=` ' +
          'endpoint when the order was created with `payjoin`.'
      }),
    payinTx: z
      .object({
        hash: z.string(),
        amountUsdt: z
          .number()
          .openapi({ description: 'Total USDT received at the address.' }),
        confirmations: z.number().int(),
        explorerUrl: z.string()
      })
      .nullable()
      .openapi({
        description:
          'USDT orders: the deposit seen on chain (newest transaction), ' +
          'before Wapu confirms it. Null until one is seen.'
      }),
    status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELED']),
    providerStatus: z.string().nullable(),
    receiptUrl: z.string().nullable(),
    expiresAt: z.string().datetime().nullable(),
    paidAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime()
  })
  .openapi({
    description: 'A BTC (Lightning or on-chain) or USDT → ARS cash-out order.'
  })

const idParams = z.object({ id: integrationIdSchema })

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'get',
  path: '/api/integrations',
  tags: [ADMIN_TAG],
  summary: 'List integrations and their configuration state.',
  description: 'Secret values are never returned, only presence flags.',
  operationId: 'integrations.list',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Every integration.',
      z.object({
        secretsEncrypted: z.boolean(),
        integrations: z.array(integrationSchema)
      })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'put',
  path: '/api/integrations/{id}',
  tags: [ADMIN_TAG],
  summary: 'Configure or toggle an integration.',
  operationId: 'integrations.update',
  security: protectedSecurity,
  request: {
    params: idParams,
    body: { content: jsonContent('UpdateIntegration') }
  },
  responses: {
    200: inlineJsonResponse('Saved.', z.object({ ok: z.boolean() })),
    ...commonErrorResponses,
    413: responses.payloadTooLarge
  }
})

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'post',
  path: '/api/integrations/{id}/test',
  tags: [ADMIN_TAG],
  summary: 'Check the stored credentials against the provider.',
  operationId: 'integrations.test',
  security: protectedSecurity,
  request: { params: idParams },
  responses: {
    200: inlineJsonResponse(
      'Provider answer.',
      z.object({ ok: z.boolean(), detail: z.string() })
    ),
    ...commonErrorResponses,
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/swaps/usdt',
  tags: [WALLET_TAG],
  summary: 'Create a USDT → ARS cash-out order (Wapu).',
  description:
    'Places a Wapu direct-fiat order funded with USDT on `network` and ' +
    'returns its deposit address and exact `amountUsdt`. Wapu wires the ' +
    'pesos on its own once the deposit lands; poll ' +
    '`GET /api/wallet/swaps/{id}` to follow it.',
  operationId: 'wallet.swaps.createUsdt',
  security: protectedSecurity,
  request: { body: { content: jsonContent('CreateUsdtSwap') } },
  responses: {
    201: inlineJsonResponse('Order created.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    413: responses.payloadTooLarge,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/swaps/usdt/quote',
  tags: [WALLET_TAG],
  summary: 'Quote a USDT → ARS cash-out (Wapu).',
  description:
    'USDT Wapu would take, fee included, to wire `amountArs` pesos from a ' +
    'deposit on `network` (default polygon). 404 when Wapu is not enabled.',
  operationId: 'wallet.swaps.quoteUsdt',
  security: protectedSecurity,
  request: {
    query: z.object({
      amountArs: z.coerce.number().positive(),
      network: z.enum(['ethereum', 'polygon', 'arbitrum']).optional()
    })
  },
  responses: {
    200: inlineJsonResponse(
      'The USDT quote.',
      z.object({
        usdt: z.number(),
        arsPerUsdt: z.number(),
        minArs: z.number()
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/swaps/quote',
  tags: [WALLET_TAG],
  summary: 'Quote a cash-out with every available provider.',
  description:
    'Sats each enabled provider would charge to wire `amountArs` pesos. ' +
    'Empty when no cash-out integration is enabled.',
  operationId: 'wallet.swaps.quote',
  security: protectedSecurity,
  request: { query: z.object({ amountArs: z.coerce.number().positive() }) },
  responses: {
    200: inlineJsonResponse(
      'One quote per available provider.',
      z.array(
        z.object({
          provider: swapProviderSchema,
          sats: z.number().int().nullable(),
          arsPerBtc: z.number().nullable(),
          minArs: z.number().nullable(),
          error: z.string().optional()
        })
      )
    ),
    ...commonErrorResponses,
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/swaps',
  tags: [WALLET_TAG],
  summary: 'List the caller’s cash-outs.',
  operationId: 'wallet.swaps.list',
  security: protectedSecurity,
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(50).default(10)
    })
  },
  responses: {
    200: inlineJsonResponse(
      'One page, newest first. Live updates arrive as the `swaps:updated` SSE event.',
      z.object({
        items: z.array(swapSchema),
        total: z.number().int(),
        page: z.number().int(),
        pageSize: z.number().int()
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/swaps',
  tags: [WALLET_TAG],
  summary: 'Create a Lightning → ARS cash-out order.',
  description:
    'Places the order with the provider using the community’s credentials ' +
    'and returns its BOLT11. The client pays it from the user’s own wallet, ' +
    'then polls `GET /api/wallet/swaps/{id}` until the bank transfer settles.',
  operationId: 'wallet.swaps.create',
  security: protectedSecurity,
  request: { body: { content: jsonContent('CreateSwap') } },
  responses: {
    201: inlineJsonResponse('Order created.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    413: responses.payloadTooLarge,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/swaps/onchain',
  tags: [WALLET_TAG],
  summary: 'Create an on-chain BTC → ARS cash-out order (Bull Bitcoin).',
  description:
    'Places a Bull Bitcoin sell order paid on-chain and returns its deposit ' +
    'address and BIP21 URI. With `payjoin`, the URI carries a BIP77 payjoin ' +
    'endpoint. The user sends from any on-chain wallet, then polls ' +
    '`GET /api/wallet/swaps/{id}`; the swap counts as paid once Bull ' +
    'Bitcoin sees the transaction.',
  operationId: 'wallet.swaps.createOnchain',
  security: protectedSecurity,
  request: { body: { content: jsonContent('CreateOnchainSwap') } },
  responses: {
    201: inlineJsonResponse('Order created.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    413: responses.payloadTooLarge,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/swaps/{id}',
  tags: [WALLET_TAG],
  summary: 'Get one of the caller’s cash-outs.',
  description:
    'Refreshes the status from the provider while pending (at most every ' +
    '10s). Another account’s swap is reported as missing.',
  operationId: 'wallet.swaps.get',
  security: protectedSecurity,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: inlineJsonResponse('The swap.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/swaps/{id}/paid',
  tags: [WALLET_TAG],
  summary: 'Record that the caller paid a cash-out invoice.',
  description:
    'Proof of payment: `sha256(preimage)` must equal the invoice payment ' +
    'hash. Sets `paidAt`, which lets status tracking tell an unpaid order ' +
    'from a bank transfer in progress. Idempotent.',
  operationId: 'wallet.swaps.paid',
  security: protectedSecurity,
  request: {
    params: z.object({ id: z.string() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({ preimage: z.string().regex(/^[0-9a-f]{64}$/i) })
        }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('The swap.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/swaps/{id}/cancel',
  tags: [WALLET_TAG],
  summary: 'Cancel an unpaid cash-out order.',
  description:
    'Local cancel (the providers have no cancel call): the provider is ' +
    'checked first, and the chain for a USDT order. 409 once the order is ' +
    'settled, paid or has a payment on its way; 503 when that cannot be ' +
    'checked, and the order stays open. A later valid payment proof reopens ' +
    'the order. Idempotent.',
  operationId: 'wallet.swaps.cancel',
  security: protectedSecurity,
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: inlineJsonResponse('The canceled swap.', swapSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/swaps/{id}/receipt',
  tags: [WALLET_TAG],
  summary:
    'Download the PDF transfer receipt of a completed Bull Bitcoin swap.',
  description:
    'Bull Bitcoin sends no receipt of its own, so LaWallet issues a one-page ' +
    'Spanish PDF ("Comprobante de transferencia") from the live Bull Bitcoin ' +
    'order summary: recipient, amounts, rate, dates, and Bull Bitcoin order ' +
    'id / number / statuses (plus any payout reference it returns) for ' +
    'verification. The footer states it is not issued by Bull Bitcoin. 404 ' +
    'for other providers (Wapu swaps carry `receiptUrl`); 409 until the ' +
    'transfer completes.',
  operationId: 'wallet.swaps.receipt',
  security: protectedSecurity,
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      variant: z.enum(['full', 'share']).optional().openapi({
        description:
          '`full` (default) includes sats, rate and the Lightning payment; `share` is a plain ARS bank-transfer receipt to send the recipient.'
      })
    })
  },
  responses: {
    200: {
      description: 'The receipt PDF (`attachment`).',
      content: {
        'application/pdf': { schema: z.string().openapi({ format: 'binary' }) }
      }
    },
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/wallet/alias/{query}',
  tags: [WALLET_TAG],
  summary: 'Resolve an Argentine bank alias or CBU/CVU to its owner.',
  description:
    'Proxies the Gorilla API alias integration. 404 when the integration is ' +
    'off or the account does not exist.',
  operationId: 'wallet.alias.lookup',
  security: protectedSecurity,
  request: { params: z.object({ query: z.string() }) },
  responses: {
    200: inlineJsonResponse(
      'The bank account.',
      z.object({
        cvu: z.string(),
        alias: z.string().nullable(),
        bank: z.string(),
        icon: z.string().nullable(),
        owners: z.array(
          z.object({
            type: z.enum(['F', 'J']),
            cuit: z.string(),
            name: z.string()
          })
        )
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})

registry.registerPath({
  method: 'post',
  path: '/api/internal/swaps/reconcile',
  tags: [WALLET_TAG],
  summary: 'Request a cash-out swap status pass (listener cron).',
  description:
    'Internal listener-only endpoint. Refreshes every in-flight swap from its provider (Wapu / Bull Bitcoin), persists the status and pushes `swaps:updated` over SSE. The listener signs an empty JSON body with HMAC-SHA256 over `<timestamp>.<body>` and supplies x-lawallet-timestamp plus x-lawallet-signature. The body is ignored. The response is immediate (`pending` says whether any swap is still followed, so the listener can back off); the pass runs after the response. Returns 404 when no listener is configured.',
  operationId: 'wallet.internal.swapsReconcile',
  security: [{ [LISTENER_HMAC]: [] }],
  responses: {
    200: inlineJsonResponse(
      'Reconcile pass accepted.',
      z.object({
        accepted: z.literal(true),
        pending: z.boolean(),
        nextPollAt: z.string().nullable()
      })
    ),
    401: responses.unauthenticated,
    404: responses.notFound,
    500: responses.internalError
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/wallet/convert/fixedfloat/{method}',
  tags: ['Swap'],
  summary: 'Sign a FixedFloat API call and pass it on.',
  description:
    'Signs the body with the community’s FixedFloat credentials, sends it to ' +
    '`https://ff.io/api/v2/{method}` and returns FixedFloat’s answer as it ' +
    'came, so a refusal is a `code` other than 0 in a 200. The order is not ' +
    'stored and the deposit goes from the user’s wallet to FixedFloat. 404 ' +
    'for any other method, or while the integration is off ' +
    '(`integration_fixedfloat` in `GET /api/settings`). 429 when the caller ' +
    'or the whole instance has used up its budget.',
  operationId: 'wallet.convert.fixedfloat',
  security: protectedSecurity,
  request: {
    params: z.object({
      method: z.enum(['price', 'create', 'order', 'emergency'])
    }),
    body: { content: jsonContent('FixedFloatCall') }
  },
  responses: {
    200: inlineJsonResponse(
      'FixedFloat’s own answer.',
      z.object({
        code: z.number().openapi({ description: '0 when it succeeded.' }),
        msg: z.string(),
        data: z.unknown()
      })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    413: responses.payloadTooLarge,
    429: responses.rateLimited,
    503: responses.serviceUnavailable
  }
})
