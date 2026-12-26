import { z } from 'zod'
import { pageQuerySchema, withdrawLinkStatusSchema } from '@lawallet-nwc/shared'
import {
  commonErrorResponses,
  inlineJsonResponse,
  jsonContent,
  protectedSecurity,
  publicErrorResponses,
  publicSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { responses } from '../responses'

const TAG = 'Withdraw links'

const ownerLinkSchema = z
  .object({
    id: z.string(),
    walletId: z.string(),
    amountSats: z.number().int(),
    description: z.string().nullable(),
    status: withdrawLinkStatusSchema,
    expiresAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    claimedAt: z.string().datetime().nullable(),
    paidAt: z.string().datetime().nullable(),
    revokedAt: z.string().datetime().nullable(),
    paymentHash: z.string().nullable(),
    feesPaidSats: z.number().int().nullable(),
    lastError: z.string().nullable()
  })
  .openapi({
    description:
      'A withdraw link as its owner sees it. `EXPIRED` is derived from ' +
      '`expiresAt`; `PENDING` means a claim won and its payment is in flight ' +
      'or its outcome is not yet known.'
  })

const linkUrlsSchema = z.object({
  landingUrl: z.string().url(),
  lnurl: z.string(),
  shareUrl: z.string().url()
})

const detailSchema = ownerLinkSchema.merge(linkUrlsSchema).openapi({
  description:
    'A withdraw link with its bearer URLs. **Whoever holds these URLs can ' +
    'claim the sats** — only ever returned to the owner.'
})

const publicLinkSchema = z.object({
  amountSats: z.number().int(),
  description: z.string().nullable(),
  status: withdrawLinkStatusSchema,
  expiresAt: z.string().datetime(),
  serverNow: z.string().datetime(),
  lnurl: z.string()
})

const tokenParams = z.object({ token: z.string() })
const idParams = z.object({ id: z.string() })

const ludResponse = z.union([
  z.object({
    tag: z.literal('withdrawRequest'),
    callback: z.string().url(),
    k1: z.string(),
    minWithdrawable: z.number().int(),
    maxWithdrawable: z.number().int(),
    defaultDescription: z.string()
  }),
  z.object({ status: z.literal('ERROR'), reason: z.string() })
])

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/withdraw-links',
  tags: [TAG],
  summary: 'List the caller’s withdraw links.',
  description:
    'Without `limit` the newest 500 links are returned as an array. With `limit` the response is one page, ' +
    '`{ items, nextCursor }`: pass `nextCursor` back as `cursor` for the ' +
    'next page; `null` means there is none. The cursor is opaque and holds a ' +
    'position in the order (newest first), not a row: the next page is right ' +
    'whether or not the last link still exists. It only ever positions inside ' +
    'the caller’s own links. A `cursor` without `limit`, or one this list did ' +
    'not issue, is a 400. ' +
    'It is not signed and grants nothing: the same owner filter applies ' +
    'whatever it holds. ' +
    'Links are never reordered, so a walk neither repeats ' +
    'nor skips one; a link created during it is not shown. Up to five pending ' +
    'claims per request are reconciled, taken from the links returned.',
  operationId: 'withdrawLinks.list',
  security: protectedSecurity,
  request: { query: pageQuerySchema },
  responses: {
    200: inlineJsonResponse(
      'The caller’s links, newest first: an array, or one page when `limit` is sent.',
      z.union([
        z.array(ownerLinkSchema),
        z.object({
          items: z.array(ownerLinkSchema),
          nextCursor: z.string().nullable()
        })
      ])
    ),
    ...commonErrorResponses
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/withdraw-links',
  tags: [TAG],
  summary: 'Create a fixed-sats withdraw link.',
  description:
    'Binds an amount and expiry to one of the caller’s wallets and returns ' +
    'the shareable bearer URLs. Creates no payment and reserves no funds; the ' +
    'wallet’s balance and send permission are checked when someone claims.',
  operationId: 'withdrawLinks.create',
  security: protectedSecurity,
  request: { body: { content: jsonContent('CreateWithdrawLink') } },
  responses: {
    201: inlineJsonResponse('Link created.', detailSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/withdraw-links/{id}',
  tags: [TAG],
  summary: 'One of the caller’s withdraw links, with its share URLs.',
  operationId: 'withdrawLinks.get',
  security: protectedSecurity,
  request: { params: idParams },
  responses: {
    200: inlineJsonResponse('The link.', detailSchema),
    ...commonErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/withdraw-links/{id}/reclaim',
  tags: [TAG],
  summary: 'Reclaim (void) an unclaimed withdraw link.',
  description:
    'Only an idle link can be reclaimed. 409 while a claim is in progress — ' +
    'its payment may already be on the way — or once paid.',
  operationId: 'withdrawLinks.reclaim',
  security: protectedSecurity,
  request: { params: idParams },
  responses: {
    200: inlineJsonResponse('Link reclaimed.', ownerLinkSchema),
    ...commonErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/withdraw-links/claim/{token}',
  tags: [TAG],
  summary: 'Public preview of a withdraw link.',
  description:
    'Amount, note, expiry and live status for the claim landing. Reading it ' +
    'never claims or pays anything.',
  operationId: 'withdrawLinks.preview',
  security: publicSecurity,
  request: { params: tokenParams },
  responses: {
    200: inlineJsonResponse('The link.', publicLinkSchema),
    ...publicErrorResponses,
    404: responses.notFound
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'post',
  path: '/api/withdraw-links/claim/{token}',
  tags: [TAG],
  summary: 'Claim a withdraw link.',
  description:
    'Pays the link’s sats once. `wallet` needs a signed-in caller. ' +
    '`PENDING` means the payment is on its way: poll the preview.',
  operationId: 'withdrawLinks.claim',
  security: publicSecurity,
  request: {
    params: tokenParams,
    body: { content: jsonContent('ClaimWithdrawLink') }
  },
  responses: {
    200: inlineJsonResponse(
      'Claim accepted.',
      z.object({ status: z.enum(['PAID', 'PENDING']) })
    ),
    ...publicErrorResponses,
    404: responses.notFound,
    409: responses.conflict
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/withdraw-links/lnurl/{token}',
  tags: [TAG],
  summary: 'LUD-03 withdrawRequest for a withdraw link.',
  description:
    'Standard LNURL-withdraw metadata; `minWithdrawable = maxWithdrawable`.',
  operationId: 'withdrawLinks.lnurl',
  security: publicSecurity,
  request: { params: tokenParams },
  responses: {
    200: inlineJsonResponse('LUD-03 response.', ludResponse),
    ...publicErrorResponses
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'get',
  path: '/api/withdraw-links/lnurl/cb',
  tags: [TAG],
  summary: 'LUD-03 callback for a withdraw link.',
  description:
    '`k1` is the link token, `pr` the invoice. OK once the claim is accepted ' +
    '(settled or in flight). Retrying the same invoice never pays twice.',
  operationId: 'withdrawLinks.callback',
  security: publicSecurity,
  request: { query: z.object({ k1: z.string(), pr: z.string() }) },
  responses: {
    200: inlineJsonResponse(
      'LUD-03 callback response.',
      z.union([
        z.object({ status: z.literal('OK') }),
        z.object({ status: z.literal('ERROR'), reason: z.string() })
      ])
    ),
    ...publicErrorResponses
  }
})
