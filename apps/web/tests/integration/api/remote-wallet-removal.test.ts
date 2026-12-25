import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteWalletStatus } from '@/lib/generated/prisma'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { createParamsPromise } from '@/tests/helpers/route-helpers'
import {
  noOpenPayments,
  prismaMock,
  resetPrismaMock
} from '@/tests/helpers/prisma-mock'
import {
  createRemoteWalletFixture,
  createUserFixture
} from '@/tests/helpers/fixtures'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/middleware/maintenance', () => ({ checkMaintenance: vi.fn() }))
vi.mock('@/lib/middleware/request-limits', () => ({
  checkRequestLimits: vi.fn()
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticate: vi.fn(),
  authHasPermission: () => false
}))

const getBalance = vi.hoisted(() => vi.fn())
const lookupPayment = vi.hoisted(() => vi.fn())
vi.mock('@/lib/wallet/drivers', async importOriginal => ({
  ...(await importOriginal<object>()),
  driverForWallet: () => ({ driver: { getBalance }, config: {} }),
  lookupDirectNwcPayment: lookupPayment
}))

import { DELETE, PATCH } from '@/app/api/remote-wallets/[id]/route'
import { authenticate } from '@/lib/auth/unified-auth'
import { findOperation } from '@/lib/mcp/catalog'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { dispatchOperation } from '@/lib/mcp/dispatch'
import type { McpCaller } from '@/lib/mcp/types'

const user = createUserFixture({ pubkey: 'a'.repeat(64) })

type Retire = 'delete' | 'permanent' | 'revoke' | 'mark dead'
const WAYS: Retire[] = ['delete', 'permanent', 'revoke', 'mark dead']

async function retire(
  how: Retire,
  confirm?: string,
  status: RemoteWalletStatus = how === 'permanent' ? 'DEAD' : 'ACTIVE',
  unresolved?: string
) {
  const wallet = createRemoteWalletFixture({
    id: 'w1',
    userId: user.id,
    status
  })
  vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
    wallet as never
  )
  vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue(wallet as never)
  vi.mocked(prismaMock.remoteWallet.findUniqueOrThrow).mockResolvedValue(
    wallet as never
  )
  const headers = {
    ...(confirm && { 'x-confirm-balance': confirm }),
    ...(unresolved && { 'x-confirm-unresolved': unresolved })
  }
  const params = createParamsPromise({ id: 'w1' })
  if (how === 'revoke' || how === 'mark dead') {
    const body = { status: how === 'revoke' ? 'REVOKED' : 'DEAD' }
    return PATCH(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body,
        headers
      }),
      params
    )
  }
  return DELETE(
    createNextRequest('/api/remote-wallets/w1', {
      method: 'DELETE',
      headers,
      searchParams: how === 'permanent' ? { permanent: 'true' } : undefined
    }),
    params
  )
}

const errorOf = async (res: Response) => (await res.json()).error

function expectUntouched() {
  expect(prismaMock.remoteWallet.update).not.toHaveBeenCalled()
  expect(prismaMock.remoteWallet.delete).not.toHaveBeenCalled()
}

beforeEach(() => {
  resetPrismaMock()
  vi.mocked(authenticate).mockResolvedValue({
    pubkey: user.pubkey,
    role: 'USER',
    method: 'jwt'
  } as never)
  vi.mocked(prismaMock.user.findUnique).mockResolvedValue(user as never)
  getBalance.mockReset().mockResolvedValue({ balanceSats: 0 })
  lookupPayment.mockReset().mockResolvedValue(null)
  noOpenPayments()
})

