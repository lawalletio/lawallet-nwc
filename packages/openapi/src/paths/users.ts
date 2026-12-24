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

const TAG = 'Users'

const userSchema = z
  .object({
    id: z.string(),
    pubkey: z.string(),
    role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER']),
    createdAt: z.string().datetime()
  })
  .passthrough()
  .openapi({ description: 'User record.' })

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/users',
  tags: [TAG],
  summary: 'List users.',
  operationId: 'users.list',
  description:
    'Without `limit` the whole list is returned as an array. With `limit` the ' +
    'response is one page, `{ items, nextCursor }`: pass `nextCursor` back as ' +
    '`cursor` for the next page; `null` means there is none. The cursor is ' +
    'opaque and holds a position in the order (newest first), not a row: the ' +
    'next page is right whether or not the last row still exists or still ' +
    'matches `q`. A `cursor` without `limit`, or one this list did not issue, ' +
    'is a 400. It is not signed and grants nothing: the same permission ' +
    'check and filters apply whatever it holds. Users are never reordered, ' +
    'so a walk neither repeats nor skips one; a user created during it is ' +
    'not shown. `q` searches the pubkey and the primary lightning address, ' +
    'case-insensitively and literally (`%` and `_` are not wildcards).',
  security: protectedSecurity,
  request: { query: schemas.ListPageQuery },
  responses: {
    200: inlineJsonResponse(
      'Users: an array, or one page when `limit` is sent.',
      z.union([
        z.array(userSchema),
        z.object({
          items: z.array(userSchema),
          nextCursor: z.string().nullable()
        })
      ])
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/users/counts',
  tags: [TAG],
  summary: 'Count users.',
  operationId: 'users.counts',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'User counts.',
      z.object({
        total: z.number().int().nonnegative(),
        admins: z.number().int().nonnegative(),
        withAddress: z.number().int().nonnegative(),
        withNwc: z.number().int().nonnegative()
      })
    ),
    ...commonErrorResponses
  }
})

const currentUserSchema = userSchema.extend({
  currencyPrefs: schemas.CurrencyPrefs.nullable(),
  cardRecoveryEnabled: z.boolean(),
  cardBalanceShared: z.boolean(),
  accountTransfer: z
    .object({
      id: z.string(),
      transferredAt: z.string().datetime(),
      cardTitle: z.string().nullable(),
      lightningAddresses: z.array(z.string()),
      cards: z.number().int(),
      remoteWallets: z.number().int()
    })
    .nullable()
    .openapi({
      description:
        'Set when a card recovery moved this account’s resources to another account and the owner has not dismissed the notice yet.'
    })
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/users/me',
  tags: [TAG],
  summary: 'Load or create the current user.',
  operationId: 'users.me',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse('Current user.', currentUserSchema),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/users/me/currency-prefs',
  tags: [TAG],
  summary: 'Save the current user’s display currency preferences.',
  operationId: 'users.me.currencyPrefs.set',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': {
          schema: schemas.UserCurrencyPrefsUpdateRequest
        }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Currency preferences saved.',
      z.object({
        currencyPrefs: schemas.CurrencyPrefs
      })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/users/me/card-recovery',
  tags: [TAG],
  summary: 'Allow or forbid recovering this account with one of its cards.',
  description:
    'Turning it off also revokes any outstanding RECOVER QR for the caller’s cards.',
  operationId: 'users.me.cardRecovery.set',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.CardRecoverySettingRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Card recovery setting saved.',
      z.object({ cardRecoveryEnabled: z.boolean() })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/users/me/card-balance-sharing',
  tags: [TAG],
  summary: 'Share or hide this account’s balance on card taps.',
  description:
    'When on, a card tap’s LNURL-withdraw callback includes the paying wallet’s balance (msats) so the point of sale can show it.',
  operationId: 'users.me.cardBalanceSharing.set',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.CardBalanceSharingSettingRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Card balance sharing setting saved.',
      z.object({ cardBalanceShared: z.boolean() })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/users/me/account-transfer/dismiss',
  tags: [TAG],
  summary: 'Dismiss the “your account was transferred” notice.',
  operationId: 'users.me.accountTransfer.dismiss',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Notice dismissed.',
      z.object({ dismissed: z.number().int() })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/users/{userId}',
  tags: [TAG],
  summary: 'Get a user by ID.',
  operationId: 'users.get',
  security: protectedSecurity,
  request: { params: schemas.UserIdParam },
  responses: {
    200: inlineJsonResponse('User.', userSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/users/{userId}/cards',
  tags: [TAG],
  summary: 'List cards owned by a user (self only).',
  operationId: 'users.cards.list',
  security: protectedSecurity,
  request: { params: schemas.UserIdParam },
  responses: {
    200: inlineJsonResponse(
      'User cards.',
      z.object({ data: z.array(z.object({}).passthrough()) })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/users/{userId}/role',
  tags: [TAG],
  summary: 'Get a user’s role (self, or with `users:read`).',
  operationId: 'users.role.get',
  security: protectedSecurity,
  request: { params: schemas.UserIdParam },
  responses: {
    200: inlineJsonResponse(
      'The user’s role.',
      z.object({ userId: z.string(), role: userSchema.shape.role })
    ),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'put',
  path: '/api/users/{userId}/role',
  tags: [TAG],
  summary: 'Update a user’s role.',
  operationId: 'users.role.set',
  security: protectedSecurity,
  request: {
    params: schemas.UserIdParam,
    body: {
      content: { 'application/json': { schema: schemas.UserRoleUpdateRequest } }
    }
  },
  responses: {
    200: inlineJsonResponse('Role updated.', userSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/users/{userId}/relays',
  tags: [TAG],
  summary: 'Set the user’s preferred Nostr relays (self only).',
  operationId: 'users.relays.set',
  security: protectedSecurity,
  request: {
    params: schemas.UserIdParam,
    body: {
      content: {
        'application/json': {
          schema: z.object({
            relays: z
              .array(z.string().openapi({ example: 'wss://lacrypta.ar' }))
              .max(20)
          })
        }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Relays updated.',
      z.object({ userId: z.string(), relays: z.array(z.string()) })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'put',
  path: '/api/users/{userId}/lightning-address',
  tags: [TAG],
  summary: 'Assign or replace a user’s lightning address (self only).',
  operationId: 'users.lightningAddress.set',
  security: protectedSecurity,
  request: {
    params: schemas.UserIdParam,
    body: {
      content: {
        'application/json': { schema: schemas.LightningAddressUpdateRequest }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Address assigned.',
      z.object({ username: z.string() })
    ),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})
