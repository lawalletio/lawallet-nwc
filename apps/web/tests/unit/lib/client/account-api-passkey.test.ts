import { expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { getPublicKey } from 'nostr-tools/pure'
import { server } from '@/tests/mocks/server'

const KEY = '00'.repeat(31) + '0a'
vi.mock('@/lib/client/passkey-api', () => ({
  resolvePasskeyIdentity: vi.fn(async () => ({ secretHex: KEY }))
}))

import { provePasskeyAccount } from '@/lib/client/account-api'
import { hexToBytes } from '@/lib/passkey-store'

it("proves the passkey's account without sending its key", async () => {
  const bodies: string[] = []
  server.use(
    http.post('*/api/account/identities/link/begin', () =>
      HttpResponse.json({ challenge: 'c'.repeat(32), nonce: 'n' })
    ),
    http.post('*/api/account/identities/link/verify', async ({ request }) => {
      bodies.push(await request.text())
      return HttpResponse.json({ linked: true })
    })
  )
  await expect(provePasskeyAccount('jwt')).resolves.toEqual({ linked: true })
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).toContain(getPublicKey(hexToBytes(KEY)))
  expect(bodies[0]).not.toContain(KEY)
})
