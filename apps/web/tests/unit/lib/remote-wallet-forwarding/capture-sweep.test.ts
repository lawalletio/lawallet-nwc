import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

const {
  listenerNwcRequest,
  resolveListenerBridge,
  getServerNwcClient,
  captureForwardingReceipt
} = vi.hoisted(() => ({
  listenerNwcRequest: vi.fn(),
  resolveListenerBridge: vi.fn(),
  getServerNwcClient: vi.fn(),
  captureForwardingReceipt: vi.fn()
}))

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)
vi.mock('@/lib/wallet/drivers/listener-transport', async importActual => ({
  ...(await importActual<
    typeof import('@/lib/wallet/drivers/listener-transport')
  >()),
  listenerNwcRequest,
  resolveListenerBridge
}))
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({ getServerNwcClient }))
vi.mock('@/lib/wallet/remote-wallet-vault', () => ({
  decryptRemoteWalletConfig: vi.fn(() => ({
    connectionString: 'nostr+walletconnect://test'
  }))
}))
vi.mock('@/lib/remote-wallet-forwarding/service', () => ({
  captureForwardingReceipt
}))

import { sweepMissedPayments } from '@/lib/remote-wallet-forwarding/capture-sweep'
import { DriverRemoteError } from '@/lib/wallet/drivers/errors'

// Window arithmetic, de-duplication and the listener-unavailable fallback are
// covered in tests/unit/lib/remote-wallet-forwarding-capture-sweep.test.ts.

const receiveAction = prismaMock.remoteWalletReceiveAction as unknown as {
  findMany: Mock
  update: Mock
}

const HOUR = 60 * 60 * 1000

function action(overrides: Record<string, unknown> = {}) {
  return {
    id: 'action-1',
    remoteWalletId: 'wallet-1',
    enabledAt: new Date(Date.now() - 2 * HOUR),
    lastSweepAt: null,
    remoteWallet: {
      id: 'wallet-1',
      type: 'NWC',
      config: { connectionString: 'sealed' }
    },
    ...overrides
  }
}

function settled(overrides: Record<string, unknown> = {}) {
  return {
    type: 'incoming',
    amount: 100_000,
    payment_hash: 'a'.repeat(64),
    invoice: 'lnbc1source',
    settled_at: Math.floor((Date.now() - HOUR) / 1000),
    ...overrides
  }
}

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  resolveListenerBridge.mockResolvedValue({
    enabled: true,
    url: 'http://listener'
  })
  listenerNwcRequest.mockResolvedValue({ transactions: [] })
  captureForwardingReceipt.mockResolvedValue('receipt-1')
  receiveAction.findMany.mockResolvedValue([action()])
  receiveAction.update.mockResolvedValue({})
})

describe('sweepMissedPayments', () => {
  it('asks the wallet over the direct relay when the listener bridge is disabled', async () => {
    resolveListenerBridge.mockResolvedValue({ enabled: false })
    const listTransactions = vi
      .fn()
      .mockResolvedValue({ transactions: [settled()] })
    getServerNwcClient.mockResolvedValue({ listTransactions })

    await expect(sweepMissedPayments()).resolves.toBe(1)

    expect(listenerNwcRequest).not.toHaveBeenCalled()
    expect(captureForwardingReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        walletId: 'wallet-1',
        payment: expect.objectContaining({ paymentHash: 'a'.repeat(64) })
      })
    )
  })

  describe.each([
    ['the listener', true],
    ['the direct relay', false]
  ])('when %s answers without a transaction list', (_label, bridgeEnabled) => {
    beforeEach(() => {
      resolveListenerBridge.mockResolvedValue({ enabled: bridgeEnabled })
      listenerNwcRequest.mockResolvedValue({})
      getServerNwcClient.mockResolvedValue({
        listTransactions: vi.fn().mockResolvedValue({})
      })
    })

    it('recovers nothing', async () => {
      await expect(sweepMissedPayments()).resolves.toBe(0)

      expect(captureForwardingReceipt).not.toHaveBeenCalled()
    })

    // The source reads a missing list as "no payments" and moves the cursor on.
    it.fails('keeps its cursor, so the window is swept again', async () => {
      await sweepMissedPayments()

      expect(receiveAction.update).not.toHaveBeenCalled()
    })
  })

  it('does not go around a wallet that answered with an error, and keeps its cursor for the next sweep', async () => {
    listenerNwcRequest.mockRejectedValue(
      new DriverRemoteError('NWC wallet error (INTERNAL): busy', {
        code: 'INTERNAL'
      })
    )

    await expect(sweepMissedPayments()).resolves.toBe(0)

    expect(getServerNwcClient).not.toHaveBeenCalled()
    expect(receiveAction.update).not.toHaveBeenCalled()
  })

  it('keeps the cursor behind a payment it failed to capture, so the next sweep sees it again', async () => {
    listenerNwcRequest.mockResolvedValue({ transactions: [settled()] })
    captureForwardingReceipt.mockRejectedValue(new Error('db unavailable'))

    await expect(sweepMissedPayments()).resolves.toBe(0)

    expect(receiveAction.update).not.toHaveBeenCalled()
  })
})
