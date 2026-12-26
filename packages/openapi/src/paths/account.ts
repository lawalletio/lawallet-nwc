import { z } from 'zod'
import {
  accountEmailLinkRequestSchema,
  accountEmailLinkVerifyResponseSchema,
  emailLoginTokenSchema,
  hexPubkeySchema
} from '@lawallet-nwc/shared'
import {
  commonErrorResponses,
  inlineJsonResponse,
  jsonResponse,
  protectedSecurity,
  publicErrorResponses,
  publicSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { errorResponse, responses } from '../responses'
import { schemas } from '../schemas'

const TAG = 'Account'

const pubkeyParams = z.object({
  pubkey: hexPubkeySchema.openapi({
    description: 'The linked identity’s Nostr pubkey (64-char lowercase hex).'
  })
})

// ── Summary ────────────────────────────────────────────────────────────────

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/account',
  tags: [TAG],
  summary: 'Get the caller’s account summary.',
  description:
    'The caller’s own account: every linked Nostr identity (exactly one is ' +
    'primary and mirrors the account’s public pubkey), every passkey ' +
    'credential, and the managed-key custody state. Powers the Account ' +
    'Settings page.',
  operationId: 'account.get',
  security: protectedSecurity,
  responses: {
    200: jsonResponse(
      'The caller’s account summary.',
      'AccountSummaryResponse'
    ),
    ...commonErrorResponses,
    404: errorResponse('No account exists for the authenticated pubkey.')
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/account',
  tags: [TAG],
  summary: 'Permanently delete the caller’s account.',
  description:
    'Deletes the caller’s account and everything it owns in one ' +
    'transaction: linked Nostr identities, passkeys, the custodied key, ' +
    'lightning addresses (the usernames become claimable again), remote ' +
    'wallets with their forwarding and notification config, vouchers, and ' +
    'OAuth grants. Paired cards are unpaired and returned to inventory, not ' +
    'deleted. Invoices, activity logs and card bonus records are kept with ' +
    'the user reference cleared. The body is optional; send ' +
    '`{ "confirm": "DELETE" }` to confirm explicitly. Refused for the ' +
    'instance root and for the last admin, and with 409 while a wallet that ' +
    'was not removed holds sats or does not answer. Not reversible.',
  operationId: 'account.delete',
  security: protectedSecurity,
  request: {
    headers: z.object({
      'x-confirm-balance': z.string().optional().openapi({
        description:
          'Confirms deleting the account although its wallets still hold sats or do not answer. Repeat the `balanceSats` of every entry in `details.wallets` from the 409, in order and separated by commas, with `unknown` for null.',
        example: '1234,unknown'
      })
    }),
    body: {
      required: false,
      content: {
        'application/json': { schema: schemas.AccountDeleteRequest }
      }
    }
  },
  responses: {
    200: jsonResponse('The account was deleted.', 'AccountDeleteResponse'),
    ...commonErrorResponses,
    403: errorResponse(
      'The caller is the instance root or the last admin, so the account cannot be deleted.'
    ),
    404: errorResponse('No account exists for the authenticated pubkey.'),
    409: errorResponse(
      'A wallet still holds sats or did not answer. `details.reason` is `BALANCE_NOT_CONFIRMED` and `details.wallets` lists each one as `{ id, name, balanceSats }`, with null when it did not answer.'
    ),
    429: responses.rateLimited
  }
})

