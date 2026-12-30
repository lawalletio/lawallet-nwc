import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey
} from 'nostr-tools/pure'
import { ServiceUnavailableError } from '@/types/server/errors'

// Real NIP-98 validation on purpose: the point of this file is that the
// maintenance gate, which runs before every route's size limit, never reads
// the body.
const rootKey = generateSecretKey()

vi.mock('@/lib/config', () => ({
  getConfig: () => ({ maintenance: { enabled: true }, jwt: { enabled: false } })
}))
vi.mock('@/lib/settings', () => ({
  getSettings: async () => ({ root: getPublicKey(rootKey) })
}))
vi.mock('@/lib/auth/account', () => ({
  resolveAccountByPubkey: async () => null
}))
vi.mock('@/lib/public-url', () => ({
  resolveConfiguredApiUrl: async () => 'http://localhost:3000',
  resolveDomainUrl: async () => null
}))

import { checkMaintenance } from '@/lib/middleware/maintenance'

const URL_UNDER_TEST = 'http://localhost:3000/api/test'

/** A signed POST with a chunked body (no Content-Length) that counts reads. */
function signedRequest(secretKey: Uint8Array) {
  const event = finalizeEvent(
    {
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['u', URL_UNDER_TEST],
        ['method', 'POST']
      ],
      content: ''
    },
    secretKey
  )
  const pull = vi.fn((controller: ReadableStreamDefaultController) => {
    controller.enqueue(new TextEncoder().encode('{}'))
    controller.close()
  })
  const request = new Request(URL_UNDER_TEST, {
    method: 'POST',
    headers: {
      authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`
    },
    body: new ReadableStream({ pull }, { highWaterMark: 0 }),
    duplex: 'half'
  } as RequestInit)
  return { request, pull }
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('checkMaintenance and the request body', () => {
  it('turns a stranger away without reading the body', async () => {
    const { request, pull } = signedRequest(generateSecretKey())

    await expect(checkMaintenance(request)).rejects.toThrow(
      ServiceUnavailableError
    )
    expect(pull).not.toHaveBeenCalled()
  })

  it('lets the admin through and leaves the body to the route', async () => {
    const { request, pull } = signedRequest(rootKey)

    await expect(checkMaintenance(request)).resolves.toBeUndefined()
    expect(pull).not.toHaveBeenCalled()
    expect(await request.text()).toBe('{}')
  })
})
