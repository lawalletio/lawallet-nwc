import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))

import { GET } from '@/app/api/activity/route'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Role } from '@/lib/auth/permissions'

const TOKEN = 'ab'.repeat(16)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
})

describe('GET /api/activity', () => {
  it.each([Role.VIEWER, Role.OPERATOR, Role.ADMIN])(
    'returns entries to %s without credentials',
    async role => {
      vi.mocked(authenticateWithPermission).mockResolvedValue({
        pubkey: 'a'.repeat(64),
        role,
        method: 'jwt'
      })
      vi.mocked(prismaMock.activityLog.findMany).mockResolvedValue([
        {
          id: 'log1',
          event: 'card.rescued',
          message: 'Card card1 rescued',
          createdAt: new Date('2026-12-01T00:00:00Z'),
          metadata: { cardId: 'card1', tokenId: TOKEN, qrKind: 'ONE_TIME' }
        },
        {
          id: 'log2',
          event: 'user.created',
          message: 'User created',
          createdAt: new Date('2026-12-01T00:00:00Z'),
          metadata: null
        }
      ] as any)

      const res = await GET(createNextRequest('/api/activity'))
      const body: any = await assertResponse(res, 200)

      expect(JSON.stringify(body)).not.toContain(TOKEN)
      expect(body.items[0]).toMatchObject({
        id: 'log1',
        createdAt: '2026-12-01T00:00:00.000Z',
        metadata: { cardId: 'card1', qrKind: 'ONE_TIME' }
      })
      expect(body.items[1].metadata).toBeNull()
    }
  )
})