// ── Identity linking (proof of another key) ────────────────────────────────

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/account/identities/link/begin',
  tags: [TAG],
  summary: 'Start proving control of another Nostr key.',
  description:
    'First leg of linking another Nostr key (or merging another account) into ' +
    'the caller’s account. `method` is always `nostr`: the response carries a ' +
    'challenge token plus a nonce; the other key signs a NIP-42-style ' +
    'kind-22242 event carrying the nonce in a `challenge` tag and the content ' +
    '`lawallet:link-identity` (a plain relay AUTH event is refused), and the pair ' +
    'goes to `link/verify`. Passkey-held accounts are proven the same way — ' +
    'the client derives the passkey’s key via the WebAuthn PRF extension and ' +
    'signs the event client-side, so there is no server-side passkey arm.',
  operationId: 'account.link.begin',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.AccountLinkBeginRequest }
      }
    }
  },
  responses: {
    200: jsonResponse(
      'Proof bootstrap. `challenge` + `nonce` for the nostr method; both absent for passkey.',
      'AccountLinkBeginResponse'
    ),
    ...commonErrorResponses,
    404: errorResponse('No account exists for the authenticated pubkey.'),
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/account/identities/link/verify',
  tags: [TAG],
  summary: 'Verify the proof and link or stage a merge.',
  description:
    'Second leg of the link/merge flow. The caller proves control of another ' +
    'key — a kind-22242 event signed by it, answering the challenge from ' +
    '`link/begin` — and the outcome depends on where ' +
    'that key lives. Unowned pubkey: attached to the caller’s account as a ' +
    'secondary identity (`linked: true` + `identity`). Owned by another ' +
    'account: nothing is written; a short-lived merge ticket bound to the ' +
    '(caller, other account) pair is returned together with the other ' +
    'account’s resource summary for the side-by-side preview ' +
    '(`linked: false` + `mergeTicket` + `otherAccount`). Already on the ' +
    'caller’s account: 409.',
  operationId: 'account.link.verify',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.AccountLinkVerifyRequest }
      }
    }
  },
  responses: {
    200: jsonResponse(
      'Proof accepted — identity linked, or a merge ticket staged.',
      'AccountLinkVerifyResponse'
    ),
    ...commonErrorResponses,
    401: errorResponse(
      'Missing/invalid authentication, or the proof failed: expired or burned ' +
        'challenge, an event that does not answer it, or a bad signature.'
    ),
    404: errorResponse('No account exists for the authenticated pubkey.'),
    409: errorResponse('This key is already linked to the caller’s account.'),
    429: responses.rateLimited
  }
})

// ── Merge ──────────────────────────────────────────────────────────────────

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/account/merge/preview',
  tags: [TAG],
  summary: 'Preview an account merge (dry run).',
  description:
    'Read-only dry run of a merge: both accounts’ resource summaries, the ' +
    'collisions the merge would reconcile, and whether it is blocked because ' +
    'the absorbed account custodies a never-exported key. Requires a valid ' +
    'merge ticket from `link/verify` — possession of the ticket IS the proof ' +
    'that the caller controls both accounts. Nothing is written.',
  operationId: 'account.merge.preview',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.AccountMergePreviewRequest }
      }
    }
  },
  responses: {
    200: jsonResponse('Merge dry-run summary.', 'AccountMergePreviewResponse'),
    ...commonErrorResponses,
    401: errorResponse(
      'Missing/invalid authentication, or the merge ticket is invalid, ' +
        'expired, or bound to a different account.'
    ),
    404: errorResponse(
      'No account exists for the authenticated pubkey, or one side of the merge no longer exists.'
    ),
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/account/merge',
  tags: [TAG],
  summary: 'Commit an account merge.',
  description:
    'Destructive commit. The merge ticket (from `link/verify`) proves the ' +
    'caller controls both accounts; `mainPubkey` selects which of the ' +
    'combined identities becomes primary. The absorbed account’s resources ' +
    'are re-parented onto the caller’s account inside one transaction and its ' +
    'User row is deleted. Refused with 409 while the absorbed account ' +
    'custodies a never-exported key — export it first. The caller’s session ' +
    'stays valid (its JWT pubkey remains one of the merged identities), but ' +
    'clients should refresh their token so the session presents the new ' +
    'primary.',
  operationId: 'account.merge',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: schemas.AccountMergeRequest }
      }
    }
  },
  responses: {
    200: jsonResponse('Merge committed.', 'AccountMergeResponse'),
    ...commonErrorResponses,
    401: errorResponse(
      'Missing/invalid authentication, or the merge ticket is invalid, ' +
        'expired, or bound to a different account.'
    ),
    404: errorResponse(
      'No account exists for the authenticated pubkey, or one side of the merge no longer exists.'
    ),
    409: errorResponse(
      'The absorbed account custodies a never-exported Nostr key — export it ' +
        'before merging.'
    ),
    429: responses.rateLimited
  }
})

// ── Identity management ────────────────────────────────────────────────────

