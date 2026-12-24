import { z } from 'zod'
import {
  commonErrorResponses,
  inlineJsonResponse,
  protectedSecurity,
  publicErrorResponses,
  publicSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { responses } from '../responses'
import { schemas } from '../schemas'
import { NIP98 } from '../security'

const TAG = 'Lightning Addresses'

const addressSchema = z
  .object({
    username: z.string(),
    pubkey: z.string().nullable().optional(),
    domain: z.string().optional()
  })
  .passthrough()
  .openapi({ description: 'Lightning address record.' })

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/lightning-addresses',
  tags: [TAG],
  summary: 'List lightning addresses.',
  operationId: 'lightningAddresses.list',
  description:
    'Without `limit` the whole list is returned as an array. With `limit` the ' +
    'response is one page, `{ items, nextCursor }`: pass `nextCursor` back as ' +
    '`cursor` for the next page; `null` means there is none. The cursor is ' +
    'opaque and holds a position in the order (primary addresses first, then ' +
    'the newest), not a row: the next page is right whether or not the last ' +
    'row still exists or still matches `q`. A `cursor` without `limit`, or ' +
    'one this list did not issue, is a 400. An address whose primary flag ' +
    'changes between two requests moves in the order and can itself be ' +
    'missed or shown twice; no other address is affected. `q` searches the ' +
    'username and the owner pubkey, case-insensitively and literally (`%` ' +
    'and `_` are not wildcards). Two pasted forms are also accepted: ' +
    '`name@domain` searches the username by `name`, whatever the domain, ' +
    'and a complete `npub1…` searches the pubkey by the hex it encodes.',
  security: protectedSecurity,
  request: { query: schemas.ListPageQuery },
  responses: {
    200: inlineJsonResponse(
      'Addresses: an array, or one page when `limit` is sent.',
      z.union([
        z.array(addressSchema),
        z.object({
          items: z.array(addressSchema),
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
  path: '/api/lightning-addresses',
  tags: [TAG],
  summary: 'Provision an address for another pubkey.',
  description:
    'Operator provisioning: creates a lightning address owned by the supplied pubkey, materialising that account when the instance has never seen it. Requires the `addresses:write` permission (ADMIN or OPERATOR). Unlike POST /api/wallet/addresses this bypasses the self-service registration policy — it is the path for instances that keep "User Registration" switched off and hand out reserved addresses out-of-band.',
  operationId: 'lightningAddresses.provision',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': {
          schema: schemas.LightningAddressProvisionRequest
        }
      }
    }
  },
  responses: {
    201: inlineJsonResponse('Address provisioned.', addressSchema),
    409: responses.conflict,
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/lightning-addresses/check',
  tags: [TAG],
  summary: 'Check whether a username is available.',
  operationId: 'lightningAddresses.check',
  security: publicSecurity,
  request: {
    query: z.object({
      username: z
        .string()
        .min(1)
        .max(16)
        .openapi({ description: 'Username candidate to check.' })
    })
  },
  responses: {
    200: inlineJsonResponse(
      'Availability result.',
      z.object({ available: z.boolean() })
    ),
    ...publicErrorResponses
  }
})

registry.registerPath({
  ...withRole('VIEWER'),
  method: 'get',
  path: '/api/lightning-addresses/counts',
  tags: [TAG],
  summary: 'Lightning address counts.',
  operationId: 'lightningAddresses.counts',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Counts.',
      z.object({
        total: z.number().int().nonnegative(),
        active: z.number().int().nonnegative()
      })
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'post',
  path: '/api/lightning-addresses/verify-protocols',
  tags: [TAG],
  summary: 'Re-verify one address’s protocols.',
  description:
    'Admin maintenance: re-resolve the protocols a lightning address currently speaks. Alias targets are probed over the network and the result is persisted, which repairs addresses created before LUD-16 verification existed. Requires ADMIN.',
  operationId: 'lightningAddresses.verifyProtocols',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': {
          schema: schemas.VerifyAddressProtocolsRequest
        }
      }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Verification result.',
      z
        .object({
          username: z.string(),
          mode: z.string(),
          redirect: z.string().nullable(),
          probed: z.boolean(),
          persisted: z.boolean(),
          error: z.string().nullable(),
          previous: z.object({
            protocols: z.record(z.string(), z.boolean().nullable()),
            source: z.enum(['proxy', 'wallet', 'alias', 'unavailable']),
            reason: z.string().nullable(),
            provider: z.string().nullable()
          }),
          protocols: z.object({
            protocols: z.record(z.string(), z.boolean().nullable()),
            source: z.enum(['proxy', 'wallet', 'alias', 'unavailable']),
            reason: z.string().nullable(),
            provider: z.string().nullable()
          })
        })
        .passthrough()
    ),
    404: responses.notFound,
    ...commonErrorResponses
  }
})

registry.registerPath({
  // Not public: the handler calls `validateAdminAuth` (NIP-98 only, ADMIN),
  // so it accepts no Bearer JWT.
  ...withRole('ADMIN'),
  method: 'get',
  path: '/api/lightning-addresses/relays',
  tags: [TAG],
  summary: 'List relays advertised for the platform.',
  operationId: 'lightningAddresses.relays',
  security: [{ [NIP98]: [] }],
  responses: {
    200: inlineJsonResponse('Relay list.', z.array(z.string())),
    ...commonErrorResponses
  }
})
