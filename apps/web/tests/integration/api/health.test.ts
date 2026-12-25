import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { GET } from '@/app/api/health/route'

const health = () => GET()

beforeEach(() => resetPrismaMock())
afterEach(() => vi.unstubAllEnvs())

describe('GET /api/health', () => {
  it('is ok while the database answers', async () => {
    vi.mocked(prismaMock.$queryRaw).mockResolvedValue([{ ok: 1 }] as never)

    const res = await health()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok', database: 'up' })
  })

  it('answers 503 while the database is down, with the reason only outside production', async () => {
    const reason = "Can't reach database server at db.internal:5432"
    vi.mocked(prismaMock.$queryRaw).mockRejectedValue(new Error(reason))

    const res = await health()
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({ database: 'down', detail: reason })

    vi.stubEnv('NODE_ENV', 'production')
    const inProduction = await health()
    expect(inProduction.status).toBe(503)
    expect(await inProduction.text()).not.toContain('db.internal')
  })
})