registry.registerPath({
  ...withRole('USER'),
  method: 'patch',
  path: '/api/account/identities/{pubkey}',
  tags: [TAG],
  summary: 'Rename an identity or promote it to primary.',
  description:
    'Ownership-scoped: an identity that does not exist or belongs to another ' +
    'account returns 404 (never 403) so pubkeys cannot be enumerated. `label` ' +
    'renames (null clears it); `isPrimary: true` promotes the identity, ' +
    'mirroring the new primary onto the account’s public pubkey — the caller ' +
    'should refresh its session token afterwards so the JWT presents the new ' +
    'primary.',
  operationId: 'account.identities.update',
  security: protectedSecurity,
  request: {
    params: pubkeyParams,
    body: {
      content: {
        'application/json': { schema: schemas.UpdateIdentityRequest }
      }
    }
  },
  responses: {
    200: jsonResponse('The updated identity.', 'NostrIdentitySummary'),
    ...commonErrorResponses,
    404: errorResponse('Identity not found (or not owned by the caller).'),
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/account/identities/{pubkey}',
  tags: [TAG],
  summary: 'Unlink a secondary identity.',
  description:
    'Detaches a SECONDARY identity from the caller’s account; the pubkey ' +
    'becomes a bare key again and can be re-linked later. The primary ' +
    'identity cannot be unlinked (409 — promote another identity first) and ' +
    'neither can the last remaining identity (409). Ownership-scoped (404, ' +
    'never 403).',
  operationId: 'account.identities.delete',
  security: protectedSecurity,
  request: { params: pubkeyParams },
  responses: {
    200: inlineJsonResponse(
      'Identity unlinked.',
      z.object({ message: z.string(), pubkey: z.string() })
    ),
    ...commonErrorResponses,
    404: errorResponse('Identity not found (or not owned by the caller).'),
    409: errorResponse(
      'The identity is the account’s primary (promote another identity ' +
        'first) or its last remaining identity.'
    ),
    429: responses.rateLimited
  }
})

// ── Linked emails ──────────────────────────────────────────────────────────

const emailDisabled = errorResponse(
  'Email login is disabled (or no email provider / vault secret (KEY_VAULT_SECRET or JWT_SECRET) is configured).'
)

registry.registerPath({
  ...withRole('USER'),
  method: 'post',
  path: '/api/account/emails',
  tags: [TAG],
  summary: 'Email a confirmation link to add an email to the account.',
  description:
    'Sends a single-use, 15-minute link bound to the caller’s account. ' +
    'Opening it (`/api/account/emails/verify`) links the email, or — when ' +
    'it already signs in to another account — returns a merge ticket. Never ' +
    'reveals whether the email is taken. Rate limited per caller and address.',
  operationId: 'account.emails.link',
  security: protectedSecurity,
  request: {
    body: {
      content: {
        'application/json': { schema: accountEmailLinkRequestSchema }
      }
    }
  },
  responses: {
    200: inlineJsonResponse('Link sent.', z.object({ ok: z.literal(true) })),
    ...commonErrorResponses,
    404: emailDisabled,
    409: errorResponse('The email is already linked to this account.'),
    429: responses.rateLimited,
    503: errorResponse('The email provider is unavailable.')
  }
})

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'post',
  path: '/api/account/emails/verify',
  tags: [TAG],
  summary: 'Confirm an email-link token.',
  description:
    'No session needed: the token is bound to the account that requested ' +
    'it. An unclaimed email is linked (an account without a hosted key gets ' +
    'one, as a secondary identity, so email sign-in works). An email that ' +
    'signs in to another account yields a merge ticket only the requesting ' +
    'account can redeem via `/api/account/merge`.',
  operationId: 'account.emails.verify',
  security: publicSecurity,
  request: {
    body: { content: { 'application/json': { schema: emailLoginTokenSchema } } }
  },
  responses: {
    200: inlineJsonResponse(
      'Linked, or a merge ticket for the other account.',
      accountEmailLinkVerifyResponseSchema
    ),
    ...publicErrorResponses,
    401: errorResponse('The link is invalid, used, or expired.'),
    404: emailDisabled,
    429: responses.rateLimited
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'delete',
  path: '/api/account/emails/{email}',
  tags: [TAG],
  summary: 'Remove a linked email.',
  description:
    'The email stops signing in to the account. Refused (409) for the last ' +
    'email of an account whose only key is its never-exported hosted one. ' +
    'Removing the last email drops a hosted key that only existed for email ' +
    'sign-in.',
  operationId: 'account.emails.delete',
  security: protectedSecurity,
  request: {
    params: z.object({
      email: z
        .string()
        .openapi({ description: 'The linked email (URL-encoded).' })
    })
  },
  responses: {
    200: inlineJsonResponse(
      'Email removed.',
      z.object({ deleted: z.literal(true) })
    ),
    ...commonErrorResponses,
    404: errorResponse('Email not linked to the caller’s account.'),
    409: errorResponse('It is the last way to sign in to this account.'),
    429: responses.rateLimited
  }
})
