import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import { createNextRequest, assertResponse } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { AuthenticationError, NotFoundError } from '@/types/server/errors'
import { Role } from '@/lib/auth/permissions'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    maintenance: { enabled: false }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/auth/unified-auth', () => ({ authenticate: vi.fn() }))
// The route resolves its caller through `requireUserId`; the two functions it
// is built from are mocked as well, so either wiring answers the same.
vi.mock('@/lib/auth/account', () => ({
  requireUserId: vi.fn(),
  resolveAccountByPubkey: vi.fn()
}))
// NIP-05 lookups leave the process; hex and npub entries never reach this.
vi.mock('@/lib/vouchers/deliver', () => ({ pinnedJsonRequest: vi.fn() }))

import { GET, PUT } from '@/app/api/wallet/vouchers/settings/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { requireUserId, resolveAccountByPubkey } from '@/lib/auth/account'
import { pinnedJsonRequest } from '@/lib/vouchers/deliver'

const CALLER = 'a'.repeat(64)
const MERCHANT = 'b'.repeat(64)
const FRIEND = 'c'.repeat(64)
const PATH = '/api/wallet/vouchers/settings'

function signedIn(accountId: string | null = 'user-1') {
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: CALLER,
    role: Role.USER,
    method: 'jwt'
  })
  vi.mocked(resolveAccountByPubkey).mockResolvedValue(
    (accountId ? { id: accountId } : null) as never
  )
  if (accountId) vi.mocked(requireUserId).mockResolvedValue(accountId)
  else vi.mocked(requireUserId).mockRejectedValue(new NotFoundError())
}

function signedOut() {
  const refusal = new AuthenticationError()
  vi.mocked(authenticate).mockRejectedValue(refusal)
  vi.mocked(requireUserId).mockRejectedValue(refusal)
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    voucherDepositPolicy: 'ANYONE',
    voucherSenderAllowlist: [] as string[],
    allowVouchers: false,
    ...overrides
  }
}

/** The database applies the write and returns the row it now holds. */
function acceptUpdate() {
  vi.mocked(prismaMock.user.update).mockImplementation((async (args: {
    data: Record<string, unknown>
  }) => row(args.data)) as never)
}

const put = (body: unknown) =>
  PUT(createNextRequest(PATH, { method: 'PUT', body }))

const VALID = { policy: 'ANYONE', allowVouchers: true, allowlist: [] }

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(authenticate).mockReset()
  vi.mocked(requireUserId).mockReset()
  vi.mocked(resolveAccountByPubkey).mockReset()
  vi.mocked(pinnedJsonRequest).mockReset()
})

describe('GET /api/wallet/vouchers/settings', () => {
  it('refuses a caller who is not signed in', async () => {
    signedOut()

    await assertResponse(await GET(createNextRequest(PATH)), 401)
  })

  it('answers 404 for a session whose account does not exist', async () => {
    signedIn(null)

    await assertResponse(await GET(createNextRequest(PATH)), 404)
  })

  it('answers 404 when the account row is gone', async () => {
    signedIn()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(null)

    await assertResponse(await GET(createNextRequest(PATH)), 404)
  })

  it('returns the deposit policy with each allowed sender as hex and npub', async () => {
    signedIn()
    vi.mocked(prismaMock.user.findUnique).mockResolvedValue(
      row({
        voucherDepositPolicy: 'ALLOWLIST',
        voucherSenderAllowlist: [MERCHANT],
        allowVouchers: true
      }) as never
    )

    const body = await assertResponse(await GET(createNextRequest(PATH)), 200)

    expect(body).toEqual({
      policy: 'ALLOWLIST',
      allowVouchers: true,
      allowlist: [{ pubkey: MERCHANT, npub: nip19.npubEncode(MERCHANT) }]
    })
  })
})

