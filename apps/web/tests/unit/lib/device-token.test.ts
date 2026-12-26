import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ValidationError } from '@/types/server/errors'
import { Permission, Role } from '@/lib/auth/permissions'

vi.mock('@/lib/jwt', () => ({
  createJwtToken: vi.fn(() => 'signed.jwt.token')
}))

vi.mock('@/lib/prisma', () => ({
  prisma: {
    revokedDeviceToken: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn()
    },
    $transaction: vi.fn()
  }
}))

import {
  parseDurationSeconds,
  normalizeDeviceTokenExpiry,
  mintDeviceToken,
  isDeviceTokenRevoked,
  revokeDeviceToken,
  MIN_DEVICE_TOKEN_SECONDS,
  MAX_DEVICE_TOKEN_SECONDS
} from '@/lib/auth/device-token'
import { createJwtToken } from '@/lib/jwt'
import { prisma } from '@/lib/prisma'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('parseDurationSeconds', () => {
  it('parses unit suffixes', () => {
    expect(parseDurationSeconds('30s')).toBe(30)
    expect(parseDurationSeconds('5m')).toBe(300)
    expect(parseDurationSeconds('8h')).toBe(8 * 3600)
    expect(parseDurationSeconds('7d')).toBe(7 * 86400)
    expect(parseDurationSeconds('2w')).toBe(2 * 604800)
  })

  it('treats a bare number as seconds (not milliseconds)', () => {
    expect(parseDurationSeconds('3600')).toBe(3600)
  })

  it('is case-insensitive and tolerates surrounding whitespace', () => {
    expect(parseDurationSeconds('  12H ')).toBe(12 * 3600)
  })

  it('throws on unparseable input', () => {
    expect(() => parseDurationSeconds('soon')).toThrow(ValidationError)
    expect(() => parseDurationSeconds('1y')).toThrow(ValidationError)
    expect(() => parseDurationSeconds('')).toThrow(ValidationError)
  })
})

describe('normalizeDeviceTokenExpiry', () => {
  it('returns a number for bare-second strings', () => {
    expect(normalizeDeviceTokenExpiry('3600')).toBe(3600)
  })

  it('passes unit strings through unchanged', () => {
    expect(normalizeDeviceTokenExpiry('8h')).toBe('8h')
    expect(normalizeDeviceTokenExpiry(' 7d ')).toBe('7d')
  })

  it('rejects durations below the minimum', () => {
    expect(() =>
      normalizeDeviceTokenExpiry(String(MIN_DEVICE_TOKEN_SECONDS - 1))
    ).toThrow(/too short/i)
  })

  it('accepts the minimum and the 30-day maximum, and nothing past it', () => {
    expect(normalizeDeviceTokenExpiry(String(MIN_DEVICE_TOKEN_SECONDS))).toBe(
      MIN_DEVICE_TOKEN_SECONDS
    )
    expect(normalizeDeviceTokenExpiry('30d')).toBe('30d')
    expect(normalizeDeviceTokenExpiry(String(MAX_DEVICE_TOKEN_SECONDS))).toBe(
      MAX_DEVICE_TOKEN_SECONDS
    )
    expect(() => normalizeDeviceTokenExpiry('31d')).toThrow(/too long/i)
    expect(() => normalizeDeviceTokenExpiry('5w')).toThrow(/too long/i)
    expect(() =>
      normalizeDeviceTokenExpiry(String(MAX_DEVICE_TOKEN_SECONDS + 1))
    ).toThrow(/too long/i)
  })
})

describe('mintDeviceToken', () => {
  it('signs a token carrying identity, role, and an enforced scopes claim', () => {
    const token = mintDeviceToken({
      pubkey: 'f'.repeat(64),
      userId: 'user_123',
      role: Role.OPERATOR,
      scopes: [Permission.CARDS_READ, Permission.CARDS_WRITE],
      jti: 'jti-1',
      issuer: 'e'.repeat(64),
      expiresIn: '8h',
      apiUrl: 'https://app.example.com',
      secret: 'shhh'
    })

    expect(token).toBe('signed.jwt.token')
    expect(createJwtToken).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'f'.repeat(64),
        pubkey: 'f'.repeat(64),
        role: Role.OPERATOR,
        scopes: [Permission.CARDS_READ, Permission.CARDS_WRITE],
        // mirrored into the legacy claim too
        permissions: [Permission.CARDS_READ, Permission.CARDS_WRITE],
        // names the token for revocation, and the account that minted it
        jti: 'jti-1',
        issuer: 'e'.repeat(64),
        sub: 'user_123',
        kind: 'device',
        // scopes the token to the issuing instance
        apiUrl: 'https://app.example.com'
      }),
      'shhh',
      expect.objectContaining({
        expiresIn: '8h',
        issuer: 'lawallet-nwc',
        audience: 'lawallet-users'
      })
    )
  })
})

describe('device-token revocation', () => {
  it('reports a token revoked only when its jti has a row', async () => {
    vi.mocked(prisma.revokedDeviceToken.findUnique).mockResolvedValue(null)
    expect(await isDeviceTokenRevoked('jti-1')).toBe(false)

    vi.mocked(prisma.revokedDeviceToken.findUnique).mockResolvedValue({
      jti: 'jti-1'
    } as any)
    expect(await isDeviceTokenRevoked('jti-1')).toBe(true)
    expect(prisma.revokedDeviceToken.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { jti: 'jti-1' } })
    )
  })

  it('records the revocation once and drops rows older than the longest token', async () => {
    const before = Date.now()
    await revokeDeviceToken('jti-1', 'admin-pubkey')

    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(prisma.revokedDeviceToken.upsert).toHaveBeenCalledWith({
      where: { jti: 'jti-1' },
      create: { jti: 'jti-1', revokedBy: 'admin-pubkey' },
      update: {}
    })
    const cutoff = vi.mocked(prisma.revokedDeviceToken.deleteMany).mock
      .calls[0][0]!.where!.createdAt as { lt: Date }
    expect(before - cutoff.lt.getTime()).toBeGreaterThanOrEqual(
      MAX_DEVICE_TOKEN_SECONDS * 1000 - 1000
    )
    expect(cutoff.lt.getTime()).toBeLessThanOrEqual(
      before - MAX_DEVICE_TOKEN_SECONDS * 1000 + 1000
    )
  })
})
