import { NextRequest } from 'next/server'
import { verifyJwtToken } from '@/lib/jwt'
import { getConfig } from '@/lib/config'
import {
  getRolePermissions,
  isValidRole,
  type Permission
} from '@/lib/auth/permissions'
import { resolveJwtAuth } from '@/lib/auth/unified-auth'
import { ApiError } from '@/types/server/errors'
import { validateNip98QueryToken } from '@/lib/nip98'
import { resolveRole } from '@/lib/auth/resolve-role'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { eventBus, trySend } from '@/lib/events/event-bus'

export const dynamic = 'force-dynamic'
// Each open stream holds a function invocation, so streams are recycled
// rather than left to hit the platform timeout (which logs as an error).
export const maxDuration = 300

const HEARTBEAT_INTERVAL = 30_000 // 30 seconds
// Close a little before `maxDuration` with a `recycle` event; the client
// reconnects at once without treating it as a drop.
const STREAM_LIFETIME_MS = (maxDuration - 10) * 1000

const JSON_HEADERS = { 'Content-Type': 'application/json' }
/** Same retry hint as a 503 from the API error handler. */
const UNAVAILABLE_HEADERS = { ...JSON_HEADERS, 'Retry-After': '30' }

export async function GET(request: NextRequest) {
  // Extract token from query params (EventSource can't send headers)
  const token = request.nextUrl.searchParams.get('token')
  if (!token) {
    return new Response(JSON.stringify({ error: 'Missing token parameter' }), {
      status: 401,
      headers: JSON_HEADERS
    })
  }

  // The token is either a session JWT (three dot-separated segments,
  // first-party app) or a base64 NIP-98 event signed by the user's key
  // (cross-origin SDK clients — /api/jwt is not CORS-exposed). The signed
  // `u` tag must be this route's URL without any query string, since the
  // token cannot commit to a URL containing itself.
  let role: string
  let userId: string | undefined
  let scopes: Permission[] | undefined
  if (token.split('.').length === 3) {
    const config = getConfig()
    if (!config.jwt.secret) {
      return new Response(JSON.stringify({ error: 'JWT not configured' }), {
        status: 503,
        headers: UNAVAILABLE_HEADERS
      })
    }

    // Same rules as every REST route: only session/device JWTs, role
    // re-resolved from the DB, device scopes honoured. The role claim baked
    // into the token is never trusted on its own. This runs once, at
    // connect: a device token revoked afterwards keeps this stream until it
    // is recycled (`STREAM_LIFETIME_MS`) and is refused on the reconnect.
    try {
      const { payload } = verifyJwtToken(token, config.jwt.secret, {
        issuer: 'lawallet-nwc',
        audience: 'lawallet-users'
      })
      const auth = await resolveJwtAuth(payload)
      role = auth.role
      scopes = auth.scopes
      userId = auth.deviceToken
        ? (await resolveAccountByPubkey(auth.pubkey))?.id
        : payload.userId
    } catch (error) {
      const unavailable = error instanceof ApiError && error.statusCode === 503
      return new Response(
        JSON.stringify({
          error: unavailable
            ? 'Role resolution unavailable'
            : 'Invalid or expired token'
        }),
        {
          status: unavailable ? 503 : 401,
          headers: unavailable ? UNAVAILABLE_HEADERS : JSON_HEADERS
        }
      )
    }
  } else {
    let pubkey: string
    try {
      ;({ pubkey } = await validateNip98QueryToken(request, token))
    } catch (error) {
      const unavailable = error instanceof ApiError && error.statusCode === 503
      return new Response(
        JSON.stringify({
          error: unavailable ? error.message : 'Invalid or expired token'
        }),
        {
          status: unavailable ? 503 : 401,
          headers: unavailable ? UNAVAILABLE_HEADERS : JSON_HEADERS
        }
      )
    }

    // The event only proves key ownership — the role must come from the DB,
    // never from anything client-supplied.
    try {
      role = await resolveRole(pubkey)
      userId = (await resolveAccountByPubkey(pubkey))?.id
    } catch {
      return new Response(
        JSON.stringify({ error: 'Role resolution unavailable' }),
        {
          status: 503,
          headers: UNAVAILABLE_HEADERS
        }
      )
    }
  }

  // Resolve permissions from role
  const permissions =
    scopes ?? (isValidRole(role) ? getRolePermissions(role) : [])

  // Create SSE stream
  const clientId = crypto.randomUUID()
  const encoder = new TextEncoder()
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined

  function dispose() {
    clearInterval(heartbeatTimer)
    clearTimeout(lifetimeTimer)
    eventBus.removeClient(clientId)
  }

  const stream = new ReadableStream({
    start(controller) {
      // Register client in event bus
      eventBus.addClient({
        id: clientId,
        controller,
        permissions,
        userId,
        connectedAt: Date.now()
      })

      // Send connected event
      trySend(
        controller,
        encoder.encode(
          `event: connected\ndata: ${JSON.stringify({ clientId })}\n\n`
        )
      )

      // Heartbeat to keep connection alive and detect dead or stalled clients
      heartbeatTimer = setInterval(() => {
        const sent = trySend(
          controller,
          encoder.encode(
            `event: heartbeat\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`
          )
        )
        if (!sent) dispose()
      }, HEARTBEAT_INTERVAL)

      lifetimeTimer = setTimeout(() => {
        trySend(controller, encoder.encode('event: recycle\ndata: {}\n\n'))
        dispose()
        try {
          controller.close()
        } catch {
          // already closed
        }
      }, STREAM_LIFETIME_MS)
    },

    cancel() {
      // Client disconnected
      dispose()
    }
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no' // nginx proxy support
    }
  })
}
