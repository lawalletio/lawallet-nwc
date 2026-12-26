import { z } from 'zod'
import {
  inlineJsonResponse,
  jsonResponse,
  protectedSecurity,
  withRole
} from '../helpers'
import { registry } from '../registry'
import { errorResponse, responses } from '../responses'
import { schemas } from '../schemas'
import { NIP98 } from '../security'

const TAG = 'Auth'

// A valid token whose account role (or, for a device token, endpoint or
// revocation) cannot be read is an outage, not a credential problem.
const authUnavailable = errorResponse(
  'The account role could not be read, or the instance is in maintenance; the credential is still valid, retry.'
)

registry.registerPath({
  ...withRole('PUBLIC'),
  method: 'post',
  path: '/api/jwt',
  tags: [TAG],
  summary: 'Get JWT via NIP-98 auth',
  operationId: 'auth.exchange',
  // The exchange endpoint requires NIP-98 — it's the very flow that mints the
  // JWT, so we override the global default to pin it to NIP-98 only.
  security: [{ [NIP98]: [] }],
  request: {
    body: {
      content: { 'application/json': { schema: schemas.JwtRequest } }
    }
  },
  responses: {
    200: jsonResponse('JWT issued.', 'JwtResponse'),
    400: responses.validation,
    401: responses.unauthenticated,
    500: responses.internalError
  }
})

registry.registerPath({
  ...withRole('OPERATOR'),
  method: 'post',
  path: '/api/auth/qr-jwt/generate',
  tags: [TAG],
  summary: 'Mint a scoped device token (QR login)',
  description:
    "ADMIN mints for any target user; OPERATOR only for their own account (`userId` must be theirs, else 403). Device tokens cannot call this. Mints a JWT scoped to a target user + permission subset, shown as a QR for the card apps (card-installer, card-manager) to scan. The token carries an `apiUrl` claim binding it to this instance: the auth layer rejects it on any other platform URL, and the scanning app reads the API base from the claim. Lifetimes run from 1 minute to 30 days. Granted permissions must be a subset of the caller's RBAC, and on every request the token keeps only the scopes its issuer still holds. The returned `jti` revokes the token through `/api/auth/qr-jwt/revoke`; it is written to the activity log before the token is returned, and the mint fails if that write does. Tokens minted before `jti` existed are refused and must be issued again.",
  operationId: 'auth.qrJwt.generate',
  security: protectedSecurity,
  request: {
    body: {
      content: { 'application/json': { schema: schemas.QrJwtGenerateRequest } }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Device token minted.',
      z.object({
        jwt: z.string(),
        jti: z.string().openapi({
          description: 'Token id; pass it to the revoke endpoint.'
        }),
        expiresIn: z.union([z.string(), z.number()]),
        scopes: z.array(z.string()),
        apiUrl: z.string().openapi({
          description:
            'Platform base URL baked into the token; it is only valid against this instance.',
          example: 'https://app.example.com'
        }),
        user: z.object({
          id: z.string(),
          pubkey: z.string(),
          role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER'])
        })
      })
    ),
    400: responses.validation,
    401: responses.unauthenticated,
    403: responses.forbidden,
    404: responses.notFound,
    429: responses.rateLimited,
    500: responses.internalError,
    503: authUnavailable
  }
})

registry.registerPath({
  ...withRole('ADMIN'),
  method: 'post',
  path: '/api/auth/qr-jwt/revoke',
  tags: [TAG],
  summary: 'Revoke a device token',
  description:
    "Revokes a device token by the `jti` its mint returned (also in the mint's activity-log entry). The token is refused from its next REST request on; an event stream (`/api/events`) already open with it lasts until it reconnects, about 290 seconds at most. The id is matched in lowercase. Idempotent: issued tokens are not recorded, so an unknown `jti` answers the same as a known one.",
  operationId: 'auth.qrJwt.revoke',
  security: protectedSecurity,
  request: {
    body: {
      content: { 'application/json': { schema: schemas.QrJwtRevokeRequest } }
    }
  },
  responses: {
    200: inlineJsonResponse(
      'Device token revoked.',
      z.object({ revoked: z.literal(true), jti: z.string() })
    ),
    400: responses.validation,
    401: responses.unauthenticated,
    403: responses.forbidden,
    429: responses.rateLimited,
    500: responses.internalError,
    503: authUnavailable
  }
})

registry.registerPath({
  ...withRole('USER'),
  method: 'get',
  path: '/api/jwt',
  tags: [TAG],
  summary: 'Validate JWT',
  operationId: 'auth.validate',
  security: protectedSecurity,
  responses: {
    200: inlineJsonResponse(
      'Token is valid.',
      z.object({
        valid: z.literal(true),
        pubkey: z.string().optional(),
        role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER']).optional(),
        expiresAt: z.string().datetime().optional()
      })
    ),
    401: responses.unauthenticated,
    500: responses.internalError
  }
})