describe('removing a wallet that may hold sats', () => {
  it.each(WAYS)('%s: goes straight through when it is empty', async how => {
    expect((await retire(how)).ok).toBe(true)
  })

  it.each(WAYS)('%s: is refused with the amount it holds', async how => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })

    const res = await retire(how)

    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      message: expect.stringContaining('still holds 1,234 sats'),
      details: { reason: 'BALANCE_NOT_CONFIRMED', balanceSats: 1234 }
    })
    expectUntouched()
  })

  // Small amounts are not dust here: only an empty wallet goes unconfirmed.
  it.each([1, 5])('is refused with as little as %i sats', async held => {
    getBalance.mockResolvedValue({ balanceSats: held })
    const res = await retire('delete')
    expect(res.status).toBe(409)
    expect((await errorOf(res)).details.balanceSats).toBe(held)
  })

  it.each([NaN, Infinity, 1.5, -1, undefined, null, '0'])(
    'takes a balance of %s as no answer',
    async balanceSats => {
      getBalance.mockResolvedValue({ balanceSats })

      const res = await retire('delete')

      expect(res.status).toBe(409)
      expect(await errorOf(res)).toMatchObject({
        message: expect.stringContaining('did not answer'),
        details: { balanceSats: null }
      })
    }
  )

  it.each([
    ['revoke', 'DISABLED'],
    ['revoke', 'DEAD'],
    ['mark dead', 'DISABLED'],
    ['mark dead', 'REVOKED'],
    ['delete', 'DISABLED'],
    ['delete', 'DEAD'],
    ['permanent', 'DISABLED'],
    ['permanent', 'REVOKED']
  ] as const)('%s: a %s wallet is asked too', async (how, status) => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })
    expect((await retire(how, undefined, status)).status).toBe(409)
    expectUntouched()

    getBalance.mockResolvedValue({ balanceSats: 0 })
    vi.mocked(prismaMock.cardPaymentAttempt.findFirst).mockResolvedValue({
      id: 'p1'
    } as never)
    expect((await retire(how, undefined, status)).status).toBe(409)
    expectUntouched()
  })

  it.each(WAYS)('%s: is refused when it does not answer', async how => {
    getBalance.mockRejectedValue(new Error('relay down'))

    const res = await retire(how)

    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      message: expect.stringContaining('did not answer'),
      details: { reason: 'BALANCE_NOT_CONFIRMED', balanceSats: null }
    })
    expectUntouched()
  })

  it('goes through once the exact amount is confirmed', async () => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })
    expect((await retire('delete', '1234')).status).toBe(204)
  })

  it('goes through once an unknown balance is confirmed', async () => {
    getBalance.mockRejectedValue(new Error('relay down'))
    expect((await retire('delete', 'unknown')).status).toBe(204)
  })

  it.each([
    ['another amount', '1234', { balanceSats: 9000 }],
    ['an unknown balance', 'unknown', { balanceSats: 9000 }]
  ])('asks again when what was confirmed was %s', async (_, confirm, held) => {
    getBalance.mockResolvedValue(held)

    const res = await retire('delete', confirm)

    expect(res.status).toBe(409)
    expect((await errorOf(res)).details.balanceSats).toBe(9000)
    expectUntouched()
  })

  it('does not wait forever for a silent wallet', async () => {
    vi.useFakeTimers()
    try {
      getBalance.mockReturnValue(new Promise(() => {}))
      const pending = retire('delete')
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).status).toBe(409)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not ask for a wallet that is only disabled', async () => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })
    const wallet = createRemoteWalletFixture({ id: 'w1', userId: user.id })
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      wallet as never
    )
    vi.mocked(prismaMock.remoteWallet.update).mockResolvedValue(wallet as never)

    const res = await PATCH(
      createNextRequest('/api/remote-wallets/w1', {
        method: 'PATCH',
        body: { status: 'DISABLED' }
      }),
      createParamsPromise({ id: 'w1' })
    )

    expect(res.status).toBe(200)
    expect(getBalance).not.toHaveBeenCalled()
  })
})

describe('removing a wallet with a payment in progress', () => {
  const OPEN_PAYMENTS = [
    ['A card payment', 'cardPaymentAttempt'],
    ['An automatic forward', 'remoteWalletForwardAttempt'],
    ['A withdraw link payment', 'withdrawLink'],
    ['A payment sent by a connected assistant', 'mcpPayment']
  ] as const

  it.each(OPEN_PAYMENTS)('%s: is refused and says why', async (what, model) => {
    vi.mocked(prismaMock[model].findFirst).mockResolvedValue({
      id: 'p1'
    } as never)

    const res = await retire('delete')

    expect(res.status).toBe(409)
    expect((await errorOf(res)).message).toMatch(
      new RegExp(`^${what} from this wallet has no final result yet`)
    )
    expectUntouched()
  })

  it.each(WAYS)(
    '%s: is refused when the payment starts while the wallet is being removed',
    async how => {
      vi.mocked(prismaMock.cardPaymentAttempt.findFirst)
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ id: 'p1' } as never)

      // The refusal comes from inside the transaction, which undoes it.
      expect((await retire(how)).status).toBe(409)
      expect(prismaMock.remoteWallet.delete).not.toHaveBeenCalled()
    }
  )
})

// What counts as old, and that nothing changes for those payments, is covered
// against Postgres in `remote-wallet-old-payments.postgres.test.ts`.
describe('removing a wallet whose old payments never got a result', () => {
  beforeEach(() => {
    vi.mocked(prismaMock.cardPaymentAttempt.count).mockResolvedValue(2)
    vi.mocked(prismaMock.remoteWalletForwardReceipt.count).mockResolvedValue(1)
  })

  it.each(WAYS)('%s: needs the exact number confirmed', async how => {
    const res = await retire(how)
    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      message: expect.stringMatching(/^3 payments or automatic forwards/),
      details: { reason: 'UNRESOLVED_PAYMENTS', unresolved: 3 }
    })
    expect((await retire(how, undefined, undefined, '2')).status).toBe(409)
    expectUntouched()

    expect((await retire(how, undefined, undefined, '3')).ok).toBe(true)
  })

  it('still asks for the balance on its own', async () => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })
    const res = await retire('delete', undefined, undefined, '3')
    expect((await errorOf(res)).details.reason).toBe('BALANCE_NOT_CONFIRMED')
    expectUntouched()
  })
})

