import { beforeEach, describe, expect, it, vi } from 'vitest'
import { prismaMock, resetPrismaMock } from '@/tests/helpers/prisma-mock'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock({
    nwcVault: {
      secret: 'proxy-config-test-vault-secret-0123456789abcdef',
      enabled: true
    }
  })
)
vi.mock('@/lib/logger', async () =>
  (await import('@/tests/helpers/module-mocks')).loggerMock()
)

import {
  countOutstandingProxyPayments,
  getActiveProxyConfig,
  getProxySettlementConfig,
  isProxyEnabled
} from '@/lib/proxy/config'
import { encryptProxySecret, ProxyVaultDecryptError } from '@/lib/proxy/vault'

const NWC_URI = 'nostr+walletconnect://' + 'a'.repeat(64) + '?secret=s'
const RECEIPT_KEY = 'c'.repeat(64)

/** A stored `ProxyServiceConfig` row, secrets encrypted as the app writes them. */
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'default',
    enabled: true,
    feeBps: 50,
    walletId: '__lawallet_proxy__',
    nwcCiphertext: encryptProxySecret(NWC_URI, 'default', 'nwc'),
    receiptNsecCiphertext: encryptProxySecret(
      RECEIPT_KEY,
      'default',
      'receipt-nsec'
    ),
    ...overrides
  }
}

function stored(value: Record<string, unknown> | null) {
  vi.mocked(prismaMock.proxyServiceConfig.findUnique).mockResolvedValue(
    value as never
  )
}

describe('proxy service config', () => {
  beforeEach(() => {
    resetPrismaMock()
  })

  it.each([
    ['was never configured', null, false],
    ['is switched off', { enabled: false }, false],
    ['is switched on', { enabled: true }, true]
  ])('reports the proxy %s', async (_case, value, expected) => {
    stored(value)

    expect(await isProxyEnabled()).toBe(expected)
  })

  it.each([
    ['there is no configuration', null],
    ['the proxy is switched off', row({ enabled: false })],
    ['no wallet credential is stored', row({ nwcCiphertext: null })]
  ])('takes no new proxy payments when %s', async (_case, value) => {
    stored(value)

    expect(await getActiveProxyConfig()).toBeNull()
  })

  it('hands an enabled proxy its decrypted wallet credential and receipt key', async () => {
    stored(row())

    expect(await getActiveProxyConfig()).toMatchObject({
      row: { id: 'default', feeBps: 50 },
      connectionString: NWC_URI,
      receiptPrivateKey: RECEIPT_KEY
    })
  })

  it('reports no receipt key when none is stored, so zaps can be refused', async () => {
    stored(row({ receiptNsecCiphertext: null }))

    expect(await getActiveProxyConfig()).toMatchObject({
      connectionString: NWC_URI,
      receiptPrivateKey: null
    })
  })

  it('keeps the credential available to settle paid forwards after the proxy is switched off', async () => {
    stored(row({ enabled: false }))

    expect(await getProxySettlementConfig()).toMatchObject({
      connectionString: NWC_URI,
      receiptPrivateKey: RECEIPT_KEY
    })
  })

  it.each([
    ['there is no configuration', null],
    ['the wallet credential was removed', row({ nwcCiphertext: null })]
  ])('cannot settle when %s', async (_case, value) => {
    stored(value)

    expect(await getProxySettlementConfig()).toBeNull()
  })

  it('fails instead of returning a credential that was encrypted for another record', async () => {
    stored(row({ nwcCiphertext: encryptProxySecret(NWC_URI, 'other', 'nwc') }))

    await expect(getActiveProxyConfig()).rejects.toBeInstanceOf(
      ProxyVaultDecryptError
    )
    await expect(getProxySettlementConfig()).rejects.toBeInstanceOf(
      ProxyVaultDecryptError
    )
  })

  it('counts an intent that becomes a payment while counting', async () => {
    let paid = false
    vi.mocked(prismaMock.proxyInvoiceIntent.count).mockImplementation(
      (async () => {
        const intents = paid ? 0 : 1
        paid = true
        return intents
      }) as never
    )
    vi.mocked(prismaMock.proxyPayment.count).mockImplementation((async () => {
      const payments = paid ? 1 : 0
      paid = true
      return payments
    }) as never)

    expect(await countOutstandingProxyPayments(prismaMock)).toBeGreaterThan(0)
  })
})
