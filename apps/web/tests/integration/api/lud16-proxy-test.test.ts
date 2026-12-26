import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNextRequest } from '@/tests/helpers/api-helpers'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', () => ({
  getConfig: vi.fn(() => ({
    maintenance: { enabled: false },
    requestLimits: { maxBodySize: 1_048_576, maxJsonSize: 1_048_576 }
  }))
}))
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  withRequestLogging: (fn: unknown) => fn
}))
vi.mock('@/lib/auth/unified-auth', () => ({
  authenticateWithPermission: vi.fn()
}))
vi.mock('@/lib/listener-config', () => ({
  getListenerConfig: vi.fn(async () => ({
    enabled: true,
    url: 'http://listener',
    secret: 'secret'
  }))
}))
vi.mock('@/lib/proxy/config', () => ({
  getProxyConfig: vi.fn(async () => ({
    id: 'default',
    enabled: true,
    nwcCiphertext: Uint8Array.from([1])
  }))
}))
vi.mock('@/lib/proxy/vault', () => ({
  decryptProxySecret: vi.fn(() => 'nwc-uri')
}))
vi.mock('@/lib/wallet/drivers/nwc-client-cache', () => ({
  getServerNwcClient: vi.fn()
}))
vi.mock('@/lib/wallet/drivers/listener-transport', () => ({
  listenerNwcRequest: vi.fn(),
  resetListenerRequestCircuit: vi.fn()
}))

import { POST } from '@/app/api/settings/lud16-proxy/test/route'
import { getProxyConfig } from '@/lib/proxy/config'
import { getServerNwcClient } from '@/lib/wallet/drivers/nwc-client-cache'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import {
  listenerNwcRequest,
  resetListenerRequestCircuit
} from '@/lib/wallet/drivers/listener-transport'

const ALL_METHODS = [
  'make_invoice',
  'pay_invoice',
  'lookup_invoice',
  'get_balance'
]

const probe = async () =>
  (
    await POST(
      createNextRequest('/api/settings/lud16-proxy/test', { method: 'POST' })
    )
  ).json()

/** What the probe left on the proxy configuration. */
const saved = () =>
  vi.mocked(prismaMock.proxyServiceConfig.update).mock.calls[0][0].data

beforeEach(() => {
  resetPrismaMock()
  vi.clearAllMocks()
  vi.mocked(resetListenerRequestCircuit).mockReset()
  vi.mocked(listenerNwcRequest).mockReset()
})

describe('POST /api/settings/lud16-proxy/test via the listener', () => {
  it('resets the listener circuit before probing so the test reaches it', async () => {
    const order: string[] = []
    vi.mocked(resetListenerRequestCircuit).mockImplementation(() => {
      order.push('reset')
    })
    vi.mocked(listenerNwcRequest).mockImplementation(async (_b, input) => {
      order.push(input.method)
      return input.method === 'get_info'
        ? { methods: ALL_METHODS }
        : { balance: 5000 }
    })

    const res = await POST(
      createNextRequest('/api/settings/lud16-proxy/test', { method: 'POST' })
    )

    expect(await res.json()).toMatchObject({ ok: true, balanceMsats: 5000 })
    expect(order[0]).toBe('reset')
    expect(authenticateWithPermission).toHaveBeenCalledWith(
      expect.anything(),
      Permission.SETTINGS_WRITE
    )
    expect(order).toHaveLength(3)
    expect(prismaMock.proxyServiceConfig.update).toHaveBeenCalledOnce()
  })
})

describe('POST /api/settings/lud16-proxy/test before the proxy is enabled', () => {
  const wallet = { getInfo: vi.fn(), getBalance: vi.fn() }

  beforeEach(() => {
    vi.mocked(getProxyConfig).mockResolvedValueOnce({
      id: 'default',
      enabled: false,
      nwcCiphertext: Uint8Array.from([1])
    } as never)
    vi.mocked(getServerNwcClient).mockResolvedValue(wallet as never)
    wallet.getInfo.mockResolvedValue({ methods: ALL_METHODS })
    wallet.getBalance.mockResolvedValue({ balance: 7000 })
  })

  it('asks the wallet itself, since the listener does not hold it yet', async () => {
    expect(await probe()).toMatchObject({ ok: true, balanceMsats: 7000 })

    expect(getServerNwcClient).toHaveBeenCalledWith('nwc-uri')
    expect(listenerNwcRequest).not.toHaveBeenCalled()
    expect(saved()).toMatchObject({
      balanceMsats: BigInt(7000),
      lastProbeError: null,
      lastListenerSeenAt: undefined
    })
  })

  it('names the methods the connection does not grant, and keeps the reason', async () => {
    wallet.getInfo.mockResolvedValue({ methods: ['make_invoice'] })

    expect(await probe()).toMatchObject({
      ok: false,
      missingMethods: ['pay_invoice', 'lookup_invoice', 'get_balance']
    })
    expect(saved().lastProbeError).toBe(
      'Missing NWC methods: pay_invoice, lookup_invoice, get_balance'
    )
  })

  it('grants nothing to a wallet that names no methods', async () => {
    wallet.getInfo.mockResolvedValue({})

    expect(await probe()).toMatchObject({
      ok: false,
      missingMethods: ALL_METHODS
    })
  })

  it.each([-1, 1.5, undefined])(
    'does not store %s as a balance',
    async balance => {
      wallet.getBalance.mockResolvedValue({ balance })

      expect(await probe()).toEqual({
        ok: false,
        error: 'Proxy wallet returned an invalid balance'
      })
      expect(saved()).not.toHaveProperty('balanceMsats')
    }
  )

  it('records why the wallet could not be reached', async () => {
    wallet.getBalance.mockRejectedValue(new Error('reply timeout'))

    expect(await probe()).toEqual({ ok: false, error: 'reply timeout' })
    expect(saved()).toMatchObject({ lastProbeError: 'reply timeout' })
  })
})

describe('POST /api/settings/lud16-proxy/test without a connection', () => {
  it('asks for the connection to be saved first', async () => {
    vi.mocked(getProxyConfig).mockResolvedValueOnce(null as never)

    expect(await probe()).toMatchObject({ ok: false })
    expect(getServerNwcClient).not.toHaveBeenCalled()
    expect(prismaMock.proxyServiceConfig.update).not.toHaveBeenCalled()
  })
})
