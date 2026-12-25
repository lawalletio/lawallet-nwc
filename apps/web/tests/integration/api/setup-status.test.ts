import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import { GET } from '@/app/api/setup/status/route'

const ROOT = 'a'.repeat(64)

beforeEach(() => resetPrismaMock())

describe('GET /api/setup/status', () => {
  it('says whether the instance has a root, and never who it is', async () => {
    const settings = vi.mocked(prismaMock.settings.findUnique)
    settings.mockImplementation((async ({ where }: never) =>
      (where as { name: string }).name === 'root'
        ? { name: 'root', value: ROOT }
        : null) as never)

    const claimed = await GET()
    expect(await claimed.json()).toEqual({ hasRoot: true })

    settings.mockResolvedValue(null)
    const fresh = await GET()
    expect(await fresh.json()).toEqual({ hasRoot: false })
  })
})
