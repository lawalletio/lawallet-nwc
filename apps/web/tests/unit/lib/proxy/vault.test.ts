import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/config', async () =>
  (await import('@/tests/helpers/module-mocks')).configMock()
)

import { getConfig } from '@/lib/config'
import {
  decryptProxySecret,
  encryptProxySecret,
  isProxyVaultConfigured,
  ProxyVaultDecryptError
} from '@/lib/proxy/vault'

const SECRET = 'proxy-vault-test-secret-0123456789abcdef0123456789'

function vaultSecret(secret: string | undefined) {
  vi.mocked(getConfig).mockReturnValue({
    nwcVault: { secret, enabled: !!secret }
  } as never)
}

describe('proxy vault refusals', () => {
  beforeEach(() => {
    vaultSecret(SECRET)
  })

  it('neither encrypts nor decrypts when NWC_VAULT_SECRET is not set', () => {
    const envelope = encryptProxySecret('nwc-uri', 'default', 'nwc')
    vaultSecret(undefined)

    expect(isProxyVaultConfigured()).toBe(false)
    expect(() => encryptProxySecret('nwc-uri', 'default', 'nwc')).toThrow(
      'NWC_VAULT_SECRET is not configured'
    )
    expect(() => decryptProxySecret(envelope, 'default', 'nwc')).toThrow(
      'NWC_VAULT_SECRET is not configured'
    )
  })

  it('refuses to store an empty secret', () => {
    expect(() => encryptProxySecret('', 'default', 'nwc')).toThrow(
      'Proxy secret cannot be empty'
    )
  })

  it('does not decrypt a credential with a different vault secret', () => {
    const envelope = encryptProxySecret('nwc-uri', 'default', 'nwc')
    vaultSecret('another-vault-secret-0123456789abcdef0123456789')

    expect(() => decryptProxySecret(envelope, 'default', 'nwc')).toThrow(
      ProxyVaultDecryptError
    )
  })

  it.each([
    ['no bytes at all', Buffer.alloc(0)],
    ['a plaintext connection string', Buffer.from('nostr+walletconnect://x')],
    // The legacy magic alone, without salt, IV, tag and ciphertext.
    ['a truncated legacy envelope', Buffer.from('LWPX01short')]
  ])('rejects %s as a malformed envelope', (_case, bytes) => {
    const attempt = () => decryptProxySecret(bytes, 'default', 'nwc')

    expect(attempt).toThrow(ProxyVaultDecryptError)
    expect(attempt).toThrow('Malformed proxy vault envelope')
  })
})
