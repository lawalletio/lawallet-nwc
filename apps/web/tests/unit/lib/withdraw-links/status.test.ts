import { describe, expect, it } from 'vitest'
import type { WithdrawLink } from '@/lib/generated/prisma'
import { effectiveStatus, toPublicDto } from '@/lib/withdraw-links/status'
import { createWithdrawLinkFixture } from '@/tests/helpers/fixtures'

const NOW = Date.parse('2026-12-14T12:00:00Z')

function link(overrides: Record<string, unknown> = {}): WithdrawLink {
  return createWithdrawLinkFixture(overrides) as unknown as WithdrawLink
}

describe('effectiveStatus', () => {
  it('derives EXPIRED for an ACTIVE link at or past its expiry', () => {
    expect(effectiveStatus(link({ expiresAt: new Date(NOW + 1) }), NOW)).toBe(
      'ACTIVE'
    )
    expect(effectiveStatus(link({ expiresAt: new Date(NOW) }), NOW)).toBe(
      'EXPIRED'
    )
  })

  it('reads a released claim of a revoked link as REVOKED, expired or not', () => {
    const revokedAt = new Date(NOW - 1000)
    for (const expiresAt of [new Date(NOW + 1), new Date(NOW - 1)]) {
      expect(effectiveStatus(link({ revokedAt, expiresAt }), NOW)).toBe(
        'REVOKED'
      )
    }
    expect(effectiveStatus(link({ status: 'PENDING', revokedAt }), NOW)).toBe(
      'PENDING'
    )
  })

  it('never expires a claim in flight or a final state', () => {
    const past = new Date(NOW - 1)
    for (const status of ['PENDING', 'PAID', 'REVOKED'] as const) {
      expect(effectiveStatus(link({ status, expiresAt: past }), NOW)).toBe(
        status
      )
    }
  })
})

describe('toPublicDto', () => {
  it('exposes only the allowlisted fields', () => {
    const dto = toPublicDto(
      link({
        status: 'PENDING',
        paymentHash: 'f'.repeat(64),
        bolt11: 'lnbc1secret',
        preimage: 'e'.repeat(64),
        lastError: 'INSUFFICIENT_BALANCE',
        description: 'gift'
      }),
      'LNURL1ABC',
      NOW
    )
    expect(Object.keys(dto).sort()).toEqual(
      [
        'amountSats',
        'description',
        'expiresAt',
        'lnurl',
        'serverNow',
        'status'
      ].sort()
    )
    expect(dto.serverNow).toBe(new Date(NOW).toISOString())
  })
})
