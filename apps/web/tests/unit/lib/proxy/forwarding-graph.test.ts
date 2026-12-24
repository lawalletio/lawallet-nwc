import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/public-url', () => ({
  resolvePublicEndpoint: vi.fn(async () => ({
    host: 'pay.example.com',
    url: 'https://pay.example.com'
  })),
  resolveApiUrl: vi.fn(async () => 'https://pay.example.com'),
  resolveAddressDomain: vi.fn(async () => 'pay.example.com')
}))
vi.mock('@/lib/settings', () => ({
  getSettings: vi.fn(async () => ({ endpoint: 'https://pay.example.com' }))
}))

import {
  assertNoForwardingCycle,
  forwardingGraphNodes
} from '@/lib/proxy/forwarding-graph'
import { ValidationError } from '@/types/server/errors'

type AddressRow = {
  mode: string
  redirect: string | null
  remoteWalletId: string | null
}
type WalletAction = {
  enabled: boolean
  currentRevision: { destinations: { address: string }[] } | null
}

/** The instance's forwarding edges: address rows and wallet receive actions. */
function graph(edges: {
  addresses?: Record<string, AddressRow>
  wallets?: Record<string, WalletAction>
}) {
  vi.mocked(prismaMock.lightningAddress.findUnique).mockImplementation(
    (async ({ where }: { where: { username: string } }) =>
      edges.addresses?.[where.username] ?? null) as never
  )
  vi.mocked(prismaMock.remoteWalletReceiveAction.findUnique).mockImplementation(
    (async ({ where }: { where: { remoteWalletId: string } }) =>
      edges.wallets?.[where.remoteWalletId] ?? null) as never
  )
}

const forwardsTo = (...addresses: string[]): WalletAction => ({
  enabled: true,
  currentRevision: { destinations: addresses.map(address => ({ address })) }
})

// bob lands in wallet-1; what wallet-1 does with the money is the variable.
const bobInWallet1 = {
  bob: { mode: 'CUSTOM_NWC', redirect: null, remoteWalletId: 'wallet-1' }
}
const aliceToBob = () =>
  assertNoForwardingCycle(
    forwardingGraphNodes.address('alice'),
    'bob@pay.example.com'
  )

describe('forwarding cycle detection through wallets', () => {
  beforeEach(() => {
    resetPrismaMock()
  })

  it('rejects a destination whose wallet forwards back to the source address', async () => {
    graph({
      addresses: bobInWallet1,
      wallets: {
        'wallet-1': forwardsTo('carol@other.example', 'alice@pay.example.com')
      }
    })

    const loop = aliceToBob()

    await expect(loop).rejects.toBeInstanceOf(ValidationError)
    await expect(loop).rejects.toThrow(/payment loop/)
  })

  it.each([
    [
      'has forwarding switched off',
      { ...forwardsTo('alice@pay.example.com'), enabled: false }
    ],
    [
      'has no published forwarding rule',
      { enabled: true, currentRevision: null }
    ],
    ['has no receive action', undefined],
    ['forwards only to another service', forwardsTo('alice@other.example')]
  ])('allows a destination whose wallet %s', async (_case, action) => {
    graph({
      addresses: bobInWallet1,
      wallets: action ? { 'wallet-1': action } : {}
    })

    await expect(aliceToBob()).resolves.toBeUndefined()
  })

  it('allows a destination on this instance that has no address yet', async () => {
    graph({})

    await expect(aliceToBob()).resolves.toBeUndefined()
  })
})
