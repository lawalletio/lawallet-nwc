import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  migrateRemoteWalletNwcConfigs: vi.fn(),
  migrateProxyNwcVault: vi.fn(),
  ensureZapReceiptSigner: vi.fn(),
  reportManagedKeys: vi.fn()
}))

vi.mock('@/lib/wallet/migrate-remote-wallet-vault', () => ({
  migrateRemoteWalletNwcConfigs: mocks.migrateRemoteWalletNwcConfigs
}))

vi.mock('@/lib/proxy/migrate-nwc-vault', () => ({
  migrateProxyNwcVault: mocks.migrateProxyNwcVault
}))

vi.mock('@/lib/proxy/initialize-receipt-signer', () => ({
  ensureZapReceiptSigner: mocks.ensureZapReceiptSigner
}))

vi.mock('@/lib/auth/managed-key', () => ({
  reportManagedKeys: mocks.reportManagedKeys
}))

import { register } from '@/instrumentation'

const originalRuntime = process.env.NEXT_RUNTIME
const originalPhase = process.env.NEXT_PHASE

beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.NEXT_RUNTIME
  delete process.env.NEXT_PHASE
  mocks.migrateRemoteWalletNwcConfigs.mockResolvedValue(0)
  mocks.migrateProxyNwcVault.mockResolvedValue(undefined)
  mocks.ensureZapReceiptSigner.mockResolvedValue(false)
})

afterEach(() => {
  if (originalRuntime === undefined) delete process.env.NEXT_RUNTIME
  else process.env.NEXT_RUNTIME = originalRuntime
  if (originalPhase === undefined) delete process.env.NEXT_PHASE
  else process.env.NEXT_PHASE = originalPhase
})

describe('server instrumentation', () => {
  it('initializes the proxy signer after secret-backed data migrations', async () => {
    await register()

    expect(mocks.migrateRemoteWalletNwcConfigs).toHaveBeenCalledOnce()
    expect(mocks.migrateProxyNwcVault).toHaveBeenCalledOnce()
    expect(mocks.ensureZapReceiptSigner).toHaveBeenCalledOnce()
    expect(
      mocks.migrateRemoteWalletNwcConfigs.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.migrateProxyNwcVault.mock.invocationCallOrder[0])
    expect(mocks.migrateProxyNwcVault.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ensureZapReceiptSigner.mock.invocationCallOrder[0]
    )
  })

  it('reports the custodied keys that depend on JWT_SECRET', async () => {
    await register()
    await vi.waitFor(() =>
      expect(mocks.reportManagedKeys).toHaveBeenCalledOnce()
    )
  })

  it('does not initialize secrets during a production build', async () => {
    process.env.NEXT_PHASE = 'phase-production-build'

    await register()

    expect(mocks.migrateRemoteWalletNwcConfigs).not.toHaveBeenCalled()
    expect(mocks.migrateProxyNwcVault).not.toHaveBeenCalled()
    expect(mocks.ensureZapReceiptSigner).not.toHaveBeenCalled()
  })
})
