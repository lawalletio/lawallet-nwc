import { createJwtToken } from '@/lib/jwt'
import { prisma } from '@/lib/prisma'
import { Permission, Role } from '@/lib/auth/permissions'
import { ValidationError } from '@/types/server/errors'

/** Lower bound for a device token's lifetime, in seconds (1 minute). */
export const MIN_DEVICE_TOKEN_SECONDS = 60

/** Upper bound for a device token's lifetime, in seconds (30 days). */
export const MAX_DEVICE_TOKEN_SECONDS = 30 * 24 * 60 * 60

const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
  w: 7 * 24 * 60 * 60
}

/**
 * Parses a duration string into whole seconds.
 *
 * Accepts `ms`-style values (`30m`, `8h`, `7d`, `2w`) and bare integers, which
 * are interpreted as **seconds** — not milliseconds, unlike `vercel/ms` (the
 * same footgun the legacy `/api/jwt` route guards against by coercing numeric
 * strings to `Number`).
 *
 * @throws {ValidationError} When the input doesn't match the expected shape.
 */
export function parseDurationSeconds(input: string): number {
  const match = /^(\d+)\s*(s|m|h|d|w)?$/i.exec(input.trim())
  if (!match) {
    throw new ValidationError(
      'Invalid expiration',
      `Could not parse "${input}"`
    )
  }
  const value = Number(match[1])
  const unit = (match[2] ?? 's').toLowerCase()
  return value * UNIT_SECONDS[unit]
}

/**
 * Validates `expiresIn` and returns the value to hand to `jsonwebtoken`.
 *
 * Bare-number strings are returned as a `number` (seconds) so `jsonwebtoken`
 * doesn't misread them as milliseconds; unit strings (`8h`, `7d`) pass through
 * unchanged. The lifetime must sit between {@link MIN_DEVICE_TOKEN_SECONDS}
 * and {@link MAX_DEVICE_TOKEN_SECONDS}: a device token is a bearer credential
 * that lives outside the dashboard, so it must not outlast a month.
 *
 * @throws {ValidationError} When the duration is unparseable or out of range.
 */
export function normalizeDeviceTokenExpiry(input: string): string | number {
  const seconds = parseDurationSeconds(input)
  if (seconds < MIN_DEVICE_TOKEN_SECONDS) {
    throw new ValidationError('Expiration too short', 'Minimum is 1 minute')
  }
  if (seconds > MAX_DEVICE_TOKEN_SECONDS) {
    throw new ValidationError('Expiration too long', 'Maximum is 30 days')
  }
  // Bare number → return seconds as a number; unit string → pass through so
  // `jsonwebtoken` interprets it via `ms()`.
  return /^\d+$/.test(input.trim()) ? seconds : input.trim()
}

/** Parameters for {@link mintDeviceToken}. */
export interface MintDeviceTokenParams {
  /** Hex pubkey of the target user the device acts as. */
  pubkey: string
  /** DB id of the target user — recorded as the JWT `sub` for auditing. */
  userId: string
  /** Resolved role of the target user (drives role-gated routes). */
  role: Role
  /** Granted permission scopes — the most the device may ever do. */
  scopes: Permission[]
  /** Token id (`jti` claim) — what a revocation names. */
  jti: string
  /** Hex pubkey of the account that minted the token. */
  issuer: string
  /** Validated expiry (unit string like `8h`, or numeric seconds). */
  expiresIn: string | number
  /** Platform base URL this token is scoped to, e.g. `https://app.example.com`. */
  apiUrl: string
  /** JWT signing secret. */
  secret: string
}

/**
 * Mints a device JWT for the QR-login flow (B.0).
 *
 * The token carries the target user's identity (`pubkey`) and `role` plus an
 * explicit `scopes` claim that narrows permission-gated routes to at most the
 * granted set — see `resolveJwtAuth` in `unified-auth.ts`, which on every
 * request drops any scope the `issuer` no longer holds and refuses a token
 * whose `jti` was revoked. Issued tokens are not recorded; only revocations
 * are ({@link revokeDeviceToken}).
 *
 * `iss`/`aud` mirror the session JWT so the token authenticates against the
 * same `Bearer` path; `kind: 'device'` marks it as a delegated token for audits.
 *
 * The `apiUrl` claim records the platform base URL this token belongs to. The
 * auth layer enforces it on every Bearer request (see `authenticateJwt`), so a
 * device token is scoped to the single instance that minted it; an external app
 * that scans the QR also learns the API base by decoding the token.
 */
export function mintDeviceToken(params: MintDeviceTokenParams): string {
  const {
    pubkey,
    userId,
    role,
    scopes,
    jti,
    issuer,
    expiresIn,
    apiUrl,
    secret
  } = params
  return createJwtToken(
    {
      // `userId` mirrors `pubkey` to match the session JWT shape the auth layer
      // expects; the canonical DB id travels in `sub` below.
      userId: pubkey,
      pubkey,
      role,
      // Mirror scopes into the legacy `permissions` claim so anything reading it
      // sees the narrowed set, and into `scopes` which the auth layer enforces.
      permissions: scopes,
      scopes,
      jti,
      issuer,
      sub: userId,
      kind: 'device',
      apiUrl
    },
    secret,
    {
      expiresIn,
      issuer: 'lawallet-nwc',
      audience: 'lawallet-users'
    }
  )
}

/** Whether a device token's `jti` has been revoked. */
export async function isDeviceTokenRevoked(jti: string): Promise<boolean> {
  const row = await prisma.revokedDeviceToken.findUnique({
    where: { jti },
    select: { jti: true }
  })
  return Boolean(row)
}

/**
 * Revokes a device token by its `jti`. Idempotent. Also drops revocations
 * older than the maximum token lifetime — those tokens have expired.
 */
export async function revokeDeviceToken(
  jti: string,
  revokedBy: string
): Promise<void> {
  await prisma.$transaction([
    prisma.revokedDeviceToken.upsert({
      where: { jti },
      create: { jti, revokedBy },
      update: {}
    }),
    prisma.revokedDeviceToken.deleteMany({
      where: {
        createdAt: {
          lt: new Date(Date.now() - MAX_DEVICE_TOKEN_SECONDS * 1000)
        }
      }
    })
  ])
}
