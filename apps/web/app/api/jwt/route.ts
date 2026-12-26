import { NextRequest, NextResponse } from 'next/server'
import { createJwtToken } from '@/lib/jwt'
import { getConfig } from '@/lib/config'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  ApiError,
  AuthenticationError,
  InternalServerError,
  ValidationError
} from '@/types/server/errors'
import { logger } from '@/lib/logger'
import { jwtRequestSchema } from '@/lib/validation/schemas'
import { validateBody, JsonParseError } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { validateNip98 } from '@/lib/nip98'
import { getRolePermissions } from '@/lib/auth/permissions'
import { resolveRole } from '@/lib/auth/resolve-role'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { ActivityEvent, logActivity } from '@/lib/activity-log'

/**
 * POST /api/jwt - Authenticate with NIP-98, receive a JWT session token.
 *
 * The client signs a NIP-98 event (kind 27235) targeting this endpoint.
 * The server validates the Nostr signature, resolves the user's role,
 * and returns a JWT with pubkey, role, and permissions baked in.
 */
export const POST = withErrorHandling(async (request: NextRequest) => {
  await checkRequestLimits(request, 'json')
  await rateLimit(request, RateLimitPresets.auth)

  // 1. Validate NIP-98 authentication
  let pubkey: string
  try {
    const result = await validateNip98(request)
    pubkey = result.pubkey
  } catch (error) {
    // Not a bad credential: the settings are unreadable, or the instance was
    // never told its address. The client shows this message as it is.
    if (error instanceof ApiError && error.statusCode === 503) throw error
    logActivity.fireAndForget({
      category: 'USER',
      event: ActivityEvent.USER_AUTH_FAILED,
      level: 'WARN',
      message: 'NIP-98 authentication failed on /api/jwt',
      metadata: { reason: error instanceof Error ? error.message : 'unknown' }
    })
    throw new AuthenticationError('Invalid NIP-98 authentication', {
      details:
        error instanceof Error ? error.message : 'Invalid or missing Nostr auth'
    })
  }

  // 2. Parse optional body (expiresIn)
  let expiresIn: string | number = '1h'
  try {
    const data = await validateBody(request, jwtRequestSchema)
    expiresIn = /^\d+$/.test(data.expiresIn)
      ? Number(data.expiresIn)
      : data.expiresIn
  } catch (error) {
    // A missing or malformed body is fine — the body is optional here and
    // defaults to 1h. JsonParseError covers empty/malformed JSON.
    // But a body that IS present and parses as JSON yet carries an invalid or
    // over-cap `expiresIn` must surface as a 400: silently downgrading it to
    // 1h and returning 200 reads as a phantom "my session expires early" bug
    // with nothing in the response to explain it.
    if (error instanceof ValidationError && !(error instanceof JsonParseError))
      throw error
  }

  // 3. Get JWT secret
  const config = getConfig()
  if (!config.jwt.enabled || !config.jwt.secret) {
    logger.error('JWT_SECRET environment variable is not set')
    throw new InternalServerError('Server configuration error')
  }

  // 4. Resolve the account (any linked pubkey → same account) and its role.
  // The session presents the account's PRIMARY pubkey as its identity even
  // when a secondary identity signed the NIP-98 event; `authPubkey` records
  // which key actually authenticated.
  const account = await resolveAccountByPubkey(pubkey).catch(() => null)
  const sessionPubkey = account?.primaryPubkey ?? pubkey
  const role = await resolveRole(pubkey)
  const permissions = getRolePermissions(role)

  // 5. Create JWT with identity and authorization claims
  const token = createJwtToken(
    {
      userId: account?.id ?? sessionPubkey,
      pubkey: sessionPubkey,
      authPubkey: pubkey,
      role,
      permissions
    },
    config.jwt.secret,
    {
      expiresIn,
      issuer: 'lawallet-nwc',
      audience: 'lawallet-users'
    }
  )

  logActivity.fireAndForget({
    category: 'USER',
    event: ActivityEvent.USER_JWT_ISSUED,
    message: `JWT issued for ${sessionPubkey.slice(0, 8)}… (role=${role})`,
    userId: account?.id ?? null,
    metadata: { pubkey: sessionPubkey, authPubkey: pubkey, role, expiresIn }
  })

  return NextResponse.json({
    token,
    expiresIn,
    type: 'Bearer'
  })
})

/**
 * GET /api/jwt - Validate an existing JWT token.
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const authHeader = request.headers.get('authorization')

  if (!authHeader) {
    throw new AuthenticationError('Authorization header is required')
  }

  const config = getConfig()

  if (!config.jwt.enabled || !config.jwt.secret) {
    logger.error('JWT_SECRET environment variable is not set')
    throw new InternalServerError('Server configuration error')
  }

  const jwtSecret = config.jwt.secret

  const { validateJwtFromRequest } = await import('@/lib/jwt')

  try {
    const result = await validateJwtFromRequest(request, jwtSecret!, {
      issuer: 'lawallet-nwc',
      audience: 'lawallet-users'
    })

    return NextResponse.json({
      valid: true,
      pubkey: result.payload.pubkey,
      role: result.payload.role,
      permissions: result.payload.permissions,
      issuedAt: new Date(result.payload.iat * 1000).toISOString(),
      expiresAt: new Date(result.payload.exp * 1000).toISOString()
    })
  } catch (error) {
    logger.error({ err: error }, 'JWT validation error')
    throw new AuthenticationError('Invalid or expired token', {
      details: error instanceof Error ? error.message : 'Unknown error'
    })
  }
})
