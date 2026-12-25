import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { TooManyRequestsError } from '@/types/server/errors'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
// The real permission check decides; only the credential is given.
vi.mock('@/lib/auth/unified-auth', async () => {
  const { hasPermission } = await import('@/lib/auth/permissions')
  const { AuthorizationError } = await import('@/types/server/errors')
  return {
    authenticateWithPermission: vi.fn(async (_request, permission) => {
      if (!hasPermission(caller.role, permission))
        throw new AuthorizationError()
    })
  }
})
vi.mock('@/lib/middleware/rate-limit', () => ({
  rateLimit: vi.fn(),
  RateLimitPresets: { public: {} }
}))
vi.mock('@/lib/invoice-lookup', () => ({ lookupInvoice: vi.fn() }))

import { GET } from '@/app/api/admin/tools/invoice/route'
import { Role } from '@/lib/auth/permissions'
import { lookupInvoice } from '@/lib/invoice-lookup'
import { rateLimit } from '@/lib/middleware/rate-limit'

const caller = { role: Role.ADMIN as Role }
const INVOICE = signedInvoice({ sats: 21 }).bolt11

const look = (invoice?: string) =>
  GET(
    createNextRequest('/api/admin/tools/invoice', {
      searchParams: invoice === undefined ? {} : { invoice }
    })
  )

beforeEach(() => {
  caller.role = Role.ADMIN
  vi.mocked(rateLimit)
    .mockReset()
    .mockResolvedValue(undefined as never)
  vi.mocked(lookupInvoice)
    .mockReset()
    .mockResolvedValue({ found: 'yes' } as never)
})

describe('GET /api/admin/tools/invoice', () => {
  it('returns what the instance knows about the invoice', async () => {
    const res = await look(INVOICE)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ found: 'yes' })
    expect(lookupInvoice).toHaveBeenCalledWith(INVOICE)
  })

  it('looks nothing up for a role that may not read users', async () => {
    caller.role = Role.USER

    expect((await look(INVOICE)).status).toBe(403)
    expect(lookupInvoice).not.toHaveBeenCalled()
  })

  it('refuses a request without an invoice', async () => {
    expect((await look()).status).toBe(400)
    expect(lookupInvoice).not.toHaveBeenCalled()
  })

  it('stops looking once the caller is over the limit', async () => {
    vi.mocked(rateLimit).mockRejectedValue(new TooManyRequestsError('slow'))

    expect((await look(INVOICE)).status).toBe(429)
    expect(lookupInvoice).not.toHaveBeenCalled()
  })
})
