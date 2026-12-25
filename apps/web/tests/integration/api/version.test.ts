import { afterEach, describe, expect, it, vi } from 'vitest'
import { GET } from '@/app/api/version/route'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('GET /api/version', () => {
  it('reports the latest release and gives GitHub a deadline', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ tag_name: 'v999.0.0', html_url: 'https://r.example' })
      )

    const body = await (await GET()).json()

    expect(body.latestVersion).toBe('v999.0.0')
    expect(body.updateAvailable).toBe(true)
    expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('answers without a latest version when GitHub does not reply in time', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new DOMException('timed out', 'TimeoutError')
    )

    const body = await (await GET()).json()

    expect(body.latestVersion).toBeNull()
    expect(body.updateAvailable).toBe(false)
  })
})
