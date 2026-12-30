import { getConfig } from '@/lib/config'
import { validateNip98Auth } from '@/lib/admin-auth'
import { validateJwtFromRequest } from '@/lib/jwt'
import { resolveRole } from '@/lib/auth/resolve-role'
import { resolveJwtAuth } from '@/lib/auth/unified-auth'
import { getSettings } from '@/lib/settings'
import { Role } from '@/lib/auth/permissions'
import { ServiceUnavailableError } from '@/types/server/errors'

/**
 * Checks if maintenance mode is enabled and throws ServiceUnavailableError if so.
 * Maintenance is on when either the `MAINTENANCE_MODE` env flag is true OR the
 * `maintenance_enabled` setting in the DB is 'true'. Admins authenticated via
 * NIP-98 or JWT bypass the check so they can keep using the dashboard (and
 * toggle maintenance back off).
 *
 * `GET /api/settings` is exempt so the client can always learn the maintenance
 * state to render its banner without first getting blocked by it.
 */
export async function checkMaintenance(request: Request): Promise<void> {
  const url = new URL(request.url)
  if (request.method === 'GET' && url.pathname === '/api/settings') {
    return
  }

  const envEnabled = getConfig(false).maintenance.enabled

  let dbEnabled = false
  // Default to "configured" so a transient DB error can't silently lift
  // maintenance on an instance that already has a root admin.
  let hasRoot = true
  try {
    const settings = await getSettings(['maintenance_enabled', 'root'], {
      cache: 'hot'
    })
    dbEnabled = settings.maintenance_enabled === 'true'
    hasRoot = !!settings.root
  } catch {
    // DB unreachable — fall back to the env flag only.
  }

  if (!envEnabled && !dbEnabled) {
    return
  }

  // First-run safety valve: until a root admin exists, the setup + login flow
  // that *creates* that admin must stay reachable. Otherwise enabling
  // maintenance on a fresh instance is an unrecoverable lockout — there's no
  // admin yet to bypass the gate, and the setup endpoints would all 503. Once
  // root is claimed, maintenance applies normally and the admin bypasses below.
  if (!hasRoot) {
    return
  }

  // Admin bypass via NIP-98 (covered first so the existing behaviour and
  // unit tests keep working). We attempt validation unconditionally; if the
  // header is missing or invalid, the error is caught and we fall through.
  // The body stays unread: this runs before any route's size limit, and anyone
  // can sign a token. The route's own authentication binds the body.
  try {
    const pubkey = await validateNip98Auth(request, { skipBody: true })
    const role = await resolveRole(pubkey)
    if (role === Role.ADMIN) {
      return
    }
  } catch {
    // Not a valid NIP-98 request — try JWT next.
  }

  // Admin bypass via JWT (Bearer), resolved by the same verifier as every
  // API request: the role comes from the DB, and a device token that is
  // revoked, unnamed or bound to another instance gets no bypass.
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const config = getConfig()
      if (config.jwt.enabled && config.jwt.secret) {
        const result = await validateJwtFromRequest(
          request,
          config.jwt.secret,
          {
            issuer: 'lawallet-nwc',
            audience: 'lawallet-users'
          }
        )
        const { role } = await resolveJwtAuth(result.payload)
        if (role === Role.ADMIN) {
          return
        }
      }
    } catch {
      // Invalid/expired JWT — block.
    }
  }

  throw new ServiceUnavailableError('Service is under maintenance')
}
