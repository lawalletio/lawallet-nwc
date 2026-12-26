import { NextResponse } from 'next/server'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticateWithRole } from '@/lib/auth/unified-auth'
import { Role } from '@/lib/auth/permissions'
import { qrJwtRevokeSchema } from '@/lib/validation/schemas'
import { validateBody } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { revokeDeviceToken } from '@/lib/auth/device-token'
import { ActivityEvent, logActivity } from '@/lib/activity-log'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * `POST /api/auth/qr-jwt/revoke` — revoke a device token by its `jti`.
 *
 * ADMIN only (a device token can never pass a role gate, so one cannot revoke
 * another). The `jti` is the one `POST /api/auth/qr-jwt/generate` returned; it
 * is also in that mint's activity-log entry. Idempotent: an unknown or already
 * revoked `jti` answers the same, since issued tokens are not recorded.
 *
 * Body: `{ jti }` → `{ revoked: true, jti }`.
 */
export const POST = withErrorHandling(async (request: Request) => {
  await checkRequestLimits(request, 'json')

  const admin = await authenticateWithRole(request, Role.ADMIN)

  await rateLimit(request, {
    ...RateLimitPresets.sensitive,
    identifier: `qr-jwt:${admin.pubkey}`,
    isAuthenticated: true
  })

  const { jti } = await validateBody(request, qrJwtRevokeSchema)

  await revokeDeviceToken(jti, admin.pubkey)

  logActivity.fireAndForget({
    category: 'USER',
    event: ActivityEvent.USER_DEVICE_TOKEN_REVOKED,
    message: `Device token ${jti.slice(0, 8)}… revoked`,
    metadata: { jti, revokedBy: admin.pubkey }
  })

  return NextResponse.json({ revoked: true, jti })
})