describe('PUT /api/wallet/vouchers/settings', () => {
  it('refuses a caller who is not signed in and stores nothing', async () => {
    signedOut()

    await assertResponse(await put(VALID), 401)
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it('answers 404 and stores nothing for a session whose account does not exist', async () => {
    signedIn(null)

    await assertResponse(await put(VALID), 404)
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown policy', { ...VALID, policy: 'NOBODY' }],
    ['a missing allowVouchers flag', { policy: 'ANYONE', allowlist: [] }],
    ['allowVouchers that is not a boolean', { ...VALID, allowVouchers: 'yes' }],
    ['an allowlist that is not a list', { ...VALID, allowlist: MERCHANT }],
    ['an empty allowlist entry', { ...VALID, allowlist: ['  '] }],
    [
      'more than 50 senders',
      { ...VALID, allowlist: Array.from({ length: 51 }, () => MERCHANT) }
    ]
  ])('rejects %s and stores nothing', async (_, body) => {
    signedIn()

    await assertResponse(await put(body), 400)
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it('rejects a body that is not JSON', async () => {
    signedIn()
    const request = new Request(`http://localhost:3000${PATH}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{"policy":'
    })

    await assertResponse(await PUT(request), 400)
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it('stores the policy on the caller’s own account, with npub entries as hex and duplicates merged', async () => {
    signedIn('user-7')
    acceptUpdate()

    const body = await assertResponse(
      await put({
        policy: 'ALLOWLIST',
        allowVouchers: true,
        allowlist: [nip19.npubEncode(MERCHANT), FRIEND, MERCHANT]
      }),
      200
    )

    expect(prismaMock.user.update).toHaveBeenCalledTimes(1)
    const write = vi.mocked(prismaMock.user.update).mock.calls[0][0]
    expect(write.where).toEqual({ id: 'user-7' })
    expect(write.data).toEqual({
      voucherDepositPolicy: 'ALLOWLIST',
      voucherSenderAllowlist: [MERCHANT, FRIEND],
      allowVouchers: true
    })
    expect(body).toEqual({
      policy: 'ALLOWLIST',
      allowVouchers: true,
      allowlist: [
        { pubkey: MERCHANT, npub: nip19.npubEncode(MERCHANT) },
        { pubkey: FRIEND, npub: nip19.npubEncode(FRIEND) }
      ]
    })
  })

  it('resolves a NIP-05 sender to the key its domain publishes', async () => {
    signedIn()
    acceptUpdate()
    vi.mocked(pinnedJsonRequest).mockResolvedValue({
      names: { Shop: MERCHANT }
    })

    await assertResponse(
      await put({
        policy: 'ALLOWLIST',
        allowVouchers: false,
        allowlist: ['shop@merchant.example']
      }),
      200
    )

    const write = vi.mocked(prismaMock.user.update).mock.calls[0][0]
    expect(write.data).toMatchObject({ voucherSenderAllowlist: [MERCHANT] })
  })

  it('refuses the whole save, naming the entry, when one sender cannot be resolved', async () => {
    signedIn()
    acceptUpdate()
    // The domain is down: the lookup fails.
    vi.mocked(pinnedJsonRequest).mockRejectedValue(new Error('ETIMEDOUT'))

    const body = (await assertResponse(
      await put({
        policy: 'ALLOWLIST',
        allowVouchers: true,
        allowlist: [MERCHANT, 'ghost@down.example', 'not a key']
      }),
      400
    )) as { error: { message: string; details: { unresolved: string[] } } }

    expect(body.error.message).toBe('Some senders could not be resolved')
    expect(body.error.details.unresolved).toEqual([
      'ghost@down.example',
      'not a key'
    ])
    // A shorter list than the owner typed is never stored.
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it('refuses a secret key or an event id in the allowlist', async () => {
    signedIn()
    acceptUpdate()

    await assertResponse(
      await put({
        ...VALID,
        allowlist: [nip19.nsecEncode(new Uint8Array(32).fill(7))]
      }),
      400
    )
    expect(prismaMock.user.update).not.toHaveBeenCalled()
  })

  it('clears the allowlist when an empty one is saved', async () => {
    signedIn()
    acceptUpdate()

    const body = await assertResponse(
      await put({ policy: 'ANYONE', allowVouchers: false, allowlist: [] }),
      200
    )

    expect(body).toEqual({
      policy: 'ANYONE',
      allowVouchers: false,
      allowlist: []
    })
    const write = vi.mocked(prismaMock.user.update).mock.calls[0][0]
    expect(write.data).toEqual({
      voucherDepositPolicy: 'ANYONE',
      voucherSenderAllowlist: [],
      allowVouchers: false
    })
  })
})
