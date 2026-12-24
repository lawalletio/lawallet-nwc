import { z } from 'zod'
import {
  commonErrorResponses,
  inlineJsonResponse,
  noContent,
  protectedSecurity,
  publicErrorResponses,
  publicSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { errorResponse, responses } from '../responses'
import { schemas } from '../schemas'

const TAG = 'Cards'

const cardSchema = z
  .object({
    id: z.string(),
    designId: z.string().nullable().optional(),
    paired: z.boolean(),
    used: z.boolean(),
    blocked: z
      .boolean()
      .optional()
      .openapi({
        description:
          'True once the card’s reset (wipe) keys were exported — ' +
          'decommissioned and pending delete; can no longer be re-used.'
      }),
    kind: z
      .enum(['SIMPLE', 'MASTER'])
      .optional()
      .openapi({
        description:
          'MASTER designates the holder’s account-recovery card. At most ' +
          'one per holder.'
      }),
    masterCardId: z
      .string()
      .nullable()
      .optional()
      .openapi({
        description:
          'Id of the holder’s current MASTER card — this card’s own id when ' +
          'it holds the designation, a sibling’s when another does, null ' +
          'when the holder has none or the card is unpaired.'
      }),
    otc: z.string().optional().openapi({
      description:
        'Activation code. Present only for callers with `cards:write`.'
    }),
    createdAt: z.string().datetime()
  })
  .openapi({
    description: 'Card resource as returned by /api/cards endpoints.'
  })

// One row of GET /api/cards, as its route builds it. Optional fields are left
// out of the row (not sent as null) when the card has no value for them.
const cardListRowSchema = z
  .object({
    id: z.string(),
    design: z.object({
      id: z.string(),
      imageUrl: z.string(),
      description: z.string(),
      createdAt: z.string().datetime()
    }),
    ntag424: z
      .object({
        cid: z.string(),
        ctr: z.number().int(),
        createdAt: z.string().datetime()
      })
      .optional()
      .openapi({ description: 'Chip UID and tap counter; never the keys.' }),
    createdAt: z.string().datetime(),
    title: z.string().optional(),
    lastUsedAt: z.string().datetime().optional(),
    pubkey: z
      .string()
      .optional()
      .openapi({ description: 'Owner pubkey; absent on an unpaired card.' }),
    username: z.string().optional().openapi({
      description: 'Owner’s primary lightning address, when they have one.'
    }),
    otc: z.string().optional().openapi({
      description:
        'Activation code. Present only for callers with `cards:write`.'
    }),
    remoteWalletId: z.string().nullable().openapi({
      description: 'Wallet the card spends from; null when unbound.'
    }),
    kind: z.enum(['SIMPLE', 'MASTER']).openapi({
      description:
        'MASTER designates the holder’s account-recovery card. At most ' +
        'one per holder.'
    }),
    masterCardId: z
      .string()
      .nullable()
      .openapi({
        description:
          'Id of the holder’s current MASTER card — this card’s own id when ' +
          'it holds the designation, a sibling’s when another does, null ' +
          'when the holder has none or the card is unpaired.'
      }),
    blocked: z.boolean().openapi({
      description:
        'True once the card’s reset (wipe) keys were exported — ' +
        'decommissioned and pending delete; can no longer be re-used.'
    }),
    disabled: z.boolean().openapi({
      description: 'True while the owner has paused tap-to-pay.'
    })
  })
  .openapi({ description: 'Card as listed by GET /api/cards.' })

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/cards',
  tags: [TAG],
  summary: 'List cards.',
  operationId: 'cards.list',
  description:
    'Without `limit` the whole list is returned as an array. With `limit` the ' +
    'response is one page, `{ items, nextCursor }`: pass `nextCursor` back as ' +
    '`cursor` for the next page; `null` means there is none. The cursor is ' +
    'opaque and holds a position in the order (newest first), not a row: the ' +
    'next page is right whether or not the last row still exists or still ' +
    'matches the filters. A `cursor` without `limit`, or one this list did ' +
    'not issue, is a 400. It is not signed and grants nothing: the same ' +
    'permission check and filters apply whatever it holds. Cards are never ' +
    'reordered, so a walk neither repeats nor skips a card that exists and ' +
    'matches throughout it; a card created during it is not shown. `q` ' +
    'searches the card id, the owner pubkey and the owner’s primary ' +
    'lightning address, case-insensitively and literally (`%` and `_` are ' +
    'not wildcards). `paired`, `used` and `designId` filter either shape.',
  security: protectedSecurity,
  request: { query: schemas.CardListQuery },
  responses: {
    200: inlineJsonResponse(
      'Cards: an array, or one page when `limit` is sent.',
      z.union([
        z.array(cardListRowSchema),
        z.object({
          items: z.array(cardListRowSchema),
          nextCursor: z.string().nullable()
        })
      ])
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'post',
  path: '/api/cards',
  tags: [TAG],
  summary: 'Create a card.',
  description:
    'Provisions a card and its NTAG424 key material. The request `id` is the card ' +
    'UID (4- or 7-byte hex, colons optional); it is normalized to uppercase hex and ' +
    'stored as the NTAG424 primary key, so a UID can back at most one card. Submitting ' +
    'a UID that already exists returns **409 Conflict** (`error.code` = `CONFLICT`) ' +
    'rather than a 500 — the same is true for a `MASTER`/`SIMPLE` card on a re-used UID.',
  operationId: 'cards.create',
  security: protectedSecurity,
  request: {
    body: {
      content: { 'application/json': { schema: schemas.CardCreateRequest } }
    }
  },
  responses: {
    201: inlineJsonResponse('Card created.', cardSchema),
    ...commonErrorResponses,
    409: errorResponse(
      'A card with the supplied UID already exists. The error envelope carries ' +
        '`error.code` = `CONFLICT` and `error.message` = ' +
        '`A card with UID <uid> already exists`.'
    )
  }
})

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/cards/counts',
  tags: [TAG],
  summary: 'Count cards by status.',
  operationId: 'cards.counts',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Card counts.',
      z.object({
        total: z.number().int().nonnegative(),
        paired: z.number().int().nonnegative(),
        used: z.number().int().nonnegative(),
        blocked: z.number().int().nonnegative()
      })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/cards/{id}',
  tags: [TAG],
  summary: 'Get a card by ID.',
  operationId: 'cards.get',
  security: protectedSecurity,
  request: { params: schemas.IdParam },
  responses: {
    200: inlineJsonResponse('Card detail.', cardSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'patch',
  path: '/api/cards/{id}',
  tags: [TAG],
  summary: 'Update a card.',
  description:
    'Rebinds the card’s spending wallet and/or changes its kind. Setting ' +
    '`kind` to MASTER designates the card as its holder’s account-recovery ' +
    'card and demotes whichever of their cards previously held that ' +
    'designation; the card must be paired (400 otherwise) and not blocked ' +
    '(409 otherwise). Cardholders rebind their own card’s wallet and set ' +
    'their own master card via PATCH /api/wallet/cards/{id}.',
  operationId: 'cards.update',
  security: protectedSecurity,
  request: {
    params: schemas.IdParam,
    body: {
      content: { 'application/json': { schema: schemas.CardUpdateRequest } }
    }
  },
  responses: {
    200: inlineJsonResponse('Updated card.', cardSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'delete',
  path: '/api/cards/{id}',
  tags: [TAG],
  summary: 'Delete a card.',
  operationId: 'cards.delete',
  security: protectedSecurity,
  request: { params: schemas.IdParam },
  responses: {
    204: noContent('Card deleted.'),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

const cardTransactionSchema = z.object({
  id: z.string(),
  createdAt: z.string().datetime(),
  amountSats: z.number().openapi({
    description: 'Invoice amount; fractional for sub-sat amounts.'
  }),
  status: z.enum(['success', 'failed']).openapi({
    description:
      'Compatibility summary: `success` only when `paymentStatus` is ' +
      'SUCCEEDED, so PENDING and UNKNOWN attempts also read `failed`.'
  }),
  error: z.string().nullable().openapi({
    description: 'Error code recorded for the attempt.'
  }),
  walletType: z.enum(['NWC', 'LND', 'CLN', 'BTCPAY']).nullable().openapi({
    description:
      'Type of the wallet that paid; null when that wallet no longer exists.'
  }),
  bolt11: z.string().openapi({ description: 'The invoice the card paid.' }),
  description: z.string().nullable().openapi({
    description: 'Description decoded from `bolt11`.'
  }),
  paymentHash: z.string(),
  paymentStatus: z.enum(['PENDING', 'SUCCEEDED', 'REJECTED', 'UNKNOWN']),
  transport: z.enum(['DIRECT', 'LISTENER']).openapi({
    description: 'Whether web paid directly or delegated to the NWC listener.'
  })
})

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/cards/{id}/transactions',
  tags: [TAG],
  summary: 'List the spends made by tapping a card.',
  description:
    'Returns the card’s 100 most recent payment attempts (LNURL-withdraw ' +
    'spends), newest first, including unresolved ones.',
  operationId: 'cards.transactions.list',
  security: protectedSecurity,
  request: { params: schemas.IdParam },
  responses: {
    200: inlineJsonResponse(
      'Card spends, newest first.',
      z.object({ items: z.array(cardTransactionSchema) })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

const cardSecretsResponse = inlineJsonResponse(
  'NTAG424 secrets and write payload for NFC programming.',
  z
    .object({
      id: z.string(),
      keys: z.object({
        k0: z.string(),
        k1: z.string(),
        k2: z.string(),
        k3: z.string(),
        k4: z.string()
      }),
      endpoint: z.string().url()
    })
    .openapi({
      description: 'Card programming payload returned to the writer device.'
    })
)

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/write',
  tags: [TAG],
  summary: 'Get NTAG424 write payload for an admin programming device.',
  description:
    'Returns the card keys so a programming device can write them. **Requires a ' +
    'single-use `token`** minted by `POST /api/cards/{id}/write-token`: the token ' +
    'is valid only while the card is still fresh (never tapped) and is consumed by ' +
    'this request, so the URL cannot be replayed to re-extract the keys. Requests ' +
    'without a valid/unexpired token, or for a card that has already been tapped, ' +
    'return **403**. **Side effect:** exporting the keys unpairs the card from any ' +
    'user (holder, lightning address, and bound wallet are cleared).',
  operationId: 'cards.write',
  security: publicSecurity,
  request: {
    params: schemas.IdParam,
    query: z
      .object({
        token: z.string().openapi({
          description: 'Single-use programming token from /write-token.'
        })
      })
      .openapi('CardWriteQuery')
  },
  responses: {
    200: cardSecretsResponse,
    ...publicErrorResponses,
    403: errorResponse(
      'Missing, invalid, expired, or already-consumed programming token, or the ' +
        'card has already been tapped.'
    ),
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'post',
  path: '/api/cards/{id}/write-token',
  tags: [TAG],
  summary: 'Mint a single-use BoltCard programming URL.',
  description:
    'Mints a fresh, replay-protected `GET /api/cards/{id}/write?token=…` URL for the ' +
    'admin BoltCard QR. Allowed only while the card is still fresh (never tapped); a ' +
    'card already in use returns **409** and cannot be re-programmed. Each call ' +
    'replaces any outstanding token, so re-opening the modal invalidates the previous ' +
    'QR. Gated to `CARDS_WRITE`. With `?purpose=wipe` it mints the token for ' +
    '`GET /api/cards/{id}/wipe?token=…` instead (the reset QR), which is allowed for ' +
    'any card with NTAG424 data — tapped or blocked included.',
  operationId: 'cards.writeToken',
  security: protectedSecurity,
  request: {
    params: schemas.IdParam,
    query: z
      .object({
        purpose: z.enum(['write', 'wipe']).optional().openapi({
          description:
            'Which key-export endpoint the token is for. Defaults to `write`.'
        })
      })
      .openapi('CardWriteTokenQuery')
  },
  responses: {
    200: inlineJsonResponse(
      'Tokenized programming URL.',
      z
        .object({
          token: z.string(),
          url: z.string().url(),
          expiresAt: z.string().datetime()
        })
        .openapi({
          description:
            'Single-use /write URL + its expiry. `token` is also returned raw so ' +
            'a client on a different host than the public domain can build its ' +
            'own `<base>/api/cards/{id}/write?token=…` URL.'
        })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    409: errorResponse(
      'The card has already been tapped and can no longer be programmed.'
    )
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'options',
  path: '/api/cards/{id}/write',
  tags: [TAG],
  summary: 'CORS preflight for /api/cards/{id}/write.',
  operationId: 'cards.write.options',
  security: publicSecurity,
  request: { params: schemas.IdParam },
  responses: { 204: noContent('Preflight OK.') }
})

const cardWipeResponse = inlineJsonResponse(
  'NTAG424 reset payload for NFC programming.',
  z
    .object({
      action: z.literal('wipe'),
      k0: z.string(),
      k1: z.string(),
      k2: z.string(),
      k3: z.string(),
      k4: z.string(),
      uid: z.string(),
      version: z.literal(1)
    })
    .openapi({
      description:
        'BoltCard wipe payload: the current keys + UID a programming device uses to reset the card to factory defaults.'
    })
)

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/wipe',
  tags: [TAG],
  summary: 'Get NTAG424 reset payload for an admin programming device.',
  description:
    'Returns the card keys so a programming device can reset the NTAG424 to factory ' +
    'defaults. **Requires a single-use `token`** minted by ' +
    '`POST /api/cards/{id}/write-token?purpose=wipe` (consumed by this request), or ' +
    'a `CARDS_WRITE` credential in `Authorization` — the card id alone is not a ' +
    'secret (it is in the `lnurlw://` URL on the chip). **Side effect:** exporting ' +
    'the keys unpairs the card from any user (holder, lightning address, and bound ' +
    'wallet are cleared) and blocks it.',
  operationId: 'cards.wipe',
  security: publicSecurity,
  request: {
    params: schemas.IdParam,
    query: z
      .object({
        token: z
          .string()
          .optional()
          .openapi({
            description:
              'Single-use reset token from /write-token?purpose=wipe. Omit only ' +
              'when authenticating with a `CARDS_WRITE` credential.'
          })
      })
      .openapi('CardWipeQuery')
  },
  responses: {
    200: cardWipeResponse,
    ...publicErrorResponses,
    401: responses.unauthenticated,
    403: errorResponse(
      'Missing, invalid, expired, or already-consumed reset token.'
    ),
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'options',
  path: '/api/cards/{id}/wipe',
  tags: [TAG],
  summary: 'CORS preflight for /api/cards/{id}/wipe.',
  operationId: 'cards.wipe.options',
  security: publicSecurity,
  request: { params: schemas.IdParam },
  responses: { 204: noContent('Preflight OK.') }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'post',
  path: '/api/cards/{id}/emulate-tap',
  tags: [TAG],
  summary: 'Sign a simulated NTAG424 tap (admin card emulator).',
  description:
    'Server-side SUN signing for the admin card emulator. Returns the public `p`/`c` ' +
    'params for the card’s next counter so a tap can be replayed through the scan flow ' +
    '— the NTAG424 keys never leave the server. Does not export keys, so it does not ' +
    'unpair the card. `CARDS_WRITE` alone is not enough: the caller must be an ADMIN ' +
    'session, or the one person who is both the card’s holder and the owner of its ' +
    'bound wallet. Anything else returns **403**, including a card nobody owns yet ' +
    '(its tap would stay valid after someone claims it) and any device token.',
  operationId: 'cards.emulateTap',
  security: protectedSecurity,
  request: { params: schemas.IdParam },
  responses: {
    200: inlineJsonResponse(
      'Signed tap params.',
      z
        .object({
          p: z.string(),
          c: z.string(),
          ctr: z.number().int(),
          url: z.string().openapi({
            description:
              'The exact `lnurlw://…/scan?p=…&c=…` URL a physical card emits for this tap.'
          })
        })
        .openapi({ description: 'Public SUN params (no keys).' })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

// Public card status, returned by /scan when `x-request-action: info` is set
// (instead of the LNURL withdraw request). Non-sensitive only.
const cardInfoSchema = z
  .object({
    id: z.string(),
    title: z.string().nullable(),
    kind: z.enum(['SIMPLE', 'MASTER']),
    paired: z.boolean(),
    used: z.boolean(),
    blocked: z.boolean(),
    design: z
      .object({
        description: z.string().nullable(),
        imageUrl: z.string().nullable()
      })
      .nullable(),
    user: z
      .object({ pubkey: z.string(), username: z.string().nullable() })
      .nullable(),
    lastUsedAt: z.string().nullable()
  })
  .openapi({
    description: 'Non-sensitive card status (no keys/OTC/SUN params).'
  })

const lnurlScanSchema = z
  .object({
    callback: z.string().url(),
    k1: z.string(),
    maxWithdrawable: z.number().int(),
    minWithdrawable: z.number().int(),
    defaultDescription: z.string(),
    tag: z.literal('withdrawRequest'),
    payLink: z
      .string()
      .optional()
      .openapi({
        description:
          'LUD-19 raw LUD-17 LNURL-pay URL (`lnurlp://…`, not bech32) for topping up ' +
          'the card’s RemoteWallet. Omitted when the card is unpaired, blocked, disabled, ' +
          'or has no receivable wallet. See https://github.com/lnurl/luds/blob/luds/19.md ' +
          'and the BoltCard SPEC optional LUD-19 extension.'
      })
  })
  .passthrough()

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/scan',
  tags: [TAG],
  summary:
    'Resolve a scanned card and return the LNURL-withdraw flow entry point.',
  description:
    'The first LNURL request on tap (LUD-03). A spendable card advertises a fixed ' +
    '`maxWithdrawable` of 10,000,000 sats (in millisatoshis) without reading the wallet; ' +
    'the wallet refuses what it cannot pay at the callback. An unspendable card advertises 0–0. ' +
    'A receivable card also includes LUD-19 ' +
    '`payLink`, a raw LUD-17 `lnurlp://` URL (not bech32) whose payRequest mints an invoice ' +
    'on the card’s RemoteWallet — BoltCard SPEC’s optional pay-link extension ' +
    '(https://github.com/boltcard/boltcard/blob/main/docs/SPEC.md, ' +
    'https://github.com/lnurl/luds/blob/luds/19.md). ' +
    'Send the request header `x-request-action: info` ' +
    'to get the card’s public status JSON (design, image, owner, paired/used) instead ' +
    'of the LNURL withdraw request — so a client can show the card identity without ' +
    'running the withdraw flow. Non-sensitive only (never keys/OTC/SUN params).',
  operationId: 'cards.scan',
  security: publicSecurity,
  request: { params: schemas.IdParam, query: schemas.ScanCardQuery },
  responses: {
    200: inlineJsonResponse(
      'LNURL withdraw request, or the card status JSON when `x-request-action: info`.',
      z.union([lnurlScanSchema, cardInfoSchema])
    ),
    ...publicErrorResponses
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'options',
  path: '/api/cards/{id}/scan',
  tags: [TAG],
  summary: 'CORS preflight for /api/cards/{id}/scan.',
  operationId: 'cards.scan.options',
  security: publicSecurity,
  request: { params: schemas.IdParam },
  responses: { 204: noContent('Preflight OK.') }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/scan/cb',
  tags: [TAG],
  summary: 'LNURL-withdraw callback for a scanned card.',
  description:
    'Publishes the payment, then reads the wallet balance alongside it. When the balance exceeds the invoice the response is `OK` right away and the payment settles in the background (LUD-03 async); otherwise it waits for the payment result. ' +
    '`balance` (msats) is a non-LNURL extension, included only when the card owner shares it.',
  operationId: 'cards.scan.callback',
  security: publicSecurity,
  request: { params: schemas.IdParam, query: schemas.CardScanCallbackQuery },
  responses: {
    200: inlineJsonResponse(
      'LUD-03 callback response.',
      z.union([
        z.object({
          status: z.literal('OK'),
          balance: z.number().int().optional()
        }),
        z.object({
          status: z.literal('ERROR'),
          reason: z.string(),
          balance: z.number().int().optional()
        })
      ])
    ),
    ...publicErrorResponses
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/lnurlp',
  tags: [TAG],
  summary: 'LUD-19 pay link: LUD-06 payRequest for a card top-up.',
  description:
    'Target of the raw LUD-17 `payLink` advertised on `GET /api/cards/{id}/scan`. ' +
    'Returns a LUD-06 payRequest whose callback mints a BOLT11 invoice on the card’s ' +
    'RemoteWallet (NWC `make_invoice`). This is not the owner’s Lightning Address. ' +
    'Unpaired, blocked, disabled, or non-receivable cards return `{ status: "ERROR", reason }`. ' +
    'Specs: LUD-06, LUD-17, LUD-19, BoltCard SPEC optional LUD-19.',
  operationId: 'cards.lnurlp',
  security: publicSecurity,
  request: { params: schemas.IdParam },
  responses: {
    200: inlineJsonResponse(
      'LUD-06 payRequest, or an LNURL ERROR when the card cannot receive.',
      z.union([
        z.object({
          tag: z.literal('payRequest'),
          callback: z.string().url(),
          minSendable: z.number().int(),
          maxSendable: z.number().int(),
          metadata: z.string()
        }),
        z.object({ status: z.literal('ERROR'), reason: z.string() })
      ])
    ),
    ...publicErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/{id}/lnurlp/cb',
  tags: [TAG],
  summary: 'LUD-06 callback that mints a card top-up invoice.',
  description:
    'Creates a BOLT11 invoice on the card’s bound RemoteWallet (or the owner’s ' +
    'primary-address wallet when the card has no explicit binding) and stores it ' +
    'with purpose `CARD_TOPUP`. Paying the invoice credits that wallet. ' +
    'Amount is millisatoshis, within the payRequest min/max. An optional LUD-12 ' +
    '`comment` is appended to the invoice description.',
  operationId: 'cards.lnurlp.callback',
  security: publicSecurity,
  request: { params: schemas.IdParam, query: schemas.Lud16CallbackQuery },
  responses: {
    200: inlineJsonResponse(
      'BOLT11 invoice, or an LNURL ERROR when the card cannot receive or the amount is rejected.',
      z.union([
        z.object({ pr: z.string(), routes: z.array(z.unknown()) }),
        z.object({ status: z.literal('ERROR'), reason: z.string() })
      ])
    ),
    ...publicErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/cards/otc/{otc}',
  tags: [TAG],
  summary: 'Resolve an OTC (one-time code) to its provisional card.',
  operationId: 'cards.otc.get',
  security: publicSecurity,
  request: { params: schemas.OtcParam },
  responses: {
    200: inlineJsonResponse('OTC payload.', z.object({}).passthrough()),
    ...publicErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/cards/otc/{otc}/activate',
  tags: [TAG],
  summary: 'Activate a card by OTC.',
  description:
    'Pairs the card to the caller and consumes the OTC (single-use). **409** when ' +
    'the card is blocked, already belongs to another user, or another request ' +
    'consumed the code first. **404** when no card has that code, which includes a ' +
    'code consumed earlier; nothing is created for the caller in that case.',
  operationId: 'cards.otc.activate',
  security: protectedSecurity,
  request: { params: schemas.OtcParam },
  responses: {
    200: inlineJsonResponse(
      'Card activated.',
      z.object({ success: z.literal(true) }).passthrough()
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})
