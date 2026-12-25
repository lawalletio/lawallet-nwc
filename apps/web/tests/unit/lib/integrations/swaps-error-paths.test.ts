import { describe, it, expect, vi, beforeEach } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'
import { signedInvoice } from '@/tests/helpers/bolt11'
import { swapRow, swapStore } from '@/tests/helpers/swap-store'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
const emit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/events/event-bus', () => ({ eventBus: { emit } }))
vi.mock('@/lib/integrations/server', () => ({
  getIntegrationConfig: vi.fn()
}))
const provider = vi.hoisted(() => ({
  quote: vi.fn(),
  createSell: vi.fn(),
  status: vi.fn(),
  test: vi.fn()
}))
vi.mock('@/lib/integrations/bullbitcoin', () => ({
  bullBitcoinProvider: vi.fn(() => provider)
}))
vi.mock('@/lib/integrations/wapu', () => ({
  wapuProvider: vi.fn(() => provider),
  quoteUsdt: vi.fn()
}))
vi.mock('@/lib/integrations/alias', () => ({ lookupAlias: vi.fn() }))

import {
  createSwap,
  reconcilePendingSwaps,
  refreshSwap
} from '@/lib/integrations/swaps'
import { getIntegrationConfig } from '@/lib/integrations/server'
import { lookupAlias } from '@/lib/integrations/alias'
import { NotFoundError } from '@/types/server/errors'

const CVU = '0000003100010000000001'
const on = {
  enabled: true,
  configured: true,
  values: {
    wapu_api_key: 'k',
    bullbitcoin_api_key: 'k',
    alias_api_url: 'https://alias.example'
  }
}
const off = { enabled: false, configured: true, values: {} }

/** Switches integrations on or off one by one; unnamed ones are on. */
const integrations = (state: Record<string, boolean>) =>
  vi
    .mocked(getIntegrationConfig)
    .mockImplementation((async (id: string) =>
      state[id] === false ? off : on) as never)

const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000)

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  integrations({})
})

describe('refreshSwap with the provider integration switched off', () => {
  beforeEach(() => integrations({ wapu: false }))

  it('leaves a pending order open, however recently it expired', async () => {
    const store = swapStore(swapRow({ expiresAt: hoursAgo(2) }))

    const out = await refreshSwap(store.get())

    expect(out).toMatchObject({
      status: 'PENDING',
      providerStatus: 'Awaiting transfer'
    })
    expect(provider.status).not.toHaveBeenCalled()
  })

  it('expires an unpaid order a day past its deadline, but never one that was paid', async () => {
    const store = swapStore(
      swapRow({ id: 'unpaid', expiresAt: hoursAgo(25) }),
      swapRow({ id: 'paid', expiresAt: hoursAgo(25), paidAt: hoursAgo(26) })
    )

    await refreshSwap(store.get('unpaid'))
    await refreshSwap(store.get('paid'))

    expect(store.get('unpaid')).toMatchObject({
      status: 'EXPIRED',
      providerStatus: 'Expired (provider disabled)'
    })
    expect(store.get('paid').status).toBe('PENDING')
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

describe('reconcilePendingSwaps', () => {
  it('follows each pending swap to its own outcome and counts only the ones that moved', async () => {
    const store = swapStore(
      swapRow({ id: 'done', externalId: 'dep-done' }),
      swapRow({ id: 'open', externalId: 'dep-open' }),
      swapRow({ id: 'down', externalId: 'dep-down' })
    )
    vi.mocked(prismaMock.swap.findMany).mockResolvedValue([
      store.get('done'),
      store.get('open'),
      store.get('down')
    ])
    provider.status.mockImplementation(async ({ externalId }) => {
      if (externalId === 'dep-down') throw new Error('timeout')
      return externalId === 'dep-done'
        ? { status: 'COMPLETED', providerStatus: 'Completed', paid: true }
        : { status: 'PENDING', providerStatus: 'Awaiting transfer' }
    })

    await expect(reconcilePendingSwaps()).resolves.toBe(1)

    expect(store.get('done').status).toBe('COMPLETED')
    expect(store.get('open').status).toBe('PENDING')
    // A provider timeout is not an outcome: the swap waits for the next tick.
    expect(store.get('down')).toMatchObject({ status: 'PENDING', paidAt: null })
  })
})

describe('createSwap to a bank alias through Bull Bitcoin', () => {
  const invoice = signedInvoice({ sats: 10_100 })
  const input = {
    provider: 'bullbitcoin' as const,
    amountArs: 20_000,
    destination: 'ana.mp'
  }

  beforeEach(() => {
    provider.createSell.mockResolvedValue({
      externalId: 'bb-1',
      bolt11: invoice.bolt11,
      amountSats: 10_100,
      providerStatus: 'In progress',
      expiresAt: null
    })
    vi.mocked(prismaMock.swap.create).mockImplementation((async ({
      data
    }: {
      data: object
    }) => swapRow(data as Record<string, unknown>)) as never)
  })

  it('orders the transfer to the CVU behind the alias, in the name of its holder', async () => {
    vi.mocked(lookupAlias).mockResolvedValue({
      cvu: CVU,
      alias: 'ana.mp',
      bank: 'Mercado Pago',
      icon: null,
      owners: [{ type: 'F', cuit: '20-1-1', name: 'Ana Perez' }]
    })

    const swap = await createSwap('user-1', input)

    expect(provider.createSell).toHaveBeenCalledWith(
      expect.objectContaining({
        destination: CVU,
        holderName: 'Ana Perez',
        amountArs: 20_000
      })
    )
    expect(swap).toMatchObject({ destination: CVU, holderName: 'Ana Perez' })
  })

  it('places no order when the alias does not resolve to an account', async () => {
    vi.mocked(lookupAlias).mockRejectedValue(
      new NotFoundError('Bank account not found')
    )

    await expect(createSwap('user-1', input)).rejects.toMatchObject({
      statusCode: 404
    })
    expect(provider.createSell).not.toHaveBeenCalled()
    expect(prismaMock.swap.create).not.toHaveBeenCalled()
  })

  it('sends the destination as typed when the alias integration is off', async () => {
    integrations({ alias: false })

    const swap = await createSwap('user-1', { ...input, holderName: 'Ana' })

    expect(lookupAlias).not.toHaveBeenCalled()
    expect(provider.createSell).toHaveBeenCalledWith(
      expect.objectContaining({ destination: 'ana.mp', holderName: 'Ana' })
    )
    expect(swap.destination).toBe('ana.mp')
  })
})