describe('asking the wallet about its open payments', () => {
  const { bolt11, paymentHash } = signedInvoice({ ageSeconds: 7200 })
  const attempt = {
    id: 'p1',
    requestId: 'r1',
    walletId: 'w1',
    status: 'UNKNOWN',
    transport: 'DIRECT',
    bolt11,
    paymentHash
  }
  const list = (model: 'cardPaymentAttempt' | 'withdrawLink' | 'mcpPayment') =>
    vi.mocked(prismaMock[model].findMany)

  it('looks up a card payment only once its invoice has expired', async () => {
    list('cardPaymentAttempt').mockResolvedValue([
      attempt,
      { ...attempt, id: 'p2', ...signedInvoice() }
    ] as never)

    expect((await retire('delete')).status).toBe(204)

    expect(lookupPayment.mock.calls.map(([, hash]) => hash)).toEqual([
      paymentHash
    ])
  })

  it('does not take a confirmation when a lookup could not be recorded', async () => {
    list('cardPaymentAttempt').mockResolvedValue([attempt] as never)
    // A proof that does not match, noted in a database that is down.
    lookupPayment.mockResolvedValue({ preimage: '00', feesPaidSats: 0 })
    vi.mocked(prismaMock.cardPaymentAttempt.updateMany).mockRejectedValue(
      new Error('database down')
    )
    vi.mocked(prismaMock.cardPaymentAttempt.count).mockResolvedValue(1)

    const res = await retire('delete', undefined, undefined, '1')

    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      message: expect.stringMatching(/^1 payment .* Try again in a moment/),
      details: { reason: 'UNCHECKED_PAYMENTS', unchecked: 1 }
    })
    expectUntouched()
  })

  it('does not take a confirmation when another lookup of a claim got ahead', async () => {
    list('withdrawLink').mockResolvedValue([
      { id: 'l1', status: 'PENDING', paymentHash }
    ] as never)
    // The claim changed since it was read, so this lookup is not made.
    vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
      count: 0
    })
    vi.mocked(prismaMock.withdrawLink.count).mockResolvedValue(1)

    const res = await retire('delete', undefined, undefined, '1')

    expect(res.status).toBe(409)
    expect(await errorOf(res)).toMatchObject({
      details: { reason: 'UNCHECKED_PAYMENTS', unchecked: 1 }
    })
    expectUntouched()
  })

  it('takes a claim or an MCP payment that is still running as it is', async () => {
    list('withdrawLink').mockResolvedValue([
      { id: 'l1', status: 'PENDING', paymentHash }
    ] as never)
    vi.mocked(prismaMock.withdrawLink.updateMany).mockResolvedValue({
      count: 0
    })
    list('mcpPayment').mockResolvedValue([
      {
        id: 'm1',
        status: 'PENDING',
        createdAt: new Date(),
        grant: { id: 'g1', spendLimitSats: null, client: { name: 'x' } }
      }
    ] as never)

    expect((await retire('delete')).status).toBe(204)

    expect(prismaMock.withdrawLink.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.mcpPayment.updateMany).not.toHaveBeenCalled()
  })
})

describe('through MCP', () => {
  const caller = {
    request: createNextRequest('/api/mcp', {
      method: 'POST',
      headers: { 'x-confirm-balance': '1234' }
    }),
    authorization: 'Bearer session'
  } as unknown as McpCaller

  async function viaMcp(args: Record<string, unknown> = {}) {
    vi.mocked(prismaMock.remoteWallet.findUnique).mockResolvedValue(
      createRemoteWalletFixture({ id: 'w1', userId: user.id }) as never
    )
    const op = findOperation('remoteWallets.delete')!
    return dispatchOperation(op, { id: 'w1', ...args }, caller)
  }

  it('removes an empty wallet', async () => {
    expect((await viaMcp()).status).toBe(204)
  })

  it('sends the owner to the app for a wallet that holds sats', async () => {
    getBalance.mockResolvedValue({ balanceSats: 1234 })

    const { status, body } = await viaMcp()

    expect(status).toBe(409)
    expect(body).toMatchObject({
      error: { message: expect.stringContaining('remove it in the web app') }
    })
    expectUntouched()
  })

  it('sends the owner to the app for an old payment with no result', async () => {
    vi.mocked(prismaMock.mcpPayment.count).mockResolvedValue(1)
    expect(await viaMcp()).toMatchObject({
      status: 409,
      body: {
        error: { message: expect.stringMatching(/^1 payment .*web app/) }
      }
    })
    expectUntouched()
  })

  it.each(['remoteWallets.delete', 'remoteWallets.update'])(
    '%s does not offer the confirmation',
    id => {
      expect(JSON.stringify(findOperation(id)!.inputSchema)).not.toMatch(
        /confirm/i
      )
    }
  )
})
